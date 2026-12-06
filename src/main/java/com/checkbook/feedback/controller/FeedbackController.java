package com.checkbook.feedback.controller;

import com.checkbook.common.exception.ErrorCode;
import com.checkbook.common.exception.ErrorResponse;
import com.checkbook.feedback.dto.FeedbackRequest;
import com.checkbook.feedback.service.FeedbackService;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.HttpMediaTypeNotSupportedException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/**
 * 의견 보내기(결정 2026-12-02). 로그인 없이 누구나 쓰는 첫 쓰기 경로라 상한이 둘이다 —
 * IP 하루 5건(FeedbackWebConfig의 인터셉터, 본문을 읽기 전에 셈)과 전체 하루 20건(서비스).
 */
@RestController
@RequiredArgsConstructor
public class FeedbackController {

    private final FeedbackService feedbackService;

    // consumes를 두지 않는다. 두면 다른 Content-Type이 처리기를 찾는 단계의 예외가 되어 인터셉터와 아래 처리기를
    // 지나쳐 공통 처리기의 500 + ERROR가 된다. 없으면 본문을 읽을 때 HttpMediaTypeNotSupportedException → 400
    @PostMapping("/api/feedback")
    public ResponseEntity<Void> submit(@RequestBody FeedbackRequest request) {
        feedbackService.submit(request.content(), request.source());
        return ResponseEntity.status(HttpStatus.CREATED).build();
    }

    /**
     * 본문을 읽지 못한 요청(깨진 JSON, 본문 없음, JSON이 아닌 형식)은 형식 오류와 같은 400이다.
     * 이 서비스의 첫 POST라 공통 처리기에는 이 예외들이 없어 그대로 두면 500이 된다 — 다른 경로를 건드리지 않게 여기서만 받는다
     */
    @ExceptionHandler({HttpMessageNotReadableException.class, HttpMediaTypeNotSupportedException.class})
    public ResponseEntity<ErrorResponse> handleUnreadable(Exception exception) {
        feedbackService.countUnreadable();
        return ResponseEntity.badRequest().body(ErrorResponse.of(ErrorCode.FEEDBACK_REJECTED));
    }
}
