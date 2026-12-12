---
name: bug-hunt-checklist
description: Audit Herdr Collie changes and PRs against the 7 recurring bug classes identified across PR #34-#43 (async races, Windows/shell quoting, Workspace Trust & env vars, IPC fallbacks, Git/worktree rollback, ReDoS, and manifest/license invariants). Use before finalizing non-trivial changes or during code reviews.
---

# Herdr Collie Bug-Hunt & Self-Review Checklist

Run through every applicable section before finishing a feature, refactor, or bug fix.

## 1. Async Races, Sequence Guards & Lifecycle
- [ ] **Monotonic sequence counters**: Every async refresh/fetch (`AgentHUD`, `WorkspaceHUD`, `AgentPeekProvider`, etc.) captures a `seq = ++this.refreshSequence` (or `fetchSeq`) before awaiting and aborts if `this.isDisposed || seq !== this.refreshSequence`.
- [ ] **Invalidate on disconnect/dispose**: `disconnect` and `dispose()` listeners increment the sequence counter and clear pending debounce/retry timers so in-flight responses cannot overwrite cleared UI state.
- [ ] **Session capture**: Callbacks scoped to `activeSidebarSession` capture `const targetSession = activeSidebarSession` before async work and check `activeSidebarSession === targetSession` before mutating state or refreshing views.
- [ ] **Terminal/view close cleanup**: Closing a terminal or document clears associated failure indicators (`TerminalShellMonitor`), opened keys, or debounced timers (`FocusHistoryCoordinator`).
- [ ] **Awaitable callbacks**: Callback-based CLI chains inside `async` commands are wrapped in `new Promise(...)` with `try / finally { resolve(); }` so callers properly await completion.

## 2. Windows, Cross-Platform & Shell Quoting
- [ ] **Shell-aware quoting**: Terminal command builders (`buildAgentLaunchCommand`, `quoteForShell`) pass `platform` and `shellHint` (POSIX, PowerShell including Unicode curly single quotes `\u2018-\u201b`, and `cmd.exe` including trailing backslash doubling).
- [ ] **Unknown Windows shell**: When `platform === 'win32'` and `detectShellQuotingKind(platform, shellHint)` returns `null`, untrusted prompt text is **omitted** rather than interpolated.
- [ ] **Windows paths & processes**: Path/executable detection handles `.exe` / backslashes; PowerShell `Win32_Process` queries cast `ProcessId`/`ParentProcessId` to `[int]` with `$null` guards.
- [ ] **Missing CLI detection**: Detect missing binaries via `err.code === 'ENOENT'` or exit code `127`, never by matching `"not found"` in stderr.

## 3. Workspace Trust (Restricted Mode) & Environment Variables
- [ ] **Untrusted startup/background silence**: When `isWorkspaceTrusted(vscode) === false`, no background CLI, daemon auto-start, socket connect, Git scan, config file write, or `HERDR_CONFIG_PATH` mutation runs.
- [ ] **User-initiated guards**: Commands invoking CLIs, spawning agents, or mutating Git state call `await ensureWorkspaceTrustedForAction(vscode)` first.
- [ ] **Restricted setting parity**: Any setting with `"restricted": true` in `package.json` is also listed in `capabilities.untrustedWorkspaces.restrictedConfigurations`.
- [ ] **Env merge order**: `execHerdr` merges `{ ...process.env, ...(options.env || {}) }` so caller overrides win, while stripping nested `HERDR_WORKSPACE`, `HERDR_PANE_ID`, `HERDR_PANE`, `HERDR_AGENT`, `HERDR_SESSION`.
- [ ] **Preserve user `HERDR_CONFIG_PATH`**: `configManager` captures `originalEnvConfigPath` before any mutation and uses `environmentVariableCollection.clear()` (not `delete('HERDR_CONFIG_PATH')`) when restoring an unset original state.

## 4. IPC / Socket Protocol & Error Boundaries
- [ ] **Response validation**: Socket responses check buffer size limits (5 MB), match `msg.id === id`, and handle both string and object `msg.error` payloads.
- [ ] **Narrow RPC fallbacks**: Falling back from newer RPC methods (e.g. `pane.send_input`) to legacy methods happens **only** on unsupported-method errors (`unknown method` / `method not found` / `-32601`), never on transport or runtime errors.
- [ ] **Surface user-facing failures**: Failed prompt/input deliveries show an error notification instead of silently succeeding or dropping feedback.

## 5. Git, Worktrees, Paths & Rollback
- [ ] **Path comparison**: Compare worktree/workspace paths using `safeRealPath(...)` + `isSameOrSubPath(...)`. When ranking agents by `preferredCwd`, prefer deeper (more specific) path matches.
- [ ] **Bare worktree layouts**: Skip `bare` entries when resolving main repo roots or default base branches.
- [ ] **Provisioning rollback**: Mid-way failures in Worktree or Swarm creation clean up created worktrees, copied `.env*` files, and newly created branches.
- [ ] **Checkpoint rollback order**: `rollbackReviewCheckpoint` runs `git clean -fd` before `git read-tree` (when restoring staged/unstaged index boundaries) and protects `.env*` and `.vscode/*`.
- [ ] **Non-file / directory URIs**: Ignore non-`file:` URIs (`untitled:`, `herdr-peek:`) before running Git, and handle directory URIs without stepping outside the repo.

## 6. ReDoS & Input Sanitization
- [ ] **Linear-time regexes**: Never use `[\s\S]*?` or nested quantifiers over untrusted logs/stdout; use negated character classes (e.g. `[^\x1b]*`).
- [ ] **Bounded scanning**: Slice oversized external inputs (GitHub Issue bodies, CI logs) before calling `stripTerminalControlSequences`.
- [ ] **ID & ref validation**: Reject leading `-` (option injection) and `..` traversal in branch names, session names, pane IDs, agent names, and agent kinds.
- [ ] **Code fence escaping**: Format user code/snippets with `formatCodeFence(content, language)` to prevent prompt breakout.

## 7. Manifest, l10n & Repo Invariants
- [ ] Every `.ts` file under `src/` starts with the MIT license header.
- [ ] All user-facing strings use `l10n.t(...)` with 3-locale parity (`en`, `ja`, `zh-cn`) and zero unused keys.
- [ ] Run `pnpm run compile && pnpm test` before finishing.
