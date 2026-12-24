import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { clearRateLimitScanCacheForTests, detectActiveRateLimits } from './rate-limit'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function fmtUtc(ms: number): string {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
}

function fmtLogTs(ms: number): string {
  const d = new Date(ms)
  const mmm = String(d.getMilliseconds()).padStart(3, '0')
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${mmm}`
}

function identityLine(ms: number, uid: string, domain: string): string {
  return `[${fmtLogTs(ms)}] [Info] [pid=1] [CloudProductManager]  fetch cloud product request headers: {"authorization":"***","x-domain":"${domain}","x-user-id":"${uid}"}`
}

function modelErrorLine(ms: number, model: string): string {
  return `[${fmtLogTs(ms)}] [Error] [ModelProvider] {"model":"${model}","error_category":"quota","error_subcategory":"quota_token_limit","http_status_code":429,"retryable":false,"conversation_id":"01a27422-f43b-7cd5-bcbf-2a96ef881def"}`
}

function persistent429Line(ms: number, resetAtMs: number): string {
  return `[${fmtLogTs(ms)}] [Info] [pid=1812] [AgentService] stream loop failed: 429 usage exceeds frequency limit, but don't worry, your usage will reset at ${fmtUtc(resetAtMs)} UTC+0, alternatively, you can switch to the other models to continue using it. (01a27d42224371f2adc43c12ebcb8eaf/01a27422-f43b-7cd5-bcbf-2a96ef881def)`
}

function transient429Line(ms: number): string {
  return `[${fmtLogTs(ms)}] [Warn] [ModelProvider] Request-level failure before generation, backing off and retrying: agent=cli, requestId=req-1, status=429, attempt=1/8, delayMs=1045`
}

function makeHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cb-ratelimit-'))
  fs.mkdirSync(path.join(dir, 'logs', '2026-12-16'), { recursive: true })
  return dir
}

function writeLog(home: string, name: string, lines: string[]): string {
  const file = path.join(home, 'logs', '2026-12-16', name)
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  return file
}

afterEach(() => {
  clearRateLimitScanCacheForTests()
})

test('detects persistent 429 and attributes it to the account active at that time', () => {
  const home = makeHome()
  try {
    const base = new Date(2026, 11, 16, 13, 0, 0).getTime()
    const resetAt = base + 6 * 60 * 60_000
    const now = base + 30 * 60_000
    writeLog(home, 'gemini优化__abc.log', [
      identityLine(base, 'uid-ai-1', 'www.codebuddy.ai'),
      transient429Line(base + 5_000),
      modelErrorLine(base + 10_000, 'deepseek-v4.1-flash'),
      persistent429Line(base + 16_000, resetAt),
      identityLine(base + 30_000, 'uid-ai-2', 'www.codebuddy.ai')
    ])

    const events = detectActiveRateLimits(now, home)
    assert.deepEqual(Object.keys(events), ['uid-ai-1@www.codebuddy.ai'])
    const ev = events['uid-ai-1@www.codebuddy.ai']
    assert.equal(ev.resetAt, resetAt)
    assert.equal(ev.detectedAt, base + 16_000)
    assert.equal(ev.model, 'deepseek-v4.1-flash')
    assert.equal(ev.sessionId, '01a27422-f43b-7cd5-bcbf-2a96ef881def')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('ignores transient retry 429 and expires once resetAt has passed', () => {
  const home = makeHome()
  try {
    const base = new Date(2026, 11, 16, 13, 0, 0).getTime()
    const resetAt = base + 60 * 60_000
    writeLog(home, 'only-transient.log', [
      identityLine(base, 'uid-ai-1', 'www.codebuddy.ai'),
      transient429Line(base + 5_000)
    ])
    writeLog(home, 'persistent.log', [
      identityLine(base, 'uid-ai-2', 'www.codebuddy.ai'),
      persistent429Line(base + 10_000, resetAt)
    ])

    const before = detectActiveRateLimits(resetAt - 1, home)
    assert.deepEqual(Object.keys(before), ['uid-ai-2@www.codebuddy.ai'])
    assert.equal(before['uid-ai-2@www.codebuddy.ai'].model, undefined)

    const after = detectActiveRateLimits(resetAt, home)
    assert.deepEqual(after, {})
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('incremental append keeps the latest reset per account and follows identity switches', () => {
  const home = makeHome()
  try {
    const base = new Date(2026, 11, 16, 13, 0, 0).getTime()
    const now = base + 60 * 60_000
    const firstReset = base + 2 * 60 * 60_000
    const secondReset = base + 4 * 60 * 60_000
    const file = writeLog(home, 'book__def.log', [
      identityLine(base, 'uid-ai-1', 'www.codebuddy.ai'),
      persistent429Line(base + 10_000, firstReset)
    ])

    const first = detectActiveRateLimits(now, home)
    assert.equal(first['uid-ai-1@www.codebuddy.ai'].resetAt, firstReset)

    // 同一日志后续切到另一个账号，再次触发 429（恢复时间更晚）
    fs.appendFileSync(
      file,
      [
        identityLine(base + 20_000, 'uid-ai-2', 'www.codebuddy.ai'),
        modelErrorLine(base + 30_000, 'deepseek-v4.1-flash'),
        persistent429Line(base + 35_000, secondReset),
        persistent429Line(base + 40_000, firstReset + 60_000)
      ].join('\n') + '\n',
      'utf8'
    )

    const second = detectActiveRateLimits(now, home)
    assert.deepEqual(Object.keys(second).sort(), [
      'uid-ai-1@www.codebuddy.ai',
      'uid-ai-2@www.codebuddy.ai'
    ])
    assert.equal(second['uid-ai-1@www.codebuddy.ai'].resetAt, firstReset)
    assert.equal(second['uid-ai-2@www.codebuddy.ai'].resetAt, secondReset)
    assert.equal(second['uid-ai-2@www.codebuddy.ai'].model, 'deepseek-v4.1-flash')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
