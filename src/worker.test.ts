import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { AgyKeyringAdapter, AgySlot } from './agy-store'
import {
  DEFAULT_PING_MODEL,
  importFromCcSwitch,
  isAuthEntryNewer,
  resolveAuthFilePath,
  resolveStashPath,
  seedVaultIfNeeded,
  syncVaultFreshness,
  type HttpPostFn
} from './codebuddy-store'
import type { PluginStateSnapshot } from './protocol'
import * as workerModule from './worker'

function makeAuthRaw(opts: {
  uid: string
  domain: string
  nickname: string
  token: string
  lastRefreshTime?: number
  expiresAt?: number
  refreshExpiresAt?: number
}): string {
  return JSON.stringify({
    account: {
      uid: opts.uid,
      nickname: opts.nickname,
      type: 'personal'
    },
    auth: {
      accessToken: opts.token,
      refreshToken: `refresh-${opts.token}`,
      domain: opts.domain,
      ...(opts.lastRefreshTime !== undefined ? { lastRefreshTime: opts.lastRefreshTime } : {}),
      expiresAt: opts.expiresAt ?? 1800000000000,
      refreshExpiresAt: opts.refreshExpiresAt ?? 1800000000000
    }
  })
}

function createTempFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cb-test-'))
  const vaultPath = path.join(dir, 'accounts.json')
  const authDir = path.join(dir, 'auth')
  fs.mkdirSync(authDir, { recursive: true })
  const authFilePath = path.join(authDir, 'Tencent-Cloud.coding-copilot.info')

  const cnRaw = makeAuthRaw({
    uid: 'uid-cn-1',
    domain: 'www.codebuddy.cn',
    nickname: 'Alice CN',
    token: 'tok-cn-old',
    lastRefreshTime: 1796000000000
  })
  const aiRaw = makeAuthRaw({
    uid: 'uid-ai-1',
    domain: 'www.codebuddy.ai',
    nickname: 'Bob Global',
    token: 'tok-ai-1',
    lastRefreshTime: 1796000000000
  })

  // Live file has a newer refreshed token for uid-cn-1
  const cnLiveRefreshed = makeAuthRaw({
    uid: 'uid-cn-1',
    domain: 'www.codebuddy.cn',
    nickname: 'Alice CN',
    token: 'tok-cn-refreshed',
    lastRefreshTime: 1797000000000,
    expiresAt: 1800100000000
  })
  fs.writeFileSync(authFilePath, cnLiveRefreshed, 'utf8')

  const vault = {
    version: 1,
    accounts: {
      'uid-cn-1@www.codebuddy.cn': {
        uid: 'uid-cn-1',
        domain: 'www.codebuddy.cn',
        nickname: 'Alice CN',
        refresh_expires_at: 1800000000000,
        raw: cnRaw,
        authenticated_at: 1795689724
      },
      'uid-ai-1@www.codebuddy.ai': {
        uid: 'uid-ai-1',
        domain: 'www.codebuddy.ai',
        nickname: 'Bob Global',
        refresh_expires_at: 1800000000000,
        raw: aiRaw,
        authenticated_at: 1795689923
      }
    }
  }
  fs.writeFileSync(vaultPath, JSON.stringify(vault, null, 2), 'utf8')

  // CC Switch 账号库（插件账号列表的权威来源）
  const ccVaultPath = path.join(dir, 'cc-switch', 'codebuddy_accounts.json')
  fs.mkdirSync(path.dirname(ccVaultPath), { recursive: true })
  fs.writeFileSync(ccVaultPath, JSON.stringify(vault, null, 2), 'utf8')

  const agyVaultPath = path.join(dir, 'agy-accounts.json')
  const ccSwitchAgyVaultPath = path.join(dir, 'cc-switch', 'agy_accounts.json')
  const agySecrets: Record<AgySlot, string | null> = { legacy: null, unified: null }
  let agyUnifiedFlag = false
  const agyAdapter: AgyKeyringAdapter = {
    async readSecret(slot) {
      return agySecrets[slot]
    },
    async writeSecret(slot, payload) {
      agySecrets[slot] = payload
    },
    isUnifiedFlagPresent() {
      return agyUnifiedFlag
    },
    setUnifiedFlag(enabled) {
      agyUnifiedFlag = enabled
    },
    clearDesktopScope() {
      return null
    }
  }
  workerModule.setAgyKeyringAdapterForTests(agyAdapter)
  workerModule.setOrcaQuotaReaderForTests(async () => null)

  return {
    dir,
    vaultPath,
    ccVaultPath,
    authDir,
    authFilePath,
    agyVaultPath,
    ccSwitchAgyVaultPath,
    agySecrets
  }
}

afterEach(() => {
  workerModule.setHttpPostForTests(null)
  workerModule.setPopupLauncherForTests(null)
  workerModule.setLoginTerminalLauncherForTests(null)
  workerModule.resetWorkerMemoryForTests()
})

test('resolveAuthFilePath supports win32, darwin, linux, and env overrides', () => {
  const winPath = resolveAuthFilePath(undefined, 'win32', { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' })
  assert.ok(winPath.endsWith(path.join('CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info')))

  const macPath = resolveAuthFilePath(undefined, 'darwin', {})
  assert.ok(
    macPath.endsWith(
      path.join('Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info')
    )
  )

  const linuxPath = resolveAuthFilePath(undefined, 'linux', { XDG_DATA_HOME: '/home/demo/.local/share' })
  assert.ok(
    linuxPath.endsWith(path.join('CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info'))
  )

  const envPath = resolveAuthFilePath(undefined, 'linux', { CODEBUDDY_AUTH_DIR: '/custom/auth' })
  assert.ok(envPath.endsWith(path.join('custom', 'auth', 'Tencent-Cloud.coding-copilot.info')))
})

test('seedVaultIfNeeded and importFromCcSwitch seed standalone vault cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cb-seed-'))
  try {
    const standaloneVault = path.join(dir, 'standalone', 'accounts.json')
    const ccVault = path.join(dir, 'cc-switch', 'codebuddy_accounts.json')
    const authFile = path.join(dir, 'auth', 'Tencent-Cloud.coding-copilot.info')
    fs.mkdirSync(path.dirname(ccVault), { recursive: true })
    fs.mkdirSync(path.dirname(authFile), { recursive: true })

    const cnRaw = makeAuthRaw({ uid: 'u1', domain: 'www.codebuddy.cn', nickname: 'Alice CN', token: 't1' })
    const aiRaw = makeAuthRaw({ uid: 'u2', domain: 'www.codebuddy.ai', nickname: 'Bob Global', token: 't2' })

    fs.writeFileSync(
      ccVault,
      JSON.stringify({
        version: 1,
        accounts: {
          'u1@www.codebuddy.cn': { uid: 'u1', domain: 'www.codebuddy.cn', nickname: 'Alice CN', raw: cnRaw }
        }
      }),
      'utf8'
    )
    fs.writeFileSync(authFile, aiRaw, 'utf8')

    const seeded = seedVaultIfNeeded({
      vaultPath: standaloneVault,
      authFilePath: authFile,
      ccSwitchVaultPath: ccVault
    })
    assert.equal(seeded.seeded, true)
    assert.equal(seeded.count, 2)

    // Subsequent CC Switch sync merges newly added accounts
    const extraRaw = makeAuthRaw({ uid: 'u3', domain: 'www.codebuddy.cn', nickname: 'Carol CN', token: 't3' })
    fs.writeFileSync(
      ccVault,
      JSON.stringify({
        version: 1,
        accounts: {
          'u3@www.codebuddy.cn': { uid: 'u3', domain: 'www.codebuddy.cn', nickname: 'Carol CN', raw: extraRaw }
        }
      }),
      'utf8'
    )
    const merged = await importFromCcSwitch({
      vaultPath: standaloneVault,
      authFilePath: authFile,
      ccSwitchVaultPath: ccVault
    })
    assert.equal(merged.added, 1)
    assert.equal(merged.total, 3)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('switches accounts safely, snapshots refreshed live token, and removes logged-out marker', async () => {
  const fx = createTempFixture()
  try {
    const loggedOutMarker = `${fx.authFilePath}.logged-out`
    fs.writeFileSync(loggedOutMarker, '1', 'utf8')

    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        ccSwitchVaultPath: fx.ccVaultPath,
        agyVaultPath: fx.agyVaultPath,
        ccSwitchAgyVaultPath: fx.ccSwitchAgyVaultPath,
        autoScanMinutes: 0,
        syncLaunchEnv: true,
        hookDoctorEnabled: false
      }
    })

    const worker = await mountWorker(workerModule, { host })
    const initial = (await worker.request('cb.getState')) as PluginStateSnapshot
    assert.equal(initial.activeAccountId, 'uid-cn-1@www.codebuddy.cn')
    assert.equal(initial.activeRegion, 'cn')
    assert.equal(initial.accounts.length, 2)
    assert.equal(initial.ccSwitchVaultPath, fx.ccVaultPath)

    const assertNoUndefinedProps = (val: unknown, at = 'root'): void => {
      assert.notEqual(val, undefined, `unexpected undefined at ${at}`)
      if (Array.isArray(val)) {
        val.forEach((item, idx) => assertNoUndefinedProps(item, `${at}[${idx}]`))
      } else if (val && typeof val === 'object') {
        for (const [k, v] of Object.entries(val)) {
          assertNoUndefinedProps(v, `${at}.${k}`)
        }
      }
    }
    assertNoUndefinedProps(initial)

    const sbCalls = host.callsOf('statusBar.update') as Array<{ id: string; text?: string; tooltip?: string }>
    assert.ok(sbCalls.length >= 1)
    for (const c of sbCalls) {
      if (c.text !== undefined) assert.ok(c.text.length <= 64, `text too long: ${c.text.length}`)
      if (c.tooltip !== undefined) assert.ok(c.tooltip.length <= 256, `tooltip too long: ${c.tooltip.length}`)
    }

    const sw = await worker.request('cb.switchAccount', { accountId: 'uid-ai-1@www.codebuddy.ai' })
    assert.equal(sw.ok, true)
    assert.equal(sw.state.activeAccountId, 'uid-ai-1@www.codebuddy.ai')
    assert.equal(sw.state.activeRegion, 'ai')

    const liveAfter = JSON.parse(fs.readFileSync(fx.authFilePath, 'utf8'))
    assert.equal(liveAfter.account.uid, 'uid-ai-1')
    assert.equal(fs.existsSync(loggedOutMarker), false)

    // Switching away must snapshot the refreshed CN token back into vaultPath
    const vaultAfter = JSON.parse(fs.readFileSync(fx.vaultPath, 'utf8'))
    assert.ok(vaultAfter.accounts['uid-cn-1@www.codebuddy.cn'].raw.includes('tok-cn-refreshed'))

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('starts add-account flow by stashing live login and supports restore-stash', async () => {
  const fx = createTempFixture()
  try {
    let launchedTerminal: { region: 'cn' | 'ai'; envValue: 'internal' | 'external' } | null = null
    workerModule.setLoginTerminalLauncherForTests((info) => {
      launchedTerminal = info
    })

    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        ccSwitchVaultPath: fx.ccVaultPath,
        agyVaultPath: fx.agyVaultPath,
        ccSwitchAgyVaultPath: fx.ccSwitchAgyVaultPath,
        autoScanMinutes: 0,
        syncLaunchEnv: true,
        hookDoctorEnabled: false
      }
    })

    const worker = await mountWorker(workerModule, { host })

    const started = await worker.request('cb.startAddAccount', { region: 'ai' })
    assert.equal(started.ok, true)
    assert.deepEqual(launchedTerminal, { region: 'ai', envValue: 'external' })
    assert.equal(started.state.loginPendingRegion, 'ai')
    assert.equal(started.state.hasLoginStash, true)
    assert.equal(fs.existsSync(fx.authFilePath), false)
    assert.equal(fs.existsSync(resolveStashPath(fx.vaultPath)), true)

    const restored = await worker.request('cb.restoreStash')
    assert.equal(restored.ok, true)
    assert.equal(restored.state.activeAccountId, 'uid-cn-1@www.codebuddy.cn')
    assert.equal(restored.state.hasLoginStash, false)
    assert.equal(fs.existsSync(fx.authFilePath), true)

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('scans credits with retry on transient TLS error and caches results in storage', async () => {
  const fx = createTempFixture()
  try {
    let aiAttempts = 0
    const mockPost: HttpPostFn = async (url, headers) => {
      if (url.includes('www.codebuddy.cn')) {
        assert.equal(headers['X-Domain'], 'www.codebuddy.cn')
        return {
          status: 200,
          body: JSON.stringify({
            code: 0,
            data: {
              TotalCredits: '1630.95',
              SubscriptionPackageName: '体验版',
              IsPaidUser: false,
              Packages: [{}, {}],
              CreditGroups: [
                { Kind: 'plan_base', CycleRemainCapacity: '500', CycleTotalCapacity: '500' },
                { Kind: 'benefit', CycleRemainCapacity: '1130.95', CycleTotalCapacity: '3129' }
              ]
            }
          })
        }
      }
      if (url.includes('www.codebuddy.ai')) {
        aiAttempts += 1
        if (aiAttempts <= 5) {
          throw Object.assign(new Error('write EPROTO ssl3_read_bytes handshake failure'), { code: 'EPROTO' })
        }
        return {
          status: 200,
          body: JSON.stringify({
            code: 0,
            data: {
              TotalCredits: '250',
              SubscriptionPackageName: 'Free',
              IsPaidUser: false,
              Packages: [{}],
              CreditGroups: [
                { Kind: 'plan_base', CycleRemainCapacity: '100', CycleTotalCapacity: '100' },
                { Kind: 'benefit', CycleRemainCapacity: '150', CycleTotalCapacity: '150' }
              ]
            }
          })
        }
      }
      return { status: 404, body: '{}' }
    }

    workerModule.setHttpPostForTests(mockPost, 0)

    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        ccSwitchVaultPath: fx.ccVaultPath,
        agyVaultPath: fx.agyVaultPath,
        ccSwitchAgyVaultPath: fx.ccSwitchAgyVaultPath,
        autoScanMinutes: 0,
        syncLaunchEnv: true,
        hookDoctorEnabled: false
      }
    })

    const worker = await mountWorker(workerModule, { host })
    const res = await worker.request('cb.scanAll')
    assert.equal(res.ok, true)
    assert.equal(aiAttempts, 6)

    const cnAcc = res.state.accounts.find((a) => a.id === 'uid-cn-1@www.codebuddy.cn')
    const aiAcc = res.state.accounts.find((a) => a.id === 'uid-ai-1@www.codebuddy.ai')
    assert.equal(cnAcc?.credits?.total, 1630.95)
    assert.equal(cnAcc?.credits?.baseRemain, 500)
    assert.equal(cnAcc?.credits?.bonusRemain, 1130.95)
    assert.equal(aiAcc?.credits?.total, 250)

    const persisted = host.data().storage as { creditsCache?: Record<string, { total: number }> }
    assert.equal(persisted.creditsCache?.['uid-cn-1@www.codebuddy.cn']?.total, 1630.95)
    assert.equal(persisted.creditsCache?.['uid-ai-1@www.codebuddy.ai']?.total, 250)

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('removes inactive account and clears active account from both vault and live login', async () => {
  const fx = createTempFixture()
  try {
    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        ccSwitchVaultPath: fx.ccVaultPath,
        agyVaultPath: fx.agyVaultPath,
        ccSwitchAgyVaultPath: fx.ccSwitchAgyVaultPath,
        autoScanMinutes: 0,
        syncLaunchEnv: true,
        hookDoctorEnabled: false
      }
    })

    const worker = await mountWorker(workerModule, { host })

    const removed = await worker.request('cb.removeAccount', { accountId: 'uid-ai-1@www.codebuddy.ai' })
    assert.equal(removed.ok, true)
    assert.equal(removed.state.accounts.length, 1)
    assert.equal(removed.state.activeAccountId, 'uid-cn-1@www.codebuddy.cn')

    const cleared = await worker.request('cb.clearCurrent')
    assert.equal(cleared.ok, true)
    assert.equal(cleared.state.activeAccountId, null)
    assert.equal(cleared.state.accounts.length, 0)
    assert.equal(fs.existsSync(fx.authFilePath), false)

    const vaultAfter = JSON.parse(fs.readFileSync(fx.vaultPath, 'utf8'))
    assert.equal(Object.keys(vaultAfter.accounts).length, 0)

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('agent.launch.before syncs CODEBUDDY_INTERNET_ENVIRONMENT with active account domain', async () => {
  const fx = createTempFixture()
  try {
    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        ccSwitchVaultPath: fx.ccVaultPath,
        agyVaultPath: fx.agyVaultPath,
        ccSwitchAgyVaultPath: fx.ccSwitchAgyVaultPath,
        autoScanMinutes: 0,
        syncLaunchEnv: true,
        hookDoctorEnabled: false
      }
    })

    const worker = await mountWorker(workerModule, { host })

    const cnDecision = await worker.hooks.fire('agent.launch.before', {
      agent: 'codebuddy',
      workspaceId: 'ws-1',
      workspaceKind: 'worktree',
      command: 'codebuddy',
      env: {}
    })
    assert.equal(cnDecision.kind, 'continue')
    if (cnDecision.kind === 'continue') {
      assert.equal(cnDecision.event.env.CODEBUDDY_INTERNET_ENVIRONMENT, 'internal')
      assert.equal(cnDecision.event.env.CODEBUDDY_MODEL, 'hy4.1-flash')
    }

    const claudeDecision = await worker.hooks.fire('agent.launch.before', {
      agent: 'claude',
      workspaceId: 'ws-1',
      workspaceKind: 'worktree',
      command: 'claude',
      env: {}
    })
    assert.equal(claudeDecision.kind, 'continue')
    if (claudeDecision.kind === 'continue') {
      assert.equal(claudeDecision.event.env.CODEBUDDY_INTERNET_ENVIRONMENT, undefined)
    }

    const apiDecision = await worker.hooks.fire('agent.launch.before', {
      agent: 'codebuddy',
      workspaceId: 'ws-1',
      workspaceKind: 'worktree',
      command: 'codebuddy',
      env: { CODEBUDDY_API_KEY: 'sk-test' }
    })
    assert.equal(apiDecision.kind, 'continue')
    if (apiDecision.kind === 'continue') {
      assert.equal(apiDecision.event.env.CODEBUDDY_INTERNET_ENVIRONMENT, undefined)
    }

    // 模拟 CC Switch 已把 live 切到海外账号
    fs.writeFileSync(
      fx.authFilePath,
      makeAuthRaw({
        uid: 'uid-ai-1',
        domain: 'www.codebuddy.ai',
        nickname: 'Bob Global',
        token: 'tok-ai-1'
      }),
      'utf8'
    )
    const aiDecision = await worker.hooks.fire('agent.launch.before', {
      agent: 'codebuddy',
      workspaceId: 'ws-1',
      workspaceKind: 'worktree',
      command: 'codebuddy',
      env: {}
    })
    assert.equal(aiDecision.kind, 'continue')
    if (aiDecision.kind === 'continue') {
      assert.equal(aiDecision.event.env.CODEBUDDY_INTERNET_ENVIRONMENT, 'external')
      assert.equal(aiDecision.event.env.CODEBUDDY_MODEL, 'deepseek-v4.1-flash')
    }

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('status bar click opens authenticated popup server without blind switching', async () => {
  const fx = createTempFixture()
  try {
    let launched: { port: number; token: string; scriptPath: string; tab: 'cb' | 'agy' } | null = null
    workerModule.setPopupLauncherForTests((info) => {
      launched = info
    })

    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        ccSwitchVaultPath: fx.ccVaultPath,
        agyVaultPath: fx.agyVaultPath,
        ccSwitchAgyVaultPath: fx.ccSwitchAgyVaultPath,
        autoScanMinutes: 0,
        syncLaunchEnv: true,
        hookDoctorEnabled: false
      }
    })

    const worker = await mountWorker(workerModule, { host })

    const msg = await worker.command('codebuddy.openPopup')
    assert.equal(msg, '已打开 CodeBuddy 账号面板')
    assert.ok(launched !== null)
    const info = launched as { port: number; token: string; scriptPath: string; tab: 'cb' | 'agy' }
    assert.equal(info.tab, 'cb')
    assert.ok(info.port > 0)
    assert.ok(fs.existsSync(info.scriptPath))

    const agyMsg = await worker.command('codebuddy.openAgyPopup')
    assert.equal(agyMsg, '已打开 Antigravity 账号面板')
    assert.equal((launched as { tab: 'cb' | 'agy' }).tab, 'agy')

    const liveBefore = JSON.parse(fs.readFileSync(fx.authFilePath, 'utf8'))
    assert.equal(liveBefore.auth.domain, 'www.codebuddy.cn')

    const unauthRes = await fetch(`http://127.0.0.1:${info.port}/state`)
    assert.equal(unauthRes.status, 401)

    const stateRes = await fetch(`http://127.0.0.1:${info.port}/state`, {
      headers: { Authorization: `Bearer ${info.token}` }
    })
    assert.equal(stateRes.status, 200)
    const stateJson = (await stateRes.json()) as PluginStateSnapshot
    assert.equal(stateJson.accounts.length, 2)
    assert.equal(stateJson.activeAccountId, 'uid-cn-1@www.codebuddy.cn')

    const swRes = await fetch(`http://127.0.0.1:${info.port}/switch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${info.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ accountId: 'uid-ai-1@www.codebuddy.ai' })
    })
    assert.equal(swRes.status, 200)
    const swJson = (await swRes.json()) as { ok: boolean; message: string; state: PluginStateSnapshot }
    assert.equal(swJson.ok, true)
    assert.equal(swJson.state.activeAccountId, 'uid-ai-1@www.codebuddy.ai')

    // Loopback POST /clear-current clears the newly active AI account
    const clearRes = await fetch(`http://127.0.0.1:${info.port}/clear-current`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${info.token}`,
        'Content-Type': 'application/json'
      },
      body: '{}'
    })
    assert.equal(clearRes.status, 200)
    const clearJson = (await clearRes.json()) as { ok: boolean; message: string; state: PluginStateSnapshot }
    assert.equal(clearJson.ok, true)
    assert.equal(clearJson.state.activeAccountId, null)
    assert.equal(fs.existsSync(fx.authFilePath), false)

    // Loopback POST /import captures a newly written live auth file
    fs.writeFileSync(
      fx.authFilePath,
      makeAuthRaw({ uid: 'uid-new', domain: 'www.codebuddy.cn', nickname: 'New CN', token: 'tok-new' }),
      'utf8'
    )
    const importRes = await fetch(`http://127.0.0.1:${info.port}/import`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${info.token}`,
        'Content-Type': 'application/json'
      },
      body: '{}'
    })
    assert.equal(importRes.status, 200)
    const importJson = (await importRes.json()) as { ok: boolean; state: PluginStateSnapshot }
    assert.equal(importJson.ok, true)
    assert.ok(importJson.state.accounts.some((a) => a.id === 'uid-new@www.codebuddy.cn' && a.isInVault))

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('cb.dailyCheckin runs CN check-in + hi ping, Global check-in only, without touching the live login file', async () => {
  const fx = createTempFixture()
  try {
    const checkinUrls: string[] = []
    const pingCalls: Array<{ id: string; region: string; model: string; prompt: string }> = []

    const mockPost: HttpPostFn = async (url) => {
      if (url.includes('/daily-checkin')) {
        checkinUrls.push(url)
        return { status: 200, body: JSON.stringify({ code: 0, msg: 'OK' }) }
      }
      if (url.includes('/get-user-resource-summary')) {
        return {
          status: 200,
          body: JSON.stringify({
            code: 0,
            data: {
              TotalCredits: '1839.02',
              SubscriptionPackageName: '体验版',
              IsPaidUser: false,
              Packages: [{}],
              CreditGroups: [{ Kind: 'plan_base', CycleRemainCapacity: '500', CycleTotalCapacity: '500' }]
            }
          })
        }
      }
      return { status: 404, body: '{}' }
    }

    workerModule.setHttpPostForTests(mockPost, 0)
    workerModule.setActivePingForTests(async ({ auth, rawText, model, prompt }) => {
      assert.ok(rawText.includes(auth.uid))
      pingCalls.push({ id: auth.id, region: auth.region, model, prompt })
      return { ok: true, message: `${prompt}✓` }
    })

    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        ccSwitchVaultPath: fx.ccVaultPath,
        agyVaultPath: fx.agyVaultPath,
        ccSwitchAgyVaultPath: fx.ccSwitchAgyVaultPath,
        autoScanMinutes: 0,
        syncLaunchEnv: true,
        hookDoctorEnabled: false
      }
    })

    const liveBefore = fs.readFileSync(fx.authFilePath)

    const worker = await mountWorker(workerModule, { host })
    const res = await worker.request('cb.dailyCheckin', {})
    assert.equal(res.ok, true)
    assert.match(res.message, /每日签到 \(2\/2\)/)

    // 国内、海外账号都发签到请求
    assert.equal(checkinUrls.length, 2)
    assert.ok(checkinUrls.some((u) => /www\.codebuddy\.cn\/billing\/meter\/daily-checkin/.test(u)))
    assert.ok(checkinUrls.some((u) => /www\.codebuddy\.ai\/billing\/meter\/daily-checkin/.test(u)))
    // 只有国内账号在沙盒里跑 hi 活跃；海外账号只签到不发 hi
    assert.deepEqual(
      pingCalls.map((p) => p.region),
      ['cn']
    )
    assert.equal(pingCalls[0].model, DEFAULT_PING_MODEL)
    assert.match(res.message, /Alice CN\(签到✓·hi✓\)/)
    assert.match(res.message, /Bob Global\(签到✓\)/)

    // 签到绝不能写 live 登录文件（掉登录的元凶是切号写回旧代 token）
    const liveAfter = fs.readFileSync(fx.authFilePath)
    assert.ok(liveBefore.equals(liveAfter))

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('cb.scanHooks, workspace.created, and cb.fixHooks repair broken hooks with backups without touching CodeBuddy live login', async () => {
  const fx = createTempFixture()
  try {
    const geminiDir = path.join(fx.dir, 'gemini-config')
    fs.mkdirSync(geminiDir, { recursive: true })
    const globalHooksPath = path.join(geminiDir, 'hooks.json')
    fs.writeFileSync(
      globalHooksPath,
      '{\n  "orca-status": { "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "C:\\Windows\\System32\\cmd.exe" }] }] }\n}\n',
      'utf8'
    )

    const wsDir = path.join(fx.dir, 'ws-demo')
    const hooksDir = path.join(wsDir, '.agents', 'hooks')
    fs.mkdirSync(hooksDir, { recursive: true })
    fs.writeFileSync(
      path.join(wsDir, '.agents', 'hooks.json'),
      JSON.stringify({
        demo: {
          PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'py -3 hooks/protect_raw.py' }] }]
        }
      }),
      'utf8'
    )
    const hookPy = path.join(hooksDir, 'protect_raw.py')
    fs.writeFileSync(hookPy, 'import sys\nsys.stdout.write(\'{"decision":"ask"}\\n\')\n', 'utf8')

    const liveBefore = fs.readFileSync(fx.authFilePath)
    workerModule.setHookDoctorAgySessionsDirForTests(null)

    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        ccSwitchVaultPath: fx.ccVaultPath,
        agyVaultPath: fx.agyVaultPath,
        ccSwitchAgyVaultPath: fx.ccSwitchAgyVaultPath,
        autoScanMinutes: 0,
        syncLaunchEnv: true,
        hookDoctorEnabled: true,
        geminiConfigDir: geminiDir
      },
      results: {
        'workspace.list': () => ({
          workspaces: [{ id: 'ws-demo', kind: 'folder', name: 'ws-demo', path: wsDir, branch: null, hostId: 'local' }],
          truncated: false
        })
      }
    })

    const worker = await mountWorker(workerModule, { host })
    // Wait briefly for initial non-blocking hook scan to settle
    await new Promise((resolve) => setTimeout(resolve, 40))

    const scanRes = await worker.request('cb.scanHooks')
    assert.equal(scanRes.ok, false)
    assert.equal(scanRes.state.hookDoctor?.errorCount, 2)
    assert.equal(scanRes.state.hookDoctor?.fixableCount, 2)

    await worker.emit('workspace.created', {
      workspaceId: 'ws-demo-2',
      kind: 'folder',
      path: wsDir,
      branch: ''
    })
    assert.ok(host.callsOf('notifications.show').length >= 1)

    const fixRes = await worker.request('cb.fixHooks', {})
    assert.equal(fixRes.ok, true)
    assert.equal(fixRes.state.hookDoctor?.errorCount, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(globalHooksPath, 'utf8')), {})
    assert.ok(fs.readFileSync(hookPy, 'utf8').includes('{"decision":"allow"}'))

    // CodeBuddy live login file must stay byte-for-byte untouched
    assert.ok(liveBefore.equals(fs.readFileSync(fx.authFilePath)))

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('isAuthEntryNewer and syncVaultFreshness prefer newer lastRefreshTime and never resurrect removed accounts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cb-fresh-'))
  try {
    const staleAiRaw = JSON.stringify({
      account: { uid: 'ai-1', nickname: 'AI User' },
      auth: {
        accessToken: 'old-ai',
        refreshToken: 'old-rt',
        domain: 'www.codebuddy.ai',
        lastRefreshTime: 1796970840721,
        expiresAt: 1828335177283,
        refreshExpiresAt: 1828335177283
      }
    })
    const freshAiRaw = JSON.stringify({
      account: { uid: 'ai-1', nickname: 'AI User' },
      auth: {
        accessToken: 'fresh-ai',
        refreshToken: 'fresh-rt',
        domain: 'www.codebuddy.ai',
        lastRefreshTime: 1797928111712,
        expiresAt: 1828335176271,
        refreshExpiresAt: 1828335176271
      }
    })
    // Newer lastRefreshTime must beat a 1-second-larger refreshExpiresAt
    assert.equal(isAuthEntryNewer(freshAiRaw, staleAiRaw), true)
    assert.equal(isAuthEntryNewer(staleAiRaw, freshAiRaw), false)

    const vaultPath = path.join(dir, 'vault.json')
    const ccPath = path.join(dir, 'cc.json')
    const authPath = path.join(dir, 'Tencent-Cloud.coding-copilot.info')

    const cnStale = JSON.stringify({
      account: { uid: 'cn-1', nickname: 'CN User' },
      auth: {
        accessToken: 'old-cn',
        refreshToken: 'old-cn-rt',
        domain: 'www.codebuddy.cn',
        lastRefreshTime: 1796795395638,
        expiresAt: 1799214595478,
        refreshExpiresAt: 1799387394478
      }
    })
    const cnLive = JSON.stringify({
      account: { uid: 'cn-1', nickname: 'CN User' },
      auth: {
        accessToken: 'live-cn',
        refreshToken: 'live-cn-rt',
        domain: 'www.codebuddy.cn',
        lastRefreshTime: 1797936696984,
        expiresAt: 1800355896666,
        refreshExpiresAt: 1800528695666
      }
    })
    const removedRaw = makeAuthRaw({ uid: 'gone', domain: 'www.codebuddy.ai', nickname: 'Removed', token: 'tok-gone' })

    fs.writeFileSync(
      vaultPath,
      JSON.stringify({
        version: 1,
        accounts: {
          'ai-1@www.codebuddy.ai': { uid: 'ai-1', domain: 'www.codebuddy.ai', nickname: 'AI User', raw: staleAiRaw },
          'cn-1@www.codebuddy.cn': { uid: 'cn-1', domain: 'www.codebuddy.cn', nickname: 'CN User', raw: cnStale }
        }
      }),
      'utf8'
    )
    fs.writeFileSync(
      ccPath,
      JSON.stringify({
        version: 1,
        accounts: {
          'ai-1@www.codebuddy.ai': { uid: 'ai-1', domain: 'www.codebuddy.ai', nickname: 'AI User', raw: freshAiRaw },
          'gone@www.codebuddy.ai': { uid: 'gone', domain: 'www.codebuddy.ai', nickname: 'Removed', raw: removedRaw }
        }
      }),
      'utf8'
    )
    fs.writeFileSync(authPath, cnLive, 'utf8')

    const syncRes = syncVaultFreshness({ vaultPath, authFilePath: authPath, ccSwitchVaultPath: ccPath })
    assert.equal(syncRes.seeded, false)
    assert.equal(syncRes.updated, 2)
    assert.equal(syncRes.total, 2)

    const syncedVault = JSON.parse(fs.readFileSync(vaultPath, 'utf8'))
    assert.ok(syncedVault.accounts['ai-1@www.codebuddy.ai'].raw.includes('fresh-ai'))
    assert.ok(syncedVault.accounts['cn-1@www.codebuddy.cn'].raw.includes('live-cn'))
    assert.equal('gone@www.codebuddy.ai' in syncedVault.accounts, false)

    // Explicit manual import adds the missing account and reports updated count
    const imp = await importFromCcSwitch({ vaultPath, authFilePath: authPath, ccSwitchVaultPath: ccPath })
    assert.equal(imp.added, 1)
    assert.equal(imp.updated, 0)
    assert.equal(imp.total, 3)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('agy.* handlers and popup HTTP routes manage Antigravity accounts without touching CodeBuddy live login', async () => {
  const fx = createTempFixture()
  try {
    const aliceCred = {
      token: {
        access_token: 'at-alice',
        token_type: 'Bearer',
        refresh_token: 'rt-alice',
        expiry: '2026-12-22T18:00:00+08:00',
        expires_in: 3599
      },
      auth_method: 'consumer',
      id_token_email: 'alice@example.com'
    }
    const bobCred = {
      token: {
        access_token: 'at-bob',
        token_type: 'Bearer',
        refresh_token: 'rt-bob',
        expiry: '2026-12-22T19:00:00+08:00',
        expires_in: 3599
      },
      auth_method: 'consumer',
      id_token_email: 'bob@example.com'
    }
    fx.agySecrets.legacy = JSON.stringify(aliceCred)
    fs.writeFileSync(
      fx.ccSwitchAgyVaultPath,
      JSON.stringify({
        version: 1,
        accounts: {
          'sub-alice': { sub: 'sub-alice', email: 'alice@example.com', credential: aliceCred },
          'sub-bob': { sub: 'sub-bob', email: 'bob@example.com', label: 'Bob Work', credential: bobCred }
        }
      }),
      'utf8'
    )

    let launched: { port: number; token: string } | null = null
    workerModule.setPopupLauncherForTests(({ port, token }) => {
      launched = { port, token }
    })

    const liveBefore = fs.readFileSync(fx.authFilePath)
    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        ccSwitchVaultPath: fx.ccVaultPath,
        agySwitcherEnabled: true,
        agyVaultPath: fx.agyVaultPath,
        ccSwitchAgyVaultPath: fx.ccSwitchAgyVaultPath,
        autoScanMinutes: 0,
        syncLaunchEnv: true,
        hookDoctorEnabled: false
      }
    })
    const worker = await mountWorker(workerModule, { host })

    const impRes = await worker.request('agy.importFromCcSwitch')
    assert.equal(impRes.ok, true)
    assert.equal(impRes.state.agyAccounts?.length, 2)
    assert.equal(impRes.state.agyAccounts?.find((a) => a.isActive)?.email, 'alice@example.com')
    assert.ok(impRes.state.agyAccounts?.every((a) => !a.label.includes('@')))

    const swRes = await worker.request('agy.switchAccount', { accountId: 'sub-bob' })
    assert.equal(swRes.ok, true)
    assert.equal(swRes.state.agyAccounts?.find((a) => a.isActive)?.email, 'bob@example.com')
    assert.equal(fx.agySecrets.legacy, JSON.stringify(bobCred))

    // Popup HTTP routes /agy/refresh and /agy/switch
    await worker.command('codebuddy.openPopup')
    assert.ok(launched !== null)
    const info = launched as { port: number; token: string }
    const refreshResp = await fetch(`http://127.0.0.1:${info.port}/agy/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' },
      body: '{}'
    })
    assert.equal(refreshResp.status, 200)
    const refreshJson = (await refreshResp.json()) as { ok: boolean; state: PluginStateSnapshot }
    assert.equal(refreshJson.ok, true)
    assert.equal(refreshJson.state.agyAccounts?.find((a) => a.isActive)?.email, 'bob@example.com')

    const swBackResp = await fetch(`http://127.0.0.1:${info.port}/agy/switch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'sub-alice' })
    })
    assert.equal(swBackResp.status, 200)
    const swBackJson = (await swBackResp.json()) as { ok: boolean; state: PluginStateSnapshot }
    assert.equal(swBackJson.ok, true)
    assert.equal(swBackJson.state.agyAccounts?.find((a) => a.isActive)?.email, 'alice@example.com')

    // Import new live account + remove it
    const carolCred = {
      token: {
        access_token: 'at-carol',
        token_type: 'Bearer',
        refresh_token: 'rt-carol',
        expiry: '2026-12-22T20:00:00+08:00',
        expires_in: 3599
      },
      auth_method: 'consumer',
      id_token_email: 'carol@example.com'
    }
    fx.agySecrets.legacy = JSON.stringify(carolCred)
    const impCur = await worker.request('agy.importCurrent')
    assert.equal(impCur.ok, true)
    assert.equal(impCur.state.agyAccounts?.length, 3)

    const remRes = await worker.request('agy.removeAccount', { accountId: 'email:carol@example.com' })
    assert.equal(remRes.ok, true)
    // Carol is still the active live keyring login, so it remains shown as unsaved (isInVault: false)
    assert.equal(remRes.state.agyAccounts?.length, 3)
    const liveCarol = remRes.state.agyAccounts?.find((a) => a.email === 'carol@example.com')
    assert.ok(liveCarol && liveCarol.isInVault === false && liveCarol.isActive === true)

    // After switching back to a vault account, only the 2 vault accounts remain
    const backRes = await worker.request('agy.switchAccount', { accountId: 'sub-alice' })
    assert.equal(backRes.ok, true)
    assert.equal(backRes.state.agyAccounts?.length, 2)

    // CodeBuddy live login file must remain untouched
    assert.ok(liveBefore.equals(fs.readFileSync(fx.authFilePath)))

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('records Antigravity quota reset dates per account with post-switch anti-misattribution', async () => {
  const fx = createTempFixture()
  try {
    const aliceCred = {
      token: {
        access_token: 'at-alice',
        token_type: 'Bearer',
        refresh_token: 'rt-alice',
        expiry: '2026-12-22T18:00:00+08:00',
        expires_in: 3599
      },
      auth_method: 'consumer',
      id_token_email: 'alice@example.com'
    }
    const bobCred = {
      token: {
        access_token: 'at-bob',
        token_type: 'Bearer',
        refresh_token: 'rt-bob',
        expiry: '2026-12-22T19:00:00+08:00',
        expires_in: 3599
      },
      auth_method: 'consumer',
      id_token_email: 'bob@example.com'
    }
    fx.agySecrets.legacy = JSON.stringify(aliceCred)
    fs.writeFileSync(
      fx.ccSwitchAgyVaultPath,
      JSON.stringify({
        version: 1,
        accounts: {
          'sub-alice': { sub: 'sub-alice', email: 'alice@example.com', label: 'Alice', credential: aliceCred },
          'sub-bob': { sub: 'sub-bob', email: 'bob@example.com', label: 'Bob', credential: bobCred }
        }
      }),
      'utf8'
    )

    const alicePollAt = Date.now() - 10_000
    let currentReading = {
      geminiWeeklyAt: 1798337537000,
      gemini5hAt: 1797949846000,
      thirdPartyWeeklyAt: 1798343134000,
      thirdParty5hAt: null as number | null,
      geminiWeeklyDepleted: false,
      gemini5hDepleted: false,
      thirdPartyWeeklyDepleted: false,
      thirdParty5hDepleted: false,
      geminiWeeklyRemainingPct: 5,
      gemini5hRemainingPct: 6,
      thirdPartyWeeklyRemainingPct: 0,
      thirdParty5hRemainingPct: 100,
      updatedAt: alicePollAt,
      source: 'orca-live' as const
    }
    workerModule.setOrcaQuotaReaderForTests(async () => currentReading)

    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        ccSwitchVaultPath: fx.ccVaultPath,
        agySwitcherEnabled: true,
        agyVaultPath: fx.agyVaultPath,
        ccSwitchAgyVaultPath: fx.ccSwitchAgyVaultPath,
        autoScanMinutes: 0,
        syncLaunchEnv: true,
        hookDoctorEnabled: false
      }
    })
    const worker = await mountWorker(workerModule, { host })

    await worker.request('agy.importFromCcSwitch')
    const r1 = await worker.request('agy.refresh')
    assert.equal(r1.ok, true)
    const alice1 = r1.state.agyAccounts?.find((a) => a.email === 'alice@example.com')
    const bob1 = r1.state.agyAccounts?.find((a) => a.email === 'bob@example.com')
    assert.equal(alice1?.quotaResets?.geminiWeeklyAt, 1798337537000)
    assert.equal(alice1?.quotaResets?.geminiWeeklyRemainingPct, 5)
    assert.match(
      alice1?.quotaCompact ?? '',
      /^周\/5\|5%\/6%\t \d{2}\.\d{2} \d{2}:\d{2}\/\d{2}\.\d{2} \d{2}:\d{2}$/
    )
    assert.equal(bob1?.quotaResets ?? null, null)

    // Switch to Bob: stale Alice reading must be rejected and marked pending
    const sw = await worker.request('agy.switchAccount', { accountId: 'sub-bob' })
    assert.equal(sw.ok, true)
    assert.equal(sw.state.agyPendingResetCapture, true)
    const rStale = await worker.request('agy.refresh')
    assert.equal(rStale.state.agyPendingResetCapture, true)
    assert.equal(rStale.state.agyAccounts?.find((a) => a.email === 'bob@example.com')?.quotaResets ?? null, null)
    assert.ok(rStale.message.includes('尚未刷新'))

    // Once Orca reports a newer poll timestamp after switch, Bob captures its own reset dates while Alice stays intact
    currentReading = {
      geminiWeeklyAt: Date.now() + 3 * 86_400_000,
      gemini5hAt: null,
      thirdPartyWeeklyAt: Date.now() + 4 * 86_400_000,
      thirdParty5hAt: null,
      geminiWeeklyDepleted: true,
      gemini5hDepleted: false,
      thirdPartyWeeklyDepleted: false,
      thirdParty5hDepleted: false,
      geminiWeeklyRemainingPct: 3,
      gemini5hRemainingPct: 40,
      thirdPartyWeeklyRemainingPct: 80,
      thirdParty5hRemainingPct: 100,
      updatedAt: Date.now() + 5_000,
      source: 'orca-live'
    }
    const rFresh = await worker.request('agy.refresh')
    assert.equal(rFresh.ok, true)
    assert.equal(rFresh.state.agyPendingResetCapture, false)
    assert.equal(rFresh.state.agyAccounts?.find((a) => a.email === 'bob@example.com')?.quotaResets?.geminiWeeklyDepleted, true)
    const bobFresh = rFresh.state.agyAccounts?.find((a) => a.email === 'bob@example.com')
    assert.match(bobFresh?.quotaCompact ?? '', /^周\/5\|3%\/40%\t \d{2}\.\d{2} \d{2}:\d{2}\/--$/)
    assert.equal(bobFresh?.quotaDepleted, true)
    assert.ok(rFresh.message.includes('烧干'))
    const sbCalls = host.callsOf('statusBar.update') as Array<{
      id: string
      text?: string
      tone?: string
      tooltip?: string
      visible?: boolean
    }>
    const lastCbSb = [...sbCalls].reverse().find((c) => c.id === 'cb-usage')
    const lastAgySb = [...sbCalls].reverse().find((c) => c.id === 'agy-usage')
    assert.ok(lastCbSb?.text && !lastCbSb.text.includes('周/5'), `cb-usage should not include AGY quota: ${lastCbSb?.text}`)
    assert.notEqual(lastCbSb?.tone, 'danger', 'AGY depletion must not affect CB tone')
    assert.ok(lastAgySb?.text?.includes('AGY 周/5|3%/40%'), `agy-usage missing quota: ${lastAgySb?.text}`)
    assert.equal(lastAgySb?.tone, 'danger')
    assert.equal(lastAgySb?.visible, true)
    assert.ok(lastAgySb?.tooltip?.includes('烧干'))
    assert.equal(rFresh.state.agyAccounts?.find((a) => a.email === 'alice@example.com')?.quotaResets?.geminiWeeklyAt, 1798337537000)

    // Third-party (Claude) buckets depleted must not mark the account red while Gemini windows are healthy
    currentReading = {
      geminiWeeklyAt: Date.now() + 3 * 86_400_000,
      gemini5hAt: Date.now() + 3 * 3_600_000,
      thirdPartyWeeklyAt: Date.now() + 4 * 86_400_000,
      thirdParty5hAt: Date.now() + 3 * 3_600_000,
      geminiWeeklyDepleted: false,
      gemini5hDepleted: false,
      thirdPartyWeeklyDepleted: true,
      thirdParty5hDepleted: true,
      geminiWeeklyRemainingPct: 26,
      gemini5hRemainingPct: 59,
      thirdPartyWeeklyRemainingPct: 0,
      thirdParty5hRemainingPct: 0,
      updatedAt: Date.now() + 10_000,
      source: 'orca-live'
    }
    const rGeminiHealthy = await worker.request('agy.refresh')
    assert.equal(rGeminiHealthy.ok, true)
    const bobGeminiHealthy = rGeminiHealthy.state.agyAccounts?.find((a) => a.email === 'bob@example.com')
    assert.match(bobGeminiHealthy?.quotaCompact ?? '', /^周\/5\|26%\/59%\t /)
    assert.equal(bobGeminiHealthy?.quotaDepleted, false)
    assert.ok(!rGeminiHealthy.message.includes('烧干'))
    const sbCalls2 = host.callsOf('statusBar.update') as Array<{ id: string; tone?: string; tooltip?: string }>
    const lastAgySb2 = [...sbCalls2].reverse().find((c) => c.id === 'agy-usage')
    assert.equal(lastAgySb2?.tone, 'accent')
    assert.ok(!lastAgySb2?.tooltip?.includes('烧干'))

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})
