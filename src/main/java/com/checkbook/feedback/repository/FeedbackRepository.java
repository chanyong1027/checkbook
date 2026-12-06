package com.checkbook.feedback.repository;

import com.checkbook.feedback.domain.Feedback;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;

public interface FeedbackRepository extends JpaRepository<Feedback, Long> {

    /** 그 시각 이후 받은 의견 수(전체 하루 상한). received_at 색인을 쓴다 */
    long countByReceivedAtGreaterThanEqual(Instant since);

    /** 그 시각 전에 받은 의견을 한 문장으로 지운다(행마다 읽어 지우는 파생 삭제를 쓰지 않음) */
    @Transactional
    @Modifying
    @Query("DELETE FROM Feedback f WHERE f.receivedAt < :cutoff")
    int deleteReceivedBefore(@Param("cutoff") Instant cutoff);
}
