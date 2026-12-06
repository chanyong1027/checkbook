package com.checkbook.feedback.domain;

/** 의견을 보낸 버튼. 화면 경로·책은 저장하지 않고 어느 입구였는지만 남긴다(결정 2026-12-02 카드 3) */
public enum FeedbackSource {
    /** 헤더의 "의견" 버튼(모든 화면) */
    HEADER,
    /** 책 상세 화면 맨 끝의 "의견 보내기" */
    DETAIL
}
