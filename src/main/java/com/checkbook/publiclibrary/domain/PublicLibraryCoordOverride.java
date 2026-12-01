package com.checkbook.publiclibrary.domain;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import lombok.AccessLevel;
import lombok.Builder;
import lombok.Getter;
import lombok.NoArgsConstructor;

import java.time.LocalDate;

/**
 * 정보나루 좌표가 틀려 우리가 고친 도서관 좌표. 목록 동기화는 이 도서관의 좌표를 정보나루 값으로 덮어쓰지 않고 이 값을 쓴다.
 * <p>
 * 2026-11-03 첫 동기화가 3월에 손으로 고친 좌표 14곳을 정보나루의 틀린 값으로 되돌렸다(운영 DB만 고치면 다음 동기화에 다시 덮인다).
 * 그래서 고친 값을 저장소(마이그레이션) 안에 두고 동기화가 매번 이 값을 쓴다. 행은 마이그레이션으로만 넣는다.
 * <p>
 * datanaruLat·datanaruLon은 고칠 때 본 정보나루 좌표다. 정보나루 값이 이것과 크게 달라지면 정보나루가 고쳤을 수 있어
 * 동기화가 다시 확인하라고 경고한다.
 */
@Getter
@NoArgsConstructor(access = AccessLevel.PROTECTED)
@Entity
@Table(name = "public_library_coord_override")
public class PublicLibraryCoordOverride {

    @Id
    @Column(name = "lib_code", length = 20)
    private String libCode;

    @Column(nullable = false)
    private Double lat;

    @Column(nullable = false)
    private Double lon;

    @Column(name = "datanaru_lat")
    private Double datanaruLat;

    @Column(name = "datanaru_lon")
    private Double datanaruLon;

    @Column(nullable = false, length = 300)
    private String reason;

    @Column(name = "checked_at", nullable = false)
    private LocalDate checkedAt;

    @Builder
    PublicLibraryCoordOverride(String libCode, Double lat, Double lon, Double datanaruLat, Double datanaruLon,
                               String reason, LocalDate checkedAt) {
        this.libCode = libCode;
        this.lat = lat;
        this.lon = lon;
        this.datanaruLat = datanaruLat;
        this.datanaruLon = datanaruLon;
        this.reason = reason;
        this.checkedAt = checkedAt;
    }
}
