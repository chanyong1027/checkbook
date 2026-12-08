#!/usr/bin/env bash
# 비컨(/ev) 로그 시험 — 서버와 같은 nginx 1.24에 이 폴더의 설정 파일을 그대로 올리고 실제 요청을 보내 로그 줄을 본다.
#
#   deploy/nginx/test-beacon-log.sh            # 이 폴더의 설정으로
#   deploy/nginx/test-beacon-log.sh <설정 폴더>  # 다른 사본으로(고친 곳을 되돌려 실패하는지 볼 때)
#
# 확인하는 것(설계 notes/plans/2026-12-08-방문자-익명ID-설계.md "시험"):
#   - 상세 화면(/book/{ISBN})에서 보낸 비컨 줄에 ISBN이 없고 Referer는 /book까지만 남는다. 그 밖의 Referer는 그대로
#   - 요청 제한(429)에 걸린 비컨도 접근 로그 줄에 ISBN이 없고, 오류 로그에는 ISBN도 id=도 없다
#   - /api/ 줄과 좌표 경로 줄은 지금 형식 그대로다. 요청 하나는 접근 로그에 정확히 한 줄 남는다
# 실제 서비스에는 아무것도 보내지 않는다(컨테이너 안 127.0.0.1로만 요청, 앱 자리는 닫힌 포트라 /api/는 502).
set -euo pipefail

IMAGE="${NGINX_TEST_IMAGE:-nginx:1.24}"

if [[ "${CHECKBOOK_NGINX_TEST_INSIDE:-0}" != 1 ]]; then
  conf_dir="$(cd "${1:-$(dirname "$0")}" && pwd)"
  self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  exec docker run --rm -e CHECKBOOK_NGINX_TEST_INSIDE=1 \
    -v "${conf_dir}:/src:ro" -v "${self}:/test.sh:ro" "${IMAGE}" bash /test.sh
fi

# ---------- 컨테이너 안: 서버와 같은 자리에 설정을 놓는다 ----------
mkdir -p /etc/nginx/checkbook /etc/ssl/cloudflare /var/www/checkbook
for f in /src/*.conf; do
  [[ "$(basename "$f")" == checkbook.conf ]] || cp "$f" /etc/nginx/checkbook/
done
cp /src/checkbook.conf /etc/nginx/conf.d/default.conf  # 이미지 기본 사이트(80 default_server)를 대신한다
cat >/etc/nginx/checkbook/upstream.conf <<'EOF'
upstream checkbook_app {
    server 127.0.0.1:9;
}
map $host $checkbook_slot {
    default "test";
}
EOF
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=checkbook.site \
  -keyout /etc/ssl/cloudflare/origin.key -out /etc/ssl/cloudflare/origin.pem 2>/dev/null
# 이미지의 로그는 표준 출력으로 가는 링크다 → 파일로 바꾼다
rm -f /var/log/nginx/access.log /var/log/nginx/error.log
touch /var/log/nginx/access.log /var/log/nginx/error.log

ACCESS=/var/log/nginx/access.log
ERRORS=/var/log/nginx/error.log
FAILED=0
pass() { echo "  통과: $1"; }
fail() { echo "  실패: $1"; FAILED=1; }

echo "[nginx -t]"
if nginx -t 2>/tmp/nginx-t.log; then pass "설정 검사"; else cat /tmp/nginx-t.log; echo "  실패: 설정 검사"; exit 1; fi
nginx

ISBN=9791190000001                       # 합성 값
VID=00000000-0000-4000-8000-000000000001 # 합성 값
SITE=https://checkbook.site
: >/tmp/requests  # 보낸 요청 수(req는 $( )로 불려 셸 변수로는 못 센다)
req() {  # req <경로> <Referer> [메서드] → 상태 코드. 비컨은 화면처럼 POST(sendBeacon)로 보낸다
  echo >>/tmp/requests
  local method="${3:-$([[ "$1" == /ev* ]] && echo POST || echo GET)}"
  curl -sk -o /dev/null -w '%{http_code}' --resolve checkbook.site:443:127.0.0.1 -X "${method}" \
    -H "Referer: $2" "${SITE}$1"
}
line_for() { grep -F "$1" "${ACCESS}" || true; }  # 그 요청 줄을 담은 접근 로그 줄

echo "[상세 화면에서 보낸 비컨]"
code="$(req "/ev?t=act&k=detail&id=${VID}" "${SITE}/book/${ISBN}")"
[[ "${code}" == 204 ]] && pass "204" || fail "응답 ${code}(204여야 함)"
line="$(line_for "/ev?t=act&k=detail")"
[[ "$(grep -c . <<<"${line}")" == 1 ]] && pass "접근 로그 한 줄" || fail "접근 로그 줄 수: $(grep -c . <<<"${line}")"
[[ "${line}" != *"${ISBN}"* ]] && pass "줄에 ISBN 없음" || fail "줄에 ISBN이 남음: ${line}"
[[ "${line}" == *"\"${SITE}/book\" "* ]] && pass "Referer는 /book까지" || fail "Referer가 /book으로 줄지 않음: ${line}"
[[ "${line}" == *"id=${VID}"* ]] && pass "요청 줄(쿼리)은 그대로" || fail "요청 줄이 바뀜: ${line}"
# 보고서(deploy/report/first_week_report.py ACCESS_RE·RT_RE)가 읽는 모양: combined 뒤에 rt= urt=
[[ "${line}" =~ ^[^\ ]+\ -\ -\ \[[^]]+\]\ \"POST\ /ev\?[^\"]*\ HTTP/[0-9.]+\"\ 204\ [0-9]+\ \"[^\"]*\"\ \"[^\"]*\"\ rt=[0-9.]+\ urt=-$ ]] \
  && pass "combined + rt= urt= 모양" || fail "줄 모양이 다름: ${line}"

echo "[다른 화면에서 보낸 비컨 — Referer는 경로까지만(쿼리·조각 빼기)]"
# 보낸 Referer|남아야 할 값. 홍보 링크의 utm_term 같은 쿼리에 책 제목이 실려도 ID와 한 줄에 남지 않게
n=0
for pair in "${SITE}/privacy|${SITE}/privacy" "${SITE}/|${SITE}/" "${SITE}/bookshelf/x|${SITE}/bookshelf/x" \
            "${SITE}/?utm_term=${ISBN}|${SITE}/" "${SITE}/privacy?a=${ISBN}#b|${SITE}/privacy" \
            "${SITE}/#${ISBN}|${SITE}/" "${SITE}/book?x=${ISBN}|${SITE}/book"; do
  n=$((n + 1)); sent="${pair%%|*}"; want="${pair##*|}"
  req "/ev?t=visit&lib=0&id=${VID}&ref=${n}" "${sent}" >/dev/null
  line="$(line_for "/ev?t=visit&lib=0&id=${VID}&ref=${n} ")"
  [[ "${line}" == *"\"${want}\" "* ]] && pass "${sent} → ${want}" || fail "Referer(${sent})가 ${want}이 아님: ${line}"
done

echo "[요청 제한 — 몰아 보낸 비컨]"
rejected=0
for i in $(seq 1 30); do
  [[ "$(req "/ev?t=out&k=map&id=${VID}&n=${i}" "${SITE}/book/${ISBN}")" == 429 ]] && rejected=$((rejected + 1))
done
logged_429="$(grep -F '"POST /ev?t=out&k=map' "${ACCESS}" | grep -c '" 429 ' || true)"
(( rejected > 0 )) && pass "429 ${rejected}건 발생" || fail "429가 나지 않음(시험 조건이 안 맞음)"
[[ "${logged_429}" == "${rejected}" ]] && pass "429도 접근 로그에 한 줄씩(${logged_429})" \
  || fail "429 응답 ${rejected}건인데 접근 로그 429 줄 ${logged_429}"
if grep -F '/ev?' "${ACCESS}" | grep -qF "${ISBN}"; then fail "비컨 접근 로그 줄에 ISBN: $(grep -F '/ev?' "${ACCESS}" | grep -F "${ISBN}" | head -1)"; else pass "비컨 접근 로그(200·429)에 ISBN 없음"; fi
if grep -qF "${ISBN}" "${ERRORS}"; then fail "오류 로그에 ISBN: $(grep -F "${ISBN}" "${ERRORS}" | head -1)"; else pass "오류 로그에 ISBN 없음"; fi
if grep -qF "id=" "${ERRORS}"; then fail "오류 로그에 id=: $(grep -F "id=" "${ERRORS}" | head -1)"; else pass "오류 로그에 id= 없음"; fi

echo "[/api/·좌표 경로 — 지금 형식 그대로]"
req "/api/search?q=apitest" "${SITE}/book/${ISBN}" >/dev/null
line="$(line_for "/api/search?q=apitest")"
[[ "${line}" =~ \"GET\ /api/search\?q=apitest\ HTTP/[0-9.]+\"\ 502\ [0-9]+\ \"${SITE}/book/${ISBN}\"\ \"[^\"]*\"\ rt=[0-9.]+\ urt=[^\ ]+$ ]] \
  && pass "/api/ 줄은 combined + rt= urt=(Referer 그대로)" || fail "/api/ 줄 모양이 바뀜: ${line}"
req "/api/off-stores?lat=37.123456&lng=127.123456&mode=NEARBY" "${SITE}/" >/dev/null
line="$(line_for "/api/off-stores")"
[[ "${line}" == *'"GET /api/off-stores HTTP/'* && "${line}" == *" lo=gps" && "${line}" != *37.123456* ]] \
  && pass "좌표 경로 줄은 쿼리 없이 lo=" || fail "좌표 경로 줄 모양이 바뀜: ${line}"

echo "[다른 경로의 요청 제한 거절은 오류 로그에 그대로 — 위 '없음' 확인이 로그가 아예 안 써져서 통과한 게 아니다]"
for i in $(seq 1 15); do req "/api/search?q=limit${i}" "${SITE}/" >/dev/null; done
grep -q 'limiting requests, excess: .* by zone "checkbook_search"' "${ERRORS}" \
  && pass "/api/search 거절 줄이 오류 로그에 있음" || fail "/api/search 거절 줄이 오류 로그에 없음(오류 로그가 꺼졌나)"

echo "[접근 로그 줄 수]"
total="$(grep -c . "${ACCESS}" || true)"
sent="$(wc -l </tmp/requests)"
[[ "${total}" == "${sent}" ]] && pass "요청 ${sent}건 = 줄 ${total}개(겹침·빠짐 없음)" \
  || fail "요청 ${sent}건인데 접근 로그 ${total}줄"

nginx -s quit
if [[ "${FAILED}" == 0 ]]; then echo "결과: 모두 통과"; else echo "결과: 실패 있음"; exit 1; fi
