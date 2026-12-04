#!/usr/bin/env node
'use strict';
/**
 * Claude Code Read-before-Edit guard hook
 * - PostToolUse (Read | Write | Edit | MultiEdit): records the post-tool on-disk
 *   SHA-256 fingerprint and read coverage ('full' vs 'partial' when Read uses
 *   offset/limit), scoped by session_id + agent_id so subagents do not share reads.
 * - PreToolUse (Write | Edit | MultiEdit): blocks editing an existing file that
 *   has not been read by this agent in the current session, changed on disk after
 *   the recorded fingerprint, or (for full-file Write overwrites, or all edits when
 *   requireFullRead is true) was only partially read.
 * - PostCompact (--reset): clears read fingerprints for the compacted actor ONLY
 *   after compaction actually completes.
 */
const fs = require('fs');
const path = require('path');
const {
  toSlash,
  resolveRoot,
  resolveActorKey,
  normalizePathKey,
  loadConfigFile,
  getSessionStatePath,
  withLockedState,
  hashFileSync
} = require('../lib/state-store');

const MAX_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function warn(msg) {
  process.stderr.write(`[read-before-edit] Warning: ${msg}\n`);
}

function loadSettings(rootDir) {
  const defaults = { enabled: true, resetOnCompact: true, requireFullRead: false };
  const { config, error } = loadConfigFile(rootDir);
  if (error) {
    warn(`${error}. Falling back to defaults.`);
  }
  if (config.readBeforeEdit !== undefined) {
    if (config.readBeforeEdit && typeof config.readBeforeEdit === 'object' && !Array.isArray(config.readBeforeEdit)) {
      const rbe = config.readBeforeEdit;
      return {
        enabled: typeof rbe.enabled === 'boolean' ? rbe.enabled : defaults.enabled,
        resetOnCompact: typeof rbe.resetOnCompact === 'boolean' ? rbe.resetOnCompact : defaults.resetOnCompact,
        requireFullRead: typeof rbe.requireFullRead === 'boolean' ? rbe.requireFullRead : defaults.requireFullRead
      };
    }
    warn('Invalid readBeforeEdit config (expected object). Falling back to defaults.');
  }
  return defaults;
}

function getStateFile(actorKey) {
  return getSessionStatePath('read-before-edit', actorKey, 'CLAUDE_READ_GUARD_STATE_FILE');
}

function pruneOldSessions(state, nowMs) {
  const out = {};
  for (const [k, v] of Object.entries(state)) {
    if (v && typeof v === 'object' && (!v.updatedAt || nowMs - v.updatedAt < MAX_SESSION_AGE_MS)) {
      out[k] = v;
    }
  }
  return out;
}

function recordRead(actorKey, filePathOrInput, rootDir, toolName = 'Read') {
  const toolInput = (filePathOrInput && typeof filePathOrInput === 'object')
    ? filePathOrInput
    : { file_path: filePathOrInput };
  const filePath = toolInput.file_path;
  if (!filePath) return { ok: true };

  const baseRoot = rootDir ? path.resolve(rootDir) : resolveRoot();
  const abs = path.resolve(baseRoot, String(filePath));
  if (!fs.existsSync(abs)) return { ok: true };

  let fp;
  try {
    fp = hashFileSync(abs);
  } catch (err) {
    warn(`Could not hash ${filePath}: ${err.message}`);
    return { ok: false, reason: 'io_error', message: err.message };
  }

  const isPartialRead = toolName === 'Read' && (
    toolInput.offset !== undefined || toolInput.limit !== undefined
  );
  const key = normalizePathKey(abs, baseRoot);
  const nowMs = Date.now();
  const stateFile = getStateFile(actorKey);

  const lockRes = withLockedState(stateFile, (state) => {
    const pruned = pruneOldSessions(state, nowMs);
    const prev = pruned[actorKey] && typeof pruned[actorKey] === 'object'
      ? pruned[actorKey]
      : { reads: {}, updatedAt: nowMs };
    const reads = (prev.reads && typeof prev.reads === 'object' && !Array.isArray(prev.reads))
      ? prev.reads
      : {};
    const existing = reads[key];
    let coverage;
    if (toolName === 'Read') {
      // Preserve 'full' if the exact same file content was already read in full
      const alreadyFullSameHash = existing && existing.coverage === 'full' && existing.sha256 === fp.sha256;
      coverage = (isPartialRead && !alreadyFullSameHash) ? 'partial' : 'full';
    } else if (toolName === 'Write') {
      coverage = 'full';
    } else {
      coverage = (existing && existing.coverage) ? existing.coverage : 'partial';
    }

    reads[key] = {
      sha256: fp.sha256,
      size: fp.size,
      mtimeMs: fp.mtimeMs,
      coverage,
      readAt: nowMs
    };
    pruned[actorKey] = { reads, updatedAt: nowMs };
    return { state: pruned, write: true };
  });

  if (!lockRes.ok) {
    warn(`Could not persist read state (${lockRes.reason}: ${lockRes.message}).`);
  }
  return lockRes;
}

function resetSession(actorKey, rootDir) {
  const settings = loadSettings(rootDir);
  if (!settings.resetOnCompact) return { ok: true };
  const nowMs = Date.now();
  const stateFile = getStateFile(actorKey);

  const lockRes = withLockedState(stateFile, (state) => {
    if (!state[actorKey]) return { write: false };
    const pruned = pruneOldSessions(state, nowMs);
    pruned[actorKey] = { reads: {}, updatedAt: nowMs };
    return { state: pruned, write: true };
  });
  if (!lockRes.ok) {
    warn(`Could not reset read state (${lockRes.reason}: ${lockRes.message}).`);
  }
  return lockRes;
}

function checkEdit(actorKey, filePath, rootDir, toolName = 'Edit') {
  const settings = loadSettings(rootDir);
  if (!settings.enabled || !filePath) return { blocked: false };

  const baseRoot = rootDir ? path.resolve(rootDir) : resolveRoot();
  const abs = path.resolve(baseRoot, String(filePath));
  if (!fs.existsSync(abs)) {
    return { blocked: false };
  }

  let currentFp;
  try {
    currentFp = hashFileSync(abs);
  } catch (_) {
    return { blocked: false };
  }

  const key = normalizePathKey(abs, baseRoot);
  const stateFile = getStateFile(actorKey);
  const rel = toSlash(path.relative(baseRoot, abs));
  const displayPath = rel && !rel.startsWith('../') && !path.isAbsolute(rel) ? rel : toSlash(abs);

  const lockRes = withLockedState(stateFile, (state) => {
    const entry = state[actorKey];
    const reads = entry && entry.reads && typeof entry.reads === 'object' && !Array.isArray(entry.reads)
      ? entry.reads
      : {};
    const recorded = reads[key];
    if (!recorded || typeof recorded !== 'object' || !recorded.sha256) {
      return {
        write: false,
        value: {
          blocked: true,
          reason: `Blocked edit on unread file (${displayPath}). Run Read on this file first to inspect its current contents before editing.`
        }
      };
    }
    if (recorded.sha256 !== currentFp.sha256) {
      return {
        write: false,
        value: {
          blocked: true,
          stale: true,
          reason: `Blocked edit on stale file (${displayPath}): file changed on disk since last Read. Run Read again before editing.`
        }
      };
    }
    if (recorded.coverage === 'partial' && (toolName === 'Write' || settings.requireFullRead)) {
      return {
        write: false,
        value: {
          blocked: true,
          partial: true,
          reason: `Blocked ${toolName} on partially read file (${displayPath}). Run a full Read (without offset/limit) before overwriting or modifying.`
        }
      };
    }
    return { write: false, value: { blocked: false } };
  });

  if (!lockRes.ok) {
    warn(`Could not access read state (${lockRes.reason}: ${lockRes.message}). Allowing edit.`);
    return { blocked: false, lockError: lockRes.reason };
  }
  return lockRes.value;
}

if (require.main === module) {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch (_) {}
  let payload = {};
  try { payload = JSON.parse(raw); } catch (_) { process.exit(0); }

  const flag = process.argv[2] || '';
  const eventName = String(payload.hook_event_name || '');
  const toolName = String(payload.tool_name || '');
  const toolInput = payload.tool_input || {};
  const rootDir = resolveRoot(payload.cwd);
  const actorKey = resolveActorKey(payload, rootDir);

  if (flag === '--reset' || eventName === 'PostCompact') {
    resetSession(actorKey, rootDir);
    process.exit(0);
  }

  if (flag === '--record-read' || (eventName === 'PostToolUse' && /^(Read|Write|Edit|MultiEdit)$/.test(toolName))) {
    recordRead(actorKey, toolInput, rootDir, toolName || 'Read');
    process.exit(0);
  }

  if (flag === '--check-edit' || (eventName === 'PreToolUse' && /^(Write|Edit|MultiEdit)$/.test(toolName)) || (!eventName && /^(Write|Edit|MultiEdit)$/.test(toolName))) {
    const res = checkEdit(actorKey, toolInput.file_path, rootDir, toolName || 'Edit');
    if (res.blocked) {
      process.stderr.write(`[read-before-edit] ${res.reason}\n`);
      process.exit(2);
    }
    process.exit(0);
  }

  process.exit(0);
}

module.exports = { recordRead, resetSession, checkEdit, loadSettings };
