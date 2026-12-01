package com.checkbook.elibrary.client;

import com.checkbook.elibrary.client.ELibraryClientException.Kind;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import okhttp3.mockwebserver.SocketPolicy;
import okio.Buffer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPOutputStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * 국내 요청 경로의 약속(infra/domestic-route/README.md "요청과 응답")을 가짜 경로 서버로 확인한다.
 * 실제 함수·도서관은 부르지 않는다
 */
@ExtendWith(OutputCaptureExtension.class)
public class DomesticRouteClientTest {

    private static final String KEY = "test-route-secret-0123456789abcdef";
    private static final String TARGET = "https://lib.example.kr:444/elibrary-front/search/searchList.ink?schTxt=%ED%95%9C%EA%B0%95";

    private final MockWebServer server = new MockWebServer();
    private final SimpleMeterRegistry meterRegistry = new SimpleMeterRegistry();
    private DomesticRouteClient client;
    private String routeUrl;

    @BeforeEach
    void setUp() throws IOException {
        server.start();
        routeUrl = server.url("/").toString();
        client = new DomesticRouteClient(new DomesticRouteProperties(routeUrl, KEY), meterRegistry);
    }

    @AfterEach
    void tearDown() throws IOException {
        server.shutdown();
    }

    private static long deadline(long millis) {
        return System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(millis);
    }

    private double failed(String reason) {
        return meterRegistry.get("elibrary.route.failed").tag("reason", reason).counter().count();
    }

    private static Buffer gzip(String text) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (GZIPOutputStream out = new GZIPOutputStream(bytes)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        }
        return new Buffer().write(bytes.toByteArray());
    }

    /** 함수가 대상에 요청해 받은 응답(route.mjs 끝 부분과 같은 모양) */
    public static MockResponse upstream(int status, String html) throws IOException {
        return new MockResponse()
                .setHeader("Content-Encoding", "gzip")
                .setHeader("Content-Type", "text/html; charset=UTF-8")
                .setHeader("x-route-upstream-status", String.valueOf(status))
                .setHeader("x-route-upstream-type", "text/html; charset=UTF-8")
                .setBody(gzip(html));
    }

    @Test
    void 실패_이유는_돌기_전에_0으로_있다() {
        for (String reason : new String[]{"forbidden", "not_allowed", "throttled", "server_error", "connect", "bad_response"}) {
            assertThat(failed(reason)).as(reason).isZero();
        }
    }

    @Test
    void 비밀_대상_남은_마감을_헤더로_보내고_gzip_본문을_풀어_돌려준다() throws Exception {
        server.enqueue(upstream(200, "<html><body>한강</body></html>"));

        DomesticRouteClient.Relayed relayed = client.get(TARGET, deadline(5000));

        assertThat(relayed.status()).isEqualTo(200);
        assertThat(relayed.upstreamError()).isNull();
        assertThat(new String(relayed.body(), StandardCharsets.UTF_8)).isEqualTo("<html><body>한강</body></html>");
        assertThat(relayed.contentType()).isEqualTo("text/html; charset=UTF-8");
        assertThat(relayed.charset()).isEqualToIgnoringCase("UTF-8");
        RecordedRequest request = server.takeRequest();
        assertThat(request.getMethod()).isEqualTo("GET");
        assertThat(request.getHeader("x-route-key")).isEqualTo(KEY);
        assertThat(request.getHeader("x-route-target")).isEqualTo(TARGET);
        // Jsoup이 첫 응답을 시간 제한의 절반까지만 기다리므로 그 값을 넘긴다
        long deadlineMs = Long.parseLong(request.getHeader("x-route-deadline-ms"));
        assertThat(deadlineMs).isBetween(2000L, 2500L);
    }

    @Test
    void 대상의_404와_3xx_위치는_실패가_아니라_대상_결과로_돌려준다() throws Exception {
        server.enqueue(upstream(404, "not found"));
        server.enqueue(upstream(302, "").setHeader("x-route-upstream-location", "https://lib.example.kr:444/other"));

        assertThat(client.get(TARGET, deadline(5000)).status()).isEqualTo(404);
        DomesticRouteClient.Relayed redirect = client.get(TARGET, deadline(5000));
        assertThat(redirect.status()).isEqualTo(302);
        assertThat(redirect.location()).isEqualTo("https://lib.example.kr:444/other");
        assertThat(meterRegistry.get("elibrary.route.failed").counters()).allMatch(c -> c.count() == 0);
    }

    @ParameterizedTest
    @CsvSource({
            "timeout, TIMEOUT, false",
            "dns, CONNECTION_FAILED, true",
            "connect, CONNECTION_FAILED, true",
            "tls, CONNECTION_FAILED, true",
            "blocked_address, CONNECTION_FAILED, false",
            "too_large, HTTP_ERROR, false",
            "encoding, HTTP_ERROR, false",
    })
    void 대상_쪽_오류는_경로_실패로_세지_않고_기존_종류로_나눈다(String error, Kind kind, boolean serverAbsent) throws Exception {
        server.enqueue(new MockResponse().setHeader("x-route-upstream-error", error).setHeader("Content-Encoding", "gzip")
                .setBody(gzip("")));

        DomesticRouteClient.Relayed relayed = client.get(TARGET, deadline(5000));

        assertThat(relayed.upstreamError()).isEqualTo(error);
        assertThat(relayed.upstreamErrorKind()).isEqualTo(kind);
        assertThat(relayed.upstreamServerAbsent()).isEqualTo(serverAbsent);
        assertThat(meterRegistry.get("elibrary.route.failed").counters()).allMatch(c -> c.count() == 0);
    }

    @ParameterizedTest
    @CsvSource(delimiter = '|', value = {
            "403 | {\"error\":\"forbidden\"}   | forbidden",
            "403 | {\"error\":\"not_allowed\"} | not_allowed",
            "403 | {\"Message\":\"Forbidden\"} | forbidden",
            "429 | {\"Reason\":\"ConcurrentInvocationLimitExceeded\"} | throttled",
            "502 | {\"Message\":\"Internal Server Error\"} | server_error",
            "500 | ''                        | server_error",
            "405 | {\"error\":\"method_not_allowed\"} | bad_response",
            "404 | ''                        | bad_response",
            "302 | ''                        | bad_response",
    })
    void 경로_자체의_거절과_오류는_경로_실패로_세고_이유를_남긴다(int status, String body, String reason) {
        server.enqueue(new MockResponse().setResponseCode(status).setHeader("Content-Type", "application/json").setBody(body));

        assertThatThrownBy(() -> client.get(TARGET, deadline(5000)))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
        assertThat(failed(reason)).isEqualTo(1);
    }

    @Test
    void 필수_헤더가_없거나_모르는_값이면_약속_밖_응답이다() throws Exception {
        server.enqueue(new MockResponse().setBody("<html></html>"));                                    // 상태 헤더 없음
        server.enqueue(new MockResponse().setHeader("x-route-upstream-status", "abc").setBody(""));    // 숫자 아님
        server.enqueue(new MockResponse().setHeader("x-route-upstream-status", "0").setBody(""));      // 범위 밖
        server.enqueue(new MockResponse().setHeader("x-route-upstream-error", "weird").setBody(""));   // 모르는 오류 값

        for (int i = 0; i < 4; i++) {
            assertThatThrownBy(() -> client.get(TARGET, deadline(5000)))
                    .isInstanceOfSatisfying(ELibraryClientException.class,
                            e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
        }
        assertThat(failed("bad_response")).isEqualTo(4);
    }

    @Test
    void 경로_주소에_연결하지_못하면_경로_실패다() throws IOException {
        server.shutdown();   // 같은 포트에 아무도 없다

        assertThatThrownBy(() -> client.get(TARGET, deadline(5000)))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
        assertThat(failed("connect")).isEqualTo(1);
    }

    @Test
    void 연결은_됐는데_답이_늦으면_시간_초과이고_경로_실패로_세지_않는다() {
        server.enqueue(new MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE));

        // 마감을 넉넉히 둬 부르기 전 검사(남은 약 600ms 이하)가 아니라 실제 읽기 시간 초과로 끝나게 한다(2차 리뷰 6)
        assertThatThrownBy(() -> client.get(TARGET, deadline(3000)))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.TIMEOUT));
        assertThat(server.getRequestCount()).isEqualTo(1);
        assertThat(meterRegistry.get("elibrary.route.failed").counters()).allMatch(c -> c.count() == 0);
    }

    @Test
    void 부르기_전_검사의_경계는_함수의_여유_300ms다() {
        // Jsoup 첫 응답 대기 = 시간 제한의 절반. 601 → 300(함수가 보내지 않음), 602 → 301(보냄)
        assertThat(DomesticRouteClient.tooLateToCall(601)).isTrue();
        assertThat(DomesticRouteClient.tooLateToCall(602)).isFalse();
    }

    @Test
    void 연결_단계_시간_초과는_경로_실패이고_읽기_시간_초과는_시간_초과다() {
        // HttpURLConnection 메시지로 가른다 — 연결 시간 초과는 실제 망에서만 재현돼 분류 함수를 직접 본다(2차 리뷰 6)
        assertThat(client.timeoutOrConnect(new java.net.SocketTimeoutException("Connect timed out")).kind())
                .isEqualTo(Kind.RELAY_FAILED);
        assertThat(failed("connect")).isEqualTo(1);
        assertThat(client.timeoutOrConnect(new java.net.SocketTimeoutException("Read timed out")).kind())
                .isEqualTo(Kind.TIMEOUT);
        assertThat(client.timeoutOrConnect(new java.net.SocketTimeoutException()).kind()).isEqualTo(Kind.TIMEOUT);
        assertThat(failed("connect")).isEqualTo(1);
    }

    @Test
    void 문자셋은_대상의_Content_Type에서_읽는다() {
        assertThat(DomesticRouteClient.charsetOf("text/html; charset=EUC-KR")).isEqualTo("EUC-KR");
        assertThat(DomesticRouteClient.charsetOf("text/html;charset=\"utf-8\"")).isEqualTo("utf-8");
        assertThat(DomesticRouteClient.charsetOf("text/html")).isNull();
        assertThat(DomesticRouteClient.charsetOf("text/html; charset=no-such-charset")).isNull();
        assertThat(DomesticRouteClient.charsetOf(null)).isNull();
    }

    @Test
    void 함수가_대상에_보내지_않을_만큼만_남았으면_부르지_않고_시간_초과다() {
        // 함수는 넘긴 마감(남은 시간의 절반) ≤ 300ms면 대상에 보내지 않는다 — 부르면 Lambda 호출만 쓰고, 연결 시간 제한이
        // 짧아 연결 시간 초과가 경로 실패로 잘못 세진다(1차 리뷰 1). 경계: 남은 600ms 안팎
        assertThatThrownBy(() -> client.get(TARGET, deadline(600)))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.TIMEOUT));
        assertThatThrownBy(() -> client.get(TARGET, deadline(30)))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.TIMEOUT));
        assertThat(server.getRequestCount()).isZero();
        assertThat(meterRegistry.get("elibrary.route.failed").counters()).allMatch(c -> c.count() == 0);
    }

    @Test
    void 잘못된_주소여도_주소는_예외_메시지에_나오지_않는다(CapturedOutput output) {
        // Jsoup은 잘못된 주소를 주소 전체가 든 메시지로 던진다. 기동 검사가 먼저 막지만 여기서도 새지 않게(1차 리뷰 3)
        String badUrl = "https://route-secret-host.example:99999999/";
        DomesticRouteClient bad = new DomesticRouteClient(new DomesticRouteProperties(badUrl, KEY), meterRegistry);

        assertThatThrownBy(() -> bad.get(TARGET, deadline(5000)))
                .isInstanceOfSatisfying(ELibraryClientException.class, e -> {
                    assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED);
                    assertThat(e.toString()).doesNotContain("route-secret-host");
                    assertThat(e.getCause()).isNull();
                });
        assertThat(output.getAll()).doesNotContain("route-secret-host");
    }

    @Test
    void 응답_도중_끊기면_경로_실패이고_연결_실패와_따로_센다() throws Exception {
        server.enqueue(upstream(200, "<html>" + "가".repeat(20_000) + "</html>")
                .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY));

        assertThatThrownBy(() -> client.get(TARGET, deadline(5000)))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
        assertThat(failed("bad_response")).isEqualTo(1);
        assertThat(failed("connect")).isZero();
    }

    @Test
    void 마감이_다_됐으면_보내지_않고_시간_초과다() {
        assertThatThrownBy(() -> client.get(TARGET, System.nanoTime()))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.TIMEOUT));
        assertThat(server.getRequestCount()).isZero();
    }

    @Test
    void 비밀과_경로_주소는_로그와_예외_메시지에_나오지_않는다(CapturedOutput output) throws IOException {
        server.enqueue(new MockResponse().setResponseCode(403).setBody("{\"error\":\"forbidden\"}"));
        server.enqueue(new MockResponse().setResponseCode(502));
        server.enqueue(new MockResponse().setBody(""));
        StringBuilder messages = new StringBuilder();
        for (int i = 0; i < 3; i++) {
            try {
                client.get(TARGET, deadline(5000));
            } catch (ELibraryClientException e) {
                for (Throwable t = e; t != null; t = t.getCause()) {
                    messages.append(t).append('\n');
                }
            }
        }
        server.shutdown();
        try {
            client.get(TARGET, deadline(5000));
        } catch (ELibraryClientException e) {
            for (Throwable t = e; t != null; t = t.getCause()) {
                messages.append(t).append('\n');
            }
        }

        String hostPort = java.net.URI.create(routeUrl).getRawAuthority();
        assertThat(output.getAll()).contains("국내 요청 경로 실패").doesNotContain(KEY).doesNotContain(hostPort);
        assertThat(messages.toString()).contains("국내 요청 경로 실패").doesNotContain(KEY).doesNotContain(hostPort);
        assertThat(new DomesticRouteProperties(routeUrl, KEY).toString()).doesNotContain(KEY).doesNotContain(hostPort);
    }

    // ── 외부 검증(11-30) 인수 시험 ──

    @Test
    void 함수의_429와_5xx는_본문이_늦게_와도_기다리지_않고_경로_실패다() {
        // Jsoup은 본문을 늦게 읽는다 — 본문부터 읽으면 읽기 시간 초과(TIMEOUT)로 바뀌어 알림이 빠졌다(외부 검증 1)
        server.enqueue(new MockResponse().setResponseCode(429).setBody("{\"Reason\":\"x\"}").setBodyDelay(3, TimeUnit.SECONDS));
        server.enqueue(new MockResponse().setResponseCode(502).setBody("{}").setBodyDelay(3, TimeUnit.SECONDS));
        long started = System.nanoTime();

        for (int i = 0; i < 2; i++) {
            assertThatThrownBy(() -> client.get(TARGET, deadline(5000)))
                    .isInstanceOfSatisfying(ELibraryClientException.class,
                            e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
        }
        assertThat(failed("throttled")).isEqualTo(1);
        assertThat(failed("server_error")).isEqualTo(1);
        assertThat(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)).isLessThan(2500);
    }

    @Test
    void 함수의_403_본문을_못_읽어도_경로_실패다() {
        server.enqueue(new MockResponse().setResponseCode(403).setBody("{\"error\":\"not_allowed\"}")
                .setBodyDelay(5, TimeUnit.SECONDS));

        assertThatThrownBy(() -> client.get(TARGET, deadline(3000)))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
        assertThat(failed("forbidden")).isEqualTo(1);
    }

    @Test
    void 대상_본문의_gzip_헤더가_빠지면_압축된_바이트를_본문으로_읽지_않고_약속_밖_응답이다() throws Exception {
        // 그대로 읽으면 robots 금지 규칙이 "규칙 없음 = 전부 허용"이 된다(외부 검증 2)
        server.enqueue(new MockResponse()
                .setHeader("x-route-upstream-status", "200")
                .setHeader("x-route-upstream-type", "text/plain")
                .setBody(gzip("User-agent: *\nDisallow: /search\n")));

        assertThatThrownBy(() -> client.get(TARGET, deadline(5000)))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
        assertThat(failed("bad_response")).isEqualTo(1);
    }

    @Test
    void 본문을_읽지_않고_끝낸_응답도_연결을_놓아_몇_초_안에_끊긴다() throws Exception {
        // 닫지 않으면 연결이 GC 때까지 남는다(11-30 재현: 8초 넘게 열림). 닫으면 JDK 정리기가 약 5초 안에 끊는다 —
        // 자동 차단 중에는 호출마다 429라 이 길을 매번 탄다(외부 검증 1 '응답 자원 정리')
        try (java.net.ServerSocket raw = new java.net.ServerSocket(0, 50, java.net.InetAddress.getLoopbackAddress())) {
            java.util.concurrent.CompletableFuture<Long> closedAfterMs = new java.util.concurrent.CompletableFuture<>();
            Thread fake = new Thread(() -> {
                try (java.net.Socket socket = raw.accept()) {
                    java.io.BufferedReader reader = new java.io.BufferedReader(
                            new java.io.InputStreamReader(socket.getInputStream(), StandardCharsets.ISO_8859_1));
                    String line;
                    while ((line = reader.readLine()) != null && !line.isEmpty()) {
                        // 요청 머리를 다 읽는다
                    }
                    // 상태만 보내고 본문(20바이트)은 보내지 않는다
                    socket.getOutputStream().write(("HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\n"
                            + "Content-Length: 20\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
                    socket.getOutputStream().flush();
                    long sent = System.nanoTime();
                    socket.setSoTimeout(9000);
                    try {
                        socket.getInputStream().read();   // 앱이 연결을 끊으면 -1
                        closedAfterMs.complete(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - sent));
                    } catch (java.net.SocketTimeoutException e) {
                        closedAfterMs.complete(Long.MAX_VALUE);
                    }
                } catch (IOException e) {
                    closedAfterMs.completeExceptionally(e);
                }
            });
            fake.setDaemon(true);
            fake.start();
            DomesticRouteClient rawClient = new DomesticRouteClient(
                    new DomesticRouteProperties("http://127.0.0.1:" + raw.getLocalPort() + "/", KEY), meterRegistry);

            assertThatThrownBy(() -> rawClient.get(TARGET, deadline(5000)))
                    .isInstanceOfSatisfying(ELibraryClientException.class,
                            e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
            assertThat(closedAfterMs.get(12, TimeUnit.SECONDS)).as("연결이 끊기기까지 ms").isLessThan(8000L);
        }
    }
}
