package com.checkbook.elibrary.migration;

import com.checkbook.support.PostgresIntegrationTest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.core.io.support.EncodedResource;
import org.springframework.jdbc.datasource.init.ScriptUtils;

import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.Timestamp;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * V19(오산시중앙도서관 다시 열기, 한국방송통신대학교 이름). Flyway는 시작할 때 빈 표에 이미 적용했으므로
 * (목록 행은 시드로 손으로 넣음) 운영 DB의 지금 값을 넣고 같은 SQL 파일을 다시 돌려 본다.
 */
class ElibraryFixMigrationV19Test extends PostgresIntegrationTest {

    private static final String SCRIPT = "db/migration/V19__reopen_osan_and_rename_knou_elibrary.sql";
    private static final Timestamp BEFORE = Timestamp.valueOf("2026-10-20 00:00:00");

    @BeforeEach
    @AfterEach
    void clean() {
        truncate("elibrary");
    }

    // 운영 값과 같으면 오산은 https 주소로 열리고, 방송대는 이름만 바뀐다. 다른 행은 수정 시각까지 그대로다
    @Test
    void reopensOsanAndRenamesKnou() {
        insert(608, "오산시중앙도서관", "http://elib.osanlibrary.go.kr", "DEAD", false);
        insert(1779, "방송통신대학교", "http://ebook.knou.ac.kr:88", "ACTIVE", false);
        insert(24, "KT", "http://211.252.121.111", "DEAD", false);
        List<Map<String, Object>> othersBefore = rows(24);

        runScript();

        Map<String, Object> osan = row(608);
        assertThat(osan)
                .containsEntry("name", "오산시중앙도서관")
                .containsEntry("base_url", "https://elib.osanlibrary.go.kr")
                .containsEntry("status", "ACTIVE");
        assertThat((Timestamp) osan.get("updated_at")).isAfter(BEFORE);

        Map<String, Object> knou = row(1779);
        assertThat(knou)
                .containsEntry("name", "한국방송통신대학교")
                .containsEntry("base_url", "http://ebook.knou.ac.kr:88")
                .containsEntry("status", "ACTIVE");
        assertThat((Timestamp) knou.get("updated_at")).isAfter(BEFORE);

        assertThat(rows(24)).isEqualTo(othersBefore);
    }

    // 그 사이 손으로 바꾼 행(주소·상태·robots·이름)은 건드리지 않는다
    @Test
    void leavesRowsThatChangedSince() {
        insert(608, "오산시중앙도서관", "http://elib.osanlibrary.go.kr", "DEAD", true);
        insert(1779, "한국방송통신대학교(KNOU)", "http://ebook.knou.ac.kr:88", "ACTIVE", false);
        List<Map<String, Object>> before = rows(608, 1779);

        runScript();

        assertThat(rows(608, 1779)).isEqualTo(before);
    }

    // 새 주소를 다른 행이 이미 쓰고 있으면 오산 행은 건너뛴다(유일 제약 위반으로 배포가 멈추지 않게)
    @Test
    void skipsOsanWhenTheNewUrlIsTaken() {
        insert(608, "오산시중앙도서관", "http://elib.osanlibrary.go.kr", "DEAD", false);
        insert(9001, "오산시 전자도서관", "https://elib.osanlibrary.go.kr", "ACTIVE", false);
        List<Map<String, Object>> before = rows(608, 9001);

        runScript();

        assertThat(rows(608, 9001)).isEqualTo(before);
    }

    // 새 DB(목록 행 없음)에서는 아무것도 하지 않는다
    @Test
    void doesNothingOnAnEmptyTable() {
        runScript();

        assertThat(jdbcTemplate.queryForObject("SELECT count(*) FROM elibrary", Long.class)).isZero();
    }

    private void insert(long id, String name, String baseUrl, String status, boolean robotsDisallowed) {
        jdbcTemplate.update("""
                INSERT INTO elibrary (id, name, vendor_type, base_url, region, status, login_required,
                                      robots_disallowed, created_at, updated_at)
                VALUES (?, ?, 'KYOBO', ?, NULL, ?, FALSE, ?, ?, ?)
                """, id, name, baseUrl, status, robotsDisallowed, BEFORE, BEFORE);
    }

    private void runScript() {
        jdbcTemplate.execute((Connection connection) -> {
            ScriptUtils.executeSqlScript(connection,
                    new EncodedResource(new ClassPathResource(SCRIPT), StandardCharsets.UTF_8));
            return null;
        });
    }

    private Map<String, Object> row(long id) {
        return jdbcTemplate.queryForMap("SELECT * FROM elibrary WHERE id = ?", id);
    }

    private List<Map<String, Object>> rows(long... ids) {
        String in = String.join(", ", Arrays.stream(ids).mapToObj(String::valueOf).toList());
        return jdbcTemplate.queryForList("SELECT * FROM elibrary WHERE id IN (" + in + ") ORDER BY id");
    }
}
