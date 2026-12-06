package com.checkbook.feedback;

import com.checkbook.common.exception.BusinessException;
import com.checkbook.common.exception.ErrorCode;
import com.checkbook.feedback.service.FeedbackService;
import com.checkbook.support.PostgresIntegrationTest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataIntegrityViolationException;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * H2로는 볼 수 없는 것(설계 리뷰 3): 시험 프로필은 Flyway가 꺼져 V17이 돌지 않고, H2는 VARCHAR를 UTF-16으로 세며 NUL을 받는다.
 * 본문은 모두 합성 문장이다.
 */
class FeedbackPostgresIT extends PostgresIntegrationTest {

    @Autowired
    private FeedbackService feedbackService;

    @BeforeEach
    @AfterEach
    void cleanUp() {
        truncate("feedback");
    }

    private int rows() {
        return jdbcTemplate.queryForObject("SELECT COUNT(*) FROM feedback", Integer.class);
    }

    @Test
    void V17_표는_들어온_버튼을_두_값으로만_받는다() {
        assertThatThrownBy(() -> jdbcTemplate.update(
                "INSERT INTO feedback (content, source, received_at) VALUES ('합성', 'FOOTER', now())"))
                .isInstanceOf(DataIntegrityViolationException.class);
    }

    @Test
    void 이모지_500자는_PostgreSQL에_그대로_들어간다() {
        String emoji500 = "📚".repeat(500);

        feedbackService.submit(emoji500, "HEADER");

        assertThat(jdbcTemplate.queryForObject("SELECT char_length(content) FROM feedback", Integer.class))
                .isEqualTo(500);
    }

    @Test
    void NUL_문자는_저장_전에_400으로_거른다() {
        assertThatThrownBy(() -> feedbackService.submit("합성\u0000의견", "HEADER"))
                .isInstanceOf(BusinessException.class)
                .extracting(e -> ((BusinessException) e).getErrorCode())
                .isEqualTo(ErrorCode.FEEDBACK_REJECTED);

        assertThat(rows()).isZero();
    }

    @Test
    void 오늘_19건에서_두_요청이_동시에_와도_20건에서_멈춘다() throws Exception {
        for (int i = 0; i < 19; i++) {
            jdbcTemplate.update("INSERT INTO feedback (content, source, received_at) VALUES (?, 'HEADER', now())",
                    "합성 의견 " + i);
        }
        CountDownLatch start = new CountDownLatch(1);
        Callable<ErrorCode> send = () -> {
            start.await();
            try {
                feedbackService.submit("합성 의견 동시", "DETAIL");
                return null;
            } catch (BusinessException e) {
                return e.getErrorCode();
            }
        };
        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            List<Future<ErrorCode>> results = new ArrayList<>();
            results.add(pool.submit(send));
            results.add(pool.submit(send));
            start.countDown();

            List<ErrorCode> outcomes = new ArrayList<>();
            for (Future<ErrorCode> result : results) {
                outcomes.add(result.get(10, TimeUnit.SECONDS));
            }

            assertThat(outcomes).containsExactlyInAnyOrder(null, ErrorCode.FEEDBACK_CLOSED_TODAY);
            assertThat(rows()).isEqualTo(20);
        } finally {
            pool.shutdownNow();
        }
    }
}
