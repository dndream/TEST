#!/usr/bin/env node
'use strict';
/**
 * Claude Code PreToolUse hook (Write | Edit | MultiEdit)
 * Prevents rule files, handover docs, and auto-memory files from bloating with
 * diary timestamps, boilerplate commentary, or exceeding size caps, and guards
 * against unsolicited markdown/document sprawl (default: asks user for approval
 * via structured PreToolUse JSON).
 *
 * CLI check mode: claude-doc-guard --check <file...>
 */
const fs = require('fs');
const path = require('path');
const { toSlash, resolveRoot, loadConfigFile } = require('../lib/state-store');

const DEFAULTS = {
  exemptPaths: ['src/', 'test/'],
  watchedDocs: {
    'CLAUDE.md': { chars: 12000 },
    'AGENTS.md': { chars: 12000 },
    'HANDOVER.md': { chars: 18000, lines: 250 }
  },
  memoryCap: { chars: 1500, lines: 25 },
  blockUnsolicitedMarkdown: true,
  unsolicitedMarkdownAction: 'ask' // 'ask' | 'deny' | 'allow'
};

const VALID_ACTIONS = new Set(['ask', 'deny', 'allow']);

const DISALLOWED_PATTERNS = [
  [/\bWhy\s*(\*\*)?\s*:/g, 'Why: commentary'],
  [/How to apply\s*(\*\*)?\s*:/gi, 'How to apply: boilerplate'],
  [/\b\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}\b/g, 'diary-style timestamp'],
  [/\((?:owner|user)[\s,:][^)\n]*\)/gi, '(owner, ...) history aside']
];

function warn(msg) {
  process.stderr.write(`[doc-guard] Warning: ${msg}\n`);
}

function loadConfig(rootDir) {
  const { config, error } = loadConfigFile(rootDir);
  if (error) {
    warn(`${error}. Falling back to defaults.`);
  }

  let exemptPaths = DEFAULTS.exemptPaths;
  if (config.exemptPaths !== undefined) {
    if (Array.isArray(config.exemptPaths) && config.exemptPaths.every((x) => typeof x === 'string')) {
      exemptPaths = config.exemptPaths;
    } else {
      warn('Invalid exemptPaths (expected string[]). Falling back to defaults.');
    }
  }

  let watchedDocs = DEFAULTS.watchedDocs;
  if (config.watchedDocs !== undefined) {
    if (config.watchedDocs && typeof config.watchedDocs === 'object' && !Array.isArray(config.watchedDocs)) {
      watchedDocs = config.watchedDocs;
    } else {
      warn('Invalid watchedDocs (expected object). Falling back to defaults.');
    }
  }

  let memoryCap = DEFAULTS.memoryCap;
  if (config.memoryCap !== undefined) {
    if (config.memoryCap && typeof config.memoryCap === 'object' && !Array.isArray(config.memoryCap)) {
      memoryCap = { ...DEFAULTS.memoryCap, ...config.memoryCap };
    } else {
      warn('Invalid memoryCap (expected object). Falling back to defaults.');
    }
  }

  let unsolicitedMarkdownAction = DEFAULTS.unsolicitedMarkdownAction;
  if (config.unsolicitedMarkdownAction !== undefined) {
    if (typeof config.unsolicitedMarkdownAction === 'string' && VALID_ACTIONS.has(config.unsolicitedMarkdownAction)) {
      unsolicitedMarkdownAction = config.unsolicitedMarkdownAction;
    } else {
      warn(`Invalid unsolicitedMarkdownAction "${config.unsolicitedMarkdownAction}" (expected "ask"|"deny"|"allow"). Falling back to "ask".`);
    }
  }
  if (config.blockUnsolicitedMarkdown === false) {
    unsolicitedMarkdownAction = 'allow';
  }

  return {
    exemptPaths,
    watchedDocs,
    memoryCap,
    unsolicitedMarkdownAction
  };
}

function readFileSafe(f) {
  try { return fs.readFileSync(f, 'utf8'); } catch (_) { return null; }
}

function measure(text) {
  const clean = String(text || '').replace(/\r/g, '');
  const lines = clean.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return { chars: clean.length, lines: lines.length };
}

function stripFrontmatter(text) {
  return String(text || '')
    .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/, '')
    .replace(/^\s*(modified|created|updated)\s*:.*$/gm, '');
}

function findHits(text) {
  const out = [];
  const body = stripFrontmatter(text);
  for (const [re, label] of DISALLOWED_PATTERNS) {
    for (const m of body.matchAll(re)) {
      out.push(label + '\u0000' + m[0]);
    }
  }
  return out;
}

function findNewlyAddedHit(nextText, prevText) {
  const prevCounts = {};
  for (const k of findHits(prevText)) prevCounts[k] = (prevCounts[k] || 0) + 1;
  for (const k of findHits(nextText)) {
    if (prevCounts[k]) prevCounts[k]--;
    else return k.split('\u0000');
  }
  return null;
}

function classify(absPath, rootDir, cfg) {
  const normalized = toSlash(absPath);
  if (/\/\.claude\/projects\/[^/]+\/memory\/[^/]+\.md$/i.test(normalized)) {
    return { type: 'memory', cap: cfg.memoryCap, name: 'auto-memory ' + normalized.split('/').pop() };
  }
  const rel = toSlash(path.relative(rootDir, absPath));
  if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) return { type: 'outside' };
  const cmpRel = process.platform === 'win32' ? rel.toLowerCase() : rel;
  const isExempt = cfg.exemptPaths.some((e) => {
    const normE = toSlash(e);
    const cmpE = process.platform === 'win32' ? normE.toLowerCase() : normE;
    return cmpE.endsWith('/') ? cmpRel.startsWith(cmpE) : cmpRel === cmpE;
  });
  if (isExempt) return { type: 'exempt' };

  for (const [docKey, cap] of Object.entries(cfg.watchedDocs || {})) {
    const normKey = toSlash(docKey);
    const matches = process.platform === 'win32'
      ? cmpRel === normKey.toLowerCase()
      : rel === normKey;
    if (matches) {
      return { type: 'doc', cap, name: rel, rel };
    }
  }
  return { type: 'other', rel };
}

function applyEdits(current, toolName, toolInput) {
  if (toolName === 'Write') {
    return { after: String(toolInput.content || ''), matchedAll: true };
  }
  let after = current || '';
  let matchedAll = true;
  const edits = toolName === 'MultiEdit' ? (toolInput.edits || []) : [toolInput];
  for (const e of edits) {
    const oldStr = String(e.old_string || '');
    const newStr = String(e.new_string || '');
    if (oldStr && after.includes(oldStr)) {
      after = e.replace_all
        ? after.split(oldStr).join(newStr)
        : after.slice(0, after.indexOf(oldStr)) + newStr + after.slice(after.indexOf(oldStr) + oldStr.length);
    } else if (!oldStr && newStr) {
      after += newStr;
    } else if (oldStr) {
      matchedAll = false;
    }
  }
  return { after, matchedAll };
}

function evaluate(toolName, toolInput, opts = {}) {
  const fp = toolInput && toolInput.file_path;
  if (!fp) return null;
  const rootDir = opts.rootDir ? path.resolve(opts.rootDir) : resolveRoot(opts.cwd);
  const cfg = opts.config || loadConfig(rootDir);
  const abs = path.resolve(rootDir, String(fp));
  const kind = classify(abs, rootDir, cfg);
  if (kind.type === 'outside' || kind.type === 'exempt') return null;

  const current = readFileSafe(abs);
  if (kind.type === 'other') {
    if (current !== null) return null;
    const action = cfg.unsolicitedMarkdownAction || 'ask';
    if (action === 'allow') return null;
    const base = kind.rel.split('/').pop();
    const isSkill = /^\.claude\/skills\/[^/]+\/SKILL\.md$/i.test(kind.rel);
    const isStandard = /^(README|LICENSE|CHANGELOG|CONTRIBUTING)\.md$/i.test(base);
    const isDocExt = /\.(md|txt|rst|adoc)$/i.test(base);
    const hasNoExt = !path.extname(base);
    const isSpamName = /(^|[^a-z])(plan|progress|report|summary|notes)([^a-z]|$)/i.test(base);
    if (!isSkill && !isStandard && (/\.md$/i.test(base) || ((isDocExt || hasNoExt) && isSpamName))) {
      const decision = action === 'deny' ? 'deny' : 'ask';
      const reason = decision === 'ask'
        ? `Confirm creating new document (${kind.rel}). Approve if requested, or deny to keep updates in chat.`
        : `Blocked unsolicited document creation (${kind.rel}). Report updates in chat instead.`;
      return { decision, reason };
    }
    return null;
  }

  const { after, matchedAll } = applyEdits(current, toolName, toolInput);

  const fullHit = findNewlyAddedHit(after, current || '');
  if (fullHit) {
    return {
      decision: 'deny',
      reason: `Disallowed pattern (${fullHit[0]}) in ${kind.name}: "${fullHit[1].slice(0, 40)}"`
    };
  }

  if (!matchedAll && toolName !== 'Write') {
    const edits = toolName === 'MultiEdit' ? (toolInput.edits || []) : [toolInput];
    for (const e of edits) {
      const fallbackHit = findNewlyAddedHit(String(e.new_string || ''), String(e.old_string || ''));
      if (fallbackHit) {
        return {
          decision: 'deny',
          reason: `Disallowed pattern (${fallbackHit[0]}) in ${kind.name}: "${fallbackHit[1].slice(0, 40)}"`
        };
      }
    }
  }

  const nextSize = measure(after);
  const prevSize = measure(current || '');
  const cap = kind.cap || {};
  const over = (cap.chars && nextSize.chars > cap.chars) || (cap.lines && nextSize.lines > cap.lines);
  if (over && (nextSize.chars > prevSize.chars || nextSize.lines > prevSize.lines || current === null)) {
    return {
      decision: 'deny',
      reason: `${kind.name} exceeds size cap: ${nextSize.chars} chars / ${nextSize.lines} lines (limit ${cap.chars || '-'} chars / ${cap.lines || '-'} lines). Trim redundant text in place.`
    };
  }
  return null;
}

function judge(toolName, toolInput, opts = {}) {
  const res = evaluate(toolName, toolInput, opts);
  return res ? res.reason : null;
}

function checkFile(filePath, opts = {}) {
  const rootDir = opts.rootDir ? path.resolve(opts.rootDir) : resolveRoot(opts.cwd);
  const cfg = opts.config || loadConfig(rootDir);
  const abs = path.resolve(rootDir, filePath);
  const kind = classify(abs, rootDir, cfg);
  const content = readFileSafe(abs);
  if (content === null) return { ok: false, msg: `FAIL ${filePath}: unreadable` };
  if (!kind.cap) return { ok: true, msg: `SKIP ${filePath}: not watched` };
  const hits = findHits(content);
  const sz = measure(content);
  const cap = kind.cap;
  const issues = [];
  if (hits.length) {
    issues.push(`${hits.length} pattern hit(s) (${hits.slice(0, 3).map((x) => x.split('\u0000')[1].slice(0, 30)).join(' | ')})`);
  }
  if ((cap.chars && sz.chars > cap.chars) || (cap.lines && sz.lines > cap.lines)) {
    issues.push('exceeds size cap');
  }
  const ok = issues.length === 0;
  return {
    ok,
    msg: `${ok ? 'PASS' : 'FAIL'} ${filePath} (${sz.chars} chars / ${sz.lines} lines)${issues.length ? ' — ' + issues.join(', ') : ''}`
  };
}

if (require.main === module) {
  if (process.argv[2] === '--check') {
    const targets = process.argv.slice(3);
    const rootDir = resolveRoot();
    const cfg = loadConfig(rootDir);
    const list = targets.length > 0
      ? targets
      : Object.keys(cfg.watchedDocs || {}).filter((f) => fs.existsSync(path.resolve(rootDir, f)));
    if (list.length === 0) {
      console.log('No watched files found to check. Usage: claude-doc-guard --check <file...>');
      process.exit(0);
    }
    let failures = 0;
    for (const f of list) {
      const res = checkFile(f, { rootDir, config: cfg });
      if (!res.ok) failures++;
      console.log(res.msg);
    }
    process.exit(failures ? 1 : 0);
  }

  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch (_) {}
  let payload;
  try { payload = JSON.parse(raw); } catch (_) { process.exit(0); }

  const toolName = String(payload.tool_name || '');
  if (!/^(Write|Edit|MultiEdit)$/.test(toolName)) process.exit(0);

  const result = evaluate(toolName, payload.tool_input || {}, { cwd: payload.cwd });
  if (!result) process.exit(0);

  if (result.decision === 'ask') {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: `[doc-guard] ${result.reason}`
      }
    }) + '\n');
    process.exit(0);
  }

  process.stderr.write(`[doc-guard] ${result.reason}\n`);
  process.exit(2);
}

module.exports = { evaluate, judge, checkFile, loadConfig };
