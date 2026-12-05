# Phase 1 Design: Attention Queue & OSC 7501-Compatible Agent Status Model

Date: 2026-12-04
Status: Draft (Pending Approval)
Scope: Phase 1 of 3 (Rex-inspired enhancements for `herdr-collie`)

---

## 1. Intent & Why

When running multiple AI coding agents in parallel across Git worktrees, two friction points currently cause missed results and slow triage in `herdr-collie`:

1. **Completed or failed background tasks get lost**: Today, `AgentHUD` shows a one-shot toast when an agent transitions `working → done` while unfocused, and does not distinguish `error` from `idle`/`done`. If the user misses or dismisses the toast, the finished agent blends into the sidebar as `⚪`, with no persistent unread state and no quick way to cycle through agents that need attention.
2. **Coarse status metadata**: `ParsedAgent` only models `working | blocked | idle | done | unknown`. Every `blocked` notification presents `[Approve (y)] / [Deny (n)]`, even when the agent is asking a free-form question or waiting for authentication, and progress percentages or structured status messages are not surfaced.

Inspired by Superlogical Rex's **Program Status Protocol (OSC 7501)** and activity queue model, Phase 1 introduces:
- Persistent **unacknowledged `done` and `error` tracking** until the user inspects or acknowledges them.
- A prioritized **Attention Queue** (`Blocked → Error → Unread Done`) with a one-keystroke **Jump to Next Attention** command (`Ctrl+Alt+H N`).
- Backward-compatible **OSC 7501-aligned status fields** (`error`, `blockedKind`, `progress`, `statusMessage`) so `herdr-collie` immediately gains richer error/unread UX today and seamlessly lights up context-aware notifications and progress display as soon as Herdr emits those fields.

This design also exposes an internal `onDidAgentDone` event hook on `AgentHUD` so Phase 3 (Swarm Playbook event-driven handoff) can build directly on Phase 1 without duplicating transition detection.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Track unacknowledged `done` and `error` states in memory per active Herdr session until acknowledged or superseded by renewed `working` activity.
- Keep the Activity Bar badge **urgent-only (`Blocked + Error`)**, while surfacing `Unread Done` clearly in the Status Bar, HUD QuickPick, and Sidebar trees (explicit user choice: Option A).
- Provide a cyclic `herdr-collie.jumpToNextAttention` command (`Ctrl+Alt+H N`) plus explicit single/all Acknowledge commands.
- Extend `parsers.ts`, `socketClient.ts`, `formatters.ts`, and `agentHUD.ts` to accept OSC 7501-aligned metadata (`statusType: 'error'`, `blockedKind`, `progress`, `statusMessage`) with full backward compatibility for existing Herdr snapshots and CLI JSON.
- Tailor `blocked` notifications by `blockedKind` (`permission` vs `question` vs `auth`).
- Expose `AgentHUD.onDidAgentDone` for downstream consumers (Phase 3).

### Non-Goals
- Modifying the `herdr` daemon binary or parsing raw PTY ANSI/OSC escape streams inside VS Code.
- Persisting unread/acknowledged state across VS Code window reloads.
- Implementing Phase 2 (Focus History Back/Forward + Peek enhancements) or Phase 3 (Swarm Playbook event-driven handoff) in this phase.

### Anti-Goals
- **Alert fatigue**: Never add `Unread Done` to the Activity Bar numeric badge; keep the badge reserved for immediate intervention (`Blocked + Error`).
- **Breaking existing contracts**: Never break existing Herdr snapshots/CLI responses that lack OSC 7501 fields, nor break existing `AgentHUD.getBlockedCount()` / `onDidChangeBlockedCount` callers or existing unit tests.
- **Bloating `src/agentHUD.ts`**: Do not pile queue/cursor/ack state maps inline into the already 1,200-line `src/agentHUD.ts`.

---

## 3. Constraints

- **Headless Node.js tests**: All unit and integration tests run under Mocha without Electron; tests touching VS Code APIs must import `../helpers/mockVscode` first and call `resetMockState()` in `beforeEach`.
- **Localization parity**: All new commands, tooltips, labels, and notifications must use `@vscode/l10n` with full parity across `package.nls.json`, `package.nls.ja.json`, `package.nls.zh-cn.json`, `l10n/bundle.l10n.json`, `l10n/bundle.l10n.ja.json`, and `l10n/bundle.l10n.zh-cn.json` (verified by `src/test/unit/l10n.test.ts`).
- **Workspace Trust**: Interactive commands that focus/control Herdr terminals must respect `ensureWorkspaceTrustedForAction(vscode)`.
- **VSIX packaging**: Total VSIX size must remain under 500 KB; any new SVG icon in `media/icons/` must match the minimal ~140-byte format of existing icons.
- **Security**: Keep `MarkdownString.isTrusted` disabled on tooltips and escape dynamic text (`statusMessage`, `latestOutput`) with `escapeMarkdownTableCell` / `extractCleanOutputSummary`.

---

## 4. Approaches Considered

### Approach 1 (Selected): Dedicated Pure Module `src/attentionTracker.ts`
Extract unacknowledged state tracking, priority queue ordering, urgent/unread counting, and round-robin jump cursor into a VS Code-independent class `AttentionTracker` in `src/attentionTracker.ts`. `AgentHUD` owns an `AttentionTracker` instance, feeds it state transitions and visibility info, and delegates Ack/Jump/Enrichment operations to it.

- **Pros**: Keeps `src/agentHUD.ts` manageable; enables fast, deterministic pure unit tests for all edge cases (ack rules, error persistence, cyclic cursor, session resets); creates a clean seam for Phase 3.
- **Trade-offs**: Adds one new module (`src/attentionTracker.ts`) and its unit test file.

### Approach 2 (Rejected): Inline State Maps in `src/agentHUD.ts`
Add `unacknowledgedDoneAgents`, `unacknowledgedErrorAgents`, `ackedCurrentErrors`, and cursor tracking directly inside `AgentHUD`.

- **Pros**: Zero new files.
- **Trade-offs**: Pushes `src/agentHUD.ts` past 1,400 lines, tightly couples queue/ack logic to VS Code notification mocks, and makes edge-case testing heavier.

**Decision**: Proceed with **Approach 1** (approved by user).

---

## 5. Detailed Design

### 5.1 OSC 7501-Compatible Data Model (`src/parsers.ts`, `src/socketClient.ts`)

Extend types in `src/parsers.ts`:

```typescript
export type AgentStatusType = 'working' | 'blocked' | 'error' | 'idle' | 'done' | 'unknown';
export type BlockedKind = 'permission' | 'question' | 'auth';
export type AgentStatusIcon = '🟢' | '🟡' | '🔴' | '❌' | '⚪';

export interface ParsedAgent {
    id: string;
    name: string;
    status: string;
    statusType: AgentStatusType;
    statusIcon: AgentStatusIcon;
    isWorking: boolean;
    isBlocked: boolean;
    isError?: boolean;
    blockedKind?: BlockedKind;
    progress?: number;          // integer 0..100 (valid for working / blocked)
    statusMessage?: string;     // sanitized 1-line human message (from msg / status_message)
    unacknowledged?: boolean;   // populated by AgentHUD/AttentionTracker enrichment
    unacknowledgedReason?: 'done' | 'error'; // distinguishes unread done vs persistent unread error (e.g. error -> idle)
    errorAcknowledged?: boolean; // true when statusType === 'error' has been explicitly acknowledged
    workspaceId?: string;
    workspaceLabel?: string;
    workspaceCwd?: string;
    session?: string;
    statusChangedAt?: number;
    latestOutput?: string;
}
```

#### Parsing Rules (`classifyAgentStatus`, `parseAgents`, `parseSnapshotAgents`)
- **`classifyAgentStatus(statusRaw)`**:
  - `'error' | 'failed' | 'failure' | 'crashed'` → `statusType: 'error'`, `statusIcon: '❌'`, `isWorking: false`, `isBlocked: false`, `isError: true`.
  - Existing mappings for `working`, `blocked`, `done`, and fallback `idle` remain unchanged (`isError: false`).
- **`blockedKind`**:
  - Read from `a.blocked_kind ?? a.blockedKind ?? a.kind` (or matched pane's equivalent fields).
  - Normalized lowercase; only populated when `statusType === 'blocked'` and value is `'permission' | 'question' | 'auth'`.
- **`progress`**:
  - Read from `a.progress ?? a.status_progress` (or matched pane).
  - Accept finite numeric values (or numeric strings) in `0..100`, clamped and rounded to integer; only populated when `statusType === 'working' || statusType === 'blocked'`.
- **`statusMessage`**:
  - Read from `a.status_message ?? a.statusMessage ?? a.msg` (or matched pane).
  - Sanitized to a compact single line via `extractCleanOutputSummary(raw, 120)`.
- **`HerdrSnapshotAgent` / `HerdrSnapshotPane`** (`src/socketClient.ts`):
  - Add optional typed fields `blocked_kind?: string`, `kind?: string`, `progress?: number`, `status_message?: string`, `msg?: string`.

---

### 5.2 Attention State Machine (`src/attentionTracker.ts`)

`AttentionTracker` maintains per-session in-memory attention state:

- `unacknowledgedDone: Set<string>` — agents that finished (`working → done`) while not actively visible, not yet acknowledged.
- `unacknowledgedError: Set<string>` — agents that entered `error` while not actively visible (persists even if the agent reverts `error → idle`, until acknowledged or agent resumes `working`).
- `acknowledgedActiveErrors: Set<string>` — agents currently still reporting `statusType === 'error'` in snapshots that the user has explicitly acknowledged, so they stop re-triggering the urgent badge/queue until they leave `error` and enter a new `error`.
- `lastJumpedAgentId: string | null` and `nextCandidateAgentId: string | null` — round-robin cursor anchor for `jumpToNextAttention`.

#### State Transition Rules (`reconcile(agents, options)`)
For each agent on refresh/event:
1. **Resuming work (`statusType === 'working'`)**:
   - Remove `id` from `unacknowledgedDone`, `unacknowledgedError`, and `acknowledgedActiveErrors`.
2. **Leaving `error` (`statusType !== 'error'`)**:
   - Remove `id` from `acknowledgedActiveErrors` (note: `unacknowledgedError` intentionally persists across `error → idle` per OSC 7501 until acknowledged or `working`).
3. **Entering `done` (`prev && prev.isWorking && curr.statusType === 'done'`)**:
   - Handled in coordination with `handleAgentDoneTransition` (design call):
     - If `autoVerifyDiagnostics === 'auto'` dispatches a retry prompt back to the agent, do **not** mark the agent as `unacknowledgedDone` (the task is still being retried).
     - Otherwise (clean completion, `autoVerifyDiagnostics === 'off' | 'prompt'`, auto-retry failed, or circuit breaker reached), once async visibility (`isAgentTerminalActive`) resolves as **not** actively visible, call `attentionTracker.markUnreadDone(agent.id)` and refresh HUD/providers. Remaining diagnostic errors keep the agent in Tier 2 (`unreadDone`) rather than escalating to Tier 1 (`error`) so the Activity Bar urgent badge reflects agent-level `blocked + error` consistently.
4. **Entering `error` (`prev && prev.statusType !== 'error' && curr.statusType === 'error'`)**:
   - Clear `id` from `unacknowledgedDone` and `acknowledgedActiveErrors`.
   - Only **live transitions** (`prev` exists) return `newlyErrored` (firing `triggerErrorNotification` when `!isVisibleActive`) and add `id` to persistent `unacknowledgedError` (design call).
   - **Pre-existing `error` on initial connect or right after session switch (`prev === undefined`)**: silently counted in Tier 1 (`isActiveUnackedError`, updating the Activity Bar badge and Status Bar) without firing a startup/session-switch popup toast, avoiding notification storms.
5. **Agent removed from session**:
   - Prune `id` from all sets; clear `lastJumpedAgentId` / `nextCandidateAgentId` if matching.
6. **Session switch (`reset()`)**:
   - Clear all sets and reset `lastJumpedAgentId = null`, `nextCandidateAgentId = null`.

#### Ack Rules (`acknowledge(agentId)`, `acknowledgeWorkspace(workspaceId, agents)`, `acknowledgeAll(agents)`)
- `acknowledge(agentId)`:
  - Removes `agentId` from `unacknowledgedDone` and `unacknowledgedError`.
  - If `agentId` is currently in `statusType === 'error'`, adds `agentId` to `acknowledgedActiveErrors`.
  - Returns `true` if any state changed.
- **Automatic Ack triggers**:
  1. Focusing an agent (`openOrAttachTerminal` with `isAgent === true`, or focusing a workspace clears unread done/error for agents in that workspace only when `isAgent === false` and explicitly opened). *Builder call*: focus of an agent pane always acks that agent; focusing a workspace without a specific agent acks unread agents belonging to that workspace if it has a single agent, or all unread agents in that workspace — let's keep it predictable: focusing a specific agent acks that agent; focusing a workspace acks unread agents in that workspace whose pane is visible/focused or all unread agents in that workspace (recommend: all unread agents in that workspace, since the user explicitly opened that workspace's Herdr terminal).
  2. Peeking an agent's output (`herdr-collie.peekAgentOutput`).
  3. Starting a Worktree Review (`activateWorktreeReviewTarget` when `target.agentId` is matched).
  4. Agent resuming `working`.
- **Explicit Ack triggers**:
  1. `herdr-collie.acknowledgeAgent` (inline button on `unreadDoneAgent` / `errorAgent` in Agents view, HUD QuickPick button, and Command Palette).
  2. `herdr-collie.acknowledgeAllAgents` (Agents view title action and Command Palette).

#### Attention Priority Queue & Cyclic Jump
- **Queue Tiers (`getAttentionQueue(agents)`)**:
  - **Tier 0 (`blocked`)**: `agent.isBlocked || agent.statusType === 'blocked'`
  - **Tier 1 (`error`)**: `(agent.statusType === 'error' && !acknowledgedActiveErrors.has(agent.id)) || unacknowledgedError.has(agent.id)`
  - **Tier 2 (`unreadDone`)**: `unacknowledgedDone.has(agent.id)` (excluding agents already in Tier 0 or 1)
  - Within each tier: sort by oldest `statusChangedAt` ascending (longest waiting first), tie-breaking by `workspaceLabel || workspaceId || ''`, then `id`.
- **Cyclic Cursor (`pickNextAttentionAgent(agents)`)** (design call: linear progression across auto-acked items):
  - Let `queue = getAttentionQueue(agents)`.
  - If `queue.length === 0`, reset `lastJumpedAgentId = null`, `nextCandidateAgentId = null`, and return `undefined`.
  - Selection order:
    1. If `lastJumpedAgentId` is still in `queue` at index `idx`, pick `queue[(idx + 1) % queue.length]`.
    2. Else if `nextCandidateAgentId` is in `queue` at index `idx` (e.g., previous jump auto-acked and removed `lastJumpedAgentId`), pick `queue[idx]`.
    3. Else pick `queue[0]`.
  - Store `lastJumpedAgentId = chosen.id` and `nextCandidateAgentId = queue.length > 1 ? queue[(chosenIdx + 1) % queue.length].id : null`, then return `{ agent: chosen, reason, index: chosenIdx, total: queue.length }`.
  - This guarantees smooth linear traversal (`B1 → E1 → E2 → D1 → B1`) instead of bouncing back to `B1` after every auto-acked Tier 1/2 item.
- **Summary Counts (`getSummary(agents)`)**:
  - `blockedCount`: Tier 0 count
  - `errorCount`: Tier 1 count
  - `urgentCount`: `blockedCount + errorCount` (drives Activity Bar badge)
  - `unreadDoneCount`: Tier 2 count
  - `totalAttentionCount`: `urgentCount + unreadDoneCount`

---

### 5.3 UI & Notification Behavior

#### Activity Bar Badge (`src/extension.ts`, `src/agentHUD.ts`)
- Driven by `urgentCount = blockedCount + errorCount` via `agentHUD.getUrgentCount()` and `agentHUD.onDidChangeUrgentCount`.
- Retain `agentHUD.getBlockedCount()` and `agentHUD.onDidChangeBlockedCount` unchanged for backward compatibility with existing tests.
- Badge tooltip dynamically describes the urgent breakdown (e.g., `"{0} agents need immediate attention"` or specific blocked/error counts).

#### Status Bar HUD (`AgentHUD.updateHUDText`)
- When `totalAttentionCount > 0`, assemble active attention segments joined by ` • `:
  - `blockedCount > 0`: `$(alert) {0} Waiting`
  - `errorCount > 0`: `$(error) {0} Error`
  - `unreadDoneCount > 0`: `$(pass-filled) {0} Done`
- Background color:
  - `errorCount > 0` → `new vscode.ThemeColor('statusBarItem.errorBackground')`
  - else `blockedCount > 0` → `new vscode.ThemeColor('statusBarItem.warningBackground')`
  - else (`unreadDoneCount > 0` only) → `undefined` (non-intrusive highlight without red/yellow alarm bar)
- When `totalAttentionCount === 0`: unchanged (`$(sync~spin) {0} Working` or `$(hubot) {0} Idle` or `$(hubot) Herdr`).
- Markdown tooltip table reflects `progress` (e.g., `working 65% (45s)`), `blockedKind` (e.g., `blocked:permission`), `error`, and `done (unread)`.

#### Context-Aware Notifications (`src/agentHUD.ts`)
- **`blocked` notification (`triggerBlockedNotification`)**:
  - Detail snippet prefers `agent.statusMessage || agent.latestOutput`.
  - `blockedKind === 'question'`:
    - Message: `"❓ Agent '{0}' has a question:"` (+ snippet)
    - Buttons: `[Quick Reply..., Focus Terminal]`
  - `blockedKind === 'auth'`:
    - Message: `"🔐 Agent '{0}' requires authentication:"` (+ snippet)
    - Buttons: `[Focus Terminal, Quick Reply...]`
  - `blockedKind === 'permission'` or `undefined`:
    - Preserves current message & buttons: `[Approve (y), Deny (n), Quick Reply..., Focus Terminal]`.
- **`done` notification (`triggerDoneNotification`)** (design call):
  - Buttons: `[Focus Terminal, Acknowledge]` (replacing passive `Dismiss`).
  - Closing the toast via `×` or ignoring it leaves the agent in `unacknowledgedDone`; clicking `Focus Terminal` attaches and acknowledges it; clicking `Acknowledge` clears `unacknowledgedDone` without switching focus.
- **`error` notification (`triggerErrorNotification`)**:
  - Triggered once per live error transition when `enableNotifications` is true and agent is not actively visible.
  - Uses `vscode.window.showErrorMessage` with detail snippet (`agent.statusMessage || agent.latestOutput`).
  - Buttons: `[Focus Terminal, Peek Output, Acknowledge]`.
- **Socket Direct Events (`handleSocketEvent`)**:
  - Support direct `agent.error` or `agent_status === 'error'` socket events similarly to `agent.blocked`, avoiding duplicate notifications via tracked state.

#### Sidebar Trees & Formatting (`src/formatters.ts`, `src/sidebarProviders.ts`, `media/icons/status-blue.svg`)
- Add `media/icons/status-blue.svg` (~140 bytes, matching existing `status-*.svg` circle style in VS Code blue `#3794ff`).
- **Visual mapping for edge-case error states** (design call):
  - **Unread persistent error (`unacknowledgedReason === 'error'`, including `error → idle`)**: visually overrides to `status-red.svg` (`charts.red`), `❌` label/rollup, and `Error (unread)` description so the user can immediately spot what drives the urgent badge.
  - **Acknowledged active error (`statusType === 'error' && errorAcknowledged`)**: visually muted to `status-gray.svg` (`charts.gray`), `Error (ack)` description, excluded from `'❌'` workspace rollup, and sorted in `sortAgents('priority')` bucket `5` (same post-ack tier as acknowledged `done`).
- `getAgentStatusIconFile` / `getAgentStatusThemeIcon`:
  - `isBlocked` or active unacked `error` or `unacknowledgedReason === 'error'` → `status-red.svg` (`charts.red`)
  - `unacknowledgedReason === 'done'` → `status-blue.svg` (`charts.blue`)
  - `working` → `status-green.svg`, `idle` → `status-yellow.svg`, acknowledged `done` or acknowledged `error` → `status-gray.svg`.
- `getAggregateStatusIcon` (for Workspaces view rollup):
  - Pass `enrichAgents` callback to `workspaceProvider` as well as `agentProvider` in `src/extension.ts` so workspaces reflect `unacknowledgedReason` and `errorAcknowledged`.
  - Rollup priority: `'🔴'` (Blocked) > `'❌'` (Active unacked or unread Error) > `'✅'` (Unread Done) > `'🟡'` (Idle) > `'🟢'` (Working) > `'⚪'` (Acknowledged Done/Error) — preserving the existing relative order of `'🔴' > '🟡' > '🟢' > '⚪'`.
- `sortAgents(..., 'priority')`:
  - `0: blocked`, `1: active unacked error or unacknowledgedReason === 'error'`, `2: unacknowledgedReason === 'done'`, `3: working`, `4: idle`, `5: acknowledged done or acknowledged error`, `6: unknown`.
- `formatAgentDisplay`:
  - Description surfaces state context cleanly:
    - `blocked`: `Permission Needed` / `Question` / `Auth Required` / `Input Needed` (+ duration + workspace)
    - `error`: `Error` (+ duration + workspace)
    - `unreadDone`: `Done (unread)` (+ duration + workspace)
    - `working` with `progress !== undefined`: `Working {progress}%` (+ duration + workspace)
  - Appends `statusMessage || latestOutput` when available.
- Agents TreeItem `contextValue`:
  - `'blockedAgent'` when `isBlocked`
  - `'errorAgent'` when active unacked error or `unacknowledged` error
  - `'unreadDoneAgent'` when `unacknowledged && statusType === 'done'`
  - `'agent'` otherwise
- Update `package.json` `view/item/context`:
  - `peekAgentOutput` available on `agent || blockedAgent || errorAgent || unreadDoneAgent`
  - `acknowledgeAgent` inline (`$(check)`) on `errorAgent || unreadDoneAgent`
  - `acknowledgeAllAgents` in `herdr-collie.agents` view title menu (`$(check-all)`)

#### HUD QuickPick (`AgentHUD.showHUDQuickPick`)
- Sort displayed agents using `sortAgents(agents, 'priority')`.
- Show inline item buttons:
  - `Focus Terminal` (`$(terminal)`)
  - `Send Prompt` (`$(comment)`)
  - `Quick Approve (y)` (`$(check)`) when `isBlocked && blockedKind !== 'question' && blockedKind !== 'auth'`
  - `Acknowledge` (`$(eye-closed)`) when `unacknowledged || (statusType === 'error' && !acked)`
- Selecting an `unreadDone` or `error` item focuses it and acknowledges it.

#### New Commands & Keybindings (`package.json`, `src/commands/sessionCommands.ts`)
- `herdr-collie.jumpToNextAttention` (`Ctrl+Alt+H N`, mac & win/linux):
  - Requires Workspace Trust (`ensureWorkspaceTrustedForAction`).
  - Fetches/uses current enriched agents, picks next target via `agentHUD.jumpToNextAttention()`.
  - Focuses the target via `openOrAttachTerminal(...)` (which automatically acknowledges `unreadDone`/`error` agents).
  - If queue is empty, displays a brief informational message (e.g., `"No agents currently need attention."`).
- `herdr-collie.acknowledgeAgent`:
  - Accepts `HerdrWorkspaceTreeItem` from tree inline action or prompts via QuickPick of unacknowledged agents when invoked from Command Palette.
- `herdr-collie.acknowledgeAllAgents`:
  - Clears all unread done / error markers and refreshes HUD + sidebar trees.

---

### 5.4 Phase 3 Readiness Hook (`src/agentHUD.ts`)

Add an internal typed event emitter on `AgentHUD`:

```typescript
export interface AgentDoneEvent {
    agent: ParsedAgent;
    sessionName: string;
    diagnosticErrors: number;
    autoVerifyPassed: boolean;
}
```

- `public readonly onDidAgentDone: vscode.Event<AgentDoneEvent>`
- Fired at the end of `handleAgentDoneTransition`:
  - When `mode === 'off'` or `summary.totalErrors === 0`: `diagnosticErrors: 0, autoVerifyPassed: true`.
  - When `summary.totalErrors > 0` and auto-verify did **not** retry (prompt mode or circuit breaker reached): `diagnosticErrors: summary.totalErrors, autoVerifyPassed: false`.
  - When `mode === 'auto'` dispatches a retry prompt back to the agent: do **not** fire `onDidAgentDone` yet (wait until the agent finishes again cleanly or hits the circuit breaker).

---

## 6. What's Left to the Builder

- Exact l10n key names and translations across `package.nls*.json` and `l10n/bundle.l10n*.json` (must pass `src/test/unit/l10n.test.ts`).
- Exact SVG markup for `media/icons/status-blue.svg` matching existing `media/icons/status-*.svg` dimensions.
- Comprehensive headless unit tests (`src/test/unit/attentionTracker.test.ts`, plus updates to `parsers.test.ts`, `formatters.test.ts`, `agentHUD.test.ts`, `sidebarProviders.test.ts`, `keybindings.test.ts`, `commands.test.ts`) and integration test coverage in `src/test/integration/agentHUDIntegration.test.ts`.
- Verification sequence: `pnpm run compile`, `pnpm test`, `pnpm run package`.
