package com.checkbook.feedback.controller;

import com.checkbook.feedback.domain.Feedback;
import com.checkbook.feedback.domain.FeedbackSource;
import com.checkbook.feedback.repository.FeedbackRepository;
import com.checkbook.feedback.service.FeedbackService;
import io.micrometer.core.instrument.MeterRegistry;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.aop.support.AopUtils;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.options;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * POST /api/feedback 응답 의미(결정 2026-12-02 확정 요약 표). 상한은 application.yaml 값(IP 5, 전체 20) 그대로다.
 * IP 카운터는 컨텍스트에 하나라 시험마다 다른 IP를 쓴다. 본문은 모두 합성 문장이다.
 */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class FeedbackControllerIT {

    private static final AtomicInteger NEXT_IP = new AtomicInteger(1);
    private static final String VALID = "{\"content\":\"합성 의견입니다\",\"source\":\"HEADER\"}";

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private FeedbackRepository repository;

    @Autowired
    private MeterRegistry meterRegistry;

    @Autowired
    private FeedbackService feedbackService;

    private String ip;

    @BeforeEach
    void setUp() {
        repository.deleteAll();
        ip = "198.51.100." + NEXT_IP.getAndIncrement();
    }

    private MockHttpServletRequestBuilder request(String body) {
        return post("/api/feedback")
                .contentType(MediaType.APPLICATION_JSON)
                .content(body)
                .with(r -> {
                    r.setRemoteAddr(ip);
                    return r;
                });
    }

    private ResultActions send(String body) throws Exception {
        return mockMvc.perform(request(body));
    }

    private double rejected(String reason) {
        return meterRegistry.counter("feedback.rejected", "reason", reason).count();
    }

    @Test
    void 운영처럼_X_Forwarded_For로_온_IPv6는_같은_64비트_접두를_한_사용자로_센다() throws Exception {
        // 운영 앱이 보는 IP는 Nginx가 넣은 X-Forwarded-For다. Spring 7의 ForwardedHeaderFilter는 IPv6를 [..]로 감싸
        // getRemoteAddr()로 돌려준다(spring-framework#34253) — 대괄호를 못 알아보면 주소마다 따로 몫을 받는다(외부 검증 1번)
        for (int i = 1; i <= 5; i++) {
            mockMvc.perform(request(VALID).header("X-Forwarded-For", "2001:db8:1:2::" + i))
                    .andExpect(status().isCreated());
        }

        mockMvc.perform(request(VALID).header("X-Forwarded-For", "2001:db8:1:2:ffff::9"))
                .andExpect(status().isTooManyRequests())
                .andExpect(header().exists("Retry-After"))
                .andExpect(jsonPath("$.code").value("FEEDBACK_DAILY_LIMIT_EXCEEDED"));
        mockMvc.perform(request(VALID).header("X-Forwarded-For", "2001:db8:1:3::1"))
                .andExpect(status().isCreated());
    }

    @Test
    void 정상이면_201이고_본문이_없고_저장된다() throws Exception {
        double before = meterRegistry.counter("feedback.received").count();

        send("{\"content\":\"합성 의견입니다\",\"source\":\"DETAIL\"}")
                .andExpect(status().isCreated())
                .andExpect(content().string(""));

        assertThat(repository.findAll()).singleElement().satisfies(f -> {
            assertThat(f.getContent()).isEqualTo("합성 의견입니다");
            assertThat(f.getSource()).isEqualTo(FeedbackSource.DETAIL);
        });
        assertThat(meterRegistry.counter("feedback.received").count()).isEqualTo(before + 1);
    }

    @Test
    void 같은_IP의_6번째는_429와_Retry_After() throws Exception {
        for (int i = 0; i < 5; i++) {
            send(VALID).andExpect(status().isCreated());
        }
        double before = rejected("client_limit");

        send(VALID)
                .andExpect(status().isTooManyRequests())
                .andExpect(header().exists("Retry-After"))
                .andExpect(jsonPath("$.code").value("FEEDBACK_DAILY_LIMIT_EXCEEDED"));

        assertThat(repository.count()).isEqualTo(5);
        assertThat(rejected("client_limit")).isEqualTo(before + 1);
    }

    @Test
    void 깨진_JSON_5번_뒤_정상_본문_6번째() throws Exception {
        String broken = "{\"content\":";

        // 깨진 요청도 본문을 읽기 전에 IP 몫을 쓴다
        for (int i = 0; i < 5; i++) {
            send(broken).andExpect(status().isBadRequest());
        }

        // 몫을 다 쓴 IP는 정상 요청도 429
        send(VALID).andExpect(status().isTooManyRequests())
                   .andExpect(jsonPath("$.code").value("FEEDBACK_DAILY_LIMIT_EXCEEDED"));

        assertThat(repository.count()).isEqualTo(0);
    }

    @Test
    void 오늘_20건이_찼으면_다른_IP도_503() throws Exception {
        for (int i = 0; i < 20; i++) {
            repository.save(new Feedback("합성 의견 " + i, FeedbackSource.HEADER, Instant.now()));
        }

        send(VALID)
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.code").value("FEEDBACK_CLOSED_TODAY"));

        assertThat(repository.count()).isEqualTo(20);
    }

    @Test
    void 깨진_JSON은_500이_아니라_400() throws Exception {
        double before = rejected("invalid");

        send("{\"content\":").andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("FEEDBACK_REJECTED"));
        assertThat(rejected("invalid")).isEqualTo(before + 1);
    }

    @Test
    void 본문이_없거나_빈_객체면_400() throws Exception {
        send("").andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("FEEDBACK_REJECTED"));
        send("{}").andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("FEEDBACK_REJECTED"));
        send("null").andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("FEEDBACK_REJECTED"));
        send("{\"content\":{\"x\":1},\"source\":\"HEADER\"}").andExpect(status().isBadRequest());

        assertThat(repository.count()).isZero();
    }

    @Test
    void JSON이_아닌_Content_Type은_400() throws Exception {
        // 출처 없는 요청(스크립트·도구)의 형식 방어. 남의 사이트가 방문자 브라우저로 보내는 요청은 CORS가 먼저 403으로 끊는다
        mockMvc.perform(post("/api/feedback")
                        .contentType(MediaType.TEXT_PLAIN)
                        .content(VALID)
                        .with(r -> {
                            r.setRemoteAddr(ip);
                            return r;
                        }))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("FEEDBACK_REJECTED"));

        assertThat(repository.count()).isZero();
    }

    @Test
    void 운영처럼_Nginx_전달_헤더가_있으면_같은_출처라_201() throws Exception {
        // 브라우저는 같은 출처 POST에도 Origin을 붙인다. 앱은 X-Forwarded-*로 자기 주소를 https://checkbook.site로 본다
        // (forward-headers-strategy: framework, deploy/nginx/proxy-app.conf). 지금까지 GET만 있어 이 판정이 결과를 가른 적이 없었다
        mockMvc.perform(request(VALID)
                        .header("Origin", "https://checkbook.site")
                        .header("Host", "checkbook.site")
                        .header("X-Forwarded-Proto", "https")
                        .header("X-Forwarded-Host", "checkbook.site")
                        .header("X-Forwarded-Port", "443"))
                .andExpect(status().isCreated());
    }

    @Test
    void 개발_프록시처럼_Host만_바뀐_허용_출처도_201() throws Exception {
        // vite 프록시(changeOrigin)는 Host만 localhost:8080으로 바꾸고 Origin은 localhost:3000으로 남긴다 → 교차 출처 요청
        mockMvc.perform(request(VALID)
                        .header("Origin", "http://localhost:3000")
                        .header("Host", "localhost:8080"))
                .andExpect(status().isCreated());
    }

    @Test
    void 허용하지_않은_출처는_403이고_저장하지_않는다() throws Exception {
        double before = rejected("client_limit");

        for (int i = 0; i < 5; i++) {
            mockMvc.perform(request(VALID).header("Origin", "https://evil.example"))
                    .andExpect(status().isForbidden());
        }
        assertThat(repository.count()).isZero();

        // CORS가 의견 인터셉터보다 먼저 끊어 IP 몫을 쓰지 않는다 — 남의 사이트가 방문자 몫을 깎을 수 없다
        send(VALID).andExpect(status().isCreated());
        assertThat(rejected("client_limit")).isEqualTo(before);
    }

    @Test
    void 허용_출처의_사전_요청은_IP_몫을_쓰지_않는다() throws Exception {
        // 교차 출처 배포(VITE_API_BASE_URL)면 POST마다 OPTIONS가 앞선다. 그것까지 세면 몫이 반으로 줄고,
        // 6번째 사전 요청이 429면 화면은 '오늘은 더 보낼 수 없어요' 대신 네트워크 오류를 본다
        for (int i = 0; i < 6; i++) {
            mockMvc.perform(options("/api/feedback")
                            .header("Origin", "http://localhost:3000")
                            .header("Host", "localhost:8080")
                            .header("Access-Control-Request-Method", "POST")
                            .header("Access-Control-Request-Headers", "content-type")
                            .with(r -> {
                                r.setRemoteAddr(ip);
                                return r;
                            }))
                    .andExpect(status().isOk());
        }
        send(VALID).andExpect(status().isCreated());
    }

    @Test
    void 길이_초과는_400() throws Exception {
        send("{\"content\":\"" + "가".repeat(501) + "\",\"source\":\"HEADER\"}")
                .andExpect(status().isBadRequest());
        send("{\"content\":\"" + "가".repeat(500) + "\",\"source\":\"HEADER\"}")
                .andExpect(status().isCreated());
    }

    @Test
    void 의견_인터셉터는_정확한_경로에만_붙는다() throws Exception {
        // 하위 경로는 처리기가 없어 404이고, 한도를 다 쓴 IP라도 429가 아니다
        for (int i = 0; i < 5; i++) {
            send(VALID).andExpect(status().isCreated());
        }
        double before = rejected("client_limit");
        mockMvc.perform(post("/api/feedback/x").with(r -> {
            r.setRemoteAddr(ip);
            return r;
        })).andExpect(status().isNotFound());
        assertThat(rejected("client_limit")).isEqualTo(before);
    }

    @Test
    void 서비스는_프록시가_아니고_트랜잭션이_없다() throws Exception {
        // submit의 synchronized는 건수 조회와 저장이 각자 커밋까지 잠금 안에서 끝난다는 전제에 기댄다.
        // @Transactional이 붙으면 잠금이 풀린 뒤 커밋되어 21건이 들어갈 수 있다 — 그 회귀는 동시 시험으로는 확률적으로만 잡힌다
        assertThat(AopUtils.isAopProxy(feedbackService)).isFalse();
        assertThat(FeedbackService.class.isAnnotationPresent(Transactional.class)).isFalse();
        assertThat(FeedbackService.class.getMethod("submit", String.class, String.class)
                .isAnnotationPresent(Transactional.class)).isFalse();
    }
}
