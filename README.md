<h1 align="center">CheckBook</h1>

<p align="center">
  책 한 권을 검색하면 근처 도서관 소장 여부와 새 책 가격·중고 매장·전자도서관·구독 서비스를 한 화면에 모아 보여 줍니다.<br>
  <a href="https://checkbook.site"><b>checkbook.site</b></a>
</p>

<p align="center">
  <a href="https://github.com/chanyong1027/checkbook/actions/workflows/ci-backend.yml"><img src="https://github.com/chanyong1027/checkbook/actions/workflows/ci-backend.yml/badge.svg?branch=main" alt="CI Backend"></a>
  <a href="https://github.com/chanyong1027/checkbook/actions/workflows/ci-frontend.yml"><img src="https://github.com/chanyong1027/checkbook/actions/workflows/ci-frontend.yml/badge.svg?branch=main" alt="CI Frontend"></a>
</p>

<p align="center">2026년 3월부터 혼자 개발했고 2026년 11월 15일에 공개해 지금 운영하고 있습니다.</p>


## 목차

1. [만든 이유](#만든-이유)
2. [쓰는 법](#쓰는-법)
3. [기능](#기능)
4. [구조](#구조)
5. [풀어 낸 문제들](#풀어-낸-문제들)
6. [기술과 고른 이유](#기술과-고른-이유)
7. [자주 받는 질문](#자주-받는-질문)
8. [한계](#한계)
9. [실행 방법과 테스트](#실행-방법과-테스트)


## 만든 이유

독서 동아리에서 모임에 참여할 때마다 도서관에서 책을 빌리려고 했는데 한군데에 없을 때가 많아 도서관 사이트, 전자도서관, 구독 서비스, 서점을 하나씩 열어서 확인해야 했습니다. 이 확인을 편리하게 한 번의 검색으로 줄여보고 싶어 만들게 되었습니다.


## 쓰는 법

| 1. 메인에서 책 검색 | 2. 검색 결과에서 책 고르기 |
|:---:|:---:|
| <img src="assets/screenshot-home.png" alt="메인 화면"> | <img src="assets/screenshot-search.png" alt="검색 결과 화면"> |

| 3. 상세 화면에서 한 번에 확인 | 상세 화면 전체 |
|:---:|:---:|
| <img src="assets/screenshot-detail-top.png" alt="상세 화면 위쪽"> | <img src="assets/screenshot-detail.png" alt="상세 화면 전체"> |


## 기능

| 영역 | 보여 주는 것 |
| --- | --- |
| 책 찾기 | 제목·저자·ISBN으로 후보를 찾고(카카오) 고른 책은 YES24로 확인합니다 |
| 공공도서관 | 저장해 둔 내 도서관(최대 5곳)의 소장 여부를 보여 주거나 반경 30km 안에서 책이 있는 도서관을 가까운 순으로 찾아 줍니다. 대출 상태는 도서관 정보나루 기준이라 하루 늦습니다 |
| 새 책 | YES24 판매가와 상품 링크 |
| 중고 | 알라딘 중고 목록과 가까운 중고 매장 5곳 |
| 전자도서관 | 고른 전자도서관(교보·북큐브 플랫폼)에서 대출 가능한지 바로 조회합니다 |
| 구독 | 밀리의 서재에서 볼 수 있는지 확인하고 리디셀렉트·만권당·크레마클럽은 검색 링크로 연결합니다 |
| 메인 | YES24 베스트셀러·신간과 도서관 인기 대출 목록 |


## 구조

<p align="center">
  <img src="assets/architecture.svg" alt="CheckBook 구성도" width="880">
</p>
<!-- 원본: assets/architecture.drawio. 고친 뒤 SVG로 내보낼 때 "이미지 포함"을 켜야 로고가 깨지지 않는다 -->

서버 한 대(Oracle Cloud, ARM64)에 모두 올렸습니다. main에 머지하면 GitHub Actions가 테스트와 이미지 빌드를 진행하고, 서버는 새 버전을 대기 쪽 컨테이너에 띄워 정상인지 확인한 뒤 Nginx 연결을 바꿉니다.

### 검색 한 번의 흐름

```mermaid
sequenceDiagram
    actor U as 사용자
    participant S as 검색 서버
    participant Y as YES24
    participant DB as PostgreSQL
    participant L as 도서관 정보나루
    participant M as 밀리의 서재

    U->>S: 책(ISBN)과 내 위치로 검색
    S->>Y: 책 정보와 가격 확인
    Y-->>S: 제목, 저자, 판매가
    par 2.8초 안에 동시에
        S->>DB: 근처 도서관별로 24시간 안에 저장된 결과
        S->>L: 저장된 결과가 없는 도서관만 조회
    and
        S->>M: 구독으로 볼 수 있는지 조회
    end
    Note over S: 2.8초가 지나면 그때까지 온 결과로 응답
    S-->>U: 칸별 결과와 상태 (성공, 실패, 시간 초과)
```

밀리 조회에 책 제목이 필요해서 YES24를 먼저 확인하고 나머지는 동시에 묻습니다. 늦은 곳은 "시간 초과"로 표시하고 나머지는 그대로 보여 줍니다. 중고 링크와 다른 구독 서비스 링크는 외부 호출 없이 서버가 주소만 만들어 제공합니다.


## 풀어 낸 문제들

### 같은 책을 동시에 처음 찾으면 저장이 실패하던 문제

도서관 소장 결과는 24시간 저장해 두고 다시 씁니다. 두 사람이 같은 책을 거의 동시에 처음 찾으면 둘 다 "저장된 값 없음"을 보고 동시에 넣으려다 한쪽이 유일 키 충돌로 실패했습니다.

조회 후 저장하는 방식으로는 막을 수 없어서 PostgreSQL의 `INSERT ... ON CONFLICT DO UPDATE` 한 문장으로 변경했습니다. 실제 PostgreSQL 컨테이너에서 같은 상황을 재현하는 테스트를 만들어 확인해봤습니다.

### 외부 API의 하루 호출 한도 지키기

정보나루와 YES24는 하루 호출 수가 정해져 있어서 한 사람이 한도를 다 쓰면 그날 다른 사람은 결과를 못 보게 됩니다.

그래서 외부를 부르는 요청은 IP 하나당 하루 500회로 제한하고 공급자별로 한도 근처에 차단선을 둬서 그 선을 넘으면 사용자 요청으로는 더 부르지 않습니다. 메인 추천 목록 같은 배치 호출은 막지 않고 세기만 합니다.

공급자별 사용량은 처음에 메모리에만 있어서 배포할 때마다 0으로 돌아갔습니다. 지금은 10초마다 DB와 맞춰서 재시작이나 블루/그린 전환 뒤에도 이어서 세도록 했습니다.

### 실패를 "없음"으로 보여 주지 않기

외부 조회가 실패했는데 화면에 "소장 안 함"이나 "구독 불가"로 나오면 사용자는 틀린 정보를 보게 됩니다. 그래서 검색 응답에 칸마다 상태(성공, 실패, 시간 초과, 한도 초과로 건너뜀)를 함께 담아 화면이 "확인하지 못함"과 "없음"을 구분해 보여 주도록 했습니다.

### 전자도서관 사이트를 조심스럽게 조회하기

전자도서관은 공식 API가 없어서 사용자가 조회를 요청할 때 사이트를 직접 검색합니다.

- 사이트마다 동시 요청 수와 하루 횟수 상한을 두고 robots.txt가 막은 사이트는 상한을 더 낮췄습니다.
- 사이트 하나가 전체 응답을 붙잡지 않게 사이트별 마감(5초)과 자리 대기(1초)를 나눠서 두었습니다.
- 교보 계열은 화면 구조가 바뀌면 조회가 조용히 틀리게 되어 매주 무작위 3곳(robots가 허용한 곳)을 실제로 검색해 보고 실패가 늘면 알림이 오게 했습니다.


## 기술과 고른 이유

| 영역 | 기술 | 고른 이유 |
| --- | --- | --- |
| 언어·프레임워크 | Java 21, Spring Boot 4.1 | 혼자 개발하면서 외부 연동과 운영에 시간을 쓰려고 손에 익은 스택을 골랐습니다. Spring Boot 3.5의 무료 지원이 2026년 6월에 끝나 4.1로 올렸고 Java는 LTS인 21을 씁니다 |
| DB | PostgreSQL | 자주 써 온 관계형 DB라 골랐습니다 |
| 스키마·데이터 변경 | Flyway | 처음 쓰던 `ddl-auto=update`는 무엇이 언제 바뀌었는지 남지 않았습니다. 지금은 스키마와 운영 데이터 보정(매장 주소·전자도서관 주소·도서관 좌표)을 버전이 붙은 SQL로 커밋해 리뷰를 거친 뒤 개발과 운영에 같은 순서로 적용합니다 |
| 구조 | 모놀리식, 도메인별 패키지 | 혼자 개발하고 트래픽이 적어 서버 하나로 충분합니다. 검색·도서관·전자도서관·추천·중고는 데이터 출처와 바뀌는 주기가 달라 패키지로 나눴고 서비스 분리는 따로 배포할 필요가 생길 때로 미뤘습니다 |
| 외부 호출 보호 | Resilience4j | 공급자마다 서킷 브레이커와 재시도를 두고 YES24는 초당 한도를 넘기 전에 서버가 먼저 속도를 맞춥니다 |
| 전자도서관 조회 | Jsoup | 공식 API가 없어 검색 결과 HTML을 읽습니다 |
| 서버 | Oracle Cloud ARM VM 1대 | 무료 범위에서 운영하려고 2026년 10월에 AWS에서 옮겼습니다 |
| 빌드·배포 | GitHub Actions ARM 러너, GHCR | 서버가 ARM64라 에뮬레이션 없이 바로 빌드합니다(공개 저장소는 무료). 이미지는 digest로 받아 내용을 고정합니다 |
| 무중단 배포 | 블루/그린, Nginx | 서버가 한 대라 로드밸런서 없이 컨테이너 두 칸을 번갈아 씁니다 |
| 앞단 | Cloudflare | 현실적인 위협은 봇이 외부 API 한도와 서버 자원을 써 버리는 것이라 봇·DDoS 방어를 앞에 두고 원래 서버 IP를 숨겼습니다. 서버는 Cloudflare 대역에서 오는 요청만 받습니다 |
| 관측·알림 | Grafana Cloud, Alloy, Slack | 무료 범위에서 지표와 로그를 한곳에 모읍니다. 알림 규칙은 코드로 두고 시험한 뒤 반영합니다 |


## 자주 받는 질문

<details>
<summary><b>배포할 때 서비스가 끊기나요?</b></summary>

새 버전을 대기 쪽 컨테이너에 띄워 정상인지 확인한 뒤 Nginx 연결을 바꿉니다. 확인에 실패하면 지금 쓰는 컨테이너가 그대로 서비스합니다. 되돌릴 때는 이전 이미지의 digest로 빌드 없이 배포합니다.

</details>

<details>
<summary><b>장애는 어떻게 알아차리나요?</b></summary>

서버의 Grafana Alloy가 앱·서버 지표와 로그를 Grafana Cloud로 보내고 알림은 Slack 두 채널로 받습니다. 앱 지표가 끊기거나 5xx가 늘거나 디스크가 모자라면 바로 알리는 채널로 오고 칸별 실패율·외부 호출 지연·전자도서관 화면 구조 변화는 낮에 보는 채널로 옵니다.

</details>

<details>
<summary><b>외부 서비스가 느리거나 멈추면 어떻게 되나요?</b></summary>

검색은 2.8초가 지나면 그때까지 온 결과로 응답하고 늦은 칸은 "시간 초과"로 표시합니다. YES24는 시도마다 0.7초까지 기다리고 일시적인 오류면 한 번 더 시도합니다. 실패가 이어지는 공급자는 서킷 브레이커가 잠시 부르지 않습니다.

</details>

<details>
<summary><b>외부 사이트에 부담을 주지 않나요?</b></summary>

공식 API는 IP 하나당 하루 500회로 제한하고 공급자별 차단선을 넘으면 사용자 요청으로는 더 부르지 않습니다. 전자도서관은 사용자가 요청할 때만 조회하고 사이트마다 동시 요청과 하루 횟수에 상한을 둡니다. 자동으로 도는 확인 작업은 robots.txt가 허용한 곳만 부르고 리디처럼 약관이 자동 수집을 금지한 구독 서비스는 검색 링크만 연결합니다. 사이트 운영자가 요청하면 바로 뺍니다.

</details>


## 한계

- 도서관 대출 상태는 정보나루 자료라 전날 기준입니다.
- 서버가 한 대라 서버 자체가 멈추면 서비스도 멈추게 됩니다.


## 실행 방법과 테스트

<details>
<summary>실행 방법</summary>

필요한 것: Java 21, Node 22.18 이상, PostgreSQL, 외부 API 키 3개(YES24, 카카오, 도서관 정보나루)

```bash
cp .env.example .env      # 키와 DB 계정을 채워야 합니다.
./gradlew bootRun         # 백엔드 (8080)

cd frontend
npm install
npm run dev               # 프런트 (3000)
```

</details>

<details>
<summary>테스트</summary>

```bash
./gradlew test            # 기본 테스트
./gradlew postgresTest    # 실제 PostgreSQL에서만 확인되는 동작 (Docker 필요)
./gradlew diagnosisTest   # 타이밍에 따라 결과가 흔들려 기본 실행에서 뺀 동시성 재현 테스트
./gradlew contractTest    # 밀리 API가 그대로인지 확인 (실제 호출, 매주 월요일 자동 실행)
cd frontend && npm test
```

</details>


## 더 보기

- [운영 절차서(서버 관리용)](deploy/README.md)
