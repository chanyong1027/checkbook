package com.checkbook.publiclibrary.snapshot.service;

import com.checkbook.client.datanaru.DatanaruClient;
import com.checkbook.client.datanaru.dto.DatanaruBookExistResult;
import com.checkbook.publiclibrary.snapshot.domain.SnapshotSourceStatus;
import com.checkbook.publiclibrary.snapshot.dto.LibraryAvailabilityResult;
import com.checkbook.support.PostgresIntegrationTest;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;

import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.when;

/**
 * A(같은 책 동시 첫 조회) 전후 수치 — T4 결정 카드 PR ② 완료 기준.
 * <p>
 * 실제 배선(스냅샷 읽기 → 리프레셔 → 저장)과 실제 PostgreSQL에서, 라운드마다 새 책 하나를 같은 도서관에 대해
 * 여러 명이 출발 신호에 맞춰 동시에 처음 조회한다. 정보나루만 가짜(고정 지연 뒤 '있음·대출가능')다 — 실제 API로 부하를 주지 않는다.
 * 장벽 없이 실제 경쟁에 맡기므로 결과는 확률적이다(결정적 재현은 PersisterRaceTest).
 * <p>
 * 조건이 최악 쪽이다: 모든 조회가 '동시 첫 조회'이고, 지연이 같아 둘이 거의 같은 순간 저장에 닿는다. 운영 예상치가 아니라
 * 재현 조건의 수치로 쓴다. 200라운드(충돌률 50% 근처에서 95% 신뢰구간 약 ±7%p).
 * 충돌이 정보나루 서킷을 열던 측정(M2)은 서킷을 빼며 지웠다(2026-12-21, 결과는 T4 결정 카드).
 * 고친 뒤 '충돌 0'은 겹침이 없었다는 뜻이 아니다 — 겹침은 정보나루 실제 호출 수(라운드당 2번)로 보인다.
 * 동시 인원은 2명 — 우리 트래픽에서 같은 키가 겹칠 수 있는 모양(새로고침·연타, 근처 두 사람)이 이것뿐이다.
 * <p>
 * 출력 전용(검증 없음). benchmark 태그라 test·postgresTest에서 빠진다 — PostgreSQL 실행기에서
 * {@code ./gradlew benchmarkTest --tests "*SnapshotConcurrencyBenchmark"}
 */
@Tag("benchmark")
class LibraryAvailabilitySnapshotConcurrencyBenchmark extends PostgresIntegrationTest {

    private static final int USERS = 2;
    private static final long DATANARU_DELAY_MS = 50;
    private static final String LIB_CODE = "111001";

    @Autowired
    LibraryAvailabilitySnapshotService snapshotService;

    @MockitoBean
    DatanaruClient datanaruClient;

    // 진짜 저장을 그대로 하되, 실패를 세려고 감싼다
    @MockitoSpyBean
    LibraryAvailabilitySnapshotPersister persister;

    @Test
    void 동시_첫_조회_충돌률() throws Exception {
        int rounds = 200;
        int users = USERS;
        truncate("library_availability_snapshot");

        AtomicInteger datanaruCalls = new AtomicInteger();
        when(datanaruClient.bookExist(anyString(), eq(LIB_CODE))).thenAnswer(invocation -> {
            datanaruCalls.incrementAndGet();
            Thread.sleep(DATANARU_DELAY_MS);
            return new DatanaruBookExistResult(LIB_CODE, true, true);
        });

        AtomicInteger persistConflicts = new AtomicInteger();
        AtomicInteger persistOtherErrors = new AtomicInteger();
        doAnswer(invocation -> {
            try {
                return invocation.callRealMethod();
            } catch (Throwable e) {
                (("23505".equals(sqlState(e))) ? persistConflicts : persistOtherErrors).incrementAndGet();
                throw e;
            }
        }).when(persister).upsert(anyString(), anyString(), anyBoolean(), anyBoolean());

        int success = 0;
        int failed = 0;
        ExecutorService pool = Executors.newFixedThreadPool(users);
        long startedAt = System.nanoTime();
        try {
            for (int round = 0; round < rounds; round++) {
                String isbn = String.format("979%010d", round);
                CountDownLatch go = new CountDownLatch(1);
                List<Future<LibraryAvailabilityResult>> futures = new ArrayList<>();
                for (int u = 0; u < users; u++) {
                    futures.add(pool.submit(() -> {
                        go.await();
                        return snapshotService.getAvailability(isbn, LIB_CODE);
                    }));
                }
                go.countDown();
                for (Future<LibraryAvailabilityResult> future : futures) {
                    if (future.get(10, TimeUnit.SECONDS).sourceStatus() == SnapshotSourceStatus.SUCCESS) {
                        success++;
                    } else {
                        failed++;
                    }
                }
            }
        } finally {
            pool.shutdownNow();
        }
        long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt);

        Integer savedKeys = jdbcTemplate.queryForObject(
                "select count(distinct isbn13) from library_availability_snapshot where lib_code = ?", Integer.class, LIB_CODE);
        Integer duplicateKeys = jdbcTemplate.queryForObject(
                "select count(*) from (select isbn13 from library_availability_snapshot where lib_code = ?"
                        + " group by isbn13 having count(*) > 1) d", Integer.class, LIB_CODE);

        System.out.printf("[A 수치] 동시 %d명 × %d라운드 (정보나루 가짜 지연 %dms, %dms 걸림)%n",
                users, rounds, DATANARU_DELAY_MS, elapsedMs);
        System.out.printf("  조회 %d: SUCCESS %d / FAILED %d(정보나루가 답했는데 버린 것)%n",
                users * rounds, success, failed);
        System.out.printf("  정보나루 실제 호출 %d / 저장 충돌(23505) %d · 그 밖의 저장 실패 %d%n",
                datanaruCalls.get(), persistConflicts.get(), persistOtherErrors.get());
        System.out.printf("  저장된 책 %d/%d · 중복 행 있는 책 %d · 충돌률(충돌 ÷ 라운드) %.1f%%%n",
                savedKeys, rounds, duplicateKeys, 100.0 * persistConflicts.get() / rounds);
    }

    private static String sqlState(Throwable error) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (t instanceof SQLException sql && sql.getSQLState() != null) {
                return sql.getSQLState();
            }
        }
        return null;
    }
}
