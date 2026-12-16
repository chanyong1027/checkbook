import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clockRatio } from './clock.mjs';

test('앱과 호스트 시계가 1% 넘게 다르면 무효로 한다', () => {
  // 실제 측정값: RUN 22, 25, 31
  for (const [app, host] of [[64.92, 62.73], [32.52, 31.37], [33.58, 32.40]]) {
    assert.throws(() => clockRatio(app, host), /시계 속도 차이/);
    assert.throws(() => clockRatio(host, app), /시계 속도 차이/);
  }
  assert.throws(() => clockRatio(NaN, 30), /시계 속도 차이/);
});

test('정상 실행과 짧은 예열은 통과한다', () => {
  // 실제 측정값: RUN 37, 41, 42
  for (const [app, host] of [[201.67, 201.41], [32.56, 32.50], [33.19, 33.13], [6.08, 6.0]]) {
    assert.equal(clockRatio(app, host), Number((app / host).toFixed(4)));
  }
});
