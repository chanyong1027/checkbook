package com.checkbook.elibrary.migration;

import com.checkbook.elibrary.client.KyoboELibClient;
import com.checkbook.elibrary.domain.FetchRoute;
import com.checkbook.support.PostgresIntegrationTest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.core.io.ClassPathResource;
import org.springframework.core.io.support.EncodedResource;
import org.springframework.jdbc.datasource.init.ScriptUtils;

import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.Timestamp;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * V15(교보 전자도서관 33곳을 국내 요청 경로로 다시 열기). Flyway는 시작할 때 빈 표에 이미 적용했으므로(목록 행은 시드로 손으로 넣음)
 * 운영 DB의 12-01 값을 넣고 같은 SQL 파일을 다시 돌려 본다. 경유 행의 주소가 함수의 허용 목록과 어긋나면 그 행은
 * 경로 실패(not_allowed)로 조용히 숨으므로, 마이그레이션이 만든 경유 행과 허용 목록·허용 경로를 여기서 직접 대조한다
 */
class ElibraryRelayOpenMigrationV15Test extends PostgresIntegrationTest {

    private static final String SCRIPT = "db/migration/V15__open_elibrary_relay_rows.sql";
    private static final Path ALLOWED_ORIGINS = Path.of("infra/domestic-route/allowed-origins.txt");
    private static final Path ROUTE_SOURCE = Path.of("infra/domestic-route/src/route.mjs");
    private static final Timestamp BEFORE = Timestamp.valueOf("2026-11-29 00:00:00");

    /** 주소가 그대로인 곳(지금 INACTIVE): id, 주소 */
    private static final List<Object[]> SAME = List.of(
            new Object[]{39L, "http://sbsebook.sbs.co.kr:7777"},
            new Object[]{483L, "https://elib.gyeongnam.go.kr:8114"},
            new Object[]{523L, "https://elib.gyeongnam.go.kr:8115"},
            new Object[]{528L, "https://elib.gyeongnam.go.kr:8126"},
            new Object[]{551L, "https://elib.gyeongnam.go.kr:8124"},
            new Object[]{591L, "https://elib.gyeongnam.go.kr:8116"},
            new Object[]{605L, "https://elib.gyeongnam.go.kr:8125"},
            new Object[]{658L, "https://elib.gyeongnam.go.kr:8122"},
            new Object[]{670L, "https://elib.gyeongnam.go.kr:8123"},
            new Object[]{1885L, "http://julisebook.joongbu.ac.kr:8089"});

    /** 주소를 최종 출처로 바꾸는 곳: id, 옛 주소, 새 주소, 지금 상태 */
    private static final List<Object[]> MOVED = List.of(
            new Object[]{496L, "http://ebk.gwangsan.go.kr", "https://ebk.gwangsan.go.kr", "INACTIVE"},
            new Object[]{502L, "http://ebook.gwangju.go.kr:88", "https://gjebook.jeonnam-gwangju.go.kr:444", "INACTIVE"},
            new Object[]{505L, "http://lib.gjcity.go.kr:8081", "https://lib.gjcity.go.kr:444", "INACTIVE"},
            new Object[]{515L, "http://ebook.gunsan.go.kr:8001", "https://ebook.gunsan.go.kr:446", "INACTIVE"},
            new Object[]{539L, "http://ebook.dongjak.go.kr", "https://ebook.dongjak.go.kr", "INACTIVE"},
            new Object[]{559L, "http://ebook.bcl.go.kr:8080", "https://ebook.bcl.go.kr:444", "INACTIVE"},
            new Object[]{569L, "http://ebook.issl.go.kr:8080", "https://ebook.issl.go.kr", "INACTIVE"},
            new Object[]{574L, "http://elibrary.sblib.seoul.kr", "https://elibrary.sblib.seoul.kr", "INACTIVE"},
            new Object[]{578L, "http://ebook.splib.or.kr:8090", "https://ebook.splib.or.kr:446", "INACTIVE"},
            new Object[]{596L, "http://yslibeb.yeosu.go.kr:88", "https://yslibeb.yeosu.go.kr", "INACTIVE"},
            new Object[]{597L, "http://ebook.ydplib.or.kr:9940", "https://ebook.ydplib.or.kr:446", "INACTIVE"},
            new Object[]{604L, "http://ebook.yeongdo.go.kr:88", "https://ebook.yeongdo.go.kr:444", "INACTIVE"},
            new Object[]{642L, "http://ebook.jeonju.go.kr:88", "https://ebook.jeonju.go.kr:8445", "INACTIVE"},
            new Object[]{643L, "http://ebook.jeongeup.go.kr:88", "https://ebook.jeongeup.go.kr:444", "INACTIVE"},
            new Object[]{672L, "http://ebook.ptlib.go.kr", "https://ebook.ptlib.go.kr", "INACTIVE"},
            new Object[]{682L, "http://ebook.hscitylib.or.kr", "https://ebook.hscitylib.or.kr", "INACTIVE"},
            new Object[]{1673L, "http://ebook.gachon.ac.kr:8080", "https://ebook.gachon.ac.kr:446", "INACTIVE"},
            new Object[]{1682L, "http://ebook.kangwon.ac.kr", "https://ebook.kangwon.ac.kr", "INACTIVE"},
            new Object[]{1754L, "http://ebook.dju.ac.kr", "https://ebook.dju.ac.kr", "INACTIVE"},
            new Object[]{1792L, "http://ebook.bc.ac.kr", "https://ebook.bc.ac.kr", "INACTIVE"},
            new Object[]{1834L, "http://ebook.sewc.ac.kr:8091", "https://ebook.sewc.ac.kr:446", "INACTIVE"},
            new Object[]{1871L, "http://ebook.cntu.ac.kr:88", "https://ebook.cntu.ac.kr:444", "DEAD"},
            new Object[]{1943L, "http://ebook.howon.ac.kr:88", "https://ebook.howon.ac.kr:444", "INACTIVE"});

    /** 서울에서도 안 열려 숨긴 채 두는 곳(지금 INACTIVE): id, 주소 */
    private static final List<Object[]> KEEP_HIDDEN = List.of(
            new Object[]{553L, "http://contents.siminlib.go.kr:8094"},
            new Object[]{619L, "http://e-lib.eumseong.go.kr:8091"},
            new Object[]{1729L, "http://ebook.gc.ac.kr:88/elibrary-front"},
            new Object[]{1794L, "http://kyoboelib.smuc.ac.kr:8091"},
            new Object[]{1912L, "http://ebook.koreatech.ac.kr:8084"});

    private static final long[] ALL_IDS = java.util.stream.Stream.concat(SAME.stream(), MOVED.stream())
            .mapToLong(r -> (long) r[0]).toArray();

    @BeforeEach
    @AfterEach
    void clean() {
        truncate("elibrary");
    }

    // 운영 DB의 지금 값(12-01)과 같으면 33곳이 열리고 경로를 거친다. 안 열린 5곳과 다른 행은 수정 시각까지 그대로다
    @Test
    void opensThe33RowsThroughTheRelay() {
        insertProductionRows();
        // 대상이 아닌 가상 행: 같은 서버 다른 포트(직접 검색), 다른 업체
        insert(484, "같은 서버 다른 포트", "KYOBO", "https://elib.gyeongnam.go.kr:8113", "ACTIVE", false, "DIRECT");
        insert(900, "다른 업체", "BOOKCUBE", "http://ebook.example.go.kr", "ACTIVE", false, "DIRECT");
        long[] untouched = {553, 619, 1729, 1794, 1912, 484, 900};
        List<Map<String, Object>> untouchedBefore = rows(untouched);

        runScript();

        for (Object[] r : SAME) {
            assertThat(row((long) r[0])).as("같은 주소 %s", r[0])
                    .containsEntry("status", "ACTIVE").containsEntry("fetch_route", "RELAY")
                    .containsEntry("base_url", r[1]).containsEntry("robots_disallowed", false);
        }
        for (Object[] r : MOVED) {
            assertThat(row((long) r[0])).as("새 주소 %s", r[0])
                    .containsEntry("status", "ACTIVE").containsEntry("fetch_route", "RELAY")
                    .containsEntry("base_url", r[2]).containsEntry("robots_disallowed", false);
        }
        List<Timestamp> changedAt = jdbcTemplate.queryForList(
                "SELECT updated_at FROM elibrary WHERE fetch_route = 'RELAY'", Timestamp.class);
        assertThat(changedAt).hasSize(33).allSatisfy(at -> assertThat(at).isAfter(BEFORE));
        assertThat(rows(untouched)).isEqualTo(untouchedBefore);
    }

    // 경로 함수는 허용 목록의 출처만 부른다 — 경유 행의 주소(출처 그대로, 경로 없음)가 목록과 하나라도 어긋나면 그 행은
    // 늘 경로 실패가 된다. 앱이 만드는 검색 갈래 두 개도 함수가 받는 경로 안이어야 한다
    @Test
    void relayRowsMatchTheFunctionAllowList() throws IOException {
        insertProductionRows();

        runScript();

        List<String> relayBases = jdbcTemplate.queryForList(
                "SELECT base_url FROM elibrary WHERE fetch_route = 'RELAY' AND status = 'ACTIVE'", String.class);
        assertThat(relayBases).hasSize(33).allSatisfy(base -> assertThat(origin(base)).as("주소가 출처 그대로").isEqualTo(base));
        assertThat(new HashSet<>(relayBases)).isEqualTo(allowedOrigins());

        Set<String> allowedPaths = allowedPaths();
        for (String base : relayBases) {
            List<String> bases = KyoboELibClient.searchBases(base, FetchRoute.RELAY);
            assertThat(bases).as("경유 갈래 %s", base).hasSize(2);
            for (String searchBase : bases) {
                URI search = URI.create(KyoboELibClient.searchUrl(searchBase, "한강"));
                assertThat(origin(search.toString())).as("갈래 출처 %s", searchBase).isEqualTo(base);
                assertThat(allowedPaths).as("갈래 경로 %s", searchBase).contains(search.getPath());
            }
            assertThat(allowedPaths).contains(URI.create(base + "/robots.txt").getPath());
        }
    }

    // 그 사이 손으로 고쳐 값이 달라진 행은 건드리지 않는다 — 지키는 조건(주소·상태·robots·업체·경로)마다 33행 전부에서 하나만 어긋나게 해 본다
    @ParameterizedTest
    @EnumSource(Drift.class)
    void leavesRowsWhoseValuesChangedSince(Drift drift) {
        for (Object[] r : SAME) {
            drift.insert(this, (long) r[0], (String) r[1], "INACTIVE");
        }
        for (Object[] r : MOVED) {
            drift.insert(this, (long) r[0], (String) r[1], (String) r[3]);
        }
        List<Map<String, Object>> before = rows(ALL_IDS);

        runScript();

        assertThat(rows(ALL_IDS)).as(drift.name()).isEqualTo(before);
    }

    // 같은 주소라도 id가 다르면 다른 행이다
    @Test
    void leavesARowWithTheSameAddressButAnotherId() {
        insert(2000, "다른 행", "KYOBO", "http://ebook.bc.ac.kr", "INACTIVE", false, "DIRECT");
        insert(2001, "다른 행", "KYOBO", "https://elib.gyeongnam.go.kr:8114", "INACTIVE", false, "DIRECT");
        List<Map<String, Object>> before = rows(2000, 2001);

        runScript();

        assertThat(rows(2000, 2001)).isEqualTo(before);
    }

    /** 운영 값에서 조건 하나만 달라진 행 */
    private enum Drift {
        ADDRESS {
            @Override
            void insert(ElibraryRelayOpenMigrationV15Test t, long id, String url, String status) {
                t.insert(id, "주소 바뀜", "KYOBO", url + "/changed", status, false, "DIRECT");
            }
        },
        STATUS {
            @Override
            void insert(ElibraryRelayOpenMigrationV15Test t, long id, String url, String status) {
                t.insert(id, "상태 바뀜", "KYOBO", url, "ACTIVE", false, "DIRECT");
            }
        },
        ROBOTS {
            @Override
            void insert(ElibraryRelayOpenMigrationV15Test t, long id, String url, String status) {
                t.insert(id, "robots 막힘", "KYOBO", url, status, true, "DIRECT");
            }
        },
        VENDOR {
            @Override
            void insert(ElibraryRelayOpenMigrationV15Test t, long id, String url, String status) {
                t.insert(id, "다른 업체", "BOOKCUBE", url, status, false, "DIRECT");
            }
        },
        ROUTE {
            @Override
            void insert(ElibraryRelayOpenMigrationV15Test t, long id, String url, String status) {
                t.insert(id, "이미 경유", "KYOBO", url, status, false, "RELAY");
            }
        };

        abstract void insert(ElibraryRelayOpenMigrationV15Test t, long id, String url, String status);
    }

    // 새 주소를 이미 다른 행이 쓰고 있으면 그 행만 건너뛴다 — base_url은 유일해서, 그대로 바꾸면 마이그레이션이 실패해 배포가 멈춘다
    @Test
    void skipsMoveWhenAnotherRowAlreadyHasTheNewAddress() {
        insert(502, "광주도서관", "KYOBO", "http://ebook.gwangju.go.kr:88", "INACTIVE", false, "DIRECT");
        insert(3000, "새 주소를 먼저 쓴 행", "KYOBO", "https://gjebook.jeonnam-gwangju.go.kr:444", "ACTIVE", false, "DIRECT");
        insert(505, "광주시립도서관(경기)", "KYOBO", "http://lib.gjcity.go.kr:8081", "INACTIVE", false, "DIRECT");
        List<Map<String, Object>> before = rows(502, 3000);

        runScript();

        assertThat(rows(502, 3000)).isEqualTo(before);
        // 같은 파일의 다른 행은 그대로 바뀐다
        assertThat(row(505)).containsEntry("fetch_route", "RELAY").containsEntry("base_url", "https://lib.gjcity.go.kr:444");
    }

    // 새 DB(목록 행 없음)에서는 아무것도 하지 않는다
    @Test
    void doesNothingOnAnEmptyTable() {
        runScript();

        assertThat(jdbcTemplate.queryForObject("SELECT count(*) FROM elibrary", Long.class)).isZero();
    }

    private void insertProductionRows() {
        for (Object[] r : SAME) {
            insert((long) r[0], "같은 주소 " + r[0], "KYOBO", (String) r[1], "INACTIVE", false, "DIRECT");
        }
        for (Object[] r : MOVED) {
            insert((long) r[0], "옮길 곳 " + r[0], "KYOBO", (String) r[1], (String) r[3], false, "DIRECT");
        }
        for (Object[] r : KEEP_HIDDEN) {
            insert((long) r[0], "숨긴 곳 " + r[0], "KYOBO", (String) r[1], "INACTIVE", false, "DIRECT");
        }
    }

    private void insert(long id, String name, String vendor, String baseUrl, String status, boolean robotsDisallowed,
                        String route) {
        jdbcTemplate.update("""
                INSERT INTO elibrary (id, name, vendor_type, base_url, region, status, login_required,
                                      robots_disallowed, fetch_route, created_at, updated_at)
                VALUES (?, ?, ?, ?, NULL, ?, FALSE, ?, ?, ?, ?)
                """, id, name, vendor, baseUrl, status, robotsDisallowed, route, BEFORE, BEFORE);
    }

    private void runScript() {
        jdbcTemplate.execute((Connection connection) -> {
            ScriptUtils.executeSqlScript(connection,
                    new EncodedResource(new ClassPathResource(SCRIPT), StandardCharsets.UTF_8));
            return null;
        });
    }

    private Map<String, Object> row(long id) {
        return jdbcTemplate.queryForMap(
                "SELECT name, base_url, status, robots_disallowed, fetch_route FROM elibrary WHERE id = ?", id);
    }

    private List<Map<String, Object>> rows(long... ids) {
        String in = String.join(", ", Arrays.stream(ids).mapToObj(String::valueOf).toList());
        return jdbcTemplate.queryForList("SELECT * FROM elibrary WHERE id IN (" + in + ") ORDER BY id");
    }

    /** 스킴://호스트[:포트] — 함수가 대상 출처를 비교하는 꼴(기본 포트는 적지 않음) */
    private static String origin(String url) {
        URI uri = URI.create(url);
        return uri.getScheme() + "://" + uri.getHost() + (uri.getPort() == -1 ? "" : ":" + uri.getPort());
    }

    private static Set<String> allowedOrigins() throws IOException {
        return Files.readAllLines(ALLOWED_ORIGINS, StandardCharsets.UTF_8).stream()
                .map(String::strip)
                .filter(line -> !line.isEmpty() && !line.startsWith("#"))
                .collect(Collectors.toSet());
    }

    /** route.mjs의 ALLOWED_PATHS = new Set([...]) 한 줄에서 경로를 읽는다 */
    private static Set<String> allowedPaths() throws IOException {
        String source = Files.readString(ROUTE_SOURCE, StandardCharsets.UTF_8);
        Matcher set = Pattern.compile("const ALLOWED_PATHS = new Set\\(\\[([^\\]]*)]\\)").matcher(source);
        assertThat(set.find()).as("route.mjs에서 ALLOWED_PATHS를 못 찾음").isTrue();
        Matcher path = Pattern.compile("'([^']+)'").matcher(set.group(1));
        Set<String> paths = new HashSet<>();
        while (path.find()) {
            paths.add(path.group(1));
        }
        assertThat(paths).isNotEmpty();
        return paths;
    }
}
