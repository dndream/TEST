'use strict';

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const DOC_GUARD = path.join(REPO_ROOT, 'hooks', 'doc-guard.js');
const PRE_COMPACT = path.join(REPO_ROOT, 'hooks', 'pre-compact-guard.js');
const READ_GUARD = path.join(REPO_ROOT, 'hooks', 'read-before-edit.js');
const {
  getSessionStatePath,
  withLockedState
} = require('../lib/state-store');

function runHookSync(script, args, payload, envOverrides = {}, cwd = REPO_ROOT) {
  const env = { ...process.env, ...envOverrides };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
  }
  return spawnSync(process.execPath, [script, ...args], {
    input: payload === undefined ? '' : JSON.stringify(payload),
    encoding: 'utf8',
    env,
    cwd
  });
}

function runHookAsync(script, args, payload, envOverrides = {}, cwd = REPO_ROOT) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...envOverrides };
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
    }
    const child = spawn(process.execPath, [script, ...args], { env, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    if (payload !== undefined) {
      child.stdin.write(JSON.stringify(payload));
    }
    child.stdin.end();
  });
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-guard-v201-test-'));
  const stateDir = path.join(tmpDir, 'state');
  const baseEnv = {
    CLAUDE_GUARD_ROOT: undefined,
    CLAUDE_PROJECT_DIR: tmpDir,
    CLAUDE_GUARD_CONFIG: undefined,
    CLAUDE_GUARD_STATE_DIR: stateDir,
    CLAUDE_GUARD_LOCK_TIMEOUT_MS: undefined,
    CLAUDE_COMPACT_STATE_FILE: undefined,
    CLAUDE_READ_GUARD_STATE_FILE: undefined,
    CLAUDE_COMPACT_COOLDOWN_SEC: undefined,
    CLAUDE_COMPACT_MAX_CONSECUTIVE_BLOCKS: undefined,
    CLAUDE_COMPACT_BYPASS: undefined
  };

  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`PASS [${passed}] ${name}`);
  }

  try {
    // 1. Default unsolicited markdown -> structured PreToolUse "ask" JSON on exit 0
    await test('doc-guard defaults unsolicited .md to PreToolUse ask (exit 0 + JSON stdout)', () => {
      const r = runHookSync(DOC_GUARD, [], {
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        cwd: tmpDir,
        tool_input: { file_path: 'PLAN.md', content: '# Sprint Plan\n' }
      }, baseEnv);
      assert.strictEqual(r.status, 0, `Expected exit 0, got ${r.status}: ${r.stderr}`);
      const out = JSON.parse(r.stdout.trim());
      assert.strictEqual(out.hookSpecificOutput.hookEventName, 'PreToolUse');
      assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'ask');
      assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes('PLAN.md'));
    });

    // 2. Strict unsolicitedMarkdownAction: "deny" -> exit 2 + stderr
    await test('doc-guard supports unsolicitedMarkdownAction="deny" (exit 2)', () => {
      const cfgFile = path.join(tmpDir, 'deny.config.json');
      fs.writeFileSync(cfgFile, JSON.stringify({ unsolicitedMarkdownAction: 'deny' }), 'utf8');
      const r = runHookSync(DOC_GUARD, [], {
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        cwd: tmpDir,
        tool_input: { file_path: 'PROGRESS_SUMMARY.md', content: '# Summary\n' }
      }, { ...baseEnv, CLAUDE_GUARD_CONFIG: cfgFile });
      assert.strictEqual(r.status, 2);
      assert.ok(r.stderr.includes('Blocked unsolicited document creation'));
    });

    // 3. Standard docs (README.md) and source files with doc-like names allowed
    await test('doc-guard allows README.md and code files like scripts/report.js', () => {
      const r1 = runHookSync(DOC_GUARD, [], {
        tool_name: 'Write', cwd: tmpDir,
        tool_input: { file_path: 'README.md', content: '# Project\n' }
      }, baseEnv);
      assert.strictEqual(r1.status, 0);
      assert.strictEqual(r1.stdout.trim(), '');

      const r2 = runHookSync(DOC_GUARD, [], {
        tool_name: 'Write', cwd: tmpDir,
        tool_input: { file_path: 'scripts/report.js', content: 'module.exports = 1;\n' }
      }, baseEnv);
      assert.strictEqual(r2.status, 0);
      assert.strictEqual(r2.stdout.trim(), '');
    });

    // 4. Full-document boundary-split disallowed pattern detection
    await test('doc-guard catches disallowed patterns formed across Edit boundaries and MultiEdit', () => {
      const claudeMd = path.join(tmpDir, 'CLAUDE.md');
      fs.writeFileSync(claudeMd, '# Rules\nDate: 2026-12-05_SLOT\nNote: Why_SLOT\n', 'utf8');

      const r1 = runHookSync(DOC_GUARD, [], {
        tool_name: 'Edit', cwd: tmpDir,
        tool_input: { file_path: 'CLAUDE.md', old_string: '_SLOT', new_string: ' 01:55' }
      }, baseEnv);
      assert.strictEqual(r1.status, 2);
      assert.ok(r1.stderr.includes('diary-style timestamp'));

      const r2 = runHookSync(DOC_GUARD, [], {
        tool_name: 'MultiEdit', cwd: tmpDir,
        tool_input: {
          file_path: 'CLAUDE.md',
          edits: [
            { old_string: 'Why_SLOT', new_string: 'Why' },
            { old_string: 'Note: Why', new_string: 'Note: Why: because' }
          ]
        }
      }, baseEnv);
      assert.strictEqual(r2.status, 2);
      assert.ok(r2.stderr.includes('Why: commentary'));
    });

    // 5. Unrelated clean edits allowed on existing hits; size cap overflow blocked
    await test('doc-guard allows unrelated edits on existing hits and blocks size cap overflow', () => {
      const claudeMd = path.join(tmpDir, 'CLAUDE.md');
      fs.writeFileSync(claudeMd, '# Rules\nLegacy 2026-01-01 09:00\nKeep clean.\n', 'utf8');

      const r1 = runHookSync(DOC_GUARD, [], {
        tool_name: 'Edit', cwd: tmpDir,
        tool_input: { file_path: 'CLAUDE.md', old_string: 'Keep clean.', new_string: 'Keep concise.' }
      }, baseEnv);
      assert.strictEqual(r1.status, 0, `Expected clean edit allowed, got stderr: ${r1.stderr}`);

      const r2 = runHookSync(DOC_GUARD, [], {
        tool_name: 'Write', cwd: tmpDir,
        tool_input: { file_path: 'CLAUDE.md', content: 'a'.repeat(12050) }
      }, baseEnv);
      assert.strictEqual(r2.status, 2);
      assert.ok(r2.stderr.includes('exceeds size cap'));
    });

    // 6. Works when process cwd differs from CLAUDE_PROJECT_DIR
    await test('hooks resolve config and relative paths correctly when process cwd differs from CLAUDE_PROJECT_DIR', () => {
      const outsideCwd = os.tmpdir();
      const cfgPath = path.join(tmpDir, 'guard-config.json');
      fs.writeFileSync(cfgPath, JSON.stringify({
        unsolicitedMarkdownAction: 'deny',
        preCompactCooldownSeconds: 45
      }), 'utf8');

      const rDoc = runHookSync(DOC_GUARD, [], {
        tool_name: 'Write',
        cwd: outsideCwd,
        tool_input: { file_path: 'SUMMARY.md', content: '# Hi\n' }
      }, baseEnv, outsideCwd);
      assert.strictEqual(rDoc.status, 2);

      fs.unlinkSync(cfgPath);
    });

    // 7. Malformed JSON & invalid config field types warn and fall back cleanly
    await test('malformed guard-config.json and invalid field values warn and fall back safely', () => {
      const badJsonCfg = path.join(tmpDir, 'broken-config.json');
      fs.writeFileSync(badJsonCfg, '{ not valid json', 'utf8');
      const r1 = runHookSync(DOC_GUARD, [], {
        tool_name: 'Write', cwd: tmpDir,
        tool_input: { file_path: 'README.md', content: '# OK\n' }
      }, { ...baseEnv, CLAUDE_GUARD_CONFIG: badJsonCfg });
      assert.strictEqual(r1.status, 0);
      assert.ok(r1.stderr.includes('Warning: Failed to parse'));

      const badValuesCfg = path.join(tmpDir, 'bad-values.json');
      fs.writeFileSync(badValuesCfg, JSON.stringify({
        unsolicitedMarkdownAction: 'bogus',
        exemptPaths: 'not-an-array',
        preCompactCooldownSeconds: -10,
        preCompactMaxConsecutiveBlocks: 'two'
      }), 'utf8');
      const r2 = runHookSync(DOC_GUARD, [], {
        tool_name: 'Write', cwd: tmpDir,
        tool_input: { file_path: 'NOTES.md', content: '# Note\n' }
      }, { ...baseEnv, CLAUDE_GUARD_CONFIG: badValuesCfg });
      assert.strictEqual(r2.status, 0);
      assert.ok(r2.stderr.includes('Invalid unsolicitedMarkdownAction'));
      assert.ok(r2.stderr.includes('Invalid exemptPaths'));
      assert.strictEqual(JSON.parse(r2.stdout.trim()).hookSpecificOutput.permissionDecision, 'ask');

      const r3 = runHookSync(PRE_COMPACT, ['--check'], {
        hook_event_name: 'PreCompact', session_id: 's-badcfg', trigger: 'auto', cwd: tmpDir
      }, { ...baseEnv, CLAUDE_GUARD_CONFIG: badValuesCfg });
      assert.strictEqual(r3.status, 0);
      assert.ok(r3.stderr.includes('Invalid preCompactCooldownSeconds'));
      assert.ok(r3.stderr.includes('Invalid preCompactMaxConsecutiveBlocks'));
    });

    // 8. PreCompact vs PostCompact separation & safety valve
    await test('pre-compact-guard separates PreCompact check from PostCompact record and enforces safety valve', () => {
      const sid = 'sess-cancel-check';
      assert.strictEqual(runHookSync(PRE_COMPACT, ['--check'], {
        hook_event_name: 'PreCompact', session_id: sid, trigger: 'auto', cwd: tmpDir
      }, baseEnv).status, 0);

      // Cancelled/incomplete attempt must NOT arm cooldown
      assert.strictEqual(runHookSync(PRE_COMPACT, ['--check'], {
        hook_event_name: 'PreCompact', session_id: sid, trigger: 'auto', cwd: tmpDir
      }, baseEnv).status, 0);

      // PostCompact completes
      assert.strictEqual(runHookSync(PRE_COMPACT, ['--record'], {
        hook_event_name: 'PostCompact', session_id: sid, cwd: tmpDir
      }, baseEnv).status, 0);

      // 1st block
      assert.strictEqual(runHookSync(PRE_COMPACT, ['--check'], {
        hook_event_name: 'PreCompact', session_id: sid, trigger: 'auto', cwd: tmpDir
      }, baseEnv).status, 2);

      // Manual /compact allowed
      assert.strictEqual(runHookSync(PRE_COMPACT, ['--check'], {
        hook_event_name: 'PreCompact', session_id: sid, trigger: 'manual', cwd: tmpDir
      }, baseEnv).status, 0);

      // 2nd block
      assert.strictEqual(runHookSync(PRE_COMPACT, ['--check'], {
        hook_event_name: 'PreCompact', session_id: sid, trigger: 'auto', cwd: tmpDir
      }, baseEnv).status, 2);

      // 3rd attempt -> safety valve opens (exit 0)
      assert.strictEqual(runHookSync(PRE_COMPACT, ['--check'], {
        hook_event_name: 'PreCompact', session_id: sid, trigger: 'auto', cwd: tmpDir
      }, baseEnv).status, 0);
    });

    // 9. PreCompact does NOT reset read-before-edit; ONLY PostCompact resets it
    await test('read-before-edit ignores PreCompact and resets only on PostCompact', () => {
      const sid = 'sess-postcompact';
      const f = path.join(tmpDir, 'service.js');
      fs.writeFileSync(f, 'export const v = 1;\n', 'utf8');

      assert.strictEqual(runHookSync(READ_GUARD, [], {
        hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'service.js' }
      }, baseEnv).status, 0);

      assert.strictEqual(runHookSync(READ_GUARD, [], {
        hook_event_name: 'PreCompact', session_id: sid, cwd: tmpDir
      }, baseEnv).status, 0);

      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'service.js' }
      }, baseEnv).status, 0);

      assert.strictEqual(runHookSync(READ_GUARD, [], {
        hook_event_name: 'PostCompact', session_id: sid, cwd: tmpDir
      }, baseEnv).status, 0);

      const afterReset = runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'service.js' }
      }, baseEnv);
      assert.strictEqual(afterReset.status, 2);
      assert.ok(afterReset.stderr.includes('unread file'));
    });

    // 10. External file modification invalidates stale read; PostToolUse(Edit) refreshes fingerprint
    await test('read-before-edit detects external modification via SHA-256 and refreshes on PostToolUse(Edit)', () => {
      const sid = 'sess-stale';
      const f = path.join(tmpDir, 'shared.js');
      fs.writeFileSync(f, 'const a = 1;\n', 'utf8');

      runHookSync(READ_GUARD, ['--record-read'], {
        hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'shared.js' }
      }, baseEnv);
      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'shared.js' }
      }, baseEnv).status, 0);

      // External modification
      fs.writeFileSync(f, 'const a = 2;\n', 'utf8');
      const stale = runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'shared.js' }
      }, baseEnv);
      assert.strictEqual(stale.status, 2);
      assert.ok(stale.stderr.includes('stale file'));

      // Re-Read -> Edit -> PostToolUse(Edit) -> next Edit allowed
      runHookSync(READ_GUARD, ['--record-read'], {
        hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'shared.js' }
      }, baseEnv);
      fs.writeFileSync(f, 'const a = 3;\n', 'utf8');
      runHookSync(READ_GUARD, ['--record-read'], {
        hook_event_name: 'PostToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'shared.js' }
      }, baseEnv);
      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'shared.js' }
      }, baseEnv).status, 0);
    });

    // 11. Concurrency: 10 parallel Read hook processes lose zero records
    await test('concurrent parallel Read hook processes lose zero records', async () => {
      const sid = 'sess-concurrent';
      const files = [];
      for (let i = 0; i < 10; i++) {
        const name = `parallel_${i}.js`;
        fs.writeFileSync(path.join(tmpDir, name), `module.exports = ${i};\n`, 'utf8');
        files.push(name);
      }

      const results = await Promise.all(files.map((name) =>
        runHookAsync(READ_GUARD, ['--record-read'], {
          hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: sid, cwd: tmpDir,
          tool_input: { file_path: name }
        }, baseEnv)
      ));
      for (const r of results) assert.strictEqual(r.status, 0, r.stderr);

      for (const name of files) {
        const chk = runHookSync(READ_GUARD, ['--check-edit'], {
          hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
          tool_input: { file_path: name }
        }, baseEnv);
        assert.strictEqual(chk.status, 0, `Lost read record for ${name}: ${chk.stderr}`);
      }
    });

    // 12. Corrupted state JSON recovery
    await test('corrupted state JSON files recover cleanly without crashing', () => {
      const badCompactState = path.join(tmpDir, 'corrupt-compact.json');
      const badReadState = path.join(tmpDir, 'corrupt-read.json');
      fs.writeFileSync(badCompactState, '{truncated', 'utf8');
      fs.writeFileSync(badReadState, '<<<corrupt>>>', 'utf8');

      const f = path.join(tmpDir, 'recover.js');
      fs.writeFileSync(f, 'ok\n', 'utf8');

      assert.strictEqual(runHookSync(PRE_COMPACT, ['--record'], {
        hook_event_name: 'PostCompact', session_id: 's-corrupt', cwd: tmpDir
      }, { ...baseEnv, CLAUDE_COMPACT_STATE_FILE: badCompactState }).status, 0);
      assert.ok(JSON.parse(fs.readFileSync(badCompactState, 'utf8'))['s-corrupt::main'].lastCompletedAt > 0);

      assert.strictEqual(runHookSync(READ_GUARD, ['--record-read'], {
        hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: 's-corrupt', cwd: tmpDir,
        tool_input: { file_path: 'recover.js' }
      }, { ...baseEnv, CLAUDE_READ_GUARD_STATE_FILE: badReadState }).status, 0);
      const parsedRead = JSON.parse(fs.readFileSync(badReadState, 'utf8'));
      assert.strictEqual(Object.keys(parsedRead['s-corrupt::main'].reads).length, 1);
    });

    // 13. Standalone --check CLI mode
    await test('doc-guard --check CLI reports PASS and FAIL with proper exit codes', () => {
      const claudeMd = path.join(tmpDir, 'CLAUDE.md');
      fs.writeFileSync(claudeMd, '# Clean Rules\nEdit in place.\n', 'utf8');
      const okRes = runHookSync(DOC_GUARD, ['--check', 'CLAUDE.md'], undefined, baseEnv);
      assert.strictEqual(okRes.status, 0);
      assert.ok(okRes.stdout.includes('PASS CLAUDE.md'));

      fs.writeFileSync(claudeMd, '# Dirty\n2026-12-05 02:30 bad log\n', 'utf8');
      const failRes = runHookSync(DOC_GUARD, ['--check', 'CLAUDE.md'], undefined, baseEnv);
      assert.strictEqual(failRes.status, 1);
      assert.ok(failRes.stdout.includes('FAIL CLAUDE.md'));
    });

    // 14. [Audit #1] Cross-hook namespace isolation under custom CLAUDE_GUARD_STATE_DIR
    await test('CLAUDE_GUARD_STATE_DIR isolates pre-compact and read-before-edit namespaces without overwriting', () => {
      const customStateDir = path.join(tmpDir, 'custom-shared-state');
      const customEnv = { ...baseEnv, CLAUDE_GUARD_STATE_DIR: customStateDir };
      const sid = 'same-session-id-both-hooks';
      const f = path.join(tmpDir, 'cross.js');
      fs.writeFileSync(f, 'const cross = true;\n', 'utf8');

      // 1) read-before-edit records Read
      assert.strictEqual(runHookSync(READ_GUARD, ['--record-read'], {
        hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'cross.js' }
      }, customEnv).status, 0);

      // 2) pre-compact-guard records PostCompact for the EXACT same session_id
      assert.strictEqual(runHookSync(PRE_COMPACT, ['--record'], {
        hook_event_name: 'PostCompact', session_id: sid, cwd: tmpDir
      }, customEnv).status, 0);

      // 3) read-before-edit MUST still remember cross.js (not overwritten by pre-compact-guard!)
      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'cross.js' }
      }, customEnv).status, 0, 'read-before-edit state was overwritten by pre-compact-guard');

      // 4) pre-compact-guard MUST still enforce cooldown (not overwritten by read-before-edit!)
      assert.strictEqual(runHookSync(PRE_COMPACT, ['--check'], {
        hook_event_name: 'PreCompact', session_id: sid, trigger: 'auto', cwd: tmpDir
      }, customEnv).status, 2, 'pre-compact-guard state was overwritten by read-before-edit');

      assert.ok(fs.existsSync(path.join(customStateDir, 'pre-compact')));
      assert.ok(fs.existsSync(path.join(customStateDir, 'read-before-edit')));
    });

    // 15. [Audit #2] Lock acquisition failure must NOT execute mutator or overwrite state
    await test('withLockedState aborts without calling mutator or writing when lock acquisition fails', () => {
      const targetState = path.join(tmpDir, 'locked-state.json');
      const lockFile = `${targetState}.lock`;
      const originalContent = JSON.stringify({ sentinel: 'untouched' }, null, 2);
      fs.writeFileSync(targetState, originalContent, 'utf8');
      fs.writeFileSync(lockFile, '99999:live\n', 'utf8');

      const prevTimeout = process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS;
      process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS = '60';
      let mutatorCalled = false;
      try {
        const res = withLockedState(targetState, () => {
          mutatorCalled = true;
          return { state: { sentinel: 'corrupted' }, write: true };
        });
        assert.strictEqual(res.ok, false);
        assert.strictEqual(res.reason, 'lock_timeout');
        assert.strictEqual(mutatorCalled, false, 'mutator must NOT run when lock fails');
        assert.strictEqual(fs.readFileSync(targetState, 'utf8'), originalContent, 'state file must remain untouched');
      } finally {
        if (prevTimeout === undefined) delete process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS;
        else process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS = prevTimeout;
      }

      // Also verify child process degrades cleanly with warning and leaves file untouched
      const f = path.join(tmpDir, 'locktest.js');
      fs.writeFileSync(f, 'x\n', 'utf8');
      const r = runHookSync(READ_GUARD, ['--record-read'], {
        hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: 's-lock', cwd: tmpDir,
        tool_input: { file_path: 'locktest.js' }
      }, { ...baseEnv, CLAUDE_READ_GUARD_STATE_FILE: targetState, CLAUDE_GUARD_LOCK_TIMEOUT_MS: '60' });
      assert.strictEqual(r.status, 0);
      assert.ok(r.stderr.includes('lock_timeout'));
      assert.strictEqual(fs.readFileSync(targetState, 'utf8'), originalContent);
      fs.unlinkSync(lockFile);
    });

    // 16. [Audit #3] Subagent agent_id isolation within the same session_id
    await test('read-before-edit isolates different agent_id actors within the same session_id', () => {
      const sid = 'sess-multi-agent';
      const f = path.join(tmpDir, 'agent_target.js');
      fs.writeFileSync(f, 'const target = 1;\n', 'utf8');

      // Subagent A reads the file
      assert.strictEqual(runHookSync(READ_GUARD, ['--record-read'], {
        hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: sid, agent_id: 'sub-A', cwd: tmpDir,
        tool_input: { file_path: 'agent_target.js' }
      }, baseEnv).status, 0);

      // Subagent A can edit
      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, agent_id: 'sub-A', cwd: tmpDir,
        tool_input: { file_path: 'agent_target.js' }
      }, baseEnv).status, 0);

      // Subagent B in the SAME session MUST be blocked
      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, agent_id: 'sub-B', cwd: tmpDir,
        tool_input: { file_path: 'agent_target.js' }
      }, baseEnv).status, 2, 'sub-B must not inherit sub-A read record');

      // Main agent (no agent_id) in the SAME session MUST also be blocked
      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'agent_target.js' }
      }, baseEnv).status, 2, 'main agent must not inherit sub-A read record');

      // Subagent B reads -> PostCompact on sub-A resets ONLY sub-A, leaving sub-B intact
      runHookSync(READ_GUARD, ['--record-read'], {
        hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: sid, agent_id: 'sub-B', cwd: tmpDir,
        tool_input: { file_path: 'agent_target.js' }
      }, baseEnv);
      runHookSync(READ_GUARD, ['--reset'], {
        hook_event_name: 'PostCompact', session_id: sid, agent_id: 'sub-A', cwd: tmpDir
      }, baseEnv);

      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, agent_id: 'sub-A', cwd: tmpDir,
        tool_input: { file_path: 'agent_target.js' }
      }, baseEnv).status, 2, 'sub-A should be reset');
      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, agent_id: 'sub-B', cwd: tmpDir,
        tool_input: { file_path: 'agent_target.js' }
      }, baseEnv).status, 0, 'sub-B must remain unaffected by sub-A PostCompact');
    });

    // 17. [Audit #4] Partial Read (offset/limit) vs Full Read enforcement
    await test('read-before-edit distinguishes partial Read from full Read for Write and requireFullRead', () => {
      const sid = 'sess-partial';
      const f = path.join(tmpDir, 'large.js');
      fs.writeFileSync(f, 'line1\nline2\nline3\n', 'utf8');

      // Partial Read (with offset/limit)
      assert.strictEqual(runHookSync(READ_GUARD, ['--record-read'], {
        hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'large.js', offset: 1, limit: 2 }
      }, baseEnv).status, 0);

      // Targeted Edit allowed by default
      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'large.js' }
      }, baseEnv).status, 0);

      // Full-file Write overwrite MUST be blocked after only a partial Read
      const writeBlocked = runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Write', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'large.js' }
      }, baseEnv);
      assert.strictEqual(writeBlocked.status, 2);
      assert.ok(writeBlocked.stderr.includes('partially read file'));

      // With requireFullRead: true, even targeted Edit is blocked
      const strictCfg = path.join(tmpDir, 'strict-rbe.json');
      fs.writeFileSync(strictCfg, JSON.stringify({ readBeforeEdit: { requireFullRead: true } }), 'utf8');
      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'large.js' }
      }, { ...baseEnv, CLAUDE_GUARD_CONFIG: strictCfg }).status, 2);

      // Full Read unlocks both Write and strict Edit
      runHookSync(READ_GUARD, ['--record-read'], {
        hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'large.js' }
      }, baseEnv);
      assert.strictEqual(runHookSync(READ_GUARD, ['--check-edit'], {
        hook_event_name: 'PreToolUse', tool_name: 'Write', session_id: sid, cwd: tmpDir,
        tool_input: { file_path: 'large.js' }
      }, baseEnv).status, 0);
    });

    // 18. State writes must never delete unrelated or old files or foreign locks.
    await test('state writes preserve unrelated JSON and lock files regardless of age', () => {
      const dir = path.join(tmpDir, 'preserve-state-files');
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, 'own-state.json');
      const files = ['package.json', 'old-state.json', 'unrelated.lock', 'other.json.lock'];
      const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      for (const name of files) {
        const p = path.join(dir, name);
        fs.writeFileSync(p, 'preserve me\n', 'utf8');
        fs.utimesSync(p, oldTime, oldTime);
      }
      const res = withLockedState(target, () => ({ state: { saved: true }, write: true }));
      assert.strictEqual(res.ok, true);
      for (const name of files) {
        assert.strictEqual(fs.readFileSync(path.join(dir, name), 'utf8'), 'preserve me\n');
      }
      assert.strictEqual(fs.existsSync(path.join(dir, '.last-gc')), false);
    });

    await test('old lock is preserved and lock wait is bounded', () => {
      const target = path.join(tmpDir, 'old-lock-state.json');
      const lock = target + '.lock';
      const oldTime = new Date(Date.now() - 60_000);
      fs.writeFileSync(lock, 'another owner\n', 'utf8');
      fs.utimesSync(lock, oldTime, oldTime);
      const previous = process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS;
      process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS = '60';
      try {
        const started = Date.now();
        const result = withLockedState(target, () => {
          throw new Error('must not run without lock ownership');
        });
        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.reason, 'lock_timeout');
        assert.ok(Date.now() - started < 2000, 'lock wait exceeded generous bound');
        assert.strictEqual(fs.readFileSync(lock, 'utf8'), 'another owner\n');
        assert.strictEqual(fs.existsSync(target), false);
      } finally {
        if (previous === undefined) delete process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS;
        else process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS = previous;
      }
    });

    // 19. State directory permission / I/O error degrades cleanly without unhandled crash
    await test('unwritable state path emits warning and degrades cleanly without crashing', () => {
      const blockingFile = path.join(tmpDir, 'not-a-directory');
      fs.writeFileSync(blockingFile, 'x', 'utf8');
      const r = runHookSync(PRE_COMPACT, ['--record'], {
        hook_event_name: 'PostCompact', session_id: 's-perm', cwd: tmpDir
      }, { ...baseEnv, CLAUDE_GUARD_STATE_DIR: blockingFile });
      assert.strictEqual(r.status, 0);
      assert.ok(r.stderr.includes('Warning: Could not persist compaction state'));
    });

    console.log(`\nALL ${passed} REGRESSION TEST SUITES PASSED`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
