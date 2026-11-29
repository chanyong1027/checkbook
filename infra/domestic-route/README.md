# 국내 요청 경로 (domestic-route)

운영 서버에서 닿지 않는 일부 전자도서관 사이트에, 국내 리전(AWS Lambda 서울, `ap-northeast-2`)에서 GET 한 번을 대신 보내고 응답을 돌려주는 함수다. 앱은 `elibrary` 행의 경로 설정에 따라 이 함수를 거쳐 검색한다.

## 지키는 것
- **허용된 곳에만**: `allowed-origins.txt`의 출처(스킴·호스트·포트)와 검색 경로 두 개(`/search/searchList.ink`, `/elibrary-front/search/searchList.ink`)·`/robots.txt`만 받는다. 그 밖은 대상에 요청하지 않고 403
- **허락된 호출만**: 헤더 `x-route-key`의 공유 비밀을 고정 시간 비교로 확인한다. 틀리면 403이고 거절 횟수가 지표(`DomesticRoute/Forbidden`)와 경보로 남는다
- **내부로 새지 않게**: 대상 이름이 사설·루프백·링크 로컬 주소로 풀리면 요청하지 않는다. 출처는 IP가 아니라 이름으로만 받는다(IP는 이름 풀기를 건너뛰어 이 검사를 피함). 리다이렉트는 따라가지 않고, 연결을 남겨 두지 않는다
- **비용 상한**: 예약 동시 실행 6, 응답 2MB 상한·gzip, 제한 시간 6초. 1시간 호출이 300회를 넘으면 경보가 `domestic-route-stop`을 불러 예약 동시 실행을 0으로 만든다(그 뒤 모든 요청 429, 조절된 요청은 과금되지 않음)
- **로그**: 출처·경로·결과·시간만. 쿼리(검색어)와 본문은 남기지 않는다. 보존 7일

## 요청과 응답
| | |
|---|---|
| 요청 | `GET <함수 주소>` + `x-route-key`, `x-route-target`(대상 주소 전체), `x-route-deadline-ms`(앱에 남은 마감) |
| 함수가 거절 | 403 `{"error":"forbidden"}`·`{"error":"not_allowed"}`, 405. Lambda가 거절하면 429(차단·상한)·5xx |
| 대상에 요청함 | 항상 **200**. `x-route-upstream-status`(대상 상태) + 본문(gzip), 또는 `x-route-upstream-error` = `timeout`·`dns`·`connect`·`tls`·`too_large`·`blocked_address`·`encoding`(요청하지 않은 압축). 3xx면 `x-route-upstream-location` |

앱은 "200이 아님 = 경로 자체의 실패", "200 = 대상의 결과"로 나눠 읽는다. 대상 요청 시간 제한은 `x-route-deadline-ms − 300ms`(최대 5.5초). 남은 마감이 300ms 이하(0·음수 포함)면 대상에 보내지 않고 바로 `timeout`. 헤더가 없거나 숫자가 아닐 때만 기본값 4.7초

## 파일
- `src/route.mjs` 함수 본체, `src/index.mjs` 진입점(`index.handler`, 환경변수 `ROUTE_KEY`·`ALLOWED_ORIGINS`)
- `src/stop.mjs`·`src/stop-index.mjs` 자동 차단(`stop-index.handler`, 환경변수 `TARGET_FUNCTION`)
- `allowed-origins.txt` 허용 출처. `elibrary` 행의 `base_url`과 같아야 한다
- `deploy.ps1` 만들기·고치기·다시 켜기. **BOM 있는 UTF-8로 저장한다**(Windows PowerShell 5.1)
- `test/` 시험(`node --test`). 127.0.0.1의 가짜 대상 서버만 쓴다

## 배포 (사람이 Windows PowerShell에서)
1. AWS CLI v2 설치 → `aws login`으로 프로젝트 계정에 로그인
2. `cd infra\domestic-route` → `.\deploy.ps1 -AlertEmail <메일>`
   - 시작 전에 남은 미예약 동시 실행을 본다(예약 뒤에도 100 이상 남아야 함). 모자라면 아무것도 만들지 않고 멈춘다
   - 함수·자동 차단·경보를 다 만든 뒤 **맨 마지막에** 함수 주소를 연다(중간에 실패해도 차단 없이 열린 함수가 남지 않음)
   - 처음이면 공유 비밀을 비워 두면 새로 만들어 **클립보드에만** 넣는다(화면에 안 나옴). 서버 `.env`의 `DOMESTIC_ROUTE_KEY`에 붙여 넣고 Enter를 누르면 클립보드를 비운다(Windows 클립보드 기록 `Win+V`를 켜 두었다면 거기서도 지운다). 다시 돌릴 때 비워 두면 지금 값을 유지
   - 구독 확인 메일의 링크를 눌러야 경보 메일이 온다
   - 자동 차단 중이면 다시 배포해도 차단을 풀지 않는다(풀려면 아래 `-Resume`)
3. 함수 주소는 **처음 만들 때만 클립보드로** 넘긴다(화면에 안 나옴) → 서버 `.env`의 `DOMESTIC_ROUTE_URL`. 다시 돌릴 때는 주소를 찍지 않는다(잊었으면 `aws lambda get-function-url-config --function-name domestic-route`). 주소와 비밀 모두 커밋하지 않는다

## 첫 배포 뒤 확인 (AWS에서만 볼 수 있는 것)
시험(`node --test`)으로 못 보는 두 가지를 한 번 직접 본다. 아래 `aws` 명령은 모두 배포한 리전·프로필로 친다(`--region ap-northeast-2 --profile <프로필>` — 기본 리전이 다르면 서울의 함수·경보를 못 찾는다). `$url = aws lambda get-function-url-config --function-name domestic-route --query FunctionUrl --output text --profile <프로필>`(이 창 밖에 남기지 않는다).
1. **비밀 불일치가 지표로 남는가**: `Invoke-WebRequest -Uri $url -Headers @{ 'x-route-key' = 'wrong' } -SkipHttpErrorCheck`(PowerShell 7) 또는 `try { Invoke-WebRequest -Uri $url -Headers @{ 'x-route-key' = 'wrong' } } catch { $_.Exception.Response.StatusCode }`(5.1) → 403. 몇 분 뒤 `aws cloudwatch list-metrics --namespace DomesticRoute`에 `Forbidden`이 보여야 한다(안 보이면 비밀 불일치 경보가 영원히 안 울린다). 경보 메일이 한 번 온다
2. **자동 차단이 걸리고, 다시 배포해도 유지되는가**: `aws cloudwatch set-alarm-state --alarm-name domestic-route-invocations --state-value ALARM --state-reason drill` → 1분 안에 `aws lambda get-function-concurrency --function-name domestic-route`가 `0` → `.\deploy.ps1 -AlertEmail <메일>`을 다시 돌려도 `0`이고 경고가 나온다 → 경보가 다음 평가(몇 분)에 저절로 OK가 된 뒤 `-Resume`으로 6(ALARM이면 `-Resume`이 켜지 않는다)

## 자동 차단 뒤 다시 켜기
원인(호출 급증)을 먼저 확인한 뒤 `.\deploy.ps1 -AlertEmail <메일> -Resume`. **경보가 OK일 때만** 예약 동시 실행을 6으로 올린다(ALARM·INSUFFICIENT_DATA·경보 없음이면 켜지 않음). 차단 중에는 요청이 조절돼 호출 수에 안 잡혀 경보가 저절로 OK가 되지만, 데이터가 비면 앞의 값을 더 오래 볼 수 있어 시간은 장담하지 않는다 — `describe-alarms`로 OK를 본 뒤 켠다. 켠 뒤 확인이 실패하면 다시 0으로 막는다. 경보를 손으로 OK로 바꾸지 않는다(그 명령이 중간에 실패하면 "ALARM인데 예약 6"이 남아 다시 차단되지 않음).

배포·다시 켜기 모두 끝에 "경보는 ALARM인데 예약이 0이 아님"(차단 함수 실패, 실행이 겹침)을 확인해 그렇다면 직접 0으로 막는다.

## 지우기
Lambda 함수 `domestic-route`·`domestic-route-stop`, 경보 `domestic-route-invocations`·`domestic-route-forbidden`, SNS 주제 `domestic-route-alerts`, 로그 그룹 `/aws/lambda/domestic-route*`, IAM 역할 `domestic-route-role`·`domestic-route-stop-role`.
