# Phase 2 Design: Focus History Back/Forward & Actionable Virtual Document Peek

Date: 2026-12-05
Status: Draft (Pending Builder Check & Approval)
Scope: Phase 2 of 3 (Rex-inspired enhancements for `herdr-collie`)

---

## 1. Intent & Why

With Phase 1 (`Attention Queue` + OSC 7501 status model), users can jump directly from anywhere in VS Code to the next agent needing intervention (`herdr-collie.jumpToNextAttention`). Two workflow gaps remain when inspecting and bouncing between parallel AI agents:

1. **One-way jumps lose prior context**: After jumping to inspect a blocked or errored agent (or clicking across sidebar items and Herdr TUI panes), there is no Back / Forward stack to jump immediately back to the previous workspace/agent where work was happening.
2. **Static `OutputChannel` Peek breaks triage flow**: `herdr-collie.peekAgentOutput` currently dumps a static 50-line snapshot into a shared `OutputChannel` (`Herdr Agent Output`) with no metadata header, no line-count expansion, no refresh control, and no inline actions to approve, reply, acknowledge, or jump into the terminal.

Inspired by Rex's focus history navigation (`Cmd+[` / `Cmd+]`) and quick pane output preview, Phase 2 introduces:
- A per-session **Focus History** Back / Forward stack (`src/focusHistory.ts`) recording both Collie-initiated attaches and settled Herdr TUI snapshot focus changes, exposed via `Ctrl+Alt+H Left` / `Ctrl+Alt+H Right`, `view/title` actions, and a QuickPick history picker.
- A read-only **Virtual Document Peek** (`herdr-peek:` scheme in `src/agentPeekProvider.ts`) with ANSI-cleaned output, rich agent state header, `CodeLens` quick actions, and `editor/title` controls (`Refresh`, `50 / 200 / 500 Lines`, `Reply...`, permission `Approve (y)` / `Deny (n)`, `Acknowledge`, and `Focus Terminal`).

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Maintain a bounded per-session Back/Forward navigation stack (`MAX_HISTORY_ENTRIES = 50`) without duplicating consecutive identical targets or truncating cleanly until a new jump diverges after Back.
- Track both Collie-initiated `openOrAttachTerminal` attaches AND settled `HerdrSessionSnapshot` focus transitions (`focused_pane_id` / `focused_workspace_id` / `focused_tab_id`, debounced at 250ms).
- Automatically skip stale/deleted agents or workspaces during Back/Forward navigation, and guard against self-loop recording when programmatic Back/Forward runs.
- Render `herdr-collie.peekAgentOutput` in a canonical read-only virtual editor tab (`herdr-peek:///<session>/<agentId>.log`) so refreshing or expanding line count updates the same tab in-place.
- Provide actionable top-of-document CodeLens + `editor/title` toolbar buttons (`Refresh`, `Change Lines`, `Reply...`, `Approve (y)` / `Deny (n)` when permission-blocked, `Acknowledge` when unacknowledged, `Focus Terminal`).
- Enforce Restricted Mode (`ensureWorkspaceTrustedForAction`), target validation (`isSafeCliTargetId`, `validateSessionName`), existing ANSI control stripping (`stripTerminalControlSequences`), and session-switch guards.

### Non-Goals
- Persisting focus history or open Peek output caches across VS Code window reloads.
- Streaming live PTY byte streams over WebView or modifying the `herdr` daemon binary.
- Implementing Phase 3 (Swarm Playbook event-driven handoff).

### Anti-Goals
- **No history ping-pong**: Attaching a workspace via Collie followed milliseconds later by a socket snapshot identifying a child pane inside that same workspace must NOT push a phantom second step that traps Back/Forward in a workspace↔pane toggle.
- **No WebView sprawl**: Keep Peek in VS Code native virtual documents (`TextDocumentContentProvider` + `CodeLensProvider` + `editor/title`), ensuring full theme integration, find-in-editor (`Cmd+F`), and zero WebView CSP surface.
- **No false action success notifications**: Reply/Approve actions from Peek must verify CLI/socket delivery via the shared `AgentHUD` / `herdrBridge` helpers rather than reporting optimistic success on error.
- **No file bloat**: Keep new state machines and document providers modular rather than bloating `src/herdrBridge.ts` or `src/commands/sessionCommands.ts`.

---

## 3. Constraints & Conventions

- **Headless Mocha Testing (`src/test/helpers/mockVscode.ts`)**: All unit/integration tests run directly in Node.js without Electron. Any file importing `vscode` must have `import '../helpers/mockVscode';` first in unit tests and call `resetMockState()` in `beforeEach`. `mockVscode.ts` must be extended with `workspace.registerTextDocumentContentProvider`, `workspace.openTextDocument`, `workspace.onDidCloseTextDocument`, and `window.showTextDocument` spies.
- **Localization Parity (`src/test/unit/l10n.test.ts`)**: Every user-facing string (command titles, descriptions, notifications, CodeLens labels, QuickPick titles/placeholders) must use `l10n.t(...)` / `%...%` and maintain 100% parity across `package.nls*.json` and `l10n/bundle.l10n*.json` (`en`, `ja`, `zh-cn`).
- **Command & Shell Safety**: Validate `sessionName` via `validateSessionName` / `sanitizeSessionName` and `agentId` / `workspaceId` via `isSafeCliTargetId`; always pass `execHerdr` discrete arg arrays with `{ skipAutoStart: true }` for read/peek queries.
- **VSIX Packaging**: Keep bundle size well under 500 KB (`.vsix` currently ~182 KB).
- **Keyboard Ergonomics (US + JIS)**: Use `ctrl+alt+h left` (`focusHistoryBack`) and `ctrl+alt+h right` (`focusHistoryForward`) instead of `[` / `]`, avoiding JIS keycap/layout conflicts.

---

## 4. Approaches Considered

### Approach 1 (Selected): Dedicated Modules (`src/focusHistory.ts` + `src/agentPeekProvider.ts`)
Mirror Phase 1's separation of concerns (`src/attentionTracker.ts`):
- `src/focusHistory.ts` holds pure, VS Code-independent per-session Back/Forward stacks, snapshot focus settlement debouncing, workspace→pane coalesce affinity, stale pruning, and programmatic-navigation loop suppression.
- `src/agentPeekProvider.ts` implements `vscode.TextDocumentContentProvider` + `vscode.CodeLensProvider` for `herdr-peek:` URIs, per-URI request coalescing, line count state (`50 | 200 | 500`), document cleanup on `onDidCloseTextDocument`, and output formatting via exported `stripTerminalControlSequences`.
- **Pros**: Keeps `src/herdrBridge.ts` (~840 lines) and `src/commands/sessionCommands.ts` (~845 lines) focused on orchestration; makes stack transitions, snapshot settle debouncing, and Peek rendering deterministically unit-testable.
- **Trade-offs**: Adds two new files and corresponding unit test files.

### Approach 2 (Rejected): Inline State in `src/herdrBridge.ts` and `src/commands/sessionCommands.ts`
Embed the navigation stack directly inside `createTerminalBridge` and add an inline `TextDocumentContentProvider` inside `sessionCommands.ts` without CodeLens.
- **Pros**: Fewer files.
- **Trade-offs**: Further bloats two ~840-line files and tightly couples pure stack/debouncing logic to terminal lifecycle and VS Code command registration mocks.

**Decision**: Proceed with **Approach 1** (selected by user).

---

## 5. Detailed Design

### 5.1 Pure Focus History State Machine (`src/focusHistory.ts`)

#### Data Structures
```typescript
export type FocusSource = 'collie' | 'snapshot';

export interface FocusHistoryTarget {
    sessionName: string;
    target: string;        // agent/pane id (when isAgent) or workspace id
    isAgent: boolean;
    displayLabel: string;
    workspaceId?: string;
    tabId?: string;
}

export interface FocusHistoryEntry extends FocusHistoryTarget {
    recordedAt: number;
    source: FocusSource;
    coalescedFromWorkspaceId?: string;
}

export interface FocusHistoryStateSummary {
    canGoBack: boolean;
    canGoForward: boolean;
    length: number;
    cursor: number;
}
```

#### Core Invariants & Methods
1. **Per-Session Stacks (`Map<string, { entries: FocusHistoryEntry[]; cursor: number }>`)**:
   - Keyed by sanitized `sessionName` (`sanitizeSessionName(name) || 'default'`).
   - Switching active sidebar sessions preserves each session's history without cross-session socket churn during Back/Forward.
   - `MAX_HISTORY_ENTRIES = 50`.
2. **Recording & Workspace→First-Agent Coalescing (`recordCollieAttach` / `observeSnapshotFocus`)**:
   - Validate non-empty `target` with `isSafeCliTargetId(target)` (and `workspaceId`/`tabId` when present). Never record empty-target generic attaches (`target === ''`).
   - **Duplicate suppression**: If `target` matches `entries[cursor]` (`sessionName`, `isAgent`, `target`, `tabId ?? ''`), update `displayLabel` / `workspaceId` if richer and do not push a duplicate.
   - **Workspace-to-first-agent coalescing (Settled Design Call)**: Because `openOrAttachTerminalInternal` with `isAgent === false` runs only `workspace focus <wsId>` (and does not switch panes inside a multi-pane workspace), keeping `target: wsId` when a workspace actually resolved to an active agent would prevent `Focus Back` from returning to that agent pane after switching panes inside the workspace. Therefore:
     - When `recordCollieAttach` pushes a workspace attach (`isAgent === false`, `target === wsId`, empty `tabId`) at `recordedAt = T`, mark `coalescedFromWorkspaceId: wsId` on that top entry.
     - If the first settled `observeSnapshotFocus` inside `wsId` arrives within `WORKSPACE_AFFINITY_MS = 1000` and resolves `focused_pane_id` to a known `ParsedAgent`, **upgrade `entries[cursor]` in-place** to `{ isAgent: true, target: agent.id, workspaceId: wsId, displayLabel }` while keeping `coalescedFromWorkspaceId: wsId`. (If no `ParsedAgent` owns that pane, keep `target: wsId, isAgent: false` so non-agent shell panes are never passed to `herdr agent focus`.)
     - For duplicate suppression: re-clicking the same workspace item (`isAgent === false, target === wsId, !tabId`) while `entries[cursor].coalescedFromWorkspaceId === wsId` and no subsequent pane hop happened does NOT push a duplicate entry; switching later to a *different* agent/pane in `wsId` pushes cleanly, and `Focus Back` returns directly to the upgraded `agent.id` (`workspace focus` + `agent focus`).
   - **Snapshot settle debouncing (`250ms`)**:
     - Keep `FocusHistory` itself synchronous and timer-free for deterministic unit testing, paired with a `FocusHistoryCoordinator` timer helper (`FOCUS_SETTLE_DELAY_MS = 250`) cancelled on session switch, `dispose()`, or programmatic Back/Forward.
     - Ignore snapshots that have neither `focused_pane_id` nor `focused_workspace_id`.
     - Prefer `{ isAgent: true, target: matchedAgent.id, workspaceId: matchedAgent.workspaceId, displayLabel }` when `focused_pane_id` matches an active `ParsedAgent`, else fallback to `{ isAgent: false, target: focusedWorkspaceId, tabId: focused_tab_id, workspaceId: focusedWorkspaceId, displayLabel }`.
     - If the stack for `sessionName` is empty on the very first settled snapshot after connect, seed `entries = [currentTarget]`, `cursor = 0` silently so an initial anchor exists before the first `jumpToNextAttention` or manual switch.
3. **Programmatic Navigation & Loop Suppression**:
   - `beginProgrammaticNavigation(sessionName, target)` sets an active navigation lock token AND cancels any pending snapshot debounce timer.
   - `navigate(direction: 'back' | 'forward', sessionName, isTargetLive?: (entry) => boolean)`:
     - Scans from `cursor - 1` (Back) or `cursor + 1` (Forward).
     - When `isTargetLive` is provided (from live snapshot/agents while connected; `() => true` when disconnected), skips dead entries whose target was closed, prunes those dead entries cleanly, moves `cursor` to the first live entry, and returns it (or `undefined`).
   - While `programmaticLock` is active (plus an `800ms` post-attach echo window matching the navigated target / `coalescedFromWorkspaceId`), `observeSnapshotFocus` ignores echoes and `recordCollieAttach` skips re-pushing the same jump.
4. **Live Target Lookup Integration**:
   - In `src/extension.ts`, `openOrAttachTerminal` calls `focusHistory.recordCollieAttach(...)` only when `attached` returns `true` and `!focusHistory.isNavigatingProgrammatically()`.
   - Add `AgentHUD.onDidUpdateSnapshot` (`Event<{ snapshot: HerdrSessionSnapshot | null; agents: ParsedAgent[]; sessionName: string }>`), fired inside `refresh()` so `FocusHistoryCoordinator` reuses the already-normalized `ParsedAgent[]` and `HerdrSessionSnapshot` with zero extra socket RPCs.

#### Commands, Keybindings, and UI Exposure
- `herdr-collie.focusHistoryBack`: Navigates `back` in active sidebar session; attaches via `ctx.openOrAttachTerminal`; if at oldest entry or no live target exists, shows `l10n.t('No previous focus target in history.')`.
- `herdr-collie.focusHistoryForward`: Navigates `forward` in active sidebar session; attaches via `ctx.openOrAttachTerminal`; if at newest entry, shows `l10n.t('No forward focus target in history.')`.
- `herdr-collie.showFocusHistory`: Opens QuickPick displaying session history newest-first (`$(location)` current indicator, label, description, timestamp), jumping directly to the chosen entry via `navigateToIndex`.
- Context keys updated via `vscode.commands.executeCommand('setContext', ...)`:
  - `herdr-collie.canFocusBack`
  - `herdr-collie.canFocusForward`
- Keybindings in `package.json`:
  - `ctrl+alt+h left` -> `herdr-collie.focusHistoryBack`
  - `ctrl+alt+h right` -> `herdr-collie.focusHistoryForward`
- `view/title` actions on `herdr-collie.agents` (**Settled Design Call**: preserve existing `navigation@0..3` including `acknowledgeAllAgents` at `navigation@3` asserted by `keybindings.test.ts`, and keep narrow view title bar clean):
  - `herdr-collie.focusHistoryBack` (`group: "navigation@4"`, `when: "view == herdr-collie.agents && herdr-collie.canFocusBack"`)
  - `herdr-collie.focusHistoryForward` (`group: "navigation@5"`, `when: "view == herdr-collie.agents && herdr-collie.canFocusForward"`)
  - `herdr-collie.showFocusHistory` (`group: "1_actions@1"`, `when: "view == herdr-collie.agents"`)

---

### 5.2 Actionable Virtual Document Peek (`src/agentPeekProvider.ts`)

#### Canonical URI & State Management
- Scheme constant: `export const AGENT_PEEK_SCHEME = 'herdr-peek'`.
- Canonical URI builder & parser:
  - `buildAgentPeekUri(sessionName: string, agentId: string): vscode.Uri` -> `vscode.Uri.from({ scheme: 'herdr-peek', path: `/${encodeURIComponent(session)}/${encodeURIComponent(agentId)}.log` })`
  - `parseAgentPeekUri(uri: vscode.Uri): { sessionName: string; agentId: string } | null`
    - Rejects non-`herdr-peek` schemes, malformed paths (not matching `/<session>/<agent>.log`), invalid session (`validateSessionName(session) !== null`), or invalid target ID (`!isSafeCliTargetId(agentId)`).
- Per-URI cached state (`Map<string, PeekDocumentState>`, keyed by `uri.toString()`):
  ```typescript
  export type PeekLineCount = 50 | 200 | 500;
  export interface PeekDocumentState {
      sessionName: string;
      agentId: string;
      lines: PeekLineCount;
      rawOutput: string;
      fetchedAt: number;
      errorMessage?: string;
      isLoading: boolean;
      fetchSeq: number;
      agentSnapshot?: ParsedAgent;
  }
  ```
- Export `stripTerminalControlSequences` from `src/formatters.ts` and sanitize `rawOutput` before rendering into the Virtual Document.

#### Document Format & Top-of-File CodeLens Anchor
Line 0 starts with the status banner, guaranteeing CodeLens actions sit cleanly at the very top of the tab:
```text
=== Herdr Agent Peek: claude (w1:p1) ===
Session: vscode | Workspace: feat-auth | Status: 🔴 blocked:permission | Lines: 50 | Updated: 10:32:15
Message: Run pnpm test?
--------------------------------------------------------------------------------
<ANSI-cleaned output lines, or "(No output available)" / error banner>
```
- **CodeLens items (`provideCodeLenses`) anchored on `Range(0, 0, 0, 0)`**:
  1. `$(refresh) Refresh` -> `herdr-collie.refreshPeekOutput` (`[document.uri]`)
  2. Line count toggle/selector: shows next preset label, e.g. `50 -> 200 Lines` / `200 -> 500 Lines` / `500 -> 50 Lines` (or `Show 200 Lines`, `Show 500 Lines`) -> `herdr-collie.changePeekLines` (`[document.uri]`)
  3. `$(comment) Reply...` -> `herdr-collie.replyFromPeek` (`[document.uri]`)
  4. Conditional permission quick actions (only when `latestAgent` shows `isAgentBlocked(agent)` and `(agent.blockedKind === 'permission' || agent.blockedKind === undefined)`):
     - `$(check) Approve (y)` -> `herdr-collie.approveFromPeek` (`[document.uri]`)
     - `$(close) Deny (n)` -> `herdr-collie.denyFromPeek` (`[document.uri]`)
  5. Conditional `$(check-all) Acknowledge` -> `herdr-collie.acknowledgeFromPeek` (`[document.uri]`) when `agent.unacknowledged` or (`agent.statusType === 'error' && !agent.errorAcknowledged`).
  6. `$(terminal) Focus Terminal` -> `herdr-collie.focusFromPeek` (`[document.uri]`)

- **Editor Title Toolbar (`menus["editor/title"]` with `"when": "resourceScheme == herdr-peek"`)**:
  - `herdr-collie.refreshPeekOutput` (`$(refresh)`, `navigation@1`)
  - `herdr-collie.changePeekLines` (`$(list-flat)`, `navigation@2`)
  - `herdr-collie.replyFromPeek` (`$(comment)`, `navigation@3`)
  - `herdr-collie.focusFromPeek` (`$(terminal)`, `navigation@4`)
  (Note: when clicking `editor/title`, VS Code passes the `Uri` argument directly; handlers also fall back to `vscode.window.activeTextEditor?.document.uri` when called via Command Palette.)

#### Peek Command Behavior & Interactions
1. **`openPeek(agentId, sessionName, lines?)` (invoked by `herdr-collie.peekAgentOutput`)**:
   - Retains existing QuickPick agent selection when called without an explicit target (`agent` items enriched with status & workspace info when `agentHUD` or socket snapshot has them).
   - Performs fetch with request-sequence guard (`fetchSeq`), stores sanitized output + metadata, emits `onDidChange` (and refreshes CodeLens `onDidChangeCodeLenses`), then calls `vscode.workspace.openTextDocument(uri)` + `vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false })`.
   - On fetch error: stores error banner inside document state (or if never opened before, shows `vscode.window.showErrorMessage` just like today, without marking `acknowledgeAgent`!).
   - On fetch success: preserves Phase 1 auto-ack when `targetSession === ctx.getActiveSidebarSession()`, calling `ctx.agentHUD?.acknowledgeAgent?.(safeTargetAgent)` and `ctx.refreshAllProviders({ includeHUDs: true, includeSessions: false })`.
   - **Live Open-Tab Sync (Settled Design Call)**: Subscribe `AgentPeekProvider` to `AgentHUD.onDidChangeAttentionState` and `AgentHUD.onDidUpdateSnapshot` for already-open `herdr-peek` URIs matching the active session. Whenever an already-open agent later transitions into `blocked`, `error`, or `unreadDone` (e.g., finishing another run while unfocused), `AgentPeekProvider` updates cached `agentSnapshot` and fires `onDidChange` + `onDidChangeCodeLenses` so the header status and conditional `$(check-all) Acknowledge` / `Approve (y)` / `Deny (n)` CodeLenses light up live without reopening the tab.
2. **`refreshPeekOutput(uriArg?)`**:
   - Resolves `herdr-peek` URI from `uriArg` or active editor, re-reads same line count `state.lines`, updates document content + metadata in-place, fires CodeLens refresh.
3. **`changePeekLines(uriArg?, explicitLines?)`**:
   - Presents QuickPick (`50 lines`, `200 lines`, `500 lines` with current marked) when invoked from `editor/title` or Command Palette, or applies `explicitLines` directly when passed from CodeLens (cycling `50 -> 200 -> 500 -> 50`). Updates `state.lines`, re-fetches, and refreshes the same tab in-place.
4. **`replyFromPeek(uriArg?)` / `approveFromPeek(uriArg?)` / `denyFromPeek(uriArg?)` (Settled CLI & Socket Contract)**:
   - Checks `ensureWorkspaceTrustedForAction(vscode)` and extracts `{ sessionName, agentId }` from URI.
   - Reuses `AgentHUD`'s tested dispatch helpers by exposing public methods on `AgentHUD` (passing `socketOverride = sessionName === this.getSessionName() ? this.socketClient : undefined`, so non-active sessions never mistakenly route through the active session's socket):
     - **`approveFromPeek` / `denyFromPeek`**: Calls `agentHUD.sendKeyActionToAgent(agentId, ['y', 'enter'] / ['n', 'enter'], sessionName)` -> routes to `AgentHUD.sendKeysToAgent` (`socketClient.sendPaneKeys` -> CLI `herdr --session <S> pane send-keys <agentId> y enter`).
     - **`replyFromPeek`**: Opens `vscode.window.showInputBox(...)`, then branches cleanly on `agent` state (matching `AgentHUD` behavior):
       - When `agent && isAgentBlocked(agent)`: calls `agentHUD.sendReplyInputToAgent(agentId, reply, ['enter'], sessionName)` -> routes to `AgentHUD.sendInputToAgent` (`socketClient.sendPaneInput(..., ['enter'])` -> CLI `pane send-text` + `pane send-keys enter`).
       - Otherwise (`working`, `idle`, `done`, `error`, or unknown): calls `agentHUD.sendPromptToAgentPublic(agentId, reply, agent?.workspaceCwd, sessionName)` -> routes to `AgentHUD.sendPromptToAgent` (`socketClient.sendAgentPrompt` -> CLI `agent prompt` -> fallback `pane send-text`).
     - Never reports false success if dispatch returns `false` (shows `vscode.window.showErrorMessage`). On success, schedules a tracked `400ms` deferred `refreshPeekOutput(uri)` so the updated terminal output renders automatically in the Peek tab.
5. **`focusFromPeek(uriArg?)`**:
   - Checks `ensureWorkspaceTrustedForAction(vscode)`, extracts `{ sessionName, agentId }`, looks up cached `agentSnapshot` for `displayLabel` and `workspaceId`, and calls `ctx.openOrAttachTerminal(agentId, true, displayLabel, sessionName, workspaceId)` — which brings focus directly to that agent in Herdr and records it into `FocusHistory`.
6. **`acknowledgeFromPeek(uriArg?)`**:
   - When `sessionName === ctx.getActiveSidebarSession()`, calls `ctx.agentHUD.acknowledgeAgent(agentId)`, refreshes providers, and fires `onDidChangeCodeLenses` + `onDidChange` so the Peek header & CodeLens update immediately (if `sessionName !== ctx.getActiveSidebarSession()`, shows an info message explaining cross-session ack is not tracked in active HUD).
7. **Cleanup (`onDidCloseTextDocument` & `dispose`)**:
   - When a `herdr-peek` document closes, remove its cached state entry after verifying no other visible editor holds that URI, and clear pending refresh timers on `dispose()`.

---

## 6. Files Affected & Test Plan

- **New source files**:
  - `src/focusHistory.ts` — Pure `FocusHistory` stack + `FocusHistoryCoordinator` (250ms snapshot debounce, loop suppression, stale pruning)
  - `src/agentPeekProvider.ts` — `AgentPeekProvider` (`TextDocumentContentProvider` + `CodeLensProvider`), URI helpers, state/timer lifecycle
- **Modified source files**:
  - `src/formatters.ts` — Export `stripTerminalControlSequences`
  - `src/agentHUD.ts` — Expose `onDidUpdateSnapshot` (or lightweight snapshot/agent getter) and reusable prompt/key dispatch helper if needed for `sessionName`
  - `src/commands/types.ts` — Add `focusHistory`, `agentPeekProvider` (or optional fields keeping existing tests compatible!) to `CommandContext`
  - `src/commands/sessionCommands.ts` — Update `herdr-collie.peekAgentOutput` to open `AgentPeekProvider`; register `focusHistoryBack`, `focusHistoryForward`, `showFocusHistory`, `refreshPeekOutput`, `changePeekLines`, `replyFromPeek`, `approveFromPeek`, `denyFromPeek`, `acknowledgeFromPeek`, `focusFromPeek`
  - `src/extension.ts` — Instantiate `FocusHistory` + `AgentPeekProvider`, wire `openOrAttachTerminal` + `agentHUD.onDidUpdateSnapshot` + context keys (`canFocusBack` / `canFocusForward`), register `herdr-peek` content/CodeLens providers and `onDidCloseTextDocument` cleanup
  - `package.json`, `package.nls.json`, `package.nls.ja.json`, `package.nls.zh-cn.json`, `l10n/bundle.l10n.json`, `l10n/bundle.l10n.ja.json`, `l10n/bundle.l10n.zh-cn.json`
- **Tests**:
  - `src/test/helpers/mockVscode.ts` — Add `registerTextDocumentContentProvider`, `openTextDocument`, `onDidCloseTextDocument`, `showTextDocument` tracking
  - `src/test/unit/focusHistory.test.ts` — Stack push/back/forward/diverge, max cap, workspace→first-pane coalesce vs second-pane push, 250ms snapshot debounce, self-loop suppression, stale target skip/prune, per-session isolation
  - `src/test/unit/agentPeekProvider.test.ts` — Canonical URI build/parse & injection rejection, ANSI stripping, CodeLens permission/unacknowledged conditional rendering, `lines` switching (50/200/500) updating same URI, stale/out-of-order fetchSeq guard, `onDidCloseTextDocument` cleanup
  - `src/test/unit/commands.test.ts` — Update `peekAgentOutput` assertions to Virtual Document flow + test Back/Forward/History/Peek reply/approve/focus commands & Restricted Mode
  - `src/test/unit/l10n.test.ts` & `src/test/unit/keybindings.test.ts` — Automatic parity & keybinding chord verification
  - `src/test/integration/focusAndPeekIntegration.test.ts` — End-to-end integration of `openOrAttachTerminal` + snapshot focus observer + `FocusHistory` Back/Forward + `AgentPeekProvider`

---

## 7. Open Builder Decisions Settled Here (Marked Explicitly)

- **`CommandContext` backward compatibility**: New fields on `CommandContext` (`focusHistory?`, `focusHistoryCoordinator?`, `agentPeekProvider?`) will be added cleanly with safe optional typing (or defaults inside `createMockCommandContext` in `commands.test.ts`) so existing command test harnesses remain concise.
- **Line-count presets**: Hardcoded clean steps `50`, `200`, `500` (sufficient without adding extra configuration clutter).
- **Debounce & affinity windows**: `250ms` snapshot focus settle delay, `1000ms` workspace→pane coalesce window, `800ms` post-Back/Forward snapshot echo suppression window, `400ms` deferred Peek auto-refresh after reply/approve.
