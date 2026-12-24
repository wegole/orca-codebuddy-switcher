export {}

export type CodeBuddyRegion = 'cn' | 'ai' | 'other'

export type CreditSnapshot = {
  total: number
  planName: string
  isPaid: boolean
  baseRemain: number
  baseTotal: number
  bonusRemain: number
  bonusTotal: number
  packageCount: number
  queriedAt: number
  error?: string
  status: 'ok' | 'expired' | 'error'
}

export type RateLimitEvent = {
  /** 恢复时间（ms epoch），在此之前该账号的 429 限流持续有效 */
  resetAt: number
  /** 最近一次检测到 429 的时间（ms epoch） */
  detectedAt: number
  /** 触发 429 的模型（日志里能解析到时才有） */
  model?: string
  /** 触发 429 的会话 id（可选） */
  sessionId?: string
}

export type AccountView = {
  id: string
  uid: string
  domain: string
  region: CodeBuddyRegion
  nickname: string
  phoneNumber?: string
  accountType?: string
  isActive: boolean
  isInVault: boolean
  expiresAt: number | null
  refreshExpiresAt: number | null
  authenticatedAt: number | null
  credits: CreditSnapshot | null
  rateLimit?: RateLimitEvent | null
}

export type HookIssueSeverity = 'error' | 'warning'

export type HookIssueCode =
  | 'global-hooks-invalid-json'
  | 'global-hooks-bare-cmd'
  | 'workspace-hooks-invalid-json'
  | 'pretooluse-ask-deadlock'
  | 'preinvocation-stdin-encoding'
  | 'preinvocation-missing-guard'
  | 'preinvocation-deprecated-ephemeral'
  | 'acp-log-hook-parse-errors'

export type HookIssue = {
  id: string
  code: HookIssueCode
  severity: HookIssueSeverity
  scope: 'global' | 'workspace' | 'log'
  workspaceName?: string
  filePath: string
  relatedFiles?: string[]
  title: string
  detail: string
  fixable: boolean
  fixDescription?: string
}

export type HookDoctorReport = {
  checkedAt: number
  scannedWorkspaces: number
  scannedHookFiles: number
  issues: HookIssue[]
  errorCount: number
  warningCount: number
  fixableCount: number
}

export type AgyQuotaResets = {
  geminiWeeklyAt: number | null
  gemini5hAt: number | null
  thirdPartyWeeklyAt: number | null
  thirdParty5hAt: number | null
  geminiWeeklyDepleted?: boolean
  gemini5hDepleted?: boolean
  thirdPartyWeeklyDepleted?: boolean
  thirdParty5hDepleted?: boolean
  /** 剩余量百分比（0~100），由 Orca usedPercent 换算：100 - usedPercent */
  geminiWeeklyRemainingPct?: number | null
  gemini5hRemainingPct?: number | null
  thirdPartyWeeklyRemainingPct?: number | null
  thirdParty5hRemainingPct?: number | null
  recordedAt: number
  source: 'orca-live' | 'orca-readings'
}

export type AgyAccountView = {
  id: string
  email: string
  label: string
  name?: string | null
  isActive: boolean
  isInVault: boolean
  requiresReauth: boolean
  hasRefreshToken: boolean
  authenticatedAt: number | null
  quotaResets?: AgyQuotaResets | null
  /** 紧凑额度行：周/5|剩余%/剩余%\t 周刷新/5h刷新 */
  quotaCompact?: string | null
  /** 当前是否处于烧干状态（剩余 <=5% 且未到刷新时间） */
  quotaDepleted?: boolean
}

export type PluginStateSnapshot = {
  activeAccountId: string | null
  activeRegion: CodeBuddyRegion | null
  liveReadError: string | null
  vaultError: string | null
  vaultPath: string
  authFilePath: string
  lockActive: boolean
  syncLaunchEnv: boolean
  ccSwitchAvailable: boolean
  ccSwitchVaultPath?: string
  loginPendingRegion: 'cn' | 'ai' | null
  hasLoginStash: boolean
  scanning: boolean
  lastScanAt: number | null
  accounts: AccountView[]
  hookDoctorEnabled?: boolean
  hookDoctor?: HookDoctorReport | null
  agySwitcherEnabled?: boolean
  agyActiveAccountId?: string | null
  agyActiveEmail?: string | null
  agyVaultPath?: string
  agyCcSwitchAvailable?: boolean
  agyCcSwitchVaultPath?: string
  agyLiveReadError?: string | null
  agyVaultError?: string | null
  agyPendingResetCapture?: boolean
  agyAccounts?: AgyAccountView[]
}

export type ActionResult = {
  ok: boolean
  message: string
  state: PluginStateSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    'cb.getState': { output: PluginStateSnapshot }
    'cb.switchAccount': { input: { accountId: string }; output: ActionResult }
    'cb.scanAll': { output: ActionResult }
    'cb.scanOne': { input: { accountId: string }; output: ActionResult }
    'cb.importCurrent': { output: ActionResult }
    'cb.importFromCcSwitch': { output: ActionResult }
    'cb.startAddAccount': { input: { region: 'cn' | 'ai' }; output: ActionResult }
    'cb.restoreStash': { output: ActionResult }
    'cb.removeAccount': { input: { accountId: string }; output: ActionResult }
    'cb.clearCurrent': { output: ActionResult }
    'cb.dailyCheckin': { input?: { accountId?: string }; output: ActionResult }
    'cb.scanHooks': { output: ActionResult }
    'cb.fixHooks': { input?: { issueIds?: string[] }; output: ActionResult }
    'agy.switchAccount': { input: { accountId: string }; output: ActionResult }
    'agy.refresh': { output: ActionResult }
    'agy.importCurrent': { output: ActionResult }
    'agy.importFromCcSwitch': { output: ActionResult }
    'agy.removeAccount': { input: { accountId: string }; output: ActionResult }
  }
  interface PluginPanelEvents {
    'cb.stateChanged': PluginStateSnapshot
  }
}
