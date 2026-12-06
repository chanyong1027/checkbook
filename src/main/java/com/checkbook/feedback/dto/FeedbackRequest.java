package com.checkbook.feedback.dto;

/**
 * POST /api/feedback 본문. 검증은 서비스가 한다(Bean Validation을 쓰지 않음 — @Size는 UTF-16으로 세고,
 * 검증 실패 예외 처리기가 없어 500이 된다).
 *
 * @param content 의견 본문(앞뒤 공백을 걷어 500자 이하, 코드 포인트)
 * @param source  들어온 버튼 HEADER·DETAIL
 */
public record FeedbackRequest(String content, String source) {
}
