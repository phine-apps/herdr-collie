# Focus History Back/Forward & Actionable Virtual Document Peek Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add per-session Focus History Back/Forward navigation across Collie and TUI snapshot focus changes, and replace the static Peek `OutputChannel` with an actionable, live-updating Virtual Document (`herdr-peek:`).

**Architecture:** Extract focus navigation state (`src/focusHistory.ts`) and virtual document rendering/CodeLens (`src/agentPeekProvider.ts`) into cleanly separated, unit-testable modules wired through `src/agentHUD.ts`, `src/commands/sessionCommands.ts`, and `src/extension.ts`. Reuse Phase 1's `AttentionTracker` / `isAgentBlocked` / `sendKeysToAgent` / `sendInputToAgent` / `sendPromptToAgent` and `stripTerminalControlSequences` rather than duplicating logic.

**Tech Stack:** TypeScript, VS Code Extension API (`TextDocumentContentProvider`, `CodeLensProvider`, `QuickPick`, `setContext`, `@vscode/l10n`), Mocha + Chai (headless Node.js via `mockVscode.ts`), esbuild, pnpm 10.

**Spec:** `docs/superpowers/specs/2026-12-05-focus-history-peek-design.md`

---

## Global Constraints

- Headless Node.js tests: Every unit/integration test importing `vscode` modules MUST put `import '../helpers/mockVscode';` first and call `resetMockState()` in `beforeEach`.
- Target & shell safety: Validate sessions via `validateSessionName` / `sanitizeSessionName`, reject unsafe IDs with `isSafeCliTargetId`, and invoke `execHerdr` with discrete argument arrays and `{ skipAutoStart: true }` for peek reads.
- Workspace Trust: All interactive focus, reply, approve/deny, peek, and history commands MUST check `ensureWorkspaceTrustedForAction(vscode)`.
- Localization parity: Wrap all user-facing strings in `l10n.t(...)` / `%...%` across `package.nls*.json` and `l10n/bundle.l10n*.json` (`en`, `ja`, `zh-cn`), verified by `src/test/unit/l10n.test.ts`.
- Keybindings & menus: Preserve `herdr-collie.acknowledgeAllAgents` at `view/title` `navigation@3` (`keybindings.test.ts`). Use `ctrl+alt+h left` / `ctrl+alt+h right` for US + JIS compatibility.
- VSIX packaging: Keep packaged `.vsix` under 500 KB with clean `.vscodeignore`.

## Review Focus

1. Multi-pane workspace coalesce vs subsequent pane switch: `attach` workspace `ws-1` -> snapshot resolves initial `ParsedAgent` `ws-1:p1` within 1000ms (upgrades top entry in-place) -> user switches in TUI to `ws-1:p2` -> `Focus Back` MUST attach `ws-1:p1`, NOT stay stuck on `ws-1:p2` via `workspace focus ws-1`.
2. Stale deleted target & echo suppression on Back/Forward: When Back skips closed entries `p-dead` to land on `p-alive`, dead entries are pruned and the post-attach snapshot echo within 800ms MUST NOT re-push `p-alive` or clobber Forward history.
3. Malformed / traversal Peek URIs & cross-session reply routing: `parseAgentPeekUri` MUST reject encoded traversal (`..`), empty segments, wrong scheme/suffix, or `-flag` targets; `replyFromPeek` / `approveFromPeek` on a non-active session MUST NOT send over the wrong session's active socket.
4. Overlapping `refreshPeekOutput` / `changePeekLines` requests: Out-of-order older `execHerdr` responses with stale `fetchSeq` MUST be discarded cleanly without reverting newer lines or output.
5. Lifecycle & timer cleanup: Closing the last `herdr-peek` editor (`onDidCloseTextDocument`) removes cached state, while pending `400ms` deferred post-reply refresh timers are cancelled on close/dispose so disposed tabs never resurrect state.

---

## File Structure

- **Create**: `src/focusHistory.ts` — Pure `FocusHistory` stack + `FocusHistoryCoordinator` debounced snapshot observer
- **Create**: `src/agentPeekProvider.ts` — `AgentPeekProvider` (`TextDocumentContentProvider`, `CodeLensProvider`, URI codec, ANSI output cache, live HUD sync)
- **Modify**: `src/formatters.ts:792` — Export `stripTerminalControlSequences`
- **Modify**: `src/agentHUD.ts:186-205,429-432,997-1107` — Add `onDidUpdateSnapshot`, `getLatestRawAgents()`, `getLatestSnapshot()`, public `sendKeyActionToAgent()`, `sendReplyInputToAgent()`, `sendPromptToAgentPublic()`
- **Modify**: `src/commands/types.ts` — Add optional `focusHistory?`, `focusHistoryCoordinator?`, `agentPeekProvider?` on `CommandContext`
- **Modify**: `src/commands/sessionCommands.ts` — Update `peekAgentOutput` to `AgentPeekProvider`; register Focus Back/Forward/History & Peek action commands
- **Modify**: `src/extension.ts` — Instantiate `FocusHistory` + `FocusHistoryCoordinator` + `AgentPeekProvider`, wire `openOrAttachTerminal` + `onDidUpdateSnapshot` + context keys + `onDidCloseTextDocument`
- **Modify**: `package.json`, `package.nls*.json`, `l10n/bundle.l10n*.json` — Commands, `ctrl+alt+h left`/`right`, `view/title`, `editor/title`, `commandPalette`
- **Tests**: `src/test/helpers/mockVscode.ts`, `src/test/unit/focusHistory.test.ts`, `src/test/unit/agentPeekProvider.test.ts`, `src/test/unit/commands.test.ts`, `src/test/unit/keybindings.test.ts`, `src/test/integration/focusAndPeekIntegration.test.ts`

---

### Task 1: Pure Focus History State Machine & Coordinator (`src/focusHistory.ts`)

**Files:**
- Create: `src/focusHistory.ts`
- Test: `src/test/unit/focusHistory.test.ts`

**Interfaces:**
- Consumes: `HerdrSessionSnapshot` (`src/socketClient.ts`), `ParsedAgent` (`src/parsers.ts`), `isSafeCliTargetId` & `sanitizeSessionName` (`src/socketClient.ts`)
- Produces:
  - `export type FocusSource = 'collie' | 'snapshot'`
  - `export interface FocusHistoryTarget { sessionName: string; target: string; isAgent: boolean; displayLabel: string; workspaceId?: string; tabId?: string; }`
  - `export interface FocusHistoryEntry extends FocusHistoryTarget { recordedAt: number; source: FocusSource; coalescedFromWorkspaceId?: string; }`
  - `export interface FocusHistoryStateSummary { canGoBack: boolean; canGoForward: boolean; length: number; cursor: number; }`
  - `export class FocusHistory`: `recordCollieAttach(target, nowMs?)`, `observeSnapshotFocus(target, nowMs?)`, `beginProgrammaticNavigation(sessionName, target, nowMs?)`, `endProgrammaticNavigation(sessionName, nowMs?)`, `isNavigatingProgrammatically(sessionName)`, `navigate(direction: 'back' | 'forward', sessionName, isTargetLive?)`, `navigateToIndex(sessionName, index, isTargetLive?)`, `getEntries(sessionName)`, `getSummary(sessionName)`, `clearSession(sessionName)`, `reset()`
  - `export function extractSnapshotFocusTarget(snapshot, agents, sessionName): FocusHistoryTarget | null`
  - `export class FocusHistoryCoordinator`: debounced (`250ms` default, injectable) snapshot scheduler + `cancelPending(sessionName?)` + `dispose()`

- [ ] **Step 1: Write the failing unit tests in `src/test/unit/focusHistory.test.ts`**

Cover all core invariants and Review Focus items 1 & 2 (no `vscode` dependency needed here):
- `recordCollieAttach` validates `isSafeCliTargetId`, ignores empty/unsafe IDs (`-evil`, `../x`), deduplicates consecutive identical targets, truncates forward stack on diverge, enforces `MAX_HISTORY_ENTRIES = 50`.
- Per-session stack isolation (`vscode` vs `work` histories independent).
- Workspace→first-agent coalescing: pushing `{ isAgent: false, target: 'ws-1', workspaceId: 'ws-1' }` then `observeSnapshotFocus` `{ isAgent: true, target: 'ws-1:p1', workspaceId: 'ws-1' }` within `1000ms` upgrades top entry in-place to `ws-1:p1`; re-attaching `ws-1` without switching panes does not duplicate; switching later to `ws-1:p2` pushes `ws-1:p2` and `navigate('back')` returns `ws-1:p1`. Non-agent shell pane (when `isAgent: false` stays) does NOT upgrade to `isAgent: true`.
- `navigate('back'/'forward')` skips deleted targets via `isTargetLive`, prunes them cleanly, and updates cursor accurately.
- Programmatic navigation lock + `800ms` post-navigation echo window suppresses duplicate `observeSnapshotFocus` / `recordCollieAttach` entries without truncating forward history.
- `FocusHistoryCoordinator` debounces rapid snapshot updates (`delayMs`), flushes only settled focus target, and cancels immediately on `cancelPending` / `beginProgrammaticNavigation`.

- [ ] **Step 2: Run unit test to verify it fails**

Run: `npx mocha -r ts-node/register src/test/unit/focusHistory.test.ts`
Expected: FAIL with module not found (`Cannot find module '../../focusHistory'`).

- [ ] **Step 3: Implement `src/focusHistory.ts`**

Implement `FocusHistory`, `extractSnapshotFocusTarget`, and `FocusHistoryCoordinator` matching the interfaces above, with constants `MAX_HISTORY_ENTRIES = 50`, `FOCUS_SETTLE_DELAY_MS = 250`, `WORKSPACE_AFFINITY_MS = 1000`, and `ECHO_SUPPRESSION_MS = 800`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx mocha -r ts-node/register src/test/unit/focusHistory.test.ts`
Expected: All tests in `focusHistory.test.ts` PASS.

- [ ] **Step 5: Commit Task 1**

```bash
git add src/focusHistory.ts src/test/unit/focusHistory.test.ts
git commit -m "feat: add FocusHistory state machine and debounced snapshot coordinator"
```

---

### Task 2: Actionable Virtual Document Peek (`src/agentPeekProvider.ts`) & `AgentHUD` Dispatch Hooks

**Files:**
- Modify: `src/formatters.ts:792` (export `stripTerminalControlSequences`)
- Modify: `src/agentHUD.ts:180-210,425-433,997-1107`
- Modify: `src/test/helpers/mockVscode.ts`
- Create: `src/agentPeekProvider.ts`
- Test: `src/test/unit/agentPeekProvider.test.ts`

**Interfaces:**
- Consumes: `stripTerminalControlSequences` (`src/formatters.ts`), `isAgentBlocked` & `ParsedAgent` (`src/parsers.ts`), `execHerdr` (`src/executors.ts`), `HerdrSocketClient`, `isSafeCliTargetId`, `validateSessionName` (`src/socketClient.ts`), `AgentHUD`
- Produces:
  - `src/formatters.ts`: `export function stripTerminalControlSequences(raw: string): string`
  - `src/agentHUD.ts`:
    - `public readonly onDidUpdateSnapshot: vscode.Event<{ snapshot: HerdrSessionSnapshot | null; agents: ParsedAgent[]; sessionName: string }>`
    - `public getLatestRawAgents(): ParsedAgent[]`
    - `public getLatestSnapshot(): HerdrSessionSnapshot | null`
    - `public async sendKeyActionToAgent(agentId: string, keys: string[], sessionName?: string): Promise<boolean>`
    - `public async sendReplyInputToAgent(agentId: string, text: string, keys?: string[], sessionName?: string): Promise<boolean>`
    - `public async sendPromptToAgentPublic(agentId: string, prompt: string, cwd?: string, sessionName?: string): Promise<boolean>`
  - `src/agentPeekProvider.ts`:
    - `export const AGENT_PEEK_SCHEME = 'herdr-peek'`
    - `export type PeekLineCount = 50 | 200 | 500`
    - `export function buildAgentPeekUri(sessionName: string, agentId: string): vscode.Uri`
    - `export function parseAgentPeekUri(uri: vscode.Uri): { sessionName: string; agentId: string } | null`
    - `export class AgentPeekProvider implements vscode.TextDocumentContentProvider, vscode.CodeLensProvider, vscode.Disposable`:
      - `openPeek(agentId: string, sessionName: string, lines?: PeekLineCount): Promise<boolean>`
      - `refreshPeek(uri: vscode.Uri): Promise<boolean>`
      - `setPeekLines(uri: vscode.Uri, lines: PeekLineCount): Promise<boolean>`
      - `scheduleDeferredRefresh(uri: vscode.Uri, delayMs?: number): void`
      - `syncAgentMetadata(sessionName: string, agents: ParsedAgent[]): void`
      - `handleDocumentClosed(uri: vscode.Uri, openDocumentUris?: readonly vscode.Uri[]): void`
      - `getCachedState(uri: vscode.Uri): Readonly<PeekDocumentState> | undefined`
      - `provideTextDocumentContent(uri: vscode.Uri): string`
      - `provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[]`

- [ ] **Step 1: Extend `src/test/helpers/mockVscode.ts` with Document Provider & Editor APIs**

Add mock tracking to `mockState`: `registeredTextDocumentContentProviders: Map<string, any>`, `openedTextDocuments: Array<{ uri: any; content: string; lineCount: number }>`, `shownDocuments: any[]`, `closeTextDocumentListeners: Array<(doc: any) => void>`, `activeTextEditor: any`. Reset all in `resetMockState()`, and implement `workspace.registerTextDocumentContentProvider`, `workspace.openTextDocument`, `workspace.onDidCloseTextDocument`, `window.showTextDocument`, and `window.activeTextEditor` getter/setter + `mockState.openTextDocuments` helper for `.textDocuments` cleanup checks.

- [ ] **Step 2: Export `stripTerminalControlSequences` and add public `AgentHUD` snapshot event & reply/key dispatch methods**

- In `src/formatters.ts:792`, confirm `stripTerminalControlSequences` is already exported (or export if needed — verify line 792 already has `export function stripTerminalControlSequences`, skip if already exported and note directly).
- In `src/agentHUD.ts`, add `_onDidUpdateSnapshot` fired in `refresh()` after `processAgentStateTransitions` (and expose `getLatestRawAgents()` / `getLatestSnapshot()`).
- Expose `sendKeyActionToAgent`, `sendReplyInputToAgent`, and `sendPromptToAgentPublic` wrapping the existing private helpers, passing `sessionName === this.getSessionName() ? this.socketClient : undefined` as `socketOverride` so cross-session actions never route to the active session's socket.

- [ ] **Step 3: Write failing unit tests in `src/test/unit/agentPeekProvider.test.ts`**

Cover:
- `buildAgentPeekUri` & `parseAgentPeekUri` round-trip, rejection of traversal (`../bad`), `-evil` IDs, wrong scheme, missing `.log` suffix (Review Focus #3).
- `openPeek` calls `execHerdr(['--session', s, 'agent', 'read', id, '--source', 'recent-unwrapped', '--lines', '50'], { skipAutoStart: true })`, strips ANSI CSI/OSC sequences via `stripTerminalControlSequences`, opens same canonical URI in `openTextDocument` + `showTextDocument`.
- `setPeekLines` (200 / 500) updates the SAME canonical URI rather than creating a second URI/tab.
- Overlapping fetch coalescing / `fetchSeq`: earlier slow callback resolves after newer `refreshPeek`/`setPeekLines` and is discarded cleanly (Review Focus #4).
- `provideCodeLenses`: renders `Refresh`, `Lines`, `Reply...`, `Focus Terminal` always; adds `Approve (y)` & `Deny (n)` ONLY when `isAgentBlocked` and `blockedKind` is `'permission'` or `undefined` (omits for `'question'`/`'auth'`); adds `Acknowledge` ONLY when unacknowledged (`unreadDone` / active `error`) — including after `syncAgentMetadata` updates an open tab live!
- `handleDocumentClosed` removes cached state and cancels pending `scheduleDeferredRefresh` timer so closed tabs don't leak or resurrect (Review Focus #5).

- [ ] **Step 4: Run unit test to verify it fails**

Run: `npx mocha -r ts-node/register src/test/unit/agentPeekProvider.test.ts`
Expected: FAIL (`Cannot find module '../../agentPeekProvider'`).

- [ ] **Step 5: Implement `src/agentPeekProvider.ts`**

Implement `AGENT_PEEK_SCHEME`, URI codec (`validateSessionName` + `isSafeCliTargetId`), `AgentPeekProvider`, document formatting (3–4 line header + separator + stripped output), conditional CodeLens anchored at `Range(0, 0, 0, 0)`, tracked deferred refresh timers, `syncAgentMetadata`, and `dispose()`. Also add unit test in `agentHUD.test.ts` verifying cross-session `sendKeyActionToAgent` / `sendReplyInputToAgent` does NOT hit `this.socketClient` (Review Focus #3).

- [ ] **Step 6: Run tests to verify they pass**

Run: `pnpm run compile && npx mocha -r ts-node/register src/test/unit/agentPeekProvider.test.ts src/test/unit/agentHUD.test.ts`
Expected: PASS cleanly with 0 TypeScript errors.

- [ ] **Step 7: Commit Task 2**

```bash
git add src/agentHUD.ts src/agentPeekProvider.ts src/test/helpers/mockVscode.ts src/test/unit/agentPeekProvider.test.ts src/test/unit/agentHUD.test.ts
git commit -m "feat: add actionable Virtual Document AgentPeekProvider and AgentHUD snapshot hooks"
```

---

### Task 3: Wire Commands, Extension Lifecycle & Tests (`types.ts`, `sessionCommands.ts`, `extension.ts`)

**Files:**
- Modify: `src/commands/types.ts`
- Modify: `src/commands/sessionCommands.ts:701-845`
- Modify: `src/extension.ts`
- Modify: `src/test/unit/commands.test.ts`

**Interfaces:**
- Consumes: `FocusHistory`, `FocusHistoryCoordinator`, `extractSnapshotFocusTarget` (`src/focusHistory.ts`), `AgentPeekProvider`, `parseAgentPeekUri` (`src/agentPeekProvider.ts`), `AgentHUD` public methods from Task 2
- Produces: Registered commands:
  - Updated `herdr-collie.peekAgentOutput`
  - `herdr-collie.refreshPeekOutput`
  - `herdr-collie.changePeekLines`
  - `herdr-collie.replyFromPeek`
  - `herdr-collie.approveFromPeek`
  - `herdr-collie.denyFromPeek`
  - `herdr-collie.acknowledgeFromPeek`
  - `herdr-collie.focusFromPeek`
  - `herdr-collie.focusHistoryBack`
  - `herdr-collie.focusHistoryForward`
  - `herdr-collie.showFocusHistory`

- [ ] **Step 1: Write/update failing tests in `src/test/unit/commands.test.ts`**

- Update existing `herdr-collie.peekAgentOutput` test (`commands.test.ts:654-715`) to assert `AgentPeekProvider.openPeek` opens virtual `herdr-peek:` document and auto-acknowledges only in active session on read success.
- Add tests for:
  - `focusHistoryBack` / `focusHistoryForward` / `showFocusHistory`: Restricted Mode guard, empty-history info message, live-target pruning + `beginProgrammaticNavigation`/`endProgrammaticNavigation`, calling `openOrAttachTerminal`, and updating `canFocusBack` / `canFocusForward` context keys.
  - `refreshPeekOutput`, `changePeekLines`, `replyFromPeek` (branching blocked vs prompt + failure error message on `false` + 400ms deferred refresh), `approveFromPeek`, `denyFromPeek`, `acknowledgeFromPeek`, and `focusFromPeek` (invoking `openOrAttachTerminal` so `FocusHistory` records it).

- [ ] **Step 2: Run `commands.test.ts` to verify failure**

Run: `npx mocha -r ts-node/register src/test/unit/commands.test.ts`
Expected: FAIL on missing commands and updated Virtual Document assertions.

- [ ] **Step 3: Update `src/commands/types.ts`, `src/commands/sessionCommands.ts`, and `src/extension.ts`**

- Add optional `focusHistory?: FocusHistory`, `focusHistoryCoordinator?: FocusHistoryCoordinator`, `agentPeekProvider?: AgentPeekProvider`, `syncFocusHistoryContext?: () => void` to `CommandContext`.
- Implement all Peek action & Focus History command handlers in `src/commands/sessionCommands.ts` with URI resolution helper (`uriArg || activeTextEditor?.document.uri`) and `ensureWorkspaceTrustedForAction`. When `agentPeekProvider` is not injected (isolated fallback), avoid crashing cleanly.
- In `src/extension.ts`: instantiate `focusHistory`, `focusHistoryCoordinator`, `agentPeekProvider`; register `registerTextDocumentContentProvider(AGENT_PEEK_SCHEME, agentPeekProvider)`, `registerCodeLensProvider({ scheme: AGENT_PEEK_SCHEME }, agentPeekProvider)`, `onDidCloseTextDocument`, `agentHUD.onDidUpdateSnapshot` -> sync `agentPeekProvider` & `focusHistoryCoordinator` & context keys, `agentHUD.onDidChangeAttentionState` -> sync `agentPeekProvider`; record `openOrAttachTerminal` attaches in `focusHistory` when `attached && !focusHistory.isNavigatingProgrammatically()`; flush/update `canFocusBack` / `canFocusForward` context keys via `setContext`.

- [ ] **Step 4: Run `compile` and `commands.test.ts`**

Run: `pnpm run compile && npx mocha -r ts-node/register src/test/unit/commands.test.ts`
Expected: PASS with 0 errors.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/commands/types.ts src/commands/sessionCommands.ts src/extension.ts src/test/unit/commands.test.ts
git commit -m "feat: wire Focus History navigation and Peek action commands"
```

---

### Task 4: Manifest Commands, Keybindings, Menus, & 3-Language l10n Parity

**Files:**
- Modify: `package.json`
- Modify: `package.nls.json`, `package.nls.ja.json`, `package.nls.zh-cn.json`
- Modify: `l10n/bundle.l10n.json`, `l10n/bundle.l10n.ja.json`, `l10n/bundle.l10n.zh-cn.json`
- Modify: `src/test/unit/keybindings.test.ts`

- [ ] **Step 1: Add failing assertions in `src/test/unit/keybindings.test.ts`**

Assert:
- Commands `focusHistoryBack`, `focusHistoryForward`, `showFocusHistory`, `refreshPeekOutput`, `changePeekLines`, `replyFromPeek`, `approveFromPeek`, `denyFromPeek`, `acknowledgeFromPeek`, `focusFromPeek` exist in `contributes.commands`.
- Keybindings `ctrl+alt+h left` -> `herdr-collie.focusHistoryBack` and `ctrl+alt+h right` -> `herdr-collie.focusHistoryForward` (`key` and `mac`).
- `view/title` on `herdr-collie.agents` preserves `acknowledgeAllAgents` at `navigation@3`, places `focusHistoryBack` at `navigation@4` (`when` includes `herdr-collie.canFocusBack`), `focusHistoryForward` at `navigation@5` (`when` includes `herdr-collie.canFocusForward`), and `showFocusHistory` at `1_actions@1`.
- `menus["editor/title"]` includes `refreshPeekOutput`, `changePeekLines`, `replyFromPeek`, `focusFromPeek` scoped to `resourceScheme == herdr-peek`.
- Internal `herdr-collie.*FromPeek` / `refreshPeekOutput` / `changePeekLines` commands appear in `commandPalette` only under `"when": "resourceScheme == herdr-peek"`.

- [ ] **Step 2: Run `keybindings.test.ts` and `l10n.test.ts` to verify failure**

Run: `npx mocha -r ts-node/register src/test/unit/keybindings.test.ts src/test/unit/l10n.test.ts`
Expected: FAIL on missing manifest entries & missing runtime l10n keys.

- [ ] **Step 3: Update `package.json`, `package.nls*.json`, and `l10n/bundle.l10n*.json`**

Add all command definitions, keybindings, `editor/title`, `view/title`, and `commandPalette` entries to `package.json`, and synchronize every NLS & runtime l10n key across English, Japanese, and Simplified Chinese cleanly (no unused keys left behind).

- [ ] **Step 4: Run `keybindings.test.ts` and `l10n.test.ts`**

Run: `npx mocha -r ts-node/register src/test/unit/keybindings.test.ts src/test/unit/l10n.test.ts`
Expected: PASS cleanly (100% key and placeholder parity across all 3 locales).

- [ ] **Step 5: Commit Task 4**

```bash
git add package.json package.nls*.json l10n/bundle.l10n*.json src/test/unit/keybindings.test.ts
git commit -m "feat: add Phase 2 manifest commands, keybindings, menus, and 3-locale l10n bundles"
```

---

### Task 5: End-to-End Integration Test & Full Build/Test/Package Verification

**Files:**
- Create: `src/test/integration/focusAndPeekIntegration.test.ts`

- [ ] **Step 1: Write integration test `src/test/integration/focusAndPeekIntegration.test.ts`**

Exercise the wired pipeline with a real `HerdrSocketClient` / local Unix socket (following `agentHUDIntegration.test.ts` pattern) + `AgentHUD` + `FocusHistory` + `FocusHistoryCoordinator` + `AgentPeekProvider` + registered commands:
1. Attach workspace `ws-1` -> snapshot settles on `ws-1:p1` (`coalescedFromWorkspaceId` upgrade) -> snapshot shifts to `ws-1:p2` (after `250ms` settle) -> `focusHistoryBack` attaches `ws-1:p1` (verifying self-loop echo is suppressed and `focusHistoryForward` returns `ws-1:p2`).
2. `peekAgentOutput` -> opens canonical `herdr-peek` document with stripped output -> agent later emits `blocked` (`permission`) or `error` over socket -> open tab metadata & CodeLens update dynamically -> `approveFromPeek` sends keys & refreshes Peek -> `onDidCloseTextDocument` cleans up cache.

- [ ] **Step 2: Run full verification suite**

Run inside worktree:
1. `pnpm run compile` -> Expected: 0 errors
2. `pnpm test` (run outside sandbox if Unix socket tests hit `EPERM`) -> Expected: all unit + integration tests pass with 0 failures
3. `pnpm run package && ls -lh *.vsix && rm -f *.vsix` -> Expected: `.vsix` size < 500 KB, clean working tree
4. `git diff main..HEAD | grep -nE "/Users/|file:///"` -> Expected: 0 matches (`[GUARD-04]`)

- [ ] **Step 3: Commit Task 5**

```bash
git add src/test/integration/focusAndPeekIntegration.test.ts
git commit -m "test: add Focus History and Actionable Peek end-to-end integration tests"
```
