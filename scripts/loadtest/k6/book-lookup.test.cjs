// k6의 HTTP·메트릭만 대역으로 바꾸고 탐색은 실제 프런트 모듈로 실행한다(Node 24).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { loadTestIsbn } = require('./isbn.js');
const { runExploreRound, RoundDeadlineError } = require('../../../frontend/src/components/library/exploreLoop.ts');
const { INITIAL_STATE } = require('../../../frontend/src/components/library/nearbyExplorer.ts');

const script = readFileSync(join(__dirname, 'book-lookup.js'), 'utf8')
  .replace(/^import .*;\r?$/gm, '')
  .replace('export default async function (', 'async function iteration(')
  .replaceAll('export ', '');

const candidate = { title: '테스트 제목', author: '저자', publisher: '출판사', coverUrl: 'https://example.com/cover.jpg' };

async function lookup({ flow = 'round-absent', mutate, missingCandidate, limited, lag = 400, serial = false,
  iteration = 0, vu = 1, thin, random = 0, detailResponse, http500,
  detailLag = 0, mutateDetail } = {}) {
  const metrics = {};
  const offsets = [];
  const sent = { isbns: [], details: [] };
  let time = 0;
  class Metric {
    constructor(name) { this.name = name; }
    add(value) { metrics[this.name] = value; }
  }
  // http500에 적은 요청만 본문은 정상인 채 상태 코드를 500으로 바꾼다
  const response = (data, name) => ({ status: name === http500 ? 500 : 200, json: () => data });
  const http = {
    get(url) {
      const isbn13 = new URL(url).searchParams.get('q').slice(-13);
      const base = { 'round-held': 0, 'round-second': 7000000, 'round-absent': 8000000 }[flow];
      assert.equal(isbn13, loadTestIsbn('01', base + iteration));
      sent.isbns.push(isbn13);
      time += 150;
      return response({ items: missingCandidate ? [] : [{ isbn13, ...candidate }], pagination: { page: 1, size: 10 } }, 'candidate');
    },
    async asyncRequest(method, url) {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/api/search') {
        sent.details.push(searchParams);
        if (detailLag) {
          await new Promise(setImmediate); // 도서관 배치가 모두 끝난 뒤 상세가 도착하게 한다
          time += detailLag;
        }
        if (detailResponse) return detailResponse;
        const detail = {
          book: { isbn13: searchParams.get('q') },
          metadata: { sectionStatuses: [
            { section: 'SUBSCRIPTION', status: 'SUCCESS' },
            { section: 'NEW_BOOK', status: limited ? 'SKIPPED' : 'SUCCESS', reason: limited ? 'RATE_LIMITED' : null },
          ] },
          newBook: limited ? null : { price: 123, productUrl: 'https://example.com' },
          subscription: { millie: { available: false } },
        };
        mutateDetail?.(detail);
        return response(detail, 'detail');
      }
      const offset = Number(searchParams.get('offset'));
      offsets.push(offset);
      time += lag;
      const batch = {
        items: Array.from({ length: 5 }, (_, i) => ({
          libCode: 'LT' + (offset + i),
          state: flow === 'round-absent' || (flow === 'round-second' && offset === 0) ? 'NOT_HELD' : 'AVAILABLE',
        })),
        stopReason: 'NONE', nextOffset: offset === 15 ? null : offset + 5,
      };
      mutate?.(batch, offset);
      return response(batch, 'batch');
    },
  };
  const context = {
    __ENV: { RUN: '01', FLOW: flow, SERIAL: serial ? '1' : '0', ...(thin === undefined ? {} : { THIN: thin }) },
    exec: { scenario: { iterationInTest: iteration } }, __VU: vu, http,
    Math: Object.assign(Object.create(Math), { random: () => random }),
    Date: { now: () => time }, Rate: Metric, Trend: Metric, loadTestIsbn, runExploreRound, RoundDeadlineError, INITIAL_STATE,
  };
  const options = await runInNewContext(script + '\niteration([]).then(() => options)', context);
  return { metrics, offsets, scenario: options.scenarios.book_lookup, thresholds: options.thresholds, sent };
}

test('순차 실험은 1명만 실행하고 기본 실험은 초당 도착률을 유지한다', async () => {
  const { scenario } = await lookup({ serial: true });
  assert.equal(scenario.executor, 'constant-vus');
  assert.equal(scenario.vus, 1);
  assert.equal(scenario.rate, undefined);
  assert.equal((await lookup()).scenario.executor, 'constant-arrival-rate');
});

test('10곳 경로는 첫 5곳 미소장 뒤 다음 배치에서 첫 소장을 찾는다', async () => {
  const { metrics, offsets } = await lookup({ flow: 'round-second' });
  assert.deepEqual(offsets, [0, 5]);
  assert.equal(metrics.round_first_display_ms, 800);
  assert.equal(metrics.round_timely_success, true);
  const wrong = await lookup({ flow: 'round-second', mutate(batch) {
    batch.items[0].state = 'AVAILABLE';
  } });
  assert.equal(wrong.metrics.book_lookup_success, false);
  assert.equal(wrong.metrics.round_first_display_ms, undefined);
});

test('10곳 스텁은 예약 ISBN의 첫 5곳에만 적용하고 기본 지연 분포를 유지한다', () => {
  const mapping = name => JSON.parse(readFileSync(join(__dirname, '..', 'docker', 'wiremock', 'mappings', name + '.json'), 'utf8'));
  const second = mapping('datanaru-second-batch');
  const normal = mapping('datanaru-book-exist');
  const { isbn13, libCode } = second.request.queryParameters;
  const isbn = new RegExp('^' + isbn13.matches + '$');
  assert.equal(isbn.test(loadTestIsbn('01', 7000000)), true);
  assert.equal(isbn.test(loadTestIsbn('01', 8000000)), false);
  assert.equal(isbn.test(loadTestIsbn('01', 0)), false);
  const library = new RegExp('^' + libCode.matches + '$');
  for (let i = 1; i <= 20; i++) {
    assert.equal(library.test('LT' + String(i).padStart(3, '0')), i <= 5);
  }
  assert.equal(JSON.parse(second.response.body).response.result.hasBook, 'N');
  for (const key of ['delayDistribution', 'transformers', 'transformerParameters']) {
    assert.deepEqual(second.response[key], normal.response[key]);
  }
});

test('전체 미소장 스텁은 예약 ISBN에만 적용하고 기본 소장 스텁보다 먼저 고른다', () => {
  const mapping = name => JSON.parse(readFileSync(join(__dirname, '..', 'docker', 'wiremock', 'mappings', name + '.json'), 'utf8'));
  const normal = mapping('datanaru-book-exist');
  const absent = mapping('datanaru-not-held');
  const isbn = new RegExp('^' + absent.request.queryParameters.isbn13.matches + '$');
  assert.equal(isbn.test(loadTestIsbn('01', 8000000)), true);
  assert.equal(isbn.test(loadTestIsbn('01', 7000000)), false);
  assert.equal(isbn.test(loadTestIsbn('01', 0)), false);
  assert.equal(JSON.parse(absent.response.body).response.result.hasBook, 'N');
  // WireMock은 숫자가 작은 매핑을 먼저 고르고 생략하면 5다
  for (const reserved of [absent, mapping('datanaru-second-batch')]) {
    assert.ok((reserved.priority ?? 5) < (normal.priority ?? 5));
  }
  for (const key of ['delayDistribution', 'transformers', 'transformerParameters']) {
    assert.deepEqual(absent.response[key], normal.response[key]);
  }
});

test('5곳이 소장하면 첫 배치에서 끝난다', async () => {
  const { metrics, offsets } = await lookup({ flow: 'round-held' });
  assert.deepEqual(offsets, [0]);
  assert.equal(metrics.round_timely_success, true);
  assert.equal(metrics.round_first_display_ms, 400);
  assert.equal(metrics.book_lookup_duration, 550);
});

test('미소장은 마지막 배치까지 확인한 시점에 처음 표시한다', async () => {
  const { metrics, offsets } = await lookup({ lag: 550 });
  assert.deepEqual(offsets, [0, 5, 10, 15]);
  assert.equal(metrics.round_first_display_ms, 2200);
  assert.equal(metrics.book_lookup_success, true);
  assert.equal(metrics.round_timely_success, false);
});

test('일일 예산 소진은 미소장으로 확정하지 않고 즉시 멈춘다', async () => {
  const { metrics, offsets } = await lookup({ mutate(batch) {
    batch.items[0].state = 'UNKNOWN';
    batch.stopReason = 'DAILY_LIMIT';
  } });
  assert.deepEqual(offsets, [0]);
  assert.equal(metrics.round_daily_stop, true);
  assert.equal(metrics.book_lookup_success, false);
  assert.equal(metrics.round_first_display_ms, undefined);
});

test('후보 실패와 가격 생략은 적시 완결률의 분모에 남는다', async () => {
  const candidate = await lookup({ missingCandidate: true });
  assert.equal(candidate.metrics.round_timely_success, false);
  assert.deepEqual(candidate.offsets, []);
  const price = await lookup({ limited: true });
  assert.equal(price.metrics.book_lookup_price_rate_limited, true);
  assert.equal(price.metrics.round_timely_success, false);
  assert.equal(price.metrics.round_settled_ms, undefined);
});

test('배치 필드 누락, 중복 기관, 진행 위치 오류와 UNKNOWN은 성공으로 세지 않는다', async () => {
  for (const mutate of [
    batch => { delete batch.stopReason; },
    batch => { batch.items[0].state = 'UNKNOWN'; },
    batch => { batch.items[0].libCode = batch.items[1].libCode; },
    batch => { batch.nextOffset = 0; },
    batch => { batch.items.pop(); },
  ]) {
    const { metrics } = await lookup({ mutate });
    assert.equal(metrics.round_timely_success, false);
    assert.equal(metrics.book_lookup_success, false);
  }
});

// 아래 5개는 12-16에 지운 k6-search-openloop.test.cjs에서 지금도 유효한 검증을 옮긴 것이다.
test('ISBN은 앱과 같은 체크 숫자 규칙을 지키고 반복 번호마다 다르다', () => {
  const seen = new Set();
  for (const start of [0, 7000000, 8000000]) {
    for (let index = 0; index < 1000; index++) {
      const isbn = loadTestIsbn('71', start + index);
      assert.match(isbn, /^97871\d{8}$/);
      const sum = [...isbn].reduce((total, digit, offset) => total + Number(digit) * (offset % 2 === 0 ? 1 : 3), 0);
      assert.equal(sum % 10, 0, isbn);
      seen.add(isbn);
    }
  }
  assert.equal(seen.size, 3000);
  assert.match(loadTestIsbn('71', 9999999), /^978719999999\d$/);
});

test('책은 전체 반복 번호로 정해져 긴 실행에서도 겹치지 않고 VU 번호와 무관하다', async () => {
  const pick = async options => (await lookup({ flow: 'round-held', ...options })).sent.isbns[0];
  const first = await pick({ iteration: 0 });
  assert.notEqual(await pick({ iteration: 10000 }), first);
  assert.equal(await pick({ iteration: 0, vu: 99 }), first);
});

test('상세 요청은 화면처럼 후보의 책 정보를 힌트로 보낸다', async () => {
  // 힌트가 없으면 YES24를 건너뛴 요청에서 밀리 조회도 빠져 부하가 가벼워진다
  const { sent } = await lookup();
  assert.equal(sent.details.length, 1);
  const [params] = sent.details;
  assert.equal(params.get('q'), sent.isbns[0]);
  assert.equal(params.get('title'), candidate.title);
  assert.equal(params.get('author'), candidate.author);
  assert.equal(params.get('publisher'), candidate.publisher);
  assert.equal(params.get('cover'), candidate.coverUrl);
});

test('무작위 도착은 THIN 확률로만 조회하고 건너뛴 시도는 지표에 남기지 않는다', async () => {
  const skipped = await lookup({ flow: 'round-held', thin: '0.1', random: 0.5 });
  assert.deepEqual(skipped.metrics, {});
  assert.deepEqual(skipped.sent.isbns, []);
  const started = await lookup({ flow: 'round-held', thin: '0.1', random: 0.05 });
  assert.equal(started.metrics.round_timely_success, true);
  // THIN이 없으면 난수와 상관없이 매번 조회한다
  assert.equal((await lookup({ flow: 'round-held', random: 0.99 })).metrics.round_timely_success, true);
  for (const bad of ['0', '-0.1', '1.5', 'abc']) {
    await assert.rejects(lookup({ flow: 'round-held', thin: bad }), /THIN/, bad);
  }
});

test('상세의 HTTP 실패, 깨진 JSON, 섹션 누락은 성공으로 세지 않는다', async () => {
  for (const detailResponse of [
    { status: 500, json: () => ({}) },
    { status: 200, json: () => { throw new Error('bad JSON'); } },
    { status: 200, json: () => ({ book: {}, metadata: { sectionStatuses: [] } }) },
  ]) {
    const { metrics } = await lookup({ flow: 'round-held', detailResponse });
    assert.equal(metrics.book_lookup_success, false);
    assert.equal(metrics.round_timely_success, false);
    assert.equal(metrics.round_settled_ms, undefined);
  }
});

test('본문이 정상이어도 HTTP 500이면 성공으로 세지 않는다', async () => {
  for (const http500 of ['candidate', 'detail', 'batch']) {
    const { metrics } = await lookup({ flow: 'round-held', http500 });
    assert.equal(metrics.book_lookup_success, false, http500);
    assert.equal(metrics.round_timely_success, false, http500);
    assert.equal(metrics.round_settled_ms, undefined, http500);
  }
});

test('전체 확정이 5초를 넘으면 첫 결과가 빨라도 적시 완결이 아니다', async () => {
  const late = (await lookup({ flow: 'round-held', detailLag: 4601 })).metrics;
  assert.equal(late.round_first_display_ms, 400);
  assert.equal(late.round_settled_ms, 5001);
  assert.equal(late.book_lookup_success, true);
  assert.equal(late.round_timely_success, false);
  assert.equal((await lookup({ flow: 'round-held', detailLag: 4600 })).metrics.round_timely_success, true);
});

test('구독 확인 실패와 다른 책의 상세는 완결로 세지 않는다', async () => {
  for (const mutateDetail of [
    detail => { detail.metadata.sectionStatuses[0].status = 'FAILED'; },
    detail => { delete detail.subscription.millie.available; },
    detail => { detail.book.isbn13 = '9790000000000'; },
  ]) {
    const { metrics } = await lookup({ flow: 'round-held', mutateDetail });
    assert.equal(metrics.book_lookup_success, false);
    assert.equal(metrics.round_timely_success, false);
  }
});

test('합격 기준은 README에 적은 값과 같다', async () => {
  const { thresholds } = await lookup();
  assert.deepEqual(JSON.parse(JSON.stringify(thresholds)), {
    iterations: ['count>0'],
    dropped_iterations: ['count==0'],
    'http_req_failed{scenario:book_lookup}': ['rate<0.01'],
    round_first_display_ms: ['p(95)<=2000'],
    round_settled_ms: ['p(95)<=5000'],
    round_timely_success: ['rate>=0.95'],
    book_lookup_success: ['rate>0.95'],
  });
});
