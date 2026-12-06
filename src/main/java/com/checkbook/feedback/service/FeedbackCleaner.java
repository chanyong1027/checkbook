package com.checkbook.feedback.service;

import com.checkbook.feedback.repository.FeedbackRepository;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;

/**
 * 받은 지 1년이 지난 의견을 지운다(결정 2026-12-02 카드 4). 연락처를 받지 않아도 본문에 개인정보를 적는 사람이 있을 수 있다.
 * 03:15 KST: 03:00 도서관 스냅샷 정리 뒤, 03:30 DB 백업 앞 — 지운 행은 그날 백업부터 빠진다(백업 사본에는 최대 7일 더 남음).
 * 블루·그린 전환이 이 시각에 걸리면 두 칸이 같은 삭제를 두 번 한다(결과는 같다).
 */
@Slf4j
@Component
public class FeedbackCleaner {

    private static final ZoneId KST = ZoneId.of("Asia/Seoul");

    private final FeedbackRepository repository;
    private final Clock clock;

    @Autowired
    public FeedbackCleaner(FeedbackRepository repository) {
        this(repository, Clock.systemUTC());
    }

    FeedbackCleaner(FeedbackRepository repository, Clock clock) {
        this.repository = repository;
        this.clock = clock;
    }

    @Scheduled(cron = "${feedback.retention-cron:0 15 3 * * *}", zone = "Asia/Seoul")
    public int deleteExpired() {
        Instant cutoff = clock.instant().atZone(KST).minusYears(1).toInstant();
        int deleted = repository.deleteReceivedBefore(cutoff);
        // 1년 동안은 매일 0건이다. 작업이 돌았는지는 이 줄로 본다
        log.info("1년 지난 의견 정리: {}건 지움(기준 {})", deleted, cutoff);
        return deleted;
    }
}
