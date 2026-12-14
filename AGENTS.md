# AGENTS.md — Herdr Collie AI Agent Guidelines

This document provides critical architectural context, invariants, and operational rules for AI coding agents (Claude Code, Antigravity, Cursor Agent, Copilot, etc.) working on the **Herdr Collie** codebase.

---

## 1. Project Overview & Role

**Herdr Collie** is a VS Code extension that bridges Visual Studio Code with the **Herdr** multi-agent CLI/TUI platform. It enables developers to:
- Launch and orchestrate AI agents inside isolated Git worktrees and multi-agent swarm playbooks.
- Monitor agent swarm states via an Attention Queue, Focus History, actionable Virtual Document Peek (`herdr-peek`), and StatusBar HUDs.
- Share rich editor context (code selections, hover symbols, diagnostics, SCM diffs, and terminal outputs) and open files from Herdr terminal links.
- Conduct inline code reviews with checkpoints, rollbacks, and structured diff-to-prompt feedback dispatch.

---

## 2. Essential Commands

Always use `pnpm` (version 10) for package management:

```bash
# Dependencies & Setup
pnpm install

# Build & Compilation
pnpm run typecheck         # Fast TypeScript check without emitting files (`tsc --noEmit -p ./`)
pnpm run compile           # TypeScript compile check (`tsc -p ./`)
pnpm run build             # Production bundle via esbuild into dist/extension.js
pnpm run watch             # TypeScript watch mode for development

# Testing & Unified Verification
pnpm run verify            # Standard agent verification gate (`typecheck` + all tests)
pnpm test                  # Runs all tests (Unit + Integration)
pnpm run test:unit         # Unit tests only (`mocha -r ts-node/register 'src/test/unit/**/*.test.ts'`)
pnpm run test:integration  # Integration tests only (`mocha -r ts-node/register 'src/test/integration/**/*.test.ts'`)

# Packaging & Verification
pnpm run package           # Packages extension into .vsix bundle via @vscode/vsce
pnpm run verify:package    # Packages .vsix and asserts total size stays under 500 KB
```

---

## 3. Architecture & Key Modules Map

Keep command handlers inside `src/commands/` and shared helpers inside their dedicated modules—do not bloat `src/extension.ts` with inline business logic.

```
src/
├── extension.ts               # Extension entrypoint, lifecycle wiring, Workspace Trust & session orchestration
├── commands/
│   ├── types.ts               # Shared command dependency context types
│   ├── contextCommands.ts     # Context sharing commands (selection, hover, diagnostics, SCM, terminal)
│   ├── reviewCommands.ts      # Inline review, diff, checkpoint, rollback, and worktree review commands
│   ├── sessionCommands.ts     # Session/workspace/agent/tab, Focus History, Attention, and Peek commands
│   └── worktreeCommands.ts    # Worktree launch, swarm playbook, merge, remove, PR, conflict radar commands
├── socketClient.ts            # Unix domain socket NDJSON client, snapshot cache, and RPC request/event bridge
├── herdrBridge.ts             # VS Code terminal integration, title/session matching, auto-restore, Windows herdr path detection
├── executors.ts               # Safe CLI execution wrappers (execHerdr, runGitCmd, process tree inspection)
├── configManager.ts           # Embedded TOML config sync & HERDR_CONFIG_PATH lifecycle
├── workspaceTrust.ts          # Restricted Mode guards (isWorkspaceTrusted, ensureWorkspaceTrustedForAction)
├── parsers.ts                 # Resilient CLI JSON, OSC 7501 status, and snapshot parsers
├── formatters.ts              # Markdown context formatters, code-fence escaping, linear-time control-sequence stripping
├── gitContext.ts              # Git repo root, diff, branch history, and URI/directory helpers
├── worktreeManager.ts         # Git worktree lifecycle, shell-aware quoting, bootstrap, scorecards, GH/PR, rollback
├── swarmPlaybooks.ts          # Multi-agent playbooks (Best-of-N, Implementer + Reviewer) with failure rollback
├── conflictRadar.ts           # Cross-worktree overlapping edit detector, FileDecorationProvider & alerts (bare-repo safe)
├── agentHUD.ts                # Real-time Attention HUD: status bar, approvals, auto-verify diagnostics loop
├── attentionTracker.ts        # Pure Attention Queue state machine, unread done/error tracking, cyclic jump
├── focusHistory.ts            # Focus History back/forward stack and debounced snapshot coordinator
├── agentPeekProvider.ts       # Actionable Virtual Document provider (`herdr-peek:` scheme) for live agent output
├── workspaceHUD.ts            # Status bar active workspace indicator & switcher
├── sidebarProviders.ts        # TreeDataProviders for Sessions, Workspaces, and Agents views
├── workspaceDragAndDrop.ts    # Drag-and-drop reordering for Herdr workspace tree view
├── reviewManager.ts           # Visual review: inline comments, checkpoints, rollback, diff-to-prompt
├── microTaskManager.ts        # Micro-task delegation: CodeLens, QuickFix, specificity-ranked agent dispatch
├── terminalShellManager.ts    # VS Code Terminal Shell Integration failure capture & QuickFix dispatch
├── terminalLinkProvider.ts    # Terminal link provider resolving file paths from active Herdr pane CWD
└── test/
    ├── helpers/
    │   └── mockVscode.ts      # Complete in-memory mock for VS Code API (for headless testing)
    ├── unit/                  # Fast, isolated unit tests + manifest/l10n/trust/repo invariant checks
    └── integration/           # Multi-module integration tests (Socket, SCM, Worktrees, HUD, Focus & Peek)
```

---

## 4. Strict Invariants & Engineering Rules

### A. Testing Invariant (Headless Node.js Execution)
- All unit and integration tests run directly in Node.js without the VS Code Electron binary.
- **Rule**: Any test file or helper that depends on `vscode` APIs **MUST** import `../helpers/mockVscode` as its **very first import line**:
  ```typescript
  import '../helpers/mockVscode'; // Must be first to install global mock
  ```
- Inspect `src/test/helpers/mockVscode.ts` before adding tests, and call `resetMockState()` in `beforeEach` to prevent cross-test contamination.
- Do not double-encode virtual document URIs (such as `herdr-peek:`); align URI construction with `MockUri.toString()` behavior.

### B. Workspace Trust (Restricted Mode) Guards
- **Rule**: In an untrusted workspace (`isWorkspaceTrusted(vscode) === false`), **never** run background CLI commands, spawn daemons, connect/auto-start Herdr servers, write config files, mutate `HERDR_CONFIG_PATH`, or execute Git commands.
- Guard all user-initiated actions that invoke external CLIs, spawn agents, or mutate Git state with `await ensureWorkspaceTrustedForAction(vscode)`.
- Whenever you add `"restricted": true` to a setting in `package.json`, you **MUST** also add that exact key to `capabilities.untrustedWorkspaces.restrictedConfigurations` (verified dynamically by `src/test/unit/workspaceTrust.test.ts`).

### C. Shell, Cross-Platform (Windows/POSIX) & ReDoS Safety
- **Rule**: Never interpolate unsanitized strings directly into shell commands.
- Use `execHerdr(args, options)` or `runGitCmd(args, cwd)` which pass discrete argument arrays to `execFile`.
- When building terminal launch commands (`buildAgentLaunchCommand` / `quoteForShell`), always pass `platform` and `shellHint` so POSIX, PowerShell (including Unicode curly single quotes), and `cmd.exe` are quoted properly. On Windows, if `detectShellQuotingKind(platform, shellHint)` returns `null`, **omit untrusted prompt interpolation** rather than guessing shell quoting.
- Validate all user-supplied branch names (`validateBranchName`), session names (`validateSessionName`), and pane/agent IDs to reject option injection (leading `-`) or path traversal (`../`).
- **ReDoS & Input Bounds**: Avoid quadratic/catastrophic-backtracking regexes (e.g. `[\s\S]*?` across arbitrary logs). Bound external inputs (GitHub Issue bodies, CI logs, socket buffers capped at 5 MB) before running `stripTerminalControlSequences` or regexes.
- Detect missing CLI executables via `ENOENT` / exit code `127`—never by substring-matching `"not found"` in stderr.

### D. Async Race, Sequence & Lifecycle Guards
- **Rule**: Every async refresh, fetch, or session-scoped CLI callback must guard against stale completion:
  - Increment a monotonic sequence counter (`refreshSequence`, `fetchSeq`) on new requests **and** on `disconnect` / `dispose`, and bail out if the sequence changed or `isDisposed` is true.
  - Capture mutable session state (`const targetSession = activeSidebarSession`) before async calls and verify `activeSidebarSession === targetSession` before mutating state or refreshing UI.
  - Wrap callback-based command flows in `Promise` where callers `await` completion, and clean up indicators/timers when terminals or views close (`onDidCloseTerminal`, `dispose()`).

### E. Environment Variables & IPC Fallback Rules
- In `execHerdr`, preserve caller-supplied `options.env` overrides on top of `process.env` (never overwrite them with `process.env`), while stripping nested `HERDR_*` session variables.
- In `configManager.ts`, capture `originalEnvConfigPath` on first sync before any mutation; when `hideHerdrSidebar` is disabled and no original path existed, use `environmentVariableCollection.clear()` rather than `delete('HERDR_CONFIG_PATH')` so the user's shell environment is not wiped.
- When falling back from a newer Socket RPC method (e.g. `pane.send_input`) to a legacy method, fall back **only** on unsupported-method errors (`unknown method` / `method not found` / `-32601`)—never swallow genuine runtime/transport errors.

### F. Git, Worktree & Path Comparison Safety
- Compare workspace/worktree paths using `safeRealPath(...)` + `isSameOrSubPath(...)` (preferring deeper/more specific path matches when ranking agents by `preferredCwd`).
- Handle bare-repository worktree layouts (skip `bare` entries when resolving the main repo root).
- Any multi-step Worktree or Swarm provisioning must roll back partially created worktrees, copied `.env*` files, and newly created branches on failure.
- In `rollbackReviewCheckpoint`, preserve the exact order (`git clean -fd` before `git read-tree` when restoring staged/unstaged boundaries) and protect `.env*` / `.vscode/*`.

### G. Prompt Injection & Code Fence Escaping
- When formatting user code or file snippets into Markdown prompts for AI agents in `formatters.ts`, always use `formatCodeFence(content, language)`:
  - If the content contains triple backticks (` ``` `), the fence dynamically expands to ` ```` ` or more to prevent prompt breakout.

### H. Localization (l10n / NLS), Manifest & License Header Parity
- **Rule**: Never hardcode user-facing UI strings; always wrap with `l10n.t(...)` from `@vscode/l10n`.
- Maintain 100% parity (and zero unused keys) across:
  - Manifest NLS: `package.nls.json`, `package.nls.ja.json`, `package.nls.zh-cn.json`
  - Runtime Bundles: `l10n/bundle.l10n.json`, `l10n/bundle.l10n.ja.json`, `l10n/bundle.l10n.zh-cn.json`
- Every `.ts` file under `src/` (including tests) **MUST** begin with the MIT license header:
  ```typescript
  /*
   * Copyright (c) 2026 Herdr Collie Authors
   * Licensed under the MIT License.
   */
  ```
- Parity, command wiring, restricted settings, and license headers are automatically enforced by `l10n.test.ts`, `keybindings.test.ts`, `workspaceTrust.test.ts`, and `repoInvariants.test.ts`.

### I. Packaging & File Exclusion Rules
- Always keep `.vscodeignore` clean (exclude `.pnpm-store`, `.worktrees`, tests, and build artifacts).
- Never commit generated `.vsix` packages or `.log` files to Git.
- Never bundle duplicate or unoptimized media into `media/`. The VSIX package size must remain under 500 KB.

---

## 5. Design Docs & Reusable Skills

- **Architecture & Living Docs**: Read `docs/architecture.md` and `AGENTS.md` as the single source of truth for system-level flows and invariants.
- **Reusable Agent Skills**: Consult `.agent/skills/` (`bug-hunt-checklist`, `headless-vscode-testing`, `vscode-manifest-workflow`) for repeatable checklists.

---

## 6. Verification Checklist for Agents

Before completing any task:
1. Run `pnpm run verify` (`typecheck` + `test:unit` + `test:integration`) and verify all tests pass—including `l10n.test.ts`, `keybindings.test.ts`, `workspaceTrust.test.ts`, and `repoInvariants.test.ts`.
2. Run `pnpm run verify:package` when manifest, bundling, or `.vscodeignore` files changed to ensure the VSIX builds cleanly under 500 KB.
