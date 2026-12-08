import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  importFromCcSwitch,
  resolveAuthFilePath,
  resolveStashPath,
  seedVaultIfNeeded,
  type HttpPostFn
} from './codebuddy-store'
import type { PluginStateSnapshot } from './protocol'
import * as workerModule from './worker'

function makeAuthRaw(opts: {
  uid: string
  domain: string
  nickname: string
  token: string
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
      expiresAt: 1800000000000,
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
    token: 'tok-cn-old'
  })
  const aiRaw = makeAuthRaw({
    uid: 'uid-ai-1',
    domain: 'www.codebuddy.ai',
    nickname: 'Bob Global',
    token: 'tok-ai-1'
  })

  // Live file has a newer refreshed token for uid-cn-1
  const cnLiveRefreshed = makeAuthRaw({
    uid: 'uid-cn-1',
    domain: 'www.codebuddy.cn',
    nickname: 'Alice CN',
    token: 'tok-cn-refreshed'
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

  return { dir, vaultPath, authDir, authFilePath }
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

test('switches CN <-> AI atomically, preserves live token, clears logged-out marker, and respects lockfile', async () => {
  const fx = createTempFixture()
  try {
    const loggedOutMarker = `${fx.authFilePath}.logged-out`
    fs.writeFileSync(loggedOutMarker, '1', 'utf8')

    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        autoScanMinutes: 0,
        syncLaunchEnv: true
      }
    })

    const worker = await mountWorker(workerModule, { host })
    const initial = (await worker.request('cb.getState')) as PluginStateSnapshot
    assert.equal(initial.activeAccountId, 'uid-cn-1@www.codebuddy.cn')
    assert.equal(initial.activeRegion, 'cn')
    assert.equal(initial.accounts.length, 2)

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

    // Verify statusBar updates stayed within schema limits
    const sbCalls = host.callsOf('statusBar.update') as Array<{ id: string; text?: string; tooltip?: string }>
    assert.ok(sbCalls.length >= 1)
    for (const c of sbCalls) {
      if (c.text !== undefined) assert.ok(c.text.length <= 64, `text too long: ${c.text.length}`)
      if (c.tooltip !== undefined) assert.ok(c.tooltip.length <= 256, `tooltip too long: ${c.tooltip.length}`)
    }

    // Switch to AI account
    const sw = await worker.request('cb.switchAccount', { accountId: 'uid-ai-1@www.codebuddy.ai' })
    assert.equal(sw.ok, true)
    assert.equal(sw.state.activeAccountId, 'uid-ai-1@www.codebuddy.ai')
    assert.equal(sw.state.activeRegion, 'ai')
    assert.equal(fs.existsSync(loggedOutMarker), false)

    // Previous live refreshed token must be saved back into vault
    const updatedVault = JSON.parse(fs.readFileSync(fx.vaultPath, 'utf8'))
    const savedCn = JSON.parse(updatedVault.accounts['uid-cn-1@www.codebuddy.cn'].raw)
    assert.equal(savedCn.auth.accessToken, 'tok-cn-refreshed')

    // Live file must now hold AI account
    const liveNow = JSON.parse(fs.readFileSync(fx.authFilePath, 'utf8'))
    assert.equal(liveNow.auth.domain, 'www.codebuddy.ai')

    // Lockfile blocks switch without corrupting live file
    const lockPath = path.join(fx.authDir, '.Tencent-Cloud.coding-copilot.info.workbuddy.lock')
    fs.writeFileSync(lockPath, 'locked', 'utf8')
    const blocked = await worker.request('cb.switchAccount', { accountId: 'uid-cn-1@www.codebuddy.cn' })
    assert.equal(blocked.ok, false)
    assert.match(blocked.message, /正在写入登录文件/)
    const liveAfterBlocked = JSON.parse(fs.readFileSync(fx.authFilePath, 'utf8'))
    assert.equal(liveAfterBlocked.auth.domain, 'www.codebuddy.ai')

    // Remove lock and switch back to CN
    fs.unlinkSync(lockPath)
    const back = await worker.request('cb.switchAccount', { accountId: 'uid-cn-1@www.codebuddy.cn' })
    assert.equal(back.ok, true)
    assert.equal(back.state.activeRegion, 'cn')

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('cb.startAddAccount stashes live auth, launches login terminal, and cb.restoreStash restores it', async () => {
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
        autoScanMinutes: 0,
        syncLaunchEnv: true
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

    // Cancelling/restoring restores the original account
    const restored = await worker.request('cb.restoreStash')
    assert.equal(restored.ok, true)
    assert.equal(restored.state.activeAccountId, 'uid-cn-1@www.codebuddy.cn')
    assert.equal(restored.state.hasLoginStash, false)
    assert.equal(restored.state.loginPendingRegion, null)
    assert.equal(fs.existsSync(fx.authFilePath), true)
    assert.equal(fs.existsSync(resolveStashPath(fx.vaultPath)), false)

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
        autoScanMinutes: 0,
        syncLaunchEnv: true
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

test('cb.removeAccount removes inactive and active accounts and cb.clearCurrent signs out cleanly', async () => {
  const fx = createTempFixture()
  try {
    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        autoScanMinutes: 0,
        syncLaunchEnv: true
      },
      storage: {
        creditsCache: {
          'uid-cn-1@www.codebuddy.cn': {
            total: 1630.95,
            planName: '体验版',
            isPaid: false,
            baseRemain: 500,
            baseTotal: 500,
            bonusRemain: 1130.95,
            bonusTotal: 3129,
            packageCount: 2,
            queriedAt: 1796550000000,
            status: 'ok'
          },
          'uid-ai-1@www.codebuddy.ai': {
            total: 250,
            planName: 'Free',
            isPaid: false,
            baseRemain: 100,
            baseTotal: 100,
            bonusRemain: 150,
            bonusTotal: 150,
            packageCount: 2,
            queriedAt: 1796550000000,
            status: 'ok'
          }
        }
      }
    })

    const worker = await mountWorker(workerModule, { host })

    // Remove inactive AI account
    const removedInactive = await worker.request('cb.removeAccount', { accountId: 'uid-ai-1@www.codebuddy.ai' })
    assert.equal(removedInactive.ok, true)
    assert.equal(removedInactive.state.accounts.length, 1)
    assert.equal(removedInactive.state.activeAccountId, 'uid-cn-1@www.codebuddy.cn')
    assert.equal(fs.existsSync(fx.authFilePath), true)

    // Remove currently active CN account via cb.clearCurrent -> deletes vault entry + live auth file
    const cleared = await worker.request('cb.clearCurrent')
    assert.equal(cleared.ok, true)
    assert.equal(cleared.state.accounts.length, 0)
    assert.equal(cleared.state.activeAccountId, null)
    assert.equal(fs.existsSync(fx.authFilePath), false)

    const vaultAfter = JSON.parse(fs.readFileSync(fx.vaultPath, 'utf8'))
    assert.deepEqual(vaultAfter.accounts, {})

    const persisted = host.data().storage as { creditsCache?: Record<string, unknown> }
    assert.deepEqual(persisted.creditsCache, {})

    // Calling cb.clearCurrent when already logged out returns ok: false cleanly
    const emptyClear = await worker.request('cb.clearCurrent')
    assert.equal(emptyClear.ok, false)
    assert.match(emptyClear.message, /未检测到已登录/)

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
        autoScanMinutes: 0,
        syncLaunchEnv: true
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

    await worker.request('cb.switchAccount', { accountId: 'uid-ai-1@www.codebuddy.ai' })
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
    }

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('status bar click opens authenticated popup server without blind switching', async () => {
  const fx = createTempFixture()
  try {
    let launched: { port: number; token: string; scriptPath: string } | null = null
    workerModule.setPopupLauncherForTests((info) => {
      launched = info
    })

    const host = mockHost({
      settings: {
        vaultPath: fx.vaultPath,
        authFilePath: fx.authFilePath,
        autoScanMinutes: 0,
        syncLaunchEnv: true
      }
    })

    const worker = await mountWorker(workerModule, { host })

    const msg = await worker.command('codebuddy.openPopup')
    assert.equal(msg, '已打开 CodeBuddy 账号面板')
    assert.ok(launched !== null)
    const info = launched as { port: number; token: string; scriptPath: string }
    assert.ok(info.port > 0)
    assert.ok(fs.existsSync(info.scriptPath))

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
    const swJson = (await swRes.json()) as { ok: boolean; state: PluginStateSnapshot }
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
    const clearJson = (await clearRes.json()) as { ok: boolean; state: PluginStateSnapshot }
    assert.equal(clearJson.ok, true)
    assert.equal(clearJson.state.activeAccountId, null)
    assert.equal(fs.existsSync(fx.authFilePath), false)

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('cb.dailyCheckin calls checkin for CN and sends hi via glm-5.3-flash for both CN and AI accounts', async () => {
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
        autoScanMinutes: 0,
        syncLaunchEnv: true
      }
    })

    const worker = await mountWorker(workerModule, { host })
    const res = await worker.request('cb.dailyCheckin', {})
    assert.equal(res.ok, true)
    assert.match(res.message, /每日签到 \(2\/2\)/)
    assert.match(res.message, /Alice CN\(签到✓·hi✓\)/)
    assert.match(res.message, /Bob Global\(hi✓\)/)

    assert.deepEqual(checkinUrls, ['https://www.codebuddy.cn/billing/meter/daily-checkin'])
    assert.equal(pingCalls.length, 2)
    for (const p of pingCalls) {
      assert.equal(p.model, 'glm-5.3-flash')
      assert.equal(p.prompt, 'hi')
    }

    // Live active auth file must stay untouched (CN account)
    const liveNow = JSON.parse(fs.readFileSync(fx.authFilePath, 'utf8'))
    assert.equal(liveNow.account.uid, 'uid-cn-1')

    await worker.deactivate()
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})
