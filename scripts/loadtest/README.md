# 부하테스트 가이드

외부 API를 WireMock으로 대체한 compose 격리 환경에서 k6로 `/api/search`에 부하를 건다.
목적: "풀이 동시 요청 1건 기준으로 사이징됨" 가설의 임계점 수치화 + fault 시 자원 누수 관측.
측정 결과는 반드시 **측정 시점의 커밋 해시**와 함께 `notes/todo/benchmark-results.md`에 기록한다.

## 측정 환경 원칙

- **운영 EC2에서 부하테스트 금지** — 운영 DB 오염(시드가 TRUNCATE 포함) + t3 버스터블 크레딧 변동으로 재현성 없음.
- compose가 운영 스펙을 근사: app `cpus:2, mem:1g` (t3.micro). 단 **크레딧 소진 상태는 재현 불가** — 절대 수치가 아니라 동일 환경 내 before/after 상대 비교가 목적.
- **측정 세션은 전부 WSL에서 실행한다** (compose, 시드, k6, 수집·주입 스크립트 모두). Docker Desktop이 포트를 WSL localhost에도 공개하므로 문제없고, 환경을 하나로 통일해야 절차 모순·인코딩 함정이 없다. Windows(PowerShell)는 `./gradlew test` 전용.

## 판정 기준 (상정 SLO — 진단·처방의 성공 기준)

| 축 | 지표 | 목표 (VU=4~5 정상 부하) |
|---|---|---|
| 품질(주지표) | PUBLIC_LIBRARY FAILED율 | < 5% |
| 지연 | p95 / p99 | < 3.0s / < 3.5s |
| 포화(원인) | executor queued/active, hikari pending | 처방② 후 queued 상한 존재 |

주의: 이 시스템은 데드라인+graceful degradation 때문에 **느려지는 대신 섹션을 비워서 응답**한다.
→ latency만 보면 문제가 안 보이고, FAILED율이 주지표다 (k6 커스텀 메트릭 `public_library_failed`).
FAILED율과 함께 **`public_library_incomplete`**(섹션 SUCCESS인데 요청 page(5곳) 미만 = fan-out 내부
publicLibraryExecutor 병목의 조용한 부분 실패)를 본다. 두 지표는 요청 단위로 상호배타이고
분모가 같아(모든 HTTP 200) 합산 가능하다.
단, 두 지표 모두 **HTTP 200 응답만 분모**에 들어간다 — 고부하에서 5xx/타임아웃이 나기
시작하면 최악의 요청들이 이 지표에서 빠지므로, 반드시 k6의 `http_req_failed`와 **함께** 읽는다.
그리고 rampup 요약의 수치는 전 스테이지 합산이라 **희석**된다 — 임계점·결론 수치는 반드시
고정 VU 탐침(constant-vus 90s)으로 별도 측정한 값을 쓰고, rampup은 탐침 지점 선정용으로만 쓴다.
3.0s 예산은 [추정] 등급 초기 SLO 가설 (근거: notes/decisions 5/22 문서 교정 주석).

## 사전 준비 (1회, 전부 WSL)

1. Docker Desktop 실행 + WSL 연동 확인 (`docker ps`가 WSL에서 동작)
2. k6 설치 (WSL):
   ```bash
   sudo gpg -k && sudo gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg \
     --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
   echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" \
     | sudo tee /etc/apt/sources.list.d/k6.list
   sudo apt-get update && sudo apt-get install k6
   ```
3. 그래프용 matplotlib (WSL): `pip3 install matplotlib` (또는 `sudo apt install python3-matplotlib`)

## 매 실행 순서 (WSL 터미널 1개에서 순서대로)

```bash
# [1] compose 기동 (코드 바뀌었으면 --build 필수. 첫 빌드 수 분 소요)
docker compose -f scripts/loadtest/docker-compose.loadtest.yml up -d --build
docker logs -f loadtest-app        # "Started CheckbookApplication" 확인 후 Ctrl+C

# [2] 시드 (매 측정 전 재실행 — 스냅샷 TRUNCATE 포함)
# ⚠️ PowerShell에서 돌리지 말 것 — Get-Content 파이프가 UTF-8 한글을 CP949로 깨뜨린다
docker exec -i loadtest-postgres psql -U checkbook -d checkbook < scripts/loadtest/seed-libraries.sql

# [3] 동작 확인
curl -s "http://localhost:8089/api/bookExist?authKey=x&libCode=1&isbn13=9781111111111&format=json"
# → {"response":{"result":{"hasBook":"Y","loanAvailable":"Y"}}}
curl -s "http://localhost:8080/api/search?q=9781111111111&lat=37.5665&lon=126.9780" | head -c 300
# → publicLibraries에 부하테스트도서관 5곳 + metadata.publicLibraryNextOffset=5
#    (20곳이 나오면 fan-out 20 시절 stale 이미지 — --build 누락 신호)

# [4] 측정: 수집(백그라운드) → k6 → 그래프  (RUN은 런마다 고유한 숫자 — 필수)
mkdir -p scripts/loadtest/results
./scripts/loadtest/poll-executor-metrics.sh scripts/loadtest/results/<시나리오>-metrics.csv &
k6 run -e RUN=<1~2자리 고유 숫자> --summary-export scripts/loadtest/results/<시나리오>.json scripts/loadtest/k6-search-rampup.js
kill %1
python3 scripts/loadtest/plot-metrics.py scripts/loadtest/results/<시나리오>-metrics.csv

# [4-1] 결론 수치용 고정 VU 탐침 (rampup으로 지점을 고른 뒤 여기서 확정)
k6 run -e VUS=<고정 VU> -e RUN=<고유 숫자> --summary-export scripts/loadtest/results/probe-vu<VU>-<코드상태>.json scripts/loadtest/k6-search-probe.js

# [4-2] baseline(3/20) 재현 — 처방 머지 후에도 동일 이미지에 설정만 오버라이드해 A/B 가능
LOADTEST_JAVA_OPTS="-Dsearch.executor-pool-size=3 -Dpublic-library.executor-pool-size=20" \
  docker compose -f scripts/loadtest/docker-compose.loadtest.yml up -d --force-recreate app
# (원복: LOADTEST_JAVA_OPTS 없이 같은 명령)

# [5] 런 간 드레인: 이전 런의 유령 태스크가 소진될 때까지 대기 후 다음 런 (VU15·하네스 v2 기준 실측 62초, 종료 시점 큐 470)
#     아래 게이지(양쪽 풀의 큐·활성)가 전부 0인지 확인 — 0 전에 시작하면 다음 런 초반이 오염됨
curl -s http://localhost:8080/actuator/prometheus | grep -E '^executor_(queued_tasks|active_threads)'
```

pgAdmin으로 들여다보기: localhost:**5433**, checkbook/checkbook (일회용 DB — 로컬 개발 DB와 별개).

재현 테스트(타이밍 의존)는 기본 `./gradlew test`에서 제외되어 있다 — 실행: `./gradlew diagnosisTest`.

## 결과 파일 네이밍 규칙 (before/after 비교의 생명)

| 접미사 | 코드 상태 |
|---|---|
| `*-baseline` | 처방 전 main (3/20, 무제한 큐) |
| `*-resized` | 처방① 적용 (12/40, 무제한 큐) |
| `*-bounded-abort` / `*-bounded-callerruns` | (q40 과소 큐 — 재산정 전. 최종 비교에 쓰지 말 것) |
| `*-bounded-final*` | **처방② 최종 (publib 큐 200 + abort)** — before/after 비교 기준 |
| `openloop-*` | open-loop(고정 도착률) 시나리오 — coordinated omission 보완 검증 |

## Fault Injection 절차 (시나리오명: fault-<코드상태>)

```bash
./scripts/loadtest/poll-executor-metrics.sh scripts/loadtest/results/fault-<코드상태>-metrics.csv &
k6 run -e VUS=<고정 VU — 한계 직전 부하 권장> -e RUN=<1~2자리 고유 숫자> --summary-export scripts/loadtest/results/fault-<코드상태>.json scripts/loadtest/k6-search-fault.js &
sleep 60 && ./scripts/loadtest/inject-datanaru-delay.sh 1900
sleep 120 && ./scripts/loadtest/reset-datanaru-delay.sh
wait %2
kill %1
python3 scripts/loadtest/plot-metrics.py scripts/loadtest/results/fault-<코드상태>-metrics.csv
```

관측 포인트: 주입 구간(60~180s)의 `executor_queued_tasks` 추이, 해제(180s) 이후 회복 시간.
대조 실험: `inject-datanaru-delay.sh 5000` → read-timeout(2000ms) 실패 누적 → CB OPEN → stale 폴백(빠른 FAILED).
**"CB는 실패엔 강하지만 느린 성공(1900ms)에는 무력"**이 핵심 대비.

## Open-loop 절차 (시나리오명: openloop-<코드상태>)

> ⚠️ 11-08부터 측정 환경이 운영(OCI A1 2코어·12GB) 근사로 바뀌었다. 이 변경 전 결과와 직접 비교하지 않는다.
> - 앱·PostgreSQL이 같은 2코어(`cpuset: "0,1"`)를 나눠 쓴다(전에는 앱만 `cpus: 2`, PG 제한 없음). 앱 `mem_limit` 1g → 12g(힙 약 256MB → 약 3GB)
> - PostgreSQL 16 → 18.6(운영과 같은 태그). WireMock은 CPU 2-5. k6는 Windows 호스트에서 `k6.exe`로 돈다(WSL 시계 점프 회피, 2026-11-09).
>   CPU 분리는 없다(고부하 구간에서 k6/VM 코어 경합 가능성을 첫 고부하 런의 CPU로 확인)
> - 가짜 API 지연: 7월 AWS 서울 고정값(정보나루 356·밀리 286·YES24 212ms) → 오사카 탐침 lognormal 몸통 + 꼬리 확장(아래)
>
> 꼬리 확장 준비(기동 전 한 번, 소스를 고쳤을 때도): `scripts/loadtest/wiremock-ext/build.sh` → `wiremock-ext/build/tail-delay.jar`(git 제외).
> 확장이 실렸는지 기동 직후 확인한다: `docker logs loadtest-wiremock | grep '^extensions:'`에 `tail-delay`가 있어야 한다.
> jar가 없으면 `--extensions`로 명시 등록한 클래스를 못 찾아 WireMock이 기동하지 못하고 멈춘다(`ClassNotFoundException`, `docker ps`에 없음).
> 확장 없이 매핑만 실리면 매핑의 `"transformers": ["tail-delay"]`는 오류 없이 무시되어 몸통만 쓴다 — 그래서 명시 등록과 로그 확인을 둘 다 둔다.

closed-loop(VU)은 시스템이 느려지면 유입도 줄어드는 coordinated omission이 있어,
용량 초과 유입의 결론 수치는 고정 도착률로 별도 검증한다. 런 절차 전체(재시드→드레인
확인→거절 스냅샷→k6+프로브·stats 병행→요약)가 스크립트로 승격되어 있다 — 한 줄이 전부다:

```bash
# <RATE> <TIMEUNIT> <RUN(고유)> <라벨(효과rps)> <코드상태>  — 소수 도착률은 TIMEUNIT으로: 14.5 = RATE 29/2s
./scripts/loadtest/run-openloop-sweep.sh 29 2s 81 14.5 pr2
```
무작위 도착(2026-11-09 추가): `constant-arrival-rate`는 요청을 같은 간격으로 보내 몰림이 없다. 실제 사용자처럼 무작위로 도착시키려면
6번째 인자 `THIN`을 준다 — `RATE`는 시도율, 시도마다 확률 `THIN`으로만 요청한다(베르누이 솎아내기, 포아송 근사).
시도 간격이 거칠면 근사가 틀어지므로 시도율을 목표의 10배 이상으로 둔다(2rps는 `THIN 0.1`이면 간격 50ms라 부족 → `0.01`).
```bash
./scripts/loadtest/run-openloop-sweep.sh 150 1s 35 15 m1oci-poisson 0.1     # 무작위 15rps
./scripts/loadtest/run-openloop-sweep.sh 200 1s 40 2 m1oci-poisson-fine 0.01 # 무작위 2rps
```
스윕 출력은 파일로 남지 않으므로(드레인·서킷 확인·거절 증분) `2>&1 | tee results/<코드상태>-raw/sweep-r<RUN>.log`로 함께 저장한다.

`RUN`·코드상태가 같으면 기존 결과 JSON을 덮어쓴다 — 런마다 새 값을 쓸 것. 스크립트 자체 검사(ISBN 생성·가용성 판정)는
`node --test scripts/loadtest/k6-search-openloop.test.cjs`로 돌린다(CI에 없음, k6 스크립트를 고치면 직접 실행).

> ⚠️ `k6-search-fault.js`·`k6-search-probe.js`·`k6-search-rampup.js`는 아직 검증 숫자 없는 ISBN을 만든다. 앱이 ISBN 형식을
> 검사한 뒤로(#31) 대부분 비표준 코드로 처리돼 외부 호출을 건너뛰므로, 고치기 전 측정은 무효다.

> ⚠️ 메인 추천(베스트셀러·신간)이 YES24 목록으로 바뀌고 알라딘 스텁을 지운 뒤로(PR-3) `loadtest` 프로필에는 YES24 목록 스텁이 없어
> 기동 워밍업에서 두 섹션이 FAILED가 된다(k6는 `/api/featured`를 부르지 않아 측정에는 영향 없음). `measure-external-latency.sh`의
> 알라딘 호출은 10/30 API 종료 뒤 무효다.

> ⚠️ T4 회복력 PR(10-21)부터 정보나루 타임아웃 2s → 1.2s, YES24 식별 재시도·서킷, 밀리 서킷이 붙었다. 지연 주입
> (`inject-datanaru-delay.sh`) 결과는 그 전 측정과 직접 비교하지 않는다.

> ⚠️ 11-08부터 서킷 반열림 시험 호출이 실제로 3번이다(그 전에는 설정 키 오타로 기본값 10이었다). 지연 주입 뒤 서킷
> 회복 구간은 그 전 측정과 직접 비교하지 않는다.

> ⚠️ D7-0(10-24)부터 조회한 도서관이 모두 실패하면 PUBLIC_LIBRARY가 SUCCESS가 아니라 FAILED다. 그 요청이 `public_library_incomplete`에서
> `public_library_failed`로 옮겨 가므로(합은 같다) FAILED율은 그 전 측정과 직접 비교하지 않는다. 정보나루 실패 때 만료된 스냅샷 대체도 없어졌다.

> ⚠️ 12-09부터 `/api/search`는 `lat`·`lon`을 무시하고 공공도서관을 조회하지 않는다(배치 API가 맡음). 이 디렉터리의 k6 스크립트는
> 좌표를 보내도 도서관 fan-out이 일어나지 않아 PUBLIC_LIBRARY가 늘 SKIPPED이고 `public_library_*` 지표는 0, `search_available`(가용률)도 0%다(장애 아님).
> 아래 [3] 동작 확인의 "publicLibraries에 5곳"도 맞지 않는다. 그 전 측정(M1 포함)과 비교하지 않는다.

런 직후 판정 게이트(스크립트 출력에서 순서대로 확인):
1. **http rps ≈ 목표 도착률(±2%)** — 괴리 시 결과 폐기하고 하네스부터 의심(§7 시계 표류 사례:
   -10% 괴리가 W32Time 문제의 첫 신호였다). 무작위 도착(`THIN`) 런은 요청 수가 이항분포로 흔들리므로 요청 수가
   N ± 3σ(N = 시도 수 × THIN, σ = √(시도 수 × THIN × (1−THIN)))이면 정상으로 보고, 시계 충실성은 결정적인 시도율
   (`iterations` rate)이 목표의 ±2% 안인지로 확인한다(이항 게이트는 4% 왜곡을 못 잡는다). `dropped_iterations`는 항상 0이어야 한다.
2. 과부하 런이면 **`섹션 FAILED 합 == searchExecutor 거절 증분` 항등식** — 일치하면 순수 거절
   레짐, 어긋나면 타임아웃 혼합 레짐(§6/§7의 레짐 구분 진단법).
3. `public_library_failed`(셰딩률), p95 안정 여부(발산 없음), 5xx 0%, WireMock 프로브 med가
   정보나루 몸통 중앙값(400ms)과 일치. 프로브는 앱과 같은 `bookExist` 매핑을 찌르므로 꼬리 확장(0.5% 확률로
   600~680ms) 때문에 max는 가끔 튈 수 있다 — med로 판단한다.

관측 전용 출력(게이트 아님, 11-08 추가): `new_book_rate_limited`(YES24 초당 선제한으로 식별을 보내지 않은 비율 — 10rps 근처에서 커짐),
`identification_fallback`(책 정보가 YES24가 아닌 비율. k6는 실제 화면처럼 합성 힌트(제목·저자·출판사·표지)를 보내므로 대체는 HINT가 되고 밀리 호출은 그대로 나간다),
초당 PG 커밋(`pg_stat_database.xact_commit` 전후 차이), iowait 비율(`/proc/stat` 전체·cpu0·cpu1), 컨테이너 BlockIO(stats CSV 4번째 열),
YES24 재시도(`resilience4j_retry_calls_total{name="yes24"}` kind별)·선제한(`yes24_rate_limited_total`) 증분.
콜드 스타트(2026-11-09): 스윕 스크립트는 2분 고정이고 요청별 시각을 남기지 않으므로 직접 돌린다. 재시드 → `docker restart loadtest-app` →
`/actuator/health`가 UP이 되자마자 `k6.exe run -e RUN=<n> -e RATE=2 -e TIMEUNIT=1s --summary-export "$(wslpath -m <json>)" --out csv="$(wslpath -m <csv>)" scripts/loadtest/k6-search-openloop.js`
(CSV 시각을 밀리초로 받으려면 `K6_CSV_TIME_FORMAT=unix_milli`를 `WSLENV`로 넘긴다). 처음 10초는 표본이 적어(2rps면 약 20건) 백분위를 비교하지 말고 중앙값·최댓값·실패만 본다.
이 런은 거절·게이지 원시 파일이 없다. 앱을 재시작하므로 스윕 맨 마지막에 둔다(뒤에 런을 더 돌리면 그 전에 예열을 다시 한다).
판정 임계 근처(게이트 ±1%p)의 통과/붕괴는 단일 런으로 확정하지 말 것 — 완만형 무릎은 반복
합산 CI로 확정한다(§7의 14.5rps 4반복 선례). 절벽형(구간 낙차 큼)은 단일 런 허용.

## 외부 API 레이턴시 실측 (measure-external-latency.sh)

EC2에 SSM 세션으로 접속해서 실행 (운영과 동일 네트워크 경로 — 타임아웃·WireMock 분포의 근거):

```bash
curl -fsSL https://raw.githubusercontent.com/chanyong1027/checkbook/main/scripts/loadtest/measure-external-latency.sh -o /tmp/mel.sh
bash /tmp/mel.sh 100    # 약 4~5분, API별 p50/p95/p99 요약 출력. 주간/야간 각 1회
```

## 주의

- k6 스크립트가 요청마다 유일한 ISBN을 생성 → 스냅샷 캐시(24h TTL)를 우회해 매 요청이 fan-out(page-size 5건)을 실제 실행한다. **재실행 전 시드를 다시 돌려 스냅샷을 TRUNCATE할 것.**
- WireMock 지연은 OCI 오사카 서버 탐침(2026-10-19, 연결 후 첫 바이트, 약 1,000회) 기준이다. 몸통은 매핑의 lognormal
  (정보나루 400/0.087, 밀리 307/0.21, YES24 165/0.23), 꼬리는 `tail-delay` 확장이 호출마다 독립으로 고른다(아래 절).
  값과 근거는 각 매핑의 `metadata.delaySource`·`tailSource`에 있다. `measure-external-latency.sh`는 옛 EC2 경로용이다.
- featured 워밍업이 기동 시 WireMock의 빈 응답 스텁에 부딪히는 것은 정상 (검색 부하와 무관).
- 코드 상태를 바꿔 재측정할 때는 반드시 `--build`로 이미지 재빌드 + 커밋 해시 기록.
- **시계도 하네스다**: open-loop rps의 분모는 벽시계라, 호스트 시계 표류(W32Time 꺼짐 등)가
  있으면 Hyper-V가 WSL 게스트 시계를 주기 점프 보정해 도착률 결손·가짜 지연·데드라인 오발이
  생긴다(2026-07-11 실사례 — benchmark-results.md §7 "하네스 사건 기록"). 측정 전 60초 점검:

  ```bash
  python3 - <<'EOF'
  import time
  p=time.time(); ok=True; end=p+60
  while time.time()<end:
      time.sleep(0.2); n=time.time()
      if n-p>1: print(f"clock jump {n-p:.1f}s"); ok=False
      p=n
  print("clock-ok" if ok else "clock-BAD: W32Time/호스트 시계 동기화부터 해결")
  EOF
  ```
  2026-11-09 재발: WSL 안의 k6가 1rps 시험에서 rps 1.039·receiving min -283ms로 오염됐고, Windows `k6.exe`로 돌리면
  rps 1.003·음수 없음이었다. 그래서 스윕 스크립트는 k6만 `k6.exe`로 돌린다. 스크립트가 WSL에서 재는 PG 초당 커밋·
  `/proc/stat` CPU 비율은 여전히 WSL 시계 기준이라 참고용이다.
- WireMock은 `--container-threads 200`(기본 25는 fan-out 동시성에서 하네스가 병목이 됨)과
  `--no-request-journal`(저널 무제한 누적이 런 순서 드리프트 유발)로 기동한다 —
  따라서 `__admin/requests` 기반 검증은 불가. 필요 시 compose에서 잠시
  `--max-request-journal-entries 1000`으로 바꿔 확인 후 원복할 것.
