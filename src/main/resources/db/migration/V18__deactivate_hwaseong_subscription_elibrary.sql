-- 화성시립도서관(구독) 교보 구독형 사이트를 닫는다 (2026-12-07 확인)
-- 사이트가 첫 요청을 없는 주소(https://hscitylib.dkyobobook.co.kr1/)로 보내고 https로 바로 가면 400을 준다.
-- 앱 로그 14일(11-23~12-07): 검색 17번 모두 UnknownHostException(...co.kr1)으로 실패. 화성시 전자책 안내 페이지는
-- 구독형 뷰어를 '부커스'로 적고 있어 구독형 업체가 교보에서 바뀐 것으로 본다(2020 도입 때는 교보 앱).
-- 같은 교보 구독 행 가운데 그 14일에 검색된 다른 6곳은 실패가 없었다. 일반 화성시립도서관(id 682, 서울 중계)은 그대로 둔다.
-- 목록 행은 시드 SQL을 손으로 넣은 것이라 새 DB에는 이 행이 없다 — 그때는 아무것도 바꾸지 않는다.
-- 운영 DB의 지금 값(12-07 확인: id·주소·상태)과 같을 때만 바꾼다. 그 사이 손으로 고친 행은 건드리지 않는다.
UPDATE elibrary
SET status = 'INACTIVE',
    updated_at = CURRENT_TIMESTAMP
WHERE id = 683
  AND base_url = 'http://hscitylib.dkyobobook.co.kr'
  AND status = 'ACTIVE';
