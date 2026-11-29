// Lambda 진입점(핸들러 이름 index.handler). 설정은 함수 환경변수에서 읽는다:
//   ROUTE_KEY       공유 비밀(24자 이상). 서버 .env의 같은 값
//   ALLOWED_ORIGINS 쉼표로 나눈 출처 목록(스킴://호스트[:포트]). 배포 스크립트가 대상 목록 파일에서 넣는다
// 설정이 비거나 틀리면 함수가 시작하지 않는다 → 앱에는 경로 실패로 보인다(모두 거절하는 조용한 실패를 막음)
import { createHandler } from './route.mjs'

export const handler = createHandler({
  key: process.env.ROUTE_KEY,
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
})
