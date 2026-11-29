// 자동 차단 함수 시험. AWS에는 요청하지 않고 가짜 클라이언트로 본다.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStopHandler } from '../src/stop.mjs'

function fakeClient() {
  const sent = []
  return { sent, send: async (command) => { sent.push(command); return {} } }
}

const command = (name, input) => ({ name, input })

function alarmEvent(value) {
  return {
    source: 'aws.cloudwatch',
    alarmArn: 'arn:aws:cloudwatch:ap-northeast-2:111122223333:alarm:domestic-route-invocations',
    alarmData: { alarmName: 'domestic-route-invocations', state: { value }, previousState: { value: 'OK' } },
  }
}

test('경보가 ALARM이 되면 대상 함수의 예약 동시 실행을 0으로 만든다', async () => {
  const client = fakeClient()
  const logs = []
  const handler = createStopHandler({ client, functionName: 'domestic-route', makeCommand: command, log: (l) => logs.push(l) })
  await handler(alarmEvent('ALARM'))
  assert.deepEqual(client.sent, [command('PutFunctionConcurrency', { FunctionName: 'domestic-route', ReservedConcurrentExecutions: 0 })])
  assert.ok(logs.some((l) => l.includes('stopped')))
})

test('ALARM이 아니면(OK·데이터 부족) 아무것도 하지 않는다', async () => {
  for (const value of ['OK', 'INSUFFICIENT_DATA', undefined]) {
    const client = fakeClient()
    const handler = createStopHandler({ client, functionName: 'domestic-route', makeCommand: command, log: () => {} })
    await handler(alarmEvent(value))
    assert.equal(client.sent.length, 0, String(value))
  }
})

test('경보가 아닌 호출은 무시한다', async () => {
  const client = fakeClient()
  const handler = createStopHandler({ client, functionName: 'domestic-route', makeCommand: command, log: () => {} })
  await handler({ hello: 'world' })
  assert.equal(client.sent.length, 0)
})

test('차단에 실패하면 오류를 던져 Lambda가 다시 시도하게 한다', async () => {
  const client = { send: async () => { throw new Error('AccessDenied') } }
  const handler = createStopHandler({ client, functionName: 'domestic-route', makeCommand: command, log: () => {} })
  await assert.rejects(handler(alarmEvent('ALARM')), /AccessDenied/)
})

test('대상 함수 이름이 없으면 시작하지 않는다', () => {
  assert.throws(() => createStopHandler({ client: fakeClient(), functionName: '', makeCommand: command }))
})
