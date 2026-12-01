package com.checkbook.elibrary.contract;

import com.checkbook.common.ratelimit.DailyBudgetExceededException;
import com.checkbook.common.ratelimit.ELibraryConcurrencyLimiter;
import com.checkbook.common.ratelimit.ExternalCallBudget;
import com.checkbook.elibrary.client.ELibraryClientException;
import com.checkbook.elibrary.client.KyoboELibClient;
import com.checkbook.elibrary.domain.ELibrary;
import com.checkbook.elibrary.domain.ELibraryStatus;
import com.checkbook.elibrary.domain.FetchRoute;
import com.checkbook.elibrary.domain.VendorType;
import com.checkbook.elibrary.repository.ELibraryRepository;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

/**
 * 교보 전자도서관 주간 계약 확인(결정 notes/decisions/2026-10-21-전자도서관-주간계약확인-결정카드.md).
 * 교보 템플릿 하나를 1,700여 곳이 함께 쓰므로, 무작위로 고른 서로 다른 서버 3곳을 앱과 같은 클라이언트로 검색해 본다.
 * <ul>
 *   <li>2곳 이상 실패하면 다른 3곳을 더 본다. 그래도 2곳 이상이면 업체 공통 장애(템플릿 변경 등) — 코드를 고칠 일</li>
 *   <li>다시 봤더니 괜찮거나 처음부터 1곳만 실패했으면 그 사이트들이 고장 후보 — 사람이 정리(INACTIVE·주소 수정)</li>
 *   <li>robots가 막은 곳·하루 상한·동시 자리가 없는 곳은 세지 않고 다른 곳을 뽑는다(자동 수집은 robots를 따른다).
 *       검색이 리다이렉트되면 다음 주소도 robots로 확인한 뒤에만 따라간다</li>
 *   <li>국내 요청 경로(RELAY) 행은 무작위 후보에서 빼고, 판정이 끝난 뒤 1곳을 따로 본다(무작위로는 약 1,600곳 중 33곳이라 거의
 *       안 뽑히고, 뽑히면 실패 원인(AWS 대역 차단·경로)이 더 있어 과반 판정을 기울인다). robots·검색 모두 경로로 보고,
 *       실패면 같은 "사이트 고장 후보"로 알린다. 경로 자체가 실패하면(RELAY_FAILED) 사이트를 판정하지 못한 것이라 세지 않는다
 *       — 경로 실패는 경로 클라이언트의 카운터로 따로 알린다(결정 2026-11-29 앱 연결 카드 3, 1차 리뷰 2)</li>
 * </ul>
 * 결과는 지표(elibrary.contract.*)로 내보내고 Grafana 규칙이 Slack으로 알린다. 사이트 이름은 WARN 로그에 남긴다.
 */
@Slf4j
@Component
public class ELibraryContractChecker {

    /** 전수 조사와 같은 검색어 — 여러 도서관에 있을 만한 책이라 결과 목록 파싱까지 본다 */
    static final String KEYWORD = "어린왕자";
    static final int SITES_PER_BATCH = 3;
    static final int FAILURES_TO_RECHECK = 2;
    // robots_disallowed 값을 채우기 전에는 후보 대부분이 robots에 막혀 여러 번 뽑는다 — 한 번에 찔러 보는 곳의 상한
    static final int MAX_SITE_ATTEMPTS = 30;
    // 따로 보는 경유 행이 robots에 막혔거나 자리·상한이 없을 때 다른 경유 행을 찔러 보는 상한
    static final int RELAY_SITE_ATTEMPTS = 3;
    // 동시 자리를 기다리는 시간. 사용자 검색의 대기 상한(elibrary.slot-wait-timeout)과 따로 두는 주간 확인 전용 값
    private static final long SLOT_WAIT_MS = 15_000;
    private static final List<String> RESULTS = List.of("pass", "site_failure", "vendor_failure", "undetermined");

    public enum Verdict {
        /** 결과 목록이나 빈 결과 화면을 읽었다 */
        OK,
        /** 구조 변경·파싱 실패·검색 주소 없음·예상 못 한 오류 — 업체가 바꿨으면 이렇게 된다 */
        TEMPLATE_SUSPECT,
        /** 시간 초과·접속 실패·HTTP 오류·robots에 닿지 않음 */
        UNREACHABLE
    }

    public record SiteCheck(ELibrary library, Verdict verdict, String detail) {

        boolean failed() {
            return verdict != Verdict.OK;
        }
    }

    /** @param relayCheck 따로 본 경유 행 1곳(경유 행이 없거나 하나도 보지 못했으면 null) */
    public record Report(String result, List<SiteCheck> checks, List<SiteCheck> failedSites, SiteCheck relayCheck) {

        Report(String result, List<SiteCheck> checks, List<SiteCheck> failedSites) {
            this(result, checks, failedSites, null);
        }

        Report withRelayCheck(SiteCheck relayCheck) {
            return new Report(result, checks, failedSites, relayCheck);
        }
    }

    private final ELibraryRepository repository;
    private final KyoboELibClient client;
    private final RobotsTxtFetcher robotsFetcher;
    private final ExternalCallBudget budget;
    private final ELibraryConcurrencyLimiter concurrencyLimiter;
    private final MeterRegistry meterRegistry;
    private final Consumer<List<ELibrary>> shuffle;
    private final Counter siteFailed;

    @Autowired
    public ELibraryContractChecker(ELibraryRepository repository, KyoboELibClient client, RobotsTxtFetcher robotsFetcher,
                                   ExternalCallBudget budget, ELibraryConcurrencyLimiter concurrencyLimiter,
                                   MeterRegistry meterRegistry) {
        this(repository, client, robotsFetcher, budget, concurrencyLimiter, meterRegistry, Collections::shuffle);
    }

    ELibraryContractChecker(ELibraryRepository repository, KyoboELibClient client, RobotsTxtFetcher robotsFetcher,
                            ExternalCallBudget budget, ELibraryConcurrencyLimiter concurrencyLimiter,
                            MeterRegistry meterRegistry, Consumer<List<ELibrary>> shuffle) {
        this.repository = repository;
        this.client = client;
        this.robotsFetcher = robotsFetcher;
        this.budget = budget;
        this.concurrencyLimiter = concurrencyLimiter;
        this.meterRegistry = meterRegistry;
        this.shuffle = shuffle;
        // 알림 규칙이 increase()로 본다 — 결과가 처음 나는 순간에 생기면 그 첫 사건을 못 센다.
        // (0이 한 번은 내보내진 뒤에 올라야 센다: 기동 1분 안에 확인이 끝나면 놓칠 수 있지만 월 09:17 한 번이라 드물다)
        RESULTS.forEach(this::resultCounter);
        this.siteFailed = Counter.builder("elibrary.contract.site.failed")
                .description("주간 계약 확인에서 고장 후보로 알린 전자도서관 사이트 수")
                .register(meterRegistry);
    }

    public Report run() {
        List<ELibrary> candidates = new ArrayList<>(repository
                .findAllByStatusAndVendorTypeAndLoginRequiredFalseAndRobotsDisallowedFalse(ELibraryStatus.ACTIVE, VendorType.KYOBO));
        shuffle.accept(candidates);
        List<ELibrary> direct = candidates.stream().filter(library -> library.getFetchRoute() == FetchRoute.DIRECT).toList();
        List<ELibrary> relay = candidates.stream().filter(library -> library.getFetchRoute() == FetchRoute.RELAY).toList();
        Picker picker = new Picker(direct.iterator());

        List<SiteCheck> first = picker.nextBatch();
        if (Thread.currentThread().isInterrupted()) {
            return interrupted(first);
        }
        List<SiteCheck> checks = new ArrayList<>(first);
        List<SiteCheck> failed = new ArrayList<>(first.stream().filter(SiteCheck::failed).toList());
        Report report;
        if (first.size() < SITES_PER_BATCH) {
            report = undetermined(checks, picker);
        } else if (failed.size() < FAILURES_TO_RECHECK) {
            report = new Report(failed.isEmpty() ? "pass" : "site_failure", checks, failed);
        } else {
            // 우연히 고장 사이트를 뽑은 것인지, 업체가 바꿔 어디를 뽑아도 깨지는 것인지 가른다
            List<SiteCheck> second = picker.nextBatch();
            checks.addAll(second);
            if (Thread.currentThread().isInterrupted()) {
                return interrupted(checks);
            }
            List<SiteCheck> secondFailed = second.stream().filter(SiteCheck::failed).toList();
            if (second.size() < SITES_PER_BATCH) {
                report = undetermined(checks, picker);
            } else if (secondFailed.size() >= FAILURES_TO_RECHECK) {
                report = new Report("vendor_failure", checks, List.of());
            } else {
                failed.addAll(secondFailed);
                report = new Report("site_failure", checks, failed);
            }
        }
        record(report);
        if (Thread.currentThread().isInterrupted()) {
            return report;
        }
        // 업체 공통 장애 주에는 경유 행도 같은 이유로 깨진다 — 따로 보면 "업체 공통 장애는 아님"이라는 고장 후보 알림이 함께
        // 울려 헷갈린다(2차 리뷰 4)
        if (report.result().equals("vendor_failure")) {
            log.info("전자도서관 계약 확인(경유 행): 업체 공통 장애 의심 주라 따로 보지 않음");
            return report;
        }
        return report.withRelayCheck(checkRelaySite(relay));
    }

    /** 경유 행 1곳을 과반 판정과 따로 본다. 경로가 실패하면 더 찔러 보지 않는다(다른 경유 행도 같은 경로를 탄다) */
    private SiteCheck checkRelaySite(List<ELibrary> relayCandidates) {
        // 무작위 판정(nextBatch)처럼 스킴·호스트가 없는 주소는 뺀다 — robots 출처를 만들다 예외가 나 run() 밖으로 샌다(외부 검증 6)
        List<ELibrary> relayRows = relayCandidates.stream().filter(library -> hostOf(library.getBaseUrl()) != null).toList();
        if (relayRows.size() < relayCandidates.size()) {
            log.warn("전자도서관 계약 확인(경유 행): 주소를 읽지 못한 경유 행 {}곳을 뺌", relayCandidates.size() - relayRows.size());
        }
        if (relayRows.isEmpty()) {
            return null;
        }
        Picker picker = new Picker(relayRows.iterator());
        for (int attempt = 0; attempt < RELAY_SITE_ATTEMPTS && picker.remaining.hasNext()
                && !Thread.currentThread().isInterrupted(); attempt++) {
            ELibrary library = picker.remaining.next();
            SiteCheck check = picker.check(library);
            // 앱 종료(shutdownNow)로 끊긴 요청은 사이트 탓이 아니다 — 고장 후보로 세지 않는다(외부 검증 6)
            if (Thread.currentThread().isInterrupted()) {
                log.info("전자도서관 계약 확인(경유 행): 앱 종료로 중단, 판정하지 않음(id={})", library.getId());
                return null;
            }
            if (check != null) {
                log.info("전자도서관 계약 확인(경유 행): id={}, name={}, 판정={}, 이유={}",
                        library.getId(), library.getName(), check.verdict(), check.detail());
                if (check.failed()) {
                    siteFailed.increment();
                    warnSiteFailure(check);
                }
                return check;
            }
            if (picker.relayFailed > 0) {
                log.warn("전자도서관 계약 확인(경유 행): 국내 요청 경로가 실패해 경유 행을 판정하지 못함(id={})", library.getId());
                return null;
            }
        }
        log.info("전자도서관 계약 확인(경유 행): 볼 곳을 찾지 못함(robots 막힘 {}, 상한 {})", picker.robotsBlocked, picker.limited);
        return null;
    }

    // 앱 종료(shutdownNow) 중이면 자리 대기가 곧바로 끝나 '상한'으로 잘못 세어진다 — 판정 없이 끝내고 기록하지 않는다
    private Report interrupted(List<SiteCheck> checks) {
        log.info("전자도서관 계약 확인 중단(앱 종료): 본 곳 {}", describe(checks));
        return new Report("interrupted", checks, List.of());
    }

    private Report undetermined(List<SiteCheck> checks, Picker picker) {
        log.warn("전자도서관 계약 확인 판정 불가: 검사할 사이트를 {}곳씩 찾지 못함(본 곳 {}, robots 막힘 {}, 상한 {}, 남은 후보 {})",
                SITES_PER_BATCH, checks.size(), picker.robotsBlocked, picker.limited, picker.remaining.hasNext());
        return new Report("undetermined", checks, List.of());
    }

    private void record(Report report) {
        resultCounter(report.result()).increment();
        if (report.result().equals("vendor_failure")) {
            long template = report.checks().stream().filter(c -> c.verdict() == Verdict.TEMPLATE_SUSPECT).count();
            long unreachable = report.checks().stream().filter(c -> c.verdict() == Verdict.UNREACHABLE).count();
            log.warn("전자도서관 계약 확인 실패: 교보 공통 장애 의심 — {}곳 중 틀 변경 의심 {}, 닿지 않음 {}. 사이트: {}",
                    report.checks().size(), template, unreachable, describe(report.checks()));
        }
        for (SiteCheck failed : report.failedSites()) {
            siteFailed.increment();
            warnSiteFailure(failed);
        }
        log.info("전자도서관 계약 확인 완료: result={}, 사이트: {}", report.result(), describe(report.checks()));
    }

    // 알림 안내문(rules.py cb-elibrary-site-broken)이 이 문구로 찾는다. 경유 행(RELAY)이면 도서관이 AWS 대역을 막았을 수 있다
    private static void warnSiteFailure(SiteCheck failed) {
        log.warn("전자도서관 사이트 고장 후보: id={}, name={}, base_url={}, 판정={}, 이유={}, 경로={}",
                failed.library().getId(), failed.library().getName(), failed.library().getBaseUrl(),
                failed.verdict(), failed.detail(), failed.library().getFetchRoute());
    }

    private static String describe(List<SiteCheck> checks) {
        return checks.stream().map(c -> c.library().getId() + ":" + c.verdict()).toList().toString();
    }

    private Counter resultCounter(String result) {
        return Counter.builder("elibrary.contract.check")
                .description("전자도서관 주간 계약 확인 결과")
                .tag("result", result)
                .register(meterRegistry);
    }

    /** 섞인 후보에서 서로 다른 서버를 하나씩 꺼내 확인한다. 건너뛴 곳은 세지 않는다 */
    private final class Picker {

        private final Iterator<ELibrary> remaining;
        private final Set<String> usedHosts = new HashSet<>();
        // 한 번 도는 동안 같은 출처의 robots는 한 번만 받는다
        private final Map<String, RobotsTxtFetcher.Result> robotsByOrigin = new HashMap<>();
        private int attempts;
        private int robotsBlocked;
        private int limited;
        private int relayFailed;

        Picker(Iterator<ELibrary> remaining) {
            this.remaining = remaining;
        }

        List<SiteCheck> nextBatch() {
            List<SiteCheck> batch = new ArrayList<>();
            while (batch.size() < SITES_PER_BATCH && attempts < MAX_SITE_ATTEMPTS && remaining.hasNext()
                    && !Thread.currentThread().isInterrupted()) {
                ELibrary library = remaining.next();
                String host = hostOf(library.getBaseUrl());
                // 한 서버에 포트만 다른 사이트가 여럿이다 — 한 서버가 둘로 세지면 과반 판정이 기운다
                if (host == null || !usedHosts.add(host)) {
                    continue;
                }
                attempts++;
                SiteCheck check = check(library);
                if (check != null) {
                    log.info("전자도서관 계약 확인: id={}, name={}, 판정={}, 이유={}",
                            library.getId(), library.getName(), check.verdict(), check.detail());
                    batch.add(check);
                }
            }
            return batch;
        }

        /** 건너뛸 사이트면 null */
        private SiteCheck check(ELibrary library) {
            String robotsSkip;
            try {
                robotsSkip = robotsVerdict(library);
            } catch (IllegalArgumentException e) {
                // 주소로 검색 URL을 만들지 못함(정리되지 않은 행) — 앱 검색도 실패할 사이트다
                return new SiteCheck(library, Verdict.UNREACHABLE, "주소 오류: " + e.getMessage());
            } catch (ELibraryClientException e) {
                if (e.kind() != ELibraryClientException.Kind.RELAY_FAILED) {
                    throw e;
                }
                return relaySkipped(library, "robots");
            }
            if (robotsSkip != null) {
                if (robotsSkip.isEmpty()) {
                    robotsBlocked++;
                    return null;
                }
                return new SiteCheck(library, Verdict.UNREACHABLE, robotsSkip);
            }
            // 자리 → 예산 순서(검색 서비스와 같다): 자리를 못 얻어 부르지 않은 곳이 하루 상한을 쓰지 않게
            if (!concurrencyLimiter.tryAcquire(library.getId(), SLOT_WAIT_MS)) {
                limited++;
                return null;
            }
            try {
                budget.acquireELibrary(library.getId(), library.isRobotsDisallowed());
            } catch (DailyBudgetExceededException e) {
                concurrencyLimiter.release(library.getId());
                limited++;
                return null;
            }
            try {
                client.search(library.getBaseUrl(), library.getFetchRoute(), KEYWORD, this::mayFollow);
                return new SiteCheck(library, Verdict.OK, "");
            } catch (KyoboELibClient.RedirectNotAllowedException e) {
                robotsBlocked++;
                log.info("전자도서관 계약 확인: id={} 검색이 robots가 막은 주소로 리다이렉트돼 건너뜀({})",
                        library.getId(), e.getMessage());
                return null;
            } catch (ELibraryClientException e) {
                if (e.kind() == ELibraryClientException.Kind.RELAY_FAILED) {
                    return relaySkipped(library, "검색");
                }
                return new SiteCheck(library, verdictOf(e.kind()), e.kind().name().toLowerCase(Locale.ROOT));
            } catch (RuntimeException e) {
                // 클라이언트가 분류하지 못한 예외는 처음 보는 화면에서 파서가 넘어진 경우가 대부분이다
                return new SiteCheck(library, Verdict.TEMPLATE_SUSPECT, "예상 못 한 오류: " + e);
            } finally {
                concurrencyLimiter.release(library.getId());
            }
        }

        // 경로 자체의 실패는 사이트를 판정하지 못한 것이다 — 고장 후보로 세지 않는다(경로 실패 알림은 따로 온다)
        private SiteCheck relaySkipped(ELibrary library, String stage) {
            relayFailed++;
            log.info("전자도서관 계약 확인: id={} {} 중 국내 요청 경로가 실패해 건너뜀", library.getId(), stage);
            return null;
        }

        /**
         * 앱이 부를 갈래 주소마다 그 출처의 robots로 본다(survey.py와 같은 규칙).
         * null = 검색해도 됨, "" = 건너뜀(막힘), 그 밖 = 닿지 않음(이유)
         */
        private String robotsVerdict(ELibrary library) {
            FetchRoute route = library.getFetchRoute();
            List<String> bases = KyoboELibClient.searchBases(library.getBaseUrl(), route);
            for (int i = 0; i < bases.size(); i++) {
                URI url = URI.create(KyoboELibClient.searchUrl(bases.get(i), KEYWORD));
                RobotsTxtFetcher.Result robots = robotsFor(url, route);
                if (!robots.reachable()) {
                    if (i == 0) {
                        return "robots에 닿지 않음: " + robots.detail();
                    }
                    // 뒤 갈래(http 주소에 붙여 보는 https)의 서버가 없으면(DNS 실패·접속 거부) 앱 요청도 닿지 않는다 —
                    // 막을 대상이 없다. 5xx·시간 초과는 서버가 있을 수 있어 RFC대로 막힌 것으로 본다
                    if (robots.serverAbsent()) {
                        continue;
                    }
                    return "";
                }
                if (!robots.robots().allows(pathAndQuery(url))) {
                    return "";
                }
            }
            return null;
        }

        /** 검색이 리다이렉트될 때 다음 주소. robots에 닿지 않거나 막혔으면 따라가지 않는다 */
        private boolean mayFollow(String location) {
            try {
                URI url = URI.create(location);
                if (url.getScheme() == null || url.getRawAuthority() == null) {
                    return false;
                }
                // 경로(RELAY)는 리다이렉트를 따라가지 않아 여기 오는 것은 직접 요청뿐이다
                RobotsTxtFetcher.Result robots = robotsFor(url, FetchRoute.DIRECT);
                return robots.reachable() && robots.robots().allows(pathAndQuery(url));
            } catch (IllegalArgumentException e) {
                return false;
            }
        }

        // 경로 실패(RELAY_FAILED)는 던지고 기억하지 않는다
        private RobotsTxtFetcher.Result robotsFor(URI url, FetchRoute route) {
            String origin = url.getScheme().toLowerCase(Locale.ROOT) + "://" + url.getRawAuthority().toLowerCase(Locale.ROOT);
            return robotsByOrigin.computeIfAbsent(route + " " + origin,
                    key -> route == FetchRoute.RELAY ? robotsFetcher.fetchViaRoute(origin) : robotsFetcher.fetch(origin));
        }

        private static String pathAndQuery(URI url) {
            String path = url.getRawPath() == null || url.getRawPath().isEmpty() ? "/" : url.getRawPath();
            return url.getRawQuery() == null ? path : path + "?" + url.getRawQuery();
        }
    }

    private static Verdict verdictOf(ELibraryClientException.Kind kind) {
        return switch (kind) {
            case STRUCTURE_CHANGED, PARSE_FAILED, ENDPOINT_NOT_FOUND -> Verdict.TEMPLATE_SUSPECT;
            // RELAY_FAILED는 check()가 먼저 건너뛴다 — 여기 오지 않는다
            case HTTP_ERROR, TIMEOUT, CONNECTION_FAILED, RELAY_FAILED -> Verdict.UNREACHABLE;
        };
    }

    // http·https 주소만 후보로 쓴다('//host'처럼 scheme이 없으면 robots 출처를 만들 수 없다)
    private static String hostOf(String baseUrl) {
        try {
            URI uri = URI.create(baseUrl);
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https")) {
                return null;
            }
            String host = uri.getHost();
            return host == null ? null : host.toLowerCase(Locale.ROOT);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }
}
