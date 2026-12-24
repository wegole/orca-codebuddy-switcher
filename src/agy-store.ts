import { spawn } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AgyQuotaResets } from './protocol'

export type OrcaAgyQuotaReading = {
  geminiWeeklyAt: number | null
  gemini5hAt: number | null
  thirdPartyWeeklyAt: number | null
  thirdParty5hAt: number | null
  geminiWeeklyDepleted: boolean
  gemini5hDepleted: boolean
  thirdPartyWeeklyDepleted: boolean
  thirdParty5hDepleted: boolean
  geminiWeeklyRemainingPct: number | null
  gemini5hRemainingPct: number | null
  thirdPartyWeeklyRemainingPct: number | null
  thirdParty5hRemainingPct: number | null
  updatedAt: number
  source: 'orca-live' | 'orca-readings'
}

export type OrcaQuotaReader = () => Promise<OrcaAgyQuotaReading | null>

export type AgyLastSwitchMeta = {
  email: string
  switchedAt: number
}

export type AgyTokenPayload = {
  access_token?: string
  token_type?: string
  refresh_token?: string
  expiry?: string
  expires_in?: number
  [k: string]: unknown
}

export type AgyCredentialPayload = {
  token?: AgyTokenPayload
  auth_method?: string
  id_token_email?: string
  writer_id?: string
  unified?: boolean
  [k: string]: unknown
}

export type AgyVaultAccount = {
  sub: string
  email: string
  name?: string | null
  label?: string | null
  credential: AgyCredentialPayload
  authenticated_at?: number | null
  requires_reauth?: boolean
}

export type AgyVaultFile = {
  version: number
  accounts: Record<string, AgyVaultAccount>
  removedSubs?: string[]
}

export type AgySlot = 'legacy' | 'unified'

export type AgyKeyringAdapter = {
  readSecret(slot: AgySlot): Promise<string | null>
  writeSecret(slot: AgySlot, payload: string): Promise<void>
  isUnifiedFlagPresent(): boolean
  setUnifiedFlag(enabled: boolean): void
  clearDesktopScope(): string | null
}

export type LiveAgyAuthResult = {
  slot: AgySlot
  credential: AgyCredentialPayload | null
  email: string | null
  raw: string | null
  error: string | null
}

export type AgySyncResult = {
  seeded: boolean
  added: number
  updated: number
  labelsUpdated: number
  total: number
}

export type AgyImportResult = {
  imported: number
  updated: number
  total: number
}

export type AgySwitchResult = {
  switched: boolean
  alreadyActive: boolean
  account: AgyVaultAccount
  scopeWarning?: string | null
}

export type AgyRemoveResult = {
  sub: string
  email: string
  label: string
}

const WIN_CRED_MAX_BYTES = 2560
const KEYRING_EXEC_TIMEOUT_MS = 10_000
const MAX_CRED_BYTES = 65_536

const WIN_CRED_HELPER_PS1 = String.raw`param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('read', 'write')]
  [string]$Action
)

$ErrorActionPreference = 'Stop'
$target = $env:AGY_CRED_TARGET
$userName = $env:AGY_CRED_USER
if ([string]::IsNullOrWhiteSpace($target)) {
  [Console]::Error.WriteLine('Missing AGY_CRED_TARGET')
  exit 2
}
if ([string]::IsNullOrWhiteSpace($userName)) {
  $userName = 'antigravity'
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class AgyCredNative {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credPtr);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWriteW(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr buffer);

  public static byte[] ReadGeneric(string target, out int err) {
    IntPtr ptr;
    if (!CredReadW(target, 1, 0, out ptr)) {
      err = Marshal.GetLastWin32Error();
      return null;
    }
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      var bytes = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0 && c.CredentialBlob != IntPtr.Zero) {
        Marshal.Copy(c.CredentialBlob, bytes, 0, (int)c.CredentialBlobSize);
      }
      err = 0;
      return bytes;
    } finally {
      CredFree(ptr);
    }
  }

  public static int WriteGeneric(string target, string userName, byte[] blobBytes) {
    IntPtr blobPtr = IntPtr.Zero;
    try {
      if (blobBytes.Length > 0) {
        blobPtr = Marshal.AllocHGlobal(blobBytes.Length);
        Marshal.Copy(blobBytes, 0, blobPtr, blobBytes.Length);
      }
      var cred = new CREDENTIAL {
        Flags = 0,
        Type = 1,
        TargetName = target,
        Comment = null,
        CredentialBlobSize = (uint)blobBytes.Length,
        CredentialBlob = blobPtr,
        Persist = 2,
        AttributeCount = 0,
        Attributes = IntPtr.Zero,
        TargetAlias = null,
        UserName = userName
      };
      if (!CredWriteW(ref cred, 0)) {
        return Marshal.GetLastWin32Error();
      }
      return 0;
    } finally {
      if (blobPtr != IntPtr.Zero) {
        Marshal.FreeHGlobal(blobPtr);
      }
    }
  }
}
"@

if ($Action -eq 'read') {
  $err = 0
  $bytes = [AgyCredNative]::ReadGeneric($target, [ref]$err)
  if ($null -eq $bytes) {
    if ($err -eq 1168) {
      exit 44
    }
    [Console]::Error.WriteLine("CredReadW failed: $err")
    exit 1
  }
  $stdout = [Console]::OpenStandardOutput()
  if ($bytes.Length -gt 0) {
    $stdout.Write($bytes, 0, $bytes.Length)
  }
  $stdout.Flush()
  exit 0
}

$ms = New-Object System.IO.MemoryStream
$stdin = [Console]::OpenStandardInput()
$stdin.CopyTo($ms)
$payload = $ms.ToArray()
$ms.Dispose()
if ($payload.Length -eq 0) {
  [Console]::Error.WriteLine('Empty credential payload')
  exit 2
}
if ($payload.Length -gt 2560) {
  [Console]::Error.WriteLine("Credential payload exceeds 2560 bytes: $($payload.Length)")
  exit 111
}
$werr = [AgyCredNative]::WriteGeneric($target, $userName, $payload)
if ($werr -ne 0) {
  [Console]::Error.WriteLine("CredWriteW failed: $werr")
  exit 1
}
exit 0
`

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

export function resolveAgyVaultPath(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (override && override.trim()) {
    return path.resolve(expandHome(override))
  }
  const envPath = env.AGY_SWITCHER_VAULT_PATH
  if (envPath && envPath.trim()) {
    return path.resolve(expandHome(envPath))
  }
  return path.join(os.homedir(), '.codebuddy-switcher', 'agy-accounts.json')
}

export function resolveCcSwitchAgyVaultPath(
  override?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (override && override.trim()) {
    return path.resolve(expandHome(override))
  }
  const envPath = env.CC_SWITCH_AGY_VAULT_PATH
  if (envPath && envPath.trim()) {
    return path.resolve(expandHome(envPath))
  }
  return path.join(os.homedir(), '.cc-switch', 'agy_accounts.json')
}

function isTruthyFlag(val: string | undefined): boolean {
  return /^(?:1|true)$/i.test((val ?? '').trim())
}

function isUnifiedLoginEnabled(env: NodeJS.ProcessEnv = process.env, platform = process.platform): boolean {
  let raw: string | undefined
  if (platform === 'win32') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === 'AGY_UNIFIED_LOGIN') {
        raw = v
        break
      }
    }
  } else {
    raw = env.AGY_UNIFIED_LOGIN
  }
  return ['', '1', 'true', 'on'].includes((raw ?? '').trim().toLowerCase())
}

function isFileTokenStorageMode(env: NodeJS.ProcessEnv = process.env, platform = process.platform): boolean {
  const sshVars = ['SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION', 'WSL_DISTRO_NAME', 'WSL_INTEROP']
  if (platform === 'win32') {
    for (const [k, v] of Object.entries(env)) {
      const upper = k.toUpperCase()
      if (upper === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE' && isTruthyFlag(v)) return true
      if (sshVars.includes(upper) && Boolean(v)) return true
    }
    return false
  }
  if (isTruthyFlag(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE)) return true
  if (sshVars.some((k) => Boolean(env[k]))) return true
  if (platform === 'linux') {
    const dbus = env.DBUS_SESSION_BUS_ADDRESS ?? ''
    if (['', 'none:', 'disabled:'].includes(dbus)) {
      try {
        const uid = typeof process.getuid === 'function' ? process.getuid() : null
        if (uid === null) return true
        const st = fs.statSync(`/run/user/${uid}/bus`)
        if (!st.isSocket()) return true
      } catch {
        return true
      }
    }
    if (fs.existsSync('/.dockerenv')) return true
    try {
      const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8')
      if (/docker|containerd|kubepods/i.test(cgroup)) return true
    } catch {
      // Ignore missing proc file
    }
    try {
      const osRel = fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8')
      if (/microsoft|wsl/i.test(osRel)) return true
    } catch {
      // Ignore missing proc file
    }
  }
  return false
}

export function resolveAgyFileTokenPath(slot: AgySlot, homeDir = os.homedir()): string {
  const fileName = slot === 'unified' ? 'antigravity-oauth-token-unified' : 'antigravity-oauth-token'
  return path.join(homeDir, '.gemini', 'antigravity-cli', fileName)
}

export function resolveUnifiedFlagPath(keyringBypassed = false, homeDir = os.homedir()): string {
  if (keyringBypassed) {
    return path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified-session')
  }
  return path.join(homeDir, '.gemini', 'antigravity-unified-session')
}

export function resolveDesktopScopePath(
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (platform !== 'win32') return null
  const appData = env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'Antigravity', 'credential-user-scope')
}

export function decodeKeyringSecret(raw: string): string {
  if (Buffer.byteLength(raw, 'utf8') > MAX_CRED_BYTES) {
    throw new Error('Antigravity 凭据体积超过安全限制')
  }
  const trimmed = raw.trim()
  if (trimmed.startsWith('go-keyring-base64:')) {
    const encoded = trimmed.slice('go-keyring-base64:'.length)
    const buf = Buffer.from(encoded, 'base64')
    if (!encoded || buf.toString('base64') !== encoded) {
      throw new Error('Antigravity base64 凭据格式无效')
    }
    return buf.toString('utf8')
  }
  if (trimmed.startsWith('go-keyring-encoded:')) {
    const encoded = trimmed.slice('go-keyring-encoded:'.length)
    if (!/^(?:[\da-f]{2})+$/i.test(encoded)) {
      throw new Error('Antigravity hex 凭据格式无效')
    }
    return Buffer.from(encoded, 'hex').toString('utf8')
  }
  return trimmed
}

export function parseAgyCredential(raw: string): AgyCredentialPayload | null {
  try {
    const decoded = decodeKeyringSecret(raw)
    const parsed = JSON.parse(decoded) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const obj = parsed as AgyCredentialPayload
    if (!obj.token || typeof obj.token !== 'object' || Array.isArray(obj.token)) return null
    return obj
  } catch {
    return null
  }
}

export function normalizeEmail(email?: string | null): string {
  return (email ?? '').trim().toLowerCase()
}

export function extractAgyEmail(cred?: AgyCredentialPayload | null, fallback?: string | null): string {
  const fromCred = typeof cred?.id_token_email === 'string' ? cred.id_token_email.trim() : ''
  if (fromCred) return fromCred
  return typeof fallback === 'string' ? fallback.trim() : ''
}

export function extractAgyFreshnessMs(
  cred?: AgyCredentialPayload | null,
  authenticatedAt?: number | null
): number {
  const expiry = cred?.token?.expiry
  if (typeof expiry === 'string' && expiry.trim()) {
    const parsed = Date.parse(expiry.trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  if (typeof authenticatedAt === 'number' && Number.isFinite(authenticatedAt) && authenticatedAt > 0) {
    return authenticatedAt > 1e12 ? authenticatedAt : authenticatedAt * 1000
  }
  return 0
}

function hasRefreshToken(cred?: AgyCredentialPayload | null): boolean {
  return typeof cred?.token?.refresh_token === 'string' && cred.token.refresh_token.trim().length > 0
}

export function isAgyCredentialNewer(
  candidate: AgyCredentialPayload,
  existing: AgyCredentialPayload,
  candAuthAt?: number | null,
  existAuthAt?: number | null
): boolean {
  const candHasRefresh = hasRefreshToken(candidate)
  const existHasRefresh = hasRefreshToken(existing)
  if (!candHasRefresh && existHasRefresh) return false
  if (candHasRefresh && !existHasRefresh) return true
  const candMs = extractAgyFreshnessMs(candidate, candAuthAt)
  const existMs = extractAgyFreshnessMs(existing, existAuthAt)
  if (candMs > 0 && existMs > 0) return candMs > existMs
  return candMs > existMs
}

function ensureWinCredHelperScript(): string {
  const hash = crypto.createHash('sha256').update(WIN_CRED_HELPER_PS1, 'utf8').digest('hex').slice(0, 10)
  const filePath = path.join(os.tmpdir(), `orca-agy-cred-${hash}.ps1`)
  if (!fs.existsSync(filePath)) {
    const bom = Buffer.from([0xef, 0xbb, 0xbf])
    fs.writeFileSync(filePath, Buffer.concat([bom, Buffer.from(WIN_CRED_HELPER_PS1, 'utf8')]))
  }
  return filePath
}

function runProcess(
  program: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; stdin?: string | Buffer; timeoutMs?: number } = {}
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: opts.env ?? process.env
    })
    const outChunks: Buffer[] = []
    let errText = ''
    let settled = false
    const timeoutMs = opts.timeoutMs ?? KEYRING_EXEC_TIMEOUT_MS
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {
        // Ignore kill failure
      }
      reject(new Error(`系统凭据库命令超时（${timeoutMs}ms）`))
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => outChunks.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errText.length < 4096) errText += chunk.toString('utf8')
    })
    child.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        code,
        stdout: Buffer.concat(outChunks),
        stderr: errText.trim()
      })
    })
    if (opts.stdin !== undefined) {
      child.stdin?.end(opts.stdin)
    } else {
      child.stdin?.end()
    }
  })
}

function keyringAccountName(slot: AgySlot): string {
  return slot === 'unified' ? 'antigravity-unified' : 'antigravity'
}

function winCredTargetName(slot: AgySlot): string {
  return `gemini:${keyringAccountName(slot)}`
}

function writePrivateFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmpPath, filePath)
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(filePath, 0o600)
      } catch {
        // Ignore chmod errors
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup failure
    }
    throw err
  }
}

export function createDefaultAgyKeyringAdapter(): AgyKeyringAdapter {
  const fileMode = isFileTokenStorageMode()
  const flagPath = resolveUnifiedFlagPath(fileMode)

  const readSecret = async (slot: AgySlot): Promise<string | null> => {
    if (fileMode) {
      const tokenPath = resolveAgyFileTokenPath(slot)
      if (!fs.existsSync(tokenPath)) return null
      return fs.readFileSync(tokenPath, 'utf8')
    }

    const account = keyringAccountName(slot)
    if (process.platform === 'win32') {
      const helperPath = ensureWinCredHelperScript()
      const psExe = process.env.SystemRoot
        ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : 'powershell.exe'
      const res = await runProcess(
        psExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperPath, '-Action', 'read'],
        {
          env: {
            ...process.env,
            AGY_CRED_TARGET: winCredTargetName(slot),
            AGY_CRED_USER: account
          }
        }
      )
      if (res.code === 44) return null
      if (res.code !== 0) {
        throw new Error(`读取 Windows 凭据管理器失败（code=${res.code}）：${res.stderr || '未知错误'}`)
      }
      return res.stdout.toString('utf8')
    }

    if (process.platform === 'darwin') {
      const res = await runProcess('/usr/bin/security', [
        'find-generic-password',
        '-s',
        'gemini',
        '-a',
        account,
        '-w'
      ])
      if (res.code === 44) return null
      if (res.code !== 0) {
        throw new Error(`读取 macOS 钥匙串失败（code=${res.code}）：${res.stderr || '未知错误'}`)
      }
      return res.stdout.toString('utf8').trim()
    }

    const res = await runProcess('secret-tool', ['lookup', 'service', 'gemini', 'username', account])
    if (res.code === 1 && res.stdout.length === 0 && !res.stderr) return null
    if (res.code !== 0) {
      throw new Error(`读取 Linux 密钥环失败（code=${res.code}）：${res.stderr || '请确认已安装 libsecret-tools'}`)
    }
    return res.stdout.toString('utf8')
  }

  const writeSecret = async (slot: AgySlot, payload: string): Promise<void> => {
    const payloadBuf = Buffer.from(payload, 'utf8')
    if (fileMode) {
      writePrivateFileAtomic(resolveAgyFileTokenPath(slot), payload)
      return
    }

    const account = keyringAccountName(slot)
    if (process.platform === 'win32') {
      if (payloadBuf.byteLength > WIN_CRED_MAX_BYTES) {
        throw new Error(`凭据体积（${payloadBuf.byteLength} 字节）超过 Windows 凭据管理器上限（2560 字节）`)
      }
      const helperPath = ensureWinCredHelperScript()
      const psExe = process.env.SystemRoot
        ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : 'powershell.exe'
      const res = await runProcess(
        psExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperPath, '-Action', 'write'],
        {
          stdin: payloadBuf,
          env: {
            ...process.env,
            AGY_CRED_TARGET: winCredTargetName(slot),
            AGY_CRED_USER: account
          }
        }
      )
      if (res.code === 111) {
        throw new Error('凭据体积超过 Windows 凭据管理器上限（2560 字节）')
      }
      if (res.code !== 0) {
        throw new Error(`写入 Windows 凭据管理器失败（code=${res.code}）：${res.stderr || '未知错误'}`)
      }
      return
    }

    if (process.platform === 'darwin') {
      const encoded = `go-keyring-base64:${payloadBuf.toString('base64')}`
      const cmd = `add-generic-password -U -s gemini -a ${account} -w "${encoded}"\n`
      const res = await runProcess('/usr/bin/security', ['-i'], { stdin: cmd })
      if (res.code !== 0) {
        throw new Error(`写入 macOS 钥匙串失败（code=${res.code}）：${res.stderr || '未知错误'}`)
      }
      return
    }

    const res = await runProcess(
      'secret-tool',
      ['store', `--label=gemini:${account}`, 'service', 'gemini', 'username', account],
      { stdin: payloadBuf }
    )
    if (res.code !== 0) {
      throw new Error(`写入 Linux 密钥环失败（code=${res.code}）：${res.stderr || '请确认已安装 libsecret-tools'}`)
    }
  }

  return {
    readSecret,
    writeSecret,
    isUnifiedFlagPresent: () => fs.existsSync(flagPath),
    setUnifiedFlag: (enabled: boolean) => {
      if (enabled) {
        fs.mkdirSync(path.dirname(flagPath), { recursive: true })
        fs.writeFileSync(flagPath, '', { encoding: 'utf8', mode: 0o600 })
      } else {
        fs.rmSync(flagPath, { force: true })
      }
    },
    clearDesktopScope: () => {
      const scopePath = resolveDesktopScopePath()
      if (!scopePath || !fs.existsSync(scopePath)) return null
      try {
        fs.rmSync(scopePath, { force: true })
        return null
      } catch (err) {
        return `Antigravity 桌面端缓存文件清理失败：${err instanceof Error ? err.message : String(err)}`
      }
    }
  }
}

function loadSqliteDatabaseSync():
  | (new (p: string, opts: { readOnly: boolean }) => {
      prepare(sql: string): { all(): Array<Record<string, unknown>> }
      close(): void
    })
  | null {
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule
    if (typeof getBuiltin === 'function') {
      const mod = getBuiltin('node:sqlite') as { DatabaseSync?: unknown } | undefined
      if (mod && typeof mod.DatabaseSync === 'function') {
        return mod.DatabaseSync as ReturnType<typeof loadSqliteDatabaseSync>
      }
    }
  } catch {
    // Fall through to createRequire
  }
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite') as { DatabaseSync?: unknown } | undefined
    if (mod && typeof mod.DatabaseSync === 'function') {
      return mod.DatabaseSync as ReturnType<typeof loadSqliteDatabaseSync>
    }
  } catch {
    // node:sqlite unavailable
  }
  return null
}

export function readCcSwitchAgyLabels(ccSwitchAgyVaultPath: string): Record<string, string> {
  const dbPath = path.join(path.dirname(ccSwitchAgyVaultPath), 'cc-switch.db')
  if (!fs.existsSync(dbPath)) return {}
  const DatabaseSync = loadSqliteDatabaseSync()
  if (!DatabaseSync) return {}
  let db: InstanceType<typeof DatabaseSync> | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db
      .prepare("SELECT name, meta FROM providers WHERE app_type = 'agy' AND category = 'official'")
      .all()
    const labels: Record<string, string> = {}
    for (const row of rows) {
      const name = typeof row.name === 'string' ? row.name.trim() : ''
      const metaRaw = typeof row.meta === 'string' ? row.meta : ''
      if (!name || !metaRaw) continue
      try {
        const meta = JSON.parse(metaRaw) as { authBinding?: { accountId?: unknown } }
        const accountId =
          typeof meta?.authBinding?.accountId === 'string' ? meta.authBinding.accountId.trim() : ''
        if (accountId) {
          labels[accountId] = name
        }
      } catch {
        // Ignore malformed meta JSON
      }
    }
    return labels
  } catch {
    return {}
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close failure
    }
  }
}

function emptyVault(): AgyVaultFile {
  return { version: 1, accounts: {} }
}

function sanitizeVaultAccount(sub: string, raw: Record<string, unknown>): AgyVaultAccount | null {
  const credRaw = raw.credential
  if (!credRaw || typeof credRaw !== 'object' || Array.isArray(credRaw)) return null
  const credObj = credRaw as AgyCredentialPayload
  if (!credObj.token || typeof credObj.token !== 'object' || Array.isArray(credObj.token)) return null
  const cleanSub = (typeof raw.sub === 'string' && raw.sub.trim() ? raw.sub.trim() : sub).trim()
  const email = extractAgyEmail(credObj, typeof raw.email === 'string' ? raw.email : '')
  if (!cleanSub || !email) return null
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : null
  const authAt =
    typeof raw.authenticated_at === 'number' && Number.isFinite(raw.authenticated_at)
      ? raw.authenticated_at
      : null
  return {
    sub: cleanSub,
    email,
    ...(name ? { name } : {}),
    ...(label ? { label } : {}),
    // Intentionally clone credential without copying any last_quota / balance fields
    credential: JSON.parse(JSON.stringify(credObj)) as AgyCredentialPayload,
    ...(authAt !== null ? { authenticated_at: authAt } : {}),
    requires_reauth: raw.requires_reauth === true
  }
}

export function readAgyVault(vaultPath: string): { vault: AgyVaultFile; exists: boolean; error: string | null } {
  if (!fs.existsSync(vaultPath)) {
    return { vault: emptyVault(), exists: false, error: null }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(vaultPath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { vault: emptyVault(), exists: true, error: 'Antigravity 账号库文件格式无效' }
    }
    const obj = parsed as { version?: unknown; accounts?: unknown; removedSubs?: unknown }
    const accounts: Record<string, AgyVaultAccount> = {}
    if (obj.accounts && typeof obj.accounts === 'object' && !Array.isArray(obj.accounts)) {
      for (const [key, val] of Object.entries(obj.accounts as Record<string, unknown>)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue
        const clean = sanitizeVaultAccount(key, val as Record<string, unknown>)
        if (clean) {
          accounts[clean.sub] = clean
        }
      }
    }
    const removedSubs = Array.isArray(obj.removedSubs)
      ? [...new Set(obj.removedSubs.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))]
      : undefined
    return {
      vault: {
        version: 1,
        accounts,
        ...(removedSubs && removedSubs.length > 0 ? { removedSubs } : {})
      },
      exists: true,
      error: null
    }
  } catch (err) {
    return {
      vault: emptyVault(),
      exists: true,
      error: `读取 Antigravity 账号库失败：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

export function writeAgyVaultAtomic(vaultPath: string, vault: AgyVaultFile): void {
  const clean: AgyVaultFile = {
    version: 1,
    accounts: vault.accounts,
    ...(vault.removedSubs && vault.removedSubs.length > 0
      ? { removedSubs: [...new Set(vault.removedSubs)] }
      : {})
  }
  writePrivateFileAtomic(vaultPath, JSON.stringify(clean, null, 2))
}

function findAccountKeyByEmail(accounts: Record<string, AgyVaultAccount>, email: string): string | null {
  const norm = normalizeEmail(email)
  if (!norm) return null
  for (const [key, acc] of Object.entries(accounts)) {
    if (normalizeEmail(acc.email) === norm) return key
  }
  return null
}

function isPlaceholderLabel(label: string | null | undefined, acc: AgyVaultAccount): boolean {
  const clean = (label ?? '').trim()
  if (!clean) return true
  const norm = clean.toLowerCase()
  return (
    norm === normalizeEmail(acc.email) ||
    (Boolean(acc.name) && clean === acc.name?.trim())
  )
}

export function getAgyDisplayLabel(acc: AgyVaultAccount): string {
  const emailNorm = normalizeEmail(acc.email)
  const label = acc.label?.trim()
  if (label && normalizeEmail(label) !== emailNorm) return label
  const name = acc.name?.trim()
  if (name && normalizeEmail(name) !== emailNorm) return name
  const local = acc.email.split('@')[0]?.trim()
  return local || 'Antigravity 账号'
}

export async function readLiveAgyAuth(
  adapter: AgyKeyringAdapter,
  env: NodeJS.ProcessEnv = process.env
): Promise<LiveAgyAuthResult> {
  const slot: AgySlot =
    isUnifiedLoginEnabled(env) && adapter.isUnifiedFlagPresent() ? 'unified' : 'legacy'
  try {
    const raw = await adapter.readSecret(slot)
    if (raw === null || !raw.trim()) {
      return { slot, credential: null, email: null, raw: null, error: null }
    }
    const credential = parseAgyCredential(raw)
    if (!credential) {
      return { slot, credential: null, email: null, raw, error: '当前 Antigravity 登录凭据格式无法解析' }
    }
    const email = extractAgyEmail(credential) || null
    return { slot, credential, email, raw, error: null }
  } catch (err) {
    return {
      slot,
      credential: null,
      email: null,
      raw: null,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function syncAgyVaultFreshness(opts: {
  vaultPath: string
  ccSwitchAgyVaultPath: string
  adapter: AgyKeyringAdapter
}): Promise<AgySyncResult> {
  const existing = readAgyVault(opts.vaultPath)
  const seeded = !existing.exists
  const vault: AgyVaultFile = existing.vault
  const removedSet = new Set(vault.removedSubs ?? [])
  let added = 0
  let updated = 0
  let labelsUpdated = 0
  let dirty = seeded

  const labels = readCcSwitchAgyLabels(opts.ccSwitchAgyVaultPath)
  if (fs.existsSync(opts.ccSwitchAgyVaultPath)) {
    const ccRes = readAgyVault(opts.ccSwitchAgyVaultPath)
    for (const ccAcc of Object.values(ccRes.vault.accounts)) {
      if (!seeded && removedSet.has(ccAcc.sub)) continue
      const customLabel = labels[ccAcc.sub] ?? ccAcc.label ?? null
      const matchKey = vault.accounts[ccAcc.sub]
        ? ccAcc.sub
        : findAccountKeyByEmail(vault.accounts, ccAcc.email)
      if (!matchKey) {
        vault.accounts[ccAcc.sub] = {
          ...ccAcc,
          ...(customLabel ? { label: customLabel } : {})
        }
        added += 1
        dirty = true
        continue
      }
      const cur = vault.accounts[matchKey]
      if (isAgyCredentialNewer(ccAcc.credential, cur.credential, ccAcc.authenticated_at, cur.authenticated_at)) {
        cur.credential = JSON.parse(JSON.stringify(ccAcc.credential)) as AgyCredentialPayload
        if (typeof ccAcc.authenticated_at === 'number') cur.authenticated_at = ccAcc.authenticated_at
        if (ccAcc.requires_reauth === false) cur.requires_reauth = false
        updated += 1
        dirty = true
      }
      if (!cur.name && ccAcc.name) {
        cur.name = ccAcc.name
        dirty = true
      }
      if (customLabel && isPlaceholderLabel(cur.label, cur) && cur.label !== customLabel) {
        cur.label = customLabel
        labelsUpdated += 1
        dirty = true
      }
    }
  }

  const live = await readLiveAgyAuth(opts.adapter)
  if (live.credential && live.email && hasRefreshToken(live.credential)) {
    const matchKey = findAccountKeyByEmail(vault.accounts, live.email)
    if (matchKey) {
      const cur = vault.accounts[matchKey]
      if (isAgyCredentialNewer(live.credential, cur.credential, null, cur.authenticated_at)) {
        cur.credential = JSON.parse(JSON.stringify(live.credential)) as AgyCredentialPayload
        cur.requires_reauth = false
        updated += 1
        dirty = true
      } else if (cur.requires_reauth) {
        cur.requires_reauth = false
        dirty = true
      }
    } else if (seeded) {
      const sub = `email:${normalizeEmail(live.email)}`
      vault.accounts[sub] = {
        sub,
        email: live.email,
        credential: JSON.parse(JSON.stringify(live.credential)) as AgyCredentialPayload,
        authenticated_at: Math.floor(Date.now() / 1000),
        requires_reauth: false
      }
      added += 1
      dirty = true
    }
  }

  if (dirty) {
    writeAgyVaultAtomic(opts.vaultPath, vault)
  }

  return {
    seeded,
    added,
    updated,
    labelsUpdated,
    total: Object.keys(vault.accounts).length
  }
}

export function importFromCcSwitchAgy(opts: {
  vaultPath: string
  ccSwitchAgyVaultPath: string
}): AgyImportResult {
  if (!fs.existsSync(opts.ccSwitchAgyVaultPath)) {
    throw new Error(`未找到 CC Switch Antigravity 账号库：${opts.ccSwitchAgyVaultPath}`)
  }
  const ccRes = readAgyVault(opts.ccSwitchAgyVaultPath)
  if (ccRes.error) {
    throw new Error(ccRes.error)
  }
  const labels = readCcSwitchAgyLabels(opts.ccSwitchAgyVaultPath)
  const { vault } = readAgyVault(opts.vaultPath)
  const removedSet = new Set(vault.removedSubs ?? [])
  let imported = 0
  let updated = 0

  for (const ccAcc of Object.values(ccRes.vault.accounts)) {
    removedSet.delete(ccAcc.sub)
    const customLabel = labels[ccAcc.sub] ?? ccAcc.label ?? null
    const matchKey = vault.accounts[ccAcc.sub]
      ? ccAcc.sub
      : findAccountKeyByEmail(vault.accounts, ccAcc.email)
    if (!matchKey) {
      vault.accounts[ccAcc.sub] = {
        ...ccAcc,
        ...(customLabel ? { label: customLabel } : {})
      }
      imported += 1
      continue
    }
    const cur = vault.accounts[matchKey]
    let changed = false
    if (isAgyCredentialNewer(ccAcc.credential, cur.credential, ccAcc.authenticated_at, cur.authenticated_at)) {
      cur.credential = JSON.parse(JSON.stringify(ccAcc.credential)) as AgyCredentialPayload
      if (typeof ccAcc.authenticated_at === 'number') cur.authenticated_at = ccAcc.authenticated_at
      if (ccAcc.requires_reauth === false) cur.requires_reauth = false
      changed = true
    }
    if (!cur.name && ccAcc.name) {
      cur.name = ccAcc.name
      changed = true
    }
    if (customLabel && cur.label !== customLabel) {
      cur.label = customLabel
      changed = true
    }
    if (changed) updated += 1
  }

  vault.removedSubs = [...removedSet]
  writeAgyVaultAtomic(opts.vaultPath, vault)
  return {
    imported,
    updated,
    total: Object.keys(vault.accounts).length
  }
}

export async function importCurrentAgyAccount(opts: {
  vaultPath: string
  adapter: AgyKeyringAdapter
}): Promise<AgyVaultAccount> {
  const live = await readLiveAgyAuth(opts.adapter)
  if (live.error) throw new Error(live.error)
  if (!live.credential || !live.email) {
    throw new Error('当前系统凭据库未检测到 Antigravity 登录账号')
  }
  if (!hasRefreshToken(live.credential)) {
    throw new Error('当前登录凭据缺少 refresh_token，无法保存供后续切号使用')
  }

  const { vault } = readAgyVault(opts.vaultPath)
  const removedSet = new Set(vault.removedSubs ?? [])
  const matchKey = findAccountKeyByEmail(vault.accounts, live.email)
  let saved: AgyVaultAccount

  if (matchKey) {
    const cur = vault.accounts[matchKey]
    removedSet.delete(cur.sub)
    cur.credential = JSON.parse(JSON.stringify(live.credential)) as AgyCredentialPayload
    cur.email = live.email
    cur.authenticated_at = Math.floor(Date.now() / 1000)
    cur.requires_reauth = false
    saved = cur
  } else {
    const sub = `email:${normalizeEmail(live.email)}`
    removedSet.delete(sub)
    saved = {
      sub,
      email: live.email,
      credential: JSON.parse(JSON.stringify(live.credential)) as AgyCredentialPayload,
      authenticated_at: Math.floor(Date.now() / 1000),
      requires_reauth: false
    }
    vault.accounts[sub] = saved
  }

  vault.removedSubs = [...removedSet]
  writeAgyVaultAtomic(opts.vaultPath, vault)
  return saved
}

export async function switchAgyAccount(
  targetId: string,
  opts: { vaultPath: string; adapter: AgyKeyringAdapter }
): Promise<AgySwitchResult> {
  const { vault, error } = readAgyVault(opts.vaultPath)
  if (error) throw new Error(error)

  const target =
    vault.accounts[targetId] ??
    (() => {
      const k = findAccountKeyByEmail(vault.accounts, targetId)
      return k ? vault.accounts[k] : undefined
    })()
  if (!target) {
    throw new Error(`未在 Antigravity 账号库中找到账号：${targetId}`)
  }
  if (target.requires_reauth) {
    throw new Error(`账号 ${getAgyDisplayLabel(target)} 登录已失效，请重新登录后再导入`)
  }
  if (!hasRefreshToken(target.credential)) {
    throw new Error(`账号 ${getAgyDisplayLabel(target)} 缺少 refresh_token，无法切换`)
  }

  // Snapshot live refreshed token back to vault before overwriting
  let vaultDirty = false
  const live = await readLiveAgyAuth(opts.adapter)
  if (live.credential && live.email && hasRefreshToken(live.credential)) {
    const liveKey = findAccountKeyByEmail(vault.accounts, live.email)
    if (liveKey) {
      const liveAcc = vault.accounts[liveKey]
      if (isAgyCredentialNewer(live.credential, liveAcc.credential, null, liveAcc.authenticated_at)) {
        liveAcc.credential = JSON.parse(JSON.stringify(live.credential)) as AgyCredentialPayload
        liveAcc.requires_reauth = false
        vaultDirty = true
      }
    }
  }

  const targetEmailNorm = normalizeEmail(target.email)
  const liveEmailNorm = normalizeEmail(live.email)
  const sameAccount = Boolean(live.credential && liveEmailNorm && liveEmailNorm === targetEmailNorm)
  const liveRefresh = live.credential?.token?.refresh_token?.trim()
  const targetRefresh = target.credential.token?.refresh_token?.trim()
  if (
    sameAccount &&
    live.credential &&
    (liveRefresh === targetRefresh || !isAgyCredentialNewer(target.credential, live.credential))
  ) {
    if (vaultDirty) writeAgyVaultAtomic(opts.vaultPath, vault)
    return { switched: false, alreadyActive: true, account: target }
  }

  if (vaultDirty) {
    writeAgyVaultAtomic(opts.vaultPath, vault)
  }

  const targetSlot: AgySlot = target.credential.unified === true ? 'unified' : 'legacy'
  const serialized = JSON.stringify(target.credential)
  if (process.platform === 'win32' && Buffer.byteLength(serialized, 'utf8') > WIN_CRED_MAX_BYTES) {
    throw new Error(`账号 ${getAgyDisplayLabel(target)} 凭据体积超过 Windows 凭据管理器上限（2560 字节），未执行切换`)
  }

  await opts.adapter.writeSecret(targetSlot, serialized)
  opts.adapter.setUnifiedFlag(targetSlot === 'unified')
  const scopeWarning = opts.adapter.clearDesktopScope()

  // Read-back verification
  const verifiedRaw = await opts.adapter.readSecret(targetSlot)
  const verifiedCred = verifiedRaw ? parseAgyCredential(verifiedRaw) : null
  const verifiedEmail = normalizeEmail(extractAgyEmail(verifiedCred))
  const verifiedRefresh = verifiedCred?.token?.refresh_token?.trim()
  if (!verifiedCred || verifiedEmail !== targetEmailNorm || verifiedRefresh !== targetRefresh) {
    throw new Error('已写入系统凭据库，但回读校验未通过，请在切换后确认 Antigravity 登录态')
  }

  return { switched: true, alreadyActive: false, account: target, scopeWarning }
}

export function removeAgyAccount(
  targetId: string,
  opts: { vaultPath: string }
): AgyRemoveResult {
  const { vault, error } = readAgyVault(opts.vaultPath)
  if (error) throw new Error(error)
  const key = vault.accounts[targetId] ? targetId : findAccountKeyByEmail(vault.accounts, targetId)
  if (!key) {
    throw new Error(`未找到可移除的 Antigravity 账号：${targetId}`)
  }
  const target = vault.accounts[key]
  const label = getAgyDisplayLabel(target)
  const email = target.email
  delete vault.accounts[key]
  const removedSet = new Set(vault.removedSubs ?? [])
  removedSet.add(key)
  vault.removedSubs = [...removedSet]
  writeAgyVaultAtomic(opts.vaultPath, vault)
  return { sub: key, email, label }
}

const MAX_READINGS_BYTES = 2 * 1024 * 1024
const ORCA_CLI_TIMEOUT_MS = 8_000
const DEPLETED_USED_PERCENT_THRESHOLD = 95

function isUsedPercentDepleted(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= DEPLETED_USED_PERCENT_THRESHOLD
}

function toRemainingPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.round(Math.min(100, Math.max(0, 100 - value)))
}

function toPositiveEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  return null
}

function toPositiveEpochMsFromSec(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value * 1000
  }
  return null
}

function hasAnyQuotaSignal(reading: {
  geminiWeeklyAt: number | null
  gemini5hAt: number | null
  thirdPartyWeeklyAt: number | null
  thirdParty5hAt: number | null
  geminiWeeklyDepleted: boolean
  gemini5hDepleted: boolean
  thirdPartyWeeklyDepleted: boolean
  thirdParty5hDepleted: boolean
  geminiWeeklyRemainingPct: number | null
  gemini5hRemainingPct: number | null
  thirdPartyWeeklyRemainingPct: number | null
  thirdParty5hRemainingPct: number | null
}): boolean {
  return (
    reading.geminiWeeklyAt !== null ||
    reading.gemini5hAt !== null ||
    reading.thirdPartyWeeklyAt !== null ||
    reading.thirdParty5hAt !== null ||
    reading.geminiWeeklyDepleted ||
    reading.gemini5hDepleted ||
    reading.thirdPartyWeeklyDepleted ||
    reading.thirdParty5hDepleted ||
    reading.geminiWeeklyRemainingPct !== null ||
    reading.gemini5hRemainingPct !== null ||
    reading.thirdPartyWeeklyRemainingPct !== null ||
    reading.thirdParty5hRemainingPct !== null
  )
}

export function resolveOrcaUsageReadingsPath(
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(appData, 'orca', 'orca-usage-readings.json')
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'orca', 'orca-usage-readings.json')
  }
  const xdg = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config')
  return path.join(xdg, 'orca', 'orca-usage-readings.json')
}

export function parseOrcaAccountListQuota(stdout: string): OrcaAgyQuotaReading | null {
  try {
    const parsed = JSON.parse(stdout) as {
      ok?: unknown
      result?: {
        rateLimits?: {
          antigravity?: {
            status?: unknown
            updatedAt?: unknown
            session?: { usedPercent?: unknown; resetsAt?: unknown } | null
            weekly?: { usedPercent?: unknown; resetsAt?: unknown } | null
            buckets?: Array<{ id?: unknown; usedPercent?: unknown; resetsAt?: unknown }> | null
          } | null
        } | null
      } | null
    }
    if (parsed?.ok !== true) return null
    const ag = parsed.result?.rateLimits?.antigravity
    if (!ag || ag.status !== 'ok') return null
    const updatedAt = toPositiveEpochMs(ag.updatedAt)
    if (updatedAt === null) return null

    const byBucketId = new Map<string, { resetsAt: number | null; usedPercent: unknown }>()
    if (Array.isArray(ag.buckets)) {
      for (const b of ag.buckets) {
        if (b && typeof b.id === 'string') {
          byBucketId.set(b.id, {
            resetsAt: toPositiveEpochMs(b.resetsAt),
            usedPercent: b.usedPercent
          })
        }
      }
    }

    const gwBucket = byBucketId.get('gemini-weekly')
    const g5Bucket = byBucketId.get('gemini-5h')
    const twBucket = byBucketId.get('3p-weekly')
    const t5Bucket = byBucketId.get('3p-5h')
    const gwUsed = gwBucket?.usedPercent ?? ag.weekly?.usedPercent
    const g5Used = g5Bucket?.usedPercent ?? ag.session?.usedPercent
    const twUsed = twBucket?.usedPercent
    const t5Used = t5Bucket?.usedPercent

    const reading: OrcaAgyQuotaReading = {
      geminiWeeklyAt: gwBucket?.resetsAt ?? toPositiveEpochMs(ag.weekly?.resetsAt),
      gemini5hAt: g5Bucket?.resetsAt ?? toPositiveEpochMs(ag.session?.resetsAt),
      thirdPartyWeeklyAt: twBucket?.resetsAt ?? null,
      thirdParty5hAt: t5Bucket?.resetsAt ?? null,
      geminiWeeklyDepleted: isUsedPercentDepleted(gwUsed),
      gemini5hDepleted: isUsedPercentDepleted(g5Used),
      thirdPartyWeeklyDepleted: isUsedPercentDepleted(twUsed),
      thirdParty5hDepleted: isUsedPercentDepleted(t5Used),
      geminiWeeklyRemainingPct: toRemainingPercent(gwUsed),
      gemini5hRemainingPct: toRemainingPercent(g5Used),
      thirdPartyWeeklyRemainingPct: toRemainingPercent(twUsed),
      thirdParty5hRemainingPct: toRemainingPercent(t5Used),
      updatedAt,
      source: 'orca-live'
    }
    return hasAnyQuotaSignal(reading) ? reading : null
  } catch {
    return null
  }
}

export function readOrcaUsageReadingsFile(filePath: string): OrcaAgyQuotaReading | null {
  try {
    if (!fs.existsSync(filePath)) return null
    const st = fs.statSync(filePath)
    if (!st.isFile() || st.size > MAX_READINGS_BYTES) return null
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      series?: Record<string, { points?: unknown }>
    }
    const series = parsed?.series
    if (!series || typeof series !== 'object' || Array.isArray(series)) return null

    const readLast = (
      suffix: string
    ): {
      sampledAtMs: number
      depleted: boolean
      remainingPct: number | null
      resetsAtMs: number | null
    } | null => {
      const entry = series[`local|antigravity|default|${suffix}`]
      const points = entry?.points
      if (!Array.isArray(points) || points.length === 0) return null
      const last = points[points.length - 1]
      if (!Array.isArray(last) || last.length < 3) return null
      const sampledAtMs = toPositiveEpochMsFromSec(last[0])
      if (sampledAtMs === null) return null
      return {
        sampledAtMs,
        depleted: isUsedPercentDepleted(last[1]),
        remainingPct: toRemainingPercent(last[1]),
        resetsAtMs: toPositiveEpochMsFromSec(last[2])
      }
    }

    const gw = readLast('gemini-weekly')
    const g5 = readLast('gemini-5h')
    const tw = readLast('3p-weekly')
    const t5 = readLast('3p-5h')
    const updatedAt = Math.max(gw?.sampledAtMs ?? 0, g5?.sampledAtMs ?? 0, tw?.sampledAtMs ?? 0, t5?.sampledAtMs ?? 0)
    if (updatedAt <= 0) return null

    const reading: OrcaAgyQuotaReading = {
      geminiWeeklyAt: gw?.resetsAtMs ?? null,
      gemini5hAt: g5?.resetsAtMs ?? null,
      thirdPartyWeeklyAt: tw?.resetsAtMs ?? null,
      thirdParty5hAt: t5?.resetsAtMs ?? null,
      geminiWeeklyDepleted: gw?.depleted ?? false,
      gemini5hDepleted: g5?.depleted ?? false,
      thirdPartyWeeklyDepleted: tw?.depleted ?? false,
      thirdParty5hDepleted: t5?.depleted ?? false,
      geminiWeeklyRemainingPct: gw?.remainingPct ?? null,
      gemini5hRemainingPct: g5?.remainingPct ?? null,
      thirdPartyWeeklyRemainingPct: tw?.remainingPct ?? null,
      thirdParty5hRemainingPct: t5?.remainingPct ?? null,
      updatedAt,
      source: 'orca-readings'
    }
    return hasAnyQuotaSignal(reading) ? reading : null
  } catch {
    return null
  }
}

export function resolveOrcaCliPath(opts: {
  execPath?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  existsSync?: (p: string) => boolean
} = {}): string {
  const execPath = opts.execPath ?? process.execPath
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const exists = opts.existsSync ?? fs.existsSync
  const pathMod = platform === 'win32' ? path.win32 : path.posix

  const override = env.ORCA_CLI_PATH?.trim()
  if (override && exists(override)) {
    return override
  }

  if (platform === 'win32') {
    const candidates: string[] = [
      pathMod.join(pathMod.dirname(execPath), 'resources', 'bin', 'orca.exe'),
      pathMod.join(
        env.LOCALAPPDATA?.trim() || pathMod.join(os.homedir(), 'AppData', 'Local'),
        'Programs',
        'orca',
        'resources',
        'bin',
        'orca.exe'
      )
    ]
    for (const c of candidates) {
      if (exists(c)) return c
    }
    const rawPath = env.PATH ?? env.Path ?? ''
    for (const dir of rawPath.split(';').map((s) => s.trim()).filter(Boolean)) {
      const siblingCli = pathMod.join(dir, 'resources', 'bin', 'orca.exe')
      if (exists(siblingCli)) continue
      const candidate = pathMod.join(dir, 'orca.exe')
      if (exists(candidate)) return candidate
    }
    return 'orca'
  }

  if (platform === 'darwin') {
    const marker = '.app/Contents/'
    const idx = execPath.indexOf(marker)
    const candidates: string[] = []
    if (idx !== -1) {
      candidates.push(pathMod.join(execPath.slice(0, idx + '.app/Contents'.length), 'Resources', 'bin', 'orca'))
    }
    candidates.push(
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca'
    )
    for (const c of candidates) {
      if (exists(c)) return c
    }
    return 'orca'
  }

  const linuxCandidate = pathMod.join(pathMod.dirname(execPath), 'resources', 'bin', 'orca')
  if (exists(linuxCandidate)) return linuxCandidate
  return 'orca'
}

export function createDefaultOrcaQuotaReader(readingsFilePath?: string): OrcaQuotaReader {
  const resolvedReadingsPath = readingsFilePath ?? resolveOrcaUsageReadingsPath()
  return async () => {
    try {
      const orcaCli = resolveOrcaCliPath()
      const res = await runProcess(orcaCli, ['account', 'list', '--json'], {
        timeoutMs: ORCA_CLI_TIMEOUT_MS
      })
      if (res.code === 0 && res.stdout.length > 0) {
        const parsed = parseOrcaAccountListQuota(res.stdout.toString('utf8'))
        if (parsed) return parsed
      }
    } catch {
      // Fallback to local readings file when orca CLI is unavailable
    }
    return readOrcaUsageReadingsFile(resolvedReadingsPath)
  }
}

export function shouldAcceptQuotaReadingForAccount(opts: {
  reading: OrcaAgyQuotaReading
  activeEmail: string
  lastSwitch: AgyLastSwitchMeta | null
  existingResetsByEmail: Record<string, AgyQuotaResets>
}): boolean {
  const activeNorm = normalizeEmail(opts.activeEmail)
  if (!activeNorm || !Number.isFinite(opts.reading.updatedAt) || opts.reading.updatedAt <= 0) {
    return false
  }
  if (
    opts.lastSwitch &&
    normalizeEmail(opts.lastSwitch.email) === activeNorm &&
    opts.reading.updatedAt <= opts.lastSwitch.switchedAt
  ) {
    return false
  }
  for (const [emailKey, rec] of Object.entries(opts.existingResetsByEmail)) {
    if (normalizeEmail(emailKey) !== activeNorm && rec && rec.recordedAt === opts.reading.updatedAt) {
      return false
    }
  }
  return true
}
