package com.checkbook.elibrary.client;

import com.checkbook.elibrary.domain.FetchRoute;
import com.checkbook.elibrary.domain.VendorType;
import com.checkbook.elibrary.dto.ELibrarySearchResponse;
import lombok.extern.slf4j.Slf4j;
import org.jsoup.Connection;
import org.jsoup.HttpStatusException;
import org.jsoup.Jsoup;
import org.jsoup.UnsupportedMimeTypeException;
import org.jsoup.nodes.Document;
import org.jsoup.nodes.Element;
import org.jsoup.select.Elements;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.Predicate;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@Slf4j
@Component
public class KyoboELibClient implements ELibClient {

    private static final List<String> EMPTY_RESULT_MARKERS = List.of(
            "검색 결과가 없습니다",
            "검색결과가 없습니다",
            "조회된 결과가 없습니다",
            "조회 결과가 없습니다",
            "검색된 자료가 없습니다",
            "검색된 도서가 없습니다",
            "검색하신 자료가 없습니다"
    );

    /** 브라우저 UA를 그대로 쓴다(결정 2026-10-20). robots.txt 판정은 이 UA의 제품 토큰(mozilla)으로 한다 */
    public static final String USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";

    private static final Map<String, String> HEADERS = Map.of(
            "User-Agent", USER_AGENT,
            "Accept-Language", "ko,en-US;q=0.9",
            "Accept", "text/html,application/xhtml+xml"
    );

    // 리다이렉트를 직접 따라갈 때의 상한(Jsoup 기본과 같은 20)
    private static final int MAX_REDIRECTS = 20;

    private static final Pattern DATE_PATTERN = Pattern.compile("(\\d{4}-\\d{2}-\\d{2})");

    // fnContentClick(this, 'cttsDvsnCode', 'brcd', 'ctgrId', 'sntnAuthCode', ...)
    private static final Pattern CONTENT_CLICK_PATTERN = Pattern.compile(
            "fnContentClick\\(this,\\s*'([^']*)',\\s*'([^']*)',\\s*'([^']*)',\\s*'([^']*)'");

    /** 국내 요청 경로. null(경로 없이 만든 시험·도구)이면 RELAY 행은 경로 실패 */
    private final DomesticRouteClient domesticRoute;

    // 생성자는 하나만 둔다 — 무인자 생성자가 있으면 @Autowired가 빠졌을 때 Spring이 그쪽을 골라 경유 행이 조용히 모두
    // 실패한다(2차 리뷰 2). 하나면 경로 빈이 없을 때 기동이 멈춘다
    @Autowired
    public KyoboELibClient(DomesticRouteClient domesticRoute) {
        this.domesticRoute = domesticRoute;
    }

    @Override
    public VendorType getVendorType() {
        return VendorType.KYOBO;
    }

    /** 리다이렉트를 따라가도 되는지 묻는 쪽이 거절했다(자동 수집이 robots가 막은 주소로 끌려가지 않게) */
    public static class RedirectNotAllowedException extends RuntimeException {

        public RedirectNotAllowedException(String location) {
            super("리다이렉트를 따라가지 않음: " + location);
        }
    }

    @Override
    public List<ELibrarySearchResponse.ELibraryBook> search(String rawBaseUrl, FetchRoute route, String keyword,
                                                            long deadlineNanos) {
        return search(rawBaseUrl, route, keyword, null, deadlineNanos);
    }

    /**
     * @param redirectGuard null이면 리다이렉트를 Jsoup이 따라간다(사용자 검색). 주어지면 리다이렉트마다 다음 주소를 묻고,
     *                      거절하면 {@link RedirectNotAllowedException}. 주간 계약 확인이 robots를 확인하려고 쓴다
     */
    public List<ELibrarySearchResponse.ELibraryBook> search(String rawBaseUrl, String keyword, Predicate<String> redirectGuard) {
        return search(rawBaseUrl, FetchRoute.DIRECT, keyword, redirectGuard);
    }

    /** 국내 요청 경로(RELAY)는 리다이렉트를 따라가지 않으므로 redirectGuard를 묻지 않는다 — 3xx는 HTTP 오류 */
    public List<ELibrarySearchResponse.ELibraryBook> search(String rawBaseUrl, FetchRoute route, String keyword,
                                                            Predicate<String> redirectGuard) {
        return search(rawBaseUrl, route, keyword, redirectGuard, System.nanoTime() + DEFAULT_SITE_TIMEOUT.toNanos());
    }

    private List<ELibrarySearchResponse.ELibraryBook> search(String rawBaseUrl, FetchRoute route, String keyword,
                                                             Predicate<String> redirectGuard, long deadlineNanos) {
        // 끝 '/'가 남은 주소는 '//search'를 부른다(10-20 전수 조사 12곳). 갈래 주소도 이 값으로 만든다
        String baseUrl = stripTrailingSlashes(rawBaseUrl);
        log.info("교보 전자도서관 검색: {}{}", baseUrl, route == FetchRoute.RELAY ? " (국내 요청 경로)" : "");

        List<String> candidates = searchBases(baseUrl, route);
        IOException lastException = null;

        // 사이트 하나의 실패는 흔하고(1,964곳) 사람이 고칠 일이 아니라 WARN — ERROR는 알림 대상이라 쓰지 않는다
        for (String candidate : candidates) {
            try {
                return doSearch(candidate, route, keyword, redirectGuard, deadlineNanos);
            } catch (HttpStatusException e) {
                if (e.getStatusCode() == 404) {
                    log.debug("교보 전자도서관 404, 다음 경로 시도: {}", candidate);
                    lastException = e;
                } else {
                    log.warn("교보 전자도서관 검색 실패: {}", candidate, e);
                    throw ELibraryClientException.ofIo("교보 전자도서관 접속 실패", e);
                }
            } catch (IOException e) {
                // http 주소를 https로 바꿔 본 마지막 후보만 추측이다 — 앞 경로들이 404였다면 그 실패는 '검색 주소 없음'으로 본다.
                // /elibrary-front는 실제로 쓰이는 경로라, 거기서 접속이 끊기면 사이트가 죽은 것이다(CodeRabbit #47)
                // 그 실패가 시간 초과여도 같다 — 진짜 경로 둘이 이미 404를 줬고, 443이 막힌(패킷을 버리는) http 사이트는 https
                // 추측이 늘 시간 초과로 끝난다. 시간 초과로 바꾸면 업체가 검색 주소를 바꿨을 때 그런 사이트가 '주소 없음'으로 안 세어져
                // 업체 변경 알림이 덜 울린다(T4 PR ③ 1차 리뷰 2를 검토하고 되돌림). 한계: 앞 두 경로가 느린 404로 사이트 마감을
                // 다 쓰면 https 추측을 보내기도 전에 remainingMillis가 TIMEOUT을 던져(IOException이 아니라 여기 안 옴) 시간 초과가 된다
                if (lastException != null && candidate.startsWith("https://") && baseUrl.startsWith("http://")) {
                    log.debug("교보 전자도서관 https 대체 경로도 실패: {}", candidate, e);
                    continue;
                }
                log.warn("교보 전자도서관 검색 실패: {}", candidate, e);
                throw ELibraryClientException.ofIo("교보 전자도서관 접속 실패", e);
            }
        }

        // 업체가 검색 주소를 바꾸면 모든 사이트가 여기로 온다 — 사이트 하나의 HTTP 오류와 나눈다
        log.warn("교보 전자도서관 모든 경로 실패: {}", baseUrl);
        throw new ELibraryClientException(ELibraryClientException.Kind.ENDPOINT_NOT_FOUND, "교보 전자도서관 접속 실패", lastException);
    }

    private static String stripTrailingSlashes(String url) {
        int end = url.length();
        while (end > 0 && url.charAt(end - 1) == '/') {
            end--;
        }
        return url.substring(0, end);
    }

    /**
     * 검색을 시도하는 갈래 주소(차례대로): 기본 → /elibrary-front → http면 https의 /elibrary-front.
     * 앞이 404면 다음으로 간다. 주간 계약 확인이 robots.txt를 볼 때도 이 목록을 쓴다(부르는 주소와 확인한 주소가 같게)
     */
    public static List<String> searchBases(String rawBaseUrl) {
        return searchBases(rawBaseUrl, FetchRoute.DIRECT);
    }

    /**
     * 국내 요청 경로(RELAY) 행은 https 추측 갈래를 만들지 않는다 — 경로는 허용 목록의 출처(DB의 최종 주소)만 받아, 추측한
     * https 출처는 사이트에 가 보지도 않고 거절된다(→ '주소 없음'이 경로 실패로 바뀜). 추측 갈래는 주소를 모르는 http 사이트를
     * 위한 것이라 주소를 확인해 넣은 경유 행에는 필요 없다(앱 연결 카드 1)
     */
    public static List<String> searchBases(String rawBaseUrl, FetchRoute route) {
        String baseUrl = stripTrailingSlashes(rawBaseUrl);
        List<String> candidates = new ArrayList<>();
        candidates.add(baseUrl);
        candidates.add(baseUrl + "/elibrary-front");
        if (route == FetchRoute.DIRECT && baseUrl.startsWith("http://")) {
            String httpsBase = "https" + baseUrl.substring(4);
            candidates.add(httpsBase + "/elibrary-front");
        }
        return candidates;
    }

    /** 갈래 주소 하나의 검색 주소 */
    public static String searchUrl(String searchBase, String keyword) {
        return searchBase + "/search/searchList.ink"
                + "?schClst=all"
                + "&schDvsn=000"
                + "&schTxt=" + URLEncoder.encode(keyword, StandardCharsets.UTF_8);
    }

    // 시간 제한은 요청마다 그때 남은 사이트 마감 — 갈래마다 새로 15초를 받던 것(갈래 수 × 15초)을 막는다.
    // 한계: Jsoup은 요청 하나 안에서도 연결 대기(T) 뒤 첫 응답 대기(T/2)를 따로 재 최대 약 1.5배까지 갈 수 있고(DNS는 안 묶임),
    // Jsoup이 리다이렉트를 따라갈 때(사용자 검색)는 홉마다 시간 제한을 새로 받는다(최대 20홉). 교보 사이트는 대개 0~2홉이라
    // 받아들였다 — 홉까지 묶으려면 계약 확인처럼 수동 리다이렉트(getFollowingAllowedRedirects)를 쓰면 된다(1차 리뷰 3)
    private List<ELibrarySearchResponse.ELibraryBook> doSearch(String searchBase, FetchRoute route, String keyword,
                                                                Predicate<String> redirectGuard, long deadlineNanos)
            throws IOException {
        String url = searchUrl(searchBase, keyword);
        Document document;
        if (route == FetchRoute.RELAY) {
            document = getViaDomesticRoute(url, deadlineNanos);
        } else if (redirectGuard == null) {
            document = Jsoup.connect(url).headers(HEADERS).timeout(ELibClient.remainingMillis(deadlineNanos)).get();
        } else {
            document = getFollowingAllowedRedirects(url, redirectGuard, deadlineNanos);
        }

        return parseResults(document, searchBase);
    }

    /**
     * 국내 요청 경로로 받은 대상 응답을 직접 요청과 같은 예외로 바꾼다 — 그래야 갈래·실패 종류 처리가 같다:
     * 200 외 상태는 HttpStatusException(404면 다음 갈래), HTML이 아니면 UnsupportedMimeTypeException, 대상 쪽 오류는 그 종류.
     * 경로 자체의 실패는 DomesticRouteClient가 RELAY_FAILED로 던진다(갈래를 더 보지 않는다 — 다음 갈래도 같은 경로를 탄다).
     * 리다이렉트는 따라가지 않는다(3xx → HTTP 오류). 파싱 기준 주소는 경로 주소가 아니라 대상 주소다
     */
    private Document getViaDomesticRoute(String url, long deadlineNanos) throws IOException {
        if (domesticRoute == null) {
            throw new ELibraryClientException(ELibraryClientException.Kind.RELAY_FAILED, "국내 요청 경로 설정 없음");
        }
        DomesticRouteClient.Relayed relayed = domesticRoute.get(url, deadlineNanos);
        if (relayed.upstreamError() != null) {
            throw new ELibraryClientException(relayed.upstreamErrorKind(),
                    "교보 전자도서관 접속 실패(국내 요청 경로: " + relayed.upstreamError() + ")");
        }
        if (relayed.status() < 200 || relayed.status() >= 300) {
            throw new HttpStatusException("국내 요청 경로로 받은 대상 응답 " + relayed.status(), relayed.status(), url);
        }
        if (!isHtmlType(relayed.contentType())) {
            throw new UnsupportedMimeTypeException("HTML이 아닌 응답", relayed.contentType(), url);
        }
        return Jsoup.parse(new ByteArrayInputStream(relayed.body()), relayed.charset(), url);
    }

    // Jsoup에 리다이렉트를 맡기면 어디로 갔는지 묻지 못한다 — 한 번씩 받아 다음 주소를 물은 뒤 따라간다.
    // Jsoup이 따라갈 때 하는 일을 같게 한다: 받은 쿠키(세션)를 같은 호스트로 가는 다음 요청에 싣고, Location의 공백을 고치고,
    // 리다이렉트 응답의 형식은 보지 않는다. 마지막 응답은 get()과 같게 404 → HttpStatusException, HTML 아님 → 구조 변경
    private static Document getFollowingAllowedRedirects(String url, Predicate<String> redirectGuard, long deadlineNanos)
            throws IOException {
        String current = url;
        Map<String, String> cookies = new HashMap<>();
        String cookieHost = hostOf(url);
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            // 다른 호스트로 넘어가면 앞 호스트의 쿠키는 싣지 않는다
            String host = hostOf(current);
            if (!Objects.equals(host, cookieHost)) {
                cookies.clear();
                cookieHost = host;
            }
            Connection.Response response = Jsoup.connect(current)
                    .headers(HEADERS)
                    .cookies(cookies)
                    .timeout(ELibClient.remainingMillis(deadlineNanos))
                    .followRedirects(false)
                    .ignoreContentType(true)
                    .execute();
            cookies.putAll(response.cookies());
            int status = response.statusCode();
            if (status < 300 || status >= 400 || !response.hasHeader("Location")) {
                requireHtml(response, current);
                return response.parse();
            }
            String next;
            try {
                next = URI.create(current).resolve(response.header("Location").strip().replace(" ", "%20")).toString();
            } catch (IllegalArgumentException e) {
                throw new IOException("잘못된 리다이렉트 주소: " + response.header("Location"), e);
            }
            if (!redirectGuard.test(next)) {
                throw new RedirectNotAllowedException(next);
            }
            current = next;
        }
        throw new IOException("리다이렉트가 너무 많음: " + url);
    }

    private static String hostOf(String url) {
        try {
            String host = URI.create(url).getHost();
            return host == null ? null : host.toLowerCase(java.util.Locale.ROOT);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    // get()(ignoreContentType=false)과 같은 기준: text/*·xml(+xml 접미 포함, 대소문자 무시)이 아니면 HTML 아님
    private static void requireHtml(Connection.Response response, String url) throws UnsupportedMimeTypeException {
        if (!isHtmlType(response.contentType())) {
            throw new UnsupportedMimeTypeException("HTML이 아닌 응답", response.contentType(), url);
        }
    }

    private static boolean isHtmlType(String contentType) {
        String type = contentType == null ? null : contentType.toLowerCase(java.util.Locale.ROOT);
        return type == null || type.startsWith("text/") || type.matches("application/([\\w.-]+\\+)?xml.*");
    }

    private List<ELibrarySearchResponse.ELibraryBook> parseResults(Document document, String baseUrl) {
        Element resultList = document.selectFirst("ul.book_resultList");
        if (resultList == null) {
            if (isEmptyResultPage(document)) {
                return List.of();
            }
            throw new ELibraryClientException(ELibraryClientException.Kind.STRUCTURE_CHANGED, "교보 검색 결과 DOM을 찾을 수 없습니다.");
        }

        List<ELibrarySearchResponse.ELibraryBook> results = new ArrayList<>();
        Elements books = resultList.select("> li");
        // 목록 안에 무언가 있는데 li가 하나도 없으면 항목 태그가 바뀐 것이다 — 0권("없음")이 아니다(T5 재현 B1).
        // 비어 있는 목록 태그나 그 안에 빈 결과 문구만 있는 화면은 0건으로 둔다(0건 화면 모양을 사이트마다 확인하지 못했다).
        // 문구는 목록 안에서만 본다 — 페이지 어딘가의 문구(숨긴 안내 블록 등)가 구조 변경을 '없음'으로 가리지 않게
        if (books.isEmpty() && !resultList.children().isEmpty() && !hasEmptyResultMarker(resultList)) {
            throw new ELibraryClientException(ELibraryClientException.Kind.STRUCTURE_CHANGED, "교보 검색 결과 항목 태그가 바뀌었습니다.");
        }

        int withoutLoanButtons = 0;
        for (Element book : books) {
            try {
                results.add(parseBook(book, baseUrl));
                if (!hasLoanButton(book)) {
                    withoutLoanButtons++;
                }
            } catch (Exception e) {
                log.warn("교보 도서 파싱 실패, 건너뜀", e);
            }
        }

        if (!books.isEmpty() && results.isEmpty()) {
            throw new ELibraryClientException(ELibraryClientException.Kind.PARSE_FAILED, "교보 검색 결과를 파싱하지 못했습니다.");
        }
        // 대출·예약 버튼이 모든 책에서 사라졌으면 버튼 이름이 바뀐 것이다 — 전부 "대출중"으로 답하지 않는다(T5 재현 B2).
        // 일부만 없으면 그 책을 버리지 않고(버리면 매칭에서 빠져 도서관이 "없음"이 된다) 지금처럼 대출 불가로 둔다
        if (!results.isEmpty() && withoutLoanButtons == results.size()) {
            throw new ELibraryClientException(ELibraryClientException.Kind.PARSE_FAILED, "교보 대출 상태 버튼을 찾지 못했습니다.");
        }
        if (withoutLoanButtons > 0) {
            log.warn("교보 대출 상태 버튼 없는 항목: {}, {}/{}권 — 대출 불가로 표시", baseUrl, withoutLoanButtons, results.size());
        }

        return results;
    }

    // 실제 교보: 빌릴 수 있으면 brwBtn("대출"), 다 빌려 갔으면 reveBtn("예약")만 있다(10-15 표본 18권 모두 둘 중 하나)
    private static boolean hasLoanButton(Element book) {
        return !book.select("input[name=brwBtn], input[name=reveBtn]").isEmpty();
    }

    private boolean isEmptyResultPage(Document document) {
        return hasEmptyResultMarker(document);
    }

    private static boolean hasEmptyResultMarker(Element element) {
        String text = element.text();
        return EMPTY_RESULT_MARKERS.stream().anyMatch(text::contains);
    }

    private ELibrarySearchResponse.ELibraryBook parseBook(Element book, String baseUrl) {
        String title = book.select("li.tit > a").text().trim();
        if (title.isBlank()) {
            throw new ELibraryClientException(ELibraryClientException.Kind.PARSE_FAILED, "교보 도서 제목 파싱 실패");
        }
        Element writerElement = book.selectFirst("li.writer");
        String author = "";
        String publisher = "";

        if (writerElement != null) {
            Element publisherSpan = writerElement.selectFirst("span");
            if (publisherSpan != null) {
                publisher = publisherSpan.text().trim();
            }

            String ownText = writerElement.ownText().trim();
            Matcher matcher = DATE_PATTERN.matcher(ownText);
            author = matcher.find() ? ownText.substring(0, matcher.start()).trim() : ownText;
        }

        String coverUrl = normalizeUrl(baseUrl, book.select("div.img img").attr("src").trim());
        // jsoup 1.20.1부터 [value=대출]은 값의 앞뒤 공백을 무시하지 않는다 — "대출 "도 대출 가능으로 보려고 Java에서 다듬어 비교
        boolean available = book.select("input[name=brwBtn]").stream()
                .anyMatch(button -> "대출".equals(button.attr("value").strip()));

        Element titleLink = book.selectFirst("li.tit > a");
        String detailUrl = titleLink == null ? null : buildDetailUrl(baseUrl, titleLink);

        return new ELibrarySearchResponse.ELibraryBook(
                title,
                blankToNull(author),
                blankToNull(publisher),
                blankToNull(coverUrl),
                available,
                blankToNull(detailUrl)
        );
    }

    private String buildDetailUrl(String baseUrl, Element titleLink) {
        String onclick = titleLink.attr("onclick");
        Matcher m = CONTENT_CLICK_PATTERN.matcher(onclick);
        if (m.find()) {
            String cttsDvsnCode = m.group(1);
            String brcd = m.group(2);
            String ctgrId = m.group(3);
            String sntnAuthCode = m.group(4);
            String href = titleLink.attr("href"); // e.g. /elibrary-front/content/contentView.ink
            return normalizeUrl(baseUrl, href)
                    + "?cttsDvsnCode=" + cttsDvsnCode
                    + "&brcd=" + brcd
                    + "&ctgrId=" + ctgrId
                    + "&sntnAuthCode=" + sntnAuthCode;
        }
        // onclick 파싱 실패 시 href 그대로 사용
        return normalizeUrl(baseUrl, titleLink.attr("href"));
    }

    private String normalizeUrl(String baseUrl, String url) {
        if (url == null || url.isBlank()) {
            return null;
        }
        if (url.startsWith("//")) {
            return "https:" + url;
        }
        if (url.startsWith("http://") || url.startsWith("https://")) {
            return url;
        }
        if (url.startsWith("/")) {
            // root-relative: scheme+host+port만 사용 (path 제외)
            try {
                java.net.URI uri = java.net.URI.create(baseUrl);
                String origin = uri.getScheme() + "://" + uri.getHost()
                        + (uri.getPort() != -1 ? ":" + uri.getPort() : "");
                return origin + url;
            } catch (IllegalArgumentException e) {
                return baseUrl + url;
            }
        }
        return baseUrl + "/" + url;
    }

    private String blankToNull(String value) {
        return value == null || value.isBlank() ? null : value;
    }
}
