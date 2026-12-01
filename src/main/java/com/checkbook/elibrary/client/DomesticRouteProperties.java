package com.checkbook.elibrary.client;

import jakarta.validation.constraints.NotBlank;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.validation.annotation.Validated;

/**
 * 국내 요청 경로(infra/domestic-route)의 함수 주소와 공유 비밀. 둘 다 서버 .env의 DOMESTIC_ROUTE_URL·DOMESTIC_ROUTE_KEY에서만
 * 온다. 비면 기동이 멈춘다(결정 2026-11-29 앱 연결 카드 4 — 배포가 실패해도 옛 칸이 남는다). 주소 모양·비밀 길이는
 * {@link DomesticRouteConfig#validate}가 값 없이 검사한다(여기서 @Size·@Pattern을 쓰면 기동 실패 보고에 값이 찍힌다)
 */
@Validated
@ConfigurationProperties("elibrary.domestic-route")
public record DomesticRouteProperties(@NotBlank String url, @NotBlank String key) {

    // 레코드 기본 toString은 모든 필드를 찍는다 — 함수 주소도 비밀처럼 가린다(주소만 알면 함수를 부를 수 있다)
    @Override
    public String toString() {
        return "DomesticRouteProperties[url=" + mask(url) + ", key=" + mask(key) + "]";
    }

    private static String mask(String value) {
        return value == null || value.isBlank() ? "(empty)" : "****";
    }
}
