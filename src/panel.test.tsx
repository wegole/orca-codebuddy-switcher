import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { PluginStateSnapshot } from './protocol'

function makeState(activeId: string): PluginStateSnapshot {
  return {
    activeAccountId: activeId,
    activeRegion: activeId.endsWith('.cn') ? 'cn' : 'ai',
    liveReadError: null,
    vaultError: null,
    vaultPath: 'C:/Users/demo/.codebuddy-switcher/accounts.json',
    authFilePath: 'C:/Users/demo/AppData/Local/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info',
    lockActive: false,
    syncLaunchEnv: true,
    ccSwitchAvailable: true,
    ccSwitchVaultPath: 'C:/Users/demo/.cc-switch/codebuddy_accounts.json',
    loginPendingRegion: null,
    hasLoginStash: false,
    scanning: false,
    lastScanAt: 1796550000000,
    accounts: [
      {
        id: 'uid-cn@www.codebuddy.cn',
        uid: 'uid-cn',
        domain: 'www.codebuddy.cn',
        region: 'cn',
        nickname: 'Alice CN',
        isActive: activeId === 'uid-cn@www.codebuddy.cn',
        isInVault: true,
        expiresAt: 1800000000000,
        refreshExpiresAt: 1800000000000,
        authenticatedAt: 1795689724,
        credits: {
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
        }
      },
      {
        id: 'uid-ai@www.codebuddy.ai',
        uid: 'uid-ai',
        domain: 'www.codebuddy.ai',
        region: 'ai',
        nickname: 'Bob Global',
        isActive: activeId === 'uid-ai@www.codebuddy.ai',
        isInVault: true,
        expiresAt: 1800000000000,
        refreshExpiresAt: 1800000000000,
        authenticatedAt: 1795689923,
        credits: {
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
    ]
  }
}

test('renders accounts, filters tabs, switches accounts, scans credits, checks in, and confirms removal', async () => {
  let activeId = 'uid-cn@www.codebuddy.cn'
  let scannedAll = false
  let scannedOne: string | null = null
  let checkedIn = false
  let importedCurrent = false
  let importedCc = false
  let removedId: string | null = null
  let clearedCurrent = false
  let addedRegion: string | null = null

  const host = mockHost({
    requests: {
      'cb.getState': () => makeState(activeId),
      'cb.switchAccount': ({ accountId }) => {
        activeId = accountId
        return {
          ok: true,
          message: '已切换至 [海外] Bob Global',
          state: makeState(activeId)
        }
      },
      'cb.scanAll': () => {
        scannedAll = true
        return {
          ok: true,
          message: '积分扫描完成：2/2 个账号成功',
          state: makeState(activeId)
        }
      },
      'cb.scanOne': ({ accountId }) => {
        scannedOne = accountId
        return {
          ok: true,
          message: 'Bob Global: 剩余 250 分 (Free)',
          state: makeState(activeId)
        }
      },
      'cb.dailyCheckin': () => {
        checkedIn = true
        return {
          ok: true,
          message: '每日签到 (2/2): Alice CN(签到✓·hi✓) | Bob Global(签到✓)',
          state: makeState(activeId)
        }
      },
      'cb.startAddAccount': ({ region }) => {
        addedRegion = region
        return {
          ok: true,
          message: `已打开 ${region} 登录终端`,
          state: makeState(activeId)
        }
      },
      'cb.importCurrent': () => {
        importedCurrent = true
        return {
          ok: true,
          message: '已导入当前账号',
          state: makeState(activeId)
        }
      },
      'cb.importFromCcSwitch': () => {
        importedCc = true
        return {
          ok: true,
          message: '已从 CC Switch 同步',
          state: makeState(activeId)
        }
      },
      'cb.removeAccount': ({ accountId }) => {
        removedId = accountId
        return {
          ok: true,
          message: '已移除账号',
          state: makeState(activeId)
        }
      },
      'cb.clearCurrent': () => {
        clearedCurrent = true
        return {
          ok: true,
          message: '已清除当前账号',
          state: makeState(activeId)
        }
      }
    }
  })

  const view = await mount(panel, { host })

  assert.ok(view.find({ text: /Alice CN/ }))
  assert.ok(view.find({ text: /Bob Global/ }))
  assert.ok(view.find({ text: '切换至此账号' }))
  assert.ok(view.find({ text: '+ 国内账号' }))
  assert.ok(view.find({ text: '+ 海外账号' }))
  assert.ok(view.find({ text: '导入当前' }))
  assert.ok(view.find({ text: '清除当前账号' }))
  assert.ok(view.find({ text: '从 CC Switch 导入' }))
  assert.ok(view.find({ text: '每日签到' }))

  // 切换账号
  await view.press({ text: '切换至此账号' })
  assert.equal(activeId, 'uid-ai@www.codebuddy.ai')
  assert.ok(view.find({ text: /已切换至/ }))

  // 扫描全部积分
  await view.press({ text: '扫描积分' })
  assert.equal(scannedAll, true)
  assert.ok(view.find({ text: /积分扫描完成：2\/2 个账号成功/ }))

  // 每日签到
  await view.press({ text: '每日签到' })
  assert.equal(checkedIn, true)
  assert.ok(view.find({ text: /每日签到 \(2\/2\)/ }))

  // 单账号测积分
  await view.press({ text: '测积分' })
  assert.equal(scannedOne !== null, true)

  // 添加 / 导入
  await view.press({ text: '+ 国内账号' })
  assert.equal(addedRegion, 'cn')
  await view.press({ text: '+ 海外账号' })
  assert.equal(addedRegion, 'ai')
  await view.press({ text: '导入当前' })
  assert.equal(importedCurrent, true)
  await view.press({ text: '从 CC Switch 导入' })
  assert.equal(importedCc, true)

  // 清除当前账号（二次确认）
  await view.press({ text: '清除当前账号' })
  assert.equal(clearedCurrent, false)
  await view.press({ text: '确认清除?' })
  assert.equal(clearedCurrent, true)

  // 移除非当前账号（二次确认）
  await view.press({ text: '移除' })
  assert.equal(removedId, null)
  await view.press({ text: '确认移除?' })
  assert.equal(removedId !== null, true)

  // 区域筛选
  await view.select({ label: '账号区域筛选' }, 'cn')
  assert.ok(view.find({ type: 'Text', text: 'Alice CN' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders Antigravity Hook doctor findings and triggers scan/fix actions', async () => {
  let scannedHooks = false
  let fixedAll = false

  const brokenState: PluginStateSnapshot = {
    ...makeState('uid-cn@www.codebuddy.cn'),
    hookDoctorEnabled: true,
    hookDoctor: {
      checkedAt: 1796550000000,
      scannedWorkspaces: 2,
      scannedHookFiles: 2,
      errorCount: 1,
      warningCount: 0,
      fixableCount: 1,
      issues: [
        {
          id: 'pretooluse-ask-deadlock:demo',
          code: 'pretooluse-ask-deadlock',
          severity: 'error',
          scope: 'workspace',
          workspaceName: 'demo-workspace',
          filePath: '/demo/workspace/.agents/hooks/protect_raw.py',
          title: 'PreToolUse 返回 {"decision":"ask"}（会导致 ask_question 卡死）',
          detail: '建议替换为 allow',
          fixable: true
        }
      ]
    }
  }
  const cleanState: PluginStateSnapshot = {
    ...makeState('uid-cn@www.codebuddy.cn'),
    hookDoctorEnabled: true,
    hookDoctor: {
      checkedAt: 1796550001000,
      scannedWorkspaces: 2,
      scannedHookFiles: 2,
      errorCount: 0,
      warningCount: 0,
      fixableCount: 0,
      issues: []
    }
  }

  const host = mockHost({
    requests: {
      'cb.getState': () => brokenState,
      'cb.scanHooks': () => {
        scannedHooks = true
        return { ok: false, message: '发现 1 个错误', state: brokenState }
      },
      'cb.fixHooks': () => {
        fixedAll = true
        return { ok: true, message: '已修复 1 项', state: cleanState }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /Antigravity Hook 体检发现错误/ }))
  assert.ok(view.find({ text: /PreToolUse 返回/ }))

  await view.press({ text: '立即体检' })
  assert.equal(scannedHooks, true)

  await view.press({ text: '一键修复（自动备份）' })
  assert.equal(fixedAll, true)
  assert.ok(view.find({ text: /已修复 1 项/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders Antigravity account switcher with compact quota values and handles switch, sync, and 2-click removal', async () => {
  let activeAgyId = 'sub-alice'
  let syncedCc = false
  let removedAgyId: string | null = null

  const buildAgyState = (): PluginStateSnapshot => ({
    ...makeState('uid-cn@www.codebuddy.cn'),
    accounts: [],
    activeAccountId: null,
    activeRegion: null,
    agySwitcherEnabled: true,
    agyActiveAccountId: activeAgyId,
    agyActiveEmail: activeAgyId === 'sub-alice' ? 'alice@example.com' : 'bob@example.com',
    agyVaultPath: 'C:/Users/demo/.codebuddy-switcher/agy-accounts.json',
    agyCcSwitchAvailable: true,
    agyCcSwitchVaultPath: 'C:/Users/demo/.cc-switch/agy_accounts.json',
    agyLiveReadError: null,
    agyVaultError: null,
    agyAccounts: [
      {
        id: 'sub-alice',
        email: 'alice@example.com',
        label: 'Alice Pro',
        isActive: activeAgyId === 'sub-alice',
        isInVault: true,
        requiresReauth: false,
        hasRefreshToken: true,
        authenticatedAt: 1795689724,
        quotaResets: {
          geminiWeeklyAt: Date.now() + 4 * 86_400_000,
          gemini5hAt: Date.now() + 2 * 3_600_000,
          thirdPartyWeeklyAt: Date.now() - 3_600_000,
          thirdParty5hAt: null,
          geminiWeeklyDepleted: true,
          thirdPartyWeeklyDepleted: true,
          geminiWeeklyRemainingPct: 4,
          gemini5hRemainingPct: 40,
          recordedAt: Date.now() - 60_000,
          source: 'orca-live'
        },
        quotaCompact: '周/5|4%/40%\t 12.23 10:00/12.23 14:37',
        quotaDepleted: true
      },
      {
        id: 'sub-bob',
        email: 'bob@example.com',
        label: 'Bob Backup',
        isActive: activeAgyId === 'sub-bob',
        isInVault: true,
        requiresReauth: false,
        hasRefreshToken: true,
        authenticatedAt: 1795689923,
        quotaResets: null
      }
    ]
  })

  const host = mockHost({
    requests: {
      'cb.getState': () => buildAgyState(),
      'agy.switchAccount': ({ accountId }) => {
        activeAgyId = accountId
        return {
          ok: true,
          message: '已切换 Antigravity 账号：Bob Backup（bob@example.com）（新会话生效）',
          state: buildAgyState()
        }
      },
      'agy.importFromCcSwitch': () => {
        syncedCc = true
        return {
          ok: true,
          message: '已从 CC Switch 同步 Antigravity：新增 0 个、更新 0 个，当前共 2 个账号',
          state: buildAgyState()
        }
      },
      'agy.removeAccount': ({ accountId }) => {
        removedAgyId = accountId
        return {
          ok: true,
          message: '已移除 Antigravity 账号',
          state: buildAgyState()
        }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /Antigravity 账号切换/ }))
  assert.ok(view.find({ text: 'Alice Pro' }))
  assert.ok(view.find({ text: 'Bob Backup' }))
  assert.ok(view.find({ text: 'alice@example.com' }))
  assert.ok(view.find({ text: 'bob@example.com' }))
  assert.ok(view.find({ text: '周/5|4%/40%\t 12.23 10:00/12.23 14:37' }))
  assert.ok(view.find({ text: /尚未记录额度/ }))
  assert.equal(view.findAll({ text: '烧干' }).length, 0)

  await view.press({ text: '从 CC Switch 同步' })
  assert.equal(syncedCc, true)

  await view.press({ text: '切换至此账号' })
  assert.equal(activeAgyId, 'sub-bob')
  assert.ok(view.find({ text: /已切换 Antigravity 账号：Bob Backup/ }))

  await view.press({ text: '移除' })
  assert.equal(removedAgyId, null)
  await view.press({ text: '确认移除?' })
  assert.equal(removedAgyId !== null, true)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
