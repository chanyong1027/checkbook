package com.checkbook.feedback.service;

import com.checkbook.feedback.domain.Feedback;
import com.checkbook.feedback.domain.FeedbackSource;
import com.checkbook.feedback.repository.FeedbackRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;

import static org.assertj.core.api.Assertions.assertThat;

/** 1년 지난 의견만 지운다(결정 2026-12-02 카드 4). 기준은 KST 달력으로 1년 전 같은 시각 */
@SpringBootTest
@ActiveProfiles("test")
class FeedbackCleanerIT {

    // 2026-12-05 03:15 KST
    private static final Instant NOW = Instant.parse("2026-12-04T18:15:00Z");
    // 2025-12-05 03:15 KST
    private static final Instant ONE_YEAR_AGO = Instant.parse("2025-12-04T18:15:00Z");

    @Autowired
    private FeedbackRepository repository;

    @BeforeEach
    void setUp() {
        repository.deleteAll();
    }

    @Test
    void 받은_지_1년이_지난_행만_지운다() {
        repository.save(new Feedback("합성 의견 오래됨", FeedbackSource.HEADER, ONE_YEAR_AGO.minusSeconds(60)));
        repository.save(new Feedback("합성 의견 아직", FeedbackSource.DETAIL, ONE_YEAR_AGO.plusSeconds(60)));

        int deleted = new FeedbackCleaner(repository, Clock.fixed(NOW, ZoneOffset.UTC)).deleteExpired();

        assertThat(deleted).isEqualTo(1);
        assertThat(repository.findAll()).singleElement()
                .satisfies(f -> assertThat(f.getContent()).isEqualTo("합성 의견 아직"));
    }

    @Test
    void 지울_행이_없으면_0() {
        repository.save(new Feedback("합성 의견", FeedbackSource.HEADER, NOW));

        assertThat(new FeedbackCleaner(repository, Clock.fixed(NOW, ZoneOffset.UTC)).deleteExpired()).isZero();
        assertThat(repository.count()).isEqualTo(1);
    }
}
