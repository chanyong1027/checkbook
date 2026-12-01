package com.checkbook.elibrary.client;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.bind.validation.BindValidationException;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.core.io.ClassPathResource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * 국내 요청 경로 설정이 없거나 모양이 틀리면 기동을 멈춘다(결정 2026-11-29 앱 연결 카드 4). 블루·그린 배포에서는
 * "새 칸이 안 뜨고 옛 칸 유지"로 끝난다(deploy.sh 헬스 확인). 실패 보고에 값이 나오지 않아야 한다(맞다의 기준 3)
 */
class DomesticRouteConfigTest {

    private static final String KEY = "test-route-secret-0123456789abcdef";

    private final ApplicationContextRunner runner = new ApplicationContextRunner()
            .withUserConfiguration(DomesticRouteConfig.class)
            .withBean(MeterRegistry.class, SimpleMeterRegistry::new);

    @Test
    void 주소와_비밀이_있으면_뜬다() {
        runner.withPropertyValues("elibrary.domestic-route.url=https://route.example.com/",
                        "elibrary.domestic-route.key=" + KEY)
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context).hasSingleBean(DomesticRouteClient.class);
                });
    }

    @Test
    void 주소나_비밀이_비면_뜨지_않는다() {
        // 서버 .env에 줄이 없을 때와 같다: yaml의 ${X:}가 빈 문자열을 넣는다
        runner.withPropertyValues("elibrary.domestic-route.url=${CHECKBOOK_TEST_UNSET_URL:}",
                        "elibrary.domestic-route.key=" + KEY)
                .run(context -> assertThat(rootOf(context.getStartupFailure(), BindValidationException.class))
                        .hasMessageContaining("url"));
        runner.withPropertyValues("elibrary.domestic-route.url=https://route.example.com/",
                        "elibrary.domestic-route.key=")
                .run(context -> assertThat(rootOf(context.getStartupFailure(), BindValidationException.class))
                        .hasMessageContaining("key"));
    }

    @Test
    void https가_아니거나_비밀이_짧으면_뜨지_않고_값은_보고에_없다() {
        String shortKey = "short-secret-123";
        runner.withPropertyValues("elibrary.domestic-route.url=http://route.example.com/",
                        "elibrary.domestic-route.key=" + KEY)
                .run(context -> assertThat(messages(context.getStartupFailure()))
                        .contains("https://로 시작해야").doesNotContain("route.example.com").doesNotContain(KEY));
        runner.withPropertyValues("elibrary.domestic-route.url=https://route.example.com/",
                        "elibrary.domestic-route.key=" + shortKey)
                .run(context -> assertThat(messages(context.getStartupFailure()))
                        .contains("24자보다 짧습니다").doesNotContain(shortKey).doesNotContain("route.example.com"));
    }

    @Test
    void 앞뒤_공백_줄바꿈과_호스트_없는_주소는_뜨지_않고_값은_보고에_없다() {
        // Windows에서 고친 .env는 줄 끝에 \r이 남는다 — 비밀에 붙으면 모든 호출이 forbidden(1차 리뷰 4)
        assertThatThrownBy(() -> DomesticRouteConfig.validate(new DomesticRouteProperties("https://route.example.com/", KEY + "\r")))
                .hasMessageContaining("DOMESTIC_ROUTE_KEY 앞뒤").hasMessageNotContaining(KEY);
        assertThatThrownBy(() -> DomesticRouteConfig.validate(new DomesticRouteProperties(" https://route.example.com/", KEY)))
                .hasMessageContaining("DOMESTIC_ROUTE_URL 앞뒤").hasMessageNotContaining("route.example.com");
        // 호스트가 없거나 포트가 숫자가 아니면 Jsoup이 주소 전체를 메시지에 넣어 던진다(1차 리뷰 3)
        for (String url : new String[]{"https://", "https://route.example.com:abc/", "https:///path",
                "https://route.example.com:99999999/"}) {
            assertThatThrownBy(() -> DomesticRouteConfig.validate(new DomesticRouteProperties(url, KEY)))
                    .as(url).hasMessageContaining("주소로 읽지 못했습니다").hasMessageNotContaining("route.example.com");
        }
        // 포트 0은 호출마다 연결 실패, 생략·65535는 정상(외부 검증 8)
        assertThatThrownBy(() -> DomesticRouteConfig.validate(new DomesticRouteProperties("https://route.example.com:0/", KEY)))
                .hasMessageContaining("주소로 읽지 못했습니다").hasMessageNotContaining("route.example.com");
        DomesticRouteConfig.validate(new DomesticRouteProperties("https://route.example.com/", KEY));
        DomesticRouteConfig.validate(new DomesticRouteProperties("https://route.example.com:65535/", KEY));
        // 키 중간의 CR·LF는 HTTP 헤더로 보낼 수 없다(외부 검증 8)
        for (String bad : new String[]{"0123456789ab\rcdefghijklmnop", "0123456789ab\ncdefghijklmnop"}) {
            assertThatThrownBy(() -> DomesticRouteConfig.validate(new DomesticRouteProperties("https://route.example.com/", bad)))
                    .hasMessageContaining("제어 문자").hasMessageNotContaining("0123456789ab");
        }
        // 24자 경계(함수 MIN_KEY_LENGTH와 같음)
        DomesticRouteConfig.validate(new DomesticRouteProperties("https://route.example.com/", "x".repeat(24)));
        assertThatThrownBy(() -> DomesticRouteConfig.validate(new DomesticRouteProperties("https://route.example.com/", "x".repeat(23))))
                .hasMessageContaining("24자보다 짧습니다");
    }

    @Test
    void 운영_yaml은_빈_기본값을_남긴다() throws IOException {
        // 빈 기본값이 없으면 env가 없어도 해석 못 한 "${X}"가 글자 그대로 들어가 @NotBlank를 통과한다(ExternalApiKeyValidationTest)
        String yaml = new ClassPathResource("application.yaml").getContentAsString(StandardCharsets.UTF_8);

        assertThat(yaml).contains("url: ${DOMESTIC_ROUTE_URL:}").contains("key: ${DOMESTIC_ROUTE_KEY:}");
    }

    private static Throwable rootOf(Throwable failure, Class<? extends Throwable> type) {
        assertThat(failure).isNotNull();
        Throwable cause = failure;
        while (cause != null && !type.isInstance(cause)) {
            cause = cause.getCause();
        }
        assertThat(cause).isInstanceOf(type);
        return cause;
    }

    private static String messages(Throwable failure) {
        assertThat(failure).isNotNull();
        StringBuilder all = new StringBuilder();
        for (Throwable t = failure; t != null; t = t.getCause()) {
            all.append(t).append('\n');
        }
        return all.toString();
    }
}
