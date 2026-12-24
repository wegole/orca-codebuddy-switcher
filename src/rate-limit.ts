import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { RateLimitEvent } from './protocol'

/**
 * 429 持续事件（deepseek 用量上限等）探测。
 *
 * 数据源：CodeBuddy CLI 日志 `~/.codebuddy/logs/<YYYY-MM-DD>/<工作区>__<hash>.log`。
 * - 账号归属：日志里的 `fetch cloud product request headers` 行带 `x-user-id` / `x-domain`
 *   （形如 `"x-user-id":"<uid>","x-domain":"www.codebuddy.ai"`），按时间取该 429 之前最近的一条；
 * - 429 事件：`... 429 usage exceeds frequency limit, ... your usage will reset at
 *   YYYY-MM-DD HH:MM:SS UTC+8 ...` 行，解析出恢复时间；前一条 `http_status_code":429` 行带模型名；
 * - 同一账号重复触发只保留恢复时间最晚的一条；`resetAt <= now` 自动过期。
 *
 * 日志按字节偏移增量读取，worker 进程内缓存每个文件的解析状态，刷新成本只跟新增日志量有关。
 */

type IdentityEntry = { ts: number; accountId: string }
type LogEvent = { ts: number; resetAt: number; model?: string; sessionId?: string }

type LogFileState = {
  offset: number
  identities: IdentityEntry[]
  events: LogEvent[]
  last429Model?: { ts: number; model: string }
}

const MAX_LOG_AGE_MS = 48 * 60 * 60 * 1000
const MODEL_LOOKBACK_MS = 15_000

const fileStates = new Map<string, LogFileState>()

const TS_RE = /^\[(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/
const UID_RE = /"x-user-id":"([^"]+)"/
const DOMAIN_RE = /"x-domain":"([^"]+)"/
const MODEL_RE = /"model":"([^"]+)"/
const RESET_RE = /usage will reset at (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?: UTC([+-]\d{1,2})(?::(\d{2}))?)?/
const SESSION_RE = /\(([0-9a-f]{16,})\/([0-9a-f-]{16,})\)/

function parseLogTs(line: string): number | null {
  const m = TS_RE.exec(line)
  if (!m) return null
  const ms = m[7] ? Number(m[7].padEnd(3, '0')) : 0
  const ts = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
    ms
  ).getTime()
  return Number.isFinite(ts) ? ts : null
}

function parseResetAt(line: string): number | null {
  const m = RESET_RE.exec(line)
  if (!m) return null
  const utcMs = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  )
  if (m[7]) {
    const sign = m[7].startsWith('-') ? -1 : 1
    const hh = Math.abs(Number(m[7]))
    const mm = m[8] ? Number(m[8]) : 0
    return utcMs - sign * (hh * 60 + mm) * 60_000
  }
  // 没写时区时按本地时间解析
  return new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  ).getTime()
}

function processLines(lines: string[], st: LogFileState): void {
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line) continue

    if (line.indexOf('"x-user-id":"') !== -1) {
      const ts = parseLogTs(line)
      const uid = UID_RE.exec(line)?.[1]
      const domain = DOMAIN_RE.exec(line)?.[1]
      if (ts !== null && uid && domain) {
        const accountId = `${uid}@${domain}`
        const last = st.identities[st.identities.length - 1]
        if (!last || last.accountId !== accountId) {
          st.identities.push({ ts, accountId })
        }
      }
      continue
    }

    if (line.indexOf('http_status_code":429') !== -1) {
      const ts = parseLogTs(line)
      const model = MODEL_RE.exec(line)?.[1]
      if (ts !== null && model) {
        st.last429Model = { ts, model }
      }
      continue
    }

    if (line.indexOf('usage will reset at') !== -1) {
      // 只认「429 usage exceeds frequency limit」这类持续用量上限事件；
      // 普通限流重试（backing off and retrying）没有 reset 时间，直接忽略。
      if (line.indexOf('429 usage exceeds frequency limit') === -1) continue
      const ts = parseLogTs(line)
      const resetAt = parseResetAt(line)
      if (ts === null || resetAt === null || !Number.isFinite(resetAt)) continue
      const model =
        st.last429Model && Math.abs(ts - st.last429Model.ts) <= MODEL_LOOKBACK_MS
          ? st.last429Model.model
          : undefined
      const sm = SESSION_RE.exec(line)
      st.events.push({ ts, resetAt, model, sessionId: sm ? sm[2] : undefined })
    }
  }
}

function scanLogFile(filePath: string, size: number): LogFileState {
  let st = fileStates.get(filePath)
  if (!st || size < st.offset) {
    st = { offset: 0, identities: [], events: [] }
    fileStates.set(filePath, st)
  }
  if (size <= st.offset) return st

  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(size - st.offset)
    let read = 0
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, st.offset + read)
      if (n <= 0) break
      read += n
    }
    const chunk = buf.subarray(0, read)
    const lastNl = chunk.lastIndexOf(0x0a)
    if (lastNl >= 0) {
      const text = chunk.subarray(0, lastNl).toString('utf8')
      st.offset += lastNl + 1
      processLines(text.split('\n'), st)
    }
  } finally {
    fs.closeSync(fd)
  }
  return st
}

function findAccountAt(identities: IdentityEntry[], ts: number): string | null {
  let lo = 0
  let hi = identities.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (identities[mid].ts <= ts) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found >= 0 ? identities[found].accountId : null
}

function listRecentLogFiles(home: string, nowMs: number): string[] {
  const logsRoot = path.join(home, 'logs')
  let dayDirs: string[]
  try {
    dayDirs = fs.readdirSync(logsRoot)
  } catch {
    return []
  }
  const cutoff = nowMs - MAX_LOG_AGE_MS
  const files: string[] = []
  for (const dir of dayDirs) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dir)) continue
    const dayPath = path.join(logsRoot, dir)
    let entries: string[]
    try {
      entries = fs.readdirSync(dayPath)
    } catch {
      continue
    }
    for (const name of entries) {
      if (!name.endsWith('.log')) continue
      const full = path.join(dayPath, name)
      try {
        const stat = fs.statSync(full)
        if (stat.isFile() && stat.size > 0 && stat.mtimeMs >= cutoff) {
          files.push(full)
        }
      } catch {
        // 文件可能刚好被轮转，跳过
      }
    }
  }
  return files
}

export function resolveCodeBuddyHome(override?: string): string {
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim())
  }
  return path.join(os.homedir(), '.codebuddy')
}

/**
 * 扫描 CodeBuddy 日志，返回当前仍在持续（resetAt > now）的 429 事件，key 为 `uid@domain`。
 */
export function detectActiveRateLimits(
  nowMs: number = Date.now(),
  home: string = resolveCodeBuddyHome()
): Record<string, RateLimitEvent> {
  const files = listRecentLogFiles(home, nowMs)
  const activeFiles = new Set(files)
  for (const key of fileStates.keys()) {
    if (!activeFiles.has(key)) fileStates.delete(key)
  }

  const out: Record<string, RateLimitEvent> = {}
  for (const filePath of files) {
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch {
      continue
    }
    if (!stat.isFile() || stat.size === 0) continue

    let st: LogFileState
    try {
      st = scanLogFile(filePath, stat.size)
    } catch {
      continue
    }
    if (st.events.length === 0 || st.identities.length === 0) continue

    // 丢弃已过期很久的事件，避免长时间运行的 worker 状态无限增长
    if (st.events.length > 32) {
      st.events = st.events.filter((ev) => ev.resetAt > nowMs - 60 * 60 * 1000)
    }

    for (const ev of st.events) {
      if (ev.resetAt <= nowMs) continue
      const accountId = findAccountAt(st.identities, ev.ts)
      if (!accountId) continue
      const prev = out[accountId]
      if (
        !prev ||
        ev.resetAt > prev.resetAt ||
        (ev.resetAt === prev.resetAt && ev.ts > prev.detectedAt)
      ) {
        out[accountId] = {
          resetAt: ev.resetAt,
          detectedAt: ev.ts,
          ...(ev.model ? { model: ev.model } : {}),
          ...(ev.sessionId ? { sessionId: ev.sessionId } : {})
        }
      }
    }
  }
  return out
}

export function clearRateLimitScanCacheForTests(): void {
  fileStates.clear()
}
