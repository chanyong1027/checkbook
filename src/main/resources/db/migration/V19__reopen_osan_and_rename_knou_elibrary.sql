-- 사용자 의견(feedback id 4, 2026-12-11)으로 고치는 전자도서관 두 곳 (2026-12-12 확인)
-- 목록 행은 시드 SQL을 손으로 넣은 것이라 새 DB에는 이 행들이 없다 — 그때는 아무것도 바꾸지 않는다.
-- 각 UPDATE는 운영 DB의 지금 값(11-28 조사 기록: id·주소·상태·robots_disallowed, 이름은 12-11 화면)과 같을 때만 바꾼다.

-- 1. 오산시중앙도서관을 다시 연다.
-- 10-20·11-28 조사 때 옛 주소가 한국·오사카 모두 응답 없음(timeout)이라 DEAD였다. 12-12에는 오산시 도서관 누리집의
-- 전자책 메뉴가 https 주소의 교보 새 플랫폼(/elibrary-front)을 가리키고, 운영 서버·국내 모두 검색 주소가 200이다.
-- robots.txt는 없다(404). 주소를 https로 바꿔 http → https 리다이렉트 한 번을 줄인다(검색은 /elibrary-front 갈래로 닿는다).
-- 새 주소를 이미 다른 행이 쓰고 있으면 건너뛴다(base_url은 유일해야 하고, 실패하면 배포가 멈춘다)
UPDATE elibrary SET base_url = 'https://elib.osanlibrary.go.kr', status = 'ACTIVE', updated_at = CURRENT_TIMESTAMP
WHERE id = 608 AND base_url = 'http://elib.osanlibrary.go.kr' AND status = 'DEAD' AND robots_disallowed = FALSE
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://elib.osanlibrary.go.kr');

-- 2. 방송통신대학교의 정식 이름은 한국방송통신대학교다(교보 기관 목록에서 온 이름). 상태와 주소는 그대로다
UPDATE elibrary SET name = '한국방송통신대학교', updated_at = CURRENT_TIMESTAMP WHERE id = 1779 AND name = '방송통신대학교';
