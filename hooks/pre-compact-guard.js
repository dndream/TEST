#!/usr/bin/env node
'use strict';
/**
 * Claude Code PreCompact + PostCompact guard hook
 * - PreCompact (--check): Blocks rapid repeat auto-compaction attempts within
 *   a cooldown window (default: 90s) measured from the last completed compaction.
 *   Includes a consecutive-block safety valve (default: 2) and manual/env bypasses.
 * - PostCompact (--record): Records actual compaction completion and resets
 *   the consecutive-block counter.
 *
 * Requires Claude Code v2.1.105+ for PreCompact exit-code-2 blocking.
 */
const fs = require('fs');
const {
  resolveRoot,
  resolveActorKey,
  loadConfigFile,
  getSessionStatePath,
  withLockedState
} = require('../lib/state-store');

const DEFAULT_COOLDOWN_SEC = 90;
const DEFAULT_MAX_CONSECUTIVE_BLOCKS = 2;

function warn(msg) {
  process.stderr.write(`[pre-compact-guard] Warning: ${msg}\n`);
}

function loadCompactSettings(rootDir) {
  const { config, error } = loadConfigFile(rootDir);
  if (error) {
    warn(`${error}. Falling back to defaults.`);
  }

  let cooldownSec = DEFAULT_COOLDOWN_SEC;
  if (config.preCompactCooldownSeconds !== undefined) {
    if (typeof config.preCompactCooldownSeconds === 'number' && Number.isFinite(config.preCompactCooldownSeconds) && config.preCompactCooldownSeconds >= 0) {
      cooldownSec = config.preCompactCooldownSeconds;
    } else {
      warn(`Invalid preCompactCooldownSeconds "${config.preCompactCooldownSeconds}" (expected number >= 0). Falling back to ${DEFAULT_COOLDOWN_SEC}.`);
    }
  }
  if (process.env.CLAUDE_COMPACT_COOLDOWN_SEC !== undefined && process.env.CLAUDE_COMPACT_COOLDOWN_SEC !== '') {
    const envVal = Number(process.env.CLAUDE_COMPACT_COOLDOWN_SEC);
    if (Number.isFinite(envVal) && envVal >= 0) {
      cooldownSec = envVal;
    } else {
      warn(`Invalid CLAUDE_COMPACT_COOLDOWN_SEC "${process.env.CLAUDE_COMPACT_COOLDOWN_SEC}". Ignoring env override.`);
    }
  }

  let maxConsecutiveBlocks = DEFAULT_MAX_CONSECUTIVE_BLOCKS;
  if (config.preCompactMaxConsecutiveBlocks !== undefined) {
    if (typeof config.preCompactMaxConsecutiveBlocks === 'number' && Number.isFinite(config.preCompactMaxConsecutiveBlocks) && config.preCompactMaxConsecutiveBlocks >= 0) {
      maxConsecutiveBlocks = Math.floor(config.preCompactMaxConsecutiveBlocks);
    } else {
      warn(`Invalid preCompactMaxConsecutiveBlocks "${config.preCompactMaxConsecutiveBlocks}" (expected number >= 0). Falling back to ${DEFAULT_MAX_CONSECUTIVE_BLOCKS}.`);
    }
  }
  if (process.env.CLAUDE_COMPACT_MAX_CONSECUTIVE_BLOCKS !== undefined && process.env.CLAUDE_COMPACT_MAX_CONSECUTIVE_BLOCKS !== '') {
    const envMax = Number(process.env.CLAUDE_COMPACT_MAX_CONSECUTIVE_BLOCKS);
    if (Number.isFinite(envMax) && envMax >= 0) {
      maxConsecutiveBlocks = Math.floor(envMax);
    } else {
      warn(`Invalid CLAUDE_COMPACT_MAX_CONSECUTIVE_BLOCKS "${process.env.CLAUDE_COMPACT_MAX_CONSECUTIVE_BLOCKS}". Ignoring env override.`);
    }
  }

  return { cooldownSec, maxConsecutiveBlocks };
}

function resolveCooldownSec(rootDir) {
  return loadCompactSettings(rootDir).cooldownSec;
}

function getStateFile(actorKey) {
  return getSessionStatePath('pre-compact', actorKey, 'CLAUDE_COMPACT_STATE_FILE');
}

function recordCompaction(actorKey, nowMs = Date.now()) {
  const stateFile = getStateFile(actorKey);
  const res = withLockedState(stateFile, (state) => {
    state[actorKey] = {
      lastCompletedAt: nowMs,
      consecutiveBlocks: 0,
      updatedAt: nowMs
    };
    return { state, write: true };
  });
  if (!res.ok) {
    warn(`Could not persist compaction state (${res.reason}: ${res.message}).`);
  }
  return res;
}

function checkCompaction(actorKey, nowMs = Date.now(), optsOrCooldown = undefined, triggerArg = undefined) {
  const settings = loadCompactSettings(
    typeof optsOrCooldown === 'object' && optsOrCooldown !== null ? optsOrCooldown.rootDir : undefined
  );

  let cooldownSec = settings.cooldownSec;
  let maxConsecutiveBlocks = settings.maxConsecutiveBlocks;
  let trigger = 'auto';

  if (typeof optsOrCooldown === 'number') {
    cooldownSec = optsOrCooldown;
    if (triggerArg !== undefined) trigger = triggerArg;
  } else if (typeof optsOrCooldown === 'object' && optsOrCooldown !== null) {
    if (typeof optsOrCooldown.cooldownSec === 'number') cooldownSec = optsOrCooldown.cooldownSec;
    if (typeof optsOrCooldown.maxConsecutiveBlocks === 'number') maxConsecutiveBlocks = optsOrCooldown.maxConsecutiveBlocks;
    if (optsOrCooldown.trigger !== undefined) trigger = optsOrCooldown.trigger;
  }

  if (process.env.CLAUDE_COMPACT_BYPASS === '1') {
    return { blocked: false, bypassed: true };
  }
  if (trigger && trigger !== 'auto') {
    return { blocked: false, skipped: true };
  }
  if (!Number.isFinite(cooldownSec) || cooldownSec <= 0) {
    return { blocked: false };
  }

  const stateFile = getStateFile(actorKey);
  const lockRes = withLockedState(stateFile, (state) => {
    const rawEntry = state[actorKey];
    const entry = typeof rawEntry === 'number'
      ? { lastCompletedAt: rawEntry, consecutiveBlocks: 0 }
      : (rawEntry && typeof rawEntry === 'object' ? rawEntry : { lastCompletedAt: 0, consecutiveBlocks: 0 });

    const lastCompletedAt = Number(entry.lastCompletedAt || 0);
    const elapsedSec = (nowMs - lastCompletedAt) / 1000;

    if (lastCompletedAt > 0 && elapsedSec >= 0 && elapsedSec < cooldownSec) {
      const blocksSoFar = Number(entry.consecutiveBlocks || 0);
      if (maxConsecutiveBlocks > 0 && blocksSoFar >= maxConsecutiveBlocks) {
        state[actorKey] = {
          lastCompletedAt,
          consecutiveBlocks: 0,
          updatedAt: nowMs
        };
        return {
          state,
          write: true,
          value: { blocked: false, safetyValveTriggered: true }
        };
      }

      state[actorKey] = {
        lastCompletedAt,
        consecutiveBlocks: blocksSoFar + 1,
        updatedAt: nowMs
      };
      const remaining = Math.ceil(cooldownSec - elapsedSec);
      return {
        state,
        write: true,
        value: {
          blocked: true,
          reason: `Blocked repeat auto-compaction (${Math.floor(elapsedSec)}s since last completed compact; wait ${remaining}s; attempt ${blocksSoFar + 1}/${maxConsecutiveBlocks || 'inf'}). Run /compact manually or set CLAUDE_COMPACT_BYPASS=1 if immediate compaction is needed.`
        }
      };
    }

    if (entry.consecutiveBlocks) {
      state[actorKey] = { lastCompletedAt, consecutiveBlocks: 0, updatedAt: nowMs };
      return { state, write: true, value: { blocked: false } };
    }
    return { write: false, value: { blocked: false } };
  });

  if (!lockRes.ok) {
    warn(`Could not access compaction state (${lockRes.reason}: ${lockRes.message}). Allowing compaction.`);
    return { blocked: false, lockError: lockRes.reason };
  }
  return lockRes.value;
}

if (require.main === module) {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch (_) {}
  let payload = {};
  try { payload = JSON.parse(raw); } catch (_) {}

  const flag = process.argv[2] || '';
  const eventName = String(payload.hook_event_name || '');
  const rootDir = resolveRoot(payload.cwd);
  const actorKey = resolveActorKey(payload, rootDir);

  if (flag === '--record' || eventName === 'PostCompact') {
    recordCompaction(actorKey, Date.now());
    process.exit(0);
  }

  const trigger = payload.trigger ? String(payload.trigger) : 'auto';
  const res = checkCompaction(actorKey, Date.now(), { rootDir, trigger });
  if (res.blocked) {
    process.stderr.write(`[pre-compact-guard] ${res.reason}\n`);
    process.exit(2);
  }
  process.exit(0);
}

module.exports = { checkCompaction, recordCompaction, resolveCooldownSec, loadCompactSettings };
