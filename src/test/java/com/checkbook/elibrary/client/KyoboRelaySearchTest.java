package com.checkbook.elibrary.client;

import com.checkbook.elibrary.client.ELibraryClientException.Kind;
import com.checkbook.elibrary.domain.FetchRoute;
import com.checkbook.elibrary.dto.ELibrarySearchResponse;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import okio.Buffer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.charset.Charset;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * 교보 검색을 국내 요청 경로(RELAY)로 보낼 때 — 맞다의 기준 1·2(결정 2026-11-29 앱 연결).
 * 가짜 경로 서버가 함수 역할을 하고, 대상 주소(lib.example.kr)에는 실제로 요청하지 않는다
 */
class KyoboRelaySearchTest {

    private static final String KEY = "test-route-secret-0123456789abcdef";
    private static final String HTTPS_TARGET = "https://lib.example.kr:444";
    private static final String HTTP_TARGET = "http://lib.example.kr:7777";

    // 합성 HTML(교보 템플릿 구조만 흉내). 상세 주소는 상대 경로라 기준 주소가 결과에 드러난다
    private static final String BOOKS = """
            <html><body>
              <ul class="book_resultList">
                <li>
                  <div class="img"><img src="/img/1.jpg"></div>
                  <ul>
                    <li class="tit"><a href="/elibrary-front/content/contentView.ink"
                        onclick="fnContentClick(this, '001', 'B1', 'C1', 'S1')">자바의 정석</a></li>
                    <li class="writer">남궁성 2016-01-01 <span>도우출판</span></li>
                  </ul>
                  <input type="button" name="brwBtn" value="대출">
                </li>
                <li>
                  <ul><li class="tit"><a href="/detail?id=2">이펙티브 자바</a></li></ul>
                  <input type="button" name="reveBtn" value="예약">
                </li>
              </ul>
            </body></html>
            """;

    private final MockWebServer route = new MockWebServer();
    private KyoboELibClient client;

    @BeforeEach
    void setUp() throws IOException {
        route.start();
        client = new KyoboELibClient(new DomesticRouteClient(
                new DomesticRouteProperties(route.url("/").toString(), KEY), new SimpleMeterRegistry()));
    }

    @AfterEach
    void tearDown() throws IOException {
        route.shutdown();
    }

    private static MockResponse upstream(int status, String html) throws IOException {
        return DomesticRouteClientTest.upstream(status, html);
    }

    private static Buffer gzipBytes(byte[] raw) throws IOException {
        java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
        try (java.util.zip.GZIPOutputStream out = new java.util.zip.GZIPOutputStream(bytes)) {
            out.write(raw);
        }
        return new Buffer().write(bytes.toByteArray());
    }

    private List<ELibrarySearchResponse.ELibraryBook> relaySearch(String base) {
        return client.search(base, FetchRoute.RELAY, "자바", System.nanoTime() + 5_000_000_000L);
    }

    @Test
    void 경로로_받은_페이지는_직접_받았을_때와_같은_책_목록이고_주소는_대상_기준이다() throws Exception {
        route.enqueue(upstream(200, BOOKS));
        List<ELibrarySearchResponse.ELibraryBook> relayed = relaySearch(HTTPS_TARGET);

        List<ELibrarySearchResponse.ELibraryBook> direct;
        try (MockWebServer library = new MockWebServer()) {
            library.enqueue(new MockResponse().setHeader("Content-Type", "text/html; charset=UTF-8").setBody(BOOKS));
            library.start();
            direct = new KyoboELibClient(null).search(library.url("/").toString().replaceAll("/$", ""), "자바");
        }

        assertThat(relayed).extracting(b -> b.title(), b -> b.author(), b -> b.publisher(), b -> b.available())
                .isEqualTo(direct.stream().map(b -> org.assertj.core.groups.Tuple.tuple(
                        b.title(), b.author(), b.publisher(), b.available())).toList());
        assertThat(relayed.get(0).detailUrl())
                .isEqualTo(HTTPS_TARGET + "/elibrary-front/content/contentView.ink?cttsDvsnCode=001&brcd=B1&ctgrId=C1&sntnAuthCode=S1");
        assertThat(relayed.get(0).coverUrl()).isEqualTo(HTTPS_TARGET + "/img/1.jpg");
        RecordedRequest request = route.takeRequest();
        assertThat(request.getHeader("x-route-target"))
                .startsWith(HTTPS_TARGET + "/search/searchList.ink?schClst=all&schDvsn=000&schTxt=");
    }

    @Test
    void 대상의_문자셋을_따라_읽는다() throws Exception {
        String html = "<html><body><ul class=\"book_resultList\"><li><ul><li class=\"tit\"><a href=\"/d\">한강</a></li></ul>"
                + "<input type=\"button\" name=\"brwBtn\" value=\"대출\"></li></ul></body></html>";
        // 경로의 Content-Type은 다르게 둔다 — 약속에 있는 대상 값(x-route-upstream-type)에서 읽는지 본다(2차 리뷰 6)
        route.enqueue(new MockResponse()
                .setHeader("Content-Type", "application/octet-stream")
                .setHeader("x-route-upstream-status", "200")
                .setHeader("x-route-upstream-type", "text/html; charset=EUC-KR")
                .setHeader("Content-Encoding", "gzip")
                .setBody(gzipBytes(html.getBytes(Charset.forName("EUC-KR")))));

        assertThat(relaySearch(HTTPS_TARGET)).extracting(b -> b.title()).containsExactly("한강");
    }

    @Test
    void 대상이_404면_다음_갈래를_경로로_부른다() throws Exception {
        route.enqueue(upstream(404, "not found"));
        route.enqueue(upstream(200, BOOKS));

        assertThat(relaySearch(HTTPS_TARGET)).hasSize(2);
        assertThat(route.takeRequest().getHeader("x-route-target")).startsWith(HTTPS_TARGET + "/search/searchList.ink?");
        assertThat(route.takeRequest().getHeader("x-route-target"))
                .startsWith(HTTPS_TARGET + "/elibrary-front/search/searchList.ink?");
    }

    @Test
    void http_경유_행은_https_추측_갈래를_만들지_않아_두_갈래가_404면_주소_없음이다() throws Exception {
        // 추측한 https 출처는 허용 목록에 없어 경로가 not_allowed로 거절한다 — 부르면 '주소 없음'이 경로 실패로 바뀐다(카드 1)
        route.enqueue(upstream(404, ""));
        route.enqueue(upstream(404, ""));
        route.enqueue(new MockResponse().setResponseCode(403).setBody("{\"error\":\"not_allowed\"}"));

        assertThatThrownBy(() -> relaySearch(HTTP_TARGET))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.ENDPOINT_NOT_FOUND));
        assertThat(route.getRequestCount()).isEqualTo(2);
        assertThat(KyoboELibClient.searchBases(HTTP_TARGET, FetchRoute.RELAY))
                .containsExactly(HTTP_TARGET, HTTP_TARGET + "/elibrary-front");
        assertThat(KyoboELibClient.searchBases(HTTP_TARGET, FetchRoute.DIRECT)).hasSize(3);
    }

    @Test
    void 대상의_3xx는_따라가지_않고_HTTP_오류다() throws Exception {
        route.enqueue(upstream(302, "").setHeader("x-route-upstream-location", HTTPS_TARGET + "/sso"));

        assertThatThrownBy(() -> relaySearch(HTTPS_TARGET))
                .isInstanceOfSatisfying(ELibraryClientException.class, e -> assertThat(e.kind()).isEqualTo(Kind.HTTP_ERROR));
        assertThat(route.getRequestCount()).isEqualTo(1);
    }

    @Test
    void 대상의_5xx는_HTTP_오류이고_HTML이_아니면_구조_변경이다() throws Exception {
        route.enqueue(upstream(503, "busy"));
        route.enqueue(upstream(200, "{}").setHeader("x-route-upstream-type", "application/json"));

        assertThatThrownBy(() -> relaySearch(HTTPS_TARGET))
                .isInstanceOfSatisfying(ELibraryClientException.class, e -> assertThat(e.kind()).isEqualTo(Kind.HTTP_ERROR));
        assertThatThrownBy(() -> relaySearch(HTTPS_TARGET))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.STRUCTURE_CHANGED));
    }

    @Test
    void 대상_쪽_오류는_직접_요청과_같은_종류다() throws Exception {
        route.enqueue(new MockResponse().setHeader("x-route-upstream-error", "timeout"));
        route.enqueue(new MockResponse().setHeader("x-route-upstream-error", "connect"));

        assertThatThrownBy(() -> relaySearch(HTTPS_TARGET))
                .isInstanceOfSatisfying(ELibraryClientException.class, e -> assertThat(e.kind()).isEqualTo(Kind.TIMEOUT));
        assertThatThrownBy(() -> relaySearch(HTTPS_TARGET))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.CONNECTION_FAILED));
        // 대상 쪽 오류는 다음 갈래로 넘어가지 않는다(직접 요청도 404만 넘어간다)
        assertThat(route.getRequestCount()).isEqualTo(2);
    }

    @Test
    void 경로가_실패하면_다음_갈래를_보지_않고_경로_실패다() throws Exception {
        route.enqueue(new MockResponse().setResponseCode(429));

        assertThatThrownBy(() -> relaySearch(HTTPS_TARGET))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
        assertThat(route.getRequestCount()).isEqualTo(1);
    }

    @Test
    void DIRECT_행은_경로를_거치지_않는다() throws Exception {
        try (MockWebServer library = new MockWebServer()) {
            library.enqueue(new MockResponse().setHeader("Content-Type", "text/html; charset=UTF-8").setBody(BOOKS));
            library.start();

            assertThat(client.search(library.url("/").toString(), FetchRoute.DIRECT, "자바",
                    System.nanoTime() + 5_000_000_000L)).hasSize(2);
            assertThat(library.getRequestCount()).isEqualTo(1);
        }
        assertThat(route.getRequestCount()).isZero();
    }

    @Test
    void 경로_없이_만든_클라이언트와_북큐브는_RELAY를_경로_실패로_답한다() {
        assertThatThrownBy(() -> new KyoboELibClient(null).search(HTTPS_TARGET, FetchRoute.RELAY, "자바",
                System.nanoTime() + 5_000_000_000L))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
        assertThatThrownBy(() -> new BookcubeELibClient().search(HTTPS_TARGET, FetchRoute.RELAY, "자바",
                System.nanoTime() + 5_000_000_000L))
                .isInstanceOfSatisfying(ELibraryClientException.class,
                        e -> assertThat(e.kind()).isEqualTo(Kind.RELAY_FAILED));
    }
}
