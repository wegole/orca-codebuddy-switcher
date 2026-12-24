import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { fixAntigravityHookIssues, scanAntigravityHooks } from './hook-doctor'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('detects and fixes PreToolUse bare decision:ask deadlock while preserving deny and reasoned ask', () => {
  const dir = makeTempDir('orca-hook-deadlock-')
  try {
    const geminiDir = path.join(dir, 'gemini-config')
    fs.mkdirSync(geminiDir, { recursive: true })
    fs.writeFileSync(path.join(geminiDir, 'hooks.json'), '{}\n', 'utf8')

    const ws = path.join(dir, 'demo-workspace')
    const agentsHooks = path.join(ws, '.agents', 'hooks')
    const claudeHooks = path.join(ws, '.claude', 'hooks')
    fs.mkdirSync(agentsHooks, { recursive: true })
    fs.mkdirSync(claudeHooks, { recursive: true })

    fs.writeFileSync(
      path.join(ws, '.agents', 'hooks.json'),
      JSON.stringify({
        demo: {
          PreToolUse: [
            { matcher: '*', hooks: [{ type: 'command', command: 'py -3 hooks/protect_raw.py' }] },
            { matcher: '*', hooks: [{ type: 'command', command: 'py -3 hooks/require_outline.py' }] }
          ]
        }
      }),
      'utf8'
    )

    const protectSrc = [
      'import json, sys',
      'def done():',
      '    sys.stdout.write(\'{"decision":"ask"}\\n\')',
      '    sys.exit(0)',
      'def block(msg):',
      '    sys.stdout.write(json.dumps({"decision": "deny", "reason": msg}) + "\\n")',
      '    sys.exit(0)',
      ''
    ].join('\n')
    const outlineSrc = [
      'def done():',
      '    out_json({"decision": "ask"})',
      'def remind(msg):',
      '    out_json({"decision": "ask", "reason": msg})',
      ''
    ].join('\n')

    const protectAgent = path.join(agentsHooks, 'protect_raw.py')
    const protectClaude = path.join(claudeHooks, 'protect_raw.py')
    const outlineAgent = path.join(agentsHooks, 'require_outline.py')
    fs.writeFileSync(protectAgent, protectSrc, 'utf8')
    fs.writeFileSync(protectClaude, protectSrc, 'utf8')
    fs.writeFileSync(outlineAgent, outlineSrc, 'utf8')

    const report = scanAntigravityHooks({
      geminiConfigDir: geminiDir,
      workspacePaths: [ws],
      agySessionsDir: null
    })
    assert.equal(report.errorCount, 2)
    assert.equal(report.fixableCount, 2)
    const protectIssue = report.issues.find((i) => i.filePath === protectAgent)
    assert.ok(protectIssue)
    assert.equal(protectIssue?.code, 'pretooluse-ask-deadlock')
    assert.deepEqual(protectIssue?.relatedFiles, [protectClaude])

    const fixRes = fixAntigravityHookIssues(report, { now: new Date('2026-12-22T12:00:00Z') })
    assert.equal(fixRes.fixedCount, 2)
    assert.equal(fixRes.errors.length, 0)
    assert.equal(fixRes.backups.length, 3)
    for (const bp of fixRes.backups) {
      assert.equal(fs.existsSync(bp), true)
    }

    const updatedProtect = fs.readFileSync(protectAgent, 'utf8')
    const updatedClaude = fs.readFileSync(protectClaude, 'utf8')
    const updatedOutline = fs.readFileSync(outlineAgent, 'utf8')
    assert.ok(updatedProtect.includes('{"decision":"allow"}'))
    assert.ok(updatedProtect.includes('"decision": "deny"'))
    assert.ok(updatedClaude.includes('{"decision":"allow"}'))
    assert.ok(updatedOutline.includes('{"decision": "allow"}'))
    assert.ok(updatedOutline.includes('{"decision": "ask", "reason": msg}'))

    const recheck = scanAntigravityHooks({
      geminiConfigDir: geminiDir,
      workspacePaths: [ws],
      agySessionsDir: null
    })
    assert.equal(recheck.issues.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('detects and fixes legacy broken global hooks.json with unescaped cmd.exe', () => {
  const dir = makeTempDir('orca-hook-global-invalid-')
  try {
    const geminiDir = path.join(dir, 'gemini-config')
    fs.mkdirSync(geminiDir, { recursive: true })
    const hooksPath = path.join(geminiDir, 'hooks.json')
    fs.writeFileSync(
      hooksPath,
      '{\n  "orca-status": {\n    "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "C:\\Windows\\System32\\cmd.exe" }] }]\n  }\n}\n',
      'utf8'
    )

    const report = scanAntigravityHooks({ geminiConfigDir: geminiDir, workspacePaths: [], agySessionsDir: null })
    assert.equal(report.errorCount, 1)
    assert.equal(report.issues[0].code, 'global-hooks-invalid-json')
    assert.equal(report.issues[0].fixable, true)

    const fixRes = fixAntigravityHookIssues(report)
    assert.equal(fixRes.fixedCount, 1)
    assert.equal(fixRes.backups.length, 1)
    assert.equal(JSON.parse(fs.readFileSync(hooksPath, 'utf8')) instanceof Object, true)
    assert.deepEqual(JSON.parse(fs.readFileSync(hooksPath, 'utf8')), {})

    const recheck = scanAntigravityHooks({ geminiConfigDir: geminiDir, workspacePaths: [], agySessionsDir: null })
    assert.equal(recheck.issues.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('detects and fixes valid global hooks.json with bare cmd.exe handler', () => {
  const dir = makeTempDir('orca-hook-global-bare-')
  try {
    const geminiDir = path.join(dir, 'gemini-config')
    fs.mkdirSync(geminiDir, { recursive: true })
    const hooksPath = path.join(geminiDir, 'hooks.json')
    fs.writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          'orca-status': {
            PreInvocation: [{ type: 'command', command: 'C:\\Windows\\System32\\cmd.exe', timeout: 10 }]
          },
          other: {
            enabled: true,
            PreInvocation: [{ type: 'command', command: 'echo ok' }]
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const report = scanAntigravityHooks({ geminiConfigDir: geminiDir, workspacePaths: [], agySessionsDir: null })
    assert.equal(report.errorCount, 1)
    assert.equal(report.issues[0].code, 'global-hooks-bare-cmd')
    assert.equal(report.issues[0].fixable, true)

    const fixRes = fixAntigravityHookIssues(report)
    assert.equal(fixRes.fixedCount, 1)
    const updated = JSON.parse(fs.readFileSync(hooksPath, 'utf8')) as Record<string, unknown>
    assert.equal('orca-status' in updated, false)
    assert.ok('other' in updated)

    const recheck = scanAntigravityHooks({ geminiConfigDir: geminiDir, workspacePaths: [], agySessionsDir: null })
    assert.equal(recheck.issues.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('inspects PreInvocation bat -> py chain, deduplicates shared script, and fixes encoding/ephemeralMessage', () => {
  const dir = makeTempDir('orca-hook-preinv-')
  try {
    const sharedDir = path.join(dir, 'shared-hooks')
    fs.mkdirSync(sharedDir, { recursive: true })
    const sharedPy = path.join(sharedDir, 'pre_inv.py')
    fs.writeFileSync(
      sharedPy,
      [
        'import json, sys',
        'def main():',
        '    raw_in = sys.stdin.read().strip()',
        '    out = {',
        '        "injectSteps": [',
        '            {',
        '                "ephemeralMessage": f"<ctx>{raw_in}</ctx>"',
        '            }',
        '        ]',
        '    }',
        '    print(json.dumps(out))',
        ''
      ].join('\n'),
      'utf8'
    )

    const ws1 = path.join(dir, 'ws1')
    const ws2 = path.join(dir, 'ws2')
    for (const ws of [ws1, ws2]) {
      const agentsDir = path.join(ws, '.agents')
      fs.mkdirSync(agentsDir, { recursive: true })
      fs.writeFileSync(
        path.join(agentsDir, 'run_pre.bat'),
        `@echo off\r\npython "${sharedPy}"\r\n`,
        'utf8'
      )
      fs.writeFileSync(
        path.join(agentsDir, 'hooks.json'),
        JSON.stringify({
          router: { PreInvocation: [{ type: 'command', command: 'run_pre.bat' }] }
        }),
        'utf8'
      )
    }

    const report = scanAntigravityHooks({
      geminiConfigDir: path.join(dir, 'no-global'),
      workspacePaths: [ws1, ws2],
      agySessionsDir: null
    })
    assert.equal(report.errorCount, 0)
    assert.equal(report.warningCount, 3)
    const codes = report.issues.map((i) => i.code).sort()
    assert.deepEqual(codes, [
      'preinvocation-deprecated-ephemeral',
      'preinvocation-missing-guard',
      'preinvocation-stdin-encoding'
    ])

    const fixRes = fixAntigravityHookIssues(report)
    assert.equal(fixRes.fixedCount, 2)
    assert.equal(fixRes.backups.length, 1)
    const updated = fs.readFileSync(sharedPy, 'utf8')
    assert.ok(updated.includes('sys.stdin.buffer.read().decode("utf-8-sig", "replace")'))
    assert.ok(updated.includes('sys.stdout.reconfigure(encoding="utf-8")'))
    assert.ok(updated.includes('"systemMessage": {"systemMessage": f"<ctx>{raw_in}</ctx>"}'))

    const recheck = scanAntigravityHooks({
      geminiConfigDir: path.join(dir, 'no-global'),
      workspacePaths: [ws1, ws2],
      agySessionsDir: null
    })
    assert.deepEqual(
      recheck.issues.map((i) => i.code),
      ['preinvocation-missing-guard']
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('ignores stale acp-server hook parse errors once file is valid, and reports still-broken files', () => {
  const dir = makeTempDir('orca-hook-logs-')
  try {
    const fixedPath = path.join(dir, 'fixed-hooks.json')
    const brokenPath = path.join(dir, 'broken-hooks.json')
    fs.writeFileSync(fixedPath, '{}\n', 'utf8')
    fs.writeFileSync(brokenPath, '{invalid\n', 'utf8')

    const sessionsDir = path.join(dir, 'agy-sessions')
    const logDir = path.join(sessionsDir, 'session-a', 'log')
    fs.mkdirSync(logDir, { recursive: true })
    fs.writeFileSync(
      path.join(logDir, 'acp-server-20261222_120000-1.log'),
      [
        `W1222 12:00:01.000 1 hooks.go:397] Failed to parse hooks file ${fixedPath}: invalid escape`,
        `W1222 12:00:02.000 2 hooks.go:397] Failed to parse hooks file ${brokenPath}: invalid char`
      ].join('\n'),
      'utf8'
    )

    const report = scanAntigravityHooks({
      geminiConfigDir: path.join(dir, 'no-global'),
      workspacePaths: [],
      agySessionsDir: sessionsDir
    })
    assert.equal(report.issues.length, 1)
    assert.equal(report.issues[0].code, 'acp-log-hook-parse-errors')
    assert.equal(report.issues[0].filePath, path.resolve(brokenPath))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
