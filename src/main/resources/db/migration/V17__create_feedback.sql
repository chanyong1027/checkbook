-- 사용자가 보낸 의견(결정 notes/decisions/2026-12-02-의견보내기-결정카드.md).
-- 저장 항목은 본문·받은 시각·들어온 버튼뿐이다. IP·UA·화면 경로는 저장하지 않는다(카드 3).
-- 받은 지 1년이 지난 행은 매일 03:15 KST에 앱이 지운다(FeedbackCleaner, 카드 4).
-- content는 500자(코드 포인트 — PostgreSQL VARCHAR의 단위)까지. 앱이 먼저 같은 단위로 거른다.
-- 운영자는 서버 psql로 읽는다(설계 notes/plans/2026-12-04-의견보내기-설계.md "운영자가 의견 읽기").

CREATE TABLE feedback (
    id          BIGSERIAL    PRIMARY KEY,
    content     VARCHAR(500) NOT NULL,
    source      VARCHAR(10)  NOT NULL,
    received_at TIMESTAMPTZ  NOT NULL,
    CONSTRAINT ck_feedback_source CHECK (source IN ('HEADER', 'DETAIL'))
);

-- 하루 상한(오늘 받은 수)과 1년 지난 행 삭제가 함께 쓴다
CREATE INDEX idx_feedback_received_at ON feedback (received_at);
