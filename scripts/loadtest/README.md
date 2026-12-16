# 부하 테스트

검색에서 책 한 권을 골라 가격·구독과 주변 도서관을 확인하는 흐름을 로컬에서 재현한다. 외부 API는 모두 WireMock으로 바꾼다. 측정 결과는 [CAPACITY-RESULTS.md](./report/CAPACITY-RESULTS.md)에 있다.

**운영 서버와 실제 외부 API에는 부하를 보내지 않는다.** 시드가 도서관 스냅샷을 비우므로 전용 DB에만 넣는다.

## 구성

| 위치 | 내용 |
|---|---|
| `k6/` | 부하 흐름(`book-lookup.js`), 시험용 ISBN(`isbn.js`), 테스트 |
| `tools/run.mjs` | 측정 한 번을 실행하고 전후 지표와 판정을 저장 |
| `tools/clock.mjs` | 앱과 호스트의 시계 속도 비교. `run.mjs`가 쓴다 |
| `tools/report.mjs` | 여러 실행을 CSV 한 장으로 집계 |
| `tools/verify-budget.mjs` | 정보나루 예산이 7회 남았을 때의 응답 검증 |
| `docker/` | Compose, 시드, WireMock 응답과 꼬리 지연 확장 |
| `report/` | 측정 결과 문서와 실행별 CSV |
| `results/` | 실행할 때 생기는 원본 로그와 지표. Git에 올리지 않음 |

`docker/docker-compose.loadtest.yml`이 기본 환경이고, 측정할 때는 `docker/compose.capacity.yaml`을 겹쳐 18081 포트와 공급자 예산을 켠다.

## 준비

Docker Desktop(논리 CPU 6개 이상), Compose 2.24.4 이상, Node 24, k6 2.0이 필요하다. 명령은 저장소 루트의 **Windows PowerShell**에서 실행한다. WSL 안의 k6는 시계가 튀어 도착률과 지연이 틀어진 적이 있다.

꼬리 지연 확장은 처음 한 번, 그리고 소스를 고쳤을 때 WSL에서 만든다.

```bash
bash scripts/loadtest/docker/wiremock-ext/build.sh
```

## 측정

### 1. 환경 띄우기

```powershell
$compose = @('compose', '-p', 'checkbook-capacity', '-f', 'scripts/loadtest/docker/docker-compose.loadtest.yml', '-f', 'scripts/loadtest/docker/compose.capacity.yaml')
docker @compose up -d --build
docker logs checkbook-capacity-wiremock 2>&1 | Select-String 'tail-delay'
# 앱이 뜬 뒤 UP 확인
curl.exe -fsS http://127.0.0.1:18081/actuator/health
docker cp scripts/loadtest/docker/seed-libraries.sql checkbook-capacity-postgres:/tmp/seed.sql
docker exec checkbook-capacity-postgres psql -U checkbook -d checkbook -v ON_ERROR_STOP=1 -f /tmp/seed.sql
```

`tail-delay`가 보이지 않으면 멈춘다. 꼬리 지연 없이 측정하게 된다.

### 2. 실행

```text
node scripts/loadtest/tools/run.mjs RUN 경로 초당시작수|serial 초 [반복도서수] [even|random]
```

| 인자 | 값 |
|---|---|
| RUN | 두 자리 번호. 이미 쓴 번호는 거부한다 |
| 경로 | `held` 첫 5곳 모두 소장, `second` 첫 5곳 미소장·다음 5곳 소장, `absent` 20곳 모두 미소장 |
| 초당 시작 수 | 1~20. k6 VU는 120명까지라 크게 밀리면 시작이 누락돼 무효가 된다. `serial`이면 한 명이 앞 조회를 마친 뒤 다음 책을 연다 |
| 반복 도서 수 | 0(기본)이면 매번 새 책, 10이면 10권을 돌려 쓴다 |
| 도착 방식 | `even`(기본) 일정 간격, `random` 무작위 |

```powershell
# 예열. 결과에서 뺀다
node scripts/loadtest/tools/run.mjs 51 held 2 5
node scripts/loadtest/tools/run.mjs 52 absent 2 5

$env:CAPACITY_SAMPLE = '1'   # 약 1초마다 풀·큐·DB 대기 표본을 남긴다
node scripts/loadtest/tools/run.mjs 53 absent serial 200
node scripts/loadtest/tools/run.mjs 54 absent 5 30
Remove-Item Env:CAPACITY_SAMPLE

node scripts/loadtest/tools/report.mjs 53 54 | Set-Content -Encoding ascii scripts/loadtest/results/runs.csv
```

`results/capacity-NN/`에 로그, 전후 Prometheus 원문, k6 요약, 판정, 이미지와 커밋이 남는다. 집계는 같은 이미지와 커밋의 실행끼리만 된다.

| 종료 코드 | 뜻 |
|---|---|
| 0 | 기준 통과 |
| 99 | 기준 미달. **유효한 측정 결과다** |
| 그 밖 | 시작 누락, 시계 속도 차이, 앱 재시작, 예산 차단선 도달 등. 원인을 고치고 다시 잰다 |

기준은 첫 결과 p95 2초 이하, 전체 확정 p95 5초 이하, 적시 완결 95% 이상, 완결 95% 초과, HTTP 실패 1% 미만이다. 모두 만족하면 CSV의 `pass`가 `true`다.

### 3. 하루 예산 소진 확인

마지막에 한다. 정보나루 잔량을 7회로 맞춰 앱을 다시 띄운다.

```powershell
$prom = (Invoke-WebRequest http://127.0.0.1:18081/actuator/prometheus).Content
$used = [regex]::Match($prom, '(?m)^external_budget_used\{provider="datanaru"\} ([0-9.]+)')
if (-not $used.Success) { throw '정보나루 사용량 없음' }
$env:CAPACITY_BLOCK_AT = [string]([int]$used.Groups[1].Value + 7)
try { docker @compose up -d --no-deps --force-recreate app } finally { Remove-Item Env:CAPACITY_BLOCK_AT }
# 앱이 UP이 되고 예산 동기화가 끝난 뒤
node scripts/loadtest/tools/verify-budget.mjs 90
```

### 4. 정리

```powershell
docker @compose down -v   # 측정 전용 DB까지 지운다
```

시드를 다시 넣어도 하루 예산 기록은 남는다. 처음부터 다시 재려면 이렇게 내렸다가 다시 띄운다.

## 지표

| 지표 | 뜻 |
|---|---|
| `round_first_display_ms` | 책 선택 → 첫 소장 결과 또는 20곳 미소장 확정 |
| `round_settled_ms` | 책 선택 → 가격·구독·도서관 모두 확정 |
| `book_lookup_success` | 필요한 결과가 모두 확정된 비율 |
| `round_timely_success` | 모두 확정 + 첫 결과 2초 이하 + 전체 5초 이하 |
| CSV의 `datanaru`, `yes24` 등 | 실행 동안 늘어난 공급자 호출 수 |
| CSV의 `queueMeanMs`, `activeMax`, `queuedMax` | 도서관 풀의 평균 대기, 최대 활성·대기 표본 |

- 시작한 건이 모두 분모다. 가격 누락, 구독 확인 실패, 도서관 `UNKNOWN`은 **HTTP 200이어도 실패**다. 정상 미소장과 밀리 미제공은 성공이다.
- 시간 백분위는 결과가 나온 건만 담는다. 실패가 많으면 좋아 보일 수 있으니 완결률과 함께 읽는다.
- 20곳 경로는 정상일 때도 첫 결과가 2초 근처라 적시 완결률이 잘 흔들린다. 작은 차이로 결론 내지 않는다.
- `activeMax`는 약 1초 간격 표본이다. 워커는 DB 작업도 하므로 외부 동시 호출 수와 같지 않다.
- 탐색의 진행과 종료는 [화면 코드](../../frontend/src/components/library/exploreLoop.ts)를 그대로 쓴다. 브라우저가 그리는 시간은 재지 않는다.

## 다른 흐름 확인

`k6/book-lookup.js`는 `FLOW`로 다른 진입 경로도 재현한다. 용량 측정이 아니라 동작 확인용이다. 전체 시간 p95 3초 미만, 완결 95% 초과, HTTP 실패 1% 미만이면 통과한다.

| `FLOW` | 흐름 | 앱 요청 |
|---|---|---:|
| `nearby` (기본) | 주변 도서관 첫 5곳 | 3 |
| `nearby-more` | 주변 첫 5곳 → 다음 5곳 | 4 |
| `no-location` | 도서관 없이 상세 | 2 |
| `saved` | 저장한 공공도서관 2곳 | 3 |
| `elibrary-one`, `elibrary-many` | 저장한 전자도서관 1곳, 3곳 | 3 |
| `home-only` | 홈 베스트셀러만 | 1 |
| `featured-bestseller`, `featured-loan` | 홈 추천에서 상세 | 2, 3 |
| `shared-link`, `isbn-search` | 공유 링크, ISBN 검색에서 상세 | 2 |
| `search-more` | 검색 2쪽의 책에서 상세 | 3 |

`round-held`, `round-second`, `round-absent`는 `tools/run.mjs`가 쓴다. 이 확인은 기본 Compose(8080, 8089, 5433 포트)에서 한다.

```powershell
docker compose -f scripts/loadtest/docker/docker-compose.loadtest.yml up -d --build
docker cp scripts/loadtest/docker/seed-libraries.sql loadtest-postgres:/tmp/seed.sql
docker exec loadtest-postgres psql -U checkbook -d checkbook -v ON_ERROR_STOP=1 -f /tmp/seed.sql

$run = 60
foreach ($flow in 'home-only', 'featured-bestseller', 'featured-loan', 'shared-link', 'isbn-search', 'search-more',
                  'elibrary-one', 'elibrary-many', 'no-location', 'saved', 'nearby-more', 'nearby') {
    $run++
    k6 run -e "RUN=$run" -e "FLOW=$flow" -e RATE=1 -e DURATION=5s scripts/loadtest/k6/book-lookup.js
    if ($LASTEXITCODE -ne 0) { throw "실패 ($flow)" }
}
```

## 테스트

```bash
node --test scripts/loadtest/k6/*.test.cjs scripts/loadtest/tools/*.test.mjs
```

CI에서는 돌지 않는다. k6 흐름, ISBN, 스텁, 화면의 탐색 코드를 고치면 직접 실행한다.

## 주의

- **새 책과 캐시.** RUN이 다르면 ISBN이 달라 스냅샷을 쓰지 않는다. 다른 도구로 같은 RUN을 다시 쓸 때는 시드를 다시 넣어 스냅샷을 비운다.
- **호출 예산.** 20곳 조회를 초당 4건씩 보내면 차단선 28,500회를 약 6분 만에 쓴다. 차단선에 닿은 실행은 무효다.
- **전원.** 노트북은 충전기를 연결하고 절전을 끈 뒤 Windows 전원 모드를 '최고 성능'으로 둔다. 비교할 실행이 모두 끝날 때까지 바꾸지 않고, 전원 연결과 모드를 결과와 함께 적는다. 동작 확인만 할 때는 상관없다.
- **시계.** 호스트와 Docker VM의 시계 속도가 다르면 초당 시작 수와 지연이 함께 틀어진다. 실행기가 실행 전후로 두 시계가 흐른 시간을 비교해 1%(짧은 실행은 0.1초) 넘게 다르면 무효로 한다. 시도 수도 목표의 ±2%(최소 1건)로 확인하지만, 개수만으로는 시계 문제를 찾지 못한다. 전체 시간만 비교하므로 도중에 짧게 튀는 것은 놓칠 수 있다.
- **WireMock 설정.** `--container-threads 200`은 가짜 서버가 병목이 되지 않게, `--no-request-journal`은 기록이 쌓여 느려지지 않게 둔 값이다. 그래서 `__admin/requests`로 요청을 확인할 수 없다.
- **합성 지연.** 정보나루와 밀리는 2026-10-19 오사카 서버에서 약 1,000회 잰 값, YES24는 그중 첫 60회가 기준이다(각 매핑의 `metadata`). 카카오 150ms는 실측이 아니라 정한 값이다. 가짜 API는 호출이 몰려도 느려지지 않는다.
- **ISBN 예약 구간.** 반복 번호 7,000,000번대는 첫 5곳 미소장, 8,000,000번대는 전체 미소장 스텁이 쓴다.

## 이전 측정

7~11월에는 `/api/search` 한 요청에 부하를 걸었다. 2026-12-09부터 이 API가 도서관을 조회하지 않아 그 절차와 수치는 지금 구조와 비교할 수 없다. 당시 스크립트와 설명은 커밋 `5ae32cc`의 `scripts/loadtest/`에 있다.
