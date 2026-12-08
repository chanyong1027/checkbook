#!/usr/bin/env python3
"""Nginx 접근 로그 사본을 만든다. 맨 앞 IP와 비컨(/ev)의 브라우저 ID(id=)만 '날짜별 소금 해시'로 바꾸고 나머지는
그대로 둔다. 원본은 읽기만 한다.

    sudo /usr/local/sbin/checkbook-noip         # 서버 설치본. /var/log/nginx/access.log* → /var/backups/checkbook-logs/
    python3 noip.py '<원본 glob>' '<저장 폴더>' [상한 MB]   # 시험용

서버에는 이 파일을 /usr/local/sbin/checkbook-noip(root 755)로 복사해 두고 /etc/cron.d/checkbook-noip가 매주 월 05:10에
부른다(저장소에서 바뀌면 다시 복사한다, deploy/README.md). 시험: tests/test_noip.py

- 같은 날 같은 IP는 같은 해시(그날 한 사람의 흐름을 따라갈 수 있음), 날이 다르면 다른 해시(재방문은 못 이음).
- 브라우저 ID도 같다. ID 원문은 원본 접근 로그(14일)와 하루 보고서의 ID 파일(35일)에만 있고, 오래 두는 사본은
  날을 넘어 같은 브라우저를 잇지 못한다.
- 소금은 메모리에만 있고 끝나면 사라진다 → 원래 IP로 되돌릴 수 없다.
- 파일은 오래된 것부터(수정 시각 순) 이어 붙여 시간 순서가 된다. 저장 폴더 700, 파일 600(root만).
"""
import datetime
import glob
import gzip
import hashlib
import os
import re
import sys
from collections import defaultdict

SRC = "/var/log/nginx/access.log*"
OUT_DIR = "/var/backups/checkbook-logs"
# 사본 전체 상한(journald처럼 용량 기준). 넘으면 오래된 사본부터 지운다. 방금 만든 사본은 지우지 않는다
CAP_MB = 1024
ARCHIVE_PREFIX, ARCHIVE_SUFFIX = "access-noip-upto-", ".log"

salt = defaultdict(lambda: os.urandom(16))


def open_any(path):
    return gzip.open(path, "rb") if path.endswith(".gz") else open(path, "rb")


# 요청 줄(따옴표 바로 뒤 첫 칸)이 비컨(/ev)일 때 그 쿼리의 id= 값(여럿이면 모두). Referer·다른 경로의 쿼리는 건드리지 않는다.
# 사용자 에이전트·Referer 안의 따옴표는 Nginx가 \x22로 바꿔 남기므로 요청 줄 흉내를 내지 못한다
BEACON_REQUEST_RE = re.compile(rb'(?<=")[A-Z]+ /ev\?[^ "]*')
BEACON_ID_RE = re.compile(rb'(?<=[?&])id=([^&]+)')


def _hash(day, value):
    return hashlib.sha256(salt[day] + value).hexdigest()[:10].encode()


def convert(line):
    ip, _, rest = line.partition(b" ")
    if not rest:  # 공백 없는 이상한 줄은 그대로(IP 칸이 없다)
        return line
    day = rest.split(b"[", 1)[1][:11] if b"[" in rest else b""  # 28/Nov/2026
    # ID는 앞에 'id='를 붙여 해시한다 — 같은 소금이라도 IP와 같은 값이 같은 해시가 되지 않게
    rest = BEACON_REQUEST_RE.sub(
        lambda req: BEACON_ID_RE.sub(lambda m: b"id=" + _hash(day, b"id=" + m[1]), req[0]), rest, count=1)
    return _hash(day, ip) + b" " + rest


def prune(keep, out_dir, cap_bytes):
    """이 스크립트가 만든 이름(access-noip-upto-YYYY-MM-DD.log)만 본다. 이름의 날짜 순이 곧 오래된 순이다"""
    names = sorted(n for n in os.listdir(out_dir) if n.startswith(ARCHIVE_PREFIX) and n.endswith(ARCHIVE_SUFFIX))
    paths = [os.path.join(out_dir, n) for n in names]
    total = sum(os.path.getsize(p) for p in paths)
    removed = []
    for p in paths:
        if total <= cap_bytes:
            break
        if os.path.samefile(p, keep):
            continue
        total -= os.path.getsize(p)
        os.remove(p)
        removed.append(os.path.basename(p))
    return removed, total


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    src = args[0] if len(args) > 0 else SRC
    out_dir = args[1] if len(args) > 1 else OUT_DIR
    cap_bytes = int(float(args[2] if len(args) > 2 else CAP_MB) * 1024 * 1024)  # 셋째 인자는 MB(시험용)
    files = sorted(glob.glob(src), key=os.path.getmtime)
    if not files:
        sys.exit(f"원본 없음: {src}")
    os.makedirs(out_dir, mode=0o700, exist_ok=True)
    os.chmod(out_dir, 0o700)
    out = os.path.join(out_dir, f"{ARCHIVE_PREFIX}{datetime.date.today()}{ARCHIVE_SUFFIX}")
    tmp = out + ".partial"
    lines, broken = 0, []
    with open(tmp, "wb") as w:
        os.chmod(tmp, 0o600)
        for path in files:
            try:
                with open_any(path) as f:
                    for line in f:
                        w.write(convert(line))
                        lines += 1
            except (EOFError, OSError) as e:  # 잘린 .gz 등 — 읽은 데까지 쓰고 알린다
                broken.append(f"{path}({type(e).__name__})")
    os.replace(tmp, out)
    print(f"파일 {len(files)}개, {lines}줄 → {out} ({os.path.getsize(out) // 1024} KB)")
    if broken:
        print("끝까지 못 읽은 파일: " + ", ".join(broken))
    removed, total = prune(out, out_dir, cap_bytes)
    print(f"사본 합계 {total / 1048576:.1f}MB / 상한 {cap_bytes / 1048576:.0f}MB"
          + (f", 상한을 넘어 지움: {', '.join(removed)}" if removed else ""))


if __name__ == "__main__":
    main()
