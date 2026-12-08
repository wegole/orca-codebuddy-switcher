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
    ccSwitchAvailable: false,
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

test('renders CN/AI accounts, adds account, filters tabs, switches, scans, and removes', async () => {
  let activeId: string | null = 'uid-cn@www.codebuddy.cn'
  let switchedTo: string | null = null
  let removedIds: string[] = []
  let clearedCurrent = false
  let checkedIn = false
  let addedRegion: 'cn' | 'ai' | null = null
  let scannedAll = false

  const buildState = () => {
    const base = makeState(activeId ?? '')
    return {
      ...base,
      activeAccountId: activeId,
      activeRegion: activeId ? (activeId.endsWith('.cn') ? 'cn' : 'ai') : null,
      loginPendingRegion: addedRegion,
      hasLoginStash: addedRegion !== null,
      accounts: base.accounts.filter((a) => !removedIds.includes(a.id))
    }
  }

  const host = mockHost({
    requests: {
      'cb.getState': () => buildState(),
      'cb.switchAccount': ({ accountId }) => {
        switchedTo = accountId
        activeId = accountId
        return {
          ok: true,
          message: '已切换至 [海外] Bob Global',
          state: buildState()
        }
      },
      'cb.startAddAccount': ({ region }) => {
        addedRegion = region
        return {
          ok: true,
          message: '已打开海外 (.ai) 登录终端',
          state: buildState()
        }
      },
      'cb.removeAccount': ({ accountId }) => {
        removedIds = [...removedIds, accountId]
        if (activeId === accountId) activeId = null
        return {
          ok: true,
          message: '已移除账号',
          state: buildState()
        }
      },
      'cb.clearCurrent': () => {
        clearedCurrent = true
        if (activeId) removedIds = [...removedIds, activeId]
        activeId = null
        return {
          ok: true,
          message: '已清除当前账号',
          state: buildState()
        }
      },
      'cb.scanAll': () => {
        scannedAll = true
        return {
          ok: true,
          message: '积分扫描完成：2/2 个账号成功',
          state: buildState()
        }
      },
      'cb.dailyCheckin': () => {
        checkedIn = true
        return {
          ok: true,
          message: '每日签到 (2/2): Alice CN(签到✓·hi✓) | Bob Global(hi✓)',
          state: buildState()
        }
      }
    }
  })

  const view = await mount(panel, { host })

  assert.ok(view.find({ text: /Alice CN/ }))
  assert.ok(view.find({ text: /Bob Global/ }))

  // Trigger + 海外账号
  await view.press({ text: '+ 海外账号' })
  assert.equal(addedRegion, 'ai')
  assert.ok(view.find({ text: /等待新账号登录/ }))

  // Switch to the non-active AI account
  await view.press({ text: '切换至此账号' })
  assert.equal(switchedTo, 'uid-ai@www.codebuddy.ai')
  assert.ok(view.find({ text: /已切换至 \[海外\] Bob Global/ }))

  // Scan all credits
  await view.press({ text: '扫描积分' })
  assert.equal(scannedAll, true)
  assert.ok(view.find({ text: /积分扫描完成：2\/2 个账号成功/ }))

  // Daily check-in (all CN & AI accounts)
  await view.press({ text: '每日签到' })
  assert.equal(checkedIn, true)
  assert.ok(view.find({ text: /每日签到 \(2\/2\)/ }))

  // Switch back to CN so we can test 2-click removing the inactive AI account
  await view.press({ text: '切换至此账号' })
  await view.press({ text: '移除' })
  assert.equal(removedIds.length, 0)
  await view.press({ text: '确认移除?' })
  assert.deepEqual(removedIds, ['uid-ai@www.codebuddy.ai'])
  assert.equal(view.find({ type: 'Text', text: 'Bob Global' }), null)

  // Filter to CN tab
  await view.select({ label: '账号区域筛选' }, 'cn')
  assert.ok(view.find({ type: 'Text', text: 'Alice CN' }))

  // 2-click 清除当前账号
  await view.press({ text: '清除当前账号' })
  assert.equal(clearedCurrent, false)
  await view.press({ text: '确认清除?' })
  assert.equal(clearedCurrent, true)
  assert.equal(view.find({ type: 'Text', text: 'Alice CN' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
