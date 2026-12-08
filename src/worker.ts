import { spawn, type ChildProcess } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  clearCurrentAccount,
  DEFAULT_PING_MODEL,
  DEFAULT_PING_PROMPT,
  importCurrentAccount,
  importFromCcSwitch,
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
  seedVaultIfNeeded,
  sendActivePing,
  switchAccount,
  type ActivePingFn,
  type HttpPostFn,
  type ParsedLiveAuth
} from './codebuddy-store'
import { ensurePopupScriptFile } from './popup-script'
import type {
  AccountView,
  ActionResult,
  CodeBuddyRegion,
  CreditSnapshot,
  PluginStateSnapshot
} from './protocol'

const STORAGE_CREDITS_KEY = 'creditsCache'
const STORAGE_LAST_SCAN_KEY = 'lastScanAt'
const STATUS_TEXT_LIMIT = 64
const STATUS_TOOLTIP_LIMIT = 256

let creditsCache: Record<string, CreditSnapshot> = {}
let lastScanAt: number | null = null
let scanning = false
let pollTimer: ReturnType<typeof setInterval> | null = null
let customHttpPostForTests: HttpPostFn | undefined
let activeAiSpacingMs = 150
let popupServer: http.Server | null = null
let popupPort = 0
let popupToken = ''
let popupChild: ChildProcess | null = null
let customPopupLauncherForTests: ((opts: { port: number; token: string; scriptPath: string }) => void) | null = null
let loginPendingRegion: 'cn' | 'ai' | null = null
let loginWatchTimer: ReturnType<typeof setInterval> | null = null
let customLoginTerminalLauncherForTests: ((opts: { region: 'cn' | 'ai'; envValue: 'internal' | 'external' }) => void) | null = null
let customActivePingForTests: ActivePingFn | null = null

export function setHttpPostForTests(fn: HttpPostFn | null, aiSpacingMs = 0): void {
  customHttpPostForTests = fn ?? undefined
  activeAiSpacingMs = fn ? aiSpacingMs : 150
}

export function setActivePingForTests(fn: ActivePingFn | null): void {
  customActivePingForTests = fn
}

export function setPopupLauncherForTests(
  fn: ((opts: { port: number; token: string; scriptPath: string }) => void) | null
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
  if (popupChild && popupChild.exitCode === null && !popupChild.killed) {
    try {
      popupChild.kill()
    } catch {
      // Ignore kill failure
    }
  }
  popupChild = null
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
  lastScanAt = null
  scanning = false
  customPopupLauncherForTests = null
  customLoginTerminalLauncherForTests = null
  customActivePingForTests = null
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  stopLoginWatcher()
  stopPopupResources()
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

type ReadSettings = {
  vaultOverride: string
  vaultPath: string
  authFilePath: string
  autoScanMinutes: number
  syncLaunchEnv: boolean
}

async function readPluginSettings(orca: OrcaWorkerApi): Promise<ReadSettings> {
  const raw = await orca.settings.get()
  const vaultOverride = typeof raw.vaultPath === 'string' ? raw.vaultPath.trim() : ''
  const authOverride = typeof raw.authFilePath === 'string' ? raw.authFilePath.trim() : ''
  const autoScanMinutes =
    typeof raw.autoScanMinutes === 'number' && Number.isFinite(raw.autoScanMinutes)
      ? Math.max(0, Math.min(1440, Math.floor(raw.autoScanMinutes)))
      : 15
  const syncLaunchEnv = raw.syncLaunchEnv !== false
  return {
    vaultOverride,
    vaultPath: resolveVaultPath(vaultOverride),
    authFilePath: resolveAuthFilePath(authOverride),
    autoScanMinutes,
    syncLaunchEnv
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
    entries.set(live.parsed.id, live.parsed)
    rawByAccountId.set(live.parsed.id, live.rawText)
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

async function buildStateSnapshot(orca: OrcaWorkerApi): Promise<{
  settings: ReadSettings
  parsedEntries: Map<string, ParsedLiveAuth>
  rawByAccountId: Map<string, string>
  state: PluginStateSnapshot
}> {
  const settings = await readPluginSettings(orca)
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
      credits: creditsCache[entry.id] ?? null
    })
  }

  const state: PluginStateSnapshot = {
    activeAccountId: collected.activeId,
    activeRegion: collected.activeRegion,
    liveReadError: collected.liveReadError,
    vaultError: collected.vaultError,
    vaultPath: settings.vaultPath,
    authFilePath: settings.authFilePath,
    lockActive: collected.lockActive,
    syncLaunchEnv: settings.syncLaunchEnv,
    ccSwitchAvailable: fs.existsSync(resolveCcSwitchVaultPath()),
    loginPendingRegion,
    hasLoginStash: fs.existsSync(resolveStashPath(settings.vaultPath)),
    scanning,
    lastScanAt,
    accounts: sortAccountViews(accounts)
  }

  return {
    settings,
    parsedEntries: collected.entries,
    rawByAccountId: collected.rawByAccountId,
    state: toJsonSafe(state)
  }
}

async function syncStatusBar(orca: OrcaWorkerApi, state: PluginStateSnapshot): Promise<void> {
  const active = state.accounts.find((a) => a.isActive) ?? null

  let usageText = 'CB 未登录'
  let usageTone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'

  if (state.scanning) {
    usageText = active ? `CB ${regionShortLabel(active.region)}·${active.nickname} 扫描中…` : 'CB 扫描积分中…'
    usageTone = 'accent'
  } else if (state.liveReadError) {
    usageText = 'CB 登录态异常'
    usageTone = 'danger'
  } else if (active) {
    const creditLabel = formatCreditsShort(active.credits)
    usageText = `CB ${regionShortLabel(active.region)}·${active.nickname} ${creditLabel}`
    if (!active.credits) {
      usageTone = 'neutral'
    } else if (active.credits.status === 'expired' || active.credits.total < 50) {
      usageTone = 'danger'
    } else if (active.credits.status === 'error' || active.credits.total < 150) {
      usageTone = 'warning'
    } else {
      usageTone = 'success'
    }
  }

  const tooltipLines: string[] = []
  if (active) {
    tooltipLines.push(`当前: [${regionShortLabel(active.region)}] ${active.nickname} (${formatCreditsShort(active.credits)})`)
  } else {
    tooltipLines.push('当前未登录 CodeBuddy')
  }
  const others = state.accounts.filter((a) => !a.isActive).slice(0, 4)
  if (others.length > 0) {
    tooltipLines.push(
      others.map((a) => `${regionShortLabel(a.region)}·${a.nickname}:${formatCreditsShort(a.credits)}`).join(' | ')
    )
  }
  tooltipLines.push('点击弹出账号与切换面板')

  try {
    await orca.host.call('statusBar.update', {
      id: 'cb-usage',
      text: clampText(usageText, STATUS_TEXT_LIMIT),
      tone: usageTone,
      tooltip: clampText(tooltipLines.join(' · '), STATUS_TOOLTIP_LIMIT)
    })
  } catch (err) {
    orca.log(`statusBar.update cb-usage failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function persistCredits(orca: OrcaWorkerApi): Promise<void> {
  await orca.storage.set(STORAGE_CREDITS_KEY, toJsonSafe(creditsCache))
  if (lastScanAt !== null) {
    await orca.storage.set(STORAGE_LAST_SCAN_KEY, lastScanAt)
  }
}

async function broadcastState(orca: OrcaWorkerApi): Promise<PluginStateSnapshot> {
  const { state } = await buildStateSnapshot(orca)
  await syncStatusBar(orca, state)
  orca.panels.post('cb.stateChanged', state)
  return state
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
      authFilePath: settings.authFilePath
    })
    const msg = `已从 CC Switch 同步账号（新增 ${res.added} 个，共 ${res.total} 个）`
    const state = await broadcastState(orca)
    if (notify) {
      await orca.host.call('notifications.show', { title: 'CodeBuddy 同步账号', body: msg }).catch(() => {})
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
    if (accountId in creditsCache) {
      const nextCache = { ...creditsCache }
      delete nextCache[accountId]
      creditsCache = nextCache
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
    if (cleared.accountId && cleared.accountId in creditsCache) {
      const nextCache = { ...creditsCache }
      delete nextCache[cleared.accountId]
      creditsCache = nextCache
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
      const rawText = rawByAccountId.get(acc.id)
      const pingPromise = rawText
        ? pingFn({
            auth: acc,
            rawText,
            model: DEFAULT_PING_MODEL,
            prompt: DEFAULT_PING_PROMPT
          })
        : Promise.resolve({ ok: false, message: '缺少原始凭据' })

      if (acc.region === 'cn') {
        const [checkinRes, pingRes] = await Promise.all([
          runDailyCheckin(acc, customHttpPostForTests),
          pingPromise
        ])
        const allOk = checkinRes.ok && pingRes.ok
        const detail = `${checkinRes.message}·${pingRes.ok ? pingRes.message : `hi失败:${pingRes.message}`}`
        return { acc, ok: allOk, anyOk: checkinRes.ok || pingRes.ok, summary: `${acc.nickname}(${detail})` }
      }

      const pingRes = await pingPromise
      const detail = pingRes.ok ? pingRes.message : `hi失败:${pingRes.message}`
      return { acc, ok: pingRes.ok, anyOk: pingRes.ok, summary: `${acc.nickname}(${detail})` }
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

async function toggleAccountPopup(orca: OrcaWorkerApi): Promise<string> {
  if (process.platform !== 'win32' && !customPopupLauncherForTests) {
    const child = spawn('orca', ['plugin', 'open', 'wegole.codebuddy-switcher'], {
      detached: true,
      stdio: 'ignore'
    })
    child.unref()
    return '已在侧边栏打开 CodeBuddy 账号面板'
  }

  if (popupChild && popupChild.exitCode === null && !popupChild.killed) {
    try {
      popupChild.kill()
    } catch {
      // Ignore kill failure
    }
    popupChild = null
    return '已关闭 CodeBuddy 账号面板'
  }

  const { port, token } = await ensurePopupServer(orca)
  const scriptPath = ensurePopupScriptFile()

  if (customPopupLauncherForTests) {
    customPopupLauncherForTests({ port, token, scriptPath })
    return '已打开 CodeBuddy 账号面板'
  }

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
        CB_POPUP_TOKEN: token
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
    }
    if (code && code !== 0) {
      orca.log(`popup exited with code ${code}: ${stderrBuf.trim().slice(0, 400)}`)
    }
  })
  child.once('error', (err) => {
    orca.log(`popup spawn failed: ${err instanceof Error ? err.message : String(err)}`)
    if (popupChild === child) {
      popupChild = null
    }
  })

  return '已打开 CodeBuddy 账号面板'
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const initialSettings = await readPluginSettings(orca)
  if (!initialSettings.vaultOverride) {
    try {
      seedVaultIfNeeded({
        vaultPath: initialSettings.vaultPath,
        authFilePath: initialSettings.authFilePath,
        ccSwitchVaultPath: resolveCcSwitchVaultPath()
      })
    } catch (err) {
      orca.log(`seed vault failed: ${err instanceof Error ? err.message : String(err)}`)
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

  orca.commands.register('codebuddy.openPopup', async () => toggleAccountPopup(orca))
  orca.commands.register('codebuddy.scanCredits', async () => (await performScanAll(orca, true)).message)
  orca.commands.register('codebuddy.addAccountCn', async () => (await performStartAddAccount(orca, 'cn', true)).message)
  orca.commands.register('codebuddy.addAccountAi', async () => (await performStartAddAccount(orca, 'ai', true)).message)
  orca.commands.register('codebuddy.importCurrent', async () => (await performImportCurrent(orca, true)).message)
  orca.commands.register('codebuddy.dailyCheckin', async () => (await performDailyCheckin(orca, undefined, true)).message)

  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (event.agent !== 'codebuddy') return next(event)
    if (event.env?.CODEBUDDY_API_KEY) return next(event)

    const settings = await readPluginSettings(orca)
    if (!settings.syncLaunchEnv) return next(event)

    const live = readLiveAuth(settings.authFilePath)
    if (!live.parsed) return next(event)

    const envValue = live.parsed.region === 'cn' ? 'internal' : 'external'
    return next({
      ...event,
      env: {
        ...event.env,
        CODEBUDDY_INTERNET_ENVIRONMENT: envValue
      }
    })
  })

  const { settings, parsedEntries, state } = await buildStateSnapshot(orca)
  await syncStatusBar(orca, state)
  scheduleAutoScan(orca, settings.autoScanMinutes)

  orca.settings.onDidChange(async () => {
    const { settings: nextSettings, state: nextState } = await buildStateSnapshot(orca)
    scheduleAutoScan(orca, nextSettings.autoScanMinutes)
    await syncStatusBar(orca, nextState)
    orca.panels.post('cb.stateChanged', nextState)
  })

  const staleThresholdMs = settings.autoScanMinutes > 0 ? settings.autoScanMinutes * 60_000 : 15 * 60_000
  const needsInitialScan =
    parsedEntries.size > 0 &&
    (lastScanAt === null || Date.now() - lastScanAt > staleThresholdMs)
  if (settings.autoScanMinutes > 0 && needsInitialScan) {
    void performScanAll(orca, false).catch((err) => {
      orca.log(`initial scan failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }
}

export function deactivate(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  stopLoginWatcher()
  stopPopupResources()
}
