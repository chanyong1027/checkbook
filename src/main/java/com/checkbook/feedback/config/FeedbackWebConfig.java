package com.checkbook.feedback.config;

import com.checkbook.common.exception.ErrorCode;
import com.checkbook.common.ratelimit.ClientDailyLimitInterceptor;
import com.checkbook.feedback.service.FeedbackService;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import java.time.Clock;

/**
 * 의견 보내기의 IP 하루 상한. 검색과 같은 인터셉터 클래스의 두 번째 객체를 /api/feedback에만 붙인다(설계 2026-12-04).
 *
 * <p>빈으로 만들지 않는다 — 같은 타입 빈이 둘이면 RateLimitWebConfig의 ObjectProvider가 기동에 실패하고,
 * 그것을 getIfUnique로 "고치면" 운영에서 검색 제한이 조용히 빠진다.
 * 의견 쪽은 rate-limit.enabled(부하 측정 때 끄는 스위치)를 따르지 않고 늘 켠다.
 */
@Configuration
@EnableConfigurationProperties(FeedbackProperties.class)
public class FeedbackWebConfig implements WebMvcConfigurer {

    private final FeedbackProperties properties;
    // @WebMvcTest 슬라이스에는 지표 레지스트리가 없을 수 있다 — 그때는 버리는 레지스트리로
    private final ObjectProvider<MeterRegistry> meterRegistry;

    public FeedbackWebConfig(FeedbackProperties properties, ObjectProvider<MeterRegistry> meterRegistry) {
        this.properties = properties;
        this.meterRegistry = meterRegistry;
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        MeterRegistry meters = meterRegistry.getIfAvailable(SimpleMeterRegistry::new);
        ClientDailyLimitInterceptor interceptor = new ClientDailyLimitInterceptor(
                "의견 보내기", true, properties.clientDailyLimit(), properties.maxTrackedClients(),
                FeedbackService.rejectedCounter(meters, "client_limit"),
                meters.counter("feedback.client.overflow"),
                ErrorCode.FEEDBACK_DAILY_LIMIT_EXCEEDED, Clock.systemUTC());
        registry.addInterceptor(interceptor).addPathPatterns("/api/feedback");
    }
}
