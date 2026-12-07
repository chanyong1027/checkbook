package com.checkbook.client.datanaru;

import com.checkbook.client.datanaru.dto.DatanaruBookExistResponse;
import com.checkbook.client.datanaru.dto.DatanaruBookExistResult;
import com.checkbook.client.datanaru.dto.DatanaruLibSrchPage;
import com.checkbook.client.datanaru.dto.DatanaruLibSrchResponse;
import com.checkbook.client.datanaru.dto.DatanaruLibSrchResult;
import com.checkbook.client.datanaru.dto.DatanaruLoanBookResult;
import com.checkbook.client.datanaru.dto.DatanaruLoanItemResponse;
import com.checkbook.common.ratelimit.ExternalCallBudget;
import com.checkbook.common.ratelimit.ExternalProvider;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;

import java.time.LocalDate;
import java.util.List;
import java.util.Objects;

@Slf4j
@Component
public class DatanaruClient {

    private final RestClient defaultClient;
    private final RestClient listClient;
    private final String authKey;
    private final Counter rateLimitedCounter;
    private final ExternalCallBudget budget;

    // builder는 Boot 자동 설정 빌더(prototype)라야 http.client.requests가 남는다 — RestClient.builder()로 만들면 관측이 안 붙는다
    public DatanaruClient(RestClient.Builder builder, DatanaruProperties properties, MeterRegistry meterRegistry,
                          ExternalCallBudget budget) {
        this.budget = budget;
        this.authKey = properties.authKey();
        this.defaultClient = buildClient(builder.clone(), properties.baseUrl(), properties.timeout());
        this.listClient = buildClient(builder.clone(), properties.baseUrl(), properties.listTimeout());
        this.rateLimitedCounter = Counter.builder("datanaru.rate_limited")
                .description("정보나루 429 Too Many Requests 수신 횟수 (rate limiter 재도입 트리거)")
                .register(meterRegistry);
    }

    private static RestClient buildClient(RestClient.Builder builder, String baseUrl, int timeoutMs) {
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(timeoutMs);
        factory.setReadTimeout(timeoutMs);
        return builder
                .baseUrl(baseUrl)
                .requestFactory(factory)
                .build();
    }

    /** 사용자 요청 경로. 하루 예산 차단선이면 보내지 않고 DailyBudgetExceededException(서킷은 실패로 세지 않음). */
    public DatanaruBookExistResult bookExist(String isbn13, String libCode) {
        budget.acquire(ExternalProvider.DATANARU);
        DatanaruBookExistResponse response;
        try {
            response = defaultClient.get()
                    .uri("/bookExist?authKey={key}&libCode={code}&isbn13={isbn}&format=json",
                            authKey, libCode, isbn13)
                    .retrieve()
                    .body(DatanaruBookExistResponse.class);
        } catch (HttpClientErrorException.TooManyRequests e) {
            rateLimitedCounter.increment();
            log.warn("정보나루 bookExist 429 Too Many Requests: isbn13={}, libCode={} "
                    + "— rate limiter 재도입 트리거 관측", isbn13, libCode);
            throw new DatanaruResponseException(
                    "정보나루 rate limited(429): libCode=" + libCode, e);
        }

        if (response == null || response.response() == null || response.response().result() == null) {
            throw new DatanaruResponseException(
                    "유효하지 않은 응답: isbn13=" + isbn13 + ", libCode=" + libCode);
        }

        DatanaruBookExistResponse.Result result = response.response().result();
        // 값이 비었거나 Y/N이 아니면 미소장(false)으로 바꾸지 않는다 — 실패로 다뤄 스냅샷에 저장하지 않는다.
        // 소장 N이면 대출 가능 값은 보지 않는다(없는 책은 빌릴 수 없음, D7-1 결정)
        Boolean hasBook = parseYesNo(result.hasBook());
        if (hasBook == null) {
            throw new DatanaruInvalidResponseException(
                    "소장 값 형식 오류: isbn13=" + isbn13 + ", libCode=" + libCode);
        }
        if (!hasBook) {
            return new DatanaruBookExistResult(libCode, false, false);
        }
        Boolean loanAvailable = parseYesNo(result.loanAvailable());
        if (loanAvailable == null) {
            throw new DatanaruInvalidResponseException(
                    "대출 가능 값 형식 오류: isbn13=" + isbn13 + ", libCode=" + libCode);
        }
        return new DatanaruBookExistResult(libCode, true, loanAvailable);
    }

    /** "Y"/"N"(대소문자·앞뒤 공백 무시)만 인정한다. 그 밖의 값과 null은 null. */
    private static Boolean parseYesNo(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.strip();
        if ("Y".equalsIgnoreCase(trimmed)) {
            return true;
        }
        if ("N".equalsIgnoreCase(trimmed)) {
            return false;
        }
        return null;
    }

    /** 좌표가 있는 도서관만. 초기 적재(PublicLibraryDataLoader)가 쓴다. */
    public List<DatanaruLibSrchResult> libSrch(int pageNo, int pageSize) {
        return libSrchPage(pageNo, pageSize).libraries().stream()
                .filter(result -> result.lat() != null && result.lon() != null)
                .toList();
    }

    // 도서관 목록·인기 대출 목록은 배치라 예산 차단선을 넘어도 보낸다(세기만).
    // 사용자 경로가 아니라 긴 타임아웃(listClient)을 쓴다 — 17쪽 중 한 쪽만 1.2초를 넘어도 동기화 전체가 실패하지 않게
    public DatanaruLibSrchPage libSrchPage(int pageNo, int pageSize) {
        budget.record(ExternalProvider.DATANARU);
        DatanaruLibSrchResponse response;
        try {
            response = listClient.get()
                    .uri("/libSrch?authKey={key}&pageNo={page}&pageSize={size}&format=json",
                            authKey, pageNo, pageSize)
                    .retrieve()
                    .body(DatanaruLibSrchResponse.class);
        } catch (Exception e) {
            throw new DatanaruResponseException("정보나루 libSrch 실패: pageNo=" + pageNo, e);
        }
        if (response == null || response.response() == null) {
            return new DatanaruLibSrchPage(null, 0, List.of());
        }
        // 키 오류·한도 초과도 200에 error를 담아 온다 — '일부만 받음'이 아니라 호출 실패로 올려 원인이 보이게 한다
        if (response.response().error() != null && !response.response().error().isBlank()) {
            throw new DatanaruResponseException(
                    "정보나루 libSrch 오류 응답: pageNo=" + pageNo + ", error=" + response.response().error());
        }
        List<DatanaruLibSrchResponse.LibEntry> entries =
                response.response().libs() == null ? List.of() : response.response().libs();
        List<DatanaruLibSrchResult> libraries = entries.stream()
                .filter(Objects::nonNull)
                .map(DatanaruLibSrchResponse.LibEntry::lib)
                .filter(lib -> lib != null && lib.libCode() != null && !lib.libCode().isBlank())
                .map(lib -> new DatanaruLibSrchResult(
                        lib.libCode().strip(),
                        lib.libName(),
                        lib.address(),
                        parseDouble(lib.latitude()),
                        parseDouble(lib.longitude()),
                        lib.region(),
                        lib.homepage(),
                        lib.tel(),
                        lib.fax(),
                        lib.operatingTime(),
                        lib.closed()))
                .toList();
        return new DatanaruLibSrchPage(response.response().numFound(), entries.size(), libraries);
    }

    // 기간은 꼭 준다. 비우면 정보나루가 2016-01-01부터 누적해 50초 가까이 걸리고 정보나루 앞단 60초 마감(504)에 걸린다
    // (2026-12-07 갱신 실패). 7일·30일은 약 9초(같은 날 실호출)
    public List<DatanaruLoanBookResult> loanItemSrch(LocalDate startDt, LocalDate endDt, int pageSize) {
        budget.record(ExternalProvider.DATANARU);
        try {
            DatanaruLoanItemResponse response = listClient.get()
                    .uri("/loanItemSrch?authKey={key}&startDt={start}&endDt={end}&pageNo=1&pageSize={size}&format=json",
                            authKey, startDt.toString(), endDt.toString(), pageSize)
                    .retrieve()
                    .body(DatanaruLoanItemResponse.class);

            if (response == null || response.response() == null || response.response().docs() == null) {
                return List.of();
            }

            return response.response().docs().stream()
                    .map(DatanaruLoanItemResponse.DocEntry::doc)
                    .filter(Objects::nonNull)
                    .map(this::toLoanResult)
                    .filter(r -> r.isbn13() != null && !r.isbn13().isBlank())
                    .toList();
        } catch (Exception e) {
            throw new DatanaruResponseException(
                    "정보나루 loanItemSrch 실패: " + startDt + "~" + endDt + ", pageSize=" + pageSize, e);
        }
    }

    private DatanaruLoanBookResult toLoanResult(DatanaruLoanItemResponse.Doc doc) {
        int rank = 0;
        try {
            if (doc.ranking() != null) rank = Integer.parseInt(doc.ranking().trim());
        } catch (NumberFormatException ignored) {
            // 순위 파싱 실패는 0으로 두고 후속 service에서 입력 순서로 처리
        }
        return new DatanaruLoanBookResult(
                rank,
                doc.isbn13(),
                doc.bookname(),
                doc.authors(),
                doc.publisher(),
                doc.bookImageUrl(),
                doc.publicationYear()
        );
    }

    private Double parseDouble(String value) {
        if (value == null || value.isBlank()) {
            return null;
        }

        try {
            return Double.parseDouble(value);
        } catch (NumberFormatException e) {
            return null;
        }
    }
}
