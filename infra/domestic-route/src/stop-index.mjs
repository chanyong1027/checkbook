// 자동 차단 함수의 Lambda 진입점(핸들러 이름 stop-index.handler). AWS SDK는 Lambda Node 런타임에 들어 있다.
// 환경변수 TARGET_FUNCTION: 차단할 함수 이름
import { LambdaClient, PutFunctionConcurrencyCommand } from '@aws-sdk/client-lambda'
import { createStopHandler } from './stop.mjs'

const COMMANDS = { PutFunctionConcurrency: PutFunctionConcurrencyCommand }

export const handler = createStopHandler({
  client: new LambdaClient({}),
  functionName: process.env.TARGET_FUNCTION,
  makeCommand: (name, input) => new COMMANDS[name](input),
})
