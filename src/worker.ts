import { spawn, type ChildProcess } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  createDefaultAgyKeyringAdapter,
  createDefaultOrcaQuotaReader,
  getAgyDisplayLabel,
  importCurrentAgyAccount,
  importFromCcSwitchAgy,
  normalizeEmail,
  readAgyVault,
  readLiveAgyAuth,
  removeAgyAccount,
  resolveAgyVaultPath,
  resolveCcSwitchAgyVaultPath,
  shouldAcceptQuotaReadingForAccount,
  switchAgyAccount,
  syncAgyVaultFreshness,
  type AgyCredentialPayload,
  type AgyKeyringAdapter,
  type AgyLastSwitchMeta,
  type OrcaQuotaReader
} from './agy-store'
import {
  clearCurrentAccount,
  DEFAULT_PING_MODEL,
  DEFAULT_PING_PROMPT,
  importCurrentAccount,
  importFromCcSwitch,
  isAuthEntryNewer,
  parseLiveAuthPayload,
  prepareAddAccount,
  queryAccountCredits,
  readLiveAuth,
  readVault,
  removeAccount,
  resolveAuthFilePath,
  resolveCcSwitchVaultPath,
  resolveLockFilePath,
  resolveStashPath,
  resolveVaultPath,
  restoreLoginStash,
  runDailyCheckin,
  scanAccountsByRegion,
  sendActivePing,
  switchAccount,
  syncVaultFreshness,
  type ActivePingFn,
  type HttpPostFn,
  type ParsedLiveAuth
} from './codebuddy-store'
import {
  fixAntigravityHookIssues,
  resolveAgySessionsDir,
  resolveGeminiConfigDir,
  scanAntigravityHooks
} from './hook-doctor'
import { ensurePopupScriptFile } from './popup-script'
import { detectActiveRateLimits } from './rate-limit'
import type {
  AccountView,
  ActionResult,
  AgyAccountView,
  AgyQuotaResets,
  CodeBuddyRegion,
  CreditSnapshot,
  HookDoctorReport,
  PluginStateSnapshot,
  RateLimitEvent
} from './protocol'

const STORAGE_CREDITS_KEY = 'creditsCache'
const STORAGE_LAST_SCAN_KEY = 'lastScanAt'
const STORAGE_RATE_LIMIT_KEY = 'rateLimitCache'
const STORAGE_AGY_QUOTA_RESETS_KEY = 'agyQuotaResets'
const STORAGE_AGY_LAST_SWITCH_KEY = 'agyLastSwitch'
const RATE_LIMIT_POLL_MS = 60_000
const AGY_LIVE_TTL_MS = 30_000
const POST_SWITCH_CAPTURE_DELAYS_MS = [3_000, 10_000, 25_000]
const STATUS_TEXT_LIMIT = 64
const STATUS_TOOLTIP_LIMIT = 256

let creditsCache: Record<string, CreditSnapshot> = {}
let rateLimitCache: Record<string, RateLimitEvent> = {}
let lastScanAt: number | null = null
let scanning = false
let pollTimer: ReturnType<typeof setInterval> | null = null
let rateLimitTimer: ReturnType<typeof setInterval> | null = null
let customHttpPostForTests: HttpPostFn | undefined
let activeAiSpacingMs = 150
let popupServer: http.Server | null = null
let popupPort = 0
let popupToken = ''
type PopupTab = 'cb' | 'agy'
let popupChild: ChildProcess | null = null
let popupChildTab: PopupTab | null = null
let popupSignalSeq = 0
let popupWarmupTimer: ReturnType<typeof setTimeout> | null = null
let customPopupLauncherForTests: ((opts: {
  port: number
  token: string
  scriptPath: string
  tab: PopupTab
}) => void) | null = null
let loginPendingRegion: 'cn' | 'ai' | null = null
let loginWatchTimer: ReturnType<typeof setInterval> | null = null
let customLoginTerminalLauncherForTests: ((opts: { region: 'cn' | 'ai'; envValue: 'internal' | 'external' }) => void) | null = null
let customActivePingForTests: ActivePingFn | null = null
let hookDoctorCache: HookDoctorReport | null = null
let lastNotifiedHookSig: string | null = null
let workerGeneration = 0
let customAgySessionsDirForTests: string | null | undefined = undefined
let customAgyKeyringAdapterForTests: AgyKeyringAdapter | null = null
let defaultAgyKeyringAdapter: AgyKeyringAdapter | null = null
let agyLiveCache: {
  email: string | null
  credential: AgyCredentialPayload | null
  readError: string | null
  checkedAt: number
} | null = null
let agyQuotaResetsCache: Record<string, AgyQuotaResets> = {}
let agyLastSwitch: AgyLastSwitchMeta | null = null
let customOrcaQuotaReaderForTests: OrcaQuotaReader | null = null
let defaultOrcaQuotaReader: OrcaQuotaReader | null = null
let postSwitchCaptureTimers: Array<ReturnType<typeof setTimeout>> = []

export function setHookDoctorAgySessionsDirForTests(dir: string | null | undefined): void {
  customAgySessionsDirForTests = dir
}

export function setAgyKeyringAdapterForTests(adapter: AgyKeyringAdapter | null): void {
  customAgyKeyringAdapterForTests = adapter
  agyLiveCache = null
}

export function setOrcaQuotaReaderForTests(reader: OrcaQuotaReader | null): void {
  customOrcaQuotaReaderForTests = reader
}

function getOrcaQuotaReader(): OrcaQuotaReader {
  if (customOrcaQuotaReaderForTests) return customOrcaQuotaReaderForTests
  if (!defaultOrcaQuotaReader) {
    defaultOrcaQuotaReader = createDefaultOrcaQuotaReader()
  }
  return defaultOrcaQuotaReader
}

function clearPostSwitchCaptureTimers(): void {
  for (const timer of postSwitchCaptureTimers) {
    clearTimeout(timer)
  }
  postSwitchCaptureTimers = []
}

function getAgyAdapter(): AgyKeyringAdapter {
  if (customAgyKeyringAdapterForTests) return customAgyKeyringAdapterForTests
  if (!defaultAgyKeyringAdapter) {
    defaultAgyKeyringAdapter = createDefaultAgyKeyringAdapter()
  }
  return defaultAgyKeyringAdapter
}

export function setHttpPostForTests(fn: HttpPostFn | null, aiSpacingMs = 0): void {
  customHttpPostForTests = fn ?? undefined
  activeAiSpacingMs = fn ? aiSpacingMs : 150
}

export function setActivePingForTests(fn: ActivePingFn | null): void {
  customActivePingForTests = fn
}

export function setPopupLauncherForTests(
  fn: ((opts: { port: number; token: string; scriptPath: string; tab: PopupTab }) => void) | null
): void {
  customPopupLauncherForTests = fn
}

export function setLoginTerminalLauncherForTests(
  fn: ((opts: { region: 'cn' | 'ai'; envValue: 'internal' | 'external' }) => void) | null
): void {
  customLoginTerminalLauncherForTests = fn
}

function stopLoginWatcher(): void {
  if (loginWatchTimer) {
    clearInterval(loginWatchTimer)
    loginWatchTimer = null
  }
  loginPendingRegion = null
}

function stopPopupResources(): void {
  if (popupWarmupTimer) {
    clearTimeout(popupWarmupTimer)
    popupWarmupTimer = null
  }
  if (popupChild && popupChild.exitCode === null && !popupChild.killed) {
    try {
      popupChild.kill()
    } catch {
      // Ignore kill failure
    }
  }
  popupChild = null
  popupChildTab = null
  popupSignalSeq = 0
  if (popupServer) {
    try {
      popupServer.close()
    } catch {
      // Ignore close failure
    }
  }
  popupServer = null
  popupPort = 0
  popupToken = ''
}

export function resetWorkerMemoryForTests(): void {
  creditsCache = {}
  rateLimitCache = {}
  lastScanAt = null
  scanning = false
  customPopupLauncherForTests = null
  customLoginTerminalLauncherForTests = null
  customActivePingForTests = null
  hookDoctorCache = null
  lastNotifiedHookSig = null
  workerGeneration += 1
  customAgySessionsDirForTests = undefined
  customAgyKeyringAdapterForTests = null
  defaultAgyKeyringAdapter = null
  agyLiveCache = null
  agyQuotaResetsCache = {}
  agyLastSwitch = null
  customOrcaQuotaReaderForTests = null
  defaultOrcaQuotaReader = null
  clearPostSwitchCaptureTimers()
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (rateLimitTimer) {
    clearInterval(rateLimitTimer)
    rateLimitTimer = null
  }
  stopLoginWatcher()
  stopPopupResources()
  clearPostSwitchCaptureTimers()
}

function clampText(text: string, maxLen: number): string {
  const clean = text.replace(/[\r\n]+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, Math.max(0, maxLen - 1))}…`
}

function regionShortLabel(region: CodeBuddyRegion | null): string {
  if (region === 'cn') return '国内'
  if (region === 'ai') return '海外'
  return '其他'
}

function formatCreditsShort(credits: CreditSnapshot | null): string {
  if (!credits) return '未扫描'
  if (credits.status === 'expired') return '已失效'
  if (credits.status === 'error') return '查询失败'
  return `${Number.isInteger(credits.total) ? credits.total : credits.total.toFixed(1)}分`
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function formatRateLimitShort(resetAt: number, now = Date.now()): string {
  const d = new Date(resetAt)
  const n = new Date(now)
  const sameDay =
    d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

function formatRateLimitDetail(ev: RateLimitEvent, now = Date.now()): string {
  const base = `429 限流中，${formatRateLimitShort(ev.resetAt, now)} 恢复`
  return ev.model ? `${base}（${ev.model}）` : base
}

function refreshRateLimits(nowMs = Date.now()): boolean {
  let detected: Record<string, RateLimitEvent> = {}
  try {
    detected = detectActiveRateLimits(nowMs)
  } catch {
    detected = {}
  }
  const next: Record<string, RateLimitEvent> = {}
  for (const [id, ev] of Object.entries({ ...rateLimitCache, ...detected })) {
    if (ev && typeof ev.resetAt === 'number' && ev.resetAt > nowMs) {
      next[id] = ev
    }
  }
  const changed = JSON.stringify(next) !== JSON.stringify(rateLimitCache)
  rateLimitCache = next
  return changed
}

type ReadSettings = {
  vaultOverride: string
  vaultPath: string
  authFilePath: string
  ccSwitchVaultPath: string
  autoScanMinutes: number
  syncLaunchEnv: boolean
  hookDoctorEnabled: boolean
  geminiConfigDir: string
  agySwitcherEnabled: boolean
  agyVaultOverride: string
  agyVaultPath: string
  ccSwitchAgyVaultPath: string
}

async function readPluginSettings(orca: OrcaWorkerApi): Promise<ReadSettings> {
  const raw = await orca.settings.get()
  const vaultOverride = typeof raw.vaultPath === 'string' ? raw.vaultPath.trim() : ''
  const authOverride = typeof raw.authFilePath === 'string' ? raw.authFilePath.trim() : ''
  const ccSwitchOverride = typeof raw.ccSwitchVaultPath === 'string' ? raw.ccSwitchVaultPath.trim() : ''
  const geminiConfigOverride = typeof raw.geminiConfigDir === 'string' ? raw.geminiConfigDir.trim() : ''
  const agyVaultOverride = typeof raw.agyVaultPath === 'string' ? raw.agyVaultPath.trim() : ''
  const ccSwitchAgyOverride =
    typeof raw.ccSwitchAgyVaultPath === 'string' ? raw.ccSwitchAgyVaultPath.trim() : ''
  const autoScanMinutes =
    typeof raw.autoScanMinutes === 'number' && Number.isFinite(raw.autoScanMinutes)
      ? Math.max(0, Math.min(1440, Math.floor(raw.autoScanMinutes)))
      : 15
  const syncLaunchEnv = raw.syncLaunchEnv !== false
  const hookDoctorEnabled = raw.hookDoctorEnabled !== false
  const agySwitcherEnabled = raw.agySwitcherEnabled !== false
  return {
    vaultOverride,
    vaultPath: resolveVaultPath(vaultOverride),
    authFilePath: resolveAuthFilePath(authOverride),
    ccSwitchVaultPath: resolveCcSwitchVaultPath(ccSwitchOverride),
    autoScanMinutes,
    syncLaunchEnv,
    hookDoctorEnabled,
    geminiConfigDir: resolveGeminiConfigDir(geminiConfigOverride),
    agySwitcherEnabled,
    agyVaultOverride,
    agyVaultPath: resolveAgyVaultPath(agyVaultOverride),
    ccSwitchAgyVaultPath: resolveCcSwitchAgyVaultPath(ccSwitchAgyOverride)
  }
}

function collectParsedEntries(settings: ReadSettings): {
  entries: Map<string, ParsedLiveAuth>
  rawByAccountId: Map<string, string>
  activeId: string | null
  activeRegion: CodeBuddyRegion | null
  liveReadError: string | null
  vaultError: string | null
  lockActive: boolean
  vaultAccountIds: Set<string>
  authenticatedAtMap: Map<string, number | null>
} {
  const entries = new Map<string, ParsedLiveAuth>()
  const rawByAccountId = new Map<string, string>()
  const vaultAccountIds = new Set<string>()
  const authenticatedAtMap = new Map<string, number | null>()

  // 独立账号库是唯一权威来源；不再每次把 CC Switch 账号合并进来，避免已移除账号复活
  const { vault, error: vaultError } = readVault(settings.vaultPath)
  for (const [key, item] of Object.entries(vault.accounts)) {
    vaultAccountIds.add(key)
    authenticatedAtMap.set(key, typeof item.authenticated_at === 'number' ? item.authenticated_at : null)
    const parsedRes = parseLiveAuthPayload(item.raw, {
      uid: item.uid,
      domain: item.domain,
      nickname: item.nickname,
      refreshExpiresAt: item.refresh_expires_at
    })
    if (parsedRes.ok) {
      entries.set(parsedRes.parsed.id, parsedRes.parsed)
      rawByAccountId.set(parsedRes.parsed.id, item.raw)
    }
  }

  const live = readLiveAuth(settings.authFilePath)
  if (live.parsed && live.rawText) {
    const existingRaw = rawByAccountId.get(live.parsed.id)
    if (!existingRaw || isAuthEntryNewer(live.rawText, existingRaw)) {
      entries.set(live.parsed.id, live.parsed)
      rawByAccountId.set(live.parsed.id, live.rawText)
    }
  }

  const lockActive = fs.existsSync(resolveLockFilePath(settings.authFilePath))

  return {
    entries,
    rawByAccountId,
    activeId: live.parsed?.id ?? null,
    activeRegion: live.parsed?.region ?? null,
    liveReadError: live.error,
    vaultError,
    lockActive,
    vaultAccountIds,
    authenticatedAtMap
  }
}

function toJsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function sortAccountViews(accounts: AccountView[]): AccountView[] {
  const regionRank = (r: CodeBuddyRegion) => (r === 'cn' ? 0 : r === 'ai' ? 1 : 2)
  return [...accounts].sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1
    const rr = regionRank(a.region) - regionRank(b.region)
    if (rr !== 0) return rr
    return a.nickname.localeCompare(b.nickname, 'zh-Hans-CN')
  })
}

async function refreshAgyLiveCache(
  settings: ReadSettings,
  force = false
): Promise<typeof agyLiveCache> {
  if (!settings.agySwitcherEnabled) return null
  if (!force && agyLiveCache && Date.now() - agyLiveCache.checkedAt < AGY_LIVE_TTL_MS) {
    return agyLiveCache
  }
  const live = await readLiveAgyAuth(getAgyAdapter())
  agyLiveCache = {
    email: live.email,
    credential: live.credential,
    readError: live.error,
    checkedAt: Date.now()
  }
  return agyLiveCache
}

function withAgyQuotaCompact(view: AgyAccountView, resets: AgyQuotaResets | null): AgyAccountView {
  if (!resets) return view
  return {
    ...view,
    quotaCompact: formatAgyQuotaCompact(resets),
    quotaDepleted: isAgyQuotaDepletedActive(resets)
  }
}

function buildAgyStateFields(settings: ReadSettings): Pick<
  PluginStateSnapshot,
  | 'agySwitcherEnabled'
  | 'agyActiveAccountId'
  | 'agyActiveEmail'
  | 'agyVaultPath'
  | 'agyCcSwitchAvailable'
  | 'agyCcSwitchVaultPath'
  | 'agyLiveReadError'
  | 'agyVaultError'
  | 'agyAccounts'
> {
  if (!settings.agySwitcherEnabled) {
    return {
      agySwitcherEnabled: false,
      agyActiveAccountId: null,
      agyActiveEmail: null,
      agyVaultPath: settings.agyVaultPath,
      agyCcSwitchAvailable: fs.existsSync(settings.ccSwitchAgyVaultPath),
      agyCcSwitchVaultPath: settings.ccSwitchAgyVaultPath,
      agyLiveReadError: null,
      agyVaultError: null,
      agyAccounts: []
    }
  }

  const { vault, error: vaultError } = readAgyVault(settings.agyVaultPath)
  const activeEmail = agyLiveCache?.email ?? null
  const activeEmailNorm = normalizeEmail(activeEmail)
  let activeAccountId: string | null = null
  const views: AgyAccountView[] = []
  let matchedLiveInVault = false

  for (const acc of Object.values(vault.accounts)) {
    const isActive = Boolean(activeEmailNorm && normalizeEmail(acc.email) === activeEmailNorm)
    if (isActive) {
      activeAccountId = acc.sub
      matchedLiveInVault = true
    }
    views.push(
      withAgyQuotaCompact(
        {
          id: acc.sub,
          email: acc.email,
          label: getAgyDisplayLabel(acc),
          ...(acc.name ? { name: acc.name } : {}),
          isActive,
          isInVault: true,
          requiresReauth: acc.requires_reauth === true,
          hasRefreshToken:
            typeof acc.credential?.token?.refresh_token === 'string' &&
            acc.credential.token.refresh_token.trim().length > 0,
          authenticatedAt: typeof acc.authenticated_at === 'number' ? acc.authenticated_at : null,
          quotaResets: agyQuotaResetsCache[normalizeEmail(acc.email)] ?? null
        },
        agyQuotaResetsCache[normalizeEmail(acc.email)] ?? null
      )
    )
  }

  if (activeEmail && !matchedLiveInVault) {
    const liveId = `email:${activeEmailNorm}`
    activeAccountId = liveId
    const liveResets = agyQuotaResetsCache[activeEmailNorm] ?? null
    views.push(
      withAgyQuotaCompact(
        {
          id: liveId,
          email: activeEmail,
          label: activeEmail,
          isActive: true,
          isInVault: false,
          requiresReauth: false,
          hasRefreshToken:
            typeof agyLiveCache?.credential?.token?.refresh_token === 'string' &&
            agyLiveCache.credential.token.refresh_token.trim().length > 0,
          authenticatedAt: null,
          quotaResets: liveResets
        },
        liveResets
      )
    )
  }

  views.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1
    const byLabel = a.label.localeCompare(b.label, 'zh-Hans-CN')
    if (byLabel !== 0) return byLabel
    return a.email.localeCompare(b.email)
  })

  const agyPendingResetCapture = Boolean(
    activeEmailNorm && agyLastSwitch && normalizeEmail(agyLastSwitch.email) === activeEmailNorm
  )

  return {
    agySwitcherEnabled: true,
    agyActiveAccountId: activeAccountId,
    agyActiveEmail: activeEmail,
    agyVaultPath: settings.agyVaultPath,
    agyCcSwitchAvailable: fs.existsSync(settings.ccSwitchAgyVaultPath),
    agyCcSwitchVaultPath: settings.ccSwitchAgyVaultPath,
    agyLiveReadError: agyLiveCache?.readError ?? null,
    agyVaultError: vaultError,
    agyPendingResetCapture,
    agyAccounts: views
  }
}

async function buildStateSnapshot(
  orca: OrcaWorkerApi,
  opts: { forceAgyRefresh?: boolean; skipAgyLiveRefresh?: boolean } = {}
): Promise<{
  settings: ReadSettings
  parsedEntries: Map<string, ParsedLiveAuth>
  rawByAccountId: Map<string, string>
  state: PluginStateSnapshot
}> {
  const settings = await readPluginSettings(orca)
  if (settings.agySwitcherEnabled && !opts.skipAgyLiveRefresh) {
    await refreshAgyLiveCache(settings, opts.forceAgyRefresh === true)
  }
  const rateLimitChanged = refreshRateLimits()
  if (rateLimitChanged) {
    try {
      await persistRateLimits(orca)
    } catch (err) {
      orca.log(`persist rate limits failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const collected = collectParsedEntries(settings)

  const accounts: AccountView[] = []
  for (const entry of collected.entries.values()) {
    accounts.push({
      id: entry.id,
      uid: entry.uid,
      domain: entry.domain,
      region: entry.region,
      nickname: entry.nickname,
      ...(entry.phoneNumber ? { phoneNumber: entry.phoneNumber } : {}),
      ...(entry.accountType ? { accountType: entry.accountType } : {}),
      isActive: entry.id === collected.activeId,
      isInVault: collected.vaultAccountIds.has(entry.id),
      expiresAt: entry.expiresAt,
      refreshExpiresAt: entry.refreshExpiresAt,
      authenticatedAt: collected.authenticatedAtMap.get(entry.id) ?? null,
      credits: creditsCache[entry.id] ?? null,
      rateLimit: rateLimitCache[entry.id] ?? null
    })
  }

  const agyFields = buildAgyStateFields(settings)
  const state: PluginStateSnapshot = {
    activeAccountId: collected.activeId,
    activeRegion: collected.activeRegion,
    liveReadError: collected.liveReadError,
    vaultError: collected.vaultError,
    vaultPath: settings.vaultPath,
    authFilePath: settings.authFilePath,
    lockActive: collected.lockActive,
    syncLaunchEnv: settings.syncLaunchEnv,
    ccSwitchAvailable: fs.existsSync(settings.ccSwitchVaultPath),
    ccSwitchVaultPath: settings.ccSwitchVaultPath,
    loginPendingRegion,
    hasLoginStash: fs.existsSync(resolveStashPath(settings.vaultPath)),
    scanning,
    lastScanAt,
    accounts: sortAccountViews(accounts),
    hookDoctorEnabled: settings.hookDoctorEnabled,
    hookDoctor: hookDoctorCache,
    ...agyFields
  }

  return {
    settings,
    parsedEntries: collected.entries,
    rawByAccountId: collected.rawByAccountId,
    state: toJsonSafe(state)
  }
}

type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

async function updateStatusBarItem(
  orca: OrcaWorkerApi,
  id: string,
  patch: { text?: string; tone?: StatusBarTone; tooltip?: string; visible?: boolean }
): Promise<void> {
  try {
    await orca.host.call('statusBar.update', { id, ...patch })
  } catch (err) {
    orca.log(`statusBar.update ${id} failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function syncStatusBar(orca: OrcaWorkerApi, state: PluginStateSnapshot): Promise<void> {
  const active = state.accounts.find((a) => a.isActive) ?? null

  let usageText = 'CB 未登录'
  let usageTone: StatusBarTone = 'neutral'

  if (state.scanning) {
    usageText = active ? `CB ${regionShortLabel(active.region)}·${active.nickname} 扫描中…` : 'CB 扫描积分中…'
    usageTone = 'accent'
  } else if (state.liveReadError) {
    usageText = 'CB 登录态异常'
    usageTone = 'danger'
  } else if (active) {
    const creditLabel = formatCreditsShort(active.credits)
    if (active.rateLimit) {
      usageText = `CB ${regionShortLabel(active.region)}·${active.nickname} 429限流 ${formatRateLimitShort(active.rateLimit.resetAt)}恢复`
      usageTone = 'danger'
    } else {
      usageText = `CB ${regionShortLabel(active.region)}·${active.nickname} ${creditLabel}`
      if (!active.credits) {
        usageTone = 'neutral'
      } else if (active.credits.status === 'expired' || active.credits.total < 15) {
        usageTone = 'danger'
      } else if (active.credits.status === 'error' || active.credits.total < 150) {
        usageTone = 'warning'
      } else {
        usageTone = 'success'
      }
    }
  }

  const tooltipLines: string[] = []
  if (active) {
    const activeDetail = active.rateLimit
      ? `429 限流中，${formatRateLimitShort(active.rateLimit.resetAt)} 恢复${active.rateLimit.model ? ` (${active.rateLimit.model})` : ''}`
      : formatCreditsShort(active.credits)
    tooltipLines.push(`当前: [${regionShortLabel(active.region)}] ${active.nickname} (${activeDetail})`)
  } else {
    tooltipLines.push('当前未登录 CodeBuddy')
  }
  const others = state.accounts.filter((a) => !a.isActive).slice(0, 4)
  if (others.length > 0) {
    tooltipLines.push(
      others
        .map((a) => {
          const rl = a.rateLimit ? ` 429限流至${formatRateLimitShort(a.rateLimit.resetAt)}` : ''
          return `${regionShortLabel(a.region)}·${a.nickname}:${formatCreditsShort(a.credits)}${rl}`
        })
        .join(' | ')
    )
  }
  if (state.hookDoctor && state.hookDoctor.errorCount > 0) {
    tooltipLines.push(`Hook 异常(${state.hookDoctor.errorCount})`)
    if (usageTone === 'neutral' || usageTone === 'success') {
      usageTone = 'warning'
    }
  }
  tooltipLines.push('点击弹出账号切换面板')

  await updateStatusBarItem(orca, 'cb-usage', {
    text: clampText(usageText, STATUS_TEXT_LIMIT),
    tone: usageTone,
    tooltip: clampText(tooltipLines.join(' · '), STATUS_TOOLTIP_LIMIT)
  })

  // Antigravity 使用独立状态栏项，颜色与 tone 不受 CB 积分/限流影响，反之亦然
  const agyActive = (state.agyAccounts ?? []).find((a) => a.isActive) ?? null
  const agyQuota = agyActive?.quotaCompact
  if (state.agySwitcherEnabled === false || !agyActive || !agyQuota) {
    await updateStatusBarItem(orca, 'agy-usage', { visible: false })
    return
  }
  const agyPlain = agyQuota.replace('\t', ' ')
  const agyTooltip = `AGY ${agyActive.label}（${agyActive.email}）：${agyPlain}${agyActive.quotaDepleted ? ' 烧干' : ''} · 点击弹出账号切换面板`
  await updateStatusBarItem(orca, 'agy-usage', {
    visible: true,
    text: clampText(`AGY ${agyPlain}`, STATUS_TEXT_LIMIT),
    tone: agyActive.quotaDepleted ? 'danger' : 'accent',
    tooltip: clampText(agyTooltip, STATUS_TOOLTIP_LIMIT)
  })
}

async function persistRateLimits(orca: OrcaWorkerApi): Promise<void> {
  await orca.storage.set(STORAGE_RATE_LIMIT_KEY, toJsonSafe(rateLimitCache))
}

async function persistCredits(orca: OrcaWorkerApi): Promise<void> {
  await orca.storage.set(STORAGE_CREDITS_KEY, toJsonSafe(creditsCache))
  if (lastScanAt !== null) {
    await orca.storage.set(STORAGE_LAST_SCAN_KEY, lastScanAt)
  }
  await persistRateLimits(orca)
}

async function broadcastState(
  orca: OrcaWorkerApi,
  opts: { forceAgyRefresh?: boolean; skipAgyLiveRefresh?: boolean } = {}
): Promise<PluginStateSnapshot> {
  const { state } = await buildStateSnapshot(orca, opts)
  await syncStatusBar(orca, state)
  orca.panels.post('cb.stateChanged', state)
  return state
}

function formatAgyResetBrief(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getMonth() + 1)}.${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function isWindowDepletedActive(depleted: boolean | undefined, ts: number | null, now: number): boolean {
  return Boolean(depleted) && (ts === null || ts > now)
}

function formatAgyQuotaCompact(resets: AgyQuotaResets): string {
  const weeklyPct = resets.geminiWeeklyRemainingPct ?? resets.thirdPartyWeeklyRemainingPct
  const fiveHourPct = resets.gemini5hRemainingPct ?? resets.thirdParty5hRemainingPct
  const weeklyAt = resets.geminiWeeklyAt ?? resets.thirdPartyWeeklyAt
  const fiveHourAt = resets.gemini5hAt ?? resets.thirdParty5hAt
  const pctText = (v: number | null | undefined): string => (v === null || v === undefined ? '--' : String(v))
  const tsText = (v: number | null): string => (v === null ? '--' : formatAgyResetBrief(v))
  return `周/5|${pctText(weeklyPct)}%/${pctText(fiveHourPct)}%\t ${tsText(weeklyAt)}/${tsText(fiveHourAt)}`
}

function isAgyQuotaDepletedActive(resets: AgyQuotaResets, now = Date.now()): boolean {
  const hasGeminiWeekly = resets.geminiWeeklyRemainingPct !== null && resets.geminiWeeklyRemainingPct !== undefined
  const hasGemini5h = resets.gemini5hRemainingPct !== null && resets.gemini5hRemainingPct !== undefined
  const windows = [
    {
      pct: resets.geminiWeeklyRemainingPct ?? resets.thirdPartyWeeklyRemainingPct,
      depleted: hasGeminiWeekly ? resets.geminiWeeklyDepleted : resets.thirdPartyWeeklyDepleted,
      at: resets.geminiWeeklyAt ?? resets.thirdPartyWeeklyAt
    },
    {
      pct: resets.gemini5hRemainingPct ?? resets.thirdParty5hRemainingPct,
      depleted: hasGemini5h ? resets.gemini5hDepleted : resets.thirdParty5hDepleted,
      at: resets.gemini5hAt ?? resets.thirdParty5hAt
    }
  ]
  return windows.some((w) => {
    const depleted = w.depleted === true || (typeof w.pct === 'number' && w.pct <= 5)
    return isWindowDepletedActive(depleted, w.at, now)
  })
}

function formatAgyResetsBrief(resets: AgyQuotaResets, now = Date.now()): string {
  const compact = formatAgyQuotaCompact(resets)
  return isAgyQuotaDepletedActive(resets, now) ? `${compact} 烧干` : compact
}

async function persistAgyQuotaResets(orca: OrcaWorkerApi): Promise<void> {
  await orca.storage.set(STORAGE_AGY_QUOTA_RESETS_KEY, toJsonSafe(agyQuotaResetsCache))
}

async function persistAgyLastSwitch(orca: OrcaWorkerApi): Promise<void> {
  if (agyLastSwitch) {
    await orca.storage.set(STORAGE_AGY_LAST_SWITCH_KEY, toJsonSafe(agyLastSwitch))
  } else {
    await orca.storage.delete(STORAGE_AGY_LAST_SWITCH_KEY)
  }
}

async function captureActiveAgyQuotaResets(
  orca: OrcaWorkerApi,
  settings: ReadSettings
): Promise<{
  captured: boolean
  changed: boolean
  pending: boolean
  record: AgyQuotaResets | null
}> {
  if (!settings.agySwitcherEnabled) {
    return { captured: false, changed: false, pending: false, record: null }
  }
  const activeEmail = agyLiveCache?.email ?? null
  const activeNorm = normalizeEmail(activeEmail)
  if (!activeNorm) {
    return { captured: false, changed: false, pending: false, record: null }
  }

  let reading = null
  try {
    reading = await getOrcaQuotaReader()()
  } catch (err) {
    orca.log(`read Orca quota resets failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  const isPending = Boolean(agyLastSwitch && normalizeEmail(agyLastSwitch.email) === activeNorm)
  if (
    !reading ||
    !shouldAcceptQuotaReadingForAccount({
      reading,
      activeEmail: activeNorm,
      lastSwitch: agyLastSwitch,
      existingResetsByEmail: agyQuotaResetsCache
    })
  ) {
    return {
      captured: false,
      changed: false,
      pending: isPending,
      record: agyQuotaResetsCache[activeNorm] ?? null
    }
  }

  const nextRecord: AgyQuotaResets = {
    geminiWeeklyAt: reading.geminiWeeklyAt,
    gemini5hAt: reading.gemini5hAt,
    thirdPartyWeeklyAt: reading.thirdPartyWeeklyAt,
    thirdParty5hAt: reading.thirdParty5hAt,
    geminiWeeklyDepleted: reading.geminiWeeklyDepleted,
    gemini5hDepleted: reading.gemini5hDepleted,
    thirdPartyWeeklyDepleted: reading.thirdPartyWeeklyDepleted,
    thirdParty5hDepleted: reading.thirdParty5hDepleted,
    geminiWeeklyRemainingPct: reading.geminiWeeklyRemainingPct,
    gemini5hRemainingPct: reading.gemini5hRemainingPct,
    thirdPartyWeeklyRemainingPct: reading.thirdPartyWeeklyRemainingPct,
    thirdParty5hRemainingPct: reading.thirdParty5hRemainingPct,
    recordedAt: reading.updatedAt,
    source: reading.source
  }
  const prev = agyQuotaResetsCache[activeNorm]
  const recordChanged = JSON.stringify(prev ?? null) !== JSON.stringify(nextRecord)
  let changed = false

  if (recordChanged) {
    agyQuotaResetsCache = { ...agyQuotaResetsCache, [activeNorm]: nextRecord }
    await persistAgyQuotaResets(orca)
    changed = true
  }
  if (isPending) {
    agyLastSwitch = null
    await persistAgyLastSwitch(orca)
    changed = true
  }
  return { captured: true, changed, pending: false, record: nextRecord }
}

function schedulePostSwitchQuotaCapture(orca: OrcaWorkerApi, expectedEmailNorm: string): void {
  clearPostSwitchCaptureTimers()
  const gen = workerGeneration
  for (const delayMs of POST_SWITCH_CAPTURE_DELAYS_MS) {
    const timer = setTimeout(() => {
      if (gen !== workerGeneration) return
      if (normalizeEmail(agyLiveCache?.email) !== expectedEmailNorm) return
      void (async () => {
        try {
          const settings = await readPluginSettings(orca)
          const res = await captureActiveAgyQuotaResets(orca, settings)
          if (gen !== workerGeneration) return
          if (res.captured) {
            clearPostSwitchCaptureTimers()
            if (res.changed) {
              await broadcastState(orca, { skipAgyLiveRefresh: true })
            }
          }
        } catch (err) {
          orca.log(`post-switch quota capture failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })()
    }, delayMs)
    postSwitchCaptureTimers.push(timer)
  }
}

async function performAgyRefresh(orca: OrcaWorkerApi, notify = false): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  if (!settings.agySwitcherEnabled) {
    const state = await broadcastState(orca, { skipAgyLiveRefresh: true })
    return { ok: false, message: 'Antigravity 账号切换未启用', state }
  }
  await refreshAgyLiveCache(settings, true)
  const capRes = await captureActiveAgyQuotaResets(orca, settings)
  const state = await broadcastState(orca, { skipAgyLiveRefresh: true })
  const active = (state.agyAccounts ?? []).find((a) => a.isActive)
  let msg: string
  if (state.agyLiveReadError) {
    msg = state.agyLiveReadError
  } else if (!active) {
    msg = '未检测到当前 Antigravity 登录账号'
  } else if (capRes.captured && capRes.record) {
    const brief = formatAgyResetsBrief(capRes.record)
    msg = brief
      ? `已同步 Antigravity 额度（${active.label}）：${brief}`
      : `当前 Antigravity 账号：${active.label}（${active.email}）`
  } else if (capRes.pending) {
    msg = `当前 Antigravity 账号：${active.label} · Orca 尚未刷新该账号配额，请在 Orca 刷新后点「刷新当前」或稍候自动同步`
  } else {
    msg = `当前 Antigravity 账号：${active.label}（${active.email}）`
  }
  if (notify) {
    await orca.host.call('notifications.show', { title: 'Antigravity 账号状态', body: msg }).catch(() => {})
  }
  return { ok: !state.agyLiveReadError, message: msg, state }
}

async function performAgySwitch(
  orca: OrcaWorkerApi,
  accountId: string,
  notify = false
): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  try {
    // Best-effort capture of the outgoing account's latest Orca reset dates before switching
    try {
      await refreshAgyLiveCache(settings, false)
      await captureActiveAgyQuotaResets(orca, settings)
    } catch {
      // Never block switching on quota capture errors
    }

    const res = await switchAgyAccount(accountId, {
      vaultPath: settings.agyVaultPath,
      adapter: getAgyAdapter()
    })
    await refreshAgyLiveCache(settings, true)
    const label = getAgyDisplayLabel(res.account)
    if (res.switched) {
      const targetEmailNorm = normalizeEmail(res.account.email)
      agyLastSwitch = { email: targetEmailNorm, switchedAt: Date.now() }
      await persistAgyLastSwitch(orca)
      schedulePostSwitchQuotaCapture(orca, targetEmailNorm)
    }
    const baseMsg = res.alreadyActive
      ? `当前已是 Antigravity 账号：${label}（${res.account.email}）`
      : `已切换 Antigravity 账号：${label}（${res.account.email}）（新会话生效；待 Orca 刷新配额后自动同步剩余额度）`
    const msg = res.scopeWarning ? `${baseMsg}；提示：${res.scopeWarning}` : baseMsg
    const state = await broadcastState(orca, { skipAgyLiveRefresh: true })
    if (notify) {
      await orca.host.call('notifications.show', { title: 'Antigravity 账号已切换', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await refreshAgyLiveCache(settings, true)
    const state = await broadcastState(orca, { skipAgyLiveRefresh: true })
    if (notify) {
      await orca.host.call('notifications.show', { title: 'Antigravity 切号失败', body: msg }).catch(() => {})
    }
    return { ok: false, message: msg, state }
  }
}

async function performAgyImportCurrent(orca: OrcaWorkerApi, notify = false): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  try {
    const saved = await importCurrentAgyAccount({
      vaultPath: settings.agyVaultPath,
      adapter: getAgyAdapter()
    })
    await refreshAgyLiveCache(settings, true)
    const msg = `已导入当前 Antigravity 账号：${getAgyDisplayLabel(saved)}（${saved.email}）`
    const state = await broadcastState(orca, { skipAgyLiveRefresh: true })
    if (notify) {
      await orca.host.call('notifications.show', { title: 'Antigravity 导入账号', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const state = await broadcastState(orca, { skipAgyLiveRefresh: true })
    return { ok: false, message: msg, state }
  }
}

async function performAgyImportFromCcSwitch(
  orca: OrcaWorkerApi,
  notify = false
): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  try {
    const res = importFromCcSwitchAgy({
      vaultPath: settings.agyVaultPath,
      ccSwitchAgyVaultPath: settings.ccSwitchAgyVaultPath
    })
    await refreshAgyLiveCache(settings, true)
    const msg = `已从 CC Switch 同步 Antigravity：新增 ${res.imported} 个、更新 ${res.updated} 个，当前共 ${res.total} 个账号`
    const state = await broadcastState(orca, { skipAgyLiveRefresh: true })
    if (notify) {
      await orca.host.call('notifications.show', { title: 'Antigravity 同步账号', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const state = await broadcastState(orca, { skipAgyLiveRefresh: true })
    return { ok: false, message: msg, state }
  }
}

async function performAgyRemoveAccount(
  orca: OrcaWorkerApi,
  accountId: string,
  notify = false
): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  try {
    const removed = removeAgyAccount(accountId, { vaultPath: settings.agyVaultPath })
    const msg = `已从独立账号库移除 Antigravity 账号：${removed.label}（${removed.email}）（未注销当前系统登录）`
    const state = await broadcastState(orca, { skipAgyLiveRefresh: true })
    if (notify) {
      await orca.host.call('notifications.show', { title: 'Antigravity 移除账号', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const state = await broadcastState(orca, { skipAgyLiveRefresh: true })
    return { ok: false, message: msg, state }
  }
}

async function listLocalWorkspacePaths(orca: OrcaWorkerApi): Promise<string[]> {
  if (!orca.host.has('workspace.list')) return []
  try {
    const res = await orca.host.call('workspace.list')
    return (res.workspaces ?? [])
      .filter((w) => (!w.hostId || w.hostId === 'local') && typeof w.path === 'string' && w.path.trim().length > 0)
      .map((w) => w.path)
  } catch (err) {
    orca.log(`workspace.list failed: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

async function performHookScan(
  orca: OrcaWorkerApi,
  opts: { notifyOnNewErrors?: boolean; forceNotify?: boolean; extraWorkspacePaths?: string[] } = {}
): Promise<ActionResult> {
  const gen = workerGeneration
  const settings = await readPluginSettings(orca)
  const wsPaths = [...(await listLocalWorkspacePaths(orca)), ...(opts.extraWorkspacePaths ?? [])]
  const agySessionsDir =
    customAgySessionsDirForTests !== undefined ? customAgySessionsDirForTests : resolveAgySessionsDir()

  const report = scanAntigravityHooks({
    geminiConfigDir: settings.geminiConfigDir,
    workspacePaths: wsPaths,
    agySessionsDir
  })

  if (gen !== workerGeneration) {
    const { state } = await buildStateSnapshot(orca)
    return { ok: false, message: '插件已重载，本次 Hook 体检结果已忽略', state }
  }

  hookDoctorCache = report
  const state = await broadcastState(orca)
  const msg =
    report.issues.length === 0
      ? `Antigravity Hook 体检通过：已扫描 ${report.scannedWorkspaces} 个工作区、${report.scannedHookFiles} 份配置，未发现问题。`
      : `Antigravity Hook 体检发现 ${report.errorCount} 个错误、${report.warningCount} 个警告（${report.fixableCount} 项可一键修复）。`

  if (opts.forceNotify) {
    await orca.host
      .call('notifications.show', { title: 'Antigravity Hook 体检', body: msg })
      .catch(() => {})
  } else if (opts.notifyOnNewErrors) {
    if (report.errorCount > 0) {
      const sig = report.issues
        .filter((i) => i.severity === 'error')
        .map((i) => i.id)
        .sort()
        .join('|')
      if (sig !== lastNotifiedHookSig) {
        lastNotifiedHookSig = sig
        await orca.host
          .call('notifications.show', { title: 'Antigravity Hook 体检发现异常', body: msg })
          .catch(() => {})
      }
    } else {
      lastNotifiedHookSig = null
    }
  }

  return { ok: report.errorCount === 0, message: msg, state }
}

async function performHookFix(
  orca: OrcaWorkerApi,
  issueIds?: string[],
  notify = false
): Promise<ActionResult> {
  const gen = workerGeneration
  const settings = await readPluginSettings(orca)
  const wsPaths = await listLocalWorkspacePaths(orca)
  const agySessionsDir =
    customAgySessionsDirForTests !== undefined ? customAgySessionsDirForTests : resolveAgySessionsDir()

  const fresh = scanAntigravityHooks({
    geminiConfigDir: settings.geminiConfigDir,
    workspacePaths: wsPaths,
    agySessionsDir
  })
  const fixRes = fixAntigravityHookIssues(fresh, { issueIds })
  const rechecked = scanAntigravityHooks({
    geminiConfigDir: settings.geminiConfigDir,
    workspacePaths: wsPaths,
    agySessionsDir
  })

  if (gen !== workerGeneration) {
    const { state } = await buildStateSnapshot(orca)
    return { ok: false, message: '插件已重载，本次修复已终止', state }
  }

  hookDoctorCache = rechecked
  if (rechecked.errorCount === 0) {
    lastNotifiedHookSig = null
  }
  const state = await broadcastState(orca)

  let msg: string
  if (fixRes.errors.length > 0) {
    msg = `已修复 ${fixRes.fixedCount} 项（备份 ${fixRes.backups.length} 份），失败 ${fixRes.errors.length} 项：${fixRes.errors[0]}`
  } else if (fixRes.fixedCount > 0) {
    msg = `已修复 ${fixRes.fixedCount} 项（已自动备份 ${fixRes.backups.length} 份文件），剩余错误 ${rechecked.errorCount} 个、警告 ${rechecked.warningCount} 个。`
  } else {
    msg = `没有可自动修复的问题（剩余错误 ${rechecked.errorCount} 个、警告 ${rechecked.warningCount} 个）。`
  }

  if (notify) {
    await orca.host
      .call('notifications.show', { title: 'Antigravity Hook 修复', body: msg })
      .catch(() => {})
  }

  return { ok: fixRes.errors.length === 0, message: msg, state }
}

async function performScanAll(orca: OrcaWorkerApi, notify = false): Promise<ActionResult> {
  if (scanning) {
    const { state } = await buildStateSnapshot(orca)
    return { ok: false, message: '正在扫描中，请稍候…', state }
  }
  scanning = true
  await broadcastState(orca)

  try {
    const { parsedEntries } = await buildStateSnapshot(orca)
    const list = [...parsedEntries.values()]
    if (list.length === 0) {
      const state = await broadcastState(orca)
      return { ok: false, message: '未找到任何 CodeBuddy 账号', state }
    }

    const scanned = await scanAccountsByRegion(list, customHttpPostForTests, activeAiSpacingMs)
    const activeIds = new Set(parsedEntries.keys())
    const nextCache: Record<string, CreditSnapshot> = {}
    for (const [id, snap] of Object.entries({ ...creditsCache, ...scanned })) {
      if (activeIds.has(id)) {
        nextCache[id] = snap
      }
    }
    creditsCache = nextCache
    lastScanAt = Date.now()
    await persistCredits(orca)

    const okCount = Object.values(scanned).filter((s) => s.status === 'ok').length
    const msg = `积分扫描完成：${okCount}/${list.length} 个账号成功`
    const state = await broadcastState(orca)
    if (notify) {
      await orca.host.call('notifications.show', { title: 'CodeBuddy 积分扫描', body: msg }).catch(() => {})
    }
    return { ok: okCount > 0, message: msg, state }
  } finally {
    scanning = false
    await broadcastState(orca)
  }
}

async function performScanOne(orca: OrcaWorkerApi, accountId: string): Promise<ActionResult> {
  const { parsedEntries, state: current } = await buildStateSnapshot(orca)
  const target = parsedEntries.get(accountId)
  if (!target) {
    return { ok: false, message: `未找到账号 ${accountId}`, state: current }
  }

  const snap = await queryAccountCredits(target, customHttpPostForTests)
  creditsCache = { ...creditsCache, [accountId]: snap }
  lastScanAt = Date.now()
  await persistCredits(orca)

  const state = await broadcastState(orca)
  const msg =
    snap.status === 'ok'
      ? `${target.nickname}: 剩余 ${snap.total} 分 (${snap.planName})`
      : `${target.nickname}: ${snap.error || '查询失败'}`
  return { ok: snap.status === 'ok', message: msg, state }
}

async function performSwitch(
  orca: OrcaWorkerApi,
  targetAccountId: string,
  notify = false
): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  try {
    const switched = await switchAccount({
      vaultPath: settings.vaultPath,
      authFilePath: settings.authFilePath,
      targetAccountId
    })
    const msg = `已切换至 [${regionShortLabel(switched.region)}] ${switched.nickname}`
    const state = await broadcastState(orca)
    if (notify) {
      await orca.host.call('notifications.show', { title: 'CodeBuddy 账号已切换', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const state = await broadcastState(orca)
    if (notify) {
      await orca.host.call('notifications.show', { title: 'CodeBuddy 切号失败', body: msg }).catch(() => {})
    }
    return { ok: false, message: msg, state }
  }
}

async function performImportCurrent(orca: OrcaWorkerApi, notify = false): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  try {
    const imported = await importCurrentAccount({
      vaultPath: settings.vaultPath,
      authFilePath: settings.authFilePath
    })
    const msg = `已导入 [${regionShortLabel(imported.region)}] ${imported.nickname} 到账号库`
    const state = await broadcastState(orca)
    if (notify) {
      await orca.host.call('notifications.show', { title: 'CodeBuddy 导入账号', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const state = await broadcastState(orca)
    return { ok: false, message: msg, state }
  }
}

async function performImportFromCcSwitch(orca: OrcaWorkerApi, notify = false): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  try {
    const res = await importFromCcSwitch({
      vaultPath: settings.vaultPath,
      authFilePath: settings.authFilePath,
      ccSwitchVaultPath: settings.ccSwitchVaultPath
    })
    const msg = `已从 CC Switch 同步：新增 ${res.added} 个、更新 ${res.updated} 个，当前共 ${res.total} 个账号`
    const state = await broadcastState(orca)
    if (notify) {
      await orca.host.call('notifications.show', { title: 'CodeBuddy 导入账号', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const state = await broadcastState(orca)
    return { ok: false, message: msg, state }
  }
}

function launchLoginTerminal(region: 'cn' | 'ai'): void {
  const envValue = region === 'cn' ? 'internal' : 'external'
  if (customLoginTerminalLauncherForTests) {
    customLoginTerminalLauncherForTests({ region, envValue })
    return
  }

  const label = region === 'cn' ? '国内 CN' : '海外 AI'
  if (process.platform === 'win32') {
    const cmdLine = `set CODEBUDDY_INTERNET_ENVIRONMENT=${envValue}&& echo 请在下方输入 /login 完成 CodeBuddy (${label}) 账号登录，完成后可关闭本窗口&& codebuddy`
    const child = spawn('cmd.exe', ['/c', 'start', `CodeBuddy 登录 (${label})`, 'cmd', '/k', cmdLine], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
    child.unref()
    return
  }

  if (process.platform === 'darwin') {
    const appleScript = `tell application "Terminal" to do script "CODEBUDDY_INTERNET_ENVIRONMENT=${envValue} codebuddy"`
    const child = spawn('osascript', ['-e', appleScript], { detached: true, stdio: 'ignore' })
    child.unref()
    return
  }

  const child = spawn(
    'x-terminal-emulator',
    ['-e', `sh -c "CODEBUDDY_INTERNET_ENVIRONMENT=${envValue} codebuddy"`],
    { detached: true, stdio: 'ignore' }
  )
  child.unref()
}

async function performStartAddAccount(
  orca: OrcaWorkerApi,
  region: 'cn' | 'ai',
  notify = false
): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  try {
    stopLoginWatcher()
    await prepareAddAccount({
      vaultPath: settings.vaultPath,
      authFilePath: settings.authFilePath
    })
    loginPendingRegion = region
    launchLoginTerminal(region)

    let ticks = 0
    const maxTicks = 120 // 3 minutes at 1.5s intervals
    loginWatchTimer = setInterval(() => {
      ticks += 1
      if (ticks > maxTicks) {
        stopLoginWatcher()
        void broadcastState(orca)
        return
      }
      const live = readLiveAuth(settings.authFilePath)
      if (live.parsed && live.rawText) {
        const captured = live.parsed
        stopLoginWatcher()
        void (async () => {
          try {
            await importCurrentAccount({
              vaultPath: settings.vaultPath,
              authFilePath: settings.authFilePath
            })
            const stashPath = resolveStashPath(settings.vaultPath)
            if (fs.existsSync(stashPath)) {
              try {
                fs.unlinkSync(stashPath)
              } catch {
                // Ignore cleanup failure
              }
            }
            const snap = await queryAccountCredits(captured, customHttpPostForTests)
            creditsCache = { ...creditsCache, [captured.id]: snap }
            lastScanAt = Date.now()
            await persistCredits(orca)
            await broadcastState(orca)
            await orca.host
              .call('notifications.show', {
                title: 'CodeBuddy 新账号已保存',
                body: `已捕获 [${regionShortLabel(captured.region)}] ${captured.nickname}`
              })
              .catch(() => {})
          } catch (err) {
            orca.log(`auto-capture login failed: ${err instanceof Error ? err.message : String(err)}`)
            await broadcastState(orca)
          }
        })()
      }
    }, 1500)

    const label = region === 'cn' ? '国内 (.cn)' : '海外 (.ai)'
    const msg = `已暂存原账号并打开${label}登录终端，请在终端运行 /login 完成登录`
    const state = await broadcastState(orca)
    if (notify) {
      await orca.host.call('notifications.show', { title: 'CodeBuddy 添加账号', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    stopLoginWatcher()
    const msg = err instanceof Error ? err.message : String(err)
    const state = await broadcastState(orca)
    return { ok: false, message: msg, state }
  }
}

async function performRestoreStash(orca: OrcaWorkerApi, notify = false): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  stopLoginWatcher()
  try {
    const restored = await restoreLoginStash({
      vaultPath: settings.vaultPath,
      authFilePath: settings.authFilePath
    })
    const msg = `已恢复原账号 [${regionShortLabel(restored.region)}] ${restored.nickname}`
    const state = await broadcastState(orca)
    if (notify) {
      await orca.host.call('notifications.show', { title: 'CodeBuddy 恢复账号', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const state = await broadcastState(orca)
    return { ok: false, message: msg, state }
  }
}

async function performRemoveAccount(
  orca: OrcaWorkerApi,
  accountId: string,
  notify = false
): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  try {
    const removed = await removeAccount({
      vaultPath: settings.vaultPath,
      authFilePath: settings.authFilePath,
      targetAccountId: accountId
    })
    let cacheChanged = false
    if (accountId in creditsCache) {
      const nextCache = { ...creditsCache }
      delete nextCache[accountId]
      creditsCache = nextCache
      cacheChanged = true
    }
    if (accountId in rateLimitCache) {
      const nextRl = { ...rateLimitCache }
      delete nextRl[accountId]
      rateLimitCache = nextRl
      cacheChanged = true
    }
    if (cacheChanged) {
      await persistCredits(orca)
    }
    const regionText = removed.domain ? `[${regionShortLabel(removed.domain.endsWith('.cn') ? 'cn' : 'ai')}] ` : ''
    const msg = removed.clearedLive
      ? `已清除当前账号 ${regionText}${removed.nickname}（已退出本地登录态）`
      : `已从账号库移除 ${regionText}${removed.nickname}`
    const state = await broadcastState(orca)
    if (notify) {
      await orca.host.call('notifications.show', { title: 'CodeBuddy 移除账号', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const state = await broadcastState(orca)
    return { ok: false, message: msg, state }
  }
}

async function performClearCurrent(orca: OrcaWorkerApi, notify = false): Promise<ActionResult> {
  const settings = await readPluginSettings(orca)
  stopLoginWatcher()
  try {
    const cleared = await clearCurrentAccount({
      vaultPath: settings.vaultPath,
      authFilePath: settings.authFilePath
    })
    let cacheChanged = false
    if (cleared.accountId && cleared.accountId in creditsCache) {
      const nextCache = { ...creditsCache }
      delete nextCache[cleared.accountId]
      creditsCache = nextCache
      cacheChanged = true
    }
    if (cleared.accountId && cleared.accountId in rateLimitCache) {
      const nextRl = { ...rateLimitCache }
      delete nextRl[cleared.accountId]
      rateLimitCache = nextRl
      cacheChanged = true
    }
    if (cacheChanged) {
      await persistCredits(orca)
    }
    const regionText = cleared.domain ? `[${regionShortLabel(cleared.domain.endsWith('.cn') ? 'cn' : 'ai')}] ` : ''
    const msg = `已清除当前账号 ${regionText}${cleared.nickname}（已退出本地登录态）`
    const state = await broadcastState(orca)
    if (notify) {
      await orca.host.call('notifications.show', { title: 'CodeBuddy 清除当前账号', body: msg }).catch(() => {})
    }
    return { ok: true, message: msg, state }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const state = await broadcastState(orca)
    return { ok: false, message: msg, state }
  }
}

/**
 * 每日签到是唯一保留的「写远端」动作，但它不写本机 live 登录文件：
 * - 国内/海外站都走 /billing/meter/daily-checkin（纯 HTTP，用 access token）；
 * - 国内站签到后额外发 hi 活跃请求，跑在临时 HOME 的沙盒里，用的是凭据副本；
 * - 海外站只签到，不发 hi。
 * 之前掉登录的元凶是「切号把旧代 refresh token 写回 live 文件」，与签到无关。
 */
async function performDailyCheckin(
  orca: OrcaWorkerApi,
  accountId?: string,
  notify = false
): Promise<ActionResult> {
  const { parsedEntries, rawByAccountId, state: current } = await buildStateSnapshot(orca)
  const targets = accountId
    ? ([parsedEntries.get(accountId)].filter(Boolean) as ParsedLiveAuth[])
    : [...parsedEntries.values()]

  if (targets.length === 0) {
    const msg = '未找到可执行每日签到的 CodeBuddy 账号'
    return { ok: false, message: msg, state: current }
  }

  const pingFn = customActivePingForTests ?? sendActivePing

  const results = await Promise.all(
    targets.map(async (acc) => {
      if (acc.region === 'cn') {
        // 国内站：保留「签到 + 发 hi 活跃消息」
        const rawText = rawByAccountId.get(acc.id)
        const pingPromise = rawText
          ? pingFn({
              auth: acc,
              rawText,
              model: DEFAULT_PING_MODEL,
              prompt: DEFAULT_PING_PROMPT
            })
          : Promise.resolve({ ok: false, message: '缺少原始凭据' })
        const [checkinRes, pingRes] = await Promise.all([
          runDailyCheckin(acc, customHttpPostForTests),
          pingPromise
        ])
        const allOk = checkinRes.ok && pingRes.ok
        const detail = `${checkinRes.message}·${pingRes.ok ? pingRes.message : `hi失败:${pingRes.message}`}`
        return { acc, ok: allOk, anyOk: checkinRes.ok || pingRes.ok, summary: `${acc.nickname}(${detail})` }
      }

      // 海外站：只签到，不发 hi
      const checkinRes = await runDailyCheckin(acc, customHttpPostForTests)
      return { acc, ok: checkinRes.ok, anyOk: checkinRes.ok, summary: `${acc.nickname}(${checkinRes.message})` }
    })
  )

  const okCount = results.filter((r) => r.ok).length
  const anyOk = results.some((r) => r.anyOk)

  // Refresh credits for targeted accounts after check-in / active ping
  const scanned = await scanAccountsByRegion(targets, customHttpPostForTests, activeAiSpacingMs)
  creditsCache = { ...creditsCache, ...scanned }
  lastScanAt = Date.now()
  await persistCredits(orca)

  const state = await broadcastState(orca)
  const msg = `每日签到 (${okCount}/${targets.length}): ${results.map((r) => r.summary).join(' | ')}`
  if (notify) {
    await orca.host.call('notifications.show', { title: 'CodeBuddy 每日签到', body: msg }).catch(() => {})
  }
  return { ok: anyOk, message: msg, state }
}

function scheduleAutoScan(orca: OrcaWorkerApi, minutes: number): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (minutes <= 0) return
  pollTimer = setInterval(() => {
    void performScanAll(orca, false).catch((err) => {
      orca.log(`auto scan failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }, minutes * 60_000)
}

async function refreshRateLimitTick(orca: OrcaWorkerApi): Promise<void> {
  if (scanning) return
  let anyChanged = false
  const changed = refreshRateLimits()
  if (changed) {
    try {
      await persistRateLimits(orca)
      anyChanged = true
    } catch (err) {
      orca.log(`rate limit refresh failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  try {
    const settings = await readPluginSettings(orca)
    if (settings.agySwitcherEnabled && agyLiveCache?.email) {
      const capRes = await captureActiveAgyQuotaResets(orca, settings)
      if (capRes.changed) anyChanged = true
    }
  } catch (err) {
    orca.log(`agy quota reset tick failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (anyChanged) {
    try {
      await broadcastState(orca, { skipAgyLiveRefresh: true })
    } catch (err) {
      orca.log(`rate limit broadcast failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

function scheduleRateLimitWatch(orca: OrcaWorkerApi): void {
  if (rateLimitTimer) {
    clearInterval(rateLimitTimer)
    rateLimitTimer = null
  }
  rateLimitTimer = setInterval(() => {
    void refreshRateLimitTick(orca)
  }, RATE_LIMIT_POLL_MS)
}

function readRequestBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > 64 * 1024) {
        reject(new Error('Body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(raw)
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {})
      } catch {
        reject(new Error('Invalid JSON'))
      }
    })
    req.on('error', reject)
  })
}

async function ensurePopupServer(orca: OrcaWorkerApi): Promise<{ port: number; token: string }> {
  if (popupServer && popupPort > 0 && popupToken) {
    return { port: popupPort, token: popupToken }
  }

  const token = crypto.randomBytes(32).toString('hex')
  const server = http.createServer(async (req, res) => {
    const sendJson = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(data))
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      sendJson(401, { ok: false, message: 'Unauthorized' })
      return
    }

    const urlPath = (req.url || '/').split('?')[0]
    try {
      if (req.method === 'GET' && urlPath === '/state') {
        const { state } = await buildStateSnapshot(orca)
        await syncStatusBar(orca, state)
        sendJson(200, state)
        return
      }

      if (req.method === 'POST') {
        const body = await readRequestBody(req)
        if (urlPath === '/switch') {
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          sendJson(200, await performSwitch(orca, accountId, false))
          return
        }
        if (urlPath === '/scan') {
          sendJson(200, await performScanAll(orca, false))
          return
        }
        if (urlPath === '/scan-one') {
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          sendJson(200, await performScanOne(orca, accountId))
          return
        }
        if (urlPath === '/checkin') {
          const accountId = typeof body.accountId === 'string' ? body.accountId : undefined
          sendJson(200, await performDailyCheckin(orca, accountId, false))
          return
        }
        if (urlPath === '/import') {
          sendJson(200, await performImportCurrent(orca, false))
          return
        }
        if (urlPath === '/import-cc-switch') {
          sendJson(200, await performImportFromCcSwitch(orca, false))
          return
        }
        if (urlPath === '/add-account') {
          const region = body.region === 'ai' ? 'ai' : 'cn'
          sendJson(200, await performStartAddAccount(orca, region, false))
          return
        }
        if (urlPath === '/restore-stash') {
          sendJson(200, await performRestoreStash(orca, false))
          return
        }
        if (urlPath === '/remove') {
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          sendJson(200, await performRemoveAccount(orca, accountId, false))
          return
        }
        if (urlPath === '/clear-current') {
          sendJson(200, await performClearCurrent(orca, false))
          return
        }
        if (urlPath === '/agy/switch') {
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          sendJson(200, await performAgySwitch(orca, accountId, false))
          return
        }
        if (urlPath === '/agy/refresh') {
          sendJson(200, await performAgyRefresh(orca, false))
          return
        }
        if (urlPath === '/agy/import') {
          sendJson(200, await performAgyImportCurrent(orca, false))
          return
        }
        if (urlPath === '/agy/import-cc-switch') {
          sendJson(200, await performAgyImportFromCcSwitch(orca, false))
          return
        }
        if (urlPath === '/agy/remove') {
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          sendJson(200, await performAgyRemoveAccount(orca, accountId, false))
          return
        }
      }

      sendJson(404, { ok: false, message: 'Not found' })
    } catch (err) {
      sendJson(500, { ok: false, message: err instanceof Error ? err.message : String(err) })
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    server.close()
    throw new Error('无法监听本地弹窗服务端口')
  }

  popupServer = server
  popupPort = addr.port
  popupToken = token
  return { port: popupPort, token: popupToken }
}

function popupSignalPathFor(scriptPath: string): string {
  return `${scriptPath}.signal.json`
}

function writePopupSignal(signalPath: string, action: 'toggle' | 'hide', tab: PopupTab): void {
  popupSignalSeq += 1
  const payload = JSON.stringify({ seq: popupSignalSeq, action, tab })
  const tmpPath = `${signalPath}.${process.pid}.tmp`
  fs.writeFileSync(tmpPath, payload, 'utf8')
  fs.renameSync(tmpPath, signalPath)
}

function spawnPopupProcess(
  orca: OrcaWorkerApi,
  port: number,
  token: string,
  scriptPath: string,
  signalPath: string
): void {
  try {
    fs.rmSync(signalPath, { force: true })
  } catch {
    // Ignore cleanup failure
  }
  popupSignalSeq = 0
  const psExe = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  const child = spawn(
    psExe,
    ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Port', String(port)],
    {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        CB_POPUP_TOKEN: token,
        CB_POPUP_SIGNAL: signalPath,
        CB_POPUP_TAB: popupChildTab ?? 'cb'
      }
    }
  )
  let stderrBuf = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrBuf.length < 2048) {
      stderrBuf += chunk.toString('utf8')
    }
  })
  popupChild = child
  child.once('exit', (code) => {
    if (popupChild === child) {
      popupChild = null
      popupChildTab = null
    }
    if (code && code !== 0) {
      orca.log(`popup exited with code ${code}: ${stderrBuf.trim().slice(0, 400)}`)
    }
  })
  child.once('error', (err) => {
    orca.log(`popup spawn failed: ${err instanceof Error ? err.message : String(err)}`)
    if (popupChild === child) {
      popupChild = null
      popupChildTab = null
    }
  })
}

function isPopupProcessAlive(): boolean {
  return Boolean(popupChild && popupChild.exitCode === null && !popupChild.killed)
}

// 插件启动后延迟预热常驻浮窗进程（先隐藏，点击状态栏时经信号文件秒开）
function schedulePopupWarmup(orca: OrcaWorkerApi): void {
  if (process.platform !== 'win32') return
  // 测试用 mock host 带 callsOf 方法，跳过真实进程预热
  if (typeof (orca as unknown as { callsOf?: unknown }).callsOf === 'function') return
  if (popupWarmupTimer) clearTimeout(popupWarmupTimer)
  popupWarmupTimer = setTimeout(() => {
    popupWarmupTimer = null
    void (async () => {
      try {
        if (isPopupProcessAlive()) return
        const { port, token } = await ensurePopupServer(orca)
        const scriptPath = ensurePopupScriptFile()
        spawnPopupProcess(orca, port, token, scriptPath, popupSignalPathFor(scriptPath))
      } catch (err) {
        orca.log(`popup warmup failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })()
  }, 3000)
}

async function toggleAccountPopup(orca: OrcaWorkerApi, targetTab: PopupTab = 'cb'): Promise<string> {
  const tabLabel = targetTab === 'agy' ? 'Antigravity' : 'CodeBuddy'
  if (process.platform !== 'win32' && !customPopupLauncherForTests) {
    const child = spawn('orca', ['plugin', 'open', 'wegole.codebuddy-switcher'], {
      detached: true,
      stdio: 'ignore'
    })
    child.unref()
    return '已在侧边栏打开 CodeBuddy 账号面板'
  }

  const { port, token } = await ensurePopupServer(orca)
  const scriptPath = ensurePopupScriptFile()

  if (customPopupLauncherForTests) {
    customPopupLauncherForTests({ port, token, scriptPath, tab: targetTab })
    return `已打开 ${tabLabel} 账号面板`
  }

  const signalPath = popupSignalPathFor(scriptPath)
  popupChildTab = targetTab
  if (!isPopupProcessAlive()) {
    spawnPopupProcess(orca, port, token, scriptPath, signalPath)
  }
  // 常驻浮窗轮询信号文件：同一标签再次点击则隐藏，另一标签则切换后显示
  writePopupSignal(signalPath, 'toggle', targetTab)
  return `已打开 ${tabLabel} 账号面板`
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  workerGeneration += 1
  const initialSettings = await readPluginSettings(orca)
  if (!initialSettings.vaultOverride) {
    try {
      const syncRes = syncVaultFreshness({
        vaultPath: initialSettings.vaultPath,
        authFilePath: initialSettings.authFilePath,
        ccSwitchVaultPath: initialSettings.ccSwitchVaultPath
      })
      if (syncRes.seeded) {
        orca.log(`seeded standalone vault with ${syncRes.total} account(s)`)
      } else if (syncRes.updated > 0) {
        orca.log(`synced fresher tokens for ${syncRes.updated} account(s) in standalone vault`)
      }
    } catch (err) {
      orca.log(`sync vault failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const storedCache = await orca.storage.get(STORAGE_CREDITS_KEY)
  if (storedCache && typeof storedCache === 'object' && !Array.isArray(storedCache)) {
    creditsCache = storedCache as Record<string, CreditSnapshot>
  }
  const storedScanAt = await orca.storage.get(STORAGE_LAST_SCAN_KEY)
  if (typeof storedScanAt === 'number' && Number.isFinite(storedScanAt)) {
    lastScanAt = storedScanAt
  }
  const storedRateLimits = await orca.storage.get(STORAGE_RATE_LIMIT_KEY)
  if (storedRateLimits && typeof storedRateLimits === 'object' && !Array.isArray(storedRateLimits)) {
    const now = Date.now()
    const restored: Record<string, RateLimitEvent> = {}
    for (const [id, ev] of Object.entries(storedRateLimits as Record<string, RateLimitEvent>)) {
      if (ev && typeof ev.resetAt === 'number' && ev.resetAt > now) {
        restored[id] = ev
      }
    }
    rateLimitCache = restored
  }
  const storedAgyResets = await orca.storage.get(STORAGE_AGY_QUOTA_RESETS_KEY)
  if (storedAgyResets && typeof storedAgyResets === 'object' && !Array.isArray(storedAgyResets)) {
    agyQuotaResetsCache = storedAgyResets as Record<string, AgyQuotaResets>
  }
  const storedAgyLastSwitch = await orca.storage.get(STORAGE_AGY_LAST_SWITCH_KEY)
  if (
    storedAgyLastSwitch &&
    typeof storedAgyLastSwitch === 'object' &&
    !Array.isArray(storedAgyLastSwitch)
  ) {
    const m = storedAgyLastSwitch as { email?: unknown; switchedAt?: unknown }
    if (typeof m.email === 'string' && m.email.trim() && typeof m.switchedAt === 'number' && Number.isFinite(m.switchedAt)) {
      agyLastSwitch = { email: normalizeEmail(m.email), switchedAt: m.switchedAt }
    }
  }

  orca.panels.handle('cb.getState', async () => {
    const { state } = await buildStateSnapshot(orca)
    await syncStatusBar(orca, state)
    return state
  })

  orca.panels.handle('cb.switchAccount', async ({ accountId }) => performSwitch(orca, accountId, false))
  orca.panels.handle('cb.scanAll', async () => performScanAll(orca, false))
  orca.panels.handle('cb.scanOne', async ({ accountId }) => performScanOne(orca, accountId))
  orca.panels.handle('cb.importCurrent', async () => performImportCurrent(orca, false))
  orca.panels.handle('cb.importFromCcSwitch', async () => performImportFromCcSwitch(orca, false))
  orca.panels.handle('cb.startAddAccount', async ({ region }) => performStartAddAccount(orca, region, false))
  orca.panels.handle('cb.restoreStash', async () => performRestoreStash(orca, false))
  orca.panels.handle('cb.removeAccount', async ({ accountId }) => performRemoveAccount(orca, accountId, false))
  orca.panels.handle('cb.clearCurrent', async () => performClearCurrent(orca, false))
  orca.panels.handle('cb.dailyCheckin', async (input) => performDailyCheckin(orca, input?.accountId, false))
  orca.panels.handle('cb.scanHooks', async () => performHookScan(orca, { notifyOnNewErrors: false }))
  orca.panels.handle('cb.fixHooks', async (input) => performHookFix(orca, input?.issueIds, false))
  orca.panels.handle('agy.switchAccount', async ({ accountId }) => performAgySwitch(orca, accountId, false))
  orca.panels.handle('agy.refresh', async () => performAgyRefresh(orca, false))
  orca.panels.handle('agy.importCurrent', async () => performAgyImportCurrent(orca, false))
  orca.panels.handle('agy.importFromCcSwitch', async () => performAgyImportFromCcSwitch(orca, false))
  orca.panels.handle('agy.removeAccount', async ({ accountId }) => performAgyRemoveAccount(orca, accountId, false))

  orca.commands.register('codebuddy.openPopup', async () => toggleAccountPopup(orca, 'cb'))
  orca.commands.register('codebuddy.openAgyPopup', async () => toggleAccountPopup(orca, 'agy'))
  orca.commands.register('codebuddy.scanCredits', async () => (await performScanAll(orca, true)).message)
  orca.commands.register('codebuddy.addAccountCn', async () => (await performStartAddAccount(orca, 'cn', true)).message)
  orca.commands.register('codebuddy.addAccountAi', async () => (await performStartAddAccount(orca, 'ai', true)).message)
  orca.commands.register('codebuddy.importCurrent', async () => (await performImportCurrent(orca, true)).message)
  orca.commands.register('codebuddy.dailyCheckin', async () => (await performDailyCheckin(orca, undefined, true)).message)
  orca.commands.register('codebuddy.checkHooks', async () => (await performHookScan(orca, { forceNotify: true })).message)
  orca.commands.register('codebuddy.fixHooks', async () => (await performHookFix(orca, undefined, true)).message)
  orca.commands.register('codebuddy.syncAgyAccounts', async () => (await performAgyImportFromCcSwitch(orca, true)).message)

  orca.events.on('workspace.created', async (ev) => {
    const s = await readPluginSettings(orca)
    if (!s.hookDoctorEnabled) return
    await performHookScan(orca, {
      notifyOnNewErrors: true,
      extraWorkspacePaths: ev?.path ? [ev.path] : []
    })
  })

  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (event.agent !== 'codebuddy') return next(event)
    if (event.env?.CODEBUDDY_API_KEY) return next(event)

    const settings = await readPluginSettings(orca)
    if (!settings.syncLaunchEnv) return next(event)

    const live = readLiveAuth(settings.authFilePath)
    if (!live.parsed) return next(event)

    const envValue = live.parsed.region === 'cn' ? 'internal' : 'external'
    // 各区域 0.00 倍率模型不同：海外 deepseek-v4.1-flash，国内 hy4.1-flash。
    // 注入 CODEBUDDY_MODEL 只作为未显式指定模型时的默认值，已选模型优先。
    const freeModel = live.parsed.region === 'cn' ? 'hy4.1-flash' : 'deepseek-v4.1-flash'
    const nextEnv: Record<string, string> = {
      ...event.env,
      CODEBUDDY_INTERNET_ENVIRONMENT: envValue
    }
    if (!nextEnv.CODEBUDDY_MODEL) {
      nextEnv.CODEBUDDY_MODEL = freeModel
    }
    return next({
      ...event,
      env: nextEnv
    })
  })

  const gen = workerGeneration
  const { settings, parsedEntries, state } = await buildStateSnapshot(orca, { skipAgyLiveRefresh: true })
  await syncStatusBar(orca, state)
  scheduleAutoScan(orca, settings.autoScanMinutes)
  scheduleRateLimitWatch(orca)

  orca.settings.onDidChange(async () => {
    const { settings: nextSettings, state: nextState } = await buildStateSnapshot(orca, {
      skipAgyLiveRefresh: true
    })
    scheduleAutoScan(orca, nextSettings.autoScanMinutes)
    if (!nextSettings.hookDoctorEnabled) {
      hookDoctorCache = null
      lastNotifiedHookSig = null
    } else if (hookDoctorCache === null) {
      void performHookScan(orca, { notifyOnNewErrors: true }).catch((err) => {
        orca.log(`hook scan after settings change failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    if (!nextSettings.agySwitcherEnabled) {
      agyLiveCache = null
    } else if (agyLiveCache === null) {
      const changeGen = workerGeneration
      void (async () => {
        try {
          if (!nextSettings.agyVaultOverride) {
            await syncAgyVaultFreshness({
              vaultPath: nextSettings.agyVaultPath,
              ccSwitchAgyVaultPath: nextSettings.ccSwitchAgyVaultPath,
              adapter: getAgyAdapter()
            })
          }
          await refreshAgyLiveCache(nextSettings, true)
          if (changeGen === workerGeneration) {
            await broadcastState(orca, { skipAgyLiveRefresh: true })
          }
        } catch (err) {
          orca.log(`agy sync after settings change failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })()
    }
    const finalState = !nextSettings.hookDoctorEnabled
      ? { ...nextState, hookDoctor: null }
      : nextState
    await syncStatusBar(orca, finalState)
    orca.panels.post('cb.stateChanged', finalState)
  })

  if (settings.agySwitcherEnabled) {
    void (async () => {
      try {
        if (!settings.agyVaultOverride) {
          const syncRes = await syncAgyVaultFreshness({
            vaultPath: settings.agyVaultPath,
            ccSwitchAgyVaultPath: settings.ccSwitchAgyVaultPath,
            adapter: getAgyAdapter()
          })
          if (syncRes.seeded) {
            orca.log(`seeded Antigravity vault with ${syncRes.total} account(s)`)
          } else if (syncRes.added > 0 || syncRes.updated > 0 || syncRes.labelsUpdated > 0) {
            orca.log(
              `synced Antigravity vault (+${syncRes.added}, updated=${syncRes.updated}, labels=${syncRes.labelsUpdated})`
            )
          }
        }
        await refreshAgyLiveCache(settings, true)
        await captureActiveAgyQuotaResets(orca, settings)
        if (gen === workerGeneration) {
          await broadcastState(orca, { skipAgyLiveRefresh: true })
        }
      } catch (err) {
        orca.log(`initial Antigravity sync failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })()
  }

  if (settings.hookDoctorEnabled) {
    void performHookScan(orca, { notifyOnNewErrors: true }).catch((err) => {
      orca.log(`initial hook scan failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  const staleThresholdMs = settings.autoScanMinutes > 0 ? settings.autoScanMinutes * 60_000 : 15 * 60_000
  const needsInitialScan =
    parsedEntries.size > 0 &&
    (lastScanAt === null || Date.now() - lastScanAt > staleThresholdMs)
  if (settings.autoScanMinutes > 0 && needsInitialScan) {
    void performScanAll(orca, false).catch((err) => {
      orca.log(`initial scan failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  schedulePopupWarmup(orca)
}

export function deactivate(): void {
  workerGeneration += 1
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (rateLimitTimer) {
    clearInterval(rateLimitTimer)
    rateLimitTimer = null
  }
  stopLoginWatcher()
  stopPopupResources()
  clearPostSwitchCaptureTimers()
}
