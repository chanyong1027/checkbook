// 전용 Compose에서 정보나루에 딱 7회가 남았을 때만 실행한다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { loadTestIsbn } from '../k6/isbn.js';

const run = process.argv[2];
assert(/^\d{2}$/.test(run), '사용하지 않은 두 자리 RUN 필요');
const port = execFileSync('docker', ['port', 'checkbook-capacity-app', '8080/tcp'], { encoding: 'utf8' });
assert.equal(port.trim(), '127.0.0.1:18081');
const base = 'http://127.0.0.1:18081';
async function get(path) {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  assert.equal(response.status, 200);
  return response;
}
async function budget() {
  const body = await (await get('/actuator/prometheus')).text();
  const read = (name) => {
    const line = body.split('\n').find(row => row.startsWith(name + ' '));
    assert(line, name);
    return Number(line.split(' ')[1]);
  };
  const used = read('external_budget_used{provider="datanaru"}');
  return read('external_budget_limit{kind="block",provider="datanaru"}') - used;
}
assert.equal(await budget(), 7, '격리 DB 동기화와 차단선을 확인하세요.');
for (const [index, available, left] of [[0, 5, 2], [1, 2, 0], [2, 0, 0], [0, 5, 0]]) {
  const params = new URLSearchParams({ isbn13: loadTestIsbn(run, index), mode: 'NEARBY', lat: 37.567, lon: 126.978, offset: 0 });
  const batch = await (await get('/api/public-libraries/availability/batch?' + params)).json();
  assert.equal(batch.items.length, 5);
  assert.equal(new Set(batch.items.map(item => item.libCode)).size, 5);
  assert.equal(batch.items.filter(item => item.state === 'AVAILABLE').length, available);
  assert.equal(batch.items.filter(item => item.state === 'UNKNOWN' && item.reason === 'DAILY_LIMIT').length, 5 - available);
  assert.equal(batch.stopReason, available === 5 ? 'NONE' : 'DAILY_LIMIT');
  assert.equal(await budget(), left);
  console.log(JSON.stringify({ index, available, unknown: 5 - available, left, stop: batch.stopReason }));
}
