package com.checkbook.feedback.domain;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Index;
import jakarta.persistence.Table;
import lombok.AccessLevel;
import lombok.Getter;
import lombok.NoArgsConstructor;

import java.time.Instant;

/**
 * 사용자가 보낸 의견(V17). 저장 항목은 본문·받은 시각·들어온 버튼뿐이다 — IP·UA·화면 경로는 두지 않는다(결정 2026-12-02 카드 3).
 * 1년 지나면 {@link com.checkbook.feedback.service.FeedbackCleaner}가 지운다.
 */
@Getter
@NoArgsConstructor(access = AccessLevel.PROTECTED)
@Entity
@Table(name = "feedback", indexes = @Index(name = "idx_feedback_received_at", columnList = "received_at"))
public class Feedback {

    public static final int MAX_LENGTH = 500;

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "content", nullable = false, length = MAX_LENGTH)
    private String content;

    @Enumerated(EnumType.STRING)
    @Column(name = "source", nullable = false, length = 10)
    private FeedbackSource source;

    @Column(name = "received_at", nullable = false)
    private Instant receivedAt;

    public Feedback(String content, FeedbackSource source, Instant receivedAt) {
        this.content = content;
        this.source = source;
        this.receivedAt = receivedAt;
    }
}
