package com.checkbook.feedback.service;

import com.checkbook.common.exception.BusinessException;
import com.checkbook.common.exception.ErrorCode;
import com.checkbook.feedback.config.FeedbackProperties;
import com.checkbook.feedback.domain.Feedback;
import com.checkbook.feedback.domain.FeedbackSource;
import com.checkbook.feedback.repository.FeedbackRepository;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;

/**
 * 의견 받기(결정 2026-12-02). IP 하루 상한은 컨트롤러 앞 인터셉터가 먼저 센다(FeedbackWebConfig).
 * 여기서는 형식 → 전체 하루 상한 → 저장 순서로 본다. 형식 오류는 원인을 가르지 않는 같은 400이다.
 * 숨은 칸(honeypot)은 두지 않는다 — 폼이 자바스크립트로 그려지고 JSON·같은 출처만 받아 단순 폼 봇은 이미 못 오고,
 * 남는 봇은 display:none 칸을 건너뛴다(결정 문서 "구현 중 바뀐 것" 2026-12-05). 도배는 IP·전체 상한이 막는다.
 *
 * <p>지표: feedback.received(저장) → Grafana "새 의견" 알림, feedback.rejected{reason}(거절 이유별).
 * 본문은 로그·지표 어디에도 남기지 않는다.
 */
@Service
public class FeedbackService {

    private static final ZoneId KST = ZoneId.of("Asia/Seoul");
    // 공백을 걷기 전 원문 길이 상한(UTF-16). 화면은 걷은 글(최대 500자 = 1,000 UTF-16)을 보낸다. 큰 본문을 끝까지 훑지 않게 먼저 자른다
    static final int MAX_RAW_LENGTH = 2_000;
    static final String[] REJECT_REASONS = {"client_limit", "global_limit", "invalid"};

    private final FeedbackRepository repository;
    private final FeedbackProperties properties;
    private final Clock clock;
    private final Counter received;
    private final Counter invalid;
    private final Counter globalLimit;

    @Autowired
    public FeedbackService(FeedbackRepository repository, MeterRegistry meterRegistry, FeedbackProperties properties) {
        this(repository, meterRegistry, properties, Clock.systemUTC());
    }

    FeedbackService(FeedbackRepository repository, MeterRegistry meterRegistry, FeedbackProperties properties, Clock clock) {
        this.repository = repository;
        this.properties = properties;
        this.clock = clock;
        // 기동 때 0으로 만든다 — 의견이 0건이어도 시리즈가 있어야 알림 규칙의 '지표 사라짐' 감시가 이름 바뀜을 잡는다.
        // client_limit은 인터셉터가 같은 이름·태그로 받아 올린다
        this.received = Counter.builder("feedback.received")
                .description("저장한 의견 수")
                .register(meterRegistry);
        for (String reason : REJECT_REASONS) {
            rejectedCounter(meterRegistry, reason);
        }
        this.invalid = rejectedCounter(meterRegistry, "invalid");
        this.globalLimit = rejectedCounter(meterRegistry, "global_limit");
    }

    public static Counter rejectedCounter(MeterRegistry meterRegistry, String reason) {
        return Counter.builder("feedback.rejected")
                .description("거절한 의견 요청 수(이유별): client_limit IP 하루 상한, global_limit 전체 하루 상한, invalid 형식 오류")
                .tag("reason", reason)
                .register(meterRegistry);
    }

    /**
     * 의견 하나를 받는다. 거절이면 {@link BusinessException}(FEEDBACK_REJECTED 400, FEEDBACK_CLOSED_TODAY 503).
     * 검사는 잠금 밖에서 한다 — 잠금 안에서 느린 일을 하면 다른 사람의 의견 요청이 그 앞에 줄을 선다(PR ① 리뷰 2회차).
     */
    public void submit(String content, String source) {
        String raw = content == null ? "" : content;
        String text = raw.length() > MAX_RAW_LENGTH ? "" : trimLikeBrowser(raw);
        FeedbackSource button = parseSource(source);
        if (text.isEmpty()
                // 화면·PostgreSQL VARCHAR와 같은 단위(코드 포인트)로 센다. String.length()는 이모지를 2자로 센다
                || text.codePointCount(0, text.length()) > Feedback.MAX_LENGTH
                // PostgreSQL은 텍스트에 NUL을 받지 않는다 — 저장 단계의 500 대신 여기서 거른다
                || text.indexOf('\u0000') >= 0
                || button == null) {
            invalid.increment();
            throw new BusinessException(ErrorCode.FEEDBACK_REJECTED);
        }
        saveWithinDailyLimit(text, button);
    }

    /**
     * 오늘 건수를 세고 저장하기까지를 한 칸(프로세스) 안에서 차례로 한다 — 두 요청이 같이 19를 보고 21건이 되지 않게.
     * 트랜잭션을 걸지 않는다. 걸면 잠금이 풀린 뒤에 커밋되어 다음 요청이 아직 커밋 전인 행을 못 센다(설계 리뷰 2).
     * 건수 조회와 저장이 각자 자동 커밋으로 잠금 안에서 끝난다. 블루·그린 전환 몇 초 동안 두 칸이 겹치면 한두 건 넘을 수 있다(감수).
     * DB가 멈추면 잠금 앞에 요청이 줄을 선다(하루 20건 경로라 감수).
     */
    private synchronized void saveWithinDailyLimit(String text, FeedbackSource button) {
        Instant now = clock.instant();
        Instant startOfToday = now.atZone(KST).toLocalDate().atStartOfDay(KST).toInstant();
        if (repository.countByReceivedAtGreaterThanEqual(startOfToday) >= properties.globalDailyLimit()) {
            globalLimit.increment();
            throw new BusinessException(ErrorCode.FEEDBACK_CLOSED_TODAY);
        }
        repository.save(new Feedback(text, button, now));
        received.increment();
    }

    /**
     * 화면(JS String.prototype.trim)과 같은 문자를 양 끝에서 걷는다: 탭·줄바꿈(U+0009~000D), 유니코드 공백 분류
     * Zs(스페이스·NBSP·전각 공백 등)·Zl·Zp(U+2028·2029), BOM(U+FEFF). Java strip()은 NBSP를 남겨 화면과 글자 수가 어긋난다.
     * 정규식을 쓰지 않는다 — 가운데 긴 공백 덩어리에서 길이의 제곱으로 느려진다(PR ① 리뷰 2회차). 이 반복은 한 번씩만 훑는다
     */
    static String trimLikeBrowser(String s) {
        int start = 0;
        int end = s.length();
        while (start < end && isBrowserTrimSpace(s.charAt(start))) {
            start++;
        }
        while (end > start && isBrowserTrimSpace(s.charAt(end - 1))) {
            end--;
        }
        return s.substring(start, end);
    }

    private static boolean isBrowserTrimSpace(char c) {
        if ((c >= 0x09 && c <= 0x0D) || c == '\uFEFF') {
            return true;
        }
        int type = Character.getType(c);
        return type == Character.SPACE_SEPARATOR || type == Character.LINE_SEPARATOR
                || type == Character.PARAGRAPH_SEPARATOR;
    }

    /** 본문을 읽지 못한 요청(깨진 JSON·JSON이 아닌 형식). 컨트롤러가 400으로 답하며 부른다 */
    public void countUnreadable() {
        invalid.increment();
    }

    private static FeedbackSource parseSource(String source) {
        if (source == null) {
            return null;
        }
        for (FeedbackSource candidate : FeedbackSource.values()) {
            if (candidate.name().equals(source)) {
                return candidate;
            }
        }
        return null;
    }
}
