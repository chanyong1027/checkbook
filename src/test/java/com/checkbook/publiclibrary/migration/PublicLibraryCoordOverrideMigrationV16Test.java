package com.checkbook.publiclibrary.migration;

import com.checkbook.common.util.DistanceCalculator;
import com.checkbook.support.PostgresIntegrationTest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.within;

/**
 * V16(정보나루 좌표가 틀린 공공도서관 110곳의 보존 좌표). Flyway가 시작할 때 이미 적용했으므로 보존 표는 채워져 있고,
 * public_library는 비어 있었다(목록 행은 시드·동기화로 들어옴). 그래서 바로 적용하는 UPDATE는 운영과 같은 행을 넣고
 * 그 문장만 다시 돌려 본다
 */
class PublicLibraryCoordOverrideMigrationV16Test extends PostgresIntegrationTest {

    private static final String SCRIPT = "db/migration/V16__add_public_library_coord_override.sql";

    @BeforeEach
    @AfterEach
    void cleanUp() {
        truncate("public_library");
    }

    @Test
    void 보존_표에_전수_점검으로_확정한_110곳이_들어_있다() {
        List<Map<String, Object>> rows = jdbcTemplate.queryForList(
                "SELECT lib_code, lat, lon, datanaru_lat, datanaru_lon FROM public_library_coord_override");

        assertThat(rows).hasSize(110);
        // 시험 숫자가 틀리게 옮겨지지 않았는지: 국내 범위, 그리고 넣은 까닭대로 정보나루 값과 500m 넘게 다르다
        assertThat(rows).allSatisfy(r -> {
            double lat = (double) r.get("lat");
            double lon = (double) r.get("lon");
            assertThat(lat).as("%s 위도", r.get("lib_code")).isBetween(33.0, 38.7);
            assertThat(lon).as("%s 경도", r.get("lib_code")).isBetween(124.5, 131.0);
            assertThat(DistanceCalculator.km(lat, lon, (double) r.get("datanaru_lat"), (double) r.get("datanaru_lon")))
                    .as("%s 정보나루와 거리", r.get("lib_code")).isGreaterThan(0.5);
        });
        // 처음 알려진 서초 내곡: 카카오 주소 좌표(청계산로7길 9-20)
        Map<String, Object> naegok = jdbcTemplate.queryForMap(
                "SELECT lat, lon FROM public_library_coord_override WHERE lib_code = '111476'");
        assertThat((double) naegok.get("lat")).isCloseTo(37.452, within(0.001));
        assertThat((double) naegok.get("lon")).isCloseTo(127.0546, within(0.001));
        // 이천 청미는 정보나루 값이 맞고 3월에 고친 값이 틀렸다 — 넣지 않는다
        assertThat(jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM public_library_coord_override WHERE lib_code = '141068'", Integer.class)).isZero();
    }

    @Test
    void 바로_적용하는_UPDATE는_보존_표에_있는_행의_좌표만_바꾼다() throws IOException {
        insertLibrary("111476", "서초구립내곡도서관", 37.4330582, 127.0889946);
        insertLibrary("141068", "이천시립청미도서관", 37.1169278, 127.6152627);

        jdbcTemplate.execute(updateStatement());

        Map<String, Object> naegok = coord("111476");
        assertThat((double) naegok.get("lat")).isCloseTo(37.452, within(0.001));
        assertThat((double) naegok.get("lon")).isCloseTo(127.0546, within(0.001));
        assertThat(coord("141068")).containsEntry("lat", 37.1169278).containsEntry("lon", 127.6152627);
    }

    private String updateStatement() throws IOException {
        String sql = new ClassPathResource(SCRIPT).getContentAsString(StandardCharsets.UTF_8);
        String update = sql.substring(sql.indexOf("UPDATE public_library"));
        return update.substring(0, update.lastIndexOf(';'));
    }

    private void insertLibrary(String libCode, String name, double lat, double lon) {
        jdbcTemplate.update("INSERT INTO public_library (lib_code, name, lat, lon, created_at, updated_at) "
                + "VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)", libCode, name, lat, lon);
    }

    private Map<String, Object> coord(String libCode) {
        return jdbcTemplate.queryForMap("SELECT lat, lon FROM public_library WHERE lib_code = ?", libCode);
    }
}
