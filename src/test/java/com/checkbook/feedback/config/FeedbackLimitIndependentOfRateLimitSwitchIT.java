package com.checkbook.feedback.config;

import com.checkbook.feedback.repository.FeedbackRepository;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 부하 측정 프로필(application-loadtest.yaml)은 rate-limit.enabled=false로 검색 IP 한도를 끈다.
 * 의견 IP 상한은 그 스위치를 따르지 않는다 — FeedbackWebConfig를 properties.enabled()로 "정리"하면 이 시험이 잡는다
 */
@SpringBootTest(properties = "rate-limit.enabled=false")
@AutoConfigureMockMvc
@ActiveProfiles("test")
class FeedbackLimitIndependentOfRateLimitSwitchIT {

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private FeedbackRepository repository;

    @Test
    void 검색_한도를_꺼도_의견_IP_상한은_켜져_있다() throws Exception {
        repository.deleteAll();
        String body = "{\"content\":\"합성 의견입니다\",\"source\":\"HEADER\"}";
        for (int i = 0; i < 6; i++) {
            int expected = i < 5 ? 201 : 429;
            mockMvc.perform(post("/api/feedback")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(body)
                            .with(r -> {
                                r.setRemoteAddr("192.0.2.77");
                                return r;
                            }))
                    .andExpect(status().is(expected));
        }
    }
}
