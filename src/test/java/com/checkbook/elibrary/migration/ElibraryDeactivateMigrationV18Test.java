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
 * V18(화성시립도서관(구독) 닫기). Flyway는 시작할 때 빈 표에 이미 적용했으므로(목록 행은 시드로 손으로 넣음)
 * 운영 DB의 12-07 값을 넣고 같은 SQL 파일을 다시 돌려 본다.
 */
class ElibraryDeactivateMigrationV18Test extends PostgresIntegrationTest {

    private static final String SCRIPT = "db/migration/V18__deactivate_hwaseong_subscription_elibrary.sql";
    private static final Timestamp BEFORE = Timestamp.valueOf("2026-10-20 00:00:00");

    @BeforeEach
    @AfterEach
    void clean() {
        truncate("elibrary");
    }

    // 운영 값과 같으면 683만 닫히고(주소·이름은 그대로), 일반 화성(682)과 다른 구독 행은 수정 시각까지 그대로다
    @Test
    void deactivatesOnlyTheHwaseongSubscriptionRow() {
        insert(683, "화성시립도서관(구독)", "http://hscitylib.dkyobobook.co.kr", "ACTIVE");
        insert(682, "화성시립도서관", "https://ebook.hscitylib.or.kr", "ACTIVE");
        insert(576, "세종시립도서관(구독)", "http://sejonglib.dkyobobook.co.kr", "ACTIVE");
        List<Map<String, Object>> othersBefore = rows(682, 576);

        runScript();

        Map<String, Object> target = jdbcTemplate.queryForMap(
                "SELECT name, base_url, status, updated_at FROM elibrary WHERE id = 683");
        assertThat(target)
                .containsEntry("name", "화성시립도서관(구독)")
                .containsEntry("base_url", "http://hscitylib.dkyobobook.co.kr")
                .containsEntry("status", "INACTIVE");
        assertThat((Timestamp) target.get("updated_at")).isAfter(BEFORE);
        assertThat(rows(682, 576)).isEqualTo(othersBefore);
    }

    // 그 사이 주소나 상태를 손으로 바꾼 행은 건드리지 않는다
    @Test
    void leavesTheRowWhenItChangedSince() {
        insert(683, "화성시립도서관(구독)", "https://hscitylib.dkyobobook.co.kr", "ACTIVE");
        List<Map<String, Object>> before = rows(683);

        runScript();

        assertThat(rows(683)).isEqualTo(before);
    }

    // 새 DB(목록 행 없음)에서는 아무것도 하지 않는다
    @Test
    void doesNothingOnAnEmptyTable() {
        runScript();

        assertThat(jdbcTemplate.queryForObject("SELECT count(*) FROM elibrary", Long.class)).isZero();
    }

    private void insert(long id, String name, String baseUrl, String status) {
        jdbcTemplate.update("""
                INSERT INTO elibrary (id, name, vendor_type, base_url, region, status, login_required,
                                      robots_disallowed, created_at, updated_at)
                VALUES (?, ?, 'KYOBO', ?, NULL, ?, FALSE, TRUE, ?, ?)
                """, id, name, baseUrl, status, BEFORE, BEFORE);
    }

    private void runScript() {
        jdbcTemplate.execute((Connection connection) -> {
            ScriptUtils.executeSqlScript(connection,
                    new EncodedResource(new ClassPathResource(SCRIPT), StandardCharsets.UTF_8));
            return null;
        });
    }

    private List<Map<String, Object>> rows(long... ids) {
        String in = String.join(", ", Arrays.stream(ids).mapToObj(String::valueOf).toList());
        return jdbcTemplate.queryForList("SELECT * FROM elibrary WHERE id IN (" + in + ") ORDER BY id");
    }
}
