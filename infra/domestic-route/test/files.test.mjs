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
  // -Resume 분기는 주소를 열기 전에 끝나므로 빼고, 일반 배포 경로에서만 본다(CodeRabbit #104: Resume의 예약 명령이 대신 잡혀 통과했음)
  const full = deploy()
  const text = full.slice(full.indexOf('# 0. 예약할 자리'))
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
const stripComments = (text) => text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n')
const code = () => stripComments(deploy())
// 구간은 주석 표지로 자른 뒤에 주석을 지운다 — 주석을 먼저 지우면 표지가 사라져 indexOf가 -1이 된다(CodeRabbit #104)
const section = (from, to) => {
  const text = deploy()
  const start = text.indexOf(from)
  const end = text.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `구간 ${from} → ${to}를 찾지 못했다`)
  return stripComments(text.slice(start, end))
}

test('deploy.ps1은 경보 상태를 손으로 바꾸지 않는다(-Resume은 경보가 OK일 때만 켠다)', () => {
  // 손으로 OK로 바꾸는 명령이 중간에 실패하면 "ALARM인데 예약 6"이 남아 다시 차단되지 않는다
  assert.doesNotMatch(code(), /set-alarm-state/)
  const resume = section('if ($Resume)', '# 0. 예약할 자리')
  // ALARM만 거르면 INSUFFICIENT_DATA·경보 없음에서도 켠다(CodeRabbit #104) → OK가 아니면 멈춘다
  const refuse = resume.indexOf("-ne 'OK'")
  const raise = resume.indexOf('--reserved-concurrent-executions $ReservedConcurrency')
  assert.ok(refuse >= 0 && raise >= 0 && refuse < raise, 'OK가 아니면 올리기 전에 멈춰야 한다')
  // 올린 뒤 확인이 실패하면 0으로 되돌리는 길이 있어야 한다
  const after = resume.slice(raise)
  assert.match(after, /catch[\s\S]*--reserved-concurrent-executions 0/)
})

test('deploy.ps1은 "이미 있음" 말고는 권한 충돌을 삼키지 않고, 차단 권한을 확인한 뒤 함수 주소를 연다', () => {
  const text = code()
  // 진행 중 작업 등 다른 ResourceConflict를 "이미 있음"으로 보고 넘어가면 차단 권한 없이 배포가 끝난다
  assert.doesNotMatch(text, /-notmatch 'ResourceConflict\|already exists'/)
  const verify = text.indexOf('get-policy --function-name $StopName')
  assert.ok(verify >= 0, '차단 함수 권한을 읽어 확인해야 한다')
  assert.ok(verify < text.indexOf('create-function-url-config'), '확인은 함수 주소를 열기 전에')
})

test('deploy.ps1은 비밀이 든 환경변수 파일을 만들기·고치기 갈래 모두에서 쓰자마자 지운다', () => {
  const setFunction = code().slice(code().indexOf('function Set-Function'), code().indexOf("Set-Function $Name 'index.handler'"))
  const [update, create] = setFunction.split('} else {')
  for (const [name, part] of [['고치기', update], ['만들기', create]]) {
    const used = part.lastIndexOf('$envFile')
    const removed = part.indexOf('Remove-Item -Force $envPath')
    assert.ok(removed > used, `${name}: 마지막으로 쓴 뒤 지워야 한다`)
    const wait = part.indexOf('lambda wait', used)
    assert.ok(wait < 0 || removed < wait, `${name}: 기다리기 전에 지워야 한다`)
  }
})

test('deploy.ps1은 차단 함수 권한의 경보 ARN·계정을 부분 문자열이 아니라 정확히 비교한다', () => {
  // "domestic-route-invocations-old"도 부분 문자열로는 통과했다(CodeRabbit #104)
  assert.doesNotMatch(code(), /\.Contains\(\$alarmArn\)/)
  assert.match(code(), /-ceq \$alarmArn/)
})

test('allowed-origins.txt의 출처는 모두 함수가 받는 형식이고 겹치지 않는다', () => {
  const origins = readFileSync(new URL('allowed-origins.txt', here), 'utf8')
    .split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'))
  assert.ok(origins.length > 0)
  assert.equal(new Set(origins).size, origins.length)
  // 형식이 틀린 출처가 하나라도 있으면 함수가 시작하지 않는다
  assert.doesNotThrow(() => createHandler({ key: 'k'.repeat(32), allowedOrigins: origins, log: () => {} }))
})
