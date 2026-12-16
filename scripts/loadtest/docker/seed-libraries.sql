-- 격리 DB 전용. 공공도서관 20곳, WireMock 전자도서관 3곳, 홈 추천 스냅샷.
-- 실행(compose 기동 후): docker exec -i loadtest-postgres psql -v ON_ERROR_STOP=1 -U checkbook -d checkbook < scripts/loadtest/docker/seed-libraries.sql
BEGIN;
TRUNCATE library_availability_snapshot;
DELETE FROM public_library WHERE lib_code LIKE 'LT%';

INSERT INTO public_library
    (lib_code, name, address, lat, lon, region_name, homepage, created_at, updated_at)
SELECT
    'LT' || LPAD(i::text, 3, '0'),
    '부하테스트도서관' || i,
    '서울 중구 테스트로 ' || i,
    37.5665 + (i * 0.001),
    126.9780 + (i * 0.001),
    '서울',
    'https://lib' || i || '.example.com',
    NOW(), NOW()
FROM generate_series(1, 20) AS i;

INSERT INTO elibrary
    (name, vendor_type, base_url, status, login_required, robots_disallowed, fetch_route, created_at, updated_at)
SELECT
    '부하테스트 전자도서관 ' || i,
    'KYOBO',
    'http://wiremock:8080/loadtest/elibrary/' || i,
    'ACTIVE', FALSE, FALSE, 'DIRECT', NOW(), NOW()
FROM generate_series(1, 3) AS i
ON CONFLICT (base_url) DO UPDATE SET
    name = EXCLUDED.name,
    vendor_type = EXCLUDED.vendor_type,
    status = EXCLUDED.status,
    login_required = EXCLUDED.login_required,
    robots_disallowed = EXCLUDED.robots_disallowed,
    fetch_route = EXCLUDED.fetch_route,
    updated_at = EXCLUDED.updated_at;

UPDATE featured_section_snapshot
SET status = 'SUCCESS', last_fetched_at = NOW(), expires_at = NOW() + INTERVAL '7 days', failure_reason = NULL
WHERE section_type IN ('BESTSELLER', 'LOAN');

INSERT INTO featured_book (section_type, rank, isbn13, title, author, publisher, cover_url, published_at)
VALUES
    ('BESTSELLER', 1, '9790000000117', '부하테스트 베스트셀러', '테스트', '테스트출판', 'https://example.com/cover.jpg', '2025-01-01'),
    ('LOAN', 1, '9790000000124', '부하테스트 인기대출', '테스트', '테스트출판', 'https://example.com/cover.jpg', '2025-01-01')
ON CONFLICT (section_type, rank) DO UPDATE SET
    isbn13 = EXCLUDED.isbn13,
    title = EXCLUDED.title,
    author = EXCLUDED.author,
    publisher = EXCLUDED.publisher,
    cover_url = EXCLUDED.cover_url,
    published_at = EXCLUDED.published_at;
COMMIT;
