// node scripts/loadtest/tools/run.mjs 21 held 2 60 [반복 도서 수] [random]
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { clockRatio } from './clock.mjs';

const cwd = fileURLToPath(new URL('../k6/', import.meta.url));
const base = 'http://127.0.0.1:18081';
const [id, kind, rateArg, secondsArg, booksArg = '0', mode = 'even'] = process.argv.slice(2);
const serial = rateArg === 'serial';
const arrival = serial ? 'serial' : mode;
const rate = serial ? null : Number(rateArg);
const [seconds, books] = [secondsArg, booksArg].map(Number);
assert(/^\d{2}$/.test(id) && ['held', 'second', 'absent'].includes(kind), 'RUN(두 자리) held|second|absent RATE|serial SECONDS [BOOKS] [even|random]');
assert(serial || (Number.isInteger(rate) && rate > 0 && rate <= 20));
assert([seconds, books].every(Number.isInteger) && seconds > 0 && seconds <= 1800 && books >= 0 && books <= 1000000);
assert(mode === 'even' || (!serial && mode === 'random' && books === 0));
const attempts = arrival === 'random' ? 200 : rate;
const thin = serial ? 1 : rate / attempts;
const dir = new URL('../results/capacity-' + id + '/', import.meta.url);
const save = (name, data) => writeFileSync(new URL(name, dir), data);
const command = (cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim();
// 이 실행기의 계측은 전용 앱 한 대, 전용 시드에서만 유효하다.
const project = command('docker', ['inspect', '-f', '{{index .Config.Labels "com.docker.compose.project"}}', 'checkbook-capacity-app']);
assert.equal(project, 'checkbook-capacity');
assert.equal(command('docker', ['port', 'checkbook-capacity-app', '8080/tcp']), '127.0.0.1:18081');

async function scrape() {
  const res = await fetch(base + '/actuator/prometheus', { signal: AbortSignal.timeout(5000) });
  assert(res.ok, 'Prometheus 응답 오류');
  const raw = await res.text();
  // k6는 지연을 벽시계로도 재므로 단조 시계와 벽시계를 모두 남긴다.
  const at = [performance.now(), Date.now()];
  const rows = raw.split('\n').filter(line => line && !line.startsWith('#'));
  const values = Object.fromEntries(rows.map(line => line.split(' ')));
  const read = key => {
    assert(Number.isFinite(Number(values[key])), '지표 없음 ' + key);
    return Number(values[key]);
  };
  return { raw, read, at };
}

async function snapshot(name) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const { raw, read, at } = await scrape();
    const idle = ['publicLibraryExecutor', 'searchExecutor'].every(pool =>
      ['active_threads', 'queued_tasks'].every(metric => read('executor_' + metric + '{name="' + pool + '"}') === 0));
    if (idle) {
      save(name + '.prom', raw);
      return Object.assign(read, { at });
    }
    await wait(1000);
  }
  throw new Error('이전 작업이 남아 있어 계측 중단');
}

mkdirSync(new URL('../', dir), { recursive: true });
mkdirSync(dir); // 같은 RUN 덮어쓰기 방지
const before = await snapshot('before');
const args = ['run', '--quiet', '--summary-export', fileURLToPath(new URL('k6.json', dir))];
const params = { BASE_URL: base, RUN: id, FLOW: 'round-' + kind, DURATION: seconds + 's',
  ...(serial ? { SERIAL: 1 } : { SERIAL: 0, RATE: attempts, TIMEUNIT: '1s' }), REPEAT_BOOKS: books, THINK_MS: 0, THIN: thin };
for (const [key, value] of Object.entries(params)) args.push('-e', key + '=' + value);
const child = spawn('k6', [...args, 'book-lookup.js'], { cwd, windowsHide: true });
let log = '';
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding('utf8').on('data', chunk => { log += chunk; });
}
const started = performance.now();
const samples = ['elapsedMs,libraryActive,libraryQueued,searchQueued,dbPending'];
const finished = once(child, 'close');
if (process.env.CAPACITY_SAMPLE === '1') {
  while (await Promise.race([finished.then(() => false), wait(1000, true)])) {
    try {
      const { read } = await scrape();
      samples.push([Math.round(performance.now() - started),
        read('executor_active_threads{name="publicLibraryExecutor"}'),
        read('executor_queued_tasks{name="publicLibraryExecutor"}'),
        read('executor_queued_tasks{name="searchExecutor"}'),
        read('hikaricp_connections_pending{pool="HikariPool-1"}')].join(','));
    } catch (error) {
      log += '\n샘플 누락 ' + error.message + '\n';
    }
  }
  save('resources.csv', samples.join('\n') + '\n');
}
const [status] = await finished;
save('run.log', log);
assert([0, 99].includes(status), 'k6 실행 실패 ' + log);
const after = await snapshot('after');
const diff = key => after(key) - before(key);
assert.equal(diff('process_start_time_seconds'), 0, '앱 재시작');
assert.equal(diff('external_budget_sync_failures_total'), 0, '예산 동기화 오류');
const clocks = after.at.map((end, i) => clockRatio(diff('process_uptime_seconds'), (end - before.at[i]) / 1000));
const { metrics: m } = JSON.parse(readFileSync(new URL('k6.json', dir)));
const n = m.book_lookup_success.passes + m.book_lookup_success.fails;
assert.equal(m.dropped_iterations.count, 0, '발생기 누락');
if (serial) assert.equal(m.vus_max.max, 1, '순차 실험에 VU가 여러 개 할당됨');
else assert(Math.abs(m.iterations.count - attempts * seconds) <= Math.max(1, attempts * seconds * 0.02), '시도 수 이탈');
const expected = m.iterations.count * thin;
assert(n > 0 && Math.abs(n - expected) <= 3 * Math.sqrt(expected * (1 - thin)), '실제 시작 건수 이탈');
assert.equal(m.round_timely_success.passes + m.round_timely_success.fails, n);
const calls = {};
for (const provider of ['kakao', 'yes24', 'millie', 'datanaru']) {
  const key = 'external_budget_used{provider="' + provider + '"}';
  calls[provider] = diff(key) - (provider === 'kakao' ? 1 : 0); // setup의 후보 확인 1회
  assert(calls[provider] >= 0 && after(key) < after('external_budget_limit{kind="block",provider="' + provider + '"}'),
    provider + ' 날짜 변경 또는 차단선 도달. 일일 소진은 별도 실험으로 분리');
}
assert.equal(calls.kakao, n, '다른 트래픽 또는 후보 호출 누락');
const p95 = metric => m[metric] ? Math.round(m[metric]['p(95)']) : null;
const row = {
  id, kind, rate, seconds, books, arrival, n, complete: m.book_lookup_success.passes, timely: m.round_timely_success.passes,
  firstP95: p95('round_first_display_ms'), settledP95: p95('round_settled_ms'),
  httpFailed: m['http_req_failed{scenario:book_lookup}'].passes, dropped: m.dropped_iterations.count,
  priceLimited: m.book_lookup_price_rate_limited?.passes ?? 0, libraryFailed: m.book_lookup_library_failed?.passes ?? 0,
  poolRejected: diff('executor_rejected_total{name="publicLibraryExecutor"}'),
  deadline: diff('library_batch_seconds_count{mode="NEARBY",stop="BATCH_DEADLINE"}'),
  ...calls, pass: status === 0,
};
save('row.json', JSON.stringify({ ...row, params, clocks, commit: command('git', ['rev-parse', 'HEAD']),
  image: command('docker', ['inspect', '-f', '{{.Image}}', 'checkbook-capacity-app']) }, null, 2));
console.log(JSON.stringify(row));
process.exitCode = status;
