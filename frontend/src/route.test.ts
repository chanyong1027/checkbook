import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isPlainLeftClick, parseRoute } from './route.ts'

test('처리방침 경로는 처리방침 화면이다', () => {
  assert.deepEqual(parseRoute('/privacy'), { step: 'privacy', isbn: null })
})

test('책 상세 경로는 ISBN을 꺼낸다', () => {
  assert.deepEqual(parseRoute('/book/9788937460449'), { step: 'detail', isbn: '9788937460449' })
})

test('모르는 경로는 검색 화면이다', () => {
  for (const path of ['/', '/privacy/x', '/privacyx', '/book/123']) {
    assert.deepEqual(parseRoute(path), { step: 'search', isbn: null }, path)
  }
})

test('새 탭·새 창으로 여는 클릭은 가로채지 않는다', () => {
  const plain = { button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false }
  assert.equal(isPlainLeftClick(plain), true)
  assert.equal(isPlainLeftClick({ ...plain, button: 1 }), false)
  assert.equal(isPlainLeftClick({ ...plain, ctrlKey: true }), false)
  assert.equal(isPlainLeftClick({ ...plain, metaKey: true }), false)
  assert.equal(isPlainLeftClick({ ...plain, shiftKey: true }), false)
  assert.equal(isPlainLeftClick({ ...plain, altKey: true }), false)
})
