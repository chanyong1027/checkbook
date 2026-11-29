// 국내 요청 경로 함수 시험. 실제 사이트에는 요청하지 않고 127.0.0.1에 띄운 가짜 대상 서버만 쓴다.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import { createHandler } from '../src/route.mjs'

const KEY = 'test-key-0123456789abcdef'
let server
let origin
let seen = []

before(async () => {
  server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers })
    if (req.url.startsWith('/search/searchList.ink')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end('<html>검색 결과 fnContentClick(this, \'a\')</html>')
    }
    if (req.url === '/robots.txt') { res.writeHead(404); return res.end() }
    if (req.url.startsWith('/elibrary-front/search/searchList.ink?moved')) {
      res.writeHead(302, { location: '/somewhere-else' }); return res.end()
    }
    if (req.url.startsWith('/elibrary-front/search/searchList.ink?slow')) {
      setTimeout(() => { res.writeHead(200); res.end('late') }, 3000); return
    }
    if (req.url.startsWith('/elibrary-front/search/searchList.ink?trickle')) {
      // 헤더는 바로, 본문은 조금씩 — 본문을 받는 동안에도 마감이 걸려야 한다
      res.writeHead(200, { 'content-type': 'text/html' })
      const timer = setInterval(() => res.write('.'), 100)
      res.on('close', () => clearInterval(timer))
      return
    }
    if (req.url.startsWith('/elibrary-front/search/searchList.ink?gzipped')) {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
      return res.end(zlib.gzipSync('<html>압축</html>'))
    }
    if (req.url.startsWith('/elibrary-front/search/searchList.ink?big')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end('x'.repeat(2 * 1024 * 1024 + 1))
    }
    res.writeHead(500); res.end('unexpected path')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
})

after(() => server.close())
beforeEach(() => { seen = [] })

function make(overrides = {}) {
  const logs = []
  const handler = createHandler({
    key: KEY,
    allowedOrigins: [origin, 'http://lib.example'],
    allowPrivateAddresses: true,
    log: (line) => logs.push(line),
    ...overrides,
  })
  return { handler, logs }
}

// opts에 key를 아예 안 넘기면 올바른 비밀, key: undefined를 넘기면 헤더 없음
function event(target, opts = {}) {
  const key = 'key' in opts ? opts.key : KEY
  const deadline = 'deadline' in opts ? opts.deadline : '4000'
  const method = opts.method || 'GET'
  const headers = {}
  if (key !== undefined) headers['x-route-key'] = key
  if (target !== undefined) headers['x-route-target'] = target
  if (deadline !== undefined) headers['x-route-deadline-ms'] = deadline
  return { headers, requestContext: { http: { method } } }
}

function body(res) {
  return zlib.gunzipSync(Buffer.from(res.body, 'base64')).toString('utf8')
}

const SEARCH = () => origin + '/search/searchList.ink?schClst=all&schDvsn=000&schTxt=%ED%95%9C%EA%B0%95'

test('비밀이 없거나 틀리면 403이고 대상에 요청하지 않는다', async () => {
  const { handler, logs } = make()
  for (const key of [undefined, '', 'wrong', KEY + 'x']) {
    const res = await handler(event(SEARCH(), { key }))
    assert.equal(res.statusCode, 403)
    assert.equal(JSON.parse(res.body).error, 'forbidden')
  }
  assert.equal(seen.length, 0)
  // 거절 횟수를 지표로 남긴다(EMF) — 카드 1의 (c) 전환 기준. 경보(deploy.ps1)가 보는 이름공간·지표 이름과 같아야 한다
  const metrics = logs.map((l) => JSON.parse(l)).filter((m) => m._aws)
  assert.equal(metrics.length, 4)
  for (const m of metrics) {
    assert.equal(m._aws.CloudWatchMetrics[0].Namespace, 'DomesticRoute')
    assert.deepEqual(m._aws.CloudWatchMetrics[0].Metrics, [{ Name: 'Forbidden', Unit: 'Count' }])
    assert.deepEqual(m._aws.CloudWatchMetrics[0].Dimensions, [[]])
    assert.equal(m.Forbidden, 1)
    assert.equal(typeof m._aws.Timestamp, 'number')
  }
})

test('허용 목록 밖 출처·경로·형식은 403이고 대상에 요청하지 않는다', async () => {
  const { handler } = make()
  const port = new URL(origin).port
  const rejected = [
    'http://evil.example/search/searchList.ink',
    `http://127.0.0.1:${Number(port) + 1}/search/searchList.ink`, // 같은 호스트 다른 포트
    `https://127.0.0.1:${port}/search/searchList.ink`, // 다른 스킴
    origin + '/admin',
    origin + '/search/searchList.ink/../admin',
    origin + '/search/other.ink',
    `http://user:pw@127.0.0.1:${port}/search/searchList.ink`,
    'file:///etc/passwd',
    'not a url',
    undefined,
  ]
  for (const target of rejected) {
    const res = await handler(event(target))
    assert.equal(res.statusCode, 403, String(target))
    assert.equal(JSON.parse(res.body).error, 'not_allowed', String(target))
  }
  assert.equal(seen.length, 0)
})

test('GET이 아니면 405', async () => {
  const { handler } = make()
  const res = await handler(event(SEARCH(), { method: 'POST' }))
  assert.equal(res.statusCode, 405)
  assert.equal(seen.length, 0)
})

test('허용된 검색은 앱과 같은 헤더로 한 번 보내고 본문을 gzip으로 돌려준다', async () => {
  const { handler, logs } = make()
  const res = await handler(event(SEARCH()))
  assert.equal(res.statusCode, 200)
  assert.equal(res.isBase64Encoded, true)
  assert.equal(res.headers['content-encoding'], 'gzip')
  assert.equal(res.headers['x-route-upstream-status'], '200')
  assert.equal(res.headers['x-route-upstream-type'], 'text/html; charset=utf-8')
  assert.match(body(res), /fnContentClick/)
  assert.equal(seen.length, 1)
  assert.match(seen[0].headers['user-agent'], /^Mozilla\/5\.0/)
  assert.equal(seen[0].headers['accept-language'], 'ko,en-US;q=0.9')
  // 연결을 남겨 두지 않는다 — 함수가 멈춘 사이 대상이 닫은 낡은 연결을 다시 쓰다 끊기는 일을 막는다
  assert.equal(seen[0].headers.connection, 'close')
  // 로그에 검색어(쿼리)를 남기지 않는다
  assert.ok(logs.every((l) => !l.includes('schTxt') && !l.includes('%ED%95%9C')), logs.join('\n'))
})

test('robots.txt도 허용하고, 대상의 404는 상태로 그대로 알린다', async () => {
  const { handler } = make()
  const res = await handler(event(origin + '/robots.txt'))
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-route-upstream-status'], '404')
})

test('리다이렉트는 따라가지 않고 상태와 위치를 알린다', async () => {
  const { handler } = make()
  const res = await handler(event(origin + '/elibrary-front/search/searchList.ink?moved'))
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-route-upstream-status'], '302')
  assert.equal(res.headers['x-route-upstream-location'], '/somewhere-else')
  assert.equal(seen.length, 1)
})

// 마감이 깨지면 끝없이 멈추므로 시험 자체에 시간 제한을 건다
test('넘겨받은 마감 안에 끝나지 않으면 timeout으로 알린다(첫 응답 전·본문 받는 중 모두)', { timeout: 5000 }, async () => {
  const { handler, logs } = make()
  for (const path of ['/elibrary-front/search/searchList.ink?slow&schTxt=secret', '/elibrary-front/search/searchList.ink?trickle&schTxt=secret']) {
    const started = Date.now()
    const res = await handler(event(origin + path, { deadline: '1000' }))
    const elapsed = Date.now() - started
    assert.equal(res.statusCode, 200, path)
    assert.equal(res.headers['x-route-upstream-error'], 'timeout', path)
    // 마감 1초 − 여유 300ms 근처에서 끊는다
    assert.ok(elapsed < 1000, `${path} elapsed ${elapsed}ms`)
  }
  // 실패 경로의 로그에도 검색어를 남기지 않는다
  assert.ok(logs.every((l) => !l.includes('secret') && !l.includes('schTxt')), logs.join('\n'))
})

test('대상이 압축해 보내면(요청하지 않았는데) 두 번 압축하지 않고 encoding으로 알린다', async () => {
  const { handler } = make()
  const res = await handler(event(origin + '/elibrary-front/search/searchList.ink?gzipped'))
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-route-upstream-error'], 'encoding')
})

test('마감 헤더가 없거나 숫자가 아니면 기본값을 쓰고, 상한을 넘지 않는다', async () => {
  const { handler } = make({ maxUpstreamTimeoutMs: 800 })
  for (const deadline of [undefined, 'abc', '12abc', '999999']) {
    const started = Date.now()
    const res = await handler(event(origin + '/elibrary-front/search/searchList.ink?slow', { deadline }))
    assert.equal(res.headers['x-route-upstream-error'], 'timeout', String(deadline))
    assert.ok(Date.now() - started < 1500, String(deadline))
  }
})

// 외부 검증(11-29) 인수 시험: 마감이 이미 지났거나 응답 여유(300ms)도 안 남았으면 도서관에 보내지 않는다.
// 전에는 0이 "헤더 없음"과 같이 기본값 4.7초가 되고, 1ms도 최소 100ms를 받아 마감 뒤에 도서관을 불렀다
test('남은 마감이 응답 여유 이하이면 도서관에 보내지 않고 바로 timeout', async () => {
  const { handler } = make()
  for (const deadline of ['0', '1', '300', '-5']) {
    const started = Date.now()
    const res = await handler(event(SEARCH(), { deadline }))
    assert.equal(res.statusCode, 200, deadline)
    assert.equal(res.headers['x-route-upstream-error'], 'timeout', deadline)
    assert.ok(Date.now() - started < 50, deadline)
  }
  assert.equal(seen.length, 0)
})

// CodeRabbit(#104) 인수 시험: 소수 마감이면 AbortSignal.timeout이 정수만 받아 RangeError로 함수가 죽었다
test('마감이 소수여도 정수 밀리초로 바꿔 요청하고, 1ms도 안 남으면 보내지 않는다', async () => {
  const { handler } = make()
  const ok = await handler(event(SEARCH(), { deadline: '1000.5' }))
  assert.equal(ok.headers['x-route-upstream-status'], '200')
  assert.equal(seen.length, 1)
  const skipped = await handler(event(SEARCH(), { deadline: '300.5' }))
  assert.equal(skipped.headers['x-route-upstream-error'], 'timeout')
  assert.equal(seen.length, 1)
})

test('마감 헤더가 없을 때만 기본값을 쓴다(빈 값도 없음으로 본다)', async () => {
  const { handler } = make()
  for (const deadline of [undefined, '']) {
    const res = await handler(event(SEARCH(), { deadline }))
    assert.equal(res.headers['x-route-upstream-status'], '200', String(deadline))
  }
  assert.equal(seen.length, 2)
})

test('접속이 거절되면 connect로 알린다', async () => {
  const closed = http.createServer()
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve))
  const port = closed.address().port
  await new Promise((resolve) => closed.close(resolve))
  const target = `http://127.0.0.1:${port}`
  const { handler } = make({ allowedOrigins: [target] })
  const res = await handler(event(target + '/search/searchList.ink?x'))
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-route-upstream-error'], 'connect')
})

test('이름이 풀리지 않으면 dns로 알린다', async () => {
  const { handler } = make({
    lookup: (hostname, options, callback) => {
      const err = new Error('getaddrinfo ENOTFOUND ' + hostname)
      err.code = 'ENOTFOUND'
      callback(err)
    },
  })
  const res = await handler(event('http://lib.example/search/searchList.ink?x'))
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-route-upstream-error'], 'dns')
})

test('허용된 이름이라도 내부 주소로 풀리면 요청하지 않는다', async () => {
  const port = new URL(origin).port
  for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '192.168.1.1', '172.16.0.1', '::1', '0.0.0.0']) {
    const { handler } = make({
      allowedOrigins: [`http://lib.example:${port}`],
      allowPrivateAddresses: false,
      lookup: (hostname, options, callback) => {
        const family = address.includes(':') ? 6 : 4
        if (options && options.all) return callback(null, [{ address, family }])
        callback(null, address, family)
      },
    })
    const res = await handler(event(`http://lib.example:${port}/search/searchList.ink?x`))
    assert.equal(res.headers['x-route-upstream-error'], 'blocked_address', address)
  }
  assert.equal(seen.length, 0)
})

test('본문이 상한을 넘으면 too_large로 알리고 본문을 돌려주지 않는다', async () => {
  const { handler } = make()
  const res = await handler(event(origin + '/elibrary-front/search/searchList.ink?big'))
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-route-upstream-error'], 'too_large')
  assert.ok(!res.body || res.body.length < 1000)
})

test('설정이 비면 시작하지 않는다(모두 거절하는 조용한 실패를 막는다)', () => {
  assert.throws(() => createHandler({ key: '', allowedOrigins: [origin] }))
  assert.throws(() => createHandler({ key: 'short', allowedOrigins: [origin] }))
  assert.throws(() => createHandler({ key: KEY, allowedOrigins: [] }))
  assert.throws(() => createHandler({ key: KEY, allowedOrigins: ['http://ok.example/path'] }))
})

test('운영 설정에서는 IP 주소 출처를 받지 않는다(IP는 이름 풀기를 건너뛰어 내부 주소 검사를 피한다)', () => {
  for (const ipOrigin of ['http://127.0.0.1:8080', 'http://10.0.0.1', 'http://[::1]:8080', 'http://203.0.113.5']) {
    assert.throws(() => createHandler({ key: KEY, allowedOrigins: [ipOrigin] }), /IP/, ipOrigin)
  }
})

test('진입점은 환경변수의 쉼표 목록을 출처로 읽는다', async () => {
  process.env.ROUTE_KEY = KEY
  process.env.ALLOWED_ORIGINS = ' http://lib.example , https://other.example:8443,,'
  const { handler } = await import('../src/index.mjs?entry')
  const res = await handler(event('https://other.example:8443/robots.txt', { key: 'wrong' }))
  assert.equal(res.statusCode, 403) // 비밀 확인이 먼저 — 진입점이 시작했다는 것
  const notAllowed = await handler(event('https://third.example/robots.txt'))
  assert.equal(JSON.parse(notAllowed.body).error, 'not_allowed')
})
