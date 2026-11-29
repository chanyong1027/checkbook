// 국내 요청 경로: 운영 서버에서 닿지 않는 일부 전자도서관 사이트에, 국내 리전에서 대신 GET 한 번을 보내고 응답을 돌려준다.
// 결정: notes/decisions/2026-11-29-전자도서관-서울중계-설계-결정카드.md (카드 1·2·3)
//
// 요청(앱 → 함수 주소): GET, 헤더 x-route-key(공유 비밀), x-route-target(대상 주소), x-route-deadline-ms(앱에 남은 마감)
// 응답:
//   - 함수 자신이 거절: 403 {"error":"forbidden"|"not_allowed"}, 405. 이때 대상에는 요청하지 않는다
//   - 대상에 요청함: 항상 200. 대상의 결과는 헤더로 알린다
//       x-route-upstream-status(대상 HTTP 상태) + 본문 gzip(base64, Lambda가 풀어서 보냄), 또는
//       x-route-upstream-error = timeout | dns | connect | tls | too_large | blocked_address | encoding
//   그래서 앱은 "200이 아님 = 경로 자체의 실패", "200 = 대상의 결과"로 나눠 읽는다
// 리다이렉트는 따라가지 않는다(대상 주소는 DB에 최종 주소로 둔다). 로그에는 출처·경로·결과·시간만 남기고 쿼리(검색어)는 남기지 않는다.
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import net from 'node:net'
import zlib from 'node:zlib'
import { createHash, timingSafeEqual } from 'node:crypto'

// 앱(KyoboELibClient HEADERS)과 같은 헤더 — 교보 호스팅은 UA가 없으면 400
const UPSTREAM_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
  'Accept-Language': 'ko,en-US;q=0.9',
  'Accept': 'text/html,application/xhtml+xml',
}
// 앱이 부르는 경로만(검색 갈래 두 개와 robots.txt). URL 파서가 '..'를 먼저 풀어 준다
const ALLOWED_PATHS = new Set(['/robots.txt', '/search/searchList.ink', '/elibrary-front/search/searchList.ink'])
const MIN_KEY_LENGTH = 24
const DEFAULT_DEADLINE_MS = 4700
const DEADLINE_MARGIN_MS = 300 // 응답이 앱까지 돌아가는 시간

// 대상 이름이 내부 주소로 풀리면 요청하지 않는다(대상 DNS가 바뀌어 함수 실행 환경 안쪽을 부르게 되는 일을 막는다)
const PRIVATE = new net.BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) PRIVATE.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) {
  PRIVATE.addSubnet(address, prefix, 'ipv6')
}

function isPrivate(address, family) {
  if (family === 6 || address.includes(':')) {
    const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
    if (mapped) return PRIVATE.check(mapped[1], 'ipv4')
    return PRIVATE.check(address, 'ipv6')
  }
  return PRIVATE.check(address, 'ipv4')
}

function guardedLookup(baseLookup) {
  return (hostname, options, callback) => {
    baseLookup(hostname, options, (err, address, family) => {
      if (err) return callback(err)
      const list = Array.isArray(address) ? address : [{ address, family }]
      if (list.some((a) => isPrivate(a.address, a.family))) {
        const blocked = new Error('blocked address for ' + hostname)
        blocked.code = 'EBLOCKED'
        return callback(blocked)
      }
      callback(null, address, family)
    })
  }
}

function digest(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest()
}

function normalizeOrigin(raw, allowIpLiteral) {
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash || raw.replace(/\/$/, '') !== url.origin) {
    throw new Error('허용 출처는 스킴://호스트[:포트]만 쓴다: ' + raw)
  }
  // IP로 적은 출처는 Node가 이름 풀기(lookup)를 건너뛰어 내부 주소 검사를 받지 않는다 → 이름으로만 받는다
  if (!allowIpLiteral && net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new Error('허용 출처는 IP가 아니라 이름으로 쓴다: ' + raw)
  }
  return url.origin
}

function errorKind(err) {
  if (err.code === 'EBLOCKED') return 'blocked_address'
  if (err.code === 'ETOOLARGE') return 'too_large'
  if (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ABORT_ERR') return 'timeout'
  if (err.syscall === 'getaddrinfo' || ['ENOTFOUND', 'EAI_AGAIN'].includes(err.code)) return 'dns'
  if (typeof err.code === 'string' && /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO|DEPTH_ZERO/.test(err.code)) return 'tls'
  return 'connect'
}

function reply(statusCode, payload) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify(payload),
    isBase64Encoded: false,
  }
}

function upstreamError(kind) {
  return {
    statusCode: 200,
    headers: { 'x-route-upstream-error': kind, 'cache-control': 'no-store' },
    body: '',
    isBase64Encoded: false,
  }
}

function forbiddenMetric() {
  // CloudWatch 임베디드 지표 형식(EMF): 로그 한 줄이 DomesticRoute/Forbidden 지표가 된다
  return JSON.stringify({
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{ Namespace: 'DomesticRoute', Dimensions: [[]], Metrics: [{ Name: 'Forbidden', Unit: 'Count' }] }],
    },
    Forbidden: 1,
  })
}

export function createHandler({
  key,
  allowedOrigins,
  allowPrivateAddresses = false,
  lookup = dns.lookup,
  maxUpstreamTimeoutMs = 5500,
  maxBodyBytes = 2 * 1024 * 1024,
  // console.log는 Lambda Node 런타임에서 줄 앞에 시각·요청 ID를 붙인다 — EMF(지표) 줄은 JSON만 있어야 하므로 stdout에 그대로 쓴다
  log = (line) => process.stdout.write(line + '\n'),
}) {
  if (typeof key !== 'string' || key.length < MIN_KEY_LENGTH) throw new Error(`비밀은 ${MIN_KEY_LENGTH}자 이상이어야 한다`)
  const origins = new Set((allowedOrigins || []).map((o) => normalizeOrigin(o, allowPrivateAddresses)))
  if (origins.size === 0) throw new Error('허용 출처가 비어 있다')
  const keyDigest = digest(key)
  const resolve = allowPrivateAddresses ? lookup : guardedLookup(lookup)

  function fetchOnce(target, timeoutMs) {
    const client = target.protocol === 'https:' ? https : http
    return new Promise((resolvePromise) => {
      const req = client.get(target, {
        headers: UPSTREAM_HEADERS,
        lookup: resolve,
        // 연결을 남겨 두지 않는다(Node 19+ 기본 에이전트는 keep-alive) — 함수가 멈춘 사이 대상이 닫은 연결을 다시 쓰다 끊기지 않게
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
      }, (res) => {
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > maxBodyBytes) {
            const tooLarge = new Error('body too large')
            tooLarge.code = 'ETOOLARGE'
            res.destroy(tooLarge)
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => resolvePromise({ res, body: Buffer.concat(chunks) }))
        res.on('error', (err) => resolvePromise({ error: errorKind(err) }))
      })
      req.on('error', (err) => resolvePromise({ error: errorKind(err) }))
    })
  }

  return async function handler(event) {
    const headers = event?.headers || {}
    const method = event?.requestContext?.http?.method || 'GET'

    if (!timingSafeEqual(digest(headers['x-route-key']), keyDigest)) {
      log(forbiddenMetric())
      return reply(403, { error: 'forbidden' })
    }
    if (method !== 'GET') return reply(405, { error: 'method_not_allowed' })

    let target
    try {
      target = new URL(headers['x-route-target'])
    } catch {
      log(JSON.stringify({ event: 'not_allowed' }))
      return reply(403, { error: 'not_allowed' })
    }
    if (target.username || target.password || !origins.has(target.origin) || !ALLOWED_PATHS.has(target.pathname)) {
      log(JSON.stringify({ event: 'not_allowed', origin: origins.has(target.origin) ? target.origin : undefined }))
      return reply(403, { error: 'not_allowed' })
    }

    // 헤더가 없거나 숫자가 아니면 기본값. 숫자인데 응답 여유도 안 남았으면(0·음수 포함) 도서관에 보내지 않는다 — 앱은 이미 포기했다
    const raw = headers['x-route-deadline-ms']
    const deadline = raw === undefined || raw === '' ? NaN : Number(raw)
    const budget = Number.isFinite(deadline) ? deadline : DEFAULT_DEADLINE_MS
    // 정수 ms로 쓴다(AbortSignal.timeout은 정수만 받아 소수면 RangeError). 1ms도 안 남으면 보내지 않는다
    const timeoutMs = Math.min(maxUpstreamTimeoutMs, Math.floor(budget - DEADLINE_MARGIN_MS))
    if (!(timeoutMs >= 1)) {
      log(JSON.stringify({ event: 'upstream', origin: target.origin, path: target.pathname, error: 'timeout', ms: 0, skipped: true }))
      return upstreamError('timeout')
    }

    const started = Date.now()
    const result = await fetchOnce(target, timeoutMs)
    const ms = Date.now() - started
    if (result.error) {
      log(JSON.stringify({ event: 'upstream', origin: target.origin, path: target.pathname, error: result.error, ms }))
      return upstreamError(result.error)
    }

    const { res, body } = result
    // 압축을 요청하지 않았는데 압축해 보낸 대상 — 그대로 다시 압축하면 앱이 압축된 바이트를 본문으로 읽는다
    const encoding = (res.headers['content-encoding'] || 'identity').toLowerCase()
    if (encoding !== 'identity') {
      log(JSON.stringify({ event: 'upstream', origin: target.origin, path: target.pathname, status: res.statusCode, error: 'encoding', ms }))
      return upstreamError('encoding')
    }
    log(JSON.stringify({ event: 'upstream', origin: target.origin, path: target.pathname, status: res.statusCode, ms, bytes: body.length }))
    const out = {
      'content-encoding': 'gzip',
      'content-type': res.headers['content-type'] || 'application/octet-stream',
      'cache-control': 'no-store',
      'x-route-upstream-status': String(res.statusCode),
    }
    if (res.headers['content-type']) out['x-route-upstream-type'] = res.headers['content-type']
    if (res.headers.location) out['x-route-upstream-location'] = res.headers.location
    return { statusCode: 200, headers: out, body: zlib.gzipSync(body).toString('base64'), isBase64Encoded: true }
  }
}
