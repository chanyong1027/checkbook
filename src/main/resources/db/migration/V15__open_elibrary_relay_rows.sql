-- 운영 서버에서 닿지 않아 숨겨 둔 교보 전자도서관 33곳을 국내 요청 경로(RELAY)로 다시 연다
-- (결정 2026-11-29 전자도서관-서울중계-설계 카드 4: 11-29 서울 함수 시험에서 검색 화면이 열린 33곳. 안 열린 5곳 553·619·1729·1794·1912는 숨긴 채 둔다)
-- 목록 행은 시드 SQL을 손으로 넣은 것이라 새 DB에는 이 행들이 없다 — 그때는 아무것도 바꾸지 않는다.
-- 각 UPDATE는 운영 DB의 지금 값(12-01 확인: id·주소·상태·robots_disallowed·업체·경로)과 같을 때만 바꾼다. 그 사이 손으로 고친 행은 건드리지 않는다.
-- 주소는 서울에서 검색이 끝난 최종 출처로 고친다 — 경로 함수는 리다이렉트를 따라가지 않고, 허용 목록(infra/domestic-route/allowed-origins.txt)의
-- 출처와 DB 주소가 다르면 그 행은 경로 실패(not_allowed)가 된다. 두 목록이 같은지는 ElibraryRelayOpenMigrationV15Test가 본다.
-- robots: 새 출처의 robots.txt는 1792만 있고(허용) 나머지는 없다(11-29). 앱이 경로로 다시 받아 확인하므로 지금 값(false)을 그대로 둔다.
-- 되돌리기: 다음 마이그레이션(또는 psql)으로 해당 행을 INACTIVE로 내린다.

-- 1. 주소가 그대로인 10곳(이미 최종 출처)
UPDATE elibrary
SET status = 'ACTIVE',
    fetch_route = 'RELAY',
    updated_at = CURRENT_TIMESTAMP
WHERE robots_disallowed = FALSE
  AND vendor_type = 'KYOBO'
  AND fetch_route = 'DIRECT'
  AND (id, base_url, status) IN (
      (39, 'http://sbsebook.sbs.co.kr:7777', 'INACTIVE'),
      (483, 'https://elib.gyeongnam.go.kr:8114', 'INACTIVE'),
      (523, 'https://elib.gyeongnam.go.kr:8115', 'INACTIVE'),
      (528, 'https://elib.gyeongnam.go.kr:8126', 'INACTIVE'),
      (551, 'https://elib.gyeongnam.go.kr:8124', 'INACTIVE'),
      (591, 'https://elib.gyeongnam.go.kr:8116', 'INACTIVE'),
      (605, 'https://elib.gyeongnam.go.kr:8125', 'INACTIVE'),
      (658, 'https://elib.gyeongnam.go.kr:8122', 'INACTIVE'),
      (670, 'https://elib.gyeongnam.go.kr:8123', 'INACTIVE'),
      (1885, 'http://julisebook.joongbu.ac.kr:8089', 'INACTIVE')
  );

-- 2. 옛 주소가 같은 호스트의 https로 리다이렉트되는 22곳과 새 도메인으로 옮긴 502 — 주소를 최종 출처로 바꾸고 연다.
-- 새 주소를 이미 다른 행이 쓰고 있으면 그 행은 건너뛴다(base_url은 유일해야 하고, 실패하면 배포가 멈춘다)
UPDATE elibrary SET base_url = 'https://ebk.gwangsan.go.kr', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 496 AND base_url = 'http://ebk.gwangsan.go.kr' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebk.gwangsan.go.kr');
UPDATE elibrary SET base_url = 'https://gjebook.jeonnam-gwangju.go.kr:444', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 502 AND base_url = 'http://ebook.gwangju.go.kr:88' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://gjebook.jeonnam-gwangju.go.kr:444');
UPDATE elibrary SET base_url = 'https://lib.gjcity.go.kr:444', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 505 AND base_url = 'http://lib.gjcity.go.kr:8081' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://lib.gjcity.go.kr:444');
UPDATE elibrary SET base_url = 'https://ebook.gunsan.go.kr:446', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 515 AND base_url = 'http://ebook.gunsan.go.kr:8001' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.gunsan.go.kr:446');
UPDATE elibrary SET base_url = 'https://ebook.dongjak.go.kr', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 539 AND base_url = 'http://ebook.dongjak.go.kr' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.dongjak.go.kr');
UPDATE elibrary SET base_url = 'https://ebook.bcl.go.kr:444', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 559 AND base_url = 'http://ebook.bcl.go.kr:8080' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.bcl.go.kr:444');
UPDATE elibrary SET base_url = 'https://ebook.issl.go.kr', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 569 AND base_url = 'http://ebook.issl.go.kr:8080' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.issl.go.kr');
UPDATE elibrary SET base_url = 'https://elibrary.sblib.seoul.kr', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 574 AND base_url = 'http://elibrary.sblib.seoul.kr' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://elibrary.sblib.seoul.kr');
UPDATE elibrary SET base_url = 'https://ebook.splib.or.kr:446', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 578 AND base_url = 'http://ebook.splib.or.kr:8090' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.splib.or.kr:446');
UPDATE elibrary SET base_url = 'https://yslibeb.yeosu.go.kr', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 596 AND base_url = 'http://yslibeb.yeosu.go.kr:88' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://yslibeb.yeosu.go.kr');
UPDATE elibrary SET base_url = 'https://ebook.ydplib.or.kr:446', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 597 AND base_url = 'http://ebook.ydplib.or.kr:9940' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.ydplib.or.kr:446');
UPDATE elibrary SET base_url = 'https://ebook.yeongdo.go.kr:444', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 604 AND base_url = 'http://ebook.yeongdo.go.kr:88' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.yeongdo.go.kr:444');
UPDATE elibrary SET base_url = 'https://ebook.jeonju.go.kr:8445', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 642 AND base_url = 'http://ebook.jeonju.go.kr:88' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.jeonju.go.kr:8445');
UPDATE elibrary SET base_url = 'https://ebook.jeongeup.go.kr:444', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 643 AND base_url = 'http://ebook.jeongeup.go.kr:88' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.jeongeup.go.kr:444');
UPDATE elibrary SET base_url = 'https://ebook.ptlib.go.kr', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 672 AND base_url = 'http://ebook.ptlib.go.kr' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.ptlib.go.kr');
UPDATE elibrary SET base_url = 'https://ebook.hscitylib.or.kr', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 682 AND base_url = 'http://ebook.hscitylib.or.kr' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.hscitylib.or.kr');
UPDATE elibrary SET base_url = 'https://ebook.gachon.ac.kr:446', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 1673 AND base_url = 'http://ebook.gachon.ac.kr:8080' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.gachon.ac.kr:446');
UPDATE elibrary SET base_url = 'https://ebook.kangwon.ac.kr', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 1682 AND base_url = 'http://ebook.kangwon.ac.kr' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.kangwon.ac.kr');
UPDATE elibrary SET base_url = 'https://ebook.dju.ac.kr', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 1754 AND base_url = 'http://ebook.dju.ac.kr' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.dju.ac.kr');
UPDATE elibrary SET base_url = 'https://ebook.bc.ac.kr', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 1792 AND base_url = 'http://ebook.bc.ac.kr' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.bc.ac.kr');
UPDATE elibrary SET base_url = 'https://ebook.sewc.ac.kr:446', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 1834 AND base_url = 'http://ebook.sewc.ac.kr:8091' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.sewc.ac.kr:446');
-- 1871은 옛 주소가 운영 서버에서 HTTP 오류라 DEAD였지만 서울에서는 새 주소로 검색된다(11-29)
UPDATE elibrary SET base_url = 'https://ebook.cntu.ac.kr:444', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 1871 AND base_url = 'http://ebook.cntu.ac.kr:88' AND status = 'DEAD' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.cntu.ac.kr:444');
UPDATE elibrary SET base_url = 'https://ebook.howon.ac.kr:444', status = 'ACTIVE', fetch_route = 'RELAY', updated_at = CURRENT_TIMESTAMP
WHERE id = 1943 AND base_url = 'http://ebook.howon.ac.kr:88' AND status = 'INACTIVE' AND robots_disallowed = FALSE AND vendor_type = 'KYOBO' AND fetch_route = 'DIRECT'
  AND NOT EXISTS (SELECT 1 FROM elibrary other WHERE other.base_url = 'https://ebook.howon.ac.kr:444');
