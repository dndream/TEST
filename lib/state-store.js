'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const DEFAULT_LOCK_TIMEOUT_MS = 3000;

function sleepMs(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, ms));
}

function toSlash(p) {
  return String(p || '').split('\\').join('/');
}

function resolveRoot(payloadCwd) {
  if (process.env.CLAUDE_GUARD_ROOT) {
    return path.resolve(process.env.CLAUDE_GUARD_ROOT);
  }
  if (process.env.CLAUDE_PROJECT_DIR) {
    return path.resolve(process.env.CLAUDE_PROJECT_DIR);
  }
  if (payloadCwd) {
    return path.resolve(String(payloadCwd));
  }
  return process.cwd();
}

function resolveActorKey(payload, rootDir) {
  const sessionId = String((payload && payload.session_id) || rootDir || process.cwd());
  const agentId = payload && payload.agent_id ? String(payload.agent_id) : '';
  return agentId ? `${sessionId}::agent:${agentId}` : `${sessionId}::main`;
}

function normalizePathKey(filePath, rootDir) {
  const abs = path.resolve(rootDir || resolveRoot(), String(filePath || ''));
  const slashed = toSlash(abs);
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

function loadConfigFile(rootDir) {
  const baseRoot = rootDir ? path.resolve(rootDir) : resolveRoot();
  const cfgPath = process.env.CLAUDE_GUARD_CONFIG || path.join(baseRoot, 'guard-config.json');
  if (!fs.existsSync(cfgPath)) {
    return { config: {}, error: null, path: cfgPath };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { config: {}, error: `Invalid config format in ${cfgPath}: expected JSON object`, path: cfgPath };
    }
    return { config: parsed, error: null, path: cfgPath };
  } catch (err) {
    return { config: {}, error: `Failed to parse ${cfgPath}: ${err.message}`, path: cfgPath };
  }
}

function getLockTimeoutMs() {
  if (process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS !== undefined && process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS !== '') {
    const val = Number(process.env.CLAUDE_GUARD_LOCK_TIMEOUT_MS);
    if (Number.isFinite(val) && val >= 0) return val;
  }
  return DEFAULT_LOCK_TIMEOUT_MS;
}

function getSessionStatePath(namespace, actorKey, explicitFileEnv) {
  if (explicitFileEnv && process.env[explicitFileEnv]) {
    return path.resolve(process.env[explicitFileEnv]);
  }
  const rootStateDir = process.env.CLAUDE_GUARD_STATE_DIR
    ? path.resolve(process.env.CLAUDE_GUARD_STATE_DIR)
    : path.join(os.tmpdir(), 'claude-guard-hooks');
  // Always isolate by namespace even when CLAUDE_GUARD_STATE_DIR is customized
  const baseDir = path.join(rootStateDir, namespace);
  const hash = crypto.createHash('sha256').update(String(actorKey || 'default')).digest('hex').slice(0, 24);
  return path.join(baseDir, `${hash}.json`);
}

function acquireLock(lockPath, timeoutMs = getLockTimeoutMs()) {
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch (err) {
    return { ok: false, reason: 'io_error', message: err.message };
  }
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`, 'utf8');
      fs.closeSync(fd);
      return { ok: true };
    } catch (err) {
      if (err.code !== 'EEXIST') {
        return { ok: false, reason: 'io_error', message: err.message };
      }
      // Never remove another process's lock based on its age.
      // A crashed process's lock may require manual removal after all hooks stop.
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return { ok: false, reason: 'lock_timeout', message: `Timed out waiting for lock ${lockPath}` };
      }
      sleepMs(Math.min(remainingMs, 10 + Math.floor(Math.random() * 15)));
    }
  }
}

function releaseLock(lockPath) {
  try { fs.unlinkSync(lockPath); } catch (_) {}
}

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  const body = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, body, 'utf8');
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      if (attempt < 4 && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        sleepMs(15);
        continue;
      }
      try { fs.unlinkSync(tmpPath); } catch (_) {}
      throw err;
    }
  }
}

/**
 * Executes `mutator(currentState)` strictly while holding an exclusive lock.
 * If lock acquisition fails or I/O fails, NEVER executes mutator or writes;
 * returns { ok: false, reason, message } so callers can degrade safely.
 */
function withLockedState(filePath, mutator) {
  const lockPath = `${filePath}.lock`;
  const lockRes = acquireLock(lockPath);
  if (!lockRes.ok) {
    return { ok: false, reason: lockRes.reason, message: lockRes.message };
  }
  try {
    const current = readJsonSafe(filePath);
    const result = mutator(current);
    if (result && result.write !== false) {
      atomicWriteJson(filePath, result.state !== undefined ? result.state : current);
    }
    return { ok: true, value: result ? result.value : undefined };
  } catch (err) {
    return { ok: false, reason: 'io_error', message: err.message };
  } finally {
    releaseLock(lockPath);
  }
}

function hashFileSync(filePath) {
  const buf = fs.readFileSync(filePath);
  const stat = fs.statSync(filePath);
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    size: stat.size,
    mtimeMs: stat.mtimeMs
  };
}

module.exports = {
  toSlash,
  resolveRoot,
  resolveActorKey,
  normalizePathKey,
  loadConfigFile,
  getSessionStatePath,
  readJsonSafe,
  atomicWriteJson,
  withLockedState,
  hashFileSync
};
