package com.checkbook.publiclibrary.snapshot.service;

import com.checkbook.client.datanaru.DatanaruClient;
import com.checkbook.client.datanaru.DatanaruInvalidResponseException;
import com.checkbook.client.datanaru.dto.DatanaruBookExistResult;
import com.checkbook.common.ratelimit.DailyBudgetExceededException;
import com.checkbook.common.ratelimit.ExternalProvider;
import com.checkbook.publiclibrary.snapshot.domain.SnapshotFailureCause;
import com.checkbook.publiclibrary.snapshot.domain.SnapshotSourceStatus;
import com.checkbook.publiclibrary.snapshot.dto.LibraryAvailabilityResult;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataIntegrityViolationException;

import java.time.Duration;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class LibraryAvailabilitySnapshotRefresherTest {

    private static final String ISBN = "9781234567890";
    private static final String LIB_CODE = "LIB001";

    private final DatanaruClient datanaruClient = mock(DatanaruClient.class);
    private final LibraryAvailabilitySnapshotPersister persister = mock(LibraryAvailabilitySnapshotPersister.class);
    private final SimpleMeterRegistry meterRegistry = new SimpleMeterRegistry();
    private final LibraryAvailabilitySnapshotRefresher refresher =
            new LibraryAvailabilitySnapshotRefresher(datanaruClient, persister, meterRegistry);

    @Test
    void 정보나루가_답하면_저장하고_SUCCESS를_돌려준다() {
        when(datanaruClient.bookExist(ISBN, LIB_CODE)).thenReturn(new DatanaruBookExistResult(LIB_CODE, true, false));

        LibraryAvailabilityResult result = refresher.refresh(ISBN, LIB_CODE);

        assertThat(result).isEqualTo(new LibraryAvailabilityResult(LIB_CODE, true, false, SnapshotSourceStatus.SUCCESS));
        verify(persister).upsert(ISBN, LIB_CODE, true, false);
        assertThat(persistCount("success")).isEqualTo(1);
    }

    // 저장 예외가 받은 결과를 버리고 FAILED로 만들던 결함(A)
    @Test
    void 저장이_실패해도_받은_결과를_돌려주고_저장_실패로_센다() {
        when(datanaruClient.bookExist(ISBN, LIB_CODE)).thenReturn(new DatanaruBookExistResult(LIB_CODE, true, true));
        doThrow(new DataIntegrityViolationException("23505")).when(persister).upsert(ISBN, LIB_CODE, true, true);

        LibraryAvailabilityResult result = refresher.refresh(ISBN, LIB_CODE);

        assertThat(result).isEqualTo(new LibraryAvailabilityResult(LIB_CODE, true, true, SnapshotSourceStatus.SUCCESS));
        assertThat(persistCount("failure")).isEqualTo(1);
        assertThat(persistCount("success")).isZero();
    }

    @Test
    void 정보나루가_실패하면_저장하지_않고_FAILED를_돌려준다() {
        when(datanaruClient.bookExist(ISBN, LIB_CODE)).thenThrow(new RuntimeException("API 장애"));

        LibraryAvailabilityResult result = refresher.refresh(ISBN, LIB_CODE);

        assertThat(result).isEqualTo(LibraryAvailabilityResult.failed(LIB_CODE));
        verifyNoInteractions(persister);
        assertThat(meterRegistry.get("library.snapshot.refresh.failure").tag("cause", "UPSTREAM_ERROR").counter().count())
                .isEqualTo(1);
    }

    @Test
    void 하루_예산_소진은_DAILY_LIMIT이고_저장하지_않는다() {
        when(datanaruClient.bookExist(ISBN, LIB_CODE))
                .thenThrow(new DailyBudgetExceededException(ExternalProvider.DATANARU, Duration.ofHours(1)));

        LibraryAvailabilityResult result = refresher.refresh(ISBN, LIB_CODE);

        assertThat(result).isEqualTo(LibraryAvailabilityResult.failed(LIB_CODE, SnapshotFailureCause.DAILY_LIMIT));
        verifyNoInteractions(persister);
    }

    @Test
    void 형식이_틀린_응답은_INVALID_RESPONSE이고_저장하지_않는다() {
        when(datanaruClient.bookExist(ISBN, LIB_CODE)).thenThrow(new DatanaruInvalidResponseException("소장 값 형식 오류"));

        LibraryAvailabilityResult result = refresher.refresh(ISBN, LIB_CODE);

        assertThat(result).isEqualTo(LibraryAvailabilityResult.failed(LIB_CODE, SnapshotFailureCause.INVALID_RESPONSE));
        verifyNoInteractions(persister);
        assertThat(meterRegistry.get("library.snapshot.refresh.failure").tag("cause", "INVALID_RESPONSE").counter().count())
                .isEqualTo(1);
    }

    @Test
    void 저장_결과_지표는_기동_때_0으로_있다() {
        assertThat(persistCount("success")).isZero();
        assertThat(persistCount("failure")).isZero();
    }

    private double persistCount(String result) {
        return meterRegistry.get("library.snapshot.persist").tag("result", result).counter().count();
    }
}
