package com.checkbook.featured.scheduler;

import com.checkbook.featured.service.FeaturedBooksRefresher;
import com.checkbook.featured.snapshot.domain.FeaturedSectionSnapshot;
import com.checkbook.featured.snapshot.domain.FeaturedSectionType;
import com.checkbook.featured.snapshot.domain.SnapshotStatus;
import com.checkbook.featured.snapshot.repository.FeaturedSectionSnapshotRepository;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.LocalDate;
import java.time.ZoneId;

@Slf4j
@Component
public class FeaturedBooksScheduler {

    private static final ZoneId KST = ZoneId.of("Asia/Seoul");

    private final FeaturedBooksRefresher refresher;
    private final FeaturedSectionSnapshotRepository snapshotRepository;
    private final Clock clock;

    @Autowired
    public FeaturedBooksScheduler(FeaturedBooksRefresher refresher, FeaturedSectionSnapshotRepository snapshotRepository) {
        this(refresher, snapshotRepository, Clock.systemUTC());
    }

    FeaturedBooksScheduler(FeaturedBooksRefresher refresher, FeaturedSectionSnapshotRepository snapshotRepository,
                           Clock clock) {
        this.refresher = refresher;
        this.snapshotRepository = snapshotRepository;
        this.clock = clock;
    }

    @Scheduled(cron = "${featured.bestseller.cron:0 0 4 * * MON}", zone = "Asia/Seoul")
    public void refreshBestseller() {
        log.info("스케줄 트리거: BESTSELLER");
        refresher.refreshSection(FeaturedSectionType.BESTSELLER);
    }

    @Scheduled(cron = "${featured.new.cron:0 0 4 * * MON,THU}", zone = "Asia/Seoul")
    public void refreshNew() {
        log.info("스케줄 트리거: NEW");
        refresher.refreshSection(FeaturedSectionType.NEW);
    }

    @Scheduled(cron = "${featured.loan.cron:0 0 4 * * MON}", zone = "Asia/Seoul")
    public void refreshLoan() {
        log.info("스케줄 트리거: LOAN");
        refresher.refreshSection(FeaturedSectionType.LOAN);
    }

    /**
     * 04:00에 인기대출을 못 받았으면 같은 날 낮 12시까지 매시 다시 받는다. 2026-12-21 04시에 두 번 504였는데 그날 오후에는 정상이었다 —
     * 바로 다시 부르기보다 시간을 벌리는 것이 맞고, 월요일 안이라 조회 기간(어제까지 7일)도 지난 월~일 그대로다.
     * '오늘 받았고 지금도 성공 상태'일 때만 건너뛴다. 상태만 보면 배포·다운으로 04:00을 놓친 경우를,
     * 날짜만 보면 새벽 배포 때 받은 뒤 04:00에 실패한 경우를 놓친다(실패해도 받은 시각은 남는다).
     */
    @Scheduled(cron = "${featured.loan.retry-cron:0 0 5-12 * * MON}", zone = "Asia/Seoul")
    public void retryLoan() {
        if (loanFetchedToday()) {
            return;
        }
        log.info("스케줄 트리거: LOAN 다시 받기(오늘 아직 못 받음)");
        refresher.refreshSection(FeaturedSectionType.LOAN);
    }

    private boolean loanFetchedToday() {
        LocalDate today = LocalDate.now(clock.withZone(KST));
        return snapshotRepository.findById(FeaturedSectionType.LOAN)
                .filter(snapshot -> snapshot.getStatus() == SnapshotStatus.SUCCESS)
                .map(FeaturedSectionSnapshot::getLastFetchedAt)
                .filter(fetchedAt -> fetchedAt.atZone(KST).toLocalDate().equals(today))
                .isPresent();
    }
}
