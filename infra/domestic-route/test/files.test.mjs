// 배포에 쓰는 파일의 형식 시험.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHandler } from '../src/route.mjs'

const here = new URL('..', import.meta.url)

test('deploy.ps1은 BOM 있는 UTF-8이다(Windows PowerShell 5.1은 BOM이 없으면 한국어를 깨뜨려 문법 오류가 난다)', () => {
  const bytes = readFileSync(new URL('deploy.ps1', here))
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
})

// 외부 검증(11-29) 인수 시험 — deploy.ps1은 AWS 없이 돌려 볼 수 없어 순서·출력을 글자로 지킨다
const deploy = () => readFileSync(new URL('deploy.ps1', here), 'utf8')

test('deploy.ps1은 자동 차단(차단 함수 권한·두 경보)을 다 만든 뒤에 함수 주소를 연다', () => {
  const text = deploy()
  const at = (needle) => {
    const i = text.indexOf(needle)
    assert.ok(i >= 0, needle)
    return i
  }
  const openUrl = Math.min(at('create-function-url-config'), at("'FunctionURLAllowPublicAccess'"), at("'FunctionURLInvokeAllowPublicAccess'"))
  for (const guard of ["'AlarmAction'", 'put-metric-alarm --alarm-name "$Name-invocations"', 'put-metric-alarm --alarm-name "$Name-forbidden"', 'put-function-concurrency --function-name $Name --reserved-concurrent-executions $ReservedConcurrency']) {
    assert.ok(at(guard) < openUrl, `${guard}가 함수 주소 열기보다 먼저여야 한다`)
  }
})

test('deploy.ps1은 함수 주소를 화면에 찍지 않는다(주소만 새는 경우를 막는다)', () => {
  const printing = deploy().split(/\r?\n/).filter((l) => /Write-(Host|Warning|Output)|^\s*"/.test(l) && /\$url\b/.test(l))
  assert.deepEqual(printing, [])
})

test('deploy.ps1은 계정 총한도가 아니라 남은 미예약 용량으로 예약 가능 여부를 본다', () => {
  const text = deploy()
  assert.match(text, /UnreservedConcurrentExecutions/)
  assert.doesNotMatch(text, /AccountLimit\.ConcurrentExecutions\b/)
})

// 외부 검증 2차(11-29) 인수 시험
const code = () => deploy().split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n')

test('deploy.ps1은 경보 상태를 손으로 바꾸지 않는다(-Resume은 경보가 저절로 OK가 된 뒤에만 켠다)', () => {
  // 손으로 OK로 바꾸는 명령이 중간에 실패하면 "ALARM인데 예약 6"이 남아 다시 차단되지 않는다
  assert.doesNotMatch(code(), /set-alarm-state/)
  const resume = code().slice(code().indexOf('if ($Resume)'))
  const refuse = resume.indexOf("-eq 'ALARM'")
  const raise = resume.indexOf('--reserved-concurrent-executions $ReservedConcurrency')
  assert.ok(refuse >= 0 && raise >= 0 && refuse < raise, 'ALARM이면 올리기 전에 멈춰야 한다')
})

test('deploy.ps1은 "이미 있음" 말고는 권한 충돌을 삼키지 않고, 차단 권한을 확인한 뒤 함수 주소를 연다', () => {
  const text = code()
  // 진행 중 작업 등 다른 ResourceConflict를 "이미 있음"으로 보고 넘어가면 차단 권한 없이 배포가 끝난다
  assert.doesNotMatch(text, /-notmatch 'ResourceConflict\|already exists'/)
  const verify = text.indexOf('get-policy --function-name $StopName')
  assert.ok(verify >= 0, '차단 함수 권한을 읽어 확인해야 한다')
  assert.ok(verify < text.indexOf('create-function-url-config'), '확인은 함수 주소를 열기 전에')
})

test('deploy.ps1은 비밀이 든 환경변수 파일을 쓰자마자 지운다', () => {
  const setFunction = code().slice(code().indexOf('function Set-Function'), code().indexOf("Set-Function $Name 'index.handler'"))
  assert.match(setFunction, /Remove-Item[^\n]*\$envPath/)
})

test('allowed-origins.txt의 출처는 모두 함수가 받는 형식이고 겹치지 않는다', () => {
  const origins = readFileSync(new URL('allowed-origins.txt', here), 'utf8')
    .split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'))
  assert.ok(origins.length > 0)
  assert.equal(new Set(origins).size, origins.length)
  // 형식이 틀린 출처가 하나라도 있으면 함수가 시작하지 않는다
  assert.doesNotThrow(() => createHandler({ key: 'k'.repeat(32), allowedOrigins: origins, log: () => {} }))
})
