import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { HookDoctorReport, HookIssue, HookIssueCode, HookIssueSeverity } from './protocol'

export type HookFixResult = {
  fixedCount: number
  skippedCount: number
  backups: string[]
  details: string[]
  errors: string[]
}

export type ScanAntigravityHooksOptions = {
  geminiConfigDir?: string
  workspacePaths?: string[]
  agySessionsDir?: string | null
  nowMs?: number
}

const HOOK_DIR_NAMES = ['.agents', '.agent', '_agents', '_agent']
const HOOK_EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'Stop'] as const
const MAX_SCRIPT_BYTES = 512 * 1024
const MAX_BATCH_BYTES = 64 * 1024
const MAX_LOG_TAIL_BYTES = 256 * 1024
const MAX_RECENT_LOGS = 10
const LOG_MAX_AGE_MS = 24 * 60 * 60 * 1000

const BARE_CMD_RE = /^["']?(?:.*[/\\])?cmd(?:\.exe)?["']?$/i
const BARE_DECISION_ASK_RE = /\{\s*(["'])decision\1\s*:\s*(["'])ask\2\s*\}/g
const EPHEMERAL_LINE_RE = /(["'])ephemeralMessage\1\s*:\s*(.+?)(\s*)$/gm
const LOG_PARSE_FAIL_RE = /Failed to parse hooks file\s+(.+?\.json):\s*(.+)$/i

function expandTilde(input: string, homeDir: string): string {
  if (input === '~') return homeDir
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(homeDir, input.slice(2))
  }
  return input
}

function normKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function formatBackupStamp(date: Date): string {
  return [
    date.getFullYear(),
    pad2(date.getMonth() + 1),
    pad2(date.getDate()),
    '-',
    pad2(date.getHours()),
    pad2(date.getMinutes()),
    pad2(date.getSeconds())
  ].join('')
}

function createBackupFile(filePath: string, now: Date): string {
  const stamp = formatBackupStamp(now)
  let backupPath = `${filePath}.bak-${stamp}`
  let idx = 1
  while (fs.existsSync(backupPath)) {
    backupPath = `${filePath}.bak-${stamp}-${idx}`
    idx += 1
  }
  fs.copyFileSync(filePath, backupPath)
  return backupPath
}

function readTextSafe(filePath: string, maxBytes: number): string | null {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size > maxBytes) return null
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

function readTailSafe(filePath: string, maxBytes: number): string | null {
  let fd: number | null = null
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return null
    const length = Math.min(stat.size, maxBytes)
    const offset = Math.max(0, stat.size - length)
    const buf = Buffer.alloc(length)
    fd = fs.openSync(filePath, 'r')
    fs.readSync(fd, buf, 0, length, offset)
    return buf.toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close errors
      }
    }
  }
}

function makeIssueId(code: HookIssueCode, filePath: string): string {
  return `${code}:${normKey(filePath)}`
}

function extractPathsFromText(command: string, baseDir: string, extRe: RegExp): string[] {
  const results: string[] = []
  const seen = new Set<string>()
  const addCandidate = (rawToken: string): void => {
    const trimmed = rawToken.trim().replace(/^["']|["']$/g, '')
    if (!trimmed || !extRe.test(trimmed)) return
    const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseDir, trimmed)
    const key = normKey(resolved)
    if (seen.has(key)) return
    if (fs.existsSync(resolved)) {
      seen.add(key)
      results.push(resolved)
    }
  }

  // Quoted paths (may contain spaces, e.g. "C:\path with spaces\hooks\pre_invocation.py")
  const quotedRe = /"([^"]+)"|'([^']+)'/g
  let qm: RegExpExecArray | null
  while ((qm = quotedRe.exec(command)) !== null) {
    addCandidate(qm[1] ?? qm[2] ?? '')
  }

  // Unquoted tokens
  const stripped = command.replace(quotedRe, ' ')
  for (const tok of stripped.split(/\s+/)) {
    addCandidate(tok)
  }

  return results
}

function resolveScriptTargets(command: string, baseDir: string): string[] {
  const allExtRe = /\.(py|js|mjs|cjs|bat|cmd)$/i
  const codeExtRe = /\.(py|js|mjs|cjs)$/i
  const direct = extractPathsFromText(command, baseDir, allExtRe)
  const resolved: string[] = []
  const seen = new Set<string>()

  const pushUnique = (p: string): void => {
    const key = normKey(p)
    if (!seen.has(key)) {
      seen.add(key)
      resolved.push(p)
    }
  }

  for (const target of direct) {
    pushUnique(target)
    if (/\.(bat|cmd)$/i.test(target)) {
      const body = readTextSafe(target, MAX_BATCH_BYTES)
      if (!body) continue
      const batchDir = path.dirname(target)
      for (const line of body.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('::') || /^rem\s/i.test(trimmed)) continue
        for (const inner of extractPathsFromText(trimmed, batchDir, codeExtRe)) {
          pushUnique(inner)
        }
      }
    }
  }

  return resolved
}

function matcherMatchesAskQuestion(matcher: unknown): boolean {
  if (matcher === undefined || matcher === null) return true
  if (typeof matcher !== 'string') return false
  const trimmed = matcher.trim()
  if (trimmed === '' || trimmed === '*') return true
  try {
    return new RegExp(trimmed).test('ask_question')
  } catch {
    return false
  }
}

function escapeSingleBackslashesInJson(raw: string): string {
  // Escape backslashes inside JSON strings that are not already valid JSON escapes
  return raw.replace(/\\(?!["\\/bfnrtu])/g, '\\\\')
}

function isLegacyOrcaStatusBroken(raw: string): boolean {
  return /"orca-status"/.test(raw) && /cmd(?:\.exe)?/i.test(raw) && !/\/c\b/i.test(raw)
}

function hasBareCmdHandler(parsed: Record<string, unknown>): { hookName: string; command: string }[] {
  const hits: { hookName: string; command: string }[] = []
  for (const [hookName, spec] of Object.entries(parsed)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue
    const specObj = spec as Record<string, unknown>
    if (specObj.enabled === false) continue

    for (const ev of HOOK_EVENTS) {
      const entries = specObj[ev]
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue
        const entryObj = entry as Record<string, unknown>
        if (typeof entryObj.command === 'string' && BARE_CMD_RE.test(entryObj.command.trim())) {
          hits.push({ hookName, command: entryObj.command.trim() })
        }
        if (Array.isArray(entryObj.hooks)) {
          for (const h of entryObj.hooks) {
            if (!h || typeof h !== 'object') continue
            const hObj = h as Record<string, unknown>
            if (typeof hObj.command === 'string' && BARE_CMD_RE.test(hObj.command.trim())) {
              hits.push({ hookName, command: hObj.command.trim() })
            }
          }
        }
      }
    }
  }
  return hits
}

function findClaudeTwinScript(agentsScriptPath: string): string | null {
  const normalized = agentsScriptPath.replace(/\\/g, '/')
  const idx = normalized.toLowerCase().lastIndexOf('/.agents/hooks/')
  if (idx === -1) return null
  const candidate = path.resolve(
    agentsScriptPath.slice(0, idx) + '/.claude/hooks/' + agentsScriptPath.slice(idx + '/.agents/hooks/'.length)
  )
  return fs.existsSync(candidate) ? candidate : null
}

function inspectHookConfigObject(
  parsed: Record<string, unknown>,
  hooksJsonPath: string,
  scope: 'global' | 'workspace',
  workspaceName: string | undefined,
  issuesById: Map<string, HookIssue>,
  checkedPreToolScripts: Set<string>,
  checkedPreInvScripts: Set<string>
): void {
  const baseDir = path.dirname(hooksJsonPath)

  const addIssue = (issue: HookIssue): void => {
    if (!issuesById.has(issue.id)) {
      issuesById.set(issue.id, issue)
    }
  }

  for (const [, spec] of Object.entries(parsed)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue
    const specObj = spec as Record<string, unknown>
    if (specObj.enabled === false) continue

    // PreToolUse checks
    const preToolEntries = specObj.PreToolUse
    if (Array.isArray(preToolEntries)) {
      for (const group of preToolEntries) {
        if (!group || typeof group !== 'object') continue
        const groupObj = group as Record<string, unknown>
        if (!matcherMatchesAskQuestion(groupObj.matcher)) continue
        const hooks = Array.isArray(groupObj.hooks) ? groupObj.hooks : []
        for (const h of hooks) {
          if (!h || typeof h !== 'object') continue
          const cmd = (h as Record<string, unknown>).command
          if (typeof cmd !== 'string') continue
          for (const target of resolveScriptTargets(cmd, baseDir)) {
            if (!/\.(py|js|mjs|cjs)$/i.test(target)) continue
            const scriptKey = normKey(target)
            if (checkedPreToolScripts.has(scriptKey)) continue
            checkedPreToolScripts.add(scriptKey)

            const text = readTextSafe(target, MAX_SCRIPT_BYTES)
            if (!text) continue
            BARE_DECISION_ASK_RE.lastIndex = 0
            if (BARE_DECISION_ASK_RE.test(text)) {
              const relatedFiles: string[] = []
              const twin = findClaudeTwinScript(target)
              if (twin) {
                const twinText = readTextSafe(twin, MAX_SCRIPT_BYTES)
                BARE_DECISION_ASK_RE.lastIndex = 0
                if (twinText && BARE_DECISION_ASK_RE.test(twinText)) {
                  relatedFiles.push(twin)
                }
              }
              const id = makeIssueId('pretooluse-ask-deadlock', target)
              addIssue({
                id,
                code: 'pretooluse-ask-deadlock',
                severity: 'error',
                scope,
                ...(workspaceName ? { workspaceName } : {}),
                filePath: target,
                ...(relatedFiles.length > 0 ? { relatedFiles } : {}),
                title: 'PreToolUse 返回 {"decision":"ask"}（会导致 ask_question 卡死）',
                detail:
                  `该脚本挂载在匹配 ask_question 的 PreToolUse 钩子上并返回裸 {"decision":"ask"}。` +
                  `在 Antigravity CLI 1.5.30+ 中，这会导致 ask_question 退回 pending 且既不发权限请求也不发 elicitation/create。` +
                  (relatedFiles.length > 0 ? `（检测到 .claude/hooks 同步副本：${relatedFiles.join(', ')}）` : ''),
                fixable: true,
                fixDescription: '备份原脚本后将裸 {"decision":"ask"} 替换为 {"decision":"allow"}（保留 deny 与带 reason 的 ask 提醒）'
              })
            }
          }
        }
      }
    }

    // PreInvocation Python checks
    const preInvEntries = specObj.PreInvocation
    if (Array.isArray(preInvEntries)) {
      for (const h of preInvEntries) {
        if (!h || typeof h !== 'object') continue
        const cmd = (h as Record<string, unknown>).command
        if (typeof cmd !== 'string') continue
        for (const target of resolveScriptTargets(cmd, baseDir)) {
          if (!/\.py$/i.test(target)) continue
          const scriptKey = normKey(target)
          if (checkedPreInvScripts.has(scriptKey)) continue
          checkedPreInvScripts.add(scriptKey)

          const text = readTextSafe(target, MAX_SCRIPT_BYTES)
          if (!text) continue

          if (
            text.includes('sys.stdin.read(') &&
            !text.includes('sys.stdin.buffer.read(') &&
            !text.includes('sys.stdin.reconfigure(')
          ) {
            const id = makeIssueId('preinvocation-stdin-encoding', target)
            addIssue({
              id,
              code: 'preinvocation-stdin-encoding',
              severity: 'warning',
              scope,
              ...(workspaceName ? { workspaceName } : {}),
              filePath: target,
              title: 'PreInvocation 脚本使用 sys.stdin.read()（Windows 下中文可能按 GBK 误解码）',
              detail: '未设置 PYTHONUTF8 时，Windows 默认按 GBK 解码 UTF-8 输入，可能导致中文触发词静默失效。',
              fixable: true,
              fixDescription: '备份原脚本后改为按 UTF-8 读取 sys.stdin.buffer 并设置 stdout UTF-8'
            })
          }

          if (text.includes('"ephemeralMessage"') || text.includes("'ephemeralMessage'")) {
            EPHEMERAL_LINE_RE.lastIndex = 0
            const fixable = EPHEMERAL_LINE_RE.test(text)
            const id = makeIssueId('preinvocation-deprecated-ephemeral', target)
            addIssue({
              id,
              code: 'preinvocation-deprecated-ephemeral',
              severity: 'warning',
              scope,
              ...(workspaceName ? { workspaceName } : {}),
              filePath: target,
              title: 'PreInvocation 脚本使用了已弃用的 ephemeralMessage',
              detail: '建议按 Antigravity hooks.md 规范改为 {"systemMessage": {"systemMessage": ...}}。',
              fixable,
              ...(fixable
                ? { fixDescription: '备份原脚本后将 "ephemeralMessage": ... 改为 "systemMessage": {"systemMessage": ...}' }
                : {})
            })
          }

          if (text.includes('injectSteps') && !text.includes('invocationNum')) {
            const id = makeIssueId('preinvocation-missing-guard', target)
            addIssue({
              id,
              code: 'preinvocation-missing-guard',
              severity: 'warning',
              scope,
              ...(workspaceName ? { workspaceName } : {}),
              filePath: target,
              title: 'PreInvocation 脚本未判断 invocationNum == 0',
              detail: 'PreInvocation 会在单轮内每次工具调用前再次触发，缺少 invocationNum == 0 判断可能重复注入上下文。',
              fixable: false
            })
          }
        }
      }
    }
  }
}

function tryParseJsonFile(filePath: string): { ok: true; data: unknown } | { ok: false; error: string; raw: string } {
  const rawWithBom = readTextSafe(filePath, MAX_SCRIPT_BYTES)
  if (rawWithBom === null) {
    return { ok: false, error: '无法读取文件或文件过大', raw: '' }
  }
  const raw = stripBom(rawWithBom)
  try {
    return { ok: true, data: JSON.parse(raw) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), raw }
  }
}

function collectRecentAcpLogs(agySessionsDir: string, nowMs: number): string[] {
  const candidates: Array<{ filePath: string; mtimeMs: number }> = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(agySessionsDir, { withFileTypes: true })
  } catch {
    return []
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const logDir = path.join(agySessionsDir, entry.name, 'log')
    let logEntries: fs.Dirent[]
    try {
      logEntries = fs.readdirSync(logDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const logEntry of logEntries) {
      if (!logEntry.isFile() || !/^acp-server-.*\.log$/i.test(logEntry.name)) continue
      const fullPath = path.join(logDir, logEntry.name)
      try {
        const stat = fs.statSync(fullPath)
        if (nowMs - stat.mtimeMs <= LOG_MAX_AGE_MS) {
          candidates.push({ filePath: fullPath, mtimeMs: stat.mtimeMs })
        }
      } catch {
        // Ignore stat error
      }
    }
  }

  return candidates
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_RECENT_LOGS)
    .map((c) => c.filePath)
}

export function resolveGeminiConfigDir(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  const trimmed = override?.trim()
  if (trimmed) {
    return path.resolve(expandTilde(trimmed, homeDir))
  }
  const envHome = env.USERPROFILE || env.HOME || homeDir
  return path.join(envHome, '.gemini', 'config')
}

export function resolveAgySessionsDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
    return path.join(appData, 'orca', 'agy-sessions')
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'orca', 'agy-sessions')
  }
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(homeDir, '.config')
  return path.join(xdgConfig, 'orca', 'agy-sessions')
}

export function scanAntigravityHooks(options: ScanAntigravityHooksOptions = {}): HookDoctorReport {
  const nowMs = options.nowMs ?? Date.now()
  const geminiConfigDir = resolveGeminiConfigDir(options.geminiConfigDir)
  const issuesById = new Map<string, HookIssue>()
  const reportedHookFileKeys = new Set<string>()
  const checkedPreToolScripts = new Set<string>()
  const checkedPreInvScripts = new Set<string>()
  let scannedHookFiles = 0

  // 1. Global ~/.gemini/config/hooks.json
  const globalHooksPath = path.join(geminiConfigDir, 'hooks.json')
  if (fs.existsSync(globalHooksPath)) {
    scannedHookFiles += 1
    const parsedRes = tryParseJsonFile(globalHooksPath)
    if (!parsedRes.ok) {
      reportedHookFileKeys.add(normKey(globalHooksPath))
      const legacyStub = isLegacyOrcaStatusBroken(parsedRes.raw)
      let escapedFixable = false
      if (!legacyStub && parsedRes.raw) {
        try {
          const repaired = JSON.parse(escapeSingleBackslashesInJson(parsedRes.raw))
          if (repaired && typeof repaired === 'object' && !Array.isArray(repaired)) {
            escapedFixable = hasBareCmdHandler(repaired as Record<string, unknown>).length === 0
          }
        } catch {
          escapedFixable = false
        }
      }
      const id = makeIssueId('global-hooks-invalid-json', globalHooksPath)
      issuesById.set(id, {
        id,
        code: 'global-hooks-invalid-json',
        severity: 'error',
        scope: 'global',
        filePath: globalHooksPath,
        title: legacyStub
          ? '全局 hooks.json 解析失败且含失效的 orca-status 裸 cmd.exe 残留'
          : '全局 hooks.json 不是合法 JSON',
        detail: legacyStub
          ? `解析错误：${parsedRes.error}。请勿仅转义反斜杠，否则会启动无 /c 的裸 cmd.exe 导致每次 Hook 挂起 10 秒。`
          : `解析错误：${parsedRes.error}`,
        fixable: legacyStub || escapedFixable,
        ...(legacyStub
          ? { fixDescription: '备份原文件并重置为 {}（移除失效的 orca-status 裸 cmd.exe 残留）' }
          : escapedFixable
            ? { fixDescription: '备份原文件并自动转义 Windows 路径反斜杠' }
            : {})
      })
    } else if (parsedRes.data && typeof parsedRes.data === 'object' && !Array.isArray(parsedRes.data)) {
      const obj = parsedRes.data as Record<string, unknown>
      const bareHits = hasBareCmdHandler(obj)
      if (bareHits.length > 0) {
        reportedHookFileKeys.add(normKey(globalHooksPath))
        const hookNames = [...new Set(bareHits.map((h) => h.hookName))]
        const id = makeIssueId('global-hooks-bare-cmd', globalHooksPath)
        issuesById.set(id, {
          id,
          code: 'global-hooks-bare-cmd',
          severity: 'error',
          scope: 'global',
          filePath: globalHooksPath,
          title: `全局 hooks.json 包含无参数的裸 cmd.exe（${hookNames.join(', ')}）`,
          detail: '裸 cmd.exe 没有 /c 参数，会在每次 Hook 事件触发时挂起直到超时。',
          fixable: true,
          fixDescription: `备份原文件并移除或禁用问题钩子（${hookNames.join(', ')}）`
        })
      }
      inspectHookConfigObject(obj, globalHooksPath, 'global', undefined, issuesById, checkedPreToolScripts, checkedPreInvScripts)
    }
  }

  // 2. Workspace hooks.json (deduplicated)
  const uniqueWorkspaces = new Map<string, string>()
  for (const ws of options.workspacePaths ?? []) {
    if (!ws || !ws.trim()) continue
    const resolved = path.resolve(ws.trim())
    const key = normKey(resolved)
    if (!uniqueWorkspaces.has(key)) {
      uniqueWorkspaces.set(key, resolved)
    }
  }

  for (const wsPath of uniqueWorkspaces.values()) {
    const wsName = path.basename(wsPath) || wsPath
    for (const dirName of HOOK_DIR_NAMES) {
      const hooksPath = path.join(wsPath, dirName, 'hooks.json')
      if (!fs.existsSync(hooksPath)) continue
      scannedHookFiles += 1
      const parsedRes = tryParseJsonFile(hooksPath)
      if (!parsedRes.ok) {
        reportedHookFileKeys.add(normKey(hooksPath))
        const id = makeIssueId('workspace-hooks-invalid-json', hooksPath)
        issuesById.set(id, {
          id,
          code: 'workspace-hooks-invalid-json',
          severity: 'error',
          scope: 'workspace',
          workspaceName: wsName,
          filePath: hooksPath,
          title: `工作区 ${wsName} 的 hooks.json 解析失败`,
          detail: `解析错误：${parsedRes.error}`,
          fixable: false
        })
        continue
      }
      if (parsedRes.data && typeof parsedRes.data === 'object' && !Array.isArray(parsedRes.data)) {
        inspectHookConfigObject(
          parsedRes.data as Record<string, unknown>,
          hooksPath,
          'workspace',
          wsName,
          issuesById,
          checkedPreToolScripts,
          checkedPreInvScripts
        )
      }
    }
  }

  // 3. Recent acp-server-*.log stale-safe check
  const agySessionsDir = options.agySessionsDir === undefined ? resolveAgySessionsDir() : options.agySessionsDir
  if (agySessionsDir && fs.existsSync(agySessionsDir)) {
    const logFiles = collectRecentAcpLogs(agySessionsDir, nowMs)
    const logHits = new Map<string, { targetPath: string; count: number; sampleError: string; logFile: string }>()
    for (const logFile of logFiles) {
      const tail = readTailSafe(logFile, MAX_LOG_TAIL_BYTES)
      if (!tail) continue
      for (const line of tail.split(/\r?\n/)) {
        const m = LOG_PARSE_FAIL_RE.exec(line)
        if (!m) continue
        const targetPath = path.resolve(m[1].trim())
        const key = normKey(targetPath)
        if (reportedHookFileKeys.has(key)) continue
        const existing = logHits.get(key)
        if (existing) {
          existing.count += 1
        } else {
          logHits.set(key, {
            targetPath,
            count: 1,
            sampleError: m[2].trim(),
            logFile
          })
        }
      }
    }

    // Anti-false-positive: only report if the referenced file still exists AND still fails JSON.parse right now
    for (const [key, hit] of logHits.entries()) {
      if (reportedHookFileKeys.has(key)) continue
      if (!fs.existsSync(hit.targetPath)) continue
      const recheck = tryParseJsonFile(hit.targetPath)
      if (recheck.ok) continue
      const id = makeIssueId('acp-log-hook-parse-errors', hit.targetPath)
      issuesById.set(id, {
        id,
        code: 'acp-log-hook-parse-errors',
        severity: 'warning',
        scope: 'log',
        filePath: hit.targetPath,
        title: `近期 ACP 日志报告 hooks.json 解析失败（${hit.count} 次）`,
        detail: `最新复核仍无法解析：${recheck.error}（示例日志：${path.basename(hit.logFile)}）`,
        fixable: false
      })
    }
  }

  const severityRank = (s: HookIssueSeverity): number => (s === 'error' ? 0 : 1)
  const issues = [...issuesById.values()].sort((a, b) => {
    const sr = severityRank(a.severity) - severityRank(b.severity)
    if (sr !== 0) return sr
    const fr = a.filePath.localeCompare(b.filePath)
    if (fr !== 0) return fr
    return a.code.localeCompare(b.code)
  })

  return {
    checkedAt: nowMs,
    scannedWorkspaces: uniqueWorkspaces.size,
    scannedHookFiles,
    issues,
    errorCount: issues.filter((i) => i.severity === 'error').length,
    warningCount: issues.filter((i) => i.severity === 'warning').length,
    fixableCount: issues.filter((i) => i.fixable).length
  }
}

function replaceBareDecisionAsk(text: string): { changed: boolean; content: string } {
  let changed = false
  const content = text.replace(BARE_DECISION_ASK_RE, (match, q1: string, q2: string) => {
    changed = true
    return match.replace(`${q2}ask${q2}`, `${q2}allow${q2}`)
  })
  return { changed, content }
}

function applyPreInvocationStdinFix(text: string): { changed: boolean; content: string } {
  let content = text
  let changed = false
  const replaced = content.replace(/sys\.stdin\.read\(\s*\)/g, () => {
    changed = true
    return 'sys.stdin.buffer.read().decode("utf-8-sig", "replace")'
  })
  content = replaced
  if (changed && !content.includes('sys.stdout.reconfigure')) {
    const next = content.replace(
      /^(def main\(\):[ \t]*\r?\n)/m,
      '$1    if hasattr(sys.stdout, "reconfigure"):\n        sys.stdout.reconfigure(encoding="utf-8")\n'
    )
    content = next
  }
  return { changed, content }
}

function applyPreInvocationEphemeralFix(text: string): { changed: boolean; content: string } {
  let changed = false
  const content = text.replace(EPHEMERAL_LINE_RE, (_match, q: string, expr: string, trailing: string) => {
    changed = true
    const cleanExpr = expr.trim()
    return `${q}systemMessage${q}: {${q}systemMessage${q}: ${cleanExpr}}${trailing}`
  })
  return { changed, content }
}

export function fixAntigravityHookIssues(
  report: HookDoctorReport,
  options: { issueIds?: string[]; now?: Date } = {}
): HookFixResult {
  const now = options.now ?? new Date()
  const filterSet = options.issueIds && options.issueIds.length > 0 ? new Set(options.issueIds) : null
  const backedUpKeys = new Set<string>()
  const backups: string[] = []
  const details: string[] = []
  const errors: string[] = []
  let fixedCount = 0
  let skippedCount = 0

  const backupOnce = (filePath: string): void => {
    const key = normKey(filePath)
    if (backedUpKeys.has(key)) return
    const bp = createBackupFile(filePath, now)
    backedUpKeys.add(key)
    backups.push(bp)
  }

  for (const issue of report.issues) {
    if (filterSet && !filterSet.has(issue.id)) continue
    if (!issue.fixable) {
      skippedCount += 1
      continue
    }

    try {
      if (issue.code === 'global-hooks-invalid-json') {
        const rawWithBom = readTextSafe(issue.filePath, MAX_SCRIPT_BYTES)
        if (rawWithBom === null) {
          errors.push(`无法读取 ${issue.filePath}`)
          continue
        }
        const raw = stripBom(rawWithBom)
        backupOnce(issue.filePath)
        if (isLegacyOrcaStatusBroken(raw)) {
          fs.writeFileSync(issue.filePath, '{}\n', 'utf8')
          fixedCount += 1
          details.push(`已备份并重置失效的全局 hooks.json：${issue.filePath}`)
        } else {
          const escaped = escapeSingleBackslashesInJson(raw)
          JSON.parse(escaped) // ensure valid before writing
          fs.writeFileSync(issue.filePath, escaped, 'utf8')
          fixedCount += 1
          details.push(`已备份并转义全局 hooks.json 路径：${issue.filePath}`)
        }
        continue
      }

      if (issue.code === 'global-hooks-bare-cmd') {
        const parsedRes = tryParseJsonFile(issue.filePath)
        if (!parsedRes.ok || !parsedRes.data || typeof parsedRes.data !== 'object' || Array.isArray(parsedRes.data)) {
          errors.push(`无法解析 ${issue.filePath}`)
          continue
        }
        const obj = { ...(parsedRes.data as Record<string, unknown>) }
        const bareHits = hasBareCmdHandler(obj)
        const hookNames = [...new Set(bareHits.map((h) => h.hookName))]
        if (hookNames.length === 0) {
          skippedCount += 1
          continue
        }
        backupOnce(issue.filePath)
        for (const name of hookNames) {
          if (name === 'orca-status') {
            delete obj[name]
          } else {
            const existing = obj[name]
            if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
              obj[name] = { ...(existing as Record<string, unknown>), enabled: false }
            }
          }
        }
        fs.writeFileSync(issue.filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8')
        fixedCount += 1
        details.push(`已备份并移除/禁用裸 cmd.exe 钩子（${hookNames.join(', ')}）：${issue.filePath}`)
        continue
      }

      if (issue.code === 'pretooluse-ask-deadlock') {
        const targets = [issue.filePath, ...(issue.relatedFiles ?? [])]
        let anyChanged = false
        for (const filePath of targets) {
          const text = readTextSafe(filePath, MAX_SCRIPT_BYTES)
          if (text === null) continue
          const res = replaceBareDecisionAsk(text)
          if (!res.changed) continue
          backupOnce(filePath)
          fs.writeFileSync(filePath, res.content, 'utf8')
          anyChanged = true
        }
        if (anyChanged) {
          fixedCount += 1
          details.push(`已修复 PreToolUse 返回 allow：${targets.map((t) => path.basename(t)).join(', ')}`)
        } else {
          skippedCount += 1
        }
        continue
      }

      if (issue.code === 'preinvocation-stdin-encoding') {
        const text = readTextSafe(issue.filePath, MAX_SCRIPT_BYTES)
        if (text === null) {
          errors.push(`无法读取 ${issue.filePath}`)
          continue
        }
        const res = applyPreInvocationStdinFix(text)
        if (!res.changed) {
          skippedCount += 1
          continue
        }
        backupOnce(issue.filePath)
        fs.writeFileSync(issue.filePath, res.content, 'utf8')
        fixedCount += 1
        details.push(`已修复 UTF-8 stdin/stdout 读写：${issue.filePath}`)
        continue
      }

      if (issue.code === 'preinvocation-deprecated-ephemeral') {
        const text = readTextSafe(issue.filePath, MAX_SCRIPT_BYTES)
        if (text === null) {
          errors.push(`无法读取 ${issue.filePath}`)
          continue
        }
        const res = applyPreInvocationEphemeralFix(text)
        if (!res.changed) {
          skippedCount += 1
          continue
        }
        backupOnce(issue.filePath)
        fs.writeFileSync(issue.filePath, res.content, 'utf8')
        fixedCount += 1
        details.push(`已将 ephemeralMessage 升级为 systemMessage：${issue.filePath}`)
        continue
      }

      skippedCount += 1
    } catch (err) {
      errors.push(`修复失败 ${issue.filePath}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { fixedCount, skippedCount, backups, details, errors }
}
