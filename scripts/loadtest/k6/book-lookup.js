import { sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Rate, Trend } from 'k6/metrics';
import { loadTestIsbn } from './isbn.js';
import { runExploreRound, RoundDeadlineError } from '../../../frontend/src/components/library/exploreLoop.ts';
import { INITIAL_STATE } from '../../../frontend/src/components/library/nearbyExplorer.ts';

const baseUrl = __ENV.BASE_URL || 'http://127.0.0.1:8080';
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl)) {
  throw new Error('BASE_URL은 격리된 로컬 loadtest 앱의 주소여야 합니다.');
}
if (!/^\d{1,2}$/.test(__ENV.RUN || '')) {
  throw new Error('RUN을 1~2자리 숫자로 지정하세요.');
}
const run = __ENV.RUN.padStart(2, '0');
const repeatBooks = integerSetting('REPEAT_BOOKS', 0, 0, 9999999);
const thinkMs = integerSetting('THINK_MS', 0, 0);
const flows = {
  nearby: { publicLibrary: 'NEARBY' },
  'round-held': { publicLibrary: 'NEARBY', round: 'held' },
  'round-second': { publicLibrary: 'NEARBY', round: 'second' },
  'round-absent': { publicLibrary: 'NEARBY', round: 'absent' },
  'no-location': {},
  saved: { publicLibrary: 'SAVED' },
  'nearby-more': { publicLibrary: 'NEARBY', nextBatch: true },
  'elibrary-one': { electronicLibraries: 1 },
  'elibrary-many': { electronicLibraries: 3 },
  'home-only': { featured: 'BESTSELLER', homeOnly: true },
  'featured-bestseller': { featured: 'BESTSELLER' },
  'featured-loan': { featured: 'LOAN' },
  'shared-link': { isbnSearch: true, sharedLink: true },
  'isbn-search': { isbnSearch: true },
  'search-more': { searchMore: true },
};
const flowName = __ENV.FLOW || 'nearby';
if (!Object.hasOwn(flows, flowName)) {
  throw new Error(`FLOW는 ${Object.keys(flows).join(', ')} 중 하나를 지정하세요.`);
}
const flow = flows[flowName];
const thin = Number(__ENV.THIN ?? 1);
if (!(thin > 0 && thin <= 1) || (thin < 1 && (!flow.round || repeatBooks))) {
  throw new Error('THIN은 0 초과 1 이하이며 무작위 도착은 미적중 round 흐름에서만 사용합니다.');
}
if (flow.round && repeatBooks > 1000000) throw new Error('round 흐름의 반복 도서 수는 최대 100만입니다.');
const savedLibraryCodes = ['LT001', 'LT002'];
const electronicLibraryName = '부하테스트 전자도서관';

const featuredFailed = new Rate('book_lookup_featured_failed');
const candidateFailed = new Rate('book_lookup_candidate_failed');
const detailFailed = new Rate('book_lookup_detail_failed');
const libraryFailed = new Rate('book_lookup_library_failed');
const electronicLibraryFailed = new Rate('book_lookup_elibrary_failed');
const subscriptionFailed = new Rate('book_lookup_subscription_failed');
const priceFailed = new Rate('book_lookup_price_failed');
const priceRateLimited = new Rate('book_lookup_price_rate_limited');
const lookupSucceeded = new Rate('book_lookup_success');
const lookupDuration = new Trend('book_lookup_duration', true);
const firstDisplay = new Trend('round_first_display_ms', true);
const settled = new Trend('round_settled_ms', true);
const timely = new Rate('round_timely_success');
const dailyStop = new Rate('round_daily_stop');

export const options = {
  scenarios: {
    book_lookup: __ENV.SERIAL === '1' ? {
      executor: 'constant-vus',
      vus: 1,
      duration: __ENV.DURATION || '2m',
      tags: { flow: flowName },
    } : {
      executor: 'constant-arrival-rate',
      rate: integerSetting('RATE', 1, 1),
      timeUnit: __ENV.TIMEUNIT || '1s',
      duration: __ENV.DURATION || '2m',
      preAllocatedVUs: 80,
      maxVUs: 120,
      tags: { flow: flowName },
    },
  },
  maxRedirects: 0,
  thresholds: {
    iterations: ['count>0'],
    dropped_iterations: ['count==0'],
    'http_req_failed{scenario:book_lookup}': ['rate<0.01'],
    ...(flow.round ? {
      round_first_display_ms: ['p(95)<=2000'],
      round_settled_ms: ['p(95)<=5000'],
      round_timely_success: ['rate>=0.95'],
    } : { book_lookup_duration: ['p(95)<3000'] }),
    book_lookup_success: ['rate>0.95'],
  },
};

function integerSetting(name, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  const raw = __ENV[name] ?? String(fallback);
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name}: ${min}~${max} 범위의 정수를 지정하세요.`);
  }
  return value;
}

function requestUrl(path, params) {
  const query = Object.entries(params)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&');
  return `${baseUrl}${path}?${query}`;
}

function readJson(response) {
  if (response.status !== 200) return null;
  try {
    return response.json();
  } catch {
    return null;
  }
}

function searchPage(query, { page = 1, size = 10, phase = 'journey', timeout = '5s' } = {}) {
  const response = http.get(requestUrl('/api/books/search', {
    q: query, page, size,
  }), { tags: { name: 'GET /api/books/search', phase, page: String(page), size: String(size) }, timeout });
  const result = readJson(response);
  return Array.isArray(result?.items) && result.pagination?.page === page && result.pagination.size === size
    ? result : null;
}

function isSelectableBook(book) {
  return typeof book?.isbn13 === 'string' && /^97[89]\d{10}$/.test(book.isbn13)
    && typeof book.title === 'string' && book.title.trim().length > 0;
}

function findCandidate(result, isbn) {
  return result?.items.find((item) => item?.isbn13 === isbn && isSelectableBook(item));
}

function readFeaturedBook(type) {
  const response = http.get(requestUrl('/api/featured', { type }), {
    tags: { name: 'GET /api/featured', type }, timeout: '5s',
  });
  const section = readJson(response);
  const expectedSource = type === 'LOAN' ? 'DATANARU' : 'YES24';
  if (section?.type !== type || section.source !== expectedSource || section.stale !== false || !Array.isArray(section.items)) {
    return null;
  }
  return section.items.find(isSelectableBook);
}

function selectBook(isbn) {
  if (flow.featured) {
    const homeBook = readFeaturedBook('BESTSELLER');
    return homeBook && (flow.featured === 'LOAN' ? readFeaturedBook('LOAN') : homeBook);
  }

  if (flow.searchMore) {
    const query = `부하테스트 더보기 ${isbn}`;
    const first = searchPage(query);
    if (first?.pagination.isEnd !== false || first.items.length !== 10 || first.items.some((item) => item?.isbn13 === isbn)) {
      return null;
    }
    const next = searchPage(query, { page: first.pagination.page + 1 });
    return next?.pagination.isEnd === true ? findCandidate(next, isbn) : null;
  }

  const query = flow.isbnSearch ? isbn : `부하테스트 도서 ${isbn}`;
  const result = flow.sharedLink ? searchPage(query, { size: 1, timeout: '3s' }) : searchPage(query);
  return findCandidate(result, isbn);
}

export function setup() {
  // 후보 검색이 합성 데이터를 돌려주는 앱에서만 부하를 시작한다. 예약 번호로 본 측정의 ISBN과 분리한다.
  const fixtureIsbn = loadTestIsbn(run, 9999999);
  if (!findCandidate(searchPage(`부하테스트 도서 ${fixtureIsbn}`, { phase: 'preflight' }), fixtureIsbn)) {
    throw new Error('카카오 WireMock 후보를 찾지 못했습니다. loadtest 앱과 매핑을 확인하세요.');
  }
  if (!flow.electronicLibraries) return [];

  const sites = readJson(http.get(requestUrl('/api/elibraries', { keyword: electronicLibraryName }), {
    tags: { name: 'GET /api/elibraries', phase: 'preflight' }, timeout: '5s',
  }));
  if (!Array.isArray(sites)) {
    throw new Error('부하테스트 전자도서관 목록을 읽지 못했습니다.');
  }
  const ids = Array.from({ length: flow.electronicLibraries }, (_, index) => sites.find(
    (site) => site?.name === `${electronicLibraryName} ${index + 1}` && site.vendorType === 'KYOBO',
  )?.libraryId);
  if (!ids.every((id) => Number.isSafeInteger(id) && id > 0) || new Set(ids).size !== ids.length) {
    throw new Error('부하테스트 전자도서관 시드가 없습니다. 격리 DB에 seed-libraries.sql을 적용하세요.');
  }
  return ids;
}

function hasConfirmedLibraries(batch, expectedCount) {
  const items = batch?.items;
  const knownStates = ['AVAILABLE', 'ON_LOAN', 'NOT_HELD'];
  return batch?.stopReason === 'NONE'
    && Array.isArray(items) && items.length === expectedCount
    && items.every((item) => item?.libCode && knownStates.includes(item.state))
    && new Set(items.map((item) => item.libCode)).size === expectedCount;
}

async function getJson(path, params, timeout = '5s', tags = {}) {
  const response = await http.asyncRequest('GET', requestUrl(path, params), null, {
    tags: { name: `GET ${path}`, ...tags }, timeout,
  });
  return readJson(response);
}

// 첫 탐색의 페이지 진행, 종료 사유와 10초 마감은 실제 화면 코드가 결정한다.
async function explore(path, params, selectedAt) {
  let firstMs = null;
  const absent = flow.round === 'absent';
  const second = flow.round === 'second';
  const result = await runExploreRound(INITIAL_STATE, {
    now: () => Date.now(),
    isCancelled: () => false,
    onBatch: (state) => {
      if (firstMs === null && state.found.length) firstMs = Date.now() - selectedAt;
    },
    fetchBatch: async (offset, remaining) => {
      const response = await http.asyncRequest('GET', requestUrl(path, { ...params, offset }), null, {
        tags: { name: 'GET /api/public-libraries/availability/batch' }, timeout: Math.max(1, remaining),
      });
      if (response.error_code === 1050) throw new RoundDeadlineError();
      const batch = readJson(response);
      if (!Array.isArray(batch?.items) || batch.items.length !== 5 ||
          !['NONE', 'DAILY_LIMIT', 'CIRCUIT_OPEN', 'BATCH_DEADLINE', 'POOL_BUSY'].includes(batch.stopReason) ||
          batch.nextOffset !== (offset === 15 ? null : offset + 5) ||
          batch.items.some((item) => !item?.libCode || !['AVAILABLE', 'ON_LOAN', 'NOT_HELD', 'UNKNOWN'].includes(item.state))) {
        throw new Error('격리 환경의 20곳 시드 또는 배치 계약 오류');
      }
      if (second && batch.stopReason === 'NONE' && offset === 0 && batch.items.some(item => item.state !== 'NOT_HELD')) {
        throw new Error('두 번째 배치 실험의 첫 5곳이 미소장으로 확정되지 않았습니다.');
      }
      return batch;
    },
  });
  dailyStop.add(result.stop === 'DAILY_LIMIT');
  const ok = result.state.unknown.length === 0 && (absent
    ? result.stop === 'EXHAUSTED' && result.state.seen.length === 20 && result.state.found.length === 0
    : result.stop === 'GOAL' && result.state.seen.length === (second ? 10 : 5) && result.state.found.length === 5);
  if (absent && ok) firstMs = Date.now() - selectedAt;
  if (firstMs !== null) firstDisplay.add(firstMs);
  return { ok, firstMs };
}

async function checkPublicLibraries(book, selectedAt) {
  if (!flow.publicLibrary) return null;

  const path = '/api/public-libraries/availability/batch';
  const params = { isbn13: book.isbn13, title: book.title, mode: flow.publicLibrary };
  if (flow.publicLibrary === 'SAVED') {
    const batch = await getJson(path, { ...params, libraryCodes: savedLibraryCodes.join(',') });
    return hasConfirmedLibraries(batch, savedLibraryCodes.length) && batch.nextOffset === null
      && savedLibraryCodes.every((code, index) => batch.items[index].libCode === code);
  }

  const nearby = { ...params, lat: 37.567, lon: 126.978 };
  if (flow.round) return explore(path, nearby, selectedAt);
  const first = await getJson(path, { ...nearby, offset: 0 }, '5s', { page: 'first' });
  if (!hasConfirmedLibraries(first, 5)) return false;
  if (!flow.nextBatch) return true;

  // 첫 배치의 응답으로만 다음 위치를 결정하고 상세 응답과 독립적으로 요청한다.
  if (first.nextOffset !== first.items.length) return false;
  const next = await getJson(path, { ...nearby, offset: first.nextOffset }, '5s', { page: 'next' });
  const firstCodes = new Set(first.items.map((item) => item.libCode));
  return hasConfirmedLibraries(next, 5) && next.items.every((item) => !firstCodes.has(item.libCode));
}

async function checkElectronicLibraries(book, ids) {
  if (!flow.electronicLibraries) return null;

  const lookup = await getJson('/api/elibraries/search', {
    title: book.title, author: book.author, libraryIds: ids.join(','),
  }, '22s');
  const results = lookup?.results;
  return Array.isArray(results) && results.length === ids.length
    && ids.every((id) => results.some((item) => item?.libraryId === id
      && item.status === 'SUCCESS' && Array.isArray(item.books)))
    && Array.isArray(lookup.metadata?.failures) && lookup.metadata.failures.length === 0;
}

export default async function (electronicLibraryIds) {
  if (thin < 1 && Math.random() >= thin) return;
  const iteration = exec.scenario.iterationInTest;
  const index = iteration % (repeatBooks || 9999999);
  if (flow.round && index >= 1000000) exec.test.abort('round 흐름의 ISBN 범위를 넘었습니다.');
  const rangeStart = flow.round === 'absent' ? 8000000 : flow.round === 'second' ? 7000000 : 0;
  const isbn = loadTestIsbn(run, rangeStart + index);
  const startedAt = Date.now();
  const selected = selectBook(isbn);
  const entryDuration = Date.now() - startedAt;
  if (flow.featured) featuredFailed.add(!selected);
  else candidateFailed.add(!selected);
  if (flow.homeOnly || (!selected && !flow.sharedLink)) {
    if (flow.round) timely.add(false);
    lookupSucceeded.add(Boolean(selected));
    lookupDuration.add(entryDuration);
    return;
  }

  // 공유 링크에서 카카오가 정확히 일치하는 책을 주지 않아도 화면처럼 ISBN만으로 상세를 연다.
  const book = selected ?? { isbn13: isbn };
  if (thinkMs > 0 && !flow.sharedLink) sleep(thinkMs / 1000);
  const selectedAt = Date.now();
  // 후보 정보가 있으면 상세와 활성화된 도서관 칸이 각각 조회를 시작한다.
  const [detail, libraries, electronicLibrariesOk] = await Promise.all([
    getJson('/api/search', {
      q: book.isbn13, title: book.title, author: book.author,
      publisher: book.publisher, cover: book.coverUrl,
    }),
    checkPublicLibraries(book, selectedAt),
    checkElectronicLibraries(book, electronicLibraryIds),
  ]);
  const publicLibrariesOk = flow.round ? libraries.ok : libraries;
  const statuses = detail?.metadata?.sectionStatuses;
  const validDetail = detail?.book?.isbn13 === book.isbn13 && Array.isArray(statuses);
  const priceStatus = validDetail ? statuses.find((item) => item?.section === 'NEW_BOOK') : null;
  const subscriptionStatus = validDetail ? statuses.find((item) => item?.section === 'SUBSCRIPTION') : null;
  const price = detail?.newBook;
  const hasPrice = priceStatus?.status === 'SUCCESS' && Number.isFinite(price?.price)
    && price.price > 0 && typeof price.productUrl === 'string' && price.productUrl.length > 0;
  const hasSubscriptionResult = subscriptionStatus?.status === 'SUCCESS'
    && typeof detail?.subscription?.millie?.available === 'boolean';
  detailFailed.add(!validDetail);
  priceFailed.add(!hasPrice);
  priceRateLimited.add(priceStatus?.reason === 'RATE_LIMITED');
  subscriptionFailed.add(!hasSubscriptionResult);
  if (publicLibrariesOk !== null) libraryFailed.add(!publicLibrariesOk);
  if (electronicLibrariesOk !== null) electronicLibraryFailed.add(!electronicLibrariesOk);
  const ok = hasPrice && hasSubscriptionResult && publicLibrariesOk !== false && electronicLibrariesOk !== false;
  const elapsed = Date.now() - selectedAt;
  lookupSucceeded.add(ok);
  lookupDuration.add(entryDuration + elapsed);
  if (flow.round) {
    if (ok) settled.add(elapsed);
    timely.add(ok && libraries.firstMs !== null && libraries.firstMs <= 2000 && elapsed <= 5000);
  }
}
