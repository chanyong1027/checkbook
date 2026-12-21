package com.checkbook.publiclibrary.snapshot.service;

import com.checkbook.client.datanaru.DatanaruClient;
import com.checkbook.client.datanaru.dto.DatanaruBookExistResult;
import com.checkbook.publiclibrary.snapshot.domain.LibraryAvailabilitySnapshot;
import com.checkbook.publiclibrary.snapshot.domain.SnapshotSourceStatus;
import com.checkbook.publiclibrary.snapshot.dto.LibraryAvailabilityResult;
import com.checkbook.publiclibrary.snapshot.repository.LibraryAvailabilitySnapshotRepository;
import com.checkbook.support.PostgresIntegrationTest;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.web.client.ResourceAccessException;

import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * 정보나루 조회와 스냅샷 저장을 실제 배선으로 본다. 저장이 PostgreSQL 전용 문장(ON CONFLICT)이라 PostgreSQL 묶음에서 돈다
 * (DatanaruClient만 가짜, 저장은 진짜)
 */
class LibraryAvailabilitySnapshotServiceIT extends PostgresIntegrationTest {

    private static final String ISBN = "9781234567890";
    private static final String LIB_CODE = "LIB001";

    @Autowired
    LibraryAvailabilitySnapshotService snapshotService;

    @Autowired
    LibraryAvailabilitySnapshotRepository repository;

    @MockitoBean
    DatanaruClient datanaruClient;

    @BeforeEach
    void setUp() {
        truncate("library_availability_snapshot");
        // 만료된 snapshot이 있어도 폴백은 옛 값을 꺼내지 않는다(D7-0 카드 1) — 그걸 확인하려고 넣어 둔다
        // persister.upsert()는 expiresAt을 미래로 설정해 fresh로 인식되므로 repository 직접 사용
        Instant past = Instant.now().minus(1, ChronoUnit.HOURS);
        repository.save(LibraryAvailabilitySnapshot.builder()
                .isbn13(ISBN)
                .libCode(LIB_CODE)
                .hasBook(true)
                .loanAvailable(true)
                .sourceStatus(SnapshotSourceStatus.SUCCESS)
                .lastFetchedAt(past)
                .expiresAt(past)
                .build());
    }

    // 2026-12-21: 서킷이 있을 때는 한 번 늦은 뒤 멀쩡한 조회까지 30초 막고, 나은 뒤에도 일부를 막았다
    @Test
    void 연달아_실패해도_다음_조회를_막지_않아_정보나루가_나으면_바로_답을_준다() {
        AtomicBoolean down = new AtomicBoolean(true);
        when(datanaruClient.bookExist(eq(ISBN), anyString())).thenAnswer(invocation -> {
            if (down.get()) {
                throw new ResourceAccessException("Read timed out");
            }
            return new DatanaruBookExistResult(invocation.getArgument(1), true, true);
        });

        // 만료된 스냅샷이 있어도 옛 값을 꺼내지 않는다(D7-0 카드 1)
        // 100번을 넘기는 이유: 설정 없이 서킷이 다시 붙으면 라이브러리 기본값이 100건부터 판단한다
        for (int i = 0; i < 120; i++) {
            assertThat(snapshotService.getAvailability(ISBN, LIB_CODE).sourceStatus())
                    .isEqualTo(SnapshotSourceStatus.FAILED);
        }
        down.set(false);

        for (String libCode : List.of("LIB001", "LIB002", "LIB003", "LIB004", "LIB005")) {
            assertThat(snapshotService.getAvailability(ISBN, libCode).sourceStatus())
                    .as(libCode).isEqualTo(SnapshotSourceStatus.SUCCESS);
        }
    }

    // 만료된 행이 있는 키를 다시 받으면 같은 문장(ON CONFLICT)이 갱신으로 간다 — 행은 하나, 값과 만료 시각만 바뀐다
    @Test
    void 정보나루가_답하면_만료된_스냅샷을_새_값으로_갱신하고_다음_조회는_스냅샷에서_읽는다() {
        when(datanaruClient.bookExist(ISBN, LIB_CODE)).thenReturn(new DatanaruBookExistResult(LIB_CODE, true, false));

        Instant before = Instant.now();
        LibraryAvailabilityResult first = snapshotService.getAvailability(ISBN, LIB_CODE);
        LibraryAvailabilityResult second = snapshotService.getAvailability(ISBN, LIB_CODE);

        assertThat(first).isEqualTo(new LibraryAvailabilityResult(LIB_CODE, true, false, SnapshotSourceStatus.SUCCESS));
        assertThat(second).isEqualTo(first);
        LibraryAvailabilitySnapshot saved = repository.findByIsbn13AndLibCode(ISBN, LIB_CODE).orElseThrow();
        assertThat(saved.isLoanAvailable()).isFalse();
        // 시간대가 밀려 저장되면(±몇 시간) 잡히게 좁게 본다 — 받은 시각은 지금, 만료는 정확히 24시간 뒤
        assertThat(saved.getLastFetchedAt()).isBetween(before.minusSeconds(5), Instant.now().plusSeconds(5));
        assertThat(Duration.between(saved.getLastFetchedAt(), saved.getExpiresAt()))
                .isEqualTo(Duration.ofHours(LibraryAvailabilitySnapshotPersister.TTL_HOURS));
        assertThat(repository.count()).isEqualTo(1);
        verify(datanaruClient, times(1)).bookExist(ISBN, LIB_CODE);
    }
}
