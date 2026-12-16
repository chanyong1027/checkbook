#!/usr/bin/env python3
"""CheckBook 첫 주 지표 보고 — 서버에서 하루(KST) 값을 한 번에 모아 출력한다. 읽기만 한다(--id-store 파일만 쓴다).

    sudo python3 /opt/checkbook/app/deploy/report/first_week_report.py               # 어제(KST)
    sudo python3 /opt/checkbook/app/deploy/report/first_week_report.py --date 2026-11-15

원천: Nginx 접근·오류 로그(요청 수·IP별 분포·시간대·Nginx 거절), journald 앱 로그(밀리·요청 제한·예산·섹션 실패),
DB external_call_budget(공급자 하루 사용량), 액추에이터(앱이 뜬 뒤 합계로만 있는 값).
드문 사건은 로그 줄 수와 DB 값으로 센다 — Grafana의 increase()는 처음 생긴 카운터의 첫 값을 놓친다.
원천마다 살아 있는지 먼저 보고, 죽었으면 값 대신 '수집 안 됨'과 이유를 찍는다(0과 구분).
IP는 개수만 출력하고 원문은 출력·저장하지 않는다. 브라우저 ID도 개수만 출력하고 원문은 --id-store 파일(35일)에만 쓴다. 결정: notes/decisions/2026-11-13-첫주지표-결정카드.md(로컬 문서)
--slack-webhook-file을 주면 다 찍은 뒤 같은 글을 Slack으로 보낸다(서버 cron이 매일 00:20). Slack에는 IP·검색어가 가지 않는다.
표준 라이브러리만 쓴다(서버 python3 그대로).
"""
import argparse
import collections
import contextlib
import dataclasses
import datetime as dt
import fcntl
import glob
import gzip
import json
import math
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

try:
    from zoneinfo import ZoneInfo
    KST = ZoneInfo("Asia/Seoul")
except Exception:  # tzdata가 없는 환경. 한국은 서머타임이 없어 고정 +9와 같다
    KST = dt.timezone(dt.timedelta(hours=9))

# DB는 지금 돌고 있는 스택의 compose 파일로 붙는다(래퍼가 /opt/checkbook/current → releases/<커밋>로 둔다, backup.sh와 같다).
# 저장소 HEAD(/opt/checkbook/app)의 compose.yaml은 배포 전 새 변수를 요구할 수 있다. 없으면(로컬 등) 이 파일 옆을 쓴다
CURRENT_DEPLOY_DIR = "/opt/checkbook/current/deploy"
LOCAL_DEPLOY_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SLOTS = (("blue", 8081), ("green", 8082))
APP_CONTAINERS = ("checkbook-app-blue-1", "checkbook-app-green-1")
SECTIONS = ("PUBLIC_LIBRARY", "USED_BOOK", "NEW_BOOK", "SUBSCRIPTION")  # SearchSection enum
HEALTH_PATH = "/api/health"  # 외부 헬스 체크(UptimeRobot). 사용량에서 빼고 '로그가 살아 있나'에만 쓴다
DETAIL_PATH = "/api/search"  # 책 한 권 상세(네 칸)
SEARCH_PATH = "/api/books/search"  # 키워드 검색 목록
BEACON_PATH = "/ev"  # 화면 사용 신호. Nginx가 204로 답하고 로그에만 남긴다(frontend/src/utils/beacon.ts)
# 응답 시간을 볼 경로(Nginx rt=, 200만). 도서관 배치는 좌표 경로라 로그에 쿼리가 없다
LATENCY_PATHS = {DETAIL_PATH: "상세", SEARCH_PATH: "검색", "/api/public-libraries/availability/batch": "도서관 배치",
                 "/api/elibraries/search": "전자도서관"}


def day_window(day):
    """KST 하루 [00:00, 다음 날 00:00)를 UTC 시각으로"""
    start = dt.datetime.combine(day, dt.time(0), KST)
    return start.astimezone(dt.timezone.utc), (start + dt.timedelta(days=1)).astimezone(dt.timezone.utc)


def _in(ts, start, end):
    return start <= ts < end


# ---------- Nginx 접근 로그 ----------

ACCESS_RE = re.compile(r'^(?P<ip>\S+) \S+ \S+ \[(?P<time>[^\]]+)\] "(?P<method>[A-Z]+) (?P<target>\S+)[^"]*" (?P<status>\d{3}) ')
# deploy/nginx/checkbook.conf가 combined 뒤에 붙이는 응답 시간. 줄 끝에서만 찾는다(사용자 에이전트 안의 rt=에 속지 않게)
RT_RE = re.compile(r'" rt=(?P<rt>\d+(?:\.\d+)?) urt=[^"]*?(?: lo=\S+)?$')

OTHER = "그 밖"
# beacon.ts의 OUT_KINDS. 이 밖의 값은 OTHER로 묶는다(로그에 아무 글자나 남을 수 있어 그대로 찍지 않는다)
OUT_KINDS = {"lib_site": "도서관 사이트", "lib_home": "도서관 홈", "map": "지도", "route": "길찾기", "elib": "전자도서관",
             "millie": "밀리", "sub": "구독 링크", "yes24": "YES24", "aladin": "알라딘", "offstore": "오프라인 서점"}


# 브라우저 ID(id=, 화면이 localStorage에 둔 무작위 UUID). 이 모양이 아니면 ID 없음으로 본다 — 아무 글자나 사람 수로 세지 않게
VISITOR_ID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
ACT_KINDS = ("search", "detail")  # t=act의 k=. 활성(DAU·MAU) = 검색 첫 쪽 실행 또는 상세 열기


def visitor_id(query):
    """쿼리 원문에서 첫 'id=' 값. 키를 디코딩하지 않는다 — 장기 사본(noip.py)이 원문 'id='만 해시하므로,
    '%69d='처럼 인코딩한 키를 여기서 ID로 세면 사본에는 원문이 남는 ID가 생긴다"""
    for part in query.split("&"):
        key, _, value = part.partition("=")
        if key == "id":
            value = value.lower()
            return value if VISITOR_ID_RE.fullmatch(value) else None
    return None


def _ids():
    return dataclasses.field(default_factory=set)


# 도서관 탐색 신호(t=lib, beacon.ts libParams)의 s=. 이 밖의 값은 세지 않고 '형식이 다른 줄'로 알린다
LIB_SETTLED = ("EXHAUSTED", "ROUND_LIMIT")  # 볼 곳을 다 보고 끝남 — 0곳이어도 확정(확인 못 한 곳이 없을 때)
LIB_CUT = ("LEFT", "USER")  # 떠남, 중지·모드 전환
LIB_ENDS = LIB_SETTLED + LIB_CUT + ("GOAL", "TIME", "ERROR", "ALL_UNKNOWN", "DAILY_LIMIT", "CIRCUIT_OPEN",
                                    "BATCH_DEADLINE", "POOL_BUSY")
LIB_SLOW_MS = 2000  # 첫 결과 목표 2초
LIB_NUMBER_RE = re.compile(r"[0-9]{1,5}")


@dataclasses.dataclass
class LibrarySummary:
    """상세를 열며 시작한 첫 탐색(w=1)의 개수. 아래 지표는 모두 rounds가 분모이고 서로 겹칠 수 있다.
    하루치든 여러 날을 이어 붙인 로그든 같은 방법으로 센다"""
    rounds: int = 0
    more: int = 0  # 더 찾기(w=2). 아래 지표에는 넣지 않는다
    slow: int = 0  # 첫 결과까지(없이 떠남·중지면 그때까지) 2초 넘음
    unsettled: int = 0  # 0곳인데 없다고 확정할 수 없음(오류·마감·한도, 또는 확인 못 한 곳이 있음). 떠남·중지는 뺀다
    left: int = 0  # 결과 없이 화면을 떠남. 브라우저가 버리는 신호가 있어 하한
    not_held: int = 0  # 확정 미소장
    partial: int = 0  # 찾았지만 일부는 확인 못 함
    malformed: int = 0  # 화면과 이 파일의 약속이 어긋난 줄

    def add(self, q):
        end, w = q.get("s"), q.get("w")
        numbers = {k: int(q[k]) for k in ("e", "h", "u") if LIB_NUMBER_RE.fullmatch(q.get(k, ""))}
        first = int(q["f"]) if LIB_NUMBER_RE.fullmatch(q.get("f", "")) else None
        if w not in ("1", "2") or end not in LIB_ENDS or len(numbers) < 3 or (first is None and q.get("f") != "-"):
            self.malformed += 1
            return
        if w == "2":
            self.more += 1
            return
        self.rounds += 1
        held, unknown = numbers["h"] > 0, numbers["u"] > 0
        self.slow += (numbers["e"] if first is None else first) > LIB_SLOW_MS
        self.partial += held and unknown
        if held:
            return
        if end in LIB_CUT:
            self.left += end == "LEFT"
        elif end in LIB_SETTLED and not unknown:
            self.not_held += 1
        else:
            self.unsettled += 1


@dataclasses.dataclass
class BeaconSummary:
    """ID 원문은 이 안(메모리)과 --id-store 파일에만 있다. 출력에는 개수만 쓴다.
    ID 전 화면의 r=(처음 온 뒤 구간)은 읽지 않는다 — 재이용은 ID 파일로 센다"""
    visitors: set = _ids()  # visit·act·out 중 ID가 있는 줄의 고유 ID — 방문(홈만 보고 나간 브라우저 포함)
    active: set = _ids()  # act(검색 또는 상세)의 고유 ID — DAU, ID 파일에 남기는 값
    detail: set = _ids()  # act k=detail
    went_out: set = _ids()  # out
    with_lib: set = _ids()  # visit lib=1 — 내 도서관 설정이 있음
    no_id: int = 0  # visit·act·out 중 ID가 없거나 모양이 틀린 줄(ID 전 화면, 저장소가 막힌 브라우저)
    outs: collections.Counter = dataclasses.field(default_factory=collections.Counter)  # t=out의 k=
    outs_from_summary: collections.Counter = dataclasses.field(default_factory=collections.Counter)  # 그중 from=sum
    errors: int = 0  # t=err. 화면은 여기에 ID를 싣지 않고, 실려 와도 세지 않는다
    library: LibrarySummary = dataclasses.field(default_factory=LibrarySummary)  # t=lib. 화면이 ID를 싣지 않는다
    limited: int = 0  # Nginx가 막은 비컨(429). /ev는 오류 로그를 남기지 않아 여기서만 센다

    def add(self, query):
        q = {k: v[0] for k, v in urllib.parse.parse_qs(query).items()}
        t = q.get("t")
        if t == "err":
            self.errors += 1
            return
        if t == "lib":
            self.library.add(q)
            return
        if t not in ("visit", "act", "out"):
            return
        if t == "out":
            kind = q["k"] if q.get("k") in OUT_KINDS else OTHER
            self.outs[kind] += 1
            if q.get("from") == "sum":
                self.outs_from_summary[kind] += 1
        vid = visitor_id(query)
        if vid is None:
            self.no_id += 1
            return
        self.visitors.add(vid)
        if t == "visit" and q.get("lib") == "1":
            self.with_lib.add(vid)
        elif t == "act" and q.get("k") in ACT_KINDS:
            self.active.add(vid)
            if q["k"] == "detail":
                self.detail.add(vid)
        elif t == "out":
            self.went_out.add(vid)


def _ids_seen(b):
    """그날 ID 있는 신호가 있었나. 신호가 전혀 없는 날은 '방문 0'이 맞고, ID 없는 신호만 있는 날은 'ID 수집 전'이다"""
    return bool(b.visitors) or not b.no_id


def detail_to_out(b):
    """(상세를 연 브라우저 중 같은 날 바깥 링크로 간 수, 상세를 연 브라우저 수)"""
    return len(b.detail & b.went_out), len(b.detail)


@dataclasses.dataclass
class AccessSummary:
    alive: bool
    api_total: int
    detail: int
    search: int
    unique_ips: int
    detail_ips: int
    detail_per_ip: tuple  # (평균, 중앙, 90%, 최대) 또는 None. 2xx만
    not_ok: int  # /api/ 중 2xx가 아닌 응답(429·스캐너 4xx·5xx) — 상세·검색·IP별 분포에서 뺀다
    hourly: list  # KST 0~23시 /api/ 요청 수(헬스 체크 제외)
    peak_hour: tuple  # (시, 건) 또는 None
    status_429: int
    status_5xx: int = 0
    search_first_page: int = 0  # 검색창 첫 쪽(page=1&size=10) 2xx — 앱 로그 검색 줄이 살아 있는지 맞춰 보는 데만 쓴다
    latency: dict = dataclasses.field(default_factory=dict)  # LATENCY_PATHS 이름 → rt 초 목록(200만, 정렬)
    beacon: BeaconSummary = dataclasses.field(default_factory=BeaconSummary)


def percentile(sorted_values, q):
    """nearest-rank 백분위수(값 중 하나를 고른다)"""
    return sorted_values[max(0, math.ceil(q * len(sorted_values)) - 1)]


def summarize_access(lines, start, end):
    seen_any = False
    ips, hourly = set(), [0] * 24
    per_ip = collections.Counter()
    api_total = detail = search = status_429 = status_5xx = not_ok = first_page = 0
    latency, beacon = collections.defaultdict(list), BeaconSummary()
    for line in lines:
        m = ACCESS_RE.match(line)
        if not m:
            continue
        try:
            ts = dt.datetime.strptime(m["time"], "%d/%b/%Y:%H:%M:%S %z")
        except ValueError:
            continue
        if not _in(ts, start, end):
            continue
        seen_any = True
        path, _, query = m["target"].partition("?")
        if path == BEACON_PATH:
            if m["method"] == "POST" and m["status"] == "204":
                beacon.add(query)
            elif m["status"] == "429":  # Nginx가 막은 신호는 내용을 세지 않고 거절 수로만
                beacon.limited += 1
            continue
        if path == HEALTH_PATH or not path.startswith("/api/"):
            continue
        api_total += 1
        ips.add(m["ip"])
        hourly[ts.astimezone(KST).hour] += 1
        if m["status"] == "429":
            status_429 += 1
        elif m["status"].startswith("5"):
            status_5xx += 1
        if m["status"] == "200" and path in LATENCY_PATHS and (t := RT_RE.search(line)):
            latency[LATENCY_PATHS[path]].append(float(t["rt"]))
        if not m["status"].startswith("2"):
            not_ok += 1  # 거절된 요청이 '1인당 조회 수' 가정 교체 값을 부풀리지 않게
            continue
        if path == DETAIL_PATH:
            detail += 1
            per_ip[m["ip"]] += 1
        elif path == SEARCH_PATH:
            search += 1
            first_page += _is_search_box(urllib.parse.parse_qs(query))
    dist = None
    if per_ip:
        counts = sorted(per_ip.values())
        dist = (round(sum(counts) / len(counts), 2), counts[(len(counts) - 1) // 2], percentile(counts, 0.9), counts[-1])
    peak = None
    if api_total:
        hour = max(range(24), key=lambda h: hourly[h])
        peak = (hour, hourly[hour])
    return AccessSummary(seen_any, api_total, detail, search, len(ips), len(per_ip), dist, not_ok, hourly, peak,
                         status_429, status_5xx, first_page, {k: sorted(v) for k, v in latency.items()}, beacon)


def _is_search_box(q):
    """검색창 첫 쪽(BookSearchStep, PAGE_SIZE 10). 상세 화면의 ISBN 조회는 size=1, 더 보기는 page 2부터.
    빠진 값은 BookSearchController 기본값(page 1, size 10)으로 본다 — 앱 로그에는 그 값으로 남는다"""
    return q.get("page", ["1"]) == ["1"] and q.get("size", ["10"]) == ["10"]


# ---------- Nginx 오류 로그(요청 제한 거절) ----------

LIMIT_RE = re.compile(r'^(?P<time>\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}) \[\w+\] .*?limiting requests(?P<dry>, dry run)?, '
                      r'excess: \S+ by zone "(?P<zone>[^"]+)", client: (?P<client>[^,\s]+)')


@dataclasses.dataclass
class LimitSummary:
    rejected: int
    dry_run: int
    by_zone: dict
    unique_clients: int


def summarize_nginx_limits(lines, start, end, server_tz):
    """오류 로그 시각에는 시간대가 없어 서버 시간대로 읽는다. 로그가 비어 있는 것이 정상이라 '살아 있나'는 따로 보지 않는다"""
    by_zone, clients = collections.Counter(), set()
    dry = 0
    for line in lines:
        m = LIMIT_RE.match(line)
        if not m:
            continue
        try:
            ts = dt.datetime.strptime(m["time"], "%Y/%m/%d %H:%M:%S").replace(tzinfo=server_tz)
        except ValueError:
            continue
        if not _in(ts, start, end):
            continue
        if m["dry"]:
            dry += 1
            continue
        by_zone[m["zone"]] += 1
        clients.add(m["client"])
    return LimitSummary(sum(by_zone.values()), dry, dict(by_zone), len(clients))


# ---------- 앱 로그(journald) ----------

# IP마다 하루 첫 거절만 남는다(ClientDailyLimitInterceptor firstRejects). client는 IPv4 끝자리를 가린 값(a.b.c.x)이라
# 같은 /24는 한 대역으로 합쳐진다. 거절 횟수는 액추에이터 ratelimit_client_rejected_total(앱이 뜬 뒤 합계)
CLIENT_LIMIT_RE = re.compile(r"사용자 하루 요청 한도\(\d+\) 초과: client=(\S+?),")
# 공급자 이름은 ExternalProvider.tag()로 정해져 있다. \S+로 잡으면 같은 문구가 든 검색어(실패 로그의 query=)가
# 보고서·Slack에 그대로 찍힌다 — 허용 목록 값만 잡는다
PROVIDER_TAGS = r"(yes24|datanaru|millie|kakao|elibrary)"
BLOCKED_RE = re.compile(r": " + PROVIDER_TAGS + r" 하루 예산 차단선 도달 — ")
WARNED_RE = re.compile(r": " + PROVIDER_TAGS + r" 오늘 호출 \d+회 — 하루 한도 \d+의 80% 도달")
# BookSearchService. 검색어에 쉼표가 있을 수 있어 뒤에서부터 맞춘다(.*가 욕심껏 먹고 마지막 ', page='에서 멈춘다)
BOOK_SEARCH_RE = re.compile(r"책 후보 검색: query=(?P<q>.*), "
                            r"page=(?P<page>\d+), size=(?P<size>\d+), total=(?P<total>\d+)\s*$")


@dataclasses.dataclass
class AppSummary:
    alive: bool
    lines: int
    searches: int
    millie_failed: int
    millie_zero: int
    client_rejected: int  # 거절된 IP 수(첫 거절 로그 수)
    client_rejected_ips: int  # 그 IP의 가린 대역 수(하한)
    budget_blocked: list
    budget_warned: list
    section_failed: dict
    search_box: int = 0  # 검색창 첫 쪽 검색(page=1, size=10)
    search_zero: int = 0  # 그중 결과 0건
    zero_queries: list = dataclasses.field(default_factory=list)  # 0건 검색어 — 사용자 입력이라 --zero-queries일 때만 찍는다


FAILED_ITEM_RE = re.compile(r"(?:\[|, )(" + "|".join(SECTIONS) + r"):[A-Z_]+\(")


def failed_sections(line):
    """'failed=[NEW_BOOK:TIMEOUT(원인), SUBSCRIPTION:ERROR(원인)]'에서 섹션 이름만. 원인 글(예외 문구)에 괄호·쉼표가
    있을 수 있어 섹션 enum 이름으로만 맞춘다"""
    i = line.find("failed=[")
    return [] if i < 0 else FAILED_ITEM_RE.findall(line[i + len("failed="):])


def summarize_app_log(lines):
    """journalctl이 창으로 자른 줄을 받는다. 매일 도는 스케줄이 로그를 남기므로 하루 0줄은 수집 문제로 본다"""
    searches = millie_failed = millie_zero = client_rejected = 0
    clients, blocked, warned, zero_queries = set(), [], [], []
    sections = collections.Counter()
    search_box = 0
    for line in lines:
        if m := BOOK_SEARCH_RE.search(line):
            if _is_search_box({"page": [m["page"]], "size": [m["size"]]}):
                search_box += 1
                if m["total"] == "0":
                    zero_queries.append(m["q"])
        elif "통합 검색: code=" in line:
            searches += 1
        elif "밀리 매칭 실패:" in line:
            millie_failed += 1
        elif "밀리 검색 결과 0건:" in line:
            millie_zero += 1
        elif "통합 검색 일부 실패:" in line:
            sections.update(failed_sections(line))
        elif m := CLIENT_LIMIT_RE.search(line):
            client_rejected += 1
            clients.add(m[1])
        elif m := BLOCKED_RE.search(line):
            blocked.append(m[1])
        elif m := WARNED_RE.search(line):
            warned.append(m[1])
    return AppSummary(bool(lines), len(lines), searches, millie_failed, millie_zero, client_rejected, len(clients),
                      blocked, warned, dict(sections), search_box, len(zero_queries), zero_queries)


# ---------- 액추에이터(앱이 뜬 뒤 합계) ----------

SAMPLE_RE = re.compile(r"^(?P<name>[a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(?P<labels>.*)\})?\s+(?P<value>\S+)")
LABEL_RE = re.compile(r'(\w+)="((?:[^"\\]|\\.)*)"')


def parse_prometheus(text):
    samples = []
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        m = SAMPLE_RE.match(line)
        if not m:
            continue
        try:
            value = float(m["value"])
        except ValueError:
            continue
        labels = {k: v.replace('\\"', '"').replace("\\\\", "\\") for k, v in LABEL_RE.findall(m["labels"] or "")}
        samples.append((m["name"], labels, value))
    return samples


@dataclasses.dataclass
class MetricsSummary:
    alive: bool
    slots: list
    started_at: object = None
    permit_wait: tuple = None  # (건수, 평균 초, 최대 초 — 최근 몇 분 창)
    yes24_rate_limited: dict = dataclasses.field(default_factory=dict)
    section: dict = dataclasses.field(default_factory=dict)
    hit_rate: float = None  # 1 - bookExist 호출 ÷ 배치 기관 수
    batch_items: int = 0
    book_exist_calls: int = 0
    block_limits: dict = dataclasses.field(default_factory=dict)
    budget_rejected: dict = dataclasses.field(default_factory=dict)
    # 아래 둘은 응답에 지표가 없으면 None으로 둔다 — 없는 값을 0으로 읽어 예산을 확정하지 않게
    sync_failures: int = None
    client_rejected_total: int = 0
    today_used: int = None  # external_budget_used 게이지 합(오늘 KST, 공급자 4곳 — 전자도서관 제외)
    note: str = ""


def _int(value):
    return 0 if math.isnan(value) else int(value)


def summarize_metrics(by_slot):
    """칸이 둘 다 떠 있으면(전환 중) 카운터를 더한다. 값은 '앱이 뜬 뒤 합계'라 하루 값이 아니다"""
    if not by_slot:
        return MetricsSummary(False, [])
    m = MetricsSummary(True, sorted(by_slot))
    starts, wait_count, wait_sum, wait_max = [], 0, 0.0, 0.0
    rate_limited, section, rejected = collections.Counter(), {}, collections.Counter()
    for samples in by_slot.values():  # 칸이 둘이면(전환 중) 더한다
        for name, labels, value in samples:
            if name == "process_start_time_seconds":
                starts.append(value)
            elif name == "yes24_permit_wait_seconds_count":
                wait_count += _int(value)
            elif name == "yes24_permit_wait_seconds_sum":
                wait_sum += 0.0 if math.isnan(value) else value
            elif name == "yes24_permit_wait_seconds_max" and not math.isnan(value):
                wait_max = max(wait_max, value)
            elif name == "yes24_rate_limited_total" and value:
                rate_limited[f'{labels.get("by")}/{labels.get("kind")}'] += _int(value)
            # 상세 화면은 좌표 없이 불러 도서관 칸이 상세마다 NO_LOCATION으로 SKIPPED된다(설계대로). 섞이면 진짜 새 값이 묻힌다
            elif (name == "search_section_total" and value
                  and (labels.get("section"), labels.get("reason")) != ("PUBLIC_LIBRARY", "NO_LOCATION")):
                per = section.setdefault(labels.get("section"), collections.Counter())
                per[labels.get("status")] += _int(value)
            elif name == "library_batch_items_total":
                m.batch_items += _int(value)
            # uri 태그에는 base-url 경로가 붙는다(https://data4library.kr/api → "/api/bookExist?authKey={key}&...")
            elif (name == "http_client_requests_seconds_count"
                  and labels.get("uri", "").split("?", 1)[0].endswith("/bookExist")):
                m.book_exist_calls += _int(value)
            elif name == "external_budget_used":
                m.today_used = (m.today_used or 0) + _int(value)
            elif name == "external_budget_limit" and labels.get("kind") == "block":
                m.block_limits[labels.get("provider")] = _int(value)
            elif name == "external_budget_rejected_total" and value:
                rejected[labels.get("provider")] += _int(value)
            elif name == "external_budget_sync_failures_total":
                m.sync_failures = (m.sync_failures or 0) + _int(value)
            elif name == "ratelimit_client_rejected_total":
                m.client_rejected_total += _int(value)
    if not starts:
        # 응답은 왔지만 JVM이면 늘 있는 지표조차 없다(Prometheus 형식이 아닌 오류 페이지 등) → 값을 믿지 않는다
        return MetricsSummary(False, sorted(by_slot), note="응답에 지표가 없음(Prometheus 형식이 아님?)")
    # 칸마다 따로 본다. 한 칸만 지표가 빠져도 합계는 그 칸 몫을 모르는 값이라 '모름'으로 둔다(다른 칸 값만으로 0을 믿지 않게)
    names = {slot: {name for name, _, _ in samples} for slot, samples in by_slot.items()}
    broken = sorted(slot for slot, n in names.items() if "process_start_time_seconds" not in n)
    if broken:
        m.note = f"칸 {', '.join(broken)} 응답에 지표 없음 — 그 칸 몫은 모름"
    if any("external_budget_sync_failures_total" not in n for n in names.values()):
        m.sync_failures = None
    if any("external_budget_used" not in n for n in names.values()):
        m.today_used = None
    m.started_at = dt.datetime.fromtimestamp(min(starts), dt.timezone.utc)
    if wait_count:
        m.permit_wait = (wait_count, wait_sum / wait_count, wait_max)
    m.yes24_rate_limited = dict(rate_limited)
    m.section = {k: dict(v) for k, v in section.items()}
    m.budget_rejected = dict(rejected)
    if m.batch_items:
        m.hit_rate = max(0.0, 1 - m.book_exist_calls / m.batch_items)
    return m


# ---------- DB 공급자 예산 ----------

@dataclasses.dataclass
class BudgetSummary:
    alive: bool
    providers: dict
    elibrary_sites: int
    elibrary_calls: int
    note: str = ""


def summarize_budget(rows, last_update_epoch, window_end):
    """그날 행이 있으면 그 값. 없으면 동기화가 창 끝 뒤에도 돌았을 때만 0으로 믿는다(아니면 0과 동기화 멈춤을 가를 수 없다)"""
    providers, sites, calls = {}, 0, 0
    for key, used in rows:
        if key.startswith("elibrary:"):
            sites += 1
            calls += used
        else:
            providers[key.lower()] = used
    # updated_at은 증가분을 쓸 때만 오른다. 창 끝 뒤에 기록이 있으면 그날 몫은 다 썼다고 본다
    after_end = last_update_epoch is not None and last_update_epoch >= window_end.timestamp()
    if rows:
        note = "" if after_end else "미확정 — 그 뒤 사용량 기록이 아직 없음(오늘 호출 전이거나 동기화 멈춤, 동기화 실패 수 확인)"
        return BudgetSummary(True, providers, sites, calls, note)
    if after_end:
        return BudgetSummary(True, {}, 0, 0, "그날 행 없음(호출 0), 그 뒤 사용량은 기록됨")
    last = "기록 없음" if last_update_epoch is None else _kst(dt.datetime.fromtimestamp(last_update_epoch, dt.timezone.utc))
    return BudgetSummary(False, {}, 0, 0, f"그날 행이 없고 마지막 갱신이 {last} — 호출 0인지 동기화 멈춤인지 모름")


# ---------- 브라우저 ID 파일(DAU·MAU·재이용) ----------
# --id-store <경로>: 날마다 '날짜<TAB>#ok<TAB>활성 수' 상태 줄과 '날짜<TAB>활성 ID' 줄. cron 감싸개만 준다(root 600).
# 상태 줄이 없는 날 = 수집 누락, '#ok 0' = 활성 0명. 처리방침의 '방문자 번호와 이용 날짜 35일 뒤 삭제'가 이 파일이다

ID_STORE_KEEP_DAYS = 35  # 30일 MAU + 여유
ID_STORE_OK = "#ok"
MAU_DAYS = 30


@dataclasses.dataclass
class VisitorHistory:
    returning: int = 0  # 오늘 DAU ID 중 이전 30일(#ok인 날)에도 활성이었던 수
    prior_days: int = 0  # 이전 30일 중 #ok인 날 수
    mau: int = None  # 최근 30일(오늘 포함) 활성 ID의 고유 수. ID 수집 전이면 None
    mau_days: int = 0  # 그 30일 중 #ok인 날 수
    not_written: str = ""  # 그날 기록을 쓰지 않은 이유(수집 시작 전이면 빈 값)


def read_id_store(path):
    """{날짜: 활성 ID 집합} — 상태 줄이 있는 날만. 파일이 없으면 빈 dict"""
    ok, ids = set(), collections.defaultdict(set)
    try:
        f = open(path, encoding="utf-8")
    except FileNotFoundError:
        return {}
    with f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            try:
                day = dt.date.fromisoformat(parts[0])
            except ValueError:
                continue
            if len(parts) == 3 and parts[1] == ID_STORE_OK:
                ok.add(day)
            elif len(parts) == 2 and VISITOR_ID_RE.fullmatch(parts[1]):
                ids[day].add(parts[1])
    return {d: ids.get(d, set()) for d in ok}


def _id_store_tmp(path):
    # 이름을 고정한다 — 쓰다 죽어(SIGKILL·재부팅) 남아도 다음 실행이 지우므로 ID가 35일 넘게 남지 않는다
    return path + ".tmp"


def _today_kst():
    return dt.datetime.now(KST).date()


def write_id_store(path, days):
    """임시 파일(600)에 다 쓴 뒤 바꿔 넣는다 — 도중에 죽어도 옛 파일이 온전히 남는다. 부르는 쪽이 잠금을 쥐고 있다"""
    tmp = _id_store_tmp(path)
    # 바로 앞에서 지웠으니 새로 만든다(O_EXCL). 누가 심어 둔 링크를 따라가 다른 파일에 쓰지 않게(O_NOFOLLOW)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            for d in sorted(days):
                f.write(f"{d}\t{ID_STORE_OK}\t{len(days[d])}\n")
                f.writelines(f"{d}\t{v}\n" for v in sorted(days[d]))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)
        raise


def apply_id_store(rep, path):
    """그날 활성 ID를 파일에 쓰고(온전히 읽은 날만) 파일로 MAU·재이용을 센다.
    - 접근 로그를 온전히 읽지 못한 날(수집 안 됨·일부만)은 쓰지 않는다 — 다시 돌릴 때 정상 기록을 덮지 않게
    - 파일에 #ok 날이 아직 없으면 그날 활성(act) ID가 있을 때만 쓴다 — 화면이 ID를 보내기 전 날이 '활성 0명'으로 남지
      않게. 머지 뒤 손으로 보낸 확인용 visit 하나로 시작되지 않도록 visit·out이 아니라 act로 본다
    - 아직 끝나지 않은 날(오늘·미래 날짜)은 쓰지 않는다
    - 35일 지난 줄과 쓰다 남은 임시 파일은 쓰지 않는 날에도 지운다. 기준은 실제 날짜(KST 어제)다 — 날짜를 잘못 넣어
      돌려도 기록이 지워지지 않게, 보고서가 하루 이틀 안 돌아도 처리방침의 '35일 뒤 삭제'는 다음 실행에 지켜지게
    - cron과 손 실행이 겹치지 않게 잠금 파일을 쥔다"""
    folder = os.path.dirname(os.path.abspath(path))
    os.makedirs(folder, mode=0o700, exist_ok=True)
    lock_fd = os.open(path + ".lock", os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        return _apply_id_store_locked(rep, path)
    finally:
        os.close(lock_fd)  # 닫으면 잠금도 풀린다


def _apply_id_store_locked(rep, path):
    with contextlib.suppress(FileNotFoundError):
        os.unlink(_id_store_tmp(path))
    days = read_id_store(path)
    b = rep.access.beacon if rep.access else None
    complete = _ok(rep, "Nginx 접근 로그") and "Nginx 접근 로그" not in rep.partial
    today = _today_kst()
    hist = VisitorHistory()
    changed = False
    # 수집 시작일(파일의 가장 이른 #ok 날)보다 앞선 날을 다시 돌려도 '시작 뒤'로 치지 않는다 — 옛 날이 #ok 0으로 들어가
    # '며칠치'를 늘리지 않게
    started = bool(days) and rep.day >= min(days)
    if rep.day >= today:
        hist.not_written = "아직 끝나지 않은 날이나 미래 날짜라 쓰지 않음"
    elif not complete:
        hist.not_written = "그날 접근 로그를 다 읽지 못해 쓰지 않음(다시 돌리면 그날만 씀)"
    elif started or b.active:
        days[rep.day] = set(b.active)
        changed = True
    oldest = today - dt.timedelta(days=ID_STORE_KEEP_DAYS)  # 어제 - 34일
    if any(d < oldest for d in days):
        days = {d: v for d, v in days.items() if d >= oldest}
        changed = True
    if changed:
        write_id_store(path, days)
    if b is None:
        return hist
    prior = [v for d, v in days.items() if rep.day - dt.timedelta(days=MAU_DAYS) <= d < rep.day]
    # MAU는 기록한 날만으로 센다 — 쓰지 않은 날의 활성까지 넣으면 '며칠치'와 범위가 어긋난다
    recent = [v for d, v in days.items() if rep.day - dt.timedelta(days=MAU_DAYS - 1) <= d <= rep.day]
    hist.prior_days, hist.mau_days = len(prior), len(recent)
    hist.returning = len(b.active & set().union(*prior))
    if recent:
        hist.mau = len(set().union(*recent))
    return hist


# ---------- 보고 ----------

SOURCES = ("Nginx 접근 로그", "Nginx 오류 로그", "앱 로그", "DB", "액추에이터")


@dataclasses.dataclass
class Report:
    day: dt.date
    access: AccessSummary = None
    limits: LimitSummary = None
    app: AppSummary = None
    budget: BudgetSummary = None
    metrics: MetricsSummary = None
    missing: dict = dataclasses.field(default_factory=dict)  # 원천 → 이유
    partial: dict = dataclasses.field(default_factory=dict)  # 원천 → 못 읽은 파일(값이 실제보다 적을 수 있음)
    sync_events: list = None  # 그날 0시부터 지금까지 동기화 실패·종료 때 미반영·앱 시작·정상 종료 로그. None이면 못 읽음
    sync_events_error: str = ""
    id_store: str = None  # --id-store 경로(없으면 MAU·재이용은 모름)
    visitors: VisitorHistory = None


def build_report(day, sources, id_store=None):
    start, end = day_window(day)
    rep = Report(day, id_store=id_store)

    def collect(name, fn):
        try:
            return fn()
        except Exception as e:  # 원천 하나가 죽어도 나머지는 낸다
            rep.missing[name] = f"{type(e).__name__}: {e}"
            return None

    def read(name, fn):
        lines, failed = fn(start)
        if failed:
            rep.partial[name] = ", ".join(failed)
        return lines

    rep.access = collect("Nginx 접근 로그",
                         lambda: summarize_access(read("Nginx 접근 로그", sources.access_lines), start, end))
    if rep.access and not rep.access.alive:
        rep.missing["Nginx 접근 로그"] = "그날 줄이 하나도 없음(헬스 체크 줄도 없음)"
    rep.limits = collect("Nginx 오류 로그",
                         lambda: summarize_nginx_limits(read("Nginx 오류 로그", sources.error_lines), start, end,
                                                        sources.server_tz()))
    rep.app = collect("앱 로그", lambda: summarize_app_log(sources.app_lines(start, end)))
    if rep.app and not rep.app.alive:
        rep.missing["앱 로그"] = "그날 앱 로그 0줄(매일 도는 스케줄 로그도 없음)"
    rep.budget = collect("DB", lambda: summarize_budget(*sources.budget(day), window_end=end))
    if rep.budget and not rep.budget.alive:
        rep.missing["DB"] = rep.budget.note
    rep.metrics = collect("액추에이터", lambda: summarize_metrics(sources.prometheus()))
    if rep.metrics and not rep.metrics.alive:
        rep.missing["액추에이터"] = rep.metrics.note or "블루·그린 두 칸 모두 응답 없음"
    try:
        rep.sync_events = sources.budget_sync_events(start)
    except Exception as e:
        rep.sync_events, rep.sync_events_error = None, f"{type(e).__name__}: {e}"
    _check_budget(rep)
    if id_store:
        rep.visitors = collect("ID 파일", lambda: apply_id_store(rep, id_store))
    return rep


SYNC_EVENT_MARKERS = ("공급자 예산 DB 동기화 실패", "종료 때 쓰지 않음")
APP_START_MARKER = "Started CheckbookApplication in"
# Spring Boot 4.1 tomcat GracefulShutdown의 문구(jar에서 확인, 11-14). aborted도 그 뒤 빈 정리(@PreDestroy flush)는 돈다
GRACEFUL_MARKERS = ("Graceful shutdown complete", "Graceful shutdown aborted")
LIFECYCLE_MARKERS = SYNC_EVENT_MARKERS + (APP_START_MARKER,) + GRACEFUL_MARKERS


def _count(lines, markers):
    return sum(1 for line in lines if any(k in line for k in markers))


def _check_budget(rep):
    """그날 예산 값을 확정으로 볼지 정한다. 빠질 수 있는 길은 둘이다(ExternalCallBudgetSyncer).
    ① 동기화는 행마다 저장하다 첫 실패에서 멈추고 나머지를 메모리로 되돌린다 → 테이블의 마지막 갱신이 자정 뒤여도
       어떤 공급자 몫은 아직 안 들어갔을 수 있다.
    ② 실패 중에 앱이 내려가면 남은 증가분을 버리고 '종료 때 쓰지 않음'을 남긴다. 새 프로세스의 실패 카운터는 0부터다.
    로그는 실패가 시작될 때(한 번)와 ②일 때 남는다. 그래서 그날 0시부터 지금까지 이 로그가 없고
    - 지금 프로세스가 0시 뒤에 떴으면: 그 전 프로세스의 실패는 ② 로그로, 이후 실패는 시작 로그로 범위 안에 남았을 것 → 확정
    - 0시 전에 떴으면: 0시 전에 시작해 이어진 실패는 범위 밖에 로그가 있다 → 액추에이터 실패 카운터(앱이 뜬 뒤 합계)로 본다
    ③ 강제 종료(SIGKILL·OOM·재부팅)면 종료 정리(@PreDestroy)가 안 돌아 ② 로그도 없이 증가분을 잃는다(실패가 없어도
       마지막 동기화 뒤 최대 10초치). 정상 종료는 Spring이 'Graceful shutdown complete'를 남기므로, 그날 0시부터 지금까지
       앱 시작 수보다 정상 종료 수가 모자라면 강제 종료가 있었다고 본다. 칸 하나는 늘 떠 있으니 끝난 프로세스 수 ≈
       시작 수 + 1 - 지금 떠 있는 칸 수(0시에 앱이 꺼져 있었으면 과하게 잡지만 드물다).
    자정 뒤 기록이 없어도 앱이 오늘 쓴 양이 0이면 아직 DB에 안 쓴 그날 몫이 없어 확정이다(새벽 예약 호출은 월·목에만 있다)."""
    b, m = rep.budget, rep.metrics
    if not (b and b.alive):
        return
    start, _ = day_window(rep.day)
    reason = None
    if rep.sync_events is None:
        reason = f"앱 로그로 동기화 실패를 확인 못 함({rep.sync_events_error})"
    elif failures := _count(rep.sync_events, SYNC_EVENT_MARKERS):
        reason = f"그날 0시 뒤 동기화 실패·종료 때 미반영 로그 {failures}줄, 일부 공급자 몫이 빠졌을 수 있음"
    elif not (m and m.alive):
        reason = "액추에이터가 없어 동기화 상태를 못 봄"
    elif m.note:
        reason = m.note  # 지표가 빠진 칸은 시작 시각도 실패 수도 모른다
    elif (starts := _count(rep.sync_events, (APP_START_MARKER,))) == 0 and m.started_at > start:
        reason = "지금 앱은 0시 뒤에 떴는데 시작 로그가 없음(앱 로그가 빠졌을 수 있음)"
    elif (stops := _count(rep.sync_events, GRACEFUL_MARKERS)) < starts + 1 - len(m.slots):
        reason = (f"그날 0시 뒤 앱 시작 {starts}회에 정상 종료 {stops}회 — 강제 종료(OOM·재부팅 등)로 "
                  "아직 DB에 안 쓴 증가분을 잃었을 수 있음")
    elif m.started_at <= start:
        if m.sync_failures is None:
            reason = "응답에 동기화 실패 지표가 없음"
        elif m.sync_failures:
            reason = f"앱이 뜬 뒤 동기화 실패 {m.sync_failures}회(0시 전에 시작해 이어진 실패일 수 있음)"
    if reason:
        b.note = f"미확정 — {reason} (journald '공급자 예산 DB 동기화' 줄의 시각 확인)"
    elif b.note.startswith("미확정") and m and m.alive and m.today_used == 0:
        b.note = ""


MISSING = "수집 안 됨"


def _ok(rep, source):
    return source not in rep.missing


def _fmt(d):
    """{'a': 1, 'b': {'X': 2}} → 'a 1, b(X 2)'. 비면 '없음'"""
    if not d:
        return "없음"
    return ", ".join(f"{k}({_fmt(v)})" if isinstance(v, dict) else f"{k} {v}" for k, v in sorted(d.items()))


def _kst(ts):
    return ts.astimezone(KST).strftime("%m-%d %H:%M KST")


def _budget_cell(rep, provider):
    if not _ok(rep, "DB"):
        return MISSING
    used = rep.budget.providers.get(provider, 0)
    limit = rep.metrics.block_limits.get(provider) if rep.metrics and rep.metrics.alive else None
    cell = f"{used} ({used / limit * 100:.1f}%)" if limit else f"{used}"
    return cell + (" 미확정" if rep.budget.note.startswith("미확정") else "")


def _share(n, total):
    return f"{n}({n / total * 100:.1f}%)" if total else str(n)


def _peak(acc):
    if not acc.peak_hour:
        return "-"
    hour, count = acc.peak_hour
    return f"{hour}시 {count}건 ×{count / (acc.api_total / 24):.1f}"


WEEKDAYS = "월화수목금토일"


def _search_box(rep):
    """앱 로그의 검색창 (검색, 0건). 접근 로그에는 첫 쪽 검색이 있는데 앱 로그에 한 줄도 없으면 None(모름) —
    로그 문구가 바뀌면 0으로 보일 텐데, 그것을 '검색 0'으로 숨기지 않는다"""
    app = rep.app
    if app.search_box == 0 and _ok(rep, "Nginx 접근 로그") and rep.access.search_first_page:
        return None
    return app.search_box, app.search_zero


def _budget_max(rep):
    """공급자별 그날 사용량 ÷ 차단선 중 가장 큰 값. 차단선(액추에이터)이나 DB가 없으면 None"""
    if not (_ok(rep, "DB") and _ok(rep, "액추에이터") and rep.metrics.block_limits):
        return None
    rate = max((rep.budget.providers.get(p, 0) / limit for p, limit in rep.metrics.block_limits.items() if limit),
               default=None)
    if rate is None:
        return None
    return f"예산 최대 {rate * 100:.1f}%" + (" 미확정" if rep.budget.note.startswith("미확정") else "")


def summary_line(rep):
    """보고서 맨 위 한 줄(Slack 알림 미리보기에 보이는 줄). 수집 문제가 있으면 ⚠️와 원천 이름을 맨 앞에 두고,
    그 원천에서 나오는 값은 뺀다(0으로 보이지 않게)"""
    problems = []
    if rep.missing:
        problems.append(f"{MISSING}: {', '.join(rep.missing)}")
    if partial := [n for n in rep.partial if n not in rep.missing]:
        problems.append(f"일부만: {', '.join(partial)}")
    parts = list(problems)
    a_ok, app_ok = _ok(rep, "Nginx 접근 로그"), _ok(rep, "앱 로그")
    if a_ok:
        parts.append(f"상세 {rep.access.detail}")
    if app_ok:
        box = _search_box(rep)
        parts.append("검색 모름" if box is None else f"검색 {box[0]}(0건 {box[1]})")
    if a_ok:
        b = rep.access.beacon
        if _ids_seen(b):
            parts += [f"방문 {len(b.visitors)}", f"DAU {len(b.active)}"]
        else:  # 화면이 ID를 보내기 전
            parts.append(f"ID 없는 신호 {b.no_id}")
        if rep.visitors and rep.visitors.mau is not None:
            h = rep.visitors
            parts.append(f"MAU {h.mau}" + (f"({h.mau_days}일)" if h.mau_days < MAU_DAYS else ""))
        if detail := rep.access.latency.get("상세"):
            parts.append(f"상세 p95 {percentile(detail, 0.95):.2f}초")
        parts.append(f"5xx {rep.access.status_5xx}")
    if app_ok:
        parts.append(f"섹션 실패 {sum(rep.app.section_failed.values())}")
    if budget := _budget_max(rep):
        parts.append(budget)
    mark = "⚠️" if problems else "✅"
    return f"{mark} {rep.day:%m-%d}({WEEKDAYS[rep.day.weekday()]}) " + " · ".join(parts)


def latency_cell(values):
    """정렬된 응답 시간(초) → 'n=… p50 … p95 … p99 …'. 100건이 안 되면 p99는 사실상 최댓값이라 '참고'를 붙인다"""
    if not values:
        return "n=0"
    cell = " ".join(f"p{round(q * 100)} {percentile(values, q):.2f}" for q in (0.5, 0.95, 0.99))
    return f"n={len(values)} {cell}" + ("(참고)" if len(values) < 100 else "")


ROW_HEADER = ("날짜(KST)", "상세 조회", "검색", "고유 IP", "1인 상세(평균/중앙/90%/최대)", "피크(시·건·계수)",
              "YES24 예산", "정보나루 예산", "우리 한도 거절 IP(대역)", "Nginx 거절(IP)", "밀리 실패/0건", "섹션 실패", "수집 안 됨")


def markdown_row(rep):
    acc, app, lim = rep.access, rep.app, rep.limits
    a_ok, app_ok, l_ok = _ok(rep, "Nginx 접근 로그"), _ok(rep, "앱 로그"), _ok(rep, "Nginx 오류 로그")
    cells = [
        rep.day.isoformat(),
        str(acc.detail) if a_ok else MISSING,
        str(acc.search) if a_ok else MISSING,
        str(acc.unique_ips) if a_ok else MISSING,
        ("/".join(str(v) for v in acc.detail_per_ip) if acc.detail_per_ip else "-") if a_ok else MISSING,
        _peak(acc) if a_ok else MISSING,
        _budget_cell(rep, "yes24"),
        _budget_cell(rep, "datanaru"),
        f"{app.client_rejected} ({app.client_rejected_ips})" if app_ok else MISSING,
        f"{lim.rejected} ({lim.unique_clients})" if l_ok else MISSING,
        f"{app.millie_failed}/{app.millie_zero}" if app_ok else MISSING,
        (", ".join(f"{k} {v}" for k, v in sorted(app.section_failed.items())) or "0") if app_ok else MISSING,
        ", ".join([*rep.missing, *(f"{n}(일부)" for n in rep.partial if n not in rep.missing)]) or "-",
    ]
    return "| " + " | ".join(cells) + " |"


def render(rep, show_zero_queries=False):
    """서버 파일과 Slack이 같은 글을 쓴다(첫 줄 요약 + 빈 줄 + 본문). show_zero_queries는 손으로 돌릴 때만 — 0건 검색어는
    사용자 입력이라 지우지 않는 보고서 파일과 Slack에 남기지 않는다(해시 사본에는 이미 있다)"""
    start, end = day_window(rep.day)
    out = [summary_line(rep), "",
           f"CheckBook 하루 지표 — {rep.day.isoformat()} (KST 00:00~24:00, UTC {start:%m-%d %H:%M}~{end:%m-%d %H:%M})", ""]
    out.append("[원천]")
    for name in SOURCES:
        if not _ok(rep, name):
            out.append(f"  {name}: {MISSING} — {rep.missing[name]}")
        elif name in rep.partial:
            out.append(f"  {name}: 일부만 — 못 읽은 파일 {rep.partial[name]}, 값이 실제보다 적을 수 있음")
        else:
            out.append(f"  {name}: 정상")
    if rep.id_store:
        out.append(f"  ID 파일: {MISSING} — {rep.missing['ID 파일']}" if "ID 파일" in rep.missing else "  ID 파일: 정상")
    out.append("")

    out.append("[얼마나 썼나] Nginx 접근 로그, 헬스 체크 제외, 사람·봇 구분 없음")
    if _ok(rep, "Nginx 접근 로그"):
        a = rep.access
        out.append(f"  /api/ 요청 {a.api_total}(2xx 아님 {a.not_ok}, 그중 429 {a.status_429}·5xx {a.status_5xx}), "
                   f"고유 IP {a.unique_ips}")
        out.append(f"  상세 조회 {a.detail}, 검색 {a.search} (2xx만, 검색은 모든 쪽 + 상세 화면의 ISBN 조회)")
        if a.detail_per_ip:
            out.append(f"  상세를 본 IP {a.detail_ips}곳, IP당 상세 조회 평균 {a.detail_per_ip[0]} / 중앙 {a.detail_per_ip[1]}"
                       f" / 90% {a.detail_per_ip[2]} / 최대 {a.detail_per_ip[3]}")
        if a.peak_hour:
            out.append(f"  시간대(KST) 가장 많은 때 {_peak(a)} (계수 = 그 시간 ÷ 시간 평균)")
            out.append("  " + " ".join(f"{h:02d}:{c}" for h, c in enumerate(a.hourly)))
    else:
        out.append(f"  {MISSING}")
    out.append("")

    out.append("[방문] 비컨 /ev의 브라우저 ID — 관측된 고유 브라우저(광고 차단·통계 끔은 빠지고, 한 사람의 여러 브라우저는 따로 셈)")
    if _ok(rep, "Nginx 접근 로그"):
        b, h = rep.access.beacon, rep.visitors
        if _ids_seen(b):
            line = f"  방문 {len(b.visitors)} · DAU(검색 또는 상세) {len(b.active)}"
            if h:
                line += f" — 그중 이전 30일에도 이용 {h.returning} (이전 30일 중 기록 {h.prior_days}일)"
            out.append(line)
        else:  # '방문 0'(아무도 안 온 날)과 구분한다
            out.append(f"  ID 수집 전 — 화면이 아직 브라우저 ID를 보내지 않음(ID 없는 신호 {b.no_id})")
        if not rep.id_store:
            out.append("  MAU·재이용: 모름(--id-store 없이 돌림)")
        elif h is None:
            out.append(f"  MAU·재이용: {MISSING}(ID 파일)")
        elif h.mau is not None:
            out.append(f"  MAU(최근 30일, 같은 기준) {h.mau} ({MAU_DAYS}일 중 {h.mau_days}일 집계)")
        elif _ids_seen(b):
            out.append("  MAU: ID 수집 전(검색·상세를 연 ID가 처음 온 날부터 센다)")
        if h and h.not_written:
            out.append(f"  ID 파일: {h.not_written}")
        if _ids_seen(b):
            moved, opened = detail_to_out(b)
            out.append(f"  상세 → 바깥 이동 {moved}/{opened} / 내 도서관 설정 있는 브라우저 {len(b.with_lib)}"
                       f" / ID 없는 신호 {b.no_id}")
        outs = ", ".join(f"{OUT_KINDS.get(k, OTHER)} {n}"
                         + (f"(요약 칸 {b.outs_from_summary[k]})" if b.outs_from_summary[k] else "")
                         for k, n in b.outs.most_common())
        out.append(f"  바깥 클릭 {sum(b.outs.values())}" + (f": {outs}" if outs else ""))
        out.append(f"  화면 오류 {b.errors}")
    else:
        out.append(f"  {MISSING}")
    out.append("")

    out.append("[도서관 탐색] 비컨 t=lib, 상세를 열며 시작한 첫 탐색(더 찾기 제외). 지표끼리 겹칠 수 있음")
    if _ok(rep, "Nginx 접근 로그"):
        lib = rep.access.beacon.library
        out.append(f"  첫 탐색 {lib.rounds}: 첫 결과 2초 넘음 {_share(lib.slow, lib.rounds)}"
                   f" · 결과 미확정 {_share(lib.unsettled, lib.rounds)} · 결과 전 이탈 {_share(lib.left, lib.rounds)}")
        out.append(f"  확정 미소장 {lib.not_held} · 찾았지만 일부 확인 못 함 {lib.partial} / 더 찾기 {lib.more}")
        if lib.malformed:
            out.append(f"  형식이 다른 줄 {lib.malformed} — 화면(beacon.ts libParams)과 이 스크립트가 맞는지 확인")
    else:
        out.append(f"  {MISSING}")
    out.append("")

    out.append("[검색창] 앱 로그 '책 후보 검색', 첫 쪽만(상세 화면의 ISBN 조회 제외)")
    if _ok(rep, "앱 로그"):
        box = _search_box(rep)
        if box is None:
            out.append(f"  모름 — 접근 로그에는 첫 쪽 검색 {rep.access.search_first_page}건이 있는데 앱 로그에 "
                       "'책 후보 검색' 줄이 없음(BookSearchService 로그 문구가 바뀌었는지 확인)")
        else:
            n, zero = box
            out.append(f"  검색 {n}, 0건 {zero}" + (f" ({zero / n * 100:.1f}%)" if n else "")
                       + ("" if show_zero_queries else " — 검색어는 --zero-queries로 화면에서만"))
            if show_zero_queries:
                out.append("  0건 검색어: " + (", ".join(rep.app.zero_queries) or "없음"))
    else:
        out.append(f"  {MISSING}")
    out.append("")

    out.append("[응답 시간] Nginx rt(요청 전체), 200만, 초. n<100이면 p99는 최댓값에 가까워 '참고'")
    if _ok(rep, "Nginx 접근 로그"):
        for name in LATENCY_PATHS.values():
            out.append(f"  {name} {latency_cell(rep.access.latency.get(name, []))}")
    else:
        out.append(f"  {MISSING}")
    out.append("")

    out.append("[예산] DB external_call_budget 그날 확정값 ÷ 차단선(액추에이터)")
    if _ok(rep, "DB"):
        b = rep.budget
        names = sorted(set(b.providers) | set(rep.metrics.block_limits if rep.metrics else {}))
        out.append("  " + (", ".join(f"{p} {_budget_cell(rep, p)}" for p in names) or "공급자 호출 0"))
        out.append(f"  전자도서관 사이트 {b.elibrary_sites}곳 {b.elibrary_calls}회")
        if b.note:
            out.append(f"  ({b.note})")
    else:
        out.append(f"  {MISSING}")
    out.append("  예산 DB 동기화 실패(앱이 뜬 뒤): " + (
        (MISSING + "(지표 없음)" if rep.metrics.sync_failures is None else str(rep.metrics.sync_failures))
        if _ok(rep, "액추에이터") else f"{MISSING}(액추에이터)"))
    if _ok(rep, "앱 로그"):
        out.append(f"  80% 경고 {', '.join(rep.app.budget_warned) or '없음'}, 차단선 도달 {', '.join(rep.app.budget_blocked) or '없음'}")
    out.append("")

    out.append("[제한]")
    out.append("  우리 하루 한도 거절: " + (f"IP {rep.app.client_rejected}곳(가린 대역 {rep.app.client_rejected_ips}) — "
                                        "IP당 하루 첫 거절만 로그에 남는다, 횟수는 아래 액추에이터"
                                        if _ok(rep, "앱 로그") else MISSING))
    if _ok(rep, "Nginx 오류 로그"):
        lim = rep.limits
        out.append(f"  Nginx 거절: {lim.rejected}회" + (f" ({_fmt(lim.by_zone)})" if lim.by_zone else "")
                   + f", IP {lim.unique_clients}곳"
                   + (f", dry run {lim.dry_run}" if lim.dry_run else ""))
    else:
        out.append(f"  Nginx 거절: {MISSING}")
    if _ok(rep, "Nginx 접근 로그"):
        out.append(f"  비컨 거절(접근 로그 429): {rep.access.beacon.limited}회 — /ev는 오류 로그를 남기지 않아 위 Nginx 거절에 없다")
    out.append("")

    out.append("[결과 품질] 앱 로그")
    if _ok(rep, "앱 로그"):
        app = rep.app
        out.append(f"  상세 조회(앱) {app.searches}, 밀리 매칭 실패 {app.millie_failed}, 밀리 0건 {app.millie_zero}")
        out.append(f"  섹션 실패 {_fmt(app.section_failed)}")
    else:
        out.append(f"  {MISSING}")
    out.append("")
    out.append("[손으로] Slack 두 채널에서 그날 울린 알림이 있었는지 본다")
    out.append("")

    out.append("[앱이 뜬 뒤 합계] 액추에이터 — 하루 값이 아님, 배포하면 0부터")
    if _ok(rep, "액추에이터"):
        m = rep.metrics
        out.append(f"  칸 {', '.join(m.slots)}, 시작 {_kst(m.started_at) if m.started_at else '모름'}"
                   + (f" ({m.note})" if m.note else ""))
        if m.permit_wait:
            c, avg, mx = m.permit_wait
            out.append(f"  YES24 허가 대기 {c}건 평균 {avg * 1000:.1f}ms, 최근 최대 {mx * 1000:.0f}ms")
        out.append(f"  YES24 거절 {_fmt(m.yes24_rate_limited)}, 예산 거절 {_fmt(m.budget_rejected)}, "
                   f"우리 하루 한도 거절 {m.client_rejected_total}회")
        if m.hit_rate is not None:
            out.append(f"  정보나루 적중률 근사 {m.hit_rate * 100:.0f}% (1 - bookExist {m.book_exist_calls} ÷ 배치 기관 {m.batch_items})"
                       + (" — bookExist 0건: 지표 경로 이름이 바뀌었는지 확인" if m.book_exist_calls == 0 else ""))
        skipped_failed = {s: {k: v for k, v in st.items() if k in ("SKIPPED", "FAILED")} for s, st in m.section.items()}
        out.append(f"  섹션 SKIPPED·FAILED {_fmt({k: v for k, v in skipped_failed.items() if v})}")
    else:
        out.append(f"  {MISSING}")
    out.append("")
    out.append("[재가동 기록에 붙일 한 행]")
    out.append("| " + " | ".join(ROW_HEADER) + " |")
    out.append(markdown_row(rep))
    return "\n".join(out)


# ---------- Slack ----------

SLACK_PREFIX = "https://hooks.slack.com/"  # 이 밖의 주소로는 보고서를 보내지 않는다
SLACK_MAX_BODY = 3500  # Slack은 text를 4,000자 안으로 권한다. 너무 길면 버리고도 200을 준 사례가 있어 미리 자른다
SLACK_TIMEOUT = 10


class WebhookFileError(Exception):
    """웹훅 파일이 쓸 수 없는 상태. 문구에 파일 내용(주소 = 비밀)을 넣지 않는다"""


def read_webhook(path):
    with open(path, encoding="utf-8") as f:
        st = os.fstat(f.fileno())  # 연 파일 그대로 본다(검사와 읽기 사이에 바꿔치기되지 않게)
        if st.st_uid != os.geteuid():
            # 서버에서는 root가 돌린다. 다른 사용자 소유면 그 사용자가 주소를 바꿔 보고서를 다른 곳으로 보낼 수 있다
            raise WebhookFileError("웹훅 파일 소유자가 실행하는 사용자(서버에서는 root)가 아님 — 보내지 않음(chown)")
        if st.st_mode & 0o077:
            raise WebhookFileError(f"웹훅 파일 권한이 {st.st_mode & 0o777:o} — 다른 사용자가 읽을 수 있어 보내지 않음(chmod 600)")
        url = f.read().strip()
    if not url.startswith(SLACK_PREFIX) or any(c.isspace() for c in url):
        raise WebhookFileError(f"웹훅 파일 내용이 {SLACK_PREFIX}로 시작하는 주소 한 줄이 아님 — 보내지 않음")
    return url


def _slack_escape(text):
    """Slack은 text의 & < >를 제어 문자로 읽는다(<…>는 링크·멘션). 그 셋만 바꾸라는 것이 Slack 문서의 규칙이다"""
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def slack_text(summary, body):
    """요약 한 줄 + 보고서 본문을 코드 블록으로(줄 맞춤이 그대로 보이게)"""
    if len(body) > SLACK_MAX_BODY:
        body = body[:SLACK_MAX_BODY].rstrip() + "\n… (잘림 — 전체는 서버 파일)"
    return f"{_slack_escape(summary)}\n```\n{_slack_escape(body)}\n```"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """3xx를 따라가지 않는다. urllib은 POST의 301·302·303을 본문 없는 GET으로 따라가, 그곳이 200이면 Slack에 글이
    안 올라갔는데도 성공으로 보인다. 따라가지 않으면 HTTPError(HTTP 3xx) 실패로 남는다"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_SLACK_OPENER = urllib.request.build_opener(_NoRedirect)


def send_slack(webhook_file, summary, body):
    """보낸다. 실패하면 이유 한 줄, 성공하면 None. 예외 문구(str(e))는 그대로 쓰지 않는다 — urllib 오류에 주소가 섞일 수 있다.
    다시 시도하지 않는다(하루 한 번이고, 실패는 cron 로그에 남아 손으로 다시 돌리면 된다)"""
    try:
        url = read_webhook(webhook_file)
    except WebhookFileError as e:
        return str(e)
    except OSError as e:
        return f"웹훅 파일을 못 읽음({type(e).__name__})"
    data = json.dumps({"text": slack_text(summary, body)}).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST", headers={"Content-Type": "application/json"})
    try:
        with _SLACK_OPENER.open(req, timeout=SLACK_TIMEOUT) as resp:
            resp.read()
        return None
    except urllib.error.HTTPError as e:
        detail = e.read(64).decode("ascii", "replace").strip()  # Slack은 no_service·invalid_payload 같은 짧은 코드를 준다
        return f"HTTP {e.code}" + (f" {detail}" if re.fullmatch(r"[a-z_]{1,50}", detail) else "")
    except urllib.error.URLError as e:
        return f"연결 실패({type(e.reason).__name__})"
    except Exception as e:  # 시간 초과·연결 끊김 등
        return f"연결 실패({type(e).__name__})"


# ---------- 실제 서버 원천 ----------

def _read_logs(pattern, since):
    """회전된 파일(.1, .2.gz …)까지 읽는다. (줄, 못 읽은 파일 이름)을 돌려준다. 하나도 못 읽으면 실패.
    못 읽은 파일 하나가 나머지까지 버리게 하지 않되, 그 파일에 창의 줄이 있었을 수 있으면(마지막 수정이 창 시작 뒤)
    숨기지 않고 돌려준다 — 값이 실제보다 적을 수 있다는 표시가 된다. 창 전에 끝난 파일은 어차피 세지 않으니 뺀다"""
    paths = sorted(glob.glob(pattern))
    if not paths:
        raise FileNotFoundError(f"{pattern} 없음")
    lines, read, failed = [], 0, []
    for path in paths:
        opener = gzip.open if path.endswith(".gz") else open
        try:
            with opener(path, "rt", encoding="utf-8", errors="replace") as f:
                lines.extend(f.read().splitlines())
            read += 1
        except (OSError, EOFError) as e:
            try:
                relevant = os.path.getmtime(path) >= since.timestamp()
            except OSError:
                relevant = True
            if relevant:
                failed.append(f"{os.path.basename(path)}({type(e).__name__})")
    if not read:
        raise OSError(f"{pattern} 하나도 못 읽음")
    return lines, failed


class ServerSources:
    def __init__(self, nginx_dir, env_file, deploy_dir):
        self.nginx_dir, self.env_file, self.deploy_dir = nginx_dir, env_file, deploy_dir

    def access_lines(self, start):
        return _read_logs(os.path.join(self.nginx_dir, "access.log*"), start)

    def error_lines(self, start):
        return _read_logs(os.path.join(self.nginx_dir, "error.log*"), start)

    def server_tz(self):
        return dt.datetime.now().astimezone().tzinfo

    def app_lines(self, start, end):
        cmd = ["journalctl", "--no-pager", "-q", "-o", "cat",
               "--since", f"@{int(start.timestamp())}", "--until", f"@{int(end.timestamp())}"]
        cmd += [f"CONTAINER_NAME={c}" for c in APP_CONTAINERS]
        res = subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=120)
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or f"journalctl 종료 코드 {res.returncode}")
        return res.stdout.splitlines()

    def budget_sync_events(self, start):
        now = dt.datetime.now(dt.timezone.utc)
        return [line for line in self.app_lines(start, now) if any(k in line for k in LIFECYCLE_MARKERS)]

    def budget(self, day):
        sql = (f"SELECT budget_key, used FROM external_call_budget WHERE usage_date = DATE '{day.isoformat()}';\n"
               "SELECT '#last', COALESCE(EXTRACT(EPOCH FROM MAX(updated_at))::bigint::text, '') FROM external_call_budget;\n")
        # 읽기 전용 트랜잭션으로만 붙는다. 사용자 이름은 컨테이너 안의 POSTGRES_USER(.env를 셸로 읽지 않는다, backup.sh와 같다)
        deploy_dir = self.deploy_dir
        cmd = ["docker", "compose", "--project-directory", deploy_dir, "-f", os.path.join(deploy_dir, "compose.yaml"),
               "--env-file", self.env_file, "exec", "-T", "postgres", "sh", "-c",
               'PGOPTIONS="-c default_transaction_read_only=on" '
               'psql -U "$POSTGRES_USER" -d checkbook -At -F "|" -v ON_ERROR_STOP=1']
        res = subprocess.run(cmd, input=sql, capture_output=True, text=True, timeout=60)
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or f"psql 종료 코드 {res.returncode}")
        rows, last = [], None
        for line in res.stdout.splitlines():
            key, _, value = line.partition("|")
            if key == "#last":
                last = int(value) if value else None
            elif key:
                rows.append((key, int(value)))
        return rows, last

    def prometheus(self):
        out = {}
        for slot, port in SLOTS:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/actuator/prometheus", timeout=5) as resp:
                    out[slot] = parse_prometheus(resp.read().decode("utf-8", "replace"))
            except Exception:
                continue  # 대기 칸은 꺼져 있는 것이 정상. 읽다 끊긴 칸도 다른 칸을 막지 않게 건너뛴다
        return out


def main(argv=None):
    p = argparse.ArgumentParser(description="CheckBook 첫 주 지표(하루, KST). 읽기만 한다(--id-store 파일만 쓴다)")
    p.add_argument("--date", type=dt.date.fromisoformat, help="YYYY-MM-DD(KST). 기본 어제")
    p.add_argument("--nginx-log-dir", default="/var/log/nginx")
    p.add_argument("--env-file", default=os.environ.get("CHECKBOOK_ENV_FILE", "/opt/checkbook/.env"))
    p.add_argument("--deploy-dir", default=CURRENT_DEPLOY_DIR if os.path.isdir(CURRENT_DEPLOY_DIR) else LOCAL_DEPLOY_DIR,
                   help="DB에 붙을 compose 파일이 있는 폴더(기본: 서비스 중인 릴리스)")
    p.add_argument("--slack-webhook-file", help="Slack Incoming Webhook 주소 한 줄이 든 파일(root 600). 보고서를 다 찍은 뒤 보낸다")
    p.add_argument("--id-store", help="날짜별 활성 브라우저 ID 파일(root 600, 35일). cron 감싸개만 준다 — 그날 기록을 바꿔 쓴다")
    p.add_argument("--zero-queries", action="store_true",
                   help="0건 검색어를 화면에 찍는다(사용자 입력이라 cron·Slack에는 쓰지 않는다)")
    args = p.parse_args(argv)
    day = args.date or (dt.datetime.now(KST).date() - dt.timedelta(days=1))
    rep = build_report(day, ServerSources(args.nginx_log_dir, args.env_file, args.deploy_dir), id_store=args.id_store)
    # 파일(감싸개가 stdout을 받는다)을 먼저 다 쓴다 — 전송이 어떻게 끝나든 보고서는 남는다
    print(render(rep, show_zero_queries=args.zero_queries), flush=True)
    code = 1 if rep.missing or rep.partial else 0
    if args.slack_webhook_file:
        summary, _, body = render(rep).partition("\n\n")
        try:
            error = send_slack(args.slack_webhook_file, summary, body)
        except Exception as e:  # 파일 글자가 깨짐(UnicodeDecodeError) 등 — 문구(str(e))는 찍지 않는다
            error = f"보내지 못함({type(e).__name__})"
        if error:
            print(f"Slack 전송 실패: {error}", file=sys.stderr, flush=True)
            return code or 2  # 1 = 수집 문제(README), 2 = 수집은 됐고 전송만 실패
    return code


if __name__ == "__main__":
    sys.exit(main())
