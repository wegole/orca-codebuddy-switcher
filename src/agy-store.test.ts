import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  decodeKeyringSecret,
  importCurrentAgyAccount,
  importFromCcSwitchAgy,
  parseOrcaAccountListQuota,
  readAgyVault,
  readOrcaUsageReadingsFile,
  removeAgyAccount,
  resolveOrcaCliPath,
  shouldAcceptQuotaReadingForAccount,
  switchAgyAccount,
  syncAgyVaultFreshness,
  type AgyCredentialPayload,
  type AgyKeyringAdapter,
  type AgySlot
} from './agy-store'

function makeCred(opts: {
  email: string
  accessToken: string
  refreshToken: string
  expiry: string
  unified?: boolean
}): AgyCredentialPayload {
  return {
    token: {
      access_token: opts.accessToken,
      token_type: 'Bearer',
      refresh_token: opts.refreshToken,
      expiry: opts.expiry,
      expires_in: 3599
    },
    auth_method: 'consumer',
    id_token_email: opts.email,
    ...(opts.unified ? { unified: true } : {})
  }
}

function makeMemoryAdapter(initialLegacy?: string | null): AgyKeyringAdapter & {
  secrets: Record<AgySlot, string | null>
  unifiedFlag: boolean
  scopeCleared: number
} {
  const adapter = {
    secrets: {
      legacy: initialLegacy ?? null,
      unified: null
    } as Record<AgySlot, string | null>,
    unifiedFlag: false,
    scopeCleared: 0,
    async readSecret(slot: AgySlot) {
      return adapter.secrets[slot]
    },
    async writeSecret(slot: AgySlot, payload: string) {
      adapter.secrets[slot] = payload
    },
    isUnifiedFlagPresent() {
      return adapter.unifiedFlag
    },
    setUnifiedFlag(enabled: boolean) {
      adapter.unifiedFlag = enabled
    },
    clearDesktopScope() {
      adapter.scopeCleared += 1
      return null
    }
  }
  return adapter
}

function loadSqliteCtor():
  | (new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void }; close(): void })
  | null {
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule
    if (typeof getBuiltin === 'function') {
      const mod = getBuiltin('node:sqlite') as { DatabaseSync?: unknown } | undefined
      if (mod && typeof mod.DatabaseSync === 'function') {
        return mod.DatabaseSync as ReturnType<typeof loadSqliteCtor>
      }
    }
  } catch {
    // Fall through
  }
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite') as { DatabaseSync?: unknown } | undefined
    if (mod && typeof mod.DatabaseSync === 'function') {
      return mod.DatabaseSync as ReturnType<typeof loadSqliteCtor>
    }
  } catch {
    // Unavailable
  }
  return null
}

test('decodeKeyringSecret handles raw JSON, go-keyring-base64, and go-keyring-encoded', () => {
  const sample = '{"hello":"world"}'
  assert.equal(decodeKeyringSecret(sample), sample)
  assert.equal(
    decodeKeyringSecret(`go-keyring-base64:${Buffer.from(sample, 'utf8').toString('base64')}`),
    sample
  )
  assert.equal(
    decodeKeyringSecret(`go-keyring-encoded:${Buffer.from(sample, 'utf8').toString('hex')}`),
    sample
  )
})

test('syncAgyVaultFreshness seeds from CC Switch, enriches SQLite labels, snapshots live token, and skips removedSubs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-agy-sync-'))
  try {
    const vaultPath = path.join(dir, 'switcher', 'agy-accounts.json')
    const ccDir = path.join(dir, 'cc-switch')
    fs.mkdirSync(ccDir, { recursive: true })
    const ccVaultPath = path.join(ccDir, 'agy_accounts.json')

    const aliceOld = makeCred({
      email: 'alice@example.com',
      accessToken: 'at-alice-old',
      refreshToken: 'rt-alice',
      expiry: '2026-12-22T10:00:00+08:00'
    })
    const aliceLive = makeCred({
      email: 'alice@example.com',
      accessToken: 'at-alice-live-fresh',
      refreshToken: 'rt-alice',
      expiry: '2026-12-22T20:00:00+08:00'
    })
    const bobCred = makeCred({
      email: 'bob@example.com',
      accessToken: 'at-bob',
      refreshToken: 'rt-bob',
      expiry: '2026-12-22T12:00:00+08:00'
    })

    fs.writeFileSync(
      ccVaultPath,
      JSON.stringify({
        version: 1,
        accounts: {
          'sub-alice': {
            sub: 'sub-alice',
            email: 'alice@example.com',
            credential: aliceOld,
            authenticated_at: 1795000000,
            requires_reauth: false,
            last_quota: { tiers: [{ name: 'should_not_copy', utilization: 55 }] }
          },
          'sub-bob': {
            sub: 'sub-bob',
            email: 'bob@example.com',
            name: 'Bob Example',
            credential: bobCred,
            authenticated_at: 1795000100,
            requires_reauth: false
          }
        }
      }),
      'utf8'
    )

    const DatabaseSync = loadSqliteCtor()
    if (DatabaseSync) {
      const db = new DatabaseSync(path.join(ccDir, 'cc-switch.db'))
      try {
        db.exec('CREATE TABLE providers (app_type TEXT, category TEXT, name TEXT, meta TEXT)')
        const stmt = db.prepare('INSERT INTO providers (app_type, category, name, meta) VALUES (?, ?, ?, ?)')
        stmt.run(
          'agy',
          'official',
          'Work Pro',
          JSON.stringify({ authBinding: { source: 'managed_account', accountId: 'sub-alice' } })
        )
        stmt.run(
          'agy',
          'official',
          'Backup Plan',
          JSON.stringify({ authBinding: { source: 'managed_account', accountId: 'sub-bob' } })
        )
        stmt.run(
          'agy',
          'third_party',
          'Ignored Gateway',
          JSON.stringify({ authBinding: { accountId: 'sub-bob' } })
        )
      } finally {
        db.close()
      }
    }

    const adapter = makeMemoryAdapter(JSON.stringify(aliceLive))
    const seeded = await syncAgyVaultFreshness({ vaultPath, ccSwitchAgyVaultPath: ccVaultPath, adapter })
    assert.equal(seeded.seeded, true)
    assert.equal(seeded.total, 2)

    const rawVaultText = fs.readFileSync(vaultPath, 'utf8')
    assert.equal(rawVaultText.includes('last_quota'), false)

    const { vault } = readAgyVault(vaultPath)
    assert.equal(vault.accounts['sub-alice']?.credential.token?.access_token, 'at-alice-live-fresh')
    if (DatabaseSync) {
      assert.equal(vault.accounts['sub-alice']?.label, 'Work Pro')
      assert.equal(vault.accounts['sub-bob']?.label, 'Backup Plan')
    }

    // Removing bob records removedSubs; subsequent automatic sync must NOT resurrect bob
    const removed = removeAgyAccount('sub-bob', { vaultPath })
    assert.equal(removed.sub, 'sub-bob')
    const resync = await syncAgyVaultFreshness({ vaultPath, ccSwitchAgyVaultPath: ccVaultPath, adapter })
    assert.equal(resync.seeded, false)
    assert.equal(resync.total, 1)
    assert.equal('sub-bob' in readAgyVault(vaultPath).vault.accounts, false)

    // Manual import brings bob back and clears removedSubs
    const manual = importFromCcSwitchAgy({ vaultPath, ccSwitchAgyVaultPath: ccVaultPath })
    assert.equal(manual.imported, 1)
    assert.equal(manual.total, 2)
    assert.ok('sub-bob' in readAgyVault(vaultPath).vault.accounts)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('switchAgyAccount snapshots live token, writes compact JSON, verifies read-back, handles guards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-agy-switch-'))
  try {
    const vaultPath = path.join(dir, 'agy-accounts.json')
    const aliceOld = makeCred({
      email: 'alice@example.com',
      accessToken: 'at-alice-old',
      refreshToken: 'rt-alice',
      expiry: '2026-12-22T10:00:00+08:00'
    })
    const aliceLiveRefreshed = makeCred({
      email: 'alice@example.com',
      accessToken: 'at-alice-refreshed',
      refreshToken: 'rt-alice',
      expiry: '2026-12-22T19:00:00+08:00'
    })
    const bobCred = makeCred({
      email: 'bob@example.com',
      accessToken: 'at-bob',
      refreshToken: 'rt-bob',
      expiry: '2026-12-22T18:00:00+08:00'
    })
    const expiredCred = makeCred({
      email: 'carol@example.com',
      accessToken: 'at-carol',
      refreshToken: 'rt-carol',
      expiry: '2026-12-01T10:00:00+08:00'
    })
    const oversizedCred = makeCred({
      email: 'huge@example.com',
      accessToken: 'x'.repeat(2700),
      refreshToken: 'rt-huge',
      expiry: '2026-12-22T18:00:00+08:00'
    })

    fs.writeFileSync(
      vaultPath,
      JSON.stringify({
        version: 1,
        accounts: {
          'sub-alice': { sub: 'sub-alice', email: 'alice@example.com', label: 'Alice', credential: aliceOld },
          'sub-bob': { sub: 'sub-bob', email: 'bob@example.com', label: 'Bob', credential: bobCred },
          'sub-carol': {
            sub: 'sub-carol',
            email: 'carol@example.com',
            label: 'Carol',
            credential: expiredCred,
            requires_reauth: true
          },
          'sub-huge': { sub: 'sub-huge', email: 'huge@example.com', label: 'Huge', credential: oversizedCred }
        }
      }),
      'utf8'
    )

    const adapter = makeMemoryAdapter(null)
    adapter.secrets.unified = JSON.stringify(aliceLiveRefreshed)
    adapter.unifiedFlag = true

    // Already active no-op still snapshots live refreshed token
    const noop = await switchAgyAccount('sub-alice', { vaultPath, adapter })
    assert.equal(noop.switched, false)
    assert.equal(noop.alreadyActive, true)
    assert.equal(readAgyVault(vaultPath).vault.accounts['sub-alice']?.credential.token?.access_token, 'at-alice-refreshed')

    // Switch to Bob (legacy) clears unified flag and desktop scope
    const sw = await switchAgyAccount('sub-bob', { vaultPath, adapter })
    assert.equal(sw.switched, true)
    assert.equal(sw.alreadyActive, false)
    assert.equal(adapter.unifiedFlag, false)
    assert.equal(adapter.scopeCleared, 1)
    assert.equal(adapter.secrets.legacy, JSON.stringify(bobCred))

    // Guard: requires_reauth blocked
    await assert.rejects(() => switchAgyAccount('sub-carol', { vaultPath, adapter }), /已失效/)

    // Guard: >2560 bytes blocked on win32
    if (process.platform === 'win32') {
      await assert.rejects(() => switchAgyAccount('sub-huge', { vaultPath, adapter }), /2560/)
    }

    // importCurrentAgyAccount upserts a brand-new live account
    const daveCred = makeCred({
      email: 'dave@example.com',
      accessToken: 'at-dave',
      refreshToken: 'rt-dave',
      expiry: '2026-12-22T21:00:00+08:00'
    })
    adapter.secrets.legacy = JSON.stringify(daveCred)
    const imported = await importCurrentAgyAccount({ vaultPath, adapter })
    assert.equal(imported.email, 'dave@example.com')
    assert.equal(imported.sub, 'email:dave@example.com')
    assert.ok('email:dave@example.com' in readAgyVault(vaultPath).vault.accounts)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('parseOrcaAccountListQuota, readOrcaUsageReadingsFile, and anti-misattribution guard work cleanly', () => {
  const sampleCli = JSON.stringify({
    ok: true,
    result: {
      rateLimits: {
        antigravity: {
          status: 'ok',
          updatedAt: 1797942135497,
          session: { usedPercent: 64, resetsAt: 1797949846000 },
          weekly: { usedPercent: 61, resetsAt: 1798337537000 },
          buckets: [
            { id: 'gemini-weekly', usedPercent: 95, resetsAt: 1798337537000 },
            { id: 'gemini-5h', usedPercent: 94, resetsAt: 1797949846000 },
            { id: '3p-weekly', usedPercent: 100, resetsAt: 1798343134000 },
            { id: '3p-5h', usedPercent: 0, resetsAt: null }
          ]
        }
      }
    }
  })
  const live = parseOrcaAccountListQuota(sampleCli)
  assert.ok(live !== null)
  assert.equal(live.geminiWeeklyAt, 1798337537000)
  assert.equal(live.gemini5hAt, 1797949846000)
  assert.equal(live.thirdPartyWeeklyAt, 1798343134000)
  assert.equal(live.thirdParty5hAt, null)
  assert.equal(live.geminiWeeklyDepleted, true)
  assert.equal(live.gemini5hDepleted, false)
  assert.equal(live.thirdPartyWeeklyDepleted, true)
  assert.equal(live.thirdParty5hDepleted, false)
  assert.equal(live.geminiWeeklyRemainingPct, 5)
  assert.equal(live.gemini5hRemainingPct, 6)
  assert.equal(live.thirdPartyWeeklyRemainingPct, 0)
  assert.equal(live.thirdParty5hRemainingPct, 100)
  assert.equal(live.updatedAt, 1797942135497)
  assert.equal(live.source, 'orca-live')
  assert.equal('usedPercent' in live, false)

  assert.equal(
    parseOrcaAccountListQuota(
      JSON.stringify({ ok: true, result: { rateLimits: { antigravity: { status: 'unavailable', updatedAt: 1 } } } })
    ),
    null
  )

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-agy-readings-'))
  try {
    const filePath = path.join(dir, 'orca-usage-readings.json')
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        series: {
          'local|antigravity|default|gemini-weekly': {
            windowMinutes: 10080,
            points: [[1797941693, 96, 1798337537]]
          },
          'local|antigravity|default|gemini-5h': {
            windowMinutes: 300,
            points: [[1797941693, 60, 1797949846]]
          },
          'local|antigravity|default|3p-weekly': {
            windowMinutes: 10080,
            points: [[1797931568, 100, 1798343134]]
          },
          'local|antigravity|default|3p-5h': {
            windowMinutes: 300,
            points: [[1797848888, 0, null]]
          }
        }
      }),
      'utf8'
    )
    const fallback = readOrcaUsageReadingsFile(filePath)
    assert.ok(fallback !== null)
    assert.equal(fallback.source, 'orca-readings')
    assert.equal(fallback.updatedAt, 1797941693000)
    assert.equal(fallback.geminiWeeklyAt, 1798337537000)
    assert.equal(fallback.geminiWeeklyDepleted, true)
    assert.equal(fallback.gemini5hDepleted, false)
    assert.equal(fallback.thirdPartyWeeklyDepleted, true)
    assert.equal(fallback.thirdParty5hAt, null)
    assert.equal(fallback.geminiWeeklyRemainingPct, 4)
    assert.equal(fallback.gemini5hRemainingPct, 40)
    assert.equal(fallback.thirdPartyWeeklyRemainingPct, 0)
    assert.equal(fallback.thirdParty5hRemainingPct, 100)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  const existing = {
    'alice@example.com': {
      geminiWeeklyAt: 1798337537000,
      gemini5hAt: null,
      thirdPartyWeeklyAt: null,
      thirdParty5hAt: null,
      recordedAt: 1797942135497,
      source: 'orca-live' as const
    }
  }
  assert.equal(
    shouldAcceptQuotaReadingForAccount({
      reading: live!,
      activeEmail: 'bob@example.com',
      lastSwitch: null,
      existingResetsByEmail: existing
    }),
    false
  )
  assert.equal(
    shouldAcceptQuotaReadingForAccount({
      reading: { ...live!, updatedAt: 1797942200000 },
      activeEmail: 'bob@example.com',
      lastSwitch: { email: 'bob@example.com', switchedAt: 1797942300000 },
      existingResetsByEmail: existing
    }),
    false
  )
  assert.equal(
    shouldAcceptQuotaReadingForAccount({
      reading: { ...live!, updatedAt: 1797942400000 },
      activeEmail: 'bob@example.com',
      lastSwitch: { email: 'bob@example.com', switchedAt: 1797942300000 },
      existingResetsByEmail: existing
    }),
    true
  )
})

test('resolveOrcaCliPath prefers resources/bin/orca.exe over Electron GUI Orca.exe on Windows', () => {
  const existingSet = new Set(['C:\\Apps\\orca\\resources\\bin\\orca.exe', 'C:\\Apps\\orca\\Orca.exe'])
  assert.equal(
    resolveOrcaCliPath({
      execPath: 'C:\\Apps\\orca\\Orca.exe',
      platform: 'win32',
      env: { PATH: 'C:\\Apps\\orca' },
      existsSync: (p) => existingSet.has(p)
    }),
    'C:\\Apps\\orca\\resources\\bin\\orca.exe'
  )

  const pathOnlySet = new Set([
    'C:\\Apps\\orca\\Orca.exe',
    'C:\\Apps\\orca\\resources\\bin\\orca.exe',
    'D:\\Custom\\bin\\orca.exe'
  ])
  assert.equal(
    resolveOrcaCliPath({
      execPath: 'C:\\Other\\node.exe',
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\None', PATH: 'C:\\Apps\\orca;D:\\Custom\\bin' },
      existsSync: (p) => pathOnlySet.has(p)
    }),
    'D:\\Custom\\bin\\orca.exe'
  )
})
