// 자동 차단: 호출 수 경보(1시간 300회 초과)가 ALARM이 되면 국내 요청 경로 함수의 예약 동시 실행을 0으로 만든다.
// 0이면 함수 주소는 모든 요청에 429를 돌려주고, 조절된 요청은 과금되지 않는다(Lambda 지표 문서). 다시 켜는 것은 사람이 한다(README).
// 결정: notes/decisions/2026-11-29-전자도서관-서울중계-설계-결정카드.md 카드 2
export function createStopHandler({ client, functionName, makeCommand, log = (line) => console.log(line) }) {
  if (!functionName) throw new Error('차단할 함수 이름(TARGET_FUNCTION)이 비어 있다')

  return async function handler(event) {
    if (event?.source !== 'aws.cloudwatch') {
      log(JSON.stringify({ event: 'ignored', reason: 'not an alarm' }))
      return
    }
    const state = event?.alarmData?.state?.value
    if (state !== 'ALARM') {
      log(JSON.stringify({ event: 'ignored', alarm: event?.alarmData?.alarmName, state }))
      return
    }
    // 실패하면 던진다 → 경보의 비동기 호출을 Lambda가 다시 시도한다
    await client.send(makeCommand('PutFunctionConcurrency', { FunctionName: functionName, ReservedConcurrentExecutions: 0 }))
    log(JSON.stringify({ event: 'stopped', target: functionName, alarm: event.alarmData.alarmName }))
  }
}
