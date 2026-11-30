-- 전자도서관 요청 경로(결정 2026-11-29 전자도서관-서울중계-설계, 앱 연결).
-- 운영 서버에서 닿지 않는 일부 사이트만 국내 요청 경로(AWS Lambda 서울, infra/domestic-route)를 거친다.
-- 기본 DIRECT: 이 마이그레이션만으로는 어느 행도 경로를 거치지 않는다(경유 행은 다음 데이터 마이그레이션에서 정한다)
ALTER TABLE elibrary ADD COLUMN fetch_route VARCHAR(10) NOT NULL DEFAULT 'DIRECT';
ALTER TABLE elibrary ADD CONSTRAINT ck_elibrary_fetch_route CHECK (fetch_route IN ('DIRECT', 'RELAY'));
-- 경로는 교보 검색 경로만 받는다(route.mjs ALLOWED_PATHS) — 다른 업체 행을 RELAY로 두면 늘 경로 실패가 된다
ALTER TABLE elibrary ADD CONSTRAINT ck_elibrary_fetch_route_vendor CHECK (fetch_route = 'DIRECT' OR vendor_type = 'KYOBO');
