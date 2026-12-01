package com.checkbook.elibrary.client;

import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
@EnableConfigurationProperties(DomesticRouteProperties.class)
public class DomesticRouteConfig {

    // 함수와 같은 하한(infra/domestic-route/src/route.mjs MIN_KEY_LENGTH) — 더 짧으면 함수가 모든 요청을 거절한다
    static final int MIN_KEY_LENGTH = 24;

    @Bean
    DomesticRouteClient domesticRouteClient(DomesticRouteProperties properties, MeterRegistry meterRegistry) {
        validate(properties);
        return new DomesticRouteClient(properties, meterRegistry);
    }

    /** 비어 있지 않은 값의 모양. 메시지에 값을 넣지 않는다(기동 실패 보고는 로그에 남는다) */
    static void validate(DomesticRouteProperties properties) {
        String url = properties.url();
        String key = properties.key();
        // Windows에서 고친 .env는 줄 끝에 \r이 남는다 — 비밀에 붙으면 모든 호출이 forbidden이라 원인 찾기가 어렵다(1차 리뷰 4)
        if (!url.equals(url.strip())) {
            throw new IllegalStateException("DOMESTIC_ROUTE_URL 앞뒤에 공백·줄바꿈이 있습니다");
        }
        if (!key.equals(key.strip())) {
            throw new IllegalStateException("DOMESTIC_ROUTE_KEY 앞뒤에 공백·줄바꿈이 있습니다");
        }
        if (!url.startsWith("https://")) {
            throw new IllegalStateException("DOMESTIC_ROUTE_URL은 https://로 시작해야 합니다");
        }
        // 모양이 틀린 주소는 Jsoup이 주소 전체가 든 메시지로 거절한다 — 기동 때 값 없이 막는다(1차 리뷰 3)
        if (!hasHost(url)) {
            throw new IllegalStateException("DOMESTIC_ROUTE_URL을 주소로 읽지 못했습니다(호스트·포트 확인)");
        }
        if (key.length() < MIN_KEY_LENGTH) {
            throw new IllegalStateException("DOMESTIC_ROUTE_KEY가 " + MIN_KEY_LENGTH + "자보다 짧습니다");
        }
        // 중간의 CR·LF 같은 제어 문자는 HTTP 헤더로 보낼 수 없다 — 호출마다 실패한다(외부 검증 8)
        if (key.chars().anyMatch(c -> c < 0x20 || c == 0x7f)) {
            throw new IllegalStateException("DOMESTIC_ROUTE_KEY에 제어 문자(줄바꿈 등)가 있습니다");
        }
    }

    private static boolean hasHost(String url) {
        try {
            java.net.URI uri = new java.net.URI(url);
            uri.toURL();
            // URI·URL 모두 0이나 65535를 넘는 포트를 받는다 — 그러면 기동은 되고 호출마다 연결 실패가 난다(2차 리뷰 5, 외부 검증 8).
            // 생략(-1)이면 https 기본 443
            int port = uri.getPort();
            return uri.getHost() != null && !uri.getHost().isBlank() && (port == -1 || (port >= 1 && port <= 65535));
        } catch (java.net.URISyntaxException | java.net.MalformedURLException | IllegalArgumentException e) {
            return false;
        }
    }
}
