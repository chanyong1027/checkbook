package com.checkbook.common.config;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration
public class WebConfig implements WebMvcConfigurer {

    @Value("${cors.allowed-origins:http://localhost:3000}")
    private String allowedOrigins;

    @Override
    public void addCorsMappings(CorsRegistry registry) {
        // 의견 보내기만 POST를 받는다. 먼저 등록한 매핑이 이기므로 /api/**보다 앞에 둔다. 운영은 같은 출처라 CORS를 거치지 않지만,
        // 개발(vite 프록시 changeOrigin)은 Host만 바뀌어 교차 출처로 판정되고 GET만 허락하면 403이 된다(PR ① 리뷰)
        registry.addMapping("/api/feedback")
                .allowedOrigins(parseAllowedOrigins())
                .allowedMethods("POST");
        registry.addMapping("/api/**")
                .allowedOrigins(parseAllowedOrigins())
                .allowedMethods("GET");
    }

    private String[] parseAllowedOrigins() {
        return allowedOrigins == null || allowedOrigins.isBlank()
                ? new String[]{"http://localhost:3000"}
                : allowedOrigins.split("\\s*,\\s*");
    }
}
