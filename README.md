# claude-guard-hooks

Zero-dependency Node.js guard hooks for **Claude Code** (`PreToolUse`, `PostToolUse`, `PreCompact`, and `PostCompact`) designed for long-running coding sessions across **Windows, macOS, and Linux**.

## Requirements & Compatibility

- **Node.js**: `>= 18.0.0` (zero npm dependencies, no `jq` or `flock` required).
- **Claude Code**:
  - `doc-guard` (`PreToolUse` + `permissionDecision: "ask"`) and `read-before-edit` (`PreToolUse` / `PostToolUse`): standard Claude Code hook events.
  - `pre-compact-guard` blocking via `PreCompact` exit code `2`: requires **Claude Code v2.1.105+** (older versions ignore exit code `2` on `PreCompact`).
  - Subagent `PostCompact` isolation via `agent_id`: requires **Claude Code v2.1.336+** (main-session `PostCompact` works on earlier `PostCompact`-capable releases).

## Included Hooks

- **`hooks/doc-guard.js`** (`claude-doc-guard`, `PreToolUse` on `Write|Edit|MultiEdit`)
  - Enforces character/line caps on `CLAUDE.md`, `AGENTS.md`, `HANDOVER.md`, and Claude auto-memory files.
  - Evaluates the full resulting document (after applying `Edit`/`MultiEdit` changes) against the previous file to detect newly introduced diary timestamps (`YYYY-MM-DD HH:MM`), `Why:` / `How to apply:` boilerplate, and parenthetical `(owner, ...)` asides, including patterns formed across edit boundaries.
  - Guards against unsolicited new `.md` / document spam creation via `unsolicitedMarkdownAction`:
    - **`"ask"` (default)**: returns `PreToolUse` structured JSON (`permissionDecision: "ask"`) so Claude prompts you for one-click approval—requested docs proceed on approval while unsolicited sprawl is surfaced.
    - **`"deny"`**: hard-blocks with exit code `2`.
    - **`"allow"`**: disables new-document checks.
  - Standalone CLI check mode: `claude-doc-guard --check CLAUDE.md HANDOVER.md`.

- **`hooks/pre-compact-guard.js`** (`claude-pre-compact-guard`, `PreCompact` + `PostCompact`)
  - **`PreCompact` (`--check`)**: blocks repeat `auto` compaction attempts within `preCompactCooldownSeconds` (default: `90`s) measured from the last **completed** compaction (`PostCompact`), scoped by `session_id` and `agent_id`. Cancelled or failed attempts do not arm the cooldown.
  - **`PostCompact` (`--record`)**: records compaction completion and resets the consecutive-block counter.
  - **Consecutive-block safety valve**: after `preCompactMaxConsecutiveBlocks` (default: `2`) consecutive blocks within a cooldown window, lets the next attempt through. Manual `/compact` (`trigger !== "auto"`) and `CLAUDE_COMPACT_BYPASS=1` are always allowed.

- **`hooks/read-before-edit.js`** (`claude-read-before-edit`, `PostToolUse` + `PreToolUse` + `PostCompact`)
  - Scoped by **`session_id` + `agent_id`** so subagents in the same session do not inherit each other's read history.
  - Records a post-tool on-disk **SHA-256 fingerprint** and read coverage (`full` vs `partial` when `Read` uses `offset`/`limit`) on `PostToolUse(Read|Write|Edit|MultiEdit)`.
  - Blocks editing an existing file if the current actor has not read it, if its on-disk SHA-256 changed after the recorded fingerprint, or if a full-file `Write` overwrite (or any edit when `readBeforeEdit.requireFullRead: true`) is attempted after only a partial `Read`. New files are always allowed.
  - Resets the compacted actor's read fingerprints on **`PostCompact`** (never on a blocked/cancelled `PreCompact`).

## Installation

> **Important**: Always **merge** the `"hooks"` entries below into your existing `~/.claude/settings.json` or `.claude/settings.json`. Do **not** overwrite an existing `settings.json`, or you will erase existing permissions, MCP servers, and other hooks.

### Option A: Global install (recommended — best for Windows & multi-repo use)

```bash
npm install -g git+https://github.com/dndream/TEST.git
```

Merge the `"hooks"` block from `examples/settings.global.example.json` into `~/.claude/settings.json` (or your project's `.claude/settings.json`). Because it invokes the installed `bin` commands (`claude-doc-guard`, `claude-pre-compact-guard`, `claude-read-before-edit`), it works identically across **Windows (PowerShell, CMD, Git Bash), macOS, and Linux** regardless of working directory changes.

### Option B: Project-local install

1. Copy `hooks/` and `lib/` into `.claude/hooks/` and `.claude/lib/` (keep `hooks/` and `lib/` as sibling directories inside `.claude/`).
2. Optionally copy `guard-config.example.json` to `guard-config.json` in your repo root.
3. Merge the `"hooks"` block from `examples/settings.example.json` into `.claude/settings.json`.
   - **macOS / Linux / Git Bash**: uses `node "${CLAUDE_PROJECT_DIR}/.claude/hooks/..."`.
   - **Windows PowerShell**: `${CLAUDE_PROJECT_DIR}` does not expand in PowerShell; either use Option A (global install) or replace `"${CLAUDE_PROJECT_DIR}/..."` with `"$env:CLAUDE_PROJECT_DIR\.claude\hooks\..."`.

## Configuration (`guard-config.json`)

| Key | Default | Description |
| --- | --- | --- |
| `exemptPaths` | `["src/", "test/"]` | Repo-relative paths exempt from `doc-guard` checks |
| `watchedDocs` | `CLAUDE.md`, `AGENTS.md`, `HANDOVER.md` | Character/line caps for watched docs |
| `memoryCap` | `{ "chars": 1500, "lines": 25 }` | Size cap for Claude auto-memory files |
| `unsolicitedMarkdownAction` | `"ask"` | `"ask"` (prompt user), `"deny"` (exit 2), or `"allow"` |
| `preCompactCooldownSeconds` | `90` | Cooldown after a completed compaction (`0` disables) |
| `preCompactMaxConsecutiveBlocks` | `2` | Consecutive blocks before allowing the next attempt (`0` = unlimited) |
| `readBeforeEdit.enabled` | `true` | Enable or disable `read-before-edit` |
| `readBeforeEdit.resetOnCompact` | `true` | Clear actor read fingerprints on `PostCompact` |
| `readBeforeEdit.requireFullRead` | `false` | When `true`, also blocks `Edit`/`MultiEdit` after partial `Read` (`Write` always requires full `Read`) |

### Environment Variables & State Storage

- `CLAUDE_GUARD_ROOT` / `CLAUDE_PROJECT_DIR`: overrides project root resolution (`CLAUDE_GUARD_ROOT` > `CLAUDE_PROJECT_DIR` > payload `cwd` > `process.cwd()`).
- `CLAUDE_GUARD_CONFIG`: custom path to `guard-config.json`.
- `CLAUDE_GUARD_STATE_DIR`: base directory for per-actor state files (each hook isolates its own subdirectory: `<dir>/pre-compact/` and `<dir>/read-before-edit/`; state files are not automatically deleted).
- `CLAUDE_GUARD_LOCK_TIMEOUT_MS`: file-lock wait timeout in ms (default: `3000`). If lock acquisition or state I/O fails, hooks emit a warning to `stderr` and degrade safely without mutating state.
- `CLAUDE_COMPACT_COOLDOWN_SEC`, `CLAUDE_COMPACT_MAX_CONSECUTIVE_BLOCKS`, `CLAUDE_COMPACT_BYPASS=1`: runtime overrides for `pre-compact-guard`.

## Known Limitations

- **State retention and abandoned locks**: State files are intentionally not automatically removed, to avoid deleting unrelated or active files. If needed, stop all Claude Code sessions and hooks using this state directory before manually removing only this package's state files. After a crash, an abandoned `.lock` may also require manual removal after confirming no process still owns it. The hooks respect the configured lock timeout and fail open; they never reclaim a lock solely because of its age.

- **Compaction recovery trade-off**: Claude Code's `PreCompact` input does not distinguish routine auto-compaction from an urgent context-limit recovery compaction. Blocking an auto-compaction during the cooldown window can therefore delay or cause a context-limit turn failure until the safety valve triggers, the cooldown expires, or you run `/compact` manually (or set `CLAUDE_COMPACT_BYPASS=1`).
- **Post-Read fingerprint timing**: `read-before-edit` hashes the file on disk when `PostToolUse` runs right after `Read` finishes. It detects external modifications occurring after `PostToolUse`, but cannot observe a concurrent write that happens in the brief interval between `Read`'s internal read and the `PostToolUse` callback.
- **Fail-open on lock/state I/O errors**: If a state directory is unwritable or lock acquisition times out, `pre-compact-guard` and `read-before-edit` log a warning and allow the action rather than corrupting state or deadlocking the session.

## Testing

```bash
npm test
```

## License

MIT
