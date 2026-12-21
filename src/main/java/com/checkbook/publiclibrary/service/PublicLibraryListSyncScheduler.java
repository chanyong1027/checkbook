package com.checkbook.publiclibrary.service;

import jakarta.annotation.PreDestroy;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * 공공도서관 목록 동기화를 기동 150초 뒤 한 번, 그 뒤 매일 돌린다. 기동 때도 도는 건 배포하면 바로 맞추려고다.
 * 매주였는데 정보나루가 며칠 동안 빈 쪽을 섞어 주자 한 번 실패로 일주일을 기다렸다 — 날을 벌려 다시 하려고 매일로 바꿨다(결정 2026-12-21).
 * <p>
 * 150초를 기다리는 이유: 지표는 60초마다 수집된다. 기동 직후 몇 초 만에 끝나면 첫 수집이 이미 1을 봐서
 * increase()가 그 실행을 세지 않는다(성공했는데도 '8일 넘게 성공 없음' 알림이 울릴 수 있다). 수집 두 번 넘게 기다려 0을 먼저 보이게 한다.
 * <p>
 * 동시 실행: 기동 실행은 새 칸에서만 돈다(배포는 새 칸이 뜬 뒤 옛 칸을 내린다). 매일 04:40 cron과 배포가 겹치면
 * 두 칸이 함께 돌 수 있는데, 새 도서관을 같이 넣다 lib_code UNIQUE에 걸린 쪽만 FAILED로 롤백된다(데이터는 안전, 다음 날 다시 한다).
 * <p>
 * libSrch 17쪽을 쉬어 가며 받느라 20초쯤, 빈 쪽이 많으면 몇 분 걸려 공용 스케줄러 스레드(1개)를 쥐지 않게 자체 스레드에서 돌린다.
 * 실행기는 빈으로 등록하지 않는다(ELibraryContractCheckScheduler와 같은 이유: 실행기 빈이 생기면 Boot 기본 스케줄러가 물러난다).
 * 테스트·부하 측정 프로필은 enabled=false — 시험 DB나 스텁 응답으로 목록을 바꾸지 않게.
 */
@Slf4j
@Component
@ConditionalOnProperty(prefix = "public-library.list-sync", name = "enabled", havingValue = "true", matchIfMissing = true)
public class PublicLibraryListSyncScheduler {

    private static final long STARTUP_DELAY_SECONDS = 150;

    private final PublicLibraryListSynchronizer synchronizer;
    private final ScheduledExecutorService executor = Executors.newSingleThreadScheduledExecutor(runnable -> {
        Thread thread = new Thread(runnable, "public-library-list-sync");
        thread.setDaemon(true);
        return thread;
    });

    public PublicLibraryListSyncScheduler(PublicLibraryListSynchronizer synchronizer) {
        this.synchronizer = synchronizer;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void onReady() {
        executor.schedule(this::runSafely, STARTUP_DELAY_SECONDS, TimeUnit.SECONDS);
    }

    @Scheduled(cron = "${public-library.list-sync.cron:0 40 4 * * *}", zone = "Asia/Seoul")
    public void trigger() {
        executor.execute(this::runSafely);
    }

    private void runSafely() {
        try {
            synchronizer.sync();
        } catch (RuntimeException e) {
            // sync()는 실패를 결과로 돌려준다. 여기까지 오면 카운터도 못 올린 것이라 '8일 넘게 성공 없음' 알림이 잡는다
            log.error("공공도서관 목록 동기화 중 예상 못 한 오류", e);
        }
    }

    @PreDestroy
    void shutdown() {
        executor.shutdownNow();
    }
}
