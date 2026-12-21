package com.checkbook.publiclibrary.snapshot.service;

import com.checkbook.client.datanaru.DatanaruClient;
import com.checkbook.client.datanaru.DatanaruInvalidResponseException;
import com.checkbook.client.datanaru.dto.DatanaruBookExistResult;
import com.checkbook.common.ratelimit.DailyBudgetExceededException;
import com.checkbook.publiclibrary.snapshot.domain.SnapshotFailureCause;
import com.checkbook.publiclibrary.snapshot.domain.SnapshotSourceStatus;
import com.checkbook.publiclibrary.snapshot.dto.LibraryAvailabilityResult;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.util.EnumMap;
import java.util.Map;

@Slf4j
@Component
public class LibraryAvailabilitySnapshotRefresher {

    private final DatanaruClient datanaruClient;
    private final LibraryAvailabilitySnapshotPersister persister;
    private final Counter persistSuccess;
    private final Counter persistFailure;
    private final Map<SnapshotFailureCause, Counter> failureCounters;

    public LibraryAvailabilitySnapshotRefresher(DatanaruClient datanaruClient, LibraryAvailabilitySnapshotPersister persister,
                                                MeterRegistry meterRegistry) {
        this.datanaruClient = datanaruClient;
        this.persister = persister;
        // 기동 때 0으로 미리 만든다. 실패 순간에 처음 생기면 첫 값이 1이라 increase()가 그 실패를 못 센다
        this.persistSuccess = meterRegistry.counter("library.snapshot.persist", "result", "success");
        this.persistFailure = meterRegistry.counter("library.snapshot.persist", "result", "failure");
        // 실패 원인별 수. 형식 오류는 캐시하지 않아 같은 호출이 반복될 수 있어, 여기서 보이게 한다
        this.failureCounters = new EnumMap<>(SnapshotFailureCause.class);
        for (SnapshotFailureCause cause : SnapshotFailureCause.values()) {
            failureCounters.put(cause, meterRegistry.counter("library.snapshot.refresh.failure", "cause", cause.name()));
        }
    }

    /**
     * 정보나루를 부르고 스냅샷으로 저장한다.
     * <p>
     * 서킷을 두지 않는다(결정 2026-12-21). 배치가 5곳을 한꺼번에 물어 한 번 늦으면 바로 열렸고, 정보나루가 나은 뒤에도 시험 호출
     * 자리가 모자라 멀쩡한 조회를 막았다. 도서관 칸은 따로 부르는 API라 서킷이 아끼는 것은 기다리는 1.2초뿐이다.
     * 기다림은 호출 타임아웃·배치 마감이, 다른 칸으로 번지는 것은 전용 풀이, 호출 수는 하루 예산이 막는다.
     * <p>
     * @Transactional 없음: HTTP 호출(연결·읽기 각각 최대 1.2초) 동안 DB 커넥션을 쥐면
     * 배치 하나가 5개씩 잡아 동시 두 배치로 HikariCP 기본 풀(10)이 바닥날 수 있다.
     */
    public LibraryAvailabilityResult refresh(String isbn13, String libCode) {
        DatanaruBookExistResult apiResult;
        try {
            apiResult = datanaruClient.bookExist(isbn13, libCode);
        } catch (RuntimeException e) {
            // 만료된 스냅샷(옛 값)을 꺼내지 않고 실패로 돌려준다 — 원천이 이미 전날 기준이라 옛 값은 최소 이틀 전이다
            // (D7-0 결정 카드 1). 예산 소진·호출 실패 모두 여기로 온다. 도서관마다 스택 트레이스가 찍히지 않게 한 줄로 남긴다
            log.warn("정보나루 조회 실패 — 이 도서관은 건너뜀: isbn13={}, libCode={}, cause={}", isbn13, libCode, e.toString());
            SnapshotFailureCause cause = causeOf(e);
            failureCounters.get(cause).increment();
            return LibraryAvailabilityResult.failed(libCode, cause);
        }
        save(isbn13, libCode, apiResult);
        return new LibraryAvailabilityResult(
                libCode,
                apiResult.hasBook(),
                apiResult.loanAvailable(),
                SnapshotSourceStatus.SUCCESS
        );
    }

    /** 실패 원인을 나눠 배치 응답이 "확인 못 함"의 이유와 자동 탐색 중단을 정하게 한다. */
    private static SnapshotFailureCause causeOf(RuntimeException e) {
        if (e instanceof DailyBudgetExceededException) {
            return SnapshotFailureCause.DAILY_LIMIT;
        }
        if (e instanceof DatanaruInvalidResponseException) {
            return SnapshotFailureCause.INVALID_RESPONSE;
        }
        return SnapshotFailureCause.UPSTREAM_ERROR;
    }

    /**
     * 저장이 실패해도 정보나루에서 받은 결과는 그대로 쓴다 — 다음 조회가 정보나루를 한 번 더 부를 뿐이다.
     * 실패는 지표로 세어 알림(낮)으로 본다. 커넥션을 못 얻는 경우(트랜잭션 시작 실패)까지 같은 취급이라 RuntimeException으로 받는다
     */
    private void save(String isbn13, String libCode, DatanaruBookExistResult apiResult) {
        try {
            persister.upsert(isbn13, libCode, apiResult.hasBook(), apiResult.loanAvailable());
            persistSuccess.increment();
        } catch (RuntimeException e) {
            persistFailure.increment();
            log.warn("스냅샷 저장 실패 — 받은 결과는 그대로 보여 줌: isbn13={}, libCode={}", isbn13, libCode, e);
        }
    }
}
