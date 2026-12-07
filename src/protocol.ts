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
  loginPendingRegion: 'cn' | 'ai' | null
  hasLoginStash: boolean
  scanning: boolean
  lastScanAt: number | null
  accounts: AccountView[]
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
  }
  interface PluginPanelEvents {
    'cb.stateChanged': PluginStateSnapshot
  }
}
