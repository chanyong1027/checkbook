"""첫 주 지표 보고 시험. 실행: python3 -m unittest discover -s deploy/report/tests

서버의 실제 원천(Nginx 로그·journald·DB·액추에이터) 대신 합성 데이터를 넣는다. 공급자 응답 원문은 쓰지 않는다.
"""
import contextlib
import dataclasses
import datetime as dt
import gzip
import http.server
import io
import json
import os
import re
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import first_week_report as r  # noqa: E402

DAY = dt.date(2026, 11, 15)
START, END = r.day_window(DAY)  # KST 11-15 00:00 ~ 11-16 00:00 = UTC 11-14 15:00 ~ 11-15 15:00


def access(ip, utc, path, status=200, method="GET", rt=None, ua="Mozilla/5.0"):
    """Nginx combined 형식 한 줄(rt를 주면 checkbook_main처럼 rt=·urt=를 붙인다). 서버 시간대는 UTC로 가정한다"""
    line = f'{ip} - - [{utc:%d/%b/%Y:%H:%M:%S} +0000] "{method} {path} HTTP/1.1" {status} 12 "-" "{ua}"'
    return line if rt is None else f"{line} rt={rt} urt={rt}"


def utc(h, m=0, day=15):
    return dt.datetime(2026, 11, day, h, m, tzinfo=dt.timezone.utc)


def ev(q, status=204, ip="203.0.113.5", at=None):
    """화면이 sendBeacon(POST)으로 보낸 /ev 한 줄"""
    return access(ip, at or utc(1), f"/ev?{q}", status=status, method="POST")


def vid(n):
    """합성 브라우저 ID(UUID v4 모양)"""
    return f"00000000-0000-4000-8000-{n:012d}"


class DayWindowTest(unittest.TestCase):

    def test_KST_하루를_UTC로_바꾼다(self):
        self.assertEqual(START, dt.datetime(2026, 11, 14, 15, 0, tzinfo=dt.timezone.utc))
        self.assertEqual(END - START, dt.timedelta(days=1))


class AccessLogTest(unittest.TestCase):

    def test_상세_검색_IP별_분포와_시간대를_센다(self):
        lines = [
            access("203.0.113.1", utc(1), "/api/search?code=9788937460449"),
            access("203.0.113.1", utc(1, 5), "/api/search?code=9788937460450"),
            access("203.0.113.1", utc(1, 9), "/api/search?code=9788937460451"),
            access("203.0.113.2", utc(1, 30), "/api/search?code=9788937460449"),
            access("203.0.113.2", utc(2), "/api/books/search?q=abc"),
            access("203.0.113.3", utc(3), "/api/public-libraries/availability/batch"),
            access("198.51.100.9", utc(4), "/api/health"),  # 외부 헬스 체크는 사용량에서 뺀다
        ]
        s = r.summarize_access(lines, START, END)
        self.assertTrue(s.alive)
        self.assertEqual(s.detail, 4)
        self.assertEqual(s.search, 1)
        self.assertEqual(s.api_total, 6)
        self.assertEqual(s.unique_ips, 3)
        self.assertEqual(s.detail_ips, 2)
        self.assertEqual(s.detail_per_ip, (2.0, 1, 3, 3))  # 평균, 중앙(아래쪽), 90%, 최대
        # UTC 01시 = KST 10시
        self.assertEqual(s.hourly[10], 4)
        self.assertEqual(s.peak_hour, (10, 4))

    def test_응답_시간이_붙은_형식도_같은_값을_낸다(self):
        # deploy/nginx/checkbook.conf의 checkbook_main·checkbook_noquery는 combined 뒤에 rt=·urt=(좌표 경로는 lo=까지)를 붙인다
        rows = [("203.0.113.1", utc(1), "/api/search?code=9788937460449", " rt=0.412 urt=0.410"),
                ("203.0.113.2", utc(2), "/api/books/search?q=abc", " rt=0.088 urt=0.087"),
                ("203.0.113.3", utc(3), "/api/public-libraries/availability/batch", " rt=1.204 urt=1.203 lo=gps"),
                ("203.0.113.3", utc(3, 1), "/api/off-stores", " rt=0.000 urt=- lo=-")]
        plain = r.summarize_access([access(ip, t, p) for ip, t, p, _ in rows], START, END)
        timed = r.summarize_access([access(ip, t, p) + extra for ip, t, p, extra in rows], START, END)
        self.assertEqual(dataclasses.replace(timed, latency=plain.latency), plain)  # 응답 시간만 더 생긴다
        self.assertEqual((timed.detail, timed.search, timed.api_total, timed.unique_ips), (1, 1, 4, 3))

    def test_거절_응답은_상세와_IP별_분포에서_뺀다(self):
        lines = [access("203.0.113.1", utc(1), "/api/search?code=1"),
                 *[access("203.0.113.66", utc(1, i), "/api/search?code=1", status=429) for i in range(30)],
                 access("203.0.113.67", utc(2), "/api/search?code=../../etc", status=400)]
        s = r.summarize_access(lines, START, END)
        self.assertEqual(s.detail, 1)
        self.assertEqual(s.detail_per_ip, (1.0, 1, 1, 1))
        self.assertEqual((s.api_total, s.not_ok, s.status_429), (32, 31, 30))

    def test_창_밖의_줄은_세지_않는다(self):
        lines = [
            access("203.0.113.1", utc(14, 59, day=14), "/api/search?code=1"),  # KST 11-14 23:59
            access("203.0.113.1", utc(15, 0, day=15), "/api/search?code=1"),   # KST 11-16 00:00
            access("198.51.100.9", utc(5), "/api/health"),
        ]
        s = r.summarize_access(lines, START, END)
        self.assertEqual(s.detail, 0)
        self.assertTrue(s.alive)

    def test_헬스_체크만_있으면_사용량_0이_진짜_0이다(self):
        s = r.summarize_access([access("198.51.100.9", utc(5), "/api/health")], START, END)
        self.assertTrue(s.alive)
        self.assertEqual(s.detail, 0)
        self.assertIsNone(s.detail_per_ip)

    def test_창_안에_줄이_하나도_없으면_수집_안_됨(self):
        s = r.summarize_access([access("198.51.100.9", utc(5, day=13), "/api/health")], START, END)
        self.assertFalse(s.alive)

    def test_비컨은_종류별로_세고_API_합계에는_넣지_않는다(self):
        lines = [
            ev("t=visit&r=new&lib=0"), ev("t=visit&r=1d&lib=1"),  # ID 전 화면의 줄: r=는 읽지 않고 'ID 없는 신호'
            ev("t=out&k=yes24&from=sum"), ev("t=out&k=yes24"), ev("t=out&k=lib_site"),
            ev("t=out&k=%3Cscript%3E"),  # 알려진 종류가 아니면 글자를 그대로 찍지 않는다
            ev("t=err&m=TypeError&at=index.js:1:2"),
            ev("t=visit&r=new&lib=0", status=429),  # Nginx가 막은 신호는 세지 않는다
            access("203.0.113.5", utc(1), "/ev?t=visit&r=new&lib=0", status=204),  # 비컨은 POST만 보낸다
            access("203.0.113.5", utc(1), "/api/search?code=1"),
        ]
        s = r.summarize_access(lines, START, END)
        b = s.beacon
        self.assertEqual((b.no_id, b.errors, len(b.visitors), b.limited), (6, 1, 0, 1))
        self.assertEqual(b.outs, {"yes24": 2, "lib_site": 1, r.OTHER: 1})
        self.assertEqual(b.outs_from_summary, {"yes24": 1})
        self.assertEqual((s.api_total, s.unique_ips), (1, 1))

    def test_응답_시간은_경로별로_200만_모은다(self):
        lines = [
            access("203.0.113.1", utc(1), "/api/search?code=1", rt="0.800"),
            access("203.0.113.1", utc(1), "/api/search?code=2", rt="1.200"),
            access("203.0.113.1", utc(1), "/api/search?code=3", status=500, rt="9.000"),  # 실패는 뺀다
            access("203.0.113.1", utc(1), "/api/search?code=4"),  # rt가 없는 옛 형식 줄은 뺀다
            # 사용자 에이전트에 rt=가 있어도 줄 끝의 값을 쓴다
            access("203.0.113.1", utc(1), "/api/books/search?q=a&page=1&size=10", rt="0.190", ua="x rt=7.0 y"),
            access("203.0.113.1", utc(1), "/api/public-libraries/availability/batch", rt="0.440") + " lo=gps",
            access("203.0.113.1", utc(1), "/api/elibraries/search?isbn=1", rt="0.870"),
            # upstream을 다시 시도하면 urt에 값이 여럿 찍힌다 — 느린 줄이 빠지면 p95가 낮게 나온다
            access("203.0.113.1", utc(1), "/api/search?code=5") + " rt=2.500 urt=1.000, 1.500",
            access("203.0.113.1", utc(1), "/api/featured", rt="0.010"),  # 네 경로 밖은 모으지 않는다
        ]
        s = r.summarize_access(lines, START, END)
        self.assertEqual(s.latency, {"상세": [0.8, 1.2, 2.5], "검색": [0.19], "도서관 배치": [0.44], "전자도서관": [0.87]})
        self.assertEqual(s.status_5xx, 1)

    def test_검색창_첫_쪽만_따로_센다(self):
        lines = [access("203.0.113.1", utc(1), "/api/books/search?q=a&page=1&size=10"),
                 access("203.0.113.1", utc(1), "/api/books/search?q=a&page=2&size=10"),
                 access("203.0.113.1", utc(1), "/api/books/search?q=9791141691370&page=1&size=1"),  # 상세 화면의 ISBN 조회
                 # 직접 부른 API: 빠진 값은 컨트롤러 기본값(page 1, size 10)이라 앱 로그에는 첫 쪽으로 남는다
                 access("203.0.113.1", utc(1), "/api/books/search?q=a"),
                 access("203.0.113.1", utc(1), "/api/books/search?q=a&size=1")]
        s = r.summarize_access(lines, START, END)
        self.assertEqual((s.search, s.search_first_page), (5, 2))

    def test_깨진_줄은_건너뛴다(self):
        lines = ['203.0.113.1 - - [15/Nov/2026:01:00:00 +0000] "\\x16\\x03\\x01" 400 0 "-" "-"', "garbage"]
        s = r.summarize_access(lines, START, END)
        self.assertEqual(s.api_total, 0)


class NginxLimitTest(unittest.TestCase):

    def line(self, local, zone="checkbook_api", client="203.0.113.7", dry=""):
        return (f"{local:%Y/%m/%d %H:%M:%S} [error] 812#812: *9301 limiting requests{dry}, excess: 20.840 by zone "
                f'"{zone}", client: {client}, server: _, request: "GET /api/search?code=1 HTTP/1.1", host: "x"')

    def test_영역별_거절과_고유_IP를_센다(self):
        lines = [self.line(dt.datetime(2026, 11, 15, 1)), self.line(dt.datetime(2026, 11, 15, 1, 1)),
                 self.line(dt.datetime(2026, 11, 15, 2), zone="checkbook_search", client="203.0.113.8"),
                 "2026/11/15 01:00:00 [error] 1#1: *1 connect() failed (111: Connection refused)"]
        s = r.summarize_nginx_limits(lines, START, END, dt.timezone.utc)
        self.assertEqual(s.rejected, 3)
        self.assertEqual(s.by_zone, {"checkbook_api": 2, "checkbook_search": 1})
        self.assertEqual(s.unique_clients, 2)

    def test_dry_run_줄은_따로_센다(self):
        s = r.summarize_nginx_limits([self.line(dt.datetime(2026, 11, 15, 1), dry=", dry run")],
                                     START, END, dt.timezone.utc)
        self.assertEqual(s.rejected, 0)
        self.assertEqual(s.dry_run, 1)

    def test_서버_시간대를_반영한다(self):
        # 서버가 KST라면 로그의 11-16 00:30은 창 밖
        kst = dt.timezone(dt.timedelta(hours=9))
        s = r.summarize_nginx_limits([self.line(dt.datetime(2026, 11, 16, 0, 30))], START, END, kst)
        self.assertEqual(s.rejected, 0)


class AppLogTest(unittest.TestCase):

    def test_앱_로그에서_건수를_센다(self):
        p = "2026-11-15T01:00:00.000Z  {lv} 1 --- [checkbook] [exec-1] c.c.X : "
        lines = [
            p.format(lv="INFO") + "통합 검색: code=9788937460449, standard=true, source=YES24, yes24=true",
            p.format(lv="INFO") + "통합 검색: code=9788937460450, standard=true, source=YES24, yes24=true",
            p.format(lv="INFO") + "밀리 매칭 실패: title=가, hintTitle=null, author=나, publisher=다, candidateCount=3",
            p.format(lv="INFO") + "밀리 검색 결과 0건: keyword=가, title=가",
            p.format(lv="INFO") + "밀리 검색 결과 0건: keyword=라, title=라",
            # IP당 하루 첫 거절만 남고 끝자리는 가린다 → 203.0.113.1과 .2는 한 대역
            p.format(lv="WARN") + "사용자 하루 요청 한도(500) 초과: client=203.0.113.x, path=/api/search",
            p.format(lv="WARN") + "사용자 하루 요청 한도(500) 초과: client=203.0.113.x, path=/api/search",
            p.format(lv="WARN") + "사용자 하루 요청 한도(500) 초과: client=198.51.100.x, path=/api/search",
            p.format(lv="WARN") + "yes24 하루 예산 차단선 도달 — 자정(KST)까지 사용자 요청 호출을 막음 (key=YES24, 사용 19000)",
            p.format(lv="WARN") + "datanaru 오늘 호출 24000회 — 하루 한도 30000의 80% 도달 (차단선 28500)",
            p.format(lv="WARN") + "통합 검색 일부 실패: code=1, failed=[NEW_BOOK:TIMEOUT(read timed out), "
                                  "SUBSCRIPTION:ERROR(a, B:C(d))]",
            p.format(lv="WARN") + "통합 검색 일부 실패: code=2, failed=[NEW_BOOK:TIMEOUT(x)]",
            # 원인 글의 괄호가 짝이 안 맞아도 뒤 섹션을 놓치지 않는다
            p.format(lv="WARN") + "통합 검색 일부 실패: code=3, failed=[USED_BOOK:ERROR(unclosed ( paren), "
                                  "PUBLIC_LIBRARY:TIMEOUT(y)]",
            p.format(lv="INFO") + "스케줄 트리거: LOAN",
        ]
        s = r.summarize_app_log(lines)
        self.assertTrue(s.alive)
        self.assertEqual(s.searches, 2)
        self.assertEqual(s.millie_failed, 1)
        self.assertEqual(s.millie_zero, 2)
        self.assertEqual(s.client_rejected, 3)  # 거절된 IP 수
        self.assertEqual(s.client_rejected_ips, 2)  # 가린 대역 수
        self.assertEqual(s.budget_blocked, ["yes24"])
        self.assertEqual(s.budget_warned, ["datanaru"])
        self.assertEqual(s.section_failed, {"NEW_BOOK": 2, "SUBSCRIPTION": 1, "USED_BOOK": 1, "PUBLIC_LIBRARY": 1})

    def test_검색창_첫_쪽_검색과_0건을_센다(self):
        p = "2026-11-15T01:00:00.000Z  INFO 1 --- [checkbook] [exec-1] c.c.s.s.BookSearchService : "
        lines = [p + "책 후보 검색: query=돈키호체, page=1, size=10, total=0",
                 # 검색어에 ', page=' 같은 글자가 있어도 뒤에서부터 읽는다
                 p + "책 후보 검색: query=a, page=9, size=3, b, page=1, size=10, total=0",
                 p + "책 후보 검색: query=해리포터, page=1, size=10, total=212",
                 p + "책 후보 검색: query=해리포터, page=2, size=10, total=212",
                 p + "책 후보 검색: query=9791141691370, page=1, size=1, total=0"]
        s = r.summarize_app_log(lines)
        self.assertEqual((s.search_box, s.search_zero), (3, 2))
        self.assertEqual(s.zero_queries, ["돈키호체", "a, page=9, size=3, b"])

    def test_예산_로그는_공급자_이름만_잡고_검색어는_찍지_않는다(self):
        # 카카오가 실패하면 KakaoBookClient가 query=를 그대로 남긴다 — 검색어에 예산 문구가 들어 있어도 보고서·Slack에 안 나간다
        p = "2026-11-15T01:00:00.000Z  WARN 1 --- [checkbook] [x] c.c.c.k.KakaoBookClient : "
        lines = [p + "카카오 검색 실패: query=a: 내주소010-1234 하루 예산 차단선 도달 — 자정, status=500",
                 p + "카카오 검색 실패: query=b: 내주소010 오늘 호출 1회 — 하루 한도 2의 80% 도달, status=500",
                 "... c.c.c.r.ExternalCallBudget : yes24 하루 예산 차단선 도달 — 자정(KST)까지 사용자 요청 호출을 막음"]
        s = r.summarize_app_log(lines)
        self.assertEqual((s.budget_blocked, s.budget_warned), (["yes24"], []))

    def test_앱_로그가_0줄이면_수집_안_됨(self):
        # 매일 도는 스케줄(인기 도서 갱신)이 로그를 남기므로 하루 0줄은 수집 문제로 본다
        self.assertFalse(r.summarize_app_log([]).alive)


PROM = """# HELP process_start_time_seconds x
process_start_time_seconds 1.7631504E9
yes24_permit_wait_seconds_count 10.0
yes24_permit_wait_seconds_sum 0.5
yes24_permit_wait_seconds_max 0.12
yes24_rate_limited_total{by="self",kind="second"} 3.0
yes24_rate_limited_total{by="server",kind="day"} 0.0
search_section_total{reason="NONE",section="YES24",status="SUCCESS"} 90.0
search_section_total{reason="TIMEOUT",section="YES24",status="FAILED"} 2.0
search_section_total{reason="NOT_STANDARD",section="PUBLIC_LIBRARY",status="SKIPPED"} 5.0
library_batch_items_total{state="AVAILABLE"} 30.0
library_batch_items_total{state="NOT_HELD"} 70.0
http_client_requests_seconds_count{client_name="data4library.kr",error="none",exception="none",method="GET",outcome="SUCCESS",status="200",uri="/api/bookExist?authKey={key}&libCode={code}&isbn13={isbn}&format=json"} 25.0
http_client_requests_seconds_count{client_name="data4library.kr",error="none",exception="none",method="GET",outcome="SUCCESS",status="200",uri="/api/loanItemSrch?authKey={key}&pageNo=1&pageSize={size}&format=json"} 4.0
external_budget_limit{kind="block",provider="yes24"} 19000.0
external_budget_limit{kind="daily",provider="yes24"} 20000.0
external_budget_limit{kind="block",provider="datanaru"} 28500.0
external_budget_rejected_total{provider="yes24"} 1.0
external_budget_sync_failures_total 0.0
"""


class MetricsTest(unittest.TestCase):

    def test_프로메테우스_글을_읽는다(self):
        samples = r.parse_prometheus(PROM)
        self.assertIn(("yes24_rate_limited_total", {"by": "self", "kind": "second"}, 3.0), samples)

    def test_앱_시작_뒤_합계를_정리한다(self):
        m = r.summarize_metrics({"blue": r.parse_prometheus(PROM)})
        self.assertEqual(m.slots, ["blue"])
        self.assertEqual(m.started_at, dt.datetime.fromtimestamp(1.7631504e9, dt.timezone.utc))
        self.assertEqual(m.permit_wait, (10, 0.05, 0.12))  # 건수, 평균 초, 최대 초
        self.assertEqual(m.yes24_rate_limited, {"self/second": 3})
        self.assertEqual(m.section, {"YES24": {"SUCCESS": 90, "FAILED": 2},
                                     "PUBLIC_LIBRARY": {"SKIPPED": 5}})
        # 적중률 근사 = 1 - bookExist 호출 / 배치 기관 수 = 1 - 25/100
        self.assertAlmostEqual(m.hit_rate, 0.75)
        self.assertEqual(m.block_limits, {"yes24": 19000, "datanaru": 28500})
        self.assertEqual(m.budget_rejected, {"yes24": 1})
        self.assertEqual(m.sync_failures, 0)

    def test_좌표_없는_도서관_칸_SKIPPED는_뺀다(self):
        # 상세 화면은 좌표 없이 불러 상세마다 찍힌다(설계대로) — 섞이면 진짜 새 SKIPPED가 묻힌다
        prom = PROM + 'search_section_total{reason="NO_LOCATION",section="PUBLIC_LIBRARY",status="SKIPPED"} 61.0\n'
        m = r.summarize_metrics({"blue": r.parse_prometheus(prom)})
        self.assertEqual(m.section["PUBLIC_LIBRARY"], {"SKIPPED": 5})

    def test_bookExist는_base_url_경로가_붙어도_센다(self):
        m = r.summarize_metrics({"blue": r.parse_prometheus(PROM)})
        self.assertEqual(m.book_exist_calls, 25)  # loanItemSrch 4건은 빼고

    def test_NaN_게이지에_멈추지_않는다(self):
        m = r.summarize_metrics({"blue": r.parse_prometheus(
            'process_start_time_seconds 1.7E9\nexternal_budget_limit{kind="block",provider="yes24"} NaN\n'
            'ratelimit_client_rejected_total 7.0\n')})
        self.assertEqual(m.block_limits, {"yes24": 0})
        self.assertEqual(m.client_rejected_total, 7)

    def test_배치가_없으면_적중률은_없다(self):
        text = "process_start_time_seconds 1.7E9\nlibrary_batch_items_total{state=\"AVAILABLE\"} 0\n"
        self.assertIsNone(r.summarize_metrics({"blue": r.parse_prometheus(text)}).hit_rate)

    def test_지표가_하나도_없는_응답은_수집_안_됨(self):
        m = r.summarize_metrics({"blue": r.parse_prometheus("<html>502 Bad Gateway</html>")})
        self.assertFalse(m.alive)
        self.assertIn("지표가 없음", m.note)

    def test_한_칸만_지표가_빠져도_합계는_모름이다(self):
        # CodeRabbit #87: blue 정상 + green 오류 페이지면 blue 값만으로 실패 0을 믿으면 안 된다
        m = r.summarize_metrics({"blue": r.parse_prometheus(PROM + 'external_budget_used{provider="yes24"} 0\n'),
                                 "green": r.parse_prometheus("<html>error</html>")})
        self.assertTrue(m.alive)
        self.assertIsNone(m.sync_failures)
        self.assertIsNone(m.today_used)
        self.assertIn("칸 green 응답에 지표 없음", m.note)

    def test_한_칸만_지표가_빠지면_예산은_미확정(self):
        prom = {"blue": r.parse_prometheus(PROM), "green": r.parse_prometheus("<html>error</html>")}

        class TwoSlots(FakeSources):
            def prometheus(self):
                return prom
        rep = r.build_report(DAY, TwoSlots())
        self.assertIn("미확정 — 칸 green 응답에 지표 없음", rep.budget.note)

    def test_0시_뒤에_뜬_칸이_정상이어도_다른_칸이_깨졌으면_예산은_미확정(self):
        # CodeRabbit #87 후속: 깨진 칸은 시작 시각을 몰라 로그만으로 판정할 수 없다
        late = PROM.replace("process_start_time_seconds 1.7631504E9",
                            f"process_start_time_seconds {START.timestamp() + 3600}")
        prom = {"blue": r.parse_prometheus(late), "green": r.parse_prometheus("<html>error</html>")}

        class TwoSlots(FakeSources):
            def prometheus(self):
                return prom
        rep = r.build_report(DAY, TwoSlots(sync_events=["Started CheckbookApplication in 20 seconds"]))
        self.assertIn("칸 green 응답에 지표 없음", rep.budget.note)

    def test_동기화_지표가_없으면_0이_아니라_모름이다(self):
        m = r.summarize_metrics({"blue": r.parse_prometheus("process_start_time_seconds 1.7E9\n")})
        self.assertIsNone(m.sync_failures)
        self.assertIsNone(m.today_used)

    def test_칸이_하나도_없으면_수집_안_됨(self):
        self.assertFalse(r.summarize_metrics({}).alive)


class BudgetTest(unittest.TestCase):

    def test_공급자와_전자도서관을_나눈다(self):
        b = r.summarize_budget([("YES24", 120), ("DATANARU", 3000), ("elibrary:12", 3), ("elibrary:40", 1)],
                               last_update_epoch=END.timestamp() + 60, window_end=END)
        self.assertTrue(b.alive)
        self.assertEqual(b.providers, {"yes24": 120, "datanaru": 3000})
        self.assertEqual((b.elibrary_sites, b.elibrary_calls), (2, 4))

    def test_행이_있어도_그_뒤_기록이_없으면_미확정이다(self):
        b = r.summarize_budget([("YES24", 120)], last_update_epoch=END.timestamp() - 3600, window_end=END)
        self.assertTrue(b.alive)
        self.assertTrue(b.note.startswith("미확정"))

    def test_어제_행이_없어도_동기화가_뒤에_돌았으면_0이다(self):
        b = r.summarize_budget([], last_update_epoch=END.timestamp() + 60, window_end=END)
        self.assertTrue(b.alive)
        self.assertEqual(b.providers, {})

    def test_어제_행이_없고_동기화도_멈췄으면_수집_안_됨(self):
        b = r.summarize_budget([], last_update_epoch=START.timestamp() - 60, window_end=END)
        self.assertFalse(b.alive)

    def test_갱신_기록이_아예_없으면_수집_안_됨(self):
        b = r.summarize_budget([], last_update_epoch=None, window_end=END)
        self.assertFalse(b.alive)
        self.assertIn("기록 없음", b.note)


class ReadLogsTest(unittest.TestCase):

    def test_잘린_gz_하나가_나머지_파일을_버리게_하지_않는다(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "access.log"), "w") as f:
                f.write("오늘 줄\n")
            with gzip.open(os.path.join(d, "access.log.2.gz"), "wt") as f:
                f.write("x" * 1000)
            with open(os.path.join(d, "access.log.2.gz"), "r+b") as f:
                f.truncate(30)
            an_hour_ago = dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=1)
            lines, failed = r._read_logs(os.path.join(d, "access.log*"), an_hour_ago)
            self.assertEqual(lines, ["오늘 줄"])
            self.assertEqual(failed, ["access.log.2.gz(EOFError)"])  # 창 시작 뒤에 수정된 파일이라 창의 줄이 있었을 수 있다

    def test_창_전에_끝난_파일은_못_읽어도_일부로_치지_않는다(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "access.log"), "w") as f:
                f.write("오늘 줄\n")
            old = os.path.join(d, "access.log.9.gz")
            with open(old, "wb") as f:
                f.write(b"not gzip")
            os.utime(old, (START.timestamp() - 86400, START.timestamp() - 86400))
            self.assertEqual(r._read_logs(os.path.join(d, "access.log*"), START)[1], [])

    def test_하나도_못_읽으면_실패(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(OSError):
                r._read_logs(os.path.join(d, "access.log*"), START)


class FakeSources:
    """원천 하나씩 죽여 볼 수 있는 가짜"""

    def __init__(self, budget_last=None, prom=PROM, partial_files=(), sync_events=(), access_extra=(), app_extra=(),
                 **dead):
        self.dead = dead
        self.access_extra, self.app_extra = list(access_extra), list(app_extra)
        self.sync_events = list(sync_events)
        self.partial_files = list(partial_files)
        self.budget_last = END.timestamp() + 30 if budget_last is None else budget_last
        self.prom = prom

    def _check(self, name):
        if self.dead.get(name):
            raise OSError(f"{name} 읽기 실패(시험)")

    def access_lines(self, start):
        self._check("access")
        return self.access_list(), self.partial_files

    def access_list(self):
        return [access("203.0.113.1", utc(1), "/api/search?code=1"),
                access("203.0.113.1", utc(2), "/api/search?code=2"),
                access("198.51.100.9", utc(3), "/api/health"), *self.access_extra]

    def error_lines(self, start):
        self._check("error")
        return [], []

    def server_tz(self):
        return dt.timezone.utc

    def app_lines(self, start, end):
        self._check("app")
        return ["2026-11-15T01:00:00.000Z  INFO 1 --- [checkbook] [x] c : 통합 검색: code=1, standard=true",
                *self.app_extra]

    def budget(self, day):
        self._check("db")
        return [("YES24", 950), ("DATANARU", 100)], self.budget_last

    def budget_sync_events(self, start):
        self._check("sync_log")
        return self.sync_events

    def prometheus(self):
        self._check("actuator")
        return {"green": r.parse_prometheus(self.prom)}


class ReportTest(unittest.TestCase):

    def test_모든_원천이_살아_있으면_표_한_행에_값이_다_있다(self):
        rep = r.build_report(DAY, FakeSources())
        row = r.markdown_row(rep)
        self.assertTrue(row.startswith("| 2026-11-15 | 2 |"))
        self.assertIn("5.0%", row)  # YES24 950 / 19000
        self.assertNotIn("수집 안 됨", row)
        self.assertEqual(row.count("|"), len(r.ROW_HEADER) + 1)

    def test_원천이_죽으면_값_대신_수집_안_됨을_찍고_나머지는_낸다(self):
        rep = r.build_report(DAY, FakeSources(db=True, access=True))
        text = r.render(rep)
        row = r.markdown_row(rep)
        self.assertIn("DB", rep.missing)
        self.assertIn("Nginx 접근 로그", rep.missing)
        self.assertIn("수집 안 됨", text)
        self.assertIn("db 읽기 실패(시험)", text)  # 왜 못 모았는지 보인다
        self.assertIn("수집 안 됨", row)
        self.assertIn("밀리", text)  # 앱 로그 쪽은 그대로 나온다

    def test_DB만_죽으면_예산_절에_수집_안_됨이_나온다(self):
        text = r.render(r.build_report(DAY, FakeSources(db=True)))
        budget = text.split("[예산]")[1].split("[제한]")[0]
        self.assertIn("수집 안 됨", budget.splitlines()[1])
        self.assertIn("동기화 실패(앱이 뜬 뒤): 0", budget)

    def test_액추에이터만_죽으면_DB_값은_그대로고_동기화_실패만_수집_안_됨(self):
        text = r.render(r.build_report(DAY, FakeSources(actuator=True)))
        budget = text.split("[예산]")[1].split("[제한]")[0]
        self.assertIn("yes24 950", budget)
        self.assertIn("동기화 실패(앱이 뜬 뒤): 수집 안 됨(액추에이터)", budget)

    def test_자정_뒤_기록이_없어도_오늘_쓴_양이_0이면_확정이다(self):
        # 화~일 아침: 새벽 예약 호출이 없고 사용자도 아직 없다
        rep = r.build_report(DAY, FakeSources(budget_last=END.timestamp() - 600,
                                              prom=PROM + 'external_budget_used{provider="yes24"} 0.0\n'))
        self.assertEqual(rep.budget.note, "")
        self.assertNotIn("미확정", r.markdown_row(rep))

    def test_자정_뒤_기록이_없는데_오늘_쓴_양이_있으면_미확정(self):
        rep = r.build_report(DAY, FakeSources(budget_last=END.timestamp() - 600,
                                              prom=PROM + 'external_budget_used{provider="yes24"} 12.0\n'))
        self.assertIn("미확정", r.markdown_row(rep))

    def test_일부_파일을_못_읽으면_정상이_아니라_일부로_표시한다(self):
        rep = r.build_report(DAY, FakeSources(partial_files=["access.log.1(PermissionError)"]))
        self.assertIn("Nginx 접근 로그: 일부만", r.render(rep))
        self.assertIn("Nginx 접근 로그(일부)", r.markdown_row(rep))

    def test_자정_뒤_기록이_있어도_동기화_실패가_있으면_미확정(self):
        # 행마다 저장하다 첫 실패에서 멈추므로 다른 공급자 행만 자정 뒤에 쓰였을 수 있다
        prom = PROM.replace("external_budget_sync_failures_total 0.0", "external_budget_sync_failures_total 2.0")
        rep = r.build_report(DAY, FakeSources(prom=prom))
        self.assertIn("미확정", r.markdown_row(rep))
        self.assertIn("동기화 실패 2회", r.render(rep))

    def test_액추에이터가_없으면_예산은_미확정(self):
        rep = r.build_report(DAY, FakeSources(actuator=True))
        self.assertIn("950 미확정", r.render(rep))

    def test_동기화_지표가_응답에_없으면_예산은_미확정(self):
        prom = PROM.replace("external_budget_sync_failures_total 0.0\n", "")
        rep = r.build_report(DAY, FakeSources(prom=prom))
        self.assertIn("응답에 동기화 실패 지표가 없음", rep.budget.note)

    def test_전날_실패_중_재시작해_카운터가_0이어도_종료_로그로_미확정(self):
        # CodeRabbit #87: 실패 중 종료하면 증가분을 버리고, 새 프로세스의 카운터는 0부터다
        restarted = PROM.replace("process_start_time_seconds 1.7631504E9",
                                 f"process_start_time_seconds {END.timestamp() + 3600}")
        rep = r.build_report(DAY, FakeSources(prom=restarted, sync_events=[
            "... WARN ... 공급자 예산 DB 동기화가 실패 중이라 종료 때 쓰지 않음 — 이번 칸의 미반영 증가분은 잃는다"]))
        self.assertIn("미확정", r.markdown_row(rep))
        self.assertIn("종료 때 미반영 로그 1줄", rep.budget.note)

    def test_0시_뒤_정상_배포는_확정(self):
        # 카운터만으로 보면 배포한 날마다 거짓 미확정이 된다 — 새 칸 시작 + 옛 칸 정상 종료면 빠진 몫이 없다
        restarted = PROM.replace("process_start_time_seconds 1.7631504E9",
                                 f"process_start_time_seconds {START.timestamp() + 3600}")
        rep = r.build_report(DAY, FakeSources(prom=restarted, sync_events=[
            "... INFO ... Started CheckbookApplication in 21.3 seconds (process running for 23.0)",
            "... INFO ... Graceful shutdown complete"]))
        self.assertEqual(rep.budget.note, "")

    def test_0시_뒤_강제_종료가_있었으면_미확정(self):
        # CodeRabbit #87: 실패가 0시 전에 시작되고 SIGKILL로 끝나면 종료 로그도 없이 증가분을 잃는다
        restarted = PROM.replace("process_start_time_seconds 1.7631504E9",
                                 f"process_start_time_seconds {START.timestamp() + 3600}")
        rep = r.build_report(DAY, FakeSources(prom=restarted, sync_events=[
            "... INFO ... Started CheckbookApplication in 21.3 seconds (process running for 23.0)"]))
        self.assertIn("앱 시작 1회에 정상 종료 0회", rep.budget.note)

    def test_0시_뒤에_떴는데_시작_로그가_없으면_미확정(self):
        restarted = PROM.replace("process_start_time_seconds 1.7631504E9",
                                 f"process_start_time_seconds {START.timestamp() + 3600}")
        rep = r.build_report(DAY, FakeSources(prom=restarted))
        self.assertIn("시작 로그가 없음", rep.budget.note)

    def test_전환_중이라_두_칸이_떠_있으면_옛_칸_종료는_아직_없어도_된다(self):
        both = {"blue": r.parse_prometheus(PROM),
                "green": r.parse_prometheus(PROM.replace("process_start_time_seconds 1.7631504E9",
                                                         f"process_start_time_seconds {START.timestamp() + 3600}"))}
        rep = r.Report(DAY, budget=r.summarize_budget([("YES24", 1)], END.timestamp() + 60, END),
                       metrics=r.summarize_metrics(both),
                       sync_events=["Started CheckbookApplication in 20 seconds"])
        r._check_budget(rep)
        self.assertEqual(rep.budget.note, "")

    def test_동기화_로그를_못_읽으면_예산은_미확정(self):
        rep = r.build_report(DAY, FakeSources(sync_log=True))
        self.assertIn("앱 로그로 동기화 실패를 확인 못 함", rep.budget.note)

    def test_IP_원문은_출력에_나오지_않는다(self):
        rep = r.build_report(DAY, FakeSources())
        out = r.render(rep) + r.markdown_row(rep)
        self.assertNotIn("203.0.113.1", out)
        self.assertNotIn("198.51.100.9", out)


SEARCH_LOG = ("2026-11-15T01:00:00.000Z  INFO 1 --- [checkbook] [x] BookSearchService : "
              "책 후보 검색: query={q}, page=1, size=10, total={t}")


def busy_day(**kw):
    """맞다의 기준 1을 볼 하루: 상세 2(아래 FakeSources) + 검색창 2(0건 1) + 비컨 + 응답 시간 + 5xx 하나"""
    return FakeSources(
        access_extra=[access("203.0.113.1", utc(2, 10), "/api/search?code=3", rt="1.130"),
                      access("203.0.113.1", utc(2, 11), "/api/search?code=4", status=502, rt="0.010"),
                      access("203.0.113.1", utc(2, 12), "/api/books/search?q=x&page=1&size=10"),
                      access("203.0.113.1", utc(2, 13), "/api/books/search?q=y&page=1&size=10"),
                      access("203.0.113.1", utc(2, 14), "/ev?t=visit&r=new&lib=0", status=204, method="POST")],
        app_extra=[SEARCH_LOG.format(q="돈키호체", t=0), SEARCH_LOG.format(q="해리포터", t=212)], **kw)


class SummaryLineTest(unittest.TestCase):

    def test_원천이_모두_정상이면_한_줄에_그날_상태가_다_있다(self):
        line = r.summary_line(r.build_report(DAY, busy_day()))
        self.assertTrue(line.startswith("✅ 11-15(일) "), line)  # 2026-11-15는 일요일
        for part in ("상세 3", "검색 2(0건 1)", "ID 없는 신호 1", "상세 p95 1.13초", "5xx 1", "섹션 실패 0", "예산 최대 5.0%"):
            self.assertIn(part, line)

    def test_수집이_안_된_원천이_있으면_경고와_이름이_맨_앞에_온다(self):
        line = r.summary_line(r.build_report(DAY, busy_day(db=True)))
        self.assertTrue(line.startswith("⚠️ 11-15(일) 수집 안 됨: DB · "), line)
        self.assertNotIn("예산 최대", line)
        self.assertIn("상세 3", line)  # 다른 원천 값은 그대로

    def test_일부만_읽은_원천도_경고한다(self):
        line = r.summary_line(r.build_report(DAY, busy_day(partial_files=["access.log.1(PermissionError)"])))
        self.assertTrue(line.startswith("⚠️ 11-15(일) 일부만: Nginx 접근 로그 · "), line)

    def test_예산이_미확정이면_요약에도_붙는다(self):
        line = r.summary_line(r.build_report(DAY, busy_day(actuator=True)))
        self.assertIn("수집 안 됨: 액추에이터", line)
        self.assertNotIn("예산 최대", line)  # 차단선(액추에이터)을 몰라 비율을 못 낸다
        prom = PROM.replace("external_budget_sync_failures_total 0.0", "external_budget_sync_failures_total 2.0")
        self.assertIn("예산 최대 5.0% 미확정", r.summary_line(r.build_report(DAY, busy_day(prom=prom))))

    def test_차단선이_모두_0이어도_요약_줄이_나온다(self):
        prom = PROM.replace('external_budget_limit{kind="block",provider="yes24"} 19000.0',
                            'external_budget_limit{kind="block",provider="yes24"} 0.0').replace(
            'external_budget_limit{kind="block",provider="datanaru"} 28500.0',
            'external_budget_limit{kind="block",provider="datanaru"} 0.0')
        line = r.summary_line(r.build_report(DAY, busy_day(prom=prom)))
        self.assertNotIn("예산 최대", line)
        self.assertIn("상세 3", line)

    def test_검색_로그가_없는데_접근_로그에_첫_쪽_검색이_있으면_0이_아니라_모름(self):
        # 앱 로그 문구가 바뀌면 검색이 0으로 보인다 — 숨기지 않는다
        src = busy_day()
        src.app_extra = []
        rep = r.build_report(DAY, src)
        self.assertIn("검색 모름", r.summary_line(rep))
        self.assertIn("'책 후보 검색' 줄이 없음", r.render(rep))


class RenderTest(unittest.TestCase):

    def test_새_절이_나오고_앱이_뜬_뒤_합계는_재가동_기록_행_바로_위에_있다(self):
        text = r.render(r.build_report(DAY, busy_day()))
        self.assertEqual(text.splitlines()[0], r.summary_line(r.build_report(DAY, busy_day())))
        for head in ("[방문]", "[검색창]", "[응답 시간]"):
            self.assertIn(head, text)
        self.assertIn("광고 차단", text.split("[방문]")[1].splitlines()[0])
        self.assertIn("검색 2, 0건 1 (50.0%)", text)
        order = [text.index(h) for h in ("[결과 품질]", "[앱이 뜬 뒤 합계]", "[재가동 기록에 붙일 한 행]")]
        self.assertEqual(order, sorted(order))

    def test_비컨_거절은_접근_로그의_429로_센다(self):
        # /ev는 오류 로그를 남기지 않는다(deploy/nginx/checkbook.conf) — Nginx 거절(오류 로그)에서 조용히 빠지지 않게
        src = busy_day()
        src.access_extra += [ev("t=visit&lib=0", status=429), ev("t=visit&lib=0", status=429)]
        self.assertIn("비컨 거절(접근 로그 429): 2회", r.render(r.build_report(DAY, src)))

    def test_응답_시간_줄은_표본이_작으면_p99를_참고로_적는다(self):
        self.assertEqual(r.latency_cell([0.1, 0.2, 0.3]), "n=3 p50 0.20 p95 0.30 p99 0.30(참고)")
        self.assertEqual(r.latency_cell([i / 100 for i in range(1, 101)]), "n=100 p50 0.50 p95 0.95 p99 0.99")
        self.assertEqual(r.latency_cell([]), "n=0")

    def test_0건_검색어는_따로_요청할_때만_찍는다(self):
        rep = r.build_report(DAY, busy_day())
        self.assertNotIn("돈키호체", r.render(rep))
        self.assertIn("돈키호체", r.render(rep, show_zero_queries=True))


class VisitorBeaconTest(unittest.TestCase):
    """브라우저 ID로 센다(설계 notes/plans/2026-12-08-방문자-익명ID-설계.md, 다음 PR에서 화면이 ID를 싣는다)"""

    def beacon(self, *lines):
        return r.summarize_access(list(lines), START, END).beacon

    def test_같은_ID의_여러_줄은_한_브라우저다(self):
        b = self.beacon(ev(f"t=visit&lib=0&id={vid(1)}"), ev(f"t=act&k=search&id={vid(1)}"),
                        ev(f"t=act&k=detail&id={vid(1)}"), ev(f"t=visit&lib=0&id={vid(1)}"))
        self.assertEqual((len(b.visitors), len(b.active), b.no_id), (1, 1, 0))

    def test_방문은_홈만_본_브라우저도_DAU는_검색이나_상세를_연_브라우저만(self):
        b = self.beacon(ev(f"t=visit&lib=0&id={vid(1)}"),  # 홈만 보고 나감
                        ev(f"t=visit&lib=0&id={vid(2)}"), ev(f"t=act&k=search&id={vid(2)}"),
                        ev(f"t=act&k=detail&id={vid(3)}"),  # 공유 링크로 상세에 바로 옴
                        ev(f"t=out&k=map&id={vid(4)}"),
                        ev(f"t=act&k=zz&id={vid(5)}"))  # 모르는 활동 종류는 활성이 아니다
        self.assertEqual(len(b.visitors), 5)
        self.assertEqual(b.active, {vid(2), vid(3)})

    def test_UUID_모양이_아닌_ID는_ID_없음이다(self):
        b = self.beacon(ev("t=visit&lib=0&id=abc"), ev("t=act&k=search&id=" + "a" * 36),
                        ev(f"t=act&k=search&id={vid(1)}x"), ev("t=act&k=search&id="), ev("t=act&k=search"),
                        # 키를 인코딩한 id는 장기 사본(noip.py)이 해시하지 못한다 → 보고서도 원문 키 'id'만 읽는다
                        ev(f"t=act&k=search&%69d={vid(2)}"), ev(f"t=act&k=search&ID={vid(3)}"))
        self.assertEqual((len(b.visitors), len(b.active), b.no_id), (0, 0, 7))

    def test_대문자_UUID는_같은_ID로_본다(self):
        b = self.beacon(ev(f"t=act&k=search&id={vid(1).upper().replace('-4000-', '-4ABC-')}"),
                        ev(f"t=act&k=search&id={vid(1).replace('-4000-', '-4abc-')}"))
        self.assertEqual(len(b.active), 1)

    def test_화면_오류의_ID는_세지_않는다(self):
        b = self.beacon(ev(f"t=err&m=x&at=y&id={vid(1)}"))
        self.assertEqual((b.errors, len(b.visitors), b.no_id), (1, 0, 0))

    def test_상세에서_바깥으로_간_브라우저(self):
        b = self.beacon(ev(f"t=act&k=detail&id={vid(1)}"), ev(f"t=out&k=yes24&id={vid(1)}"),
                        ev(f"t=act&k=detail&id={vid(2)}"),
                        ev(f"t=act&k=detail&id={vid(3)}"), ev(f"t=out&k=map&id={vid(3)}"), ev(f"t=out&k=elib&id={vid(3)}"),
                        ev(f"t=out&k=map&id={vid(4)}"))  # 상세를 안 연 브라우저의 바깥 이동은 분자에 없다
        self.assertEqual(r.detail_to_out(b), (2, 3))

    def test_내_도서관_설정은_브라우저_수로_센다(self):
        b = self.beacon(ev(f"t=visit&lib=1&id={vid(1)}"), ev(f"t=visit&lib=1&id={vid(1)}"),
                        ev(f"t=visit&lib=0&id={vid(2)}"), ev("t=visit&lib=1"))
        self.assertEqual(len(b.with_lib), 1)


def id_day(n, active=(), visitors=()):
    """그날 /ev 줄: active는 검색한 ID 번호, visitors는 홈만 본 ID 번호"""
    return [ev(f"t=act&k=search&id={vid(i)}", at=utc(2, n)) for i in active] + \
        [ev(f"t=visit&lib=0&id={vid(i)}", at=utc(2, n)) for i in visitors]


def lib(s="GOAL", w=1, f=640, e=1310, h=5, u=0):
    """화면이 보내는 t=lib 쿼리(frontend/src/utils/beacon.ts libParams)"""
    return f"t=lib&w={w}&s={s}&f={f}&fb=1&mb=330&e={e}&bc=2&c=10&h={h}&u={u}"


class LibraryBeaconTest(unittest.TestCase):

    def count(self, *queries):
        return r.summarize_access([ev(q) for q in queries], START, END).beacon.library

    def test_2초_넘음은_첫_결과_시각으로_결과_없이_떠났으면_그때까지로_본다(self):
        s = self.count(lib(f=2000), lib(f=2001), lib(f=500, e=9000),  # 첫 결과가 빨랐으면 끝이 늦어도 아니다
                       lib("LEFT", f="-", e=2001, h=0), lib("USER", f="-", e=2001, h=0), lib("USER", f="-", e=1500, h=0))
        self.assertEqual((s.rounds, s.slow), (6, 3))

    def test_미확정은_오류로_끝났거나_확인_못_한_곳이_있는_0곳이다(self):
        s = self.count(lib("ERROR", h=0), lib("TIME", h=0), lib("EXHAUSTED", h=0, u=1), lib("ROUND_LIMIT", h=0, u=3),
                       lib("EXHAUSTED", h=0), lib("ROUND_LIMIT", h=0),  # 확정 미소장
                       lib("ERROR", h=1), lib("TIME", h=2, u=1),  # 찾았으면 미확정이 아니다
                       lib("LEFT", f="-", h=0), lib("USER", f="-", h=0, u=1))  # 떠남·중지는 따로
        self.assertEqual((s.rounds, s.unsettled, s.not_held, s.left, s.partial), (10, 4, 2, 1, 1))

    def test_느리면서_미확정이면_두_지표에_모두_센다(self):
        s = self.count(lib("TIME", f=9000, e=9000, h=0))
        self.assertEqual((s.slow, s.unsettled), (1, 1))

    def test_결과를_보고_떠난_것은_이탈이_아니다(self):
        self.assertEqual(self.count(lib("LEFT", f=400, e=900, h=1)).left, 0)

    def test_더_찾기는_따로_센다(self):
        s = self.count(lib(), lib("ERROR", w=2, f=9000, h=0))
        self.assertEqual((s.rounds, s.more, s.slow, s.unsettled), (1, 1, 0, 0))

    def test_약속과_다른_줄은_세지_않고_따로_알린다(self):
        s = self.count(lib("NEW_STOP"), lib(w=3), lib(f="abc"), lib(h=""), "t=lib")
        self.assertEqual((s.rounds, s.malformed), (0, 5))
        rep = r.build_report(DAY, FakeSources(access_extra=[ev("t=lib&s=NEW_STOP")]))
        self.assertIn("형식이 다른 줄 1", r.render(rep))

    def test_화면이_보내는_멈춘_이유를_모두_안다(self):
        # 화면에 이유가 늘면 여기서 걸린다(안 걸리면 그 탐색이 통계에서 빠진다)
        root = os.path.join(os.path.dirname(__file__), "..", "..", "..", "frontend", "src")
        with open(os.path.join(root, "components", "library", "nearbyExplorer.ts"), encoding="utf-8") as f:
            stops = f.read().split("export type ExploreStop =")[1].split("export interface")[0]
        with open(os.path.join(root, "types", "index.ts"), encoding="utf-8") as f:
            server = f.read().split("export type BatchStopReason =")[1].split("export ")[0]
        names = set(re.findall(r"'([A-Z_]+)'", stops + server)) - {"NONE"}
        self.assertEqual(names | {"LEFT"}, set(r.LIB_ENDS))

    def test_방문과_DAU를_바꾸지_않는다(self):
        base = [f"t=act&k=search&id={vid(1)}"]
        a = r.summarize_access([ev(q) for q in base], START, END).beacon
        b = r.summarize_access([ev(q) for q in base + [lib(), lib() + f"&id={vid(2)}"]], START, END).beacon
        self.assertEqual((a.visitors, a.active, a.no_id), (b.visitors, b.active, b.no_id))
        self.assertEqual(b.library.rounds, 2)

    def test_보고서_칸에_건수와_비율이_나온다(self):
        rep = r.build_report(DAY, FakeSources(access_extra=[ev(q) for q in (
            lib(), lib(f=2500), lib("ERROR", h=0), lib("LEFT", f="-", h=0), lib(w=2))]))
        text = r.render(rep)
        self.assertIn("첫 탐색 4: 첫 결과 2초 넘음 1(25.0%) · 결과 미확정 1(25.0%) · 결과 전 이탈 1(25.0%)", text)
        self.assertIn("확정 미소장 0 · 찾았지만 일부 확인 못 함 0 / 더 찾기 1", text)
        self.assertNotIn("형식이 다른 줄", text)

    def test_신호가_없는_날은_비율_없이_0이다(self):
        text = r.render(r.build_report(DAY, FakeSources()))
        self.assertIn("첫 탐색 0: 첫 결과 2초 넘음 0 · 결과 미확정 0 · 결과 전 이탈 0", text)


class IdStoreTest(unittest.TestCase):
    """--id-store: 날짜별 활성 ID 파일(35일). DAU·MAU·이전 30일 이용"""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = os.path.join(self.dir.name, "sub", "active-ids.tsv")  # 폴더가 없으면 만든다
        # 35일 정리는 실제 날짜(KST 오늘) 기준이다. 시험은 DAY 다음 날을 오늘로 둔다(cron이 어제치를 도는 날)
        today = mock.patch.object(r, "_today_kst", lambda: DAY + dt.timedelta(days=1))
        today.start()
        self.addCleanup(today.stop)

    def seed(self, days):
        """{날짜: [ID 번호]} → 파일. 값이 None이면 상태 줄 없이 ID 줄만(쓰다 만 것처럼)"""
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        with open(self.path, "w") as f:
            for d, ids in sorted(days.items()):
                if ids is not None:
                    f.write(f"{d}\t#ok\t{len(ids)}\n")
                f.writelines(f"{d}\t{vid(i)}\n" for i in ids or ())

    def stored(self):
        with open(self.path) as f:
            return f.read()

    def run_day(self, lines, day=DAY, **kw):
        start, _ = r.day_window(day)
        shift = start - START  # 다른 날도 같은 시각으로
        moved = []
        for line in lines:
            m = r.ACCESS_RE.match(line)
            t = dt.datetime.strptime(m["time"], "%d/%b/%Y:%H:%M:%S %z") + shift
            moved.append(line.replace(m["time"], f"{t:%d/%b/%Y:%H:%M:%S} +0000"))
        return r.build_report(day, FakeSources(access_extra=moved, **kw), id_store=self.path)

    def test_ID가_없는_날은_수집_시작_전이라_쓰지_않는다(self):
        rep = self.run_day([ev("t=visit&r=new&lib=0")])
        self.assertFalse(os.path.exists(self.path))
        self.assertIsNone(rep.visitors.mau)
        self.assertIn("ID 없는 신호 1", r.summary_line(rep))
        self.assertNotIn("MAU", r.summary_line(rep))
        # 본문도 '방문 0 · DAU 0'(실제로 아무도 안 온 날)이 아니라 ID 수집 전으로 적는다
        body = r.render(rep).split("[방문]")[1].split("[검색창]")[0]
        self.assertNotIn("방문 0", body)
        self.assertIn("ID 수집 전", body)

    def test_수집_시작일보다_앞선_날을_다시_돌려도_쓰지_않는다(self):
        self.run_day(id_day(1, active=[1]))  # DAY에 수집 시작
        before = self.stored()
        rep = self.run_day([ev("t=visit&r=new&lib=0")], day=DAY - dt.timedelta(days=1))  # 옛 화면 신호만 있던 전날
        self.assertEqual(self.stored(), before)
        self.assertIsNone(rep.visitors.mau)

    def test_수집_시작일보다_앞선_날이라도_활성_ID가_있으면_쓴다(self):
        self.run_day(id_day(1, active=[1]))
        self.run_day(id_day(1, active=[2]), day=DAY - dt.timedelta(days=1))
        self.assertIn(f"{DAY - dt.timedelta(days=1)}\t#ok\t1", self.stored())

    def test_첫_ID가_온_날부터_쓰고_파일은_600이다(self):
        self.run_day(id_day(1, active=[1, 2], visitors=[3]))
        self.assertEqual(self.stored(), f"{DAY}\t#ok\t2\n{DAY}\t{vid(1)}\n{DAY}\t{vid(2)}\n")
        self.assertEqual(os.stat(self.path).st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(os.path.dirname(self.path)).st_mode & 0o777, 0o700)

    def test_수집은_활성_ID가_처음_온_날부터_시작한다(self):
        # 머지 뒤 확인용으로 손으로 보낸 visit·out 하나가 수집을 시작해 그 뒤 날을 '0명'으로 남기지 않게
        self.run_day(id_day(1, visitors=[3]) + [ev(f"t=out&k=map&id={vid(4)}")])
        self.assertFalse(os.path.exists(self.path))
        self.run_day(id_day(1, active=[1]))
        self.assertTrue(os.path.exists(self.path))

    def test_미래_날짜로_돌리면_ID_파일을_건드리지_않는다(self):
        self.seed({DAY - dt.timedelta(days=1): [1], DAY: [2]})
        before = self.stored()
        rep = self.run_day(id_day(1, active=[3]), day=DAY + dt.timedelta(days=400))
        self.assertEqual(self.stored(), before)
        self.assertIn("미래 날짜", r.render(rep))

    def test_옛_날짜를_다시_돌려도_최근_기록은_남는다(self):
        self.seed({DAY: [2]})
        self.run_day(id_day(1, active=[3]), day=DAY - dt.timedelta(days=10))
        self.assertIn(f"{DAY}\t{vid(2)}", self.stored())

    def test_그날을_기록하지_않았으면_MAU에_넣지_않는다(self):
        # 일부만 읽은 날의 활성은 기록에 없으니 MAU(며칠치와 같은 범위)에도 넣지 않는다
        self.seed({DAY - dt.timedelta(days=1): [1]})
        rep = self.run_day(id_day(1, active=[2, 3]), partial_files=["access.log.1(EOFError)"])
        self.assertEqual((rep.visitors.mau, rep.visitors.mau_days), (1, 1))

    def test_수집_첫날을_일부만_읽었으면_MAU는_수집_전이다(self):
        rep = self.run_day(id_day(1, active=[1]), partial_files=["access.log.1(EOFError)"])
        self.assertIsNone(rep.visitors.mau)
        self.assertNotIn("MAU", r.summary_line(rep))

    def test_쓰다_남은_임시_파일은_다음_실행이_지운다(self):
        os.makedirs(os.path.dirname(self.path))
        left = self.path + ".tmp"
        with open(left, "w") as f:
            f.write(f"{DAY}\t{vid(9)}\n")
        self.run_day([ev("t=visit&lib=0")])  # 수집 전이라 본 파일은 쓰지 않는 날에도
        self.assertFalse(os.path.exists(left))

    def test_시작한_뒤로는_활성_0명인_날도_ok_0으로_남긴다(self):
        self.seed({DAY - dt.timedelta(days=1): [1]})
        self.run_day([])
        self.assertIn(f"{DAY}\t#ok\t0\n", self.stored())

    def test_접근_로그를_일부만_읽은_날은_쓰지_않고_사유를_남긴다(self):
        self.seed({DAY - dt.timedelta(days=1): [1]})
        before = self.stored()
        rep = self.run_day(id_day(1, active=[1, 2]), partial_files=["access.log.1(PermissionError)"])
        self.assertEqual(self.stored(), before)
        self.assertIn("쓰지 않음", r.render(rep))

    def test_접근_로그가_죽은_날은_쓰지_않는다(self):
        self.seed({DAY - dt.timedelta(days=1): [1]})
        before = self.stored()
        self.run_day([], access=True)
        self.assertEqual(self.stored(), before)

    def test_일부만_읽은_재실행이_정상_기록을_덮지_않는다(self):
        self.run_day(id_day(1, active=[1, 2, 3]))
        before = self.stored()
        self.run_day(id_day(1, active=[1]), partial_files=["access.log.1(EOFError)"])
        self.assertEqual(self.stored(), before)

    def test_같은_날짜를_다시_돌리면_그_날짜만_바꾼다(self):
        yday = DAY - dt.timedelta(days=1)
        self.seed({yday: [7], DAY: [1, 2, 3]})
        self.run_day(id_day(1, active=[4]))
        self.assertEqual(self.stored(), f"{yday}\t#ok\t1\n{yday}\t{vid(7)}\n{DAY}\t#ok\t1\n{DAY}\t{vid(4)}\n")

    def test_35일_지난_줄은_지운다(self):
        self.seed({DAY - dt.timedelta(days=35): [1], DAY - dt.timedelta(days=34): [2]})
        self.run_day(id_day(1, active=[3]))
        self.assertNotIn(str(DAY - dt.timedelta(days=35)), self.stored())
        self.assertIn(f"{DAY - dt.timedelta(days=34)}\t{vid(2)}", self.stored())

    def test_쓰지_않는_날에도_35일_지난_줄은_지운다(self):
        self.seed({DAY - dt.timedelta(days=40): [1], DAY - dt.timedelta(days=1): [2]})
        self.run_day([], partial_files=["access.log.1(EOFError)"])
        self.assertNotIn(str(DAY - dt.timedelta(days=40)), self.stored())
        self.assertNotIn(f"{DAY}\t", self.stored())

    def test_MAU는_최근_30일_활성_ID이고_며칠치인지_함께(self):
        self.seed({DAY - dt.timedelta(days=29): [1], DAY - dt.timedelta(days=30): [2],  # 30일 전은 MAU 밖
                   DAY - dt.timedelta(days=3): [1, 3], DAY - dt.timedelta(days=2): None})  # 상태 줄 없는 날은 누락
        with open(self.path, "a") as f:
            f.write(f"{DAY - dt.timedelta(days=2)}\t{vid(9)}\n")
        rep = self.run_day(id_day(1, active=[3, 4]))
        h = rep.visitors
        self.assertEqual((h.mau, h.mau_days), (3, 3))  # ID 1·3·4, 29일 전·3일 전·오늘
        self.assertIn("MAU 3(3일)", r.summary_line(rep))  # 30일이 안 찼으면 며칠치인지 붙인다
        self.assertIn("MAU(최근 30일, 같은 기준) 3 (30일 중 3일 집계)", r.render(rep))

    def test_이전_30일에도_이용은_오늘_DAU_중_이전_30일_기록에_있는_ID(self):
        self.seed({DAY - dt.timedelta(days=31): [1], DAY - dt.timedelta(days=30): [2],
                   DAY - dt.timedelta(days=1): [3]})
        rep = self.run_day(id_day(1, active=[1, 2, 3, 4], visitors=[5]))
        h = rep.visitors
        self.assertEqual((h.returning, h.prior_days), (2, 2))  # 30일 전 ID 2, 어제 ID 3 / 31일 전은 창 밖
        text = r.render(rep)
        self.assertIn("방문 5 · DAU(검색 또는 상세) 4 — 그중 이전 30일에도 이용 2 (이전 30일 중 기록 2일)", text)
        self.assertIn("방문 5 · DAU 4", r.summary_line(rep))

    def test_ID_파일을_못_읽으면_수집_안_됨이고_보고서는_나온다(self):
        os.makedirs(self.path)  # 파일 자리에 폴더 → 읽기 실패
        rep = self.run_day(id_day(1, active=[1]))
        self.assertIn("ID 파일", rep.missing)
        text = r.render(rep)
        self.assertIn("ID 파일: 수집 안 됨", text)
        self.assertIn("DAU(검색 또는 상세) 1", text)

    def test_ID_파일_없이_돌리면_MAU는_모름(self):
        rep = r.build_report(DAY, FakeSources(access_extra=id_day(1, active=[1])))
        self.assertIsNone(rep.visitors)
        self.assertNotIn("MAU", r.summary_line(rep))
        self.assertIn("--id-store", r.render(rep))
        self.assertNotIn("ID 파일", r.render(rep).split("[원천]")[1].split("\n\n")[0])

    def test_ID_원문은_출력과_Slack_어디에도_없다(self):
        self.seed({DAY - dt.timedelta(days=1): [1, 2]})
        rep = self.run_day(id_day(1, active=[1, 3], visitors=[4]) + [ev(f"t=out&k=map&id={vid(1)}"),
                                                                      ev(f"t=visit&lib=1&id={vid(4)}")])
        out = r.render(rep) + r.render(rep, show_zero_queries=True) + r.markdown_row(rep)
        for i in (1, 2, 3, 4):
            self.assertNotIn(vid(i), out)
        self.assertNotIn("8000-0000", out)

    def test_main은_id_store를_받아_쓴다(self):
        out = io.StringIO()
        with mock.patch.object(r, "ServerSources", lambda *a: FakeSources(access_extra=id_day(1, active=[1]))), \
                contextlib.redirect_stdout(out):
            code = r.main(["--date", DAY.isoformat(), "--id-store", self.path])
        self.assertEqual(code, 0)
        self.assertIn(vid(1), self.stored())
        self.assertNotIn(vid(1), out.getvalue())


class _Hook(http.server.BaseHTTPRequestHandler):
    """가짜 웹훅. status가 3xx면 Location으로 보내고, 그곳(GET)은 200을 준다 — 따라가면 성공으로 잘못 보인다"""
    status = 200
    received = []
    stdout = None  # 받는 순간 보고서가 이미 다 찍혀 있었나 보려고
    stdout_at_post = None

    def do_POST(self):
        type(self).received.append(self.rfile.read(int(self.headers["Content-Length"])))
        type(self).stdout_at_post = type(self).stdout.getvalue() if type(self).stdout else None
        self.send_response(self.status)
        if 300 <= self.status < 400:
            self.send_header("Location", "/moved")
        self.end_headers()
        self.wfile.write(b"no_service" if self.status >= 400 else b"ok")

    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *args):
        pass


class SlackTest(unittest.TestCase):

    def setUp(self):
        _Hook.status, _Hook.received, _Hook.stdout, _Hook.stdout_at_post = 200, [], None, None
        self.server = http.server.HTTPServer(("127.0.0.1", 0), _Hook)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        # 비밀처럼 다룰 값: 출력·예외 어디에도 나오면 안 된다
        self.url = f"http://127.0.0.1:{self.server.server_port}/services/T000/B000/SECRETxyz"
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.hook_file = self.write_hook(self.url)
        prefix = mock.patch.object(r, "SLACK_PREFIX", "http://127.0.0.1:")
        prefix.start()
        self.addCleanup(prefix.stop)

    def write_hook(self, content, mode=0o600):
        path = os.path.join(self.dir.name, "hook")
        with open(path, "w") as f:
            f.write(content + "\n")
        os.chmod(path, mode)
        return path

    def run_main(self, *extra):
        out, err = io.StringIO(), io.StringIO()
        _Hook.stdout = out
        with mock.patch.object(r, "ServerSources", lambda *a: busy_day()), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = r.main(["--date", DAY.isoformat(), "--slack-webhook-file", self.hook_file, *extra])
        return code, out.getvalue(), err.getvalue()

    def test_요약_줄과_보고서를_한_메시지로_보낸다(self):
        code, out, err = self.run_main()
        self.assertEqual(code, 0, err)
        self.assertEqual(len(_Hook.received), 1)
        text = json.loads(_Hook.received[0])["text"]
        summary, body = out.split("\n\n", 1)
        self.assertEqual(text, r.slack_text(summary, body.rstrip()))
        self.assertTrue(text.startswith(summary + "\n```\n"))
        self.assertNotIn(self.url, out + err)

    def test_보낼_때는_보고서가_이미_다_찍혀_있다(self):
        # 감싸개가 stdout을 파일로 받는다 — 전송이 멈추거나 죽어도 파일은 온전해야 한다
        self.run_main()
        self.assertIn("[재가동 기록에 붙일 한 행]", _Hook.stdout_at_post)

    def test_웹훅_파일_글자가_깨져도_종료_코드_2(self):
        with open(self.hook_file, "wb") as f:
            f.write(b"\xff\xfe" + self.url.encode())
        code, out, err = self.run_main()
        self.assertEqual(code, 2)
        self.assertIn("Slack 전송 실패", err)
        self.assertIn("[원천]", out)
        self.assertNotIn("SECRETxyz", out + err)

    def test_Slack_제어_문자는_바꿔서_보낸다(self):
        text = r.slack_text("✅ a & b", "n<100 이유 <https://x|y>")
        self.assertIn("✅ a &amp; b", text)
        self.assertIn("n&lt;100 이유 &lt;https://x|y&gt;", text)

    def test_Slack에는_검색어도_IP도_가지_않는다(self):
        self.run_main("--zero-queries")
        text = json.loads(_Hook.received[0])["text"]
        self.assertNotIn("돈키호체", text)
        self.assertNotIn("203.0.113.1", text)

    def test_전송이_실패해도_보고서는_먼저_다_찍히고_종료_코드_2와_이유가_남는다(self):
        _Hook.status = 500
        code, out, err = self.run_main()
        self.assertEqual(code, 2)
        self.assertIn("[재가동 기록에 붙일 한 행]", out)  # 파일(감싸개의 stdout)은 그대로
        self.assertIn("Slack 전송 실패: HTTP 500 no_service", err)
        self.assertNotIn(self.url, out + err)
        self.assertNotIn("SECRETxyz", out + err)

    def test_수집_문제가_있으면_전송_실패보다_종료_코드_1이_먼저다(self):
        _Hook.status = 404
        with mock.patch.object(r, "ServerSources", lambda *a: busy_day(db=True)), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            code = r.main(["--date", DAY.isoformat(), "--slack-webhook-file", self.hook_file])
        self.assertEqual(code, 1)
        self.assertIn("Slack 전송 실패", err.getvalue())

    def test_연결이_안_돼도_주소는_찍지_않는다(self):
        self.server.shutdown()
        self.server.server_close()
        code, out, err = self.run_main()
        self.assertEqual(code, 2)
        self.assertIn("Slack 전송 실패: 연결 실패", err)
        self.assertNotIn("SECRETxyz", out + err)

    def test_다른_사용자가_읽을_수_있는_파일이면_보내지_않는다(self):
        self.hook_file = self.write_hook(self.url, mode=0o644)
        code, out, err = self.run_main()
        self.assertEqual(code, 2)
        self.assertEqual(_Hook.received, [])
        self.assertIn("600", err)
        self.assertNotIn("SECRETxyz", out + err)

    def test_리다이렉트를_따라가_성공으로_보지_않는다(self):
        _Hook.status = 302
        code, out, err = self.run_main()
        self.assertEqual(code, 2)
        self.assertIn("Slack 전송 실패: HTTP 302", err)
        self.assertNotIn("SECRETxyz", out + err)

    def test_실행하는_사용자가_소유하지_않은_파일이면_보내지_않는다(self):
        # 서버에서는 root가 돌린다 — 다른 사용자 소유의 600 파일은 그 사용자가 주소를 바꿔 보고서를 다른 곳으로 보낼 수 있다
        with mock.patch.object(r.os, "geteuid", return_value=os.stat(self.hook_file).st_uid + 1):
            code, out, err = self.run_main()
        self.assertEqual(code, 2)
        self.assertEqual(_Hook.received, [])
        self.assertIn("소유자", err)

    def test_Slack_주소가_아니면_보내지_않고_내용도_찍지_않는다(self):
        self.hook_file = self.write_hook("https://example.com/SECRETxyz")
        code, out, err = self.run_main()
        self.assertEqual(code, 2)
        self.assertEqual(_Hook.received, [])
        self.assertNotIn("SECRETxyz", out + err)

    def test_파일이_없어도_보고서는_나오고_종료_코드_2(self):
        self.hook_file = os.path.join(self.dir.name, "none")
        code, out, err = self.run_main()
        self.assertEqual(code, 2)
        self.assertIn("[원천]", out)
        self.assertIn("Slack 전송 실패", err)

    def test_긴_보고서는_잘렸다고_적고_보낸다(self):
        text = r.slack_text("✅ 요약", "가" * (r.SLACK_MAX_BODY + 100))
        self.assertLess(len(text), r.SLACK_MAX_BODY + 100)
        self.assertIn("잘림 — 전체는 서버 파일", text)
        self.assertTrue(text.endswith("```"))


if __name__ == "__main__":
    unittest.main()
