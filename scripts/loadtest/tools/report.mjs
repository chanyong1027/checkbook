// node scripts/loadtest/tools/report.mjs 21 22 23 ... (표준 출력으로 CSV)
import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';

const ids = process.argv.slice(2);
assert(ids.length && new Set(ids).size === ids.length, '중복 없는 두 자리 RUN 목록이 필요합니다.');
let image;
let commit;
for (const id of ids) {
  assert(/^\d{2}$/.test(id));
  const dir = new URL('../results/capacity-' + id + '/', import.meta.url);
  const read = file => readFileSync(new URL(file, dir), 'utf8');
  const row = JSON.parse(read('row.json'));
  assert.equal(row.id, id);
  image ??= row.image;
  commit ??= row.commit;
  assert.equal(row.image, image, '다른 앱 이미지');
  assert.equal(row.commit, commit, '다른 커밋');
  const { metrics } = JSON.parse(read('k6.json'));
  const snapshot = file => new Map(read(file).split(/\r?\n/)
    .filter(line => line && !line.startsWith('#'))
    .map(line => {
      const split = line.lastIndexOf(' ');
      return [line.slice(0, split), Number(line.slice(split + 1))];
    }));
  const before = snapshot('before.prom');
  const after = snapshot('after.prom');
  const delta = key => {
    const value = after.get(key) - before.get(key);
    assert(Number.isFinite(value) && value >= 0, '누락 또는 초기화된 지표 ' + key);
    return value;
  };
  // 누적 타이머의 구간 평균. 최초 호출 시점에 만들어지는 HTTP 시계열은 시작값이 없을 수 있다.
  function timer(prefix, match, optional = false) {
    const keys = [...after.keys()].filter(key => key.startsWith(prefix + '_count{') && match(key));
    assert(optional || keys.length, '타이머 없음 ' + prefix);
    const sum = suffix => keys.reduce((total, key) => {
      const metric = key.replace(prefix + '_count{', prefix + suffix + '{');
      return total + (optional && !before.has(metric) ? after.get(metric) : delta(metric));
    }, 0);
    const count = sum('_count');
    const seconds = sum('_sum');
    assert(Number.isFinite(seconds) && seconds >= 0);
    return { count, meanMs: count ? (1000 * seconds / count).toFixed(3) : '' };
  }
  const libraryPool = key => key.includes('name="publicLibraryExecutor"');
  const queue = timer('executor_idle_seconds', libraryPool);
  const worker = timer('executor_seconds', libraryPool);
  const batch = timer('http_server_requests_seconds',
    key => key.includes('uri="/api/public-libraries/availability/batch"'), true);
  const book = timer('http_client_requests_seconds', key => key.includes('uri="/api/bookExist?'), true);
  assert(book.count || !row.datanaru, '정보나루 예산은 사용됐지만 bookExist 타이머가 없습니다.');
  const db = timer('hikaricp_connections_acquire_seconds', () => true);
  const samples = existsSync(new URL('resources.csv', dir))
    ? read('resources.csv').trim().split('\n').slice(1).map(line => line.split(',').map(Number)) : [];
  const peak = index => samples.length ? Math.max(...samples.map(sample => sample[index])) : '';
  const p = row.timely / row.n;
  // 양측 95% Wilson 구간의 하한. 인접한 요청은 서로 독립이 아닐 수 있어 참고용이다.
  const z = 1.96;
  const low = (p + z ** 2 / (2 * row.n) - z * Math.sqrt((p * (1-p) + z ** 2 / (4 * row.n)) / row.n))
    / (1 + z ** 2 / row.n);
  const { params, clocks, image: imageId, commit: hash, ...data } = row;
  const output = {
    ...data, timelyPct: (100 * p).toFixed(2), wilsonLowerPct: (100 * low).toFixed(2),
    firstMedianMs: metrics.round_first_display_ms?.med ?? '', httpRequests: metrics.http_reqs.count - 1,
    selfLimited: delta('yes24_rate_limited_total{by="self",kind="second"}'),
    remoteLimited: delta('yes24_rate_limited_total{by="remote",kind="second"}'),
    unknown: delta('library_batch_items_total{state="UNKNOWN"}'),
    samples: samples.length, activeMax: peak(1), queuedMax: peak(2), searchQueuedMax: peak(3), dbPendingMax: peak(4),
    queueN: queue.count, queueMeanMs: queue.meanMs, workerN: worker.count, workerMeanMs: worker.meanMs,
    bookExistN: book.count, bookExistMeanMs: book.meanMs, dbAcquireN: db.count, dbAcquireMeanMs: db.meanMs,
    persisted: delta('library_snapshot_persist_total{result="success"}'),
    firstMeanMs: metrics.round_first_display_ms?.avg?.toFixed(3) ?? '',
    batchN: batch.count, batchMeanMs: batch.meanMs,
  };
  if (id === ids[0]) console.log(Object.keys(output).join(','));
  console.log(Object.values(output).join(','));
}
