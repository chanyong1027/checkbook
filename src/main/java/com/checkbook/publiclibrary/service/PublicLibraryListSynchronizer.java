package com.checkbook.publiclibrary.service;

import com.checkbook.client.datanaru.DatanaruClient;
import com.checkbook.client.datanaru.dto.DatanaruLibSrchPage;
import com.checkbook.client.datanaru.dto.DatanaruLibSrchResult;
import com.checkbook.common.util.DistanceCalculator;
import com.checkbook.publiclibrary.domain.PublicLibrary;
import com.checkbook.publiclibrary.domain.PublicLibraryCoordOverride;
import com.checkbook.publiclibrary.repository.PublicLibraryCoordOverrideRepository;
import com.checkbook.publiclibrary.repository.PublicLibraryRepository;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Duration;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.function.Function;
import java.util.stream.Collectors;

/**
 * 우리 DB의 공공도서관 목록을 정보나루 참여 목록(libSrch)에 맞춘다.
 * <p>
 * 초기 적재 뒤로 목록을 다시 맞추지 않아, 정보나루에서 빠진 도서관(예: 2026-11 양평군 6곳)이 주변 후보로 남아
 * bookExist가 빈 응답을 주고 늘 '확인 못 함'이 됐다. 새로 참여한 도서관은 반대로 아예 묻지 않았다.
 * <p>
 * 정보나루 쪽 오류로 전국 도서관이 한꺼번에 빠지지 않게 두 가지를 먼저 본다. 둘 중 하나라도 걸리면 아무것도 바꾸지 않는다.
 * <ul>
 *   <li>받은 고유 도서관 코드 수가 numFound와 다르면 일부만 받은 것(INCOMPLETE) — 코드 없는 항목이나
 *       쪽 사이 중복이 섞여 개수만 맞는 경우도 여기서 걸린다</li>
 *   <li>빠질 도서관이 지금 활성 도서관의 maxRemovalRatio를 넘으면 의심스러운 축소(TOO_MANY_REMOVED)</li>
 * </ul>
 * <p>
 * 좌표: 정보나루 좌표가 틀려 우리가 고친 도서관({@link PublicLibraryCoordOverride})은 정보나루 값 대신 고친 값을 쓴다
 * (2026-11-03 첫 동기화가 3월에 고친 14곳을 되돌린 결함). 나머지는 정보나루 값을 따르되, 1km 넘게 바뀌면 경고를 남긴다
 * (이전일 수도 있어 막지는 않는다).
 */
@Slf4j
@Service
public class PublicLibraryListSynchronizer {

    private static final int DEFAULT_PAGE_SIZE = 100;
    /** 쪽 수 상한. 지금 약 1,600곳 = 17쪽이라 넉넉하다. numFound가 엉뚱하게 커도 끝없이 돌지 않게 */
    private static final int MAX_PAGES = 100;
    /** 좌표가 이만큼 넘게 바뀌면 경고. 건물 중심·입구 차이(수백 m)는 흔해서 그보다 크게 둔다 */
    static final double COORD_JUMP_WARN_KM = 1.0;
    /**
     * 정보나루가 200을 주면서 내용이 빈 쪽을 섞어 보낼 때가 있다(12-14~12-21 동기화 연속 실패). 한 쪽만 비어도 전부 포기하게 되므로
     * 그 쪽만 다시 부른다. 상태가 나쁜 때는 몇 번을 불러도 비어 있어 3번만 하고 다음 날로 미룬다(결정 2026-12-21).
     */
    static final int EMPTY_PAGE_RETRIES = 3;
    /** 연달아 부른 탓에 비는 것일 수도 있어(원인 미확인) 쪽 사이에도 쉰다 */
    private static final Duration PAGE_INTERVAL = Duration.ofSeconds(1);
    private static final Duration EMPTY_PAGE_RETRY_INTERVAL = Duration.ofSeconds(5);

    public enum Result {
        SUCCESS, INCOMPLETE, TOO_MANY_REMOVED, FAILED;

        public String tag() {
            return name().toLowerCase(Locale.ROOT);
        }
    }

    private final DatanaruClient client;
    private final PublicLibraryRepository repository;
    private final PublicLibraryCoordOverrideRepository overrideRepository;
    private final TransactionTemplate transactionTemplate;
    private final double maxRemovalRatio;
    private final int pageSize;
    private final Duration pageInterval;
    private final Duration emptyPageRetryInterval;
    private final Map<Result, Counter> counters = new EnumMap<>(Result.class);

    @Autowired
    public PublicLibraryListSynchronizer(DatanaruClient client, PublicLibraryRepository repository,
                                         PublicLibraryCoordOverrideRepository overrideRepository,
                                         TransactionTemplate transactionTemplate, MeterRegistry meterRegistry,
                                         @Value("${public-library.list-sync.max-removal-ratio:0.10}") double maxRemovalRatio) {
        this(client, repository, overrideRepository, transactionTemplate, meterRegistry, maxRemovalRatio,
                DEFAULT_PAGE_SIZE, PAGE_INTERVAL, EMPTY_PAGE_RETRY_INTERVAL);
    }

    PublicLibraryListSynchronizer(DatanaruClient client, PublicLibraryRepository repository,
                                  PublicLibraryCoordOverrideRepository overrideRepository,
                                  TransactionTemplate transactionTemplate, MeterRegistry meterRegistry,
                                  double maxRemovalRatio, int pageSize, Duration pageInterval,
                                  Duration emptyPageRetryInterval) {
        this.client = client;
        this.repository = repository;
        this.overrideRepository = overrideRepository;
        this.transactionTemplate = transactionTemplate;
        this.maxRemovalRatio = maxRemovalRatio;
        this.pageSize = pageSize;
        this.pageInterval = pageInterval;
        this.emptyPageRetryInterval = emptyPageRetryInterval;
        // 결과마다 미리 0으로 만든다 — 알림 규칙이 '지표 사라짐'과 '8일 넘게 성공 없음'을 판단하려면 기동 때부터 있어야 한다
        for (Result result : Result.values()) {
            counters.put(result, Counter.builder("public.library.sync")
                    .description("공공도서관 목록 동기화(정보나루 libSrch) 결과")
                    .tag("result", result.tag())
                    .register(meterRegistry));
        }
    }

    public Result sync() {
        Result result;
        try {
            Map<String, DatanaruLibSrchResult> fetched = fetchAll();
            result = fetched == null ? Result.INCOMPLETE : apply(fetched);
        } catch (RuntimeException e) {
            log.warn("공공도서관 목록 동기화 실패 — 이번엔 바꾸지 않음", e);
            result = Result.FAILED;
        }
        counters.get(result).increment();
        return result;
    }

    /** 전부 받았으면 코드별 목록, numFound와 맞지 않으면 null. 호출 실패는 예외로 올린다(DB 트랜잭션 밖에서 부른다). */
    private Map<String, DatanaruLibSrchResult> fetchAll() {
        List<DatanaruLibSrchResult> all = new ArrayList<>();
        Integer numFound = null;
        int received = 0;
        for (int pageNo = 1; pageNo <= MAX_PAGES; pageNo++) {
            if (pageNo > 1) {
                pause(pageInterval);
            }
            DatanaruLibSrchPage page = fetchPage(pageNo);
            if (page.receivedCount() == 0) {
                log.warn("공공도서관 목록 동기화 중단 — {}쪽이 {}번 모두 빈 응답: 1쪽 numFound={}, received={}",
                        pageNo, EMPTY_PAGE_RETRIES + 1, numFound, received);
                return null;
            }
            if (pageNo == 1) {
                numFound = page.numFound();
            } else if (!Objects.equals(page.numFound(), numFound)) {
                // 받는 도중 목록이 바뀌면 쪽 경계가 밀려 한 곳을 건너뛰고도 건수가 맞을 수 있다 — 그 곳이 비활성이 되지 않게 중단
                log.warn("공공도서관 목록 동기화 중단 — 받는 도중 전체 건수가 바뀜: 1쪽 numFound={}, {}쪽 numFound={}",
                        numFound, pageNo, page.numFound());
                return null;
            }
            received += page.receivedCount();
            all.addAll(page.libraries());
            if (numFound == null || page.receivedCount() < pageSize || received >= numFound) {
                break;
            }
        }
        // 같은 코드가 두 번 오면 뒤의 값을 쓴다
        Map<String, DatanaruLibSrchResult> byCode = all.stream()
                .collect(Collectors.toMap(DatanaruLibSrchResult::libCode, Function.identity(), (a, b) -> b,
                        LinkedHashMap::new));
        if (numFound == null || received != numFound || byCode.size() != numFound) {
            // received < numFound면 덜 받은 것, received는 맞는데 고유 코드가 모자라면 중복·코드 없는 항목이 섞인 것
            log.warn("공공도서관 목록 동기화 중단 — 받은 목록이 numFound와 맞지 않음: numFound={}, received={}, 고유 코드={}",
                    numFound, received, byCode.size());
            return null;
        }
        return byCode;
    }

    /** 빈 쪽이면 쉬었다가 다시 부른다. 호출 실패(예외)는 다시 하지 않고 그대로 올린다 — 다음 날 실행이 맡는다. */
    private DatanaruLibSrchPage fetchPage(int pageNo) {
        DatanaruLibSrchPage page = client.libSrchPage(pageNo, pageSize);
        for (int retry = 1; retry <= EMPTY_PAGE_RETRIES && page.receivedCount() == 0; retry++) {
            log.info("공공도서관 목록 {}쪽이 비어 다시 부름({}/{})", pageNo, retry, EMPTY_PAGE_RETRIES);
            pause(emptyPageRetryInterval);
            page = client.libSrchPage(pageNo, pageSize);
        }
        return page;
    }

    private static void pause(Duration duration) {
        try {
            Thread.sleep(duration);
        } catch (InterruptedException e) {
            // 앱이 내려가는 중(스케줄러의 shutdownNow) — 남은 쪽을 부르지 않고 끝낸다
            Thread.currentThread().interrupt();
            throw new IllegalStateException("공공도서관 목록 동기화가 종료로 중단됨", e);
        }
    }

    private Result apply(Map<String, DatanaruLibSrchResult> byCode) {
        return transactionTemplate.execute(status -> {
            List<PublicLibrary> existing = repository.findAll();
            Map<String, PublicLibrary> existingByCode = existing.stream()
                    .collect(Collectors.toMap(PublicLibrary::getLibCode, Function.identity()));
            long activeCount = existing.stream().filter(PublicLibrary::isActive).count();
            List<PublicLibrary> removed = existing.stream()
                    .filter(PublicLibrary::isActive)
                    .filter(library -> !byCode.containsKey(library.getLibCode()))
                    .toList();
            if (activeCount > 0 && removed.size() > activeCount * maxRemovalRatio) {
                log.warn("공공도서관 목록 동기화 중단 — 빠질 도서관이 너무 많음: removed={}, active={}, 상한 비율={}",
                        removed.size(), activeCount, maxRemovalRatio);
                return Result.TOO_MANY_REMOVED;
            }

            Map<String, PublicLibraryCoordOverride> overrides = overrideRepository.findAll().stream()
                    .collect(Collectors.toMap(PublicLibraryCoordOverride::getLibCode, Function.identity()));

            List<PublicLibrary> added = new ArrayList<>();
            List<String> reactivated = new ArrayList<>();
            List<String> coordJumps = new ArrayList<>();
            List<String> overridesToRecheck = new ArrayList<>();
            for (DatanaruLibSrchResult raw : byCode.values()) {
                DatanaruLibSrchResult r = fitColumns(raw);
                PublicLibrary library = existingByCode.get(r.libCode());
                PublicLibraryCoordOverride override = overrides.get(r.libCode());
                Double lat = r.lat();
                Double lon = r.lon();
                if (override != null) {
                    double moved = km(override.getDatanaruLat(), override.getDatanaruLon(), r.lat(), r.lon());
                    if (moved > COORD_JUMP_WARN_KM) {
                        overridesToRecheck.add(describe(r, moved));
                    }
                    lat = override.getLat();
                    lon = override.getLon();
                } else if (library != null) {
                    double moved = km(library.getLat(), library.getLon(), r.lat(), r.lon());
                    if (moved > COORD_JUMP_WARN_KM) {
                        coordJumps.add(describe(r, moved));
                    }
                }
                if (library != null) {
                    if (!library.isActive()) {
                        reactivated.add(r.libCode());
                    }
                    library.refresh(r.name(), r.address(), lat, lon, r.regionName(), r.homepage(),
                            r.phone(), r.fax(), r.operatingHours(), r.closedDays());
                } else if (r.libCode().length() <= LIB_CODE_MAX && r.name() != null && !r.name().isBlank()
                        && lat != null && lon != null) {
                    added.add(PublicLibrary.builder()
                            .libCode(r.libCode()).name(r.name()).address(r.address())
                            .lat(lat).lon(lon).regionName(r.regionName()).homepage(r.homepage())
                            .phone(r.phone()).fax(r.fax())
                            .operatingHours(r.operatingHours()).closedDays(r.closedDays())
                            .build());
                }
            }
            removed.forEach(PublicLibrary::deactivate);
            repository.saveAll(added);

            log.info("공공도서관 목록 동기화 완료: 받음={}, 추가={}, 되살림={}, 비활성={}",
                    byCode.size(), added.size(), reactivated.size(), removed.size());
            if (!added.isEmpty()) {
                log.info("공공도서관 추가: {}", added.stream().map(l -> l.getLibCode() + " " + l.getName()).toList());
            }
            if (!reactivated.isEmpty()) {
                log.info("공공도서관 되살림: {}", reactivated);
            }
            if (!removed.isEmpty()) {
                log.info("공공도서관 비활성(정보나루 목록에서 빠짐): {}",
                        removed.stream().map(l -> l.getLibCode() + " " + l.getName()).toList());
            }
            if (!coordJumps.isEmpty()) {
                log.warn("공공도서관 좌표가 {}km 넘게 바뀜(정보나루 값 반영 — 이전이 아니라 정보나루 오류면 보존 좌표에 넣는다): {}",
                        COORD_JUMP_WARN_KM, coordJumps);
            }
            if (!overridesToRecheck.isEmpty()) {
                log.warn("보존 좌표 도서관의 정보나루 좌표가 고칠 때와 {}km 넘게 달라짐(보존 좌표 유지 — 정보나루가 고쳤는지 다시 확인): {}",
                        COORD_JUMP_WARN_KM, overridesToRecheck);
            }
            return Result.SUCCESS;
        });
    }

    // public_library 열 길이(V1). 넘치는 값 하나 때문에 트랜잭션 전체가 롤백돼 매번 실패하지 않게 잘라 넣는다.
    // 코드가 너무 길면 넣을 수 없어 새로 넣지 않는다(받은 목록에는 있으니 비활성 대상도 아니다)
    private static final int LIB_CODE_MAX = 20;

    private static DatanaruLibSrchResult fitColumns(DatanaruLibSrchResult r) {
        return new DatanaruLibSrchResult(r.libCode(), fit(r.name(), 200), fit(r.address(), 500), r.lat(), r.lon(),
                fit(r.regionName(), 100), fit(r.homepage(), 500), fit(r.phone(), 200), fit(r.fax(), 200),
                fit(r.operatingHours(), 1000), fit(r.closedDays(), 1000));
    }

    /** 두 좌표 사이 거리(km). 한쪽이라도 없으면 0 — 비교할 수 없으니 경고하지 않는다 */
    private static double km(Double lat1, Double lon1, Double lat2, Double lon2) {
        if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) {
            return 0;
        }
        return DistanceCalculator.km(lat1, lon1, lat2, lon2);
    }

    private static String describe(DatanaruLibSrchResult r, double movedKm) {
        return String.format(Locale.ROOT, "%s %s %.1fkm", r.libCode(), r.name(), movedKm);
    }

    private static String fit(String value, int max) {
        return value == null || value.length() <= max ? value : value.substring(0, max);
    }
}
