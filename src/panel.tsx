import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  KeyValue,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type { AccountView, ActionResult, CodeBuddyRegion, PluginStateSnapshot } from './protocol'

type RegionFilter = 'all' | 'cn' | 'ai'

const stateAtom = atom<PluginStateSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const busyActionAtom = atom<string | null>(null)
const confirmKeyAtom = atom<string | null>(null)
const feedbackAtom = atom<{ tone: 'success' | 'danger' | 'info'; message: string } | null>(null)
const filterTabAtom = atom<RegionFilter>('codebuddy-region-filter', 'all', { persist: 'plugin' })

function regionLabel(region: CodeBuddyRegion | null): string {
  if (region === 'cn') return '国内 CN'
  if (region === 'ai') return '海外 AI'
  return '其他'
}

function regionTone(region: CodeBuddyRegion | null): 'accent' | 'neutral' {
  return region === 'cn' ? 'accent' : 'neutral'
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2)
}

function formatCreditsLine(acc: AccountView): string {
  const c = acc.credits
  if (!c) return '尚未扫描积分'
  if (c.status === 'expired') return c.error || 'Token 已过期'
  if (c.status === 'error') return c.error || '查询失败'
  return `剩余 ${formatNumber(c.total)} 分（基础 ${formatNumber(c.baseRemain)} + 赠送 ${formatNumber(c.bonusRemain)}）`
}

async function loadState(): Promise<void> {
  set(loadingAtom, true)
  try {
    const snap = await plugin.request('cb.getState')
    set(stateAtom, snap)
  } catch (err) {
    set(feedbackAtom, {
      tone: 'danger',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(loadingAtom, false)
  }
}

async function runAction(label: string, fn: () => Promise<ActionResult>): Promise<void> {
  set(confirmKeyAtom, null)
  set(busyActionAtom, label)
  try {
    const res = await fn()
    set(stateAtom, res.state)
    set(feedbackAtom, {
      tone: res.ok ? 'success' : 'danger',
      message: res.message
    })
  } catch (err) {
    set(feedbackAtom, {
      tone: 'danger',
      message: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('cb.stateChanged', (nextState) => {
      set(stateAtom, nextState)
      set(loadingAtom, false)
    })
  )
  void loadState()
}

function renderAccountList(
  accounts: AccountView[],
  busy: string | null,
  confirmKey: string | null
) {
  if (accounts.length === 0) {
    return (
      <EmptyState
        icon="bot"
        title="该分组暂无账号"
        description="点击上方「+ 国内账号」或「+ 海外账号」登录新账号，或点击「导入当前」"
      />
    )
  }

  return (
    <Stack gap="sm">
      {accounts.map((acc) => {
        const creditTone =
          !acc.credits
            ? 'neutral'
            : acc.credits.status === 'expired' || acc.credits.total < 50
              ? 'danger'
              : acc.credits.status === 'error' || acc.credits.total < 150
                ? 'warning'
                : 'success'

        return (
          <Box
            key={acc.id}
            border={acc.isActive ? 'accent' : true}
            radius="md"
            padding="sm"
            background={acc.isActive ? 'card' : 'none'}
          >
            <Stack gap="xs">
              <Row justify="between" align="center" wrap>
                <Row gap="xs" align="center" wrap>
                  <Text weight="semibold">{acc.nickname}</Text>
                  <Badge tone={regionTone(acc.region)}>{regionLabel(acc.region)}</Badge>
                  {acc.isActive ? <Badge tone="success">当前</Badge> : null}
                  {acc.credits?.planName ? <Badge tone="neutral">{acc.credits.planName}</Badge> : null}
                </Row>
                {acc.credits?.status === 'ok' ? (
                  <Badge tone={creditTone}>{formatNumber(acc.credits.total)} 分</Badge>
                ) : null}
              </Row>

              <Text size="xs" muted>
                {acc.domain} · {formatCreditsLine(acc)}
              </Text>

              <Row gap="xs" wrap>
                <Button
                  size="xs"
                  variant={acc.isActive ? 'ghost' : 'solid'}
                  tone={acc.isActive ? 'neutral' : 'accent'}
                  disabled={acc.isActive || !acc.isInVault || busy !== null}
                  onPress={() =>
                    void runAction(`switch:${acc.id}`, () =>
                      plugin.request('cb.switchAccount', { accountId: acc.id })
                    )
                  }
                >
                  {acc.isActive ? '当前使用中' : acc.isInVault ? '切换至此账号' : '未入库'}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="refresh"
                  disabled={busy !== null}
                  onPress={() =>
                    void runAction(`scan:${acc.id}`, () =>
                      plugin.request('cb.scanOne', { accountId: acc.id })
                    )
                  }
                >
                  测积分
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="star"
                  disabled={busy !== null}
                  onPress={() =>
                    void runAction(`checkin:${acc.id}`, () =>
                      plugin.request('cb.dailyCheckin', { accountId: acc.id }, { timeoutMs: 120000 })
                    )
                  }
                >
                  签到
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  tone="danger"
                  icon="delete"
                  disabled={busy !== null}
                  onPress={() => {
                    const key = `remove:${acc.id}`
                    if (confirmKey === key) {
                      void runAction(key, () =>
                        plugin.request('cb.removeAccount', { accountId: acc.id })
                      )
                    } else {
                      set(confirmKeyAtom, key)
                    }
                  }}
                >
                  {confirmKey === `remove:${acc.id}`
                    ? acc.isActive
                      ? '确认清除?'
                      : '确认移除?'
                    : acc.isActive
                      ? '清除'
                      : '移除'}
                </Button>
              </Row>
            </Stack>
          </Box>
        )
      })}
    </Stack>
  )
}

export default function Panel() {
  const state = read(stateAtom)
  const loading = read(loadingAtom)
  const busy = read(busyActionAtom)
  const confirmKey = read(confirmKeyAtom)
  const feedback = read(feedbackAtom)
  const filterTab = read(filterTabAtom)

  if (loading && !state) {
    return (
      <Stack gap="md" align="center">
        <Spinner label="正在加载 CodeBuddy 账号与积分…" />
        <Text size="sm" muted>
          正在读取本地账号库与当前登录态…
        </Text>
      </Stack>
    )
  }

  if (!state) {
    return (
      <EmptyState
        icon="warning"
        title="无法连接插件后台"
        description={feedback?.message ?? '请检查插件是否已启用并授权'}
      >
        <Button onPress={() => void loadState()}>重试</Button>
      </EmptyState>
    )
  }

  const active = state.accounts.find((a) => a.isActive) ?? null
  const cnAccounts = state.accounts.filter((a) => a.region === 'cn')
  const aiAccounts = state.accounts.filter((a) => a.region === 'ai')
  const filteredAccounts =
    filterTab === 'cn' ? cnAccounts : filterTab === 'ai' ? aiAccounts : state.accounts

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>CodeBuddy 账号</Heading>
          {state.activeRegion ? (
            <Badge tone={regionTone(state.activeRegion)}>{regionLabel(state.activeRegion)}</Badge>
          ) : (
            <Badge tone="neutral">未登录</Badge>
          )}
        </Row>
        <IconButton
          icon="refresh"
          label="刷新状态"
          tooltip="刷新账号库与积分显示"
          disabled={busy !== null || state.scanning}
          onPress={() => void loadState()}
        />
      </Row>

      <Card
        title={active ? `当前账号：${active.nickname}` : '当前未检测到激活账号'}
        description={active ? `${active.domain} · ${formatCreditsLine(active)}` : '请选择下方任意账号一键切换'}
      >
        {state.lastScanAt ? (
          <Row gap="xs" align="center">
            <Text size="xs" muted>
              最近扫描：
            </Text>
            <RelativeTime at={state.lastScanAt} format="short" muted />
          </Row>
        ) : (
          <Text size="xs" muted>
            点击「扫描积分」从官方账单接口读取各账号真实余额
          </Text>
        )}
      </Card>

      <Row gap="xs" wrap>
        <Button
          variant="solid"
          tone="accent"
          size="sm"
          icon="refresh"
          disabled={busy !== null || state.scanning}
          onPress={() => void runAction('scanAll', () => plugin.request('cb.scanAll'))}
        >
          {state.scanning ? '扫描中…' : '扫描积分'}
        </Button>
        <Button
          variant="outline"
          size="sm"
          icon="add"
          disabled={busy !== null}
          onPress={() =>
            void runAction('addCn', () => plugin.request('cb.startAddAccount', { region: 'cn' }))
          }
        >
          + 国内账号
        </Button>
        <Button
          variant="outline"
          size="sm"
          icon="add"
          disabled={busy !== null}
          onPress={() =>
            void runAction('addAi', () => plugin.request('cb.startAddAccount', { region: 'ai' }))
          }
        >
          + 海外账号
        </Button>
        <Button
          variant="ghost"
          size="sm"
          icon="download"
          disabled={busy !== null}
          onPress={() => void runAction('importCurrent', () => plugin.request('cb.importCurrent'))}
        >
          导入当前
        </Button>
        <Button
          variant="ghost"
          size="sm"
          icon="star"
          disabled={busy !== null}
          onPress={() =>
            void runAction('checkinAll', () =>
              plugin.request('cb.dailyCheckin', {}, { timeoutMs: 120000 })
            )
          }
        >
          每日签到
        </Button>
        {active ? (
          <Button
            variant="ghost"
            tone="danger"
            size="sm"
            icon="delete"
            disabled={busy !== null}
            onPress={() => {
              if (confirmKey === 'clearCurrent') {
                void runAction('clearCurrent', () => plugin.request('cb.clearCurrent'))
              } else {
                set(confirmKeyAtom, 'clearCurrent')
              }
            }}
          >
            {confirmKey === 'clearCurrent' ? '确认清除?' : '清除当前账号'}
          </Button>
        ) : null}
        {state.ccSwitchAvailable ? (
          <Button
            variant="ghost"
            size="sm"
            icon="upload"
            disabled={busy !== null}
            onPress={() =>
              void runAction('importCcSwitch', () => plugin.request('cb.importFromCcSwitch'))
            }
          >
            从 CC Switch 导入
          </Button>
        ) : null}
        {state.hasLoginStash ? (
          <Button
            variant="outline"
            tone="warning"
            size="sm"
            icon="refresh"
            disabled={busy !== null}
            onPress={() => void runAction('restoreStash', () => plugin.request('cb.restoreStash'))}
          >
            恢复原账号
          </Button>
        ) : null}
      </Row>

      {state.loginPendingRegion ? (
        <Callout tone="accent" title="等待新账号登录">
          <Text size="xs">
            {`已打开 ${state.loginPendingRegion === 'cn' ? '国内 (.cn)' : '海外 (.ai)'} 登录终端，请在终端运行 /login 完成登录，插件会自动保存新账号；若取消可点击「恢复原账号」。`}
          </Text>
        </Callout>
      ) : null}

      {feedback ? (
        <Callout tone={feedback.tone} title={feedback.tone === 'danger' ? '操作提示' : '执行结果'}>
          <Text size="sm">{feedback.message}</Text>
        </Callout>
      ) : null}

      {state.liveReadError ? (
        <Callout tone="warning" title="实时登录文件异常">
          <Text size="xs">{state.liveReadError}</Text>
        </Callout>
      ) : null}

      {state.vaultError ? (
        <Callout tone="warning" title="独立账号库读取异常">
          <Text size="xs">{state.vaultError}</Text>
        </Callout>
      ) : null}

      {state.lockActive ? (
        <Callout tone="warning" title="检测到写入锁">
          <Text size="xs">CodeBuddy 正在写入登录状态文件，请稍候再切号。</Text>
        </Callout>
      ) : null}

      <Tabs
        label="账号区域筛选"
        value={filterTab}
        onChange={(next) => {
          if (next === 'all' || next === 'cn' || next === 'ai') {
            set(filterTabAtom, next)
          }
        }}
      >
        <Tab value="all" label={`全部 (${state.accounts.length})`}>
          {renderAccountList(filteredAccounts, busy, confirmKey)}
        </Tab>
        <Tab value="cn" label={`国内 (${cnAccounts.length})`}>
          {renderAccountList(cnAccounts, busy, confirmKey)}
        </Tab>
        <Tab value="ai" label={`海外 (${aiAccounts.length})`}>
          {renderAccountList(aiAccounts, busy, confirmKey)}
        </Tab>
      </Tabs>

      <Separator />

      <Collapsible title="连接与路径状态" description="查看独立账号库、实时登录文件与启动 Hook">
        <KeyValue
          label="状态明细"
          items={[
            { label: '独立账号库', value: state.vaultPath, code: true },
            { label: '实时登录文件', value: state.authFilePath, code: true },
            {
              label: '启动环境同步 Hook',
              value: state.syncLaunchEnv ? '已开启 (自动设置 CODEBUDDY_INTERNET_ENVIRONMENT)' : '已关闭',
              tone: state.syncLaunchEnv ? 'success' : 'neutral'
            },
            {
              label: '文件写入锁',
              value: state.lockActive ? '锁定中' : '空闲',
              tone: state.lockActive ? 'warning' : 'success'
            }
          ]}
        />
      </Collapsible>
    </Stack>
  )
}
