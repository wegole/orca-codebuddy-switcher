import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as https from 'node:https'
import * as os from 'node:os'
import * as path from 'node:path'
import type { CodeBuddyRegion, CreditSnapshot } from './protocol'

export const DEFAULT_PING_MODEL = 'glm-5.3-flash'
export const DEFAULT_PING_PROMPT = 'hi'

export type ActivePingFn = (options: {
  auth: ParsedLiveAuth
  rawText: string
  model: string
  prompt: string
  timeoutMs?: number
}) => Promise<{ ok: boolean; message: string }>

export type LiveAuthAccount = {
  uid: string
  nickname?: string
  uin?: string
  type?: string
  phoneNumber?: string
}

export type LiveAuthToken = {
  accessToken: string
  refreshToken?: string
  domain?: string
  expiresAt?: number
  refreshExpiresAt?: number
}

export type ParsedLiveAuth = {
  id: string
  uid: string
  domain: string
  region: CodeBuddyRegion
  nickname: string
  phoneNumber?: string
  accountType?: string
  accessToken: string
  expiresAt: number | null
  refreshExpiresAt: number | null
}

export type VaultAccountEntry = {
  uid: string
  domain: string
  nickname?: string
  refresh_expires_at?: number | null
  raw: string
  authenticated_at?: number | null
}

export type VaultFile = {
  version: number
  accounts: Record<string, VaultAccountEntry>
}

export type HttpResponse = {
  status: number
  body: string
}

export type HttpPostFn = (
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs?: number
) => Promise<HttpResponse>

const RETRYABLE_NET_CODES = new Set([
  'EPROTO',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'ENETUNREACH',
  'ERR_TLS_CERT_ALTNAME_INVALID'
])

function expandHome(inputPath: string): string {
  const trimmed = inputPath.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  if (process.platform === 'win32') {
    return trimmed.replace(/%([^%]+)%/g, (_, key: string) => process.env[key] ?? `%${key}%`)
  }
  return trimmed
}

export function resolveVaultPath(override?: string): string {
  if (override && override.trim().length > 0) {
    return path.resolve(expandHome(override))
  }
  return path.join(os.homedir(), '.codebuddy-switcher', 'accounts.json')
}

export function resolveCcSwitchVaultPath(override?: string): string {
  if (override && override.trim().length > 0) {
    return path.resolve(expandHome(override))
  }
  return path.join(os.homedir(), '.cc-switch', 'codebuddy_accounts.json')
}

export function resolveStashPath(vaultPath: string): string {
  return path.join(path.dirname(vaultPath), 'login-stash.json')
}

export function resolveAuthFilePath(
  override?: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (override && override.trim().length > 0) {
    return path.resolve(expandHome(override))
  }
  const envDir = env.CODEBUDDY_AUTH_DIR || env.CC_SWITCH_CODEBUDDY_AUTH_DIR
  if (envDir && envDir.trim().length > 0) {
    return path.join(path.resolve(expandHome(envDir)), 'Tencent-Cloud.coding-copilot.info')
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(localAppData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info')
  }
  if (platform === 'darwin') {
    const macHome = env.HOME || os.homedir()
    return path.join(
      macHome,
      'Library',
      'Application Support',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      'Tencent-Cloud.coding-copilot.info'
    )
  }
  const xdgData = env.XDG_DATA_HOME || path.join(env.HOME || os.homedir(), '.local', 'share')
  return path.join(xdgData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info')
}

export function resolveLockFilePath(authFilePath: string): string {
  return path.join(path.dirname(authFilePath), '.Tencent-Cloud.coding-copilot.info.workbuddy.lock')
}

export function resolveLoggedOutMarkerPath(authFilePath: string): string {
  return `${authFilePath}.logged-out`
}

export function classifyRegion(domain: string): CodeBuddyRegion {
  const lower = domain.trim().toLowerCase()
  if (lower === 'www.codebuddy.cn' || lower.endsWith('.cn') || lower.includes('tencent.com')) {
    return 'cn'
  }
  if (lower === 'www.codebuddy.ai' || lower.endsWith('.ai')) {
    return 'ai'
  }
  return 'other'
}

function normalizeTimestampMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null
  }
  // Convert seconds to ms when needed
  return value < 1_000_000_000_000 ? value * 1000 : value
}

export function extractAuthFreshness(rawText: string): {
  lastRefreshTime: number | null
  expiresAt: number | null
  refreshExpiresAt: number | null
} {
  try {
    const data = JSON.parse(rawText) as { auth?: Record<string, unknown> }
    const auth = data && typeof data.auth === 'object' && data.auth ? data.auth : {}
    return {
      lastRefreshTime: normalizeTimestampMs(auth.lastRefreshTime),
      expiresAt: normalizeTimestampMs(auth.expiresAt),
      refreshExpiresAt: normalizeTimestampMs(auth.refreshExpiresAt)
    }
  } catch {
    return { lastRefreshTime: null, expiresAt: null, refreshExpiresAt: null }
  }
}

export function isAuthEntryNewer(candidateRaw: string, existingRaw: string | undefined | null): boolean {
  if (!existingRaw) return true
  const cand = extractAuthFreshness(candidateRaw)
  const prev = extractAuthFreshness(existingRaw)
  if (cand.lastRefreshTime !== null && prev.lastRefreshTime !== null && cand.lastRefreshTime !== prev.lastRefreshTime) {
    return cand.lastRefreshTime > prev.lastRefreshTime
  }
  if (cand.expiresAt !== null && prev.expiresAt !== null && cand.expiresAt !== prev.expiresAt) {
    return cand.expiresAt > prev.expiresAt
  }
  if (
    cand.refreshExpiresAt !== null &&
    prev.refreshExpiresAt !== null &&
    cand.refreshExpiresAt !== prev.refreshExpiresAt
  ) {
    return cand.refreshExpiresAt > prev.refreshExpiresAt
  }
  if (cand.lastRefreshTime !== null && prev.lastRefreshTime === null) {
    return true
  }
  return false
}

export function parseLiveAuthPayload(
  rawText: string,
  fallback?: { uid?: string; domain?: string; nickname?: string; refreshExpiresAt?: number | null }
): { ok: true; parsed: ParsedLiveAuth } | { ok: false; error: string } {
  let obj: Record<string, unknown>
  try {
    const data = JSON.parse(rawText)
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, error: '登录文件不是有效的 JSON 对象' }
    }
    obj = data as Record<string, unknown>
  } catch {
    return { ok: false, error: '登录文件格式无法识别（可能已加密或损坏）' }
  }

  const account = (obj.account && typeof obj.account === 'object' ? obj.account : {}) as Record<string, unknown>
  const auth = (obj.auth && typeof obj.auth === 'object' ? obj.auth : {}) as Record<string, unknown>

  const uid =
    (typeof account.uid === 'string' && account.uid.trim()) ||
    fallback?.uid ||
    ''
  const domain =
    (typeof auth.domain === 'string' && auth.domain.trim()) ||
    fallback?.domain ||
    ''
  const accessToken = typeof auth.accessToken === 'string' ? auth.accessToken.trim() : ''

  if (!uid || !domain) {
    return { ok: false, error: '登录文件缺少 uid 或 domain 字段' }
  }
  if (!accessToken) {
    return { ok: false, error: '登录文件缺少 accessToken' }
  }

  const nickname =
    (typeof account.nickname === 'string' && account.nickname.trim()) ||
    fallback?.nickname ||
    (typeof account.phoneNumber === 'string' && account.phoneNumber.trim()) ||
    uid

  const phoneNumber = typeof account.phoneNumber === 'string' && account.phoneNumber.trim()
    ? account.phoneNumber.trim()
    : undefined
  const accountType = typeof account.type === 'string' && account.type.trim()
    ? account.type.trim()
    : undefined

  return {
    ok: true,
    parsed: {
      id: `${uid}@${domain}`,
      uid,
      domain,
      region: classifyRegion(domain),
      nickname,
      phoneNumber,
      accountType,
      accessToken,
      expiresAt: normalizeTimestampMs(auth.expiresAt),
      refreshExpiresAt: normalizeTimestampMs(auth.refreshExpiresAt) ?? normalizeTimestampMs(fallback?.refreshExpiresAt)
    }
  }
}

export function readVault(vaultPath: string): { vault: VaultFile; error: string | null } {
  if (!fs.existsSync(vaultPath)) {
    return { vault: { version: 1, accounts: {} }, error: null }
  }
  try {
    const content = fs.readFileSync(vaultPath, 'utf8')
    const parsed = JSON.parse(content) as Partial<VaultFile>
    const accounts =
      parsed && typeof parsed.accounts === 'object' && parsed.accounts !== null && !Array.isArray(parsed.accounts)
        ? (parsed.accounts as Record<string, VaultAccountEntry>)
        : {}
    return {
      vault: {
        version: typeof parsed?.version === 'number' ? parsed.version : 1,
        accounts
      },
      error: null
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { vault: { version: 1, accounts: {} }, error: `读取账号库失败: ${msg}` }
  }
}

export function readLiveAuth(authFilePath: string): {
  rawText: string | null
  parsed: ParsedLiveAuth | null
  error: string | null
} {
  if (!fs.existsSync(authFilePath)) {
    return { rawText: null, parsed: null, error: null }
  }
  try {
    const rawText = fs.readFileSync(authFilePath, 'utf8')
    const res = parseLiveAuthPayload(rawText)
    if (!res.ok) {
      return { rawText, parsed: null, error: res.error }
    }
    return { rawText, parsed: res.parsed, error: null }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { rawText: null, parsed: null, error: `读取实时登录文件失败: ${msg}` }
  }
}

export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmpPath, content, 'utf8')
  fs.renameSync(tmpPath, targetPath)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitForLockClear(lockPath: string, retries = 3, delayMs = 200): Promise<void> {
  for (let i = 0; i <= retries; i++) {
    if (!fs.existsSync(lockPath)) {
      return
    }
    if (i < retries) {
      await sleep(delayMs)
    }
  }
  throw new Error('CodeBuddy 正在写入登录文件，请稍后重试')
}

export function upsertLiveIntoVault(
  vault: VaultFile,
  liveRawText: string,
  liveParsed: ParsedLiveAuth
): VaultFile {
  const existing = vault.accounts[liveParsed.id]
  const nextEntry: VaultAccountEntry = {
    uid: liveParsed.uid,
    domain: liveParsed.domain,
    nickname: liveParsed.nickname,
    refresh_expires_at: liveParsed.refreshExpiresAt,
    raw: liveRawText,
    authenticated_at: existing?.authenticated_at ?? Math.floor(Date.now() / 1000)
  }
  return {
    version: vault.version || 1,
    accounts: {
      ...vault.accounts,
      [liveParsed.id]: nextEntry
    }
  }
}

export async function switchAccount(options: {
  vaultPath: string
  authFilePath: string
  targetAccountId: string
}): Promise<ParsedLiveAuth> {
  const { vaultPath, authFilePath, targetAccountId } = options
  const lockPath = resolveLockFilePath(authFilePath)
  await waitForLockClear(lockPath)

  const { vault, error: vaultError } = readVault(vaultPath)
  if (vaultError) {
    throw new Error(vaultError)
  }

  const targetEntry = vault.accounts[targetAccountId]
  if (!targetEntry) {
    throw new Error(`账号库中不存在账号: ${targetAccountId}`)
  }

  const targetParsedRes = parseLiveAuthPayload(targetEntry.raw, {
    uid: targetEntry.uid,
    domain: targetEntry.domain,
    nickname: targetEntry.nickname,
    refreshExpiresAt: targetEntry.refresh_expires_at
  })
  if (!targetParsedRes.ok) {
    throw new Error(`目标账号凭据无效 (${targetAccountId}): ${targetParsedRes.error}`)
  }

  // Snapshot the currently active live auth back into vault if newer so refreshed tokens are preserved
  let nextVault = vault
  const live = readLiveAuth(authFilePath)
  if (live.rawText && live.parsed) {
    const existingLive = nextVault.accounts[live.parsed.id]
    if (!existingLive || isAuthEntryNewer(live.rawText, existingLive.raw)) {
      nextVault = upsertLiveIntoVault(nextVault, live.rawText, live.parsed)
      writeFileAtomic(vaultPath, JSON.stringify(nextVault, null, 2))
    }
  }

  const resolvedTarget = nextVault.accounts[targetAccountId] ?? targetEntry

  const loggedOutMarker = resolveLoggedOutMarkerPath(authFilePath)
  if (fs.existsSync(loggedOutMarker)) {
    try {
      fs.unlinkSync(loggedOutMarker)
    } catch {
      // Ignore cleanup failure on marker
    }
  }

  if (live.parsed?.id === targetAccountId && live.rawText === resolvedTarget.raw) {
    return targetParsedRes.parsed
  }

  writeFileAtomic(authFilePath, resolvedTarget.raw)
  return targetParsedRes.parsed
}

export async function importCurrentAccount(options: {
  vaultPath: string
  authFilePath: string
}): Promise<ParsedLiveAuth> {
  const { vaultPath, authFilePath } = options
  const lockPath = resolveLockFilePath(authFilePath)
  await waitForLockClear(lockPath)

  const live = readLiveAuth(authFilePath)
  if (live.error) {
    throw new Error(live.error)
  }
  if (!live.rawText || !live.parsed) {
    throw new Error('当前未检测到 CodeBuddy 登录文件')
  }

  const { vault, error: vaultError } = readVault(vaultPath)
  if (vaultError) {
    throw new Error(vaultError)
  }

  const nextVault = upsertLiveIntoVault(vault, live.rawText, live.parsed)
  writeFileAtomic(vaultPath, JSON.stringify(nextVault, null, 2))
  return live.parsed
}

export async function removeAccount(options: {
  vaultPath: string
  authFilePath: string
  targetAccountId: string
}): Promise<{ nickname: string; domain: string; clearedLive: boolean }> {
  const { vaultPath, authFilePath, targetAccountId } = options
  const lockPath = resolveLockFilePath(authFilePath)
  await waitForLockClear(lockPath)

  const live = readLiveAuth(authFilePath)
  const isActive = live.parsed?.id === targetAccountId

  const { vault, error: vaultError } = readVault(vaultPath)
  if (vaultError) {
    throw new Error(vaultError)
  }

  const targetEntry = vault.accounts[targetAccountId]
  const inVault = Boolean(targetEntry)
  if (!isActive && !inVault) {
    throw new Error(`账号库中不存在账号: ${targetAccountId}`)
  }

  const nickname = targetEntry?.nickname || targetEntry?.uid || live.parsed?.nickname || targetAccountId
  const domain = targetEntry?.domain || live.parsed?.domain || ''

  if (inVault) {
    const nextAccounts = { ...vault.accounts }
    delete nextAccounts[targetAccountId]
    writeFileAtomic(vaultPath, JSON.stringify({ version: vault.version || 1, accounts: nextAccounts }, null, 2))
  }

  if (isActive) {
    if (fs.existsSync(authFilePath)) {
      fs.unlinkSync(authFilePath)
    }
    const loggedOutMarker = resolveLoggedOutMarkerPath(authFilePath)
    if (fs.existsSync(loggedOutMarker)) {
      try {
        fs.unlinkSync(loggedOutMarker)
      } catch {
        // Ignore cleanup failure on marker
      }
    }
  }

  return {
    nickname,
    domain,
    clearedLive: isActive
  }
}

export async function clearCurrentAccount(options: {
  vaultPath: string
  authFilePath: string
}): Promise<{ accountId: string | null; nickname: string; domain: string; clearedLive: boolean }> {
  const { vaultPath, authFilePath } = options
  const lockPath = resolveLockFilePath(authFilePath)
  await waitForLockClear(lockPath)

  const live = readLiveAuth(authFilePath)
  if (!live.parsed) {
    if (!fs.existsSync(authFilePath)) {
      throw new Error('当前未检测到已登录的 CodeBuddy 账号')
    }
    fs.unlinkSync(authFilePath)
    const loggedOutMarker = resolveLoggedOutMarkerPath(authFilePath)
    if (fs.existsSync(loggedOutMarker)) {
      try {
        fs.unlinkSync(loggedOutMarker)
      } catch {
        // Ignore cleanup failure on marker
      }
    }
    return {
      accountId: null,
      nickname: '当前登录态',
      domain: '',
      clearedLive: true
    }
  }

  const res = await removeAccount({
    vaultPath,
    authFilePath,
    targetAccountId: live.parsed.id
  })
  return {
    accountId: live.parsed.id,
    ...res
  }
}

export function seedVaultIfNeeded(options: {
  vaultPath: string
  authFilePath: string
  ccSwitchVaultPath?: string
}): { seeded: boolean; count: number } {
  const { vaultPath, authFilePath, ccSwitchVaultPath } = options
  if (fs.existsSync(vaultPath)) {
    return { seeded: false, count: 0 }
  }

  let nextVault: VaultFile = { version: 1, accounts: {} }

  if (ccSwitchVaultPath && fs.existsSync(ccSwitchVaultPath)) {
    const ccRes = readVault(ccSwitchVaultPath)
    if (!ccRes.error) {
      nextVault = { version: 1, accounts: { ...ccRes.vault.accounts } }
    }
  }

  const live = readLiveAuth(authFilePath)
  if (live.rawText && live.parsed) {
    nextVault = upsertLiveIntoVault(nextVault, live.rawText, live.parsed)
  }

  const count = Object.keys(nextVault.accounts).length
  if (count === 0) {
    return { seeded: false, count: 0 }
  }

  writeFileAtomic(vaultPath, JSON.stringify(nextVault, null, 2))
  return { seeded: true, count }
}

export function syncVaultFreshness(options: {
  vaultPath: string
  authFilePath: string
  ccSwitchVaultPath?: string
}): { seeded: boolean; updated: number; total: number } {
  const { vaultPath, authFilePath, ccSwitchVaultPath } = options
  if (!fs.existsSync(vaultPath)) {
    const res = seedVaultIfNeeded(options)
    return { seeded: res.seeded, updated: 0, total: res.count }
  }

  const { vault, error: vaultError } = readVault(vaultPath)
  if (vaultError) {
    return { seeded: false, updated: 0, total: 0 }
  }

  const accounts: Record<string, VaultAccountEntry> = { ...vault.accounts }
  let updated = 0

  if (ccSwitchVaultPath && fs.existsSync(ccSwitchVaultPath)) {
    const ccRes = readVault(ccSwitchVaultPath)
    if (!ccRes.error) {
      for (const [id, ccEntry] of Object.entries(ccRes.vault.accounts)) {
        if (!(id in accounts)) continue
        if (isAuthEntryNewer(ccEntry.raw, accounts[id].raw)) {
          accounts[id] = ccEntry
          updated += 1
        }
      }
    }
  }

  const live = readLiveAuth(authFilePath)
  if (live.rawText && live.parsed) {
    const id = live.parsed.id
    if (id in accounts && isAuthEntryNewer(live.rawText, accounts[id].raw)) {
      const next = upsertLiveIntoVault({ version: vault.version || 1, accounts }, live.rawText, live.parsed)
      accounts[id] = next.accounts[id]
      updated += 1
    }
  }

  if (updated > 0) {
    writeFileAtomic(vaultPath, JSON.stringify({ version: vault.version || 1, accounts }, null, 2))
  }

  return { seeded: false, updated, total: Object.keys(accounts).length }
}

export async function importFromCcSwitch(options: {
  vaultPath: string
  authFilePath: string
  ccSwitchVaultPath?: string
}): Promise<{ added: number; updated: number; total: number }> {
  const ccPath = options.ccSwitchVaultPath ?? resolveCcSwitchVaultPath()
  if (!fs.existsSync(ccPath)) {
    throw new Error('未检测到 CC Switch 的 CodeBuddy 账号库')
  }

  const ccRes = readVault(ccPath)
  if (ccRes.error) {
    throw new Error(ccRes.error)
  }

  const lockPath = resolveLockFilePath(options.authFilePath)
  await waitForLockClear(lockPath)

  const { vault, error: vaultError } = readVault(options.vaultPath)
  if (vaultError) {
    throw new Error(vaultError)
  }

  const merged = { ...vault.accounts }
  let added = 0
  let updated = 0
  for (const [id, entry] of Object.entries(ccRes.vault.accounts)) {
    const existing = merged[id]
    if (!existing) {
      merged[id] = entry
      added += 1
    } else if (isAuthEntryNewer(entry.raw, existing.raw)) {
      merged[id] = entry
      updated += 1
    }
  }

  writeFileAtomic(options.vaultPath, JSON.stringify({ version: vault.version || 1, accounts: merged }, null, 2))
  return { added, updated, total: Object.keys(merged).length }
}

export async function prepareAddAccount(options: {
  vaultPath: string
  authFilePath: string
}): Promise<{ previousAccountId: string | null; stashed: boolean }> {
  const { vaultPath, authFilePath } = options
  const lockPath = resolveLockFilePath(authFilePath)
  await waitForLockClear(lockPath)

  const live = readLiveAuth(authFilePath)
  let previousAccountId: string | null = null
  let stashed = false

  if (live.rawText && live.parsed) {
    previousAccountId = live.parsed.id
    const { vault, error: vaultError } = readVault(vaultPath)
    if (vaultError) {
      throw new Error(vaultError)
    }
    const nextVault = upsertLiveIntoVault(vault, live.rawText, live.parsed)
    writeFileAtomic(vaultPath, JSON.stringify(nextVault, null, 2))
    writeFileAtomic(resolveStashPath(vaultPath), live.rawText)
    stashed = true
  }

  if (fs.existsSync(authFilePath)) {
    fs.unlinkSync(authFilePath)
  }
  const loggedOutMarker = resolveLoggedOutMarkerPath(authFilePath)
  if (fs.existsSync(loggedOutMarker)) {
    try {
      fs.unlinkSync(loggedOutMarker)
    } catch {
      // Ignore cleanup failure on marker
    }
  }

  return { previousAccountId, stashed }
}

export async function restoreLoginStash(options: {
  vaultPath: string
  authFilePath: string
}): Promise<ParsedLiveAuth> {
  const { vaultPath, authFilePath } = options
  const lockPath = resolveLockFilePath(authFilePath)
  await waitForLockClear(lockPath)

  const stashPath = resolveStashPath(vaultPath)
  if (!fs.existsSync(stashPath)) {
    throw new Error('没有可恢复的暂存登录态')
  }

  const rawText = fs.readFileSync(stashPath, 'utf8')
  const parsedRes = parseLiveAuthPayload(rawText)
  if (!parsedRes.ok) {
    throw new Error(`暂存登录态无效: ${parsedRes.error}`)
  }

  const loggedOutMarker = resolveLoggedOutMarkerPath(authFilePath)
  if (fs.existsSync(loggedOutMarker)) {
    try {
      fs.unlinkSync(loggedOutMarker)
    } catch {
      // Ignore cleanup failure on marker
    }
  }

  writeFileAtomic(authFilePath, rawText)
  try {
    fs.unlinkSync(stashPath)
  } catch {
    // Ignore cleanup failure
  }

  return parsedRes.parsed
}

export function createKeepAliveHttpsPost(): { httpPost: HttpPostFn; destroy: () => void } {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 2 })
  const httpPost: HttpPostFn = (urlStr, headers, body, timeoutMs = 10000) => {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(urlStr)
      const payloadBuf = Buffer.from(body, 'utf8')
      const req = https.request(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port ? Number(parsedUrl.port) : 443,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: 'POST',
          family: 4,
          agent,
          headers: {
            ...headers,
            'Content-Length': String(payloadBuf.byteLength)
          },
          timeout: timeoutMs
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8')
            })
          })
        }
      )
      req.on('error', reject)
      req.on('timeout', () => {
        req.destroy(Object.assign(new Error(`请求超时 (${timeoutMs}ms)`), { code: 'ETIMEDOUT' }))
      })
      req.write(payloadBuf)
      req.end()
    })
  }
  return {
    httpPost,
    destroy: () => agent.destroy()
  }
}

export const defaultHttpsPost: HttpPostFn = (urlStr, headers, body, timeoutMs = 10000) => {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr)
    const payloadBuf = Buffer.from(body, 'utf8')
    const req = https.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        family: 4,
        headers: {
          ...headers,
          'Content-Length': String(payloadBuf.byteLength)
        },
        timeout: timeoutMs
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error(`请求超时 (${timeoutMs}ms)`), { code: 'ETIMEDOUT' }))
    })
    req.write(payloadBuf)
    req.end()
  })
}

function isRetryableNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: string; message?: string }
  if (e.code && RETRYABLE_NET_CODES.has(e.code)) return true
  const msg = (e.message || '').toLowerCase()
  return (
    msg.includes('eproto') ||
    msg.includes('handshake') ||
    msg.includes('socket hang up') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset')
  )
}

async function postWithRetry(
  httpPost: HttpPostFn,
  url: string,
  headers: Record<string, string>,
  body: string,
  attempts = 8
): Promise<HttpResponse> {
  let lastErr: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return await httpPost(url, headers, body, 10000)
    } catch (err) {
      lastErr = err
      if (i + 1 >= attempts || !isRetryableNetworkError(err)) {
        throw err
      }
      await sleep(i < 3 ? 200 : 350)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

function buildCodeBuddyHeaders(auth: ParsedLiveAuth): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${auth.accessToken}`,
    'X-Domain': auth.domain,
    'X-User-Id': auth.uid,
    'X-Product': 'SaaS',
    'X-Client-Platform': 'web',
    'User-Agent': 'orca-codebuddy-switcher/1.3.1',
    Accept: 'application/json'
  }
}

function numVal(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

export async function queryAccountCredits(
  auth: ParsedLiveAuth,
  httpPost?: HttpPostFn
): Promise<CreditSnapshot> {
  const scoped = httpPost ? null : createKeepAliveHttpsPost()
  const postFn = httpPost ?? scoped!.httpPost
  const queriedAt = Date.now()
  const headers = buildCodeBuddyHeaders(auth)
  const summaryUrl = `https://${auth.domain}/billing/meter/get-user-resource-summary`

  try {
    const res = await postWithRetry(postFn, summaryUrl, headers, '{}')
    if (res.status === 401 || res.status === 403) {
      return {
        total: 0,
        planName: '',
        isPaid: false,
        baseRemain: 0,
        baseTotal: 0,
        bonusRemain: 0,
        bonusTotal: 0,
        packageCount: 0,
        queriedAt,
        status: 'expired',
        error: `登录态已失效 (HTTP ${res.status})`
      }
    }

    if (res.status >= 200 && res.status < 300) {
      const json = JSON.parse(res.body) as {
        code?: number
        msg?: string
        data?: {
          TotalCredits?: string | number
          SubscriptionPackageName?: string
          IsPaidUser?: boolean
          Packages?: unknown[]
          CreditGroups?: Array<{
            Kind?: string
            CycleRemainCapacity?: string | number
            CycleTotalCapacity?: string | number
          }>
        }
      }

      if (json.code === 401 || json.code === 403) {
        return {
          total: 0,
          planName: '',
          isPaid: false,
          baseRemain: 0,
          baseTotal: 0,
          bonusRemain: 0,
          bonusTotal: 0,
          packageCount: 0,
          queriedAt,
          status: 'expired',
          error: json.msg || 'Token 已过期'
        }
      }

      const d = json.data
      if (d && d.TotalCredits !== undefined) {
        let baseRemain = 0
        let baseTotal = 0
        let bonusRemain = 0
        let bonusTotal = 0
        for (const group of d.CreditGroups ?? []) {
          const rem = numVal(group.CycleRemainCapacity)
          const tot = numVal(group.CycleTotalCapacity)
          if (group.Kind === 'plan_base') {
            baseRemain += rem
            baseTotal += tot
          } else {
            bonusRemain += rem
            bonusTotal += tot
          }
        }
        return {
          total: round2(numVal(d.TotalCredits)),
          planName: d.SubscriptionPackageName || (d.IsPaidUser ? 'Pro' : 'Free'),
          isPaid: Boolean(d.IsPaidUser),
          baseRemain: round2(baseRemain),
          baseTotal: round2(baseTotal),
          bonusRemain: round2(bonusRemain),
          bonusTotal: round2(bonusTotal),
          packageCount: Array.isArray(d.Packages) ? d.Packages.length : 0,
          queriedAt,
          status: 'ok'
        }
      }
    }

    // Fallback to get-user-resource
    const fallbackUrl = `https://${auth.domain}/billing/meter/get-user-resource`
    const res2 = await postWithRetry(postFn, fallbackUrl, headers, '{}')
    if (res2.status === 401 || res2.status === 403) {
      return {
        total: 0,
        planName: '',
        isPaid: false,
        baseRemain: 0,
        baseTotal: 0,
        bonusRemain: 0,
        bonusTotal: 0,
        packageCount: 0,
        queriedAt,
        status: 'expired',
        error: `登录态已失效 (HTTP ${res2.status})`
      }
    }
    if (res2.status >= 200 && res2.status < 300) {
      const json2 = JSON.parse(res2.body) as {
        data?: {
          Response?: {
            Data?: {
              Accounts?: Array<{
                CycleCapacityRemainPrecise?: string | number
                CapacityRemainPrecise?: string | number
              }>
            }
          }
        }
      }
      const accounts = json2.data?.Response?.Data?.Accounts ?? []
      const sum = accounts.reduce(
        (acc, row) => acc + numVal(row.CycleCapacityRemainPrecise ?? row.CapacityRemainPrecise),
        0
      )
      return {
        total: round2(sum),
        planName: '未知套餐',
        isPaid: false,
        baseRemain: round2(sum),
        baseTotal: round2(sum),
        bonusRemain: 0,
        bonusTotal: 0,
        packageCount: accounts.length,
        queriedAt,
        status: 'ok'
      }
    }

    return {
      total: 0,
      planName: '',
      isPaid: false,
      baseRemain: 0,
      baseTotal: 0,
      bonusRemain: 0,
      bonusTotal: 0,
      packageCount: 0,
      queriedAt,
      status: 'error',
      error: `查询失败 (HTTP ${res.status})`
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      total: 0,
      planName: '',
      isPaid: false,
      baseRemain: 0,
      baseTotal: 0,
      bonusRemain: 0,
      bonusTotal: 0,
      packageCount: 0,
      queriedAt,
      status: 'error',
      error: msg.slice(0, 120)
    }
  } finally {
    scoped?.destroy()
  }
}

export async function scanAccountsByRegion(
  entries: ParsedLiveAuth[],
  httpPost?: HttpPostFn,
  aiSpacingMs = 150
): Promise<Record<string, CreditSnapshot>> {
  const scoped = httpPost ? null : createKeepAliveHttpsPost()
  const postFn = httpPost ?? scoped!.httpPost
  const cnEntries = entries.filter((e) => e.region === 'cn')
  const nonCnEntries = entries.filter((e) => e.region !== 'cn')
  const out: Record<string, CreditSnapshot> = {}

  try {
    const cnResults = await Promise.all(
      cnEntries.map(async (entry) => ({ id: entry.id, snap: await queryAccountCredits(entry, postFn) }))
    )
    for (const r of cnResults) {
      out[r.id] = r.snap
    }

    for (let i = 0; i < nonCnEntries.length; i++) {
      const entry = nonCnEntries[i]
      out[entry.id] = await queryAccountCredits(entry, postFn)
      if (i + 1 < nonCnEntries.length && aiSpacingMs > 0) {
        await sleep(aiSpacingMs)
      }
    }

    return out
  } finally {
    scoped?.destroy()
  }
}

export async function runDailyCheckin(
  auth: ParsedLiveAuth,
  httpPost?: HttpPostFn
): Promise<{ ok: boolean; alreadyCheckedIn?: boolean; message: string }> {
  const scoped = httpPost ? null : createKeepAliveHttpsPost()
  const postFn = httpPost ?? scoped!.httpPost
  const url = `https://${auth.domain}/billing/meter/daily-checkin`
  try {
    const res = await postWithRetry(postFn, url, buildCodeBuddyHeaders(auth), '{}', 3)
    if (res.status === 401 || res.status === 403) {
      return { ok: false, message: '登录态失效' }
    }
    try {
      const json = JSON.parse(res.body) as { code?: number; msg?: string; message?: string; data?: unknown }
      if (res.status >= 200 && res.status < 300 && (json.code === 0 || json.code === undefined)) {
        return { ok: true, message: '签到✓' }
      }
      const serverMsg = json.msg || json.message || `HTTP ${res.status}`
      if (/已签到|already/i.test(serverMsg)) {
        return { ok: true, alreadyCheckedIn: true, message: '已签到' }
      }
      return { ok: false, message: serverMsg }
    } catch {
      return {
        ok: res.status >= 200 && res.status < 300,
        message: res.status >= 200 && res.status < 300 ? '签到✓' : `HTTP ${res.status}`
      }
    }
  } finally {
    scoped?.destroy()
  }
}

function resolveCodeBuddyCli(): { command: string; argsPrefix: string[]; shell: boolean } {
  if (process.platform === 'win32') {
    const candidates: string[] = [path.join(os.homedir(), '.workbuddy-ai', 'binaries', 'node', 'global')]
    const pathEnv = process.env.PATH || ''
    for (const dir of pathEnv.split(path.delimiter)) {
      if (dir && dir.trim()) {
        candidates.push(dir.trim())
      }
    }

    for (const dir of candidates) {
      const nodeExe = path.join(dir, 'node.exe')
      const cbEntry = path.join(dir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy')
      if (fs.existsSync(nodeExe) && fs.existsSync(cbEntry)) {
        return { command: nodeExe, argsPrefix: [cbEntry], shell: false }
      }
      const cbStandalone = path.join(dir, 'codebuddy.cmd')
      if (fs.existsSync(cbStandalone)) {
        return { command: cbStandalone, argsPrefix: [], shell: true }
      }
    }
    return { command: 'codebuddy', argsPrefix: [], shell: true }
  }

  return { command: 'codebuddy', argsPrefix: [], shell: false }
}

export const sendActivePing: ActivePingFn = async ({
  auth,
  rawText,
  model,
  prompt,
  timeoutMs = 60_000
}) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cb-ping-'))
  try {
    const childEnv: NodeJS.ProcessEnv = { ...process.env }
    for (const key of [
      'CODEBUDDY_API_KEY',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy'
    ]) {
      delete childEnv[key]
    }
    childEnv.HOME = tmpHome
    childEnv.USERPROFILE = tmpHome
    childEnv.LOCALAPPDATA = path.join(tmpHome, 'AppData', 'Local')
    childEnv.APPDATA = path.join(tmpHome, 'AppData', 'Roaming')
    childEnv.XDG_DATA_HOME = path.join(tmpHome, '.local', 'share')
    childEnv.CODEBUDDY_CONFIG_DIR = path.join(tmpHome, '.codebuddy-cli')
    childEnv.CODEBUDDY_API_KEY_DISABLED = '1'
    childEnv.CODEBUDDY_INTERNET_ENVIRONMENT = auth.region === 'cn' ? 'internal' : 'external'
    childEnv.CODEBUDDY_MODEL = model
    childEnv.CODEBUDDY_BIG_SLOW_MODEL = model
    childEnv.CODEBUDDY_SMALL_FAST_MODEL = model
    childEnv.CODEBUDDY_CODE_SUBAGENT_MODEL = model
    childEnv.CODEBUDDY_CODE_DISABLE_TERMINAL_TITLE = '1'

    const isolatedAuthPath = resolveAuthFilePath(undefined, process.platform, childEnv)
    writeFileAtomic(isolatedAuthPath, rawText)

    const cli = resolveCodeBuddyCli()
    const args = [...cli.argsPrefix, '-p', prompt, '--model', model, '--output-format', 'text', '--tools', '']

    return await new Promise<{ ok: boolean; message: string }>((resolve) => {
      let stdout = ''
      let stderr = ''
      let settled = false

      const finish = (res: { ok: boolean; message: string }) => {
        if (settled) return
        settled = true
        resolve(res)
      }

      const child = spawn(cli.command, args, {
        cwd: tmpHome,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: cli.shell
      })

      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // Ignore kill failure
        }
        finish({ ok: false, message: `发送超时 (${Math.round(timeoutMs / 1000)}s)` })
      }, timeoutMs)

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < 4096) stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8')
      })

      child.once('error', (err) => {
        clearTimeout(timer)
        finish({ ok: false, message: `CLI 启动失败: ${err.message}` })
      })

      child.once('exit', (code) => {
        clearTimeout(timer)
        const combined = `${stdout}\n${stderr}`.trim()
        const lower = combined.toLowerCase()
        if (lower.includes('authentication required') || lower.includes('not logged in')) {
          finish({ ok: false, message: '未登录或Token失效' })
          return
        }
        if (code === 0 && stdout.trim().length > 0) {
          finish({ ok: true, message: `${prompt}✓` })
          return
        }
        const detail = (stderr || stdout || `exit ${code ?? 'unknown'}`).replace(/\s+/g, ' ').trim().slice(0, 80)
        finish({ ok: false, message: detail })
      })
    })
  } finally {
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    } catch {
      // Ignore temp cleanup error
    }
  }
}
