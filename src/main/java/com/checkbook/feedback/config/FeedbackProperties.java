package com.checkbook.feedback.config;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

/**
 * 의견 보내기 상한(결정 2026-12-02 카드 2 — 사용자가 정한 값). 값이 빠져도 결정 값으로 뜨게 기본값을 둔다.
 *
 * @param clientDailyLimit  IP(IPv6는 /64) 하나가 하루에 보낼 수 있는 요청 수. 형식 오류로 거절된 요청도 센다(본문을 읽기 전에 센다)
 * @param maxTrackedClients 하루에 추적하는 IP 수 상한(메모리 보호). 넘으면 새 IP는 세지 않고 전체 상한이 막는다
 * @param globalDailyLimit  하루(KST)에 저장하는 의견 수. 닿으면 그날은 누구의 의견도 받지 않는다(503)
 */
@ConfigurationProperties(prefix = "feedback")
public record FeedbackProperties(
        @DefaultValue("5") int clientDailyLimit,
        @DefaultValue("100000") int maxTrackedClients,
        @DefaultValue("20") int globalDailyLimit
) {
}
