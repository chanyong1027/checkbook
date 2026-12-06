package com.checkbook.feedback.controller;

import com.checkbook.feedback.repository.FeedbackRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.ActiveProfiles;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * 깨진 multipart 본문(외부 검증 2번). Spring의 multipart 처리가 켜져 있으면 DispatcherServlet이 처리기를 찾기 전에
 * 본문을 나누다 실패해 의견 컨트롤러의 400 처리기에 못 닿고 500 + ERROR 로그(Slack 알림)가 된다.
 * MockMvc는 본문을 실제로 나누지 않아 재현되지 않는다 — 내장 Tomcat으로 보낸다. 본문은 합성이다.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
class FeedbackMultipartIT {

    @LocalServerPort
    private int port;

    @Autowired
    private FeedbackRepository repository;

    private final HttpClient client = HttpClient.newHttpClient();

    @BeforeEach
    void setUp() {
        repository.deleteAll();
    }

    static Stream<Arguments> brokenMultipart() {
        return Stream.of(
                // 구분 문자열 없음
                Arguments.of("multipart/form-data", "x"),
                // 본문이 중간에 잘림
                Arguments.of("multipart/form-data; boundary=xyz",
                        "--xyz\r\nContent-Disposition: form-data; name=\"content\"\r\n\r\n합성"));
    }

    @ParameterizedTest
    @MethodSource("brokenMultipart")
    void 깨진_multipart는_500이_아니라_400이고_저장하지_않는다(String contentType, String body) throws Exception {
        HttpResponse<String> response = client.send(HttpRequest.newBuilder(URI.create("http://localhost:" + port + "/api/feedback"))
                        .header("Content-Type", contentType)
                        .POST(HttpRequest.BodyPublishers.ofString(body))
                        .build(),
                HttpResponse.BodyHandlers.ofString());

        assertThat(response.statusCode()).isEqualTo(400);
        assertThat(response.body()).contains("FEEDBACK_REJECTED");
        assertThat(repository.count()).isZero();
    }
}
