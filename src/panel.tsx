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
import type {
  AccountView,
  ActionResult,
  AgyAccountView,
  CodeBuddyRegion,
  HookDoctorReport,
  PluginStateSnapshot,
  RateLimitEvent
} from './protocol'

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

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function formatRateLimitTime(resetAt: number): string {
  const d = new Date(resetAt)
  const n = new Date()
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  const sameDay =
    d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

function formatRateLimitLine(rl: RateLimitEvent): string {
  const base = `429 限流中：${formatRateLimitTime(rl.resetAt)} 恢复`
  return rl.model ? `${base}（${rl.model}）` : base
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
                  {acc.rateLimit ? <Badge tone="danger">429 限流中</Badge> : null}
                  {acc.credits?.planName ? <Badge tone="neutral">{acc.credits.planName}</Badge> : null}
                </Row>
                {acc.credits?.status === 'ok' ? (
                  <Badge tone={creditTone}>{formatNumber(acc.credits.total)} 分</Badge>
                ) : null}
              </Row>

              <Text size="xs" muted>
                {acc.domain} · {formatCreditsLine(acc)}
              </Text>

              {acc.rateLimit ? (
                <Text size="xs">
                  {formatRateLimitLine(acc.rateLimit)}
                </Text>
              ) : null}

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

function renderAgyQuotaRow(acc: AgyAccountView, pendingCapture: boolean) {
  if (acc.quotaCompact) {
    return (
      <Row gap="xs" align="center" wrap>
        <Text
          size="xs"
          tone={acc.quotaDepleted ? 'danger' : 'muted'}
          {...(acc.quotaDepleted ? { weight: 'semibold' as const } : {})}
        >
          {acc.quotaCompact}
        </Text>
        {acc.isActive && pendingCapture ? (
          <Text size="xs" muted>
            （待 Orca 更新）
          </Text>
        ) : null}
      </Row>
    )
  }
  return (
    <Text size="xs" muted>
      {acc.isActive && pendingCapture
        ? '待 Orca 刷新配额后自动显示额度（可点「刷新当前」）'
        : '尚未记录额度（切至此账号待 Orca 刷新后自动记录）'}
    </Text>
  )
}

function formatAgySectionDescription(
  enabled: boolean | undefined,
  accounts: AgyAccountView[]
): string {
  if (enabled === false) return '已关闭'
  if (accounts.length === 0) return '暂无账号（点击刷新或从 CC Switch 同步）'
  const active = accounts.find((a) => a.isActive)
  return active
    ? `当前：${active.label}（共 ${accounts.length} 个账号）`
    : `共 ${accounts.length} 个账号 · 未检测到当前登录`
}

function renderAgySection(
  state: PluginStateSnapshot,
  busy: string | null,
  confirmKey: string | null
) {
  if (state.agySwitcherEnabled === false) {
    return null
  }
  const agyAccounts = state.agyAccounts ?? []
  return (
    <Collapsible
      title="Antigravity 账号切换"
      description={formatAgySectionDescription(state.agySwitcherEnabled, agyAccounts)}
      defaultOpen={agyAccounts.length > 0}
    >
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Button
            size="xs"
            variant="ghost"
            icon="refresh"
            disabled={busy !== null}
            onPress={() => void runAction('agy:refresh', () => plugin.request('agy.refresh'))}
          >
            刷新当前
          </Button>
          <Button
            size="xs"
            variant="ghost"
            icon="download"
            disabled={busy !== null}
            onPress={() =>
              void runAction('agy:importCurrent', () => plugin.request('agy.importCurrent'))
            }
          >
            导入当前
          </Button>
          {state.agyCcSwitchAvailable ? (
            <Button
              size="xs"
              variant="ghost"
              icon="upload"
              disabled={busy !== null}
              onPress={() =>
                void runAction('agy:importCcSwitch', () =>
                  plugin.request('agy.importFromCcSwitch')
                )
              }
            >
              从 CC Switch 同步
            </Button>
          ) : null}
        </Row>

        {state.agyLiveReadError ? (
          <Callout tone="warning" title="Antigravity 当前登录态读取异常">
            <Text size="xs">{state.agyLiveReadError}</Text>
          </Callout>
        ) : null}

        {state.agyVaultError ? (
          <Callout tone="warning" title="Antigravity 账号库读取异常">
            <Text size="xs">{state.agyVaultError}</Text>
          </Callout>
        ) : null}

        {agyAccounts.length === 0 ? (
          <EmptyState
            icon="bot"
            title="暂无 Antigravity 账号"
            description="点击「从 CC Switch 同步」或「导入当前」添加账号（切换账号并展示 Orca 剩余额度与刷新时间）"
          />
        ) : (
          <Stack gap="sm">
            {agyAccounts.map((acc) => {
              const subtitle =
                acc.name && acc.name !== acc.label && acc.name !== acc.email ? acc.name : ''
              const removeKey = `agy-remove:${acc.id}`
              const pendingCapture = acc.isActive && state.agyPendingResetCapture === true
              return (
                <Box
                  key={acc.id}
                  border={acc.isActive ? 'accent' : true}
                  radius="md"
                  padding="sm"
                  background={acc.isActive ? 'card' : 'none'}
                >
                  <Stack gap="xs">
                    <Row gap="xs" align="center" wrap>
                      <Text weight="semibold">{acc.label}</Text>
                      {acc.isActive ? <Badge tone="success">当前</Badge> : null}
                      {pendingCapture ? <Badge tone="warning">待同步额度</Badge> : null}
                      {acc.requiresReauth ? <Badge tone="warning">需重新登录</Badge> : null}
                    </Row>
                    {subtitle ? (
                      <Text size="xs" muted>
                        {subtitle}
                      </Text>
                    ) : null}
                    {renderAgyQuotaRow(acc, pendingCapture)}
                    <Row gap="xs" wrap>
                      <Button
                        size="xs"
                        variant={acc.isActive ? 'ghost' : 'solid'}
                        tone={acc.isActive ? 'neutral' : 'accent'}
                        disabled={acc.isActive || !acc.isInVault || acc.requiresReauth || busy !== null}
                        onPress={() =>
                          void runAction(`agy-switch:${acc.id}`, () =>
                            plugin.request('agy.switchAccount', { accountId: acc.id })
                          )
                        }
                      >
                        {acc.isActive
                          ? '当前使用中'
                          : acc.requiresReauth
                            ? '需重新登录'
                            : acc.isInVault
                              ? '切换至此账号'
                              : '未入库'}
                      </Button>
                      {acc.isInVault ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          tone="danger"
                          icon="delete"
                          disabled={busy !== null}
                          onPress={() => {
                            if (confirmKey === removeKey) {
                              void runAction(removeKey, () =>
                                plugin.request('agy.removeAccount', { accountId: acc.id })
                              )
                            } else {
                              set(confirmKeyAtom, removeKey)
                            }
                          }}
                        >
                          {confirmKey === removeKey ? '确认移除?' : '移除'}
                        </Button>
                      ) : null}
                    </Row>
                  </Stack>
                </Box>
              )
            })}
          </Stack>
        )}
      </Stack>
    </Collapsible>
  )
}

function formatHookDoctorDescription(enabled: boolean | undefined, report: HookDoctorReport | null | undefined): string {
  if (enabled === false) return '未启用'
  if (!report) return '尚未扫描'
  if (report.errorCount === 0 && report.warningCount === 0) {
    return `全部通过（${report.scannedWorkspaces} 个工作区，${report.scannedHookFiles} 份配置）`
  }
  return `发现 ${report.errorCount} 错误 · ${report.warningCount} 警告`
}

function renderHookDoctorSection(state: PluginStateSnapshot, busy: string | null) {
  const report = state.hookDoctor ?? null
  return (
    <Collapsible
      title="Antigravity Hook 体检"
      description={formatHookDoctorDescription(state.hookDoctorEnabled, report)}
      defaultOpen={report !== null && report.errorCount > 0}
    >
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Button
            size="xs"
            variant="ghost"
            icon="search"
            disabled={busy !== null}
            onPress={() => void runAction('scanHooks', () => plugin.request('cb.scanHooks'))}
          >
            立即体检
          </Button>
          {report && report.fixableCount > 0 ? (
            <Button
              size="xs"
              variant="solid"
              tone="accent"
              icon="wrench"
              disabled={busy !== null}
              onPress={() =>
                void runAction('fixHooks', () => plugin.request('cb.fixHooks', {}))
              }
            >
              一键修复（自动备份）
            </Button>
          ) : null}
        </Row>

        {report ? (
          <Stack gap="xs">
            <Row gap="xs" align="center" wrap>
              <Text size="xs" muted>
                最近体检：
              </Text>
              <RelativeTime at={report.checkedAt} format="short" muted />
              <Text size="xs" muted>
                · 工作区 {report.scannedWorkspaces} · 配置文件 {report.scannedHookFiles}
              </Text>
            </Row>

            {report.issues.length === 0 ? (
              <Text size="xs" muted>
                未发现 ask_question 死锁、JSON 语法错误或编码问题。
              </Text>
            ) : (
              <Stack gap="xs">
                {report.issues.map((issue) => (
                  <Box key={issue.id} border true radius="md" padding="sm">
                    <Stack gap="xs">
                      <Row justify="between" align="center" wrap>
                        <Row gap="xs" align="center" wrap>
                          <Badge tone={issue.severity === 'error' ? 'danger' : 'warning'}>
                            {issue.severity === 'error' ? '错误' : '警告'}
                          </Badge>
                          <Text size="sm" weight="semibold">
                            {issue.title}
                          </Text>
                        </Row>
                        {issue.fixable ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            icon="wrench"
                            disabled={busy !== null}
                            onPress={() =>
                              void runAction(`fixHook:${issue.id}`, () =>
                                plugin.request('cb.fixHooks', { issueIds: [issue.id] })
                              )
                            }
                          >
                            修复此项
                          </Button>
                        ) : null}
                      </Row>
                      <Text size="xs" muted>
                        {issue.filePath}
                      </Text>
                      <Text size="xs">{issue.detail}</Text>
                    </Stack>
                  </Box>
                ))}
              </Stack>
            )}
          </Stack>
        ) : (
          <Text size="xs" muted>
            点击「立即体检」扫描全局 ~/.gemini/config/hooks.json 与本地工作区的 Hook 配置（默认只读）。
          </Text>
        )}
      </Stack>
    </Collapsible>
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

      {active?.rateLimit ? (
        <Callout tone="danger" title="429 限流持续中">
          <Text size="xs">
            {active.nickname}：{formatRateLimitLine(active.rateLimit)}
          </Text>
        </Callout>
      ) : null}

      {state.hookDoctor && state.hookDoctor.errorCount > 0 ? (
        <Callout tone="warning" title="Antigravity Hook 体检发现错误">
          <Stack gap="xs">
            <Text size="xs">
              发现 {state.hookDoctor.errorCount} 个 Antigravity Hook 错误（可能导致 ask_question 卡片卡死或解析报错）
            </Text>
            {state.hookDoctor.fixableCount > 0 ? (
              <Row gap="xs" wrap>
                <Button
                  size="xs"
                  variant="solid"
                  tone="accent"
                  icon="wrench"
                  disabled={busy !== null}
                  onPress={() =>
                    void runAction('fixHooksBanner', () => plugin.request('cb.fixHooks', {}))
                  }
                >
                  一键修复
                </Button>
              </Row>
            ) : null}
          </Stack>
        </Callout>
      ) : null}

      <Card
        title={active ? `当前账号：${active.nickname}` : '当前未检测到激活账号'}
        description={
          active
            ? `${active.domain} · ${formatCreditsLine(active)}${active.rateLimit ? ` · ${formatRateLimitLine(active.rateLimit)}` : ''}`
            : '请选择下方任意账号一键切换，或点击「+ 国内账号 / + 海外账号」登录'
        }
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
        <Callout tone="warning" title="账号库读取异常">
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

      {renderAgySection(state, busy, confirmKey)}

      {renderHookDoctorSection(state, busy)}

      <Collapsible title="连接与路径状态" description="查看独立账号库、实时登录文件与启动 Hook">
        <KeyValue
          label="状态明细"
          items={[
            { label: '独立账号库', value: state.vaultPath, code: true },
            { label: '实时登录文件', value: state.authFilePath, code: true },
            {
              label: 'CC Switch 导入源（可选）',
              value: state.ccSwitchVaultPath ?? '(未检测到)',
              code: true
            },
            ...(state.agyVaultPath
              ? [{ label: 'Antigravity 独立账号库', value: state.agyVaultPath, code: true }]
              : []),
            ...(state.agyCcSwitchVaultPath
              ? [{ label: 'CC Switch Antigravity 源', value: state.agyCcSwitchVaultPath, code: true }]
              : []),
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
