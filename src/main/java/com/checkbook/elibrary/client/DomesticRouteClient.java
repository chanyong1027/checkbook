package com.checkbook.elibrary.client;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import lombok.extern.slf4j.Slf4j;
import org.jsoup.Connection;
import org.jsoup.Jsoup;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.SocketTimeoutException;
import java.util.EnumMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 국내 요청 경로(infra/domestic-route, AWS Lambda 서울)로 대상 주소에 GET 한 번을 보내고 대상의 응답을 받는다.
 * 약속은 infra/domestic-route/README.md "요청과 응답": 200이 아니면 경로 자체의 실패, 200이면 대상의 결과(헤더로 알림).
 * <ul>
 *   <li>경로 자체의 실패는 {@link ELibraryClientException.Kind#RELAY_FAILED}로 던지고 {@code elibrary.route.failed{reason}}을
 *       올린다 — 사용자 검색과 주간 계약 확인이 모두 여기를 지나므로 알림 규칙 하나가 둘 다 본다(앱 연결 카드 5)</li>
 *   <li>경로 주소에 연결하지 못함(연결 시간 초과·거부·DNS·TLS)은 RELAY_FAILED, 연결 뒤 답이 늦음(읽기 시간 초과)은
 *       TIMEOUT — 함수는 마감을 자기 핸들러 시작부터 재서 첫 시작 시간이 여유를 깎는다(앱 연결 카드 2)</li>
 *   <li>대상 쪽 결과(상태·본문·{@code x-route-upstream-error})는 던지지 않고 {@link Relayed}로 돌려준다 — 종류는 부르는 쪽이 나눈다</li>
 * </ul>
 * 함수 주소와 비밀은 로그·예외 메시지에 남기지 않는다. Jsoup 예외는 메시지에 요청 주소가 들어 있어 원인으로 감싸지 않는다.
 */
@Slf4j
public class DomesticRouteClient {

    public enum Reason {
        /** 403 forbidden — 서버 .env 비밀과 함수 비밀이 다름 */
        FORBIDDEN,
        /** 403 not_allowed — 대상 출처·경로가 허용 목록 밖(DB 주소와 allowed-origins.txt가 어긋남) */
        NOT_ALLOWED,
        /** 429 — 자동 차단(예약 동시 실행 0) 또는 동시 실행 상한 */
        THROTTLED,
        /** 5xx — 함수 오류·Lambda 장애 */
        SERVER_ERROR,
        /** 경로 주소에 연결하지 못함 */
        CONNECT,
        /** 약속 밖 응답(필수 헤더 없는 200, 모르는 상태·오류 값), 또는 응답 본문이 오다 끊김 */
        BAD_RESPONSE;

        String tag() {
            return name().toLowerCase(Locale.ROOT);
        }
    }

    /** 함수가 대상 응답을 앱까지 돌려보내려고 남기는 여유(route.mjs DEADLINE_MARGIN_MS) */
    static final int ROUTE_DEADLINE_MARGIN_MS = 300;

    /** 함수가 알려 주는 대상 쪽 오류(route.mjs errorKind·upstreamError) */
    static final Set<String> UPSTREAM_ERRORS =
            Set.of("timeout", "dns", "connect", "tls", "too_large", "blocked_address", "encoding");

    /**
     * 경로가 대상에 요청한 결과. upstreamError가 있으면 대상의 응답이 없다(status는 0).
     *
     * @param contentType 대상의 Content-Type(없으면 null) — 직접 요청의 HTML 판정과 같은 기준에 쓴다
     * @param charset     응답 Content-Type의 charset(없으면 null — 파서가 문서에서 찾는다)
     * @param location    대상이 3xx면 Location(따라가지 않는다)
     */
    public record Relayed(int status, String upstreamError, String contentType, String charset, String location,
                          byte[] body) {

        /** 대상 쪽 오류를 직접 요청과 같은 실패 종류로(앱 연결 결정 문서 "기본값") */
        public ELibraryClientException.Kind upstreamErrorKind() {
            return switch (upstreamError) {
                case "timeout" -> ELibraryClientException.Kind.TIMEOUT;
                case "too_large", "encoding" -> ELibraryClientException.Kind.HTTP_ERROR;
                default -> ELibraryClientException.Kind.CONNECTION_FAILED;
            };
        }

        /** 대상 쪽 오류 중 서버가 없다고 볼 것(robots 해석의 serverAbsent와 같은 뜻) */
        public boolean upstreamServerAbsent() {
            return Set.of("dns", "connect", "tls").contains(upstreamError);
        }
    }

    private final String url;
    private final String key;
    private final Map<Reason, Counter> failures = new EnumMap<>(Reason.class);

    public DomesticRouteClient(DomesticRouteProperties properties, MeterRegistry meterRegistry) {
        this.url = properties.url();
        this.key = properties.key();
        // 알림 규칙이 increase()로 본다 — 처음 실패하는 순간에 생기면 그 첫 실패를 못 센다
        for (Reason reason : Reason.values()) {
            failures.put(reason, Counter.builder("elibrary.route.failed")
                    .description("국내 요청 경로 자체의 실패(사이트 쪽 실패는 세지 않는다)")
                    .tag("reason", reason.tag())
                    .register(meterRegistry));
        }
    }

    /**
     * @param target        대상 주소 전체(쿼리 포함). 경로가 받는 경로는 검색 두 갈래와 /robots.txt뿐이다
     * @param deadlineNanos 사이트 마감(System.nanoTime 기준)
     */
    public Relayed get(String target, long deadlineNanos) {
        int timeoutMs = ELibClient.remainingMillis(deadlineNanos);
        // 함수는 넘긴 마감이 여유(300ms) 이하면 대상에 보내지 않고 timeout을 돌려준다 — 부르지 않고 같은 답을 낸다.
        // 부르면 결과가 정해진 호출이 Lambda 호출 수(자동 차단 경보)를 쓰고, 연결 시간 제한이 짧아(수십 ms)
        // 연결 시간 초과가 경로 실패로 잘못 세진다(1차 리뷰 1). 이 아래로는 연결에 최소 약 600ms를 준다
        if (tooLateToCall(timeoutMs)) {
            throw new ELibraryClientException(ELibraryClientException.Kind.TIMEOUT, "국내 요청 경로를 부를 시간이 남지 않음");
        }
        Connection.Response response;
        try {
            response = Jsoup.connect(url)
                    .header("x-route-key", key)
                    .header("x-route-target", target)
                    // Jsoup은 첫 응답을 시간 제한의 절반까지만 기다린다(UrlConnectionExecutor setReadTimeout(timeout / 2)).
                    // 함수는 이 값 − 300ms까지만 대상을 기다리므로 앱이 포기하기 전에 대상 쪽 시간 초과를 알려 준다
                    .header("x-route-deadline-ms", String.valueOf(timeoutMs / 2))
                    .timeout(timeoutMs)
                    .followRedirects(false)
                    .ignoreHttpErrors(true)
                    .ignoreContentType(true)
                    .execute();
        } catch (SocketTimeoutException e) {
            throw timeoutOrConnect(e);
        } catch (IOException e) {
            throw fail(Reason.CONNECT, e.getClass().getSimpleName());
        } catch (RuntimeException e) {
            // Jsoup은 잘못된 주소를 주소 전체가 든 메시지로 던진다(IllegalArgumentException) — 클래스 이름만 남긴다(1차 리뷰 3)
            throw fail(Reason.CONNECT, e.getClass().getSimpleName());
        }

        // 본문을 읽지 않고 끝나는 길(429·5xx, 대상 쪽 오류, 약속 밖 응답)도 응답 스트림을 닫는다 — 닫지 않으면 연결이 GC 때까지
        // 남고(11-30 로컬 재현: 8초 넘게 열림), 닫으면 JDK 정리기가 남은 본문을 잠깐 읽다 약 5초 안에 끊는다. 자동 차단 중에는
        // 경유 호출마다 429라 이 길이 매번 탄다(외부 검증 1 '응답 자원 정리')
        try {
            return readRelayed(response);
        } finally {
            discard(response);
        }
    }

    private Relayed readRelayed(Connection.Response response) {
        // 상태는 본문보다 먼저 본다 — Jsoup은 본문을 늦게 읽어, 429·5xx의 본문이 늦게 오면 읽기 시간 초과(TIMEOUT)로 바뀌어
        // 경로 실패 알림이 빠지고 계약 확인에서는 사이트 고장 후보가 된다(외부 검증 1, 11-30 로컬 재현)
        int status = response.statusCode();
        if (status != 200) {
            throw fail(reasonOf(status, response), "http " + status);
        }
        String upstreamError = response.header("x-route-upstream-error");
        if (upstreamError != null) {
            if (!UPSTREAM_ERRORS.contains(upstreamError)) {
                throw fail(Reason.BAD_RESPONSE, "모르는 대상 오류 값");
            }
            return new Relayed(0, upstreamError, null, null, null, new byte[0]);
        }
        int upstreamStatus = parseStatus(response.header("x-route-upstream-status"));
        if (upstreamStatus < 0) {
            throw fail(Reason.BAD_RESPONSE, "대상 상태 헤더 없음·잘못됨");
        }
        // 함수는 대상 본문을 늘 gzip으로 보낸다. 헤더가 빠지면 Jsoup이 압축된 바이트를 그대로 본문으로 읽어, robots 금지 규칙이
        // "규칙 없음 = 전부 허용"으로 바뀐다(robots를 어기는 쪽으로 실패) — 약속 밖 응답으로 막는다(외부 검증 2)
        if (!"gzip".equalsIgnoreCase(String.valueOf(response.header("Content-Encoding")).strip())) {
            throw fail(Reason.BAD_RESPONSE, "대상 본문 압축 헤더 없음");
        }
        byte[] body;
        try {
            // Jsoup은 본문을 늦게 읽는다 — 읽다 난 입출력 오류는 UncheckedIOException으로 온다
            body = response.bodyAsBytes();
        } catch (UncheckedIOException e) {
            if (e.getCause() instanceof SocketTimeoutException timeout) {
                throw timeoutOrConnect(timeout);
            }
            // 연결은 됐고 응답이 오다 끊기거나 gzip이 잘림 — 연결 실패(connect)와 조사할 곳이 달라 따로 센다(1차 리뷰 5)
            throw fail(Reason.BAD_RESPONSE, "본문 읽기 " + e.getCause().getClass().getSimpleName());
        }
        String upstreamType = response.header("x-route-upstream-type");
        // 문자셋은 약속에 있는 대상 값(x-route-upstream-type)에서 읽는다 — 경로의 Content-Type은 지금 같은 값을 복사할 뿐이다(2차 리뷰 6)
        return new Relayed(upstreamStatus, null, upstreamType, charsetOf(upstreamType),
                response.header("x-route-upstream-location"), body);
    }

    private static final java.util.regex.Pattern CHARSET = java.util.regex.Pattern.compile(
            "(?i)\\bcharset\\s*=\\s*[\"']?([^\\s;\"']+)");

    /** Content-Type의 charset. 없거나 모르는 이름이면 null(파서가 문서의 meta·BOM에서 찾는다 — 직접 요청과 같다) */
    static String charsetOf(String contentType) {
        if (contentType == null) {
            return null;
        }
        java.util.regex.Matcher matcher = CHARSET.matcher(contentType);
        if (!matcher.find()) {
            return null;
        }
        try {
            return java.nio.charset.Charset.isSupported(matcher.group(1)) ? matcher.group(1) : null;
        } catch (java.nio.charset.IllegalCharsetNameException e) {
            return null;
        }
    }

    // 이미 읽었으면(bodyAsBytes) Jsoup이 닫아 둔 버퍼를 닫을 뿐이다. 닫다 난 오류는 결과를 바꾸지 않는다
    private static void discard(Connection.Response response) {
        try {
            response.bodyStream().close();
        } catch (IOException | RuntimeException e) {
            // 무시
        }
    }

    /**
     * 넘길 마감(Jsoup 첫 응답 대기 = 시간 제한의 절반)이 함수의 여유 이하라 함수가 대상에 보내지 않을 때.
     * 검색 서비스도 하루 예산을 쓰기 전에 이것으로 거른다(보내지 않을 요청이 예산을 쓰지 않게, 외부 검증 7)
     */
    public static boolean tooLateToCall(long timeoutMs) {
        return timeoutMs / 2 <= ROUTE_DEADLINE_MARGIN_MS;
    }

    // HttpURLConnection은 연결 단계를 "connect timed out", 응답 대기를 "Read timed out"으로 적는다(RobotsTxtFetcher와 같은 구분).
    // 한계(외부 검증 3, 11-30 로컬 재현): TCP는 맺고 TLS 협상에서 멈추면 Java는 "Read timed out"을 던져 TIMEOUT으로 센다 —
    // 메시지로는 못 가르고, 가르려면 스택의 JDK 내부 TLS 클래스 이름을 봐야 해 깨지기 쉬워 받아들였다. 사용자 화면은 같고
    // 경로 실패 알림만 빠진다(주간 경유 확인은 고장 후보로 알리고, 안내문이 경유 행은 바로 INACTIVE로 내리지 말라고 한다)
    ELibraryClientException timeoutOrConnect(SocketTimeoutException e) {
        if (e.getMessage() != null && e.getMessage().toLowerCase(Locale.ROOT).contains("connect timed out")) {
            return fail(Reason.CONNECT, "연결 시간 초과");
        }
        return new ELibraryClientException(ELibraryClientException.Kind.TIMEOUT, "국내 요청 경로 응답 시간 초과");
    }

    private static Reason reasonOf(int status, Connection.Response response) {
        if (status == 403) {
            // 함수 자신의 거절은 본문으로 가른다. Lambda가 함수 앞에서 거절한 403(본문이 다름)은 권한 문제라 forbidden에 묶는다.
            // 본문을 못 읽으면(늦음·끊김) forbidden — 어느 쪽이든 경로 실패다
            try {
                return new String(response.bodyAsBytes(), java.nio.charset.StandardCharsets.UTF_8).contains("\"not_allowed\"")
                        ? Reason.NOT_ALLOWED : Reason.FORBIDDEN;
            } catch (RuntimeException e) {
                return Reason.FORBIDDEN;
            }
        }
        if (status == 429) {
            return Reason.THROTTLED;
        }
        if (status >= 500 && status < 600) {
            return Reason.SERVER_ERROR;
        }
        return Reason.BAD_RESPONSE;
    }

    private static int parseStatus(String value) {
        if (value == null) {
            return -1;
        }
        try {
            int status = Integer.parseInt(value.strip());
            return status >= 100 && status <= 599 ? status : -1;
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    private ELibraryClientException fail(Reason reason, String detail) {
        failures.get(reason).increment();
        log.warn("국내 요청 경로 실패: reason={}, 원인={}", reason.tag(), detail);
        return new ELibraryClientException(ELibraryClientException.Kind.RELAY_FAILED, "국내 요청 경로 실패: " + reason.tag());
    }
}
