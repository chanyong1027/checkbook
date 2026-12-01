package com.checkbook.elibrary.migration;

import com.checkbook.elibrary.domain.ELibrary;
import com.checkbook.elibrary.domain.FetchRoute;
import com.checkbook.elibrary.repository.ELibraryRepository;
import com.checkbook.support.PostgresIntegrationTest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataIntegrityViolationException;

import java.sql.Timestamp;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * V14(전자도서관 요청 경로 열). Flyway가 시작할 때 이미 적용했다 — 기본값·제약을 운영과 같은 PostgreSQL에서 본다.
 * 엔티티와 열이 맞는지는 ddl-auto=validate가 기동 때 본다
 */
class ElibraryFetchRouteMigrationV14Test extends PostgresIntegrationTest {

    private static final Timestamp AT = Timestamp.valueOf("2026-11-29 00:00:00");

    @Autowired
    private ELibraryRepository repository;

    @BeforeEach
    @AfterEach
    void clean() {
        truncate("elibrary");
    }

    private void insert(long id, String vendor, String route) {
        String column = route == null ? "" : ", fetch_route";
        String value = route == null ? "" : ", '" + route + "'";
        jdbcTemplate.update("INSERT INTO elibrary (id, name, vendor_type, base_url, status, login_required, robots_disallowed,"
                + " created_at, updated_at" + column + ") VALUES (?, ?, ?, ?, 'ACTIVE', FALSE, FALSE, ?, ?" + value + ")",
                id, "도서관" + id, vendor, "https://site-" + id + ".example.kr", AT, AT);
    }

    // 이 마이그레이션만으로는 어느 행도 경로를 거치지 않는다(경유 행은 다음 데이터 마이그레이션)
    @Test
    void 열을_안_적은_행은_DIRECT이고_엔티티로_읽힌다() {
        insert(1, "KYOBO", null);
        insert(2, "KYOBO", "RELAY");

        assertThat(repository.findById(1L)).map(ELibrary::getFetchRoute).contains(FetchRoute.DIRECT);
        assertThat(repository.findById(2L)).map(ELibrary::getFetchRoute).contains(FetchRoute.RELAY);
    }

    @Test
    void 모르는_값과_교보가_아닌_RELAY는_넣을_수_없다() {
        assertThatThrownBy(() -> insert(1, "KYOBO", "PROXY")).isInstanceOf(DataIntegrityViolationException.class);
        // 경로는 교보 검색 경로만 받는다(route.mjs ALLOWED_PATHS)
        assertThatThrownBy(() -> insert(2, "BOOKCUBE", "RELAY")).isInstanceOf(DataIntegrityViolationException.class);
        insert(3, "BOOKCUBE", "DIRECT");
        assertThat(jdbcTemplate.queryForObject("SELECT count(*) FROM elibrary", Long.class)).isEqualTo(1);
    }
}
