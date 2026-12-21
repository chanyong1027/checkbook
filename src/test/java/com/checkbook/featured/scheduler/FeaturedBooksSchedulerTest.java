package com.checkbook.featured.scheduler;

import com.checkbook.featured.service.FeaturedBooksRefresher;
import com.checkbook.featured.snapshot.domain.FeaturedSectionSnapshot;
import com.checkbook.featured.snapshot.domain.FeaturedSectionType;
import com.checkbook.featured.snapshot.domain.FeaturedSource;
import com.checkbook.featured.snapshot.domain.SnapshotStatus;
import com.checkbook.featured.snapshot.repository.FeaturedSectionSnapshotRepository;
import org.junit.jupiter.api.Test;
import org.springframework.boot.env.YamlPropertySourceLoader;
import org.springframework.core.io.ClassPathResource;
import org.springframework.scheduling.support.CronExpression;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.List;
import java.util.Optional;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class FeaturedBooksSchedulerTest {

    // 2026-12-21(월) 05:00 KST. UTC로는 아직 20일이라 날짜를 UTC로 세면 틀린다
    private static final Clock MONDAY_0500_KST = Clock.fixed(Instant.parse("2026-12-20T20:00:00Z"), ZoneOffset.UTC);

    private final FeaturedBooksRefresher refresher = mock(FeaturedBooksRefresher.class);
    private final FeaturedSectionSnapshotRepository repository = mock(FeaturedSectionSnapshotRepository.class);
    private final FeaturedBooksScheduler scheduler = new FeaturedBooksScheduler(refresher, repository, MONDAY_0500_KST);

    @Test
    void 네_시_갱신이_실패했으면_다시_받는다() {
        stubLoan(SnapshotStatus.FAILED, Instant.parse("2026-12-13T19:00:20Z"));   // 지난 월 04:00 KST

        scheduler.retryLoan();

        verify(refresher).refreshSection(FeaturedSectionType.LOAN);
    }

    @Test
    void 배포로_네_시를_놓쳐_상태가_성공으로_남아_있어도_다시_받는다() {
        stubLoan(SnapshotStatus.SUCCESS, Instant.parse("2026-12-20T14:59:59Z"));  // 일 23:59:59 KST

        scheduler.retryLoan();

        verify(refresher).refreshSection(FeaturedSectionType.LOAN);
    }

    @Test
    void 새벽_배포_때_받았어도_네_시_갱신이_실패했으면_다시_받는다() {
        stubLoan(SnapshotStatus.FAILED, Instant.parse("2026-12-20T18:00:00Z"));   // 오늘(월) 03:00 KST

        scheduler.retryLoan();

        verify(refresher).refreshSection(FeaturedSectionType.LOAN);
    }

    @Test
    void 한_번도_못_받았으면_받는다() {
        stubLoan(SnapshotStatus.NEVER_FETCHED, null);

        scheduler.retryLoan();

        verify(refresher).refreshSection(FeaturedSectionType.LOAN);
    }

    @Test
    void 오늘_이미_받았으면_정보나루를_부르지_않는다() {
        stubLoan(SnapshotStatus.SUCCESS, Instant.parse("2026-12-20T19:00:20Z"));  // 오늘(월) 04:00:20 KST

        scheduler.retryLoan();

        verify(refresher, never()).refreshSection(FeaturedSectionType.LOAN);
    }

    // 어노테이션의 기본값이 아니라 운영이 쓰는 application.yaml 값을 본다
    @Test
    void 다시_받기는_월요일_다섯_시부터_열두_시까지_매시다() throws Exception {
        assertThat(firesAfterMonday0400("featured.loan.retry-cron", 9)).containsExactly(
                "2026-12-21T05:00", "2026-12-21T06:00", "2026-12-21T07:00", "2026-12-21T08:00",
                "2026-12-21T09:00", "2026-12-21T10:00", "2026-12-21T11:00", "2026-12-21T12:00", "2026-12-28T05:00");
    }

    @Test
    void 도서관_목록은_매일_맞춘다() throws Exception {
        assertThat(firesAfterMonday0400("public-library.list-sync.cron", 3)).containsExactly(
                "2026-12-21T04:40", "2026-12-22T04:40", "2026-12-23T04:40");
    }

    private static List<String> firesAfterMonday0400(String property, int count) throws Exception {
        String cron = (String) new YamlPropertySourceLoader()
                .load("application.yaml", new ClassPathResource("application.yaml")).getFirst().getProperty(property);
        CronExpression expression = CronExpression.parse(cron);
        return Stream.iterate(expression.next(ZonedDateTime.parse("2026-12-21T04:00:00+09:00")), expression::next)
                .limit(count).map(time -> time.toLocalDateTime().toString()).toList();
    }

    private void stubLoan(SnapshotStatus status, Instant lastFetchedAt) {
        when(repository.findById(FeaturedSectionType.LOAN)).thenReturn(Optional.of(FeaturedSectionSnapshot.builder()
                .sectionType(FeaturedSectionType.LOAN).source(FeaturedSource.DATANARU).status(status)
                .lastFetchedAt(lastFetchedAt).build()));
    }
}
