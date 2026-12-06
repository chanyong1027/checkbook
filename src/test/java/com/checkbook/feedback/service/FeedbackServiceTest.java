package com.checkbook.feedback.service;

import com.checkbook.common.exception.BusinessException;
import com.checkbook.common.exception.ErrorCode;
import com.checkbook.feedback.config.FeedbackProperties;
import com.checkbook.feedback.domain.Feedback;
import com.checkbook.feedback.domain.FeedbackSource;
import com.checkbook.feedback.repository.FeedbackRepository;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullAndEmptySource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.dao.DataAccessResourceFailureException;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * 거절 순서(형식 → 전체 상한 → 저장)와 지표. IP 상한은 인터셉터가 맡아 여기서는 보지 않는다.
 * 본문은 모두 합성 문장이다.
 */
class FeedbackServiceTest {

    // 2026-12-05 12:00 KST
    private static final Instant NOON_KST = Instant.parse("2026-12-05T03:00:00Z");

    private final FeedbackRepository repository = mock(FeedbackRepository.class);
    private final SimpleMeterRegistry meterRegistry = new SimpleMeterRegistry();

    private FeedbackService service(Instant now) {
        return new FeedbackService(repository, meterRegistry, new FeedbackProperties(5, 100_000, 20),
                Clock.fixed(now, ZoneOffset.UTC));
    }

    private double rejected(String reason) {
        return meterRegistry.counter("feedback.rejected", "reason", reason).count();
    }

    private double received() {
        return meterRegistry.counter("feedback.received").count();
    }

    private static void assertRejectedWith(Runnable call, ErrorCode code) {
        assertThatThrownBy(call::run)
                .isInstanceOf(BusinessException.class)
                .extracting(e -> ((BusinessException) e).getErrorCode())
                .isEqualTo(code);
    }

    @Test
    void 기동하면_지표를_0으로_만들어_둔다() {
        service(NOON_KST);

        // 알림 규칙이 지표가 사라졌는지 보려면 의견이 0건이어도 시리즈가 있어야 한다
        assertThat(meterRegistry.find("feedback.received").counter()).isNotNull();
        for (String reason : new String[]{"client_limit", "global_limit", "invalid"}) {
            assertThat(meterRegistry.find("feedback.rejected").tag("reason", reason).counter()).as(reason).isNotNull();
        }
    }

    @Test
    void 정상이면_앞뒤_공백을_걷어_받은_시각과_버튼을_함께_저장한다() {
        service(NOON_KST).submit("  화면이 느려요  \n", "DETAIL");

        ArgumentCaptor<Feedback> saved = ArgumentCaptor.forClass(Feedback.class);
        verify(repository).save(saved.capture());
        assertThat(saved.getValue().getContent()).isEqualTo("화면이 느려요");
        assertThat(saved.getValue().getSource()).isEqualTo(FeedbackSource.DETAIL);
        assertThat(saved.getValue().getReceivedAt()).isEqualTo(NOON_KST);
        assertThat(received()).isEqualTo(1);
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {"   ", "\n\t "})
    void 빈_글은_400(String content) {
        FeedbackService service = service(NOON_KST);

        assertRejectedWith(() -> service.submit(content, "HEADER"), ErrorCode.FEEDBACK_REJECTED);

        verify(repository, never()).save(any());
        assertThat(rejected("invalid")).isEqualTo(1);
    }

    @Test
    void 길이는_코드_포인트로_센다_500자는_받고_501자는_400() {
        FeedbackService service = service(NOON_KST);
        // 이모지는 UTF-16으로 2자지만 화면·PostgreSQL VARCHAR는 1자로 센다
        String emoji500 = "📚".repeat(500);
        assertThat(emoji500.length()).isEqualTo(1000);

        service.submit(emoji500, "HEADER");
        verify(repository).save(any());

        assertRejectedWith(() -> service.submit("가".repeat(501), "HEADER"), ErrorCode.FEEDBACK_REJECTED);
        assertRejectedWith(() -> service.submit("📚".repeat(501), "HEADER"), ErrorCode.FEEDBACK_REJECTED);
        assertThat(rejected("invalid")).isEqualTo(2);
    }

    @Test
    void 길이는_앞뒤_공백을_걷은_뒤에_센다() {
        service(NOON_KST).submit("가".repeat(500) + "\n\n", "HEADER");

        verify(repository).save(any());
    }

    @Test
    void 앞뒤_공백은_화면의_trim과_같은_문자를_걷는다() {
        // 웹에서 붙여 넣은 글 끝의 NBSP(U+00A0)·U+FEFF는 화면 trim이 걷는다. 서버가 남기면 화면은 500자, 서버는 501자가 된다
        service(NOON_KST).submit("가".repeat(500) + "\u00A0\uFEFF\u3000", "HEADER");

        ArgumentCaptor<Feedback> saved = ArgumentCaptor.forClass(Feedback.class);
        verify(repository).save(saved.capture());
        assertThat(saved.getValue().getContent()).isEqualTo("가".repeat(500));
    }

    @Test
    void NBSP만_있는_글은_빈_글이다() {
        FeedbackService service = service(NOON_KST);

        assertRejectedWith(() -> service.submit("\u00A0\u202F\uFEFF", "HEADER"), ErrorCode.FEEDBACK_REJECTED);
    }

    @Test
    void 화면_trim이_남기는_문자는_서버도_남긴다() {
        // 집합이 넓어지는 회귀를 막는다: 폭 없는 공백(U+200B)·NEL(U+0085)은 JS trim이 걷지 않는다
        service(NOON_KST).submit("가\u200B\u0085", "HEADER");

        ArgumentCaptor<Feedback> saved = ArgumentCaptor.forClass(Feedback.class);
        verify(repository).save(saved.capture());
        assertThat(saved.getValue().getContent()).isEqualTo("가\u200B\u0085");
    }

    @Test
    void 공백이_아주_긴_입력도_곧바로_400() {
        // 공백 덩어리를 정규식으로 걷으면 길이의 제곱으로 느려진다(20만 자면 수 분). 잠금 앞 요청까지 묶이므로 바로 끝나야 한다
        FeedbackService service = service(NOON_KST);
        String spaces = "a" + " ".repeat(200_000) + "a";

        assertTimeoutPreemptively(Duration.ofSeconds(1), () ->
                assertRejectedWith(() -> service.submit(spaces, "HEADER"), ErrorCode.FEEDBACK_REJECTED));
    }

    @Test
    void 원문이_아주_길면_공백을_걷기_전에_400() {
        // 화면은 걷은 글을 보낸다. 앞뒤 공백만 수천 자인 원문은 사람이 보낸 것이 아니다
        FeedbackService service = service(NOON_KST);

        assertRejectedWith(() -> service.submit("가" + " ".repeat(5_000), "HEADER"), ErrorCode.FEEDBACK_REJECTED);
        assertThat(rejected("invalid")).isEqualTo(1);
    }

    @Test
    void NUL_문자가_있으면_400() {
        // PostgreSQL은 텍스트에 NUL을 받지 않아 저장 단계에서 500이 된다 — 그 전에 거른다
        FeedbackService service = service(NOON_KST);

        assertRejectedWith(() -> service.submit("합성\u0000의견", "HEADER"), ErrorCode.FEEDBACK_REJECTED);

        verify(repository, never()).save(any());
        assertThat(rejected("invalid")).isEqualTo(1);
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {"FOOTER", "header", " HEADER"})
    void 들어온_버튼이_HEADER_DETAIL이_아니면_400(String source) {
        FeedbackService service = service(NOON_KST);

        assertRejectedWith(() -> service.submit("합성 의견", source), ErrorCode.FEEDBACK_REJECTED);

        verify(repository, never()).save(any());
        assertThat(rejected("invalid")).isEqualTo(1);
    }

    @Test
    void 오늘_20건이_저장됐으면_503이고_저장하지_않는다() {
        when(repository.countByReceivedAtGreaterThanEqual(any())).thenReturn(20L);
        FeedbackService service = service(NOON_KST);

        assertRejectedWith(() -> service.submit("합성 의견", "HEADER"), ErrorCode.FEEDBACK_CLOSED_TODAY);

        verify(repository, never()).save(any());
        assertThat(rejected("global_limit")).isEqualTo(1);
        assertThat(received()).isZero();
    }

    @Test
    void 오늘_19건이면_받는다() {
        when(repository.countByReceivedAtGreaterThanEqual(any())).thenReturn(19L);

        service(NOON_KST).submit("합성 의견", "HEADER");

        verify(repository).save(any());
    }

    @Test
    void 오늘은_KST_자정부터_센다() {
        // 서버 JVM은 UTC다. UTC 날짜로 세면 KST 09:00에 상한이 풀린다
        service(Instant.parse("2026-12-04T15:00:00Z")).submit("합성 의견", "HEADER"); // 12-05 00:00 KST
        service(Instant.parse("2026-12-04T14:59:59Z")).submit("합성 의견", "HEADER"); // 12-04 23:59:59 KST

        ArgumentCaptor<Instant> since = ArgumentCaptor.forClass(Instant.class);
        verify(repository, org.mockito.Mockito.times(2)).countByReceivedAtGreaterThanEqual(since.capture());
        assertThat(since.getAllValues()).containsExactly(
                Instant.parse("2026-12-04T15:00:00Z"),
                Instant.parse("2026-12-03T15:00:00Z"));
    }

    @Test
    void 저장에_실패하면_예외가_그대로_나가고_받은_수는_오르지_않는다() {
        when(repository.save(any())).thenThrow(new DataAccessResourceFailureException("합성 DB 오류"));
        FeedbackService service = service(NOON_KST);

        assertThatThrownBy(() -> service.submit("합성 의견", "HEADER"))
                .isInstanceOf(DataAccessResourceFailureException.class);

        assertThat(received()).isZero();
    }
}
