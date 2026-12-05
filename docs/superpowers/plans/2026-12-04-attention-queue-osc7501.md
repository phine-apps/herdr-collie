# Attention Queue & OSC 7501-Compatible Agent Status Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add persistent unacknowledged `done`/`error` tracking, a prioritized Attention Queue (`Blocked → Error → Unread Done`) with cyclic `Ctrl+Alt+H N` navigation, and backward-compatible OSC 7501-aligned status metadata (`error`, `blockedKind`, `progress`, `statusMessage`) to `herdr-collie`.

**Architecture:** Extract pure attention state, priority sorting, and cyclic jump cursor tracking into `src/attentionTracker.ts` (VS Code-independent) owned by `AgentHUD`. Extend `parsers.ts`, `socketClient.ts`, `formatters.ts`, `sidebarProviders.ts`, and `agentHUD.ts` to parse, enrich, render, and notify on OSC 7501 fields while preserving existing `getBlockedCount()` / `onDidChangeBlockedCount` compatibility and preparing `AgentHUD.onDidAgentDone` for Phase 3.

**Tech Stack:** TypeScript 6, VS Code Extension API (`^1.93.0`), `@vscode/l10n`, Mocha + Chai (`ts-node/register`), `esbuild`, `@vscode/vsce`, `pnpm`.

**Spec:** `docs/superpowers/specs/2026-12-04-attention-queue-osc7501-design.md`

---

## Global Constraints

- Headless Node.js testing: Every test file or helper touching `vscode` APIs MUST import `../helpers/mockVscode` as its first import line and call `resetMockState()` in `beforeEach`.
- Localization parity: Every user-facing string MUST use `@vscode/l10n` (`l10n.t(...)`) with 100% key parity across `package.nls.json`, `package.nls.ja.json`, `package.nls.zh-cn.json`, `l10n/bundle.l10n.json`, `l10n/bundle.l10n.ja.json`, and `l10n/bundle.l10n.zh-cn.json` (verified by `src/test/unit/l10n.test.ts`).
- Activity Bar badge scope: The Activity Bar badge MUST count urgent agents only (`Blocked + Error`); `Unread Done` MUST NOT increment the Activity Bar badge.
- Backward compatibility: Existing Herdr snapshots/CLI JSON without OSC 7501 fields, `AgentHUD.getBlockedCount()`, and `AgentHUD.onDidChangeBlockedCount` MUST continue working unchanged.
- Workspace Trust & security: Focus/control commands MUST gate on `ensureWorkspaceTrustedForAction(vscode)`; `MarkdownString.isTrusted` MUST remain disabled; dynamic text MUST be sanitized via `escapeMarkdownTableCell` / `extractCleanOutputSummary`.
- Packaging & paths: VSIX bundle size MUST remain under 500 KB (`pnpm run package`); never commit local absolute paths in code, comments, or tests.

## Review Focus

1. **Out-of-range, NaN, or non-integer `progress` and invalid `blockedKind` values on `idle`/`done`/`error` agents** → `parseAgents` / `parseSnapshotAgents` must ignore invalid/out-of-scope values rather than emitting `NaN%` or treating `question` on an `idle` agent as active (pinned in Task 1).
2. **Pre-existing `error` on initial connect or session switch vs. live transition** → `AttentionTracker.reconcile` must silently include pre-existing `error` agents in Tier 1 without firing a popup toast or persisting across `error → idle`, and `reset()` on session switch must clear prior unread/ack sets (pinned in Task 2 & Task 4).
3. **Auto-acked jump target disappearing from queue mid-traversal** → `pickNextAttentionAgent` must preserve `nextCandidateAgentId` so repeated `Ctrl+Alt+H N` presses traverse `B1 → E1 → E2 → D1 → B1` linearly instead of snapping back to `B1` after every auto-acked Tier 1/2 item (pinned in Task 2).
4. **Acknowledged active `error` vs. reverted `error → idle` unread error** → Formatting, workspace rollup, priority sort, and TreeItem `contextValue` must keep reverted unread errors visually red/Tier 1 while muting explicitly acknowledged active errors to gray/bucket 5 until a new `error` occurs (pinned in Task 3).
5. **Auto-Verify retry withholding `unreadDone` & stale-session guard on `Acknowledge`/`Jump` actions** → `autoVerifyDiagnostics: 'auto'` retry must NOT add the agent to `unacknowledgedDone`, and clicking `Acknowledge` or `Focus Terminal` after switching Herdr sessions must abort safely (pinned in Task 4 & Task 5).

---

## File Structure

- **Create**: `src/attentionTracker.ts` — Pure attention state machine (`unacknowledgedDone`, `unacknowledgedError`, `acknowledgedActiveErrors`), Tier 0/1/2 queue ordering, summary counters, and linear round-robin jump cursor.
- **Create**: `media/icons/status-blue.svg` — Minimal 16×16 blue circle icon (`#3794ff`, ~140 B) for `unreadDone` tree items.
- **Modify**: `src/parsers.ts` — Extend `AgentStatusType`, `AgentStatusIcon`, `BlockedKind`, `ParsedAgent`; parse `error`, `blockedKind`, `progress`, and `statusMessage` in `classifyAgentStatus`, `parseAgents`, and `parseSnapshotAgents`.
- **Modify**: `src/socketClient.ts` — Add optional OSC 7501 fields to `HerdrSnapshotPane` and `HerdrSnapshotAgent`.
- **Modify**: `src/formatters.ts` — Update `getWorkspaceStatusThemeIcon`, `getAgentStatusThemeIcon`, `getWorkspaceStatusIconFile`, `getAgentStatusIconFile`, `getAggregateStatusIcon`, `formatWorkspaceDisplay`, `formatAgentDisplay`, and `sortAgents('priority')` for `error`, `blockedKind`, `progress`, `statusMessage`, `unacknowledgedReason`, and `errorAcknowledged`.
- **Modify**: `src/sidebarProviders.ts` — Assign `contextValue` (`blockedAgent` / `errorAgent` / `unreadDoneAgent` / `agent`) and include `statusMessage` / `blockedKind` / `progress` in agent tree items.
- **Modify**: `src/agentHUD.ts` — Integrate `AttentionTracker`, `getUrgentCount()`, `onDidChangeUrgentCount`, `onDidAgentDone`, `jumpToNextAttention()`, `acknowledgeAgent()`, `acknowledgeAllAgents()`, multi-segment Status Bar HUD, context-aware `blocked` notifications, `error` notifications, updated `done` notification buttons, and `socketClient` `agent.error` handling.
- **Modify**: `src/extension.ts` — Wire `workspaceProvider` enrichment, urgent Activity Bar badge, auto-ack hooks in `openOrAttachTerminal` and `activateWorktreeReviewTarget`, and session-switch `AttentionTracker` reset.
- **Modify**: `src/commands/sessionCommands.ts` — Auto-ack on `peekAgentOutput`; register `herdr-collie.jumpToNextAttention`, `herdr-collie.acknowledgeAgent`, and `herdr-collie.acknowledgeAllAgents`.
- **Modify**: `package.json`, `package.nls.json`, `package.nls.ja.json`, `package.nls.zh-cn.json`, `l10n/bundle.l10n.json`, `l10n/bundle.l10n.ja.json`, `l10n/bundle.l10n.zh-cn.json` — Register new commands, menus, `Ctrl+Alt+H N` keybinding, and localized strings.
- **Tests (Create/Modify)**: `src/test/unit/attentionTracker.test.ts` (new), `src/test/unit/parsers.test.ts`, `src/test/unit/formatters.test.ts`, `src/test/unit/sidebarProviders.test.ts`, `src/test/unit/agentHUD.test.ts`, `src/test/unit/commands.test.ts`, `src/test/unit/keybindings.test.ts`, `src/test/integration/agentHUDIntegration.test.ts`.

---

### Task 1: OSC 7501-Compatible Data Model & Parsers

**Files:**
- Modify: `src/parsers.ts:22-38,235-333,466-527`
- Modify: `src/socketClient.ts:22-41`
- Test: `src/test/unit/parsers.test.ts`, `src/test/unit/agentHUD.test.ts`

**Interfaces:**
- Consumes: `extractCleanOutputSummary` in `src/parsers.ts`.
- Produces (`src/parsers.ts`):
  - `export type AgentStatusType = 'working' | 'blocked' | 'error' | 'idle' | 'done' | 'unknown';`
  - `export type BlockedKind = 'permission' | 'question' | 'auth';`
  - `export type AgentStatusIcon = '🟢' | '🟡' | '🔴' | '❌' | '⚪';`
  - `ParsedAgent` optional fields: `isError?: boolean`, `blockedKind?: BlockedKind`, `progress?: number`, `statusMessage?: string`, `unacknowledged?: boolean`, `unacknowledgedReason?: 'done' | 'error'`, `errorAcknowledged?: boolean`.
  - `classifyAgentStatus(statusRaw: string): { status: string; statusType: AgentStatusType; statusIcon: AgentStatusIcon; isWorking: boolean; isBlocked: boolean; isError: boolean }`

- [ ] **Step 1: Write failing parser tests for `error`, `blockedKind`, `progress`, and `statusMessage`**

Add tests in `src/test/unit/parsers.test.ts` and `src/test/unit/agentHUD.test.ts` (`classifyAgentStatus` block):
```typescript
it('classifies error/failed/crashed states', () => {
    for (const raw of ['error', 'failed', 'failure', 'crashed']) {
        const res = classifyAgentStatus(raw);
        expect(res.statusType).to.equal('error');
        expect(res.statusIcon).to.equal('❌');
        expect(res.isError).to.be.true;
        expect(res.isWorking).to.be.false;
        expect(res.isBlocked).to.be.false;
    }
});

it('parses OSC 7501 fields (blockedKind, progress, statusMessage) in parseAgents and parseSnapshotAgents with bounds validation', () => {
    const cliRaw = JSON.stringify({
        agents: [
            { pane_id: 'w1:p1', name: 'claude', agent_status: 'blocked', blocked_kind: 'question', progress: 42.6, status_message: '  Choose DB:\nPostgres or SQLite?  ' },
            { pane_id: 'w1:p2', name: 'codex', status: 'error', kind: 'permission', progress: 150, msg: 'Exit code 1' },
            { pane_id: 'w1:p3', name: 'agy', status: 'working', progress: 'NaN', kind: 'auth' },
            { pane_id: 'w1:p4', name: 'copilot', status: 'idle', blocked_kind: 'question', progress: 50 }
        ]
    });
    const cliAgents = parseAgents(cliRaw);
    expect(cliAgents[0].blockedKind).to.equal('question');
    expect(cliAgents[0].progress).to.equal(43);
    expect(cliAgents[0].statusMessage).to.equal('Choose DB: Postgres or SQLite?');
    expect(cliAgents[1].statusType).to.equal('error');
    expect(cliAgents[1].isError).to.be.true;
    expect(cliAgents[1].blockedKind).to.be.undefined;
    expect(cliAgents[1].progress).to.be.undefined;
    expect(cliAgents[1].statusMessage).to.equal('Exit code 1');
    expect(cliAgents[2].progress).to.be.undefined;
    expect(cliAgents[2].blockedKind).to.be.undefined;
    expect(cliAgents[3].blockedKind).to.be.undefined;
    expect(cliAgents[3].progress).to.be.undefined;

    const snapAgents = parseSnapshotAgents({
        workspaces: [{ workspace_id: 'w1', label: 'repo' }],
        panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', kind: 'auth', progress: -5, msg: 'Login required' }],
        agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'blocked' }]
    });
    expect(snapAgents[0].blockedKind).to.equal('auth');
    expect(snapAgents[0].progress).to.equal(0);
    expect(snapAgents[0].statusMessage).to.equal('Login required');
});
```

- [ ] **Step 2: Run parser & classifyAgentStatus tests to verify they fail**

Run: `npx mocha -r ts-node/register src/test/unit/parsers.test.ts src/test/unit/agentHUD.test.ts --grep "OSC 7501|error/failed/crashed"`
Expected: FAIL because `error` classifies as `idle` and `blockedKind`/`progress`/`statusMessage` are undefined.

- [ ] **Step 3: Update `src/socketClient.ts` and `src/parsers.ts`**

1. In `src/socketClient.ts`, add optional `blocked_kind?: string`, `kind?: string`, `progress?: number`, `status_message?: string`, `msg?: string` to `HerdrSnapshotPane` and `HerdrSnapshotAgent`.
2. In `src/parsers.ts`:
   - Update `AgentStatusType`, `BlockedKind`, `AgentStatusIcon`, and `ParsedAgent`.
   - Update `classifyAgentStatus` to recognize `'error' | 'failed' | 'failure' | 'crashed'` → `statusType: 'error'`, `statusIcon: '❌'`, `isError: true`, and include `isError: false` on all other branches.
   - Add private helpers `parseBlockedKind(statusType, ...candidates)` (returns `'permission' | 'question' | 'auth'` only when `statusType === 'blocked'`), `parseProgress(statusType, ...candidates)` (clamps finite numeric / numeric string in `0..100` and rounds to integer only when `statusType === 'working' || statusType === 'blocked'`), and `parseStatusMessage(...candidates)` (sanitizes via `extractCleanOutputSummary(raw, 120)`).
   - Share a single helper `buildParsedAgentRecord(a, matchedWs, matchedPane)` used by both `parseAgents` and `parseSnapshotAgents` so CLI and snapshot parsing never drift.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx mocha -r ts-node/register src/test/unit/parsers.test.ts src/test/unit/agentHUD.test.ts`
Expected: PASS (0 failing).

- [ ] **Step 5: Commit**

```bash
git add src/parsers.ts src/socketClient.ts src/test/unit/parsers.test.ts src/test/unit/agentHUD.test.ts
git commit -m "feat: add OSC 7501-compatible status fields to parsers and socket types"
```

---

### Task 2: Pure `AttentionTracker` Module

**Files:**
- Create: `src/attentionTracker.ts`
- Test: `src/test/unit/attentionTracker.test.ts`

**Interfaces:**
- Consumes: `ParsedAgent` from `src/parsers.ts`.
- Produces (`src/attentionTracker.ts`):
  - `export type AttentionReason = 'blocked' | 'error' | 'unreadDone';`
  - `export interface AttentionSummary { blockedCount: number; errorCount: number; urgentCount: number; unreadDoneCount: number; totalAttentionCount: number; }`
  - `export interface AttentionQueueEntry { agent: ParsedAgent; reason: AttentionReason; }`
  - `export interface AttentionJumpResult { agent: ParsedAgent; reason: AttentionReason; index: number; total: number; }`
  - `export interface ReconcileResult { newlyBlocked: ParsedAgent[]; newlyErrored: ParsedAgent[]; newlyDone: ParsedAgent[]; }`
  - `export class AttentionTracker`:
    - `reconcile(agents: ParsedAgent[], options?: { isVisibleActive?: (agent: ParsedAgent) => boolean }): ReconcileResult`
    - `markUnreadDone(agentId: string): boolean`
    - `acknowledge(agentId: string, currentAgents?: ParsedAgent[]): boolean`
    - `acknowledgeWorkspace(workspaceId: string, currentAgents: ParsedAgent[]): boolean`
    - `acknowledgeAll(currentAgents?: ParsedAgent[]): boolean`
    - `reset(): void`
    - `enrichAgents(agents: ParsedAgent[]): ParsedAgent[]`
    - `getAttentionQueue(agents: ParsedAgent[]): AttentionQueueEntry[]`
    - `getSummary(agents: ParsedAgent[]): AttentionSummary`
    - `pickNextAttentionAgent(agents: ParsedAgent[]): AttentionJumpResult | undefined`

- [ ] **Step 1: Write failing unit tests in `src/test/unit/attentionTracker.test.ts`**

Cover all core rules and Review Focus edge cases:
1. `reconcile` detects `newlyBlocked` (`prev?.statusType !== 'blocked'`), `newlyErrored` (only when `prev` exists and `prev.statusType !== 'error'`), and `newlyDone` (`prev?.isWorking && curr.statusType === 'done'`).
2. Pre-existing `error` on initial `reconcile` (no `prev`) does NOT populate `newlyErrored` or `unacknowledgedError` (if it later goes `idle`, it clears), yet `getSummary` counts it in `errorCount` / `urgentCount` unless acknowledged.
3. Live `error` transition while unfocused persists in `unacknowledgedError` even after `error → idle`, and clears only on `acknowledge()` or `statusType === 'working'`.
4. `acknowledge(agentId)` on an active `error` agent adds it to `acknowledgedActiveErrors` so `urgentCount` drops to 0 and `enrichAgents` sets `errorAcknowledged: true`; leaving `error` clears `acknowledgedActiveErrors`, and entering a subsequent `error` alerts again.
5. `acknowledgeWorkspace(wsId, agents)` clears unread `done` and `error` (and acks active errors) for all matching workspace agents.
6. `getAttentionQueue` orders Tier 0 (`blocked`) → Tier 1 (`error`) → Tier 2 (`unreadDone`), oldest `statusChangedAt` first within each tier.
7. `pickNextAttentionAgent` traverses `[B1, E1, E2, D1]` linearly as `B1 → E1 (ack E1) → E2 (ack E2) → D1 (ack D1) → B1` using `nextCandidateAgentId` when the previously jumped item was auto-acked and removed from the queue.
8. `reset()` clears all sets and cursor state; removed agents are pruned.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx mocha -r ts-node/register src/test/unit/attentionTracker.test.ts`
Expected: FAIL with module not found `../../attentionTracker`.

- [ ] **Step 3: Implement `src/attentionTracker.ts`**

Implement `AttentionTracker` with the exact methods in `Interfaces` above:
- Keep `lastKnownAgents: Map<string, { statusType: AgentStatusType; isWorking: boolean; isBlocked: boolean }>` internally (or accept previous state cleanly) so `reconcile` works deterministically even in standalone unit tests without `AgentHUD`.
- Implement `isUrgentError(agent)` as `(agent.statusType === 'error' && !this.acknowledgedActiveErrors.has(agent.id)) || this.unacknowledgedError.has(agent.id)`.
- Implement `enrichAgents(agents)` setting `unacknowledged: true, unacknowledgedReason: 'error'` when `unacknowledgedError.has(id)` (or active unacked `error` → `unacknowledged: true, unacknowledgedReason: 'error'`, wait: let's keep `unacknowledged` specifically for unread items: for active unacked `error` `unacknowledged: true, unacknowledgedReason: 'error'`, for `error → idle` still in `unacknowledgedError`: `unacknowledged: true, unacknowledgedReason: 'error'`, for `unacknowledgedDone`: `unacknowledged: true, unacknowledgedReason: 'done'`, and for `statusType === 'error' && acknowledgedActiveErrors.has(id)`: `unacknowledged: false, errorAcknowledged: true`).
- Implement `pickNextAttentionAgent(agents)` with `lastJumpedAgentId` + `nextCandidateAgentId` linear cursor preservation.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx mocha -r ts-node/register src/test/unit/attentionTracker.test.ts`
Expected: PASS (all cases).

- [ ] **Step 5: Commit**

```bash
git add src/attentionTracker.ts src/test/unit/attentionTracker.test.ts
git commit -m "feat: add pure AttentionTracker state machine and cyclic queue"
```

---

### Task 3: Formatting, Blue Unread Icon & Sidebar Tree Visuals

**Files:**
- Create: `media/icons/status-blue.svg`
- Modify: `src/formatters.ts:148-276,383-499,538-656`
- Modify: `src/sidebarProviders.ts:186-273,317-370`
- Test: `src/test/unit/formatters.test.ts`, `src/test/unit/sidebarProviders.test.ts`

**Interfaces:**
- Consumes: `ParsedAgent` (`isError`, `blockedKind`, `progress`, `statusMessage`, `unacknowledged`, `unacknowledgedReason`, `errorAcknowledged`) from `src/parsers.ts`.
- Produces:
  - `media/icons/status-blue.svg`
  - Updated `getAgentStatusIconFile(statusIcon?, isBlocked?, options?)`, `getAgentStatusThemeIcon(...)`, `getWorkspaceStatusIconFile(...)`, `getWorkspaceStatusThemeIcon(...)`, `getAggregateStatusIcon(agents)` in `src/formatters.ts` (preserving existing 1-arg / 2-arg call compatibility).
  - Updated `HerdrWorkspaceProvider` agent `contextValue` (`'blockedAgent' | 'errorAgent' | 'unreadDoneAgent' | 'agent'`) in `src/sidebarProviders.ts`.

- [ ] **Step 1: Write failing tests in `src/test/unit/formatters.test.ts` and `src/test/unit/sidebarProviders.test.ts`**

Add tests asserting:
1. `getAggregateStatusIcon`: priority `'🔴' > '❌' > '✅' > '🟡' > '🟢' > '⚪'`, where `errorAcknowledged: true` yields `'⚪'` (does NOT trigger `'❌'`), and `unacknowledgedReason: 'error'` on an `idle` agent yields `'❌'`.
2. `sortAgents(..., 'priority')`: order is `blocked` (0) → active unacked / unread `error` (1) → `unreadDone` (2) → `working` (3) → `idle` (4) → acked `done` / `errorAcknowledged` (5).
3. `formatAgentDisplay`:
   - `blockedKind: 'question'` → description includes `Question` and `statusMessage`
   - `blockedKind: 'auth'` → description includes `Auth Required`
   - `working` with `progress: 65` → description includes `Working 65%`
   - `unacknowledgedReason: 'done'` → `statusIconFile === 'status-blue.svg'`, description includes `Done (unread)`
   - `unacknowledgedReason: 'error'` (even with `statusType: 'idle'`) → `statusIconFile === 'status-red.svg'`, description includes `Error (unread)`
   - `errorAcknowledged: true` → `statusIconFile === 'status-gray.svg'`, description includes `Error (ack)`
4. `HerdrWorkspaceProvider('agents', ...)` sets `contextValue` to `'blockedAgent'`, `'errorAgent'`, `'unreadDoneAgent'`, and `'agent'` appropriately when `enrichAgents` supplies attention metadata.

- [ ] **Step 2: Run formatter & sidebar provider tests to verify they fail**

Run: `npx mocha -r ts-node/register src/test/unit/formatters.test.ts src/test/unit/sidebarProviders.test.ts`
Expected: FAIL on new assertions.

- [ ] **Step 3: Create `media/icons/status-blue.svg` and update `src/formatters.ts` & `src/sidebarProviders.ts`**

1. Create `media/icons/status-blue.svg` matching `media/icons/status-green.svg` with `fill="#3794ff"`.
2. In `src/formatters.ts`:
   - Add `'❌'` (`charts.red` / `status-red.svg`) and `'✅'` (`charts.blue` / `status-blue.svg`) handling to `getWorkspaceStatusThemeIcon` and `getWorkspaceStatusIconFile`.
   - Update `getAgentStatusIconFile` / `getAgentStatusThemeIcon` to accept optional `agentMeta?: Pick<ParsedAgent, 'statusType' | 'unacknowledgedReason' | 'errorAcknowledged'>` (retaining positional defaults for existing callers):
     - `isBlocked || statusIcon === '🔴' || agentMeta?.unacknowledgedReason === 'error' || (agentMeta?.statusType === 'error' && !agentMeta?.errorAcknowledged)` → `status-red.svg` / `charts.red`
     - `agentMeta?.errorAcknowledged` → `status-gray.svg` / `charts.gray`
     - `agentMeta?.unacknowledgedReason === 'done'` → `status-blue.svg` / `charts.blue`
   - Add helper `getEffectiveAgentBadgeIcon(agent: ParsedAgent): '🔴' | '❌' | '✅' | '🟡' | '🟢' | '⚪'` used by `getAggregateStatusIcon` and `formatWorkspaceDisplay` (including `agentBadges` count ordering `['🔴', '❌', '✅', '🟡', '🟢', '⚪']`).
   - Update `formatAgentDisplay` to format `Permission Needed` / `Question` / `Auth Required` / `Input Needed`, `Error (unread)` / `Error (ack)` / `Error`, `Done (unread)`, `Working {0}%`, and prefer `agent.statusMessage || agent.latestOutput` for detail snippet.
   - Update `sortAgents(..., 'priority')` with the 7-bucket priority mapping from the spec.
3. In `src/sidebarProviders.ts`:
   - Compute `contextValue` for each agent `HerdrWorkspaceTreeItem`: `'blockedAgent'` if `a.isBlocked`, `'errorAgent'` if `a.unacknowledgedReason === 'error' || (a.statusType === 'error' && !a.errorAcknowledged)`, `'unreadDoneAgent'` if `a.unacknowledgedReason === 'done'`, else `'agent'`.
   - Also apply `this.enrichAgents` in `workspaces` mode (both socket snapshot and CLI fallback) when `enrichAgents` is provided.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx mocha -r ts-node/register src/test/unit/formatters.test.ts src/test/unit/sidebarProviders.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add media/icons/status-blue.svg src/formatters.ts src/sidebarProviders.ts src/test/unit/formatters.test.ts src/test/unit/sidebarProviders.test.ts
git commit -m "feat: render unread done, error, blockedKind, and progress in formatters and sidebar"
```

---

### Task 4: `AgentHUD` Integration (Attention Queue, Context-Aware Notifications, Badge & `onDidAgentDone`)

**Files:**
- Modify: `src/agentHUD.ts:272-1204`
- Test: `src/test/unit/agentHUD.test.ts`, `src/test/integration/agentHUDIntegration.test.ts`

**Interfaces:**
- Consumes: `AttentionTracker` from `src/attentionTracker.ts`, `sortAgents` / `formatAgentDisplay` from `src/formatters.ts`.
- Produces (`src/agentHUD.ts`):
  - `export interface AgentDoneEvent { agent: ParsedAgent; sessionName: string; diagnosticErrors: number; autoVerifyPassed: boolean; }`
  - `public readonly onDidChangeUrgentCount: vscode.Event<number>`
  - `public readonly onDidAgentDone: vscode.Event<AgentDoneEvent>`
  - `public getUrgentCount(): number`
  - `public getAttentionSummary(): AttentionSummary`
  - `public getUnacknowledgedAgents(): ParsedAgent[]`
  - `public acknowledgeAgent(agentId: string): boolean`
  - `public acknowledgeWorkspace(workspaceId: string): boolean`
  - `public acknowledgeAllAgents(): boolean`
  - `public jumpToNextAttention(): Promise<AttentionJumpResult | undefined>`
  - Existing `getBlockedCount()` and `onDidChangeBlockedCount` preserved.

- [ ] **Step 1: Write failing tests in `src/test/unit/agentHUD.test.ts` and `src/test/integration/agentHUDIntegration.test.ts`**

Add tests covering:
1. **Urgent Badge (`Blocked + Error`) vs `Unread Done`**: `getUrgentCount()` and `onDidChangeUrgentCount` include `blocked` + unacked `error`, while `unreadDone` does NOT increment `getUrgentCount()` (only updates Status Bar `$(pass-filled) N Done`). Existing `getBlockedCount()` / `onDidChangeBlockedCount` still passes.
2. **Context-aware `blockedKind` notifications**:
   - `blockedKind === 'question'` shows `"❓ Agent '...' has a question:"` with `[Quick Reply..., Focus Terminal]` (no `Approve (y)`).
   - `blockedKind === 'auth'` shows `"🔐 Agent '...' requires authentication:"` with `[Focus Terminal, Quick Reply...]`.
   - `blockedKind === 'permission'` / `undefined` keeps `[Approve (y), Deny (n), Quick Reply..., Focus Terminal]`.
3. **Error notifications & pre-existing error silence**:
   - Live `working → error` while unfocused fires `showErrorMessage` once with `[Focus Terminal, Peek Output, Acknowledge]`; clicking `Acknowledge` removes urgent count.
   - Pre-existing `error` on initial refresh does NOT fire `showErrorMessage`, yet increments `getUrgentCount()`.
   - Direct socket `agent.error` event fires `showErrorMessage` once (deduped).
4. **Done notification & Auto-Verify interaction**:
   - Clean `working → done` while unfocused adds to `unreadDone`, shows `[Focus Terminal, Acknowledge]` toast; ignoring/closing leaves `unreadDoneCount === 1`; clicking `Acknowledge` clears it; if session changed before click, warns & aborts.
   - `autoVerifyDiagnostics === 'auto'` dispatching a retry does NOT mark `unreadDone` and does NOT fire `onDidAgentDone`.
   - Clean completion fires `onDidAgentDone` with `{ diagnosticErrors: 0, autoVerifyPassed: true }`; prompt mode with errors fires `onDidAgentDone` with `{ diagnosticErrors: N, autoVerifyPassed: false }` and adds to `unreadDone`.
5. **StatusBar & `showHUDQuickPick`**:
   - Multi-segment StatusBar (`$(alert) 1 Waiting • $(error) 1 Error • $(pass-filled) 2 Done`) and `errorBackground` / `warningBackground` / `undefined` precedence.
   - `showHUDQuickPick` sorts by priority, omits `Quick Approve (y)` for `question`/`auth`, shows `Acknowledge` button on unread/error items.
6. **Integration (`agentHUDIntegration.test.ts`)**: End-to-end socket snapshot transition `working → done` and `working → error` updating StatusBar, `getUrgentCount()`, `jumpToNextAttention()`, and `acknowledgeAgent()`.

- [ ] **Step 2: Run `agentHUD` unit & integration tests to verify they fail**

Run: `npx mocha -r ts-node/register src/test/unit/agentHUD.test.ts src/test/integration/agentHUDIntegration.test.ts`
Expected: FAIL on new assertions.

- [ ] **Step 3: Implement `AttentionTracker` integration in `src/agentHUD.ts`**

1. Add `private attentionTracker = new AttentionTracker()`, `private latestEnrichedAgents: ParsedAgent[] = []`, `private _onDidChangeUrgentCount`, `private _onDidAgentDone`, `private currentUrgentCount = 0`, `private currentAttentionSummary: AttentionSummary`.
2. Reset `attentionTracker.reset()`, `latestEnrichedAgents = []`, and fire updated urgent count in `updateSocketClient(...)`.
3. In `handleSocketEvent`, handle `agent.error` / `agent_status === 'error'` via `notifiedErrorAgents` set (similarly to `notifiedBlockedAgents`), firing `triggerErrorNotification`.
4. In `refresh` / `processAgentStateTransitions`:
   - Track `newlyErrored` (for live transitions when `!isVisibleActive`, firing `triggerErrorNotification`).
   - Update `handleAgentDoneTransition`: check `isAgentTerminalActive(agent, sessionName, isVisibleInHerdr)` cleanly; only call `this.attentionTracker.markUnreadDone(agent.id)` and `this.refreshFromCachedState()` when NOT auto-retrying and `!isActiveTerminal`; fire `_onDidAgentDone.fire(...)` per spec Section 5.4.
   - Update `enrichAgentsWithStateMetadata` to merge `this.attentionTracker.enrichAgents(...)` so `AgentHUD`, `agentProvider`, and `workspaceProvider` all receive consistent `unacknowledged` / `unacknowledgedReason` / `errorAcknowledged` flags.
5. Update `triggerBlockedNotification`, `triggerDoneNotification`, `triggerErrorNotification`, `updateHUDText`, and `showHUDQuickPick` per spec Section 5.3.
6. Implement `acknowledgeAgent`, `acknowledgeWorkspace`, `acknowledgeAllAgents`, `jumpToNextAttention`, and `dispose` cleanup for the new EventEmitters.
   - Note: Keep `src/test/unit/agentHUD.test.ts` existing tests passing (if any existing test checks `triggerDoneNotification` message, verify it remains compatible).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx mocha -r ts-node/register src/test/unit/agentHUD.test.ts src/test/integration/agentHUDIntegration.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/agentHUD.ts src/test/unit/agentHUD.test.ts src/test/integration/agentHUDIntegration.test.ts
git commit -m "feat: integrate AttentionTracker, OSC 7501 notifications, and onDidAgentDone into AgentHUD"
```

---

### Task 5: Commands, Keybindings, Auto-Ack Hooks, Extension Wiring & L10n Parity

**Files:**
- Modify: `src/extension.ts:192-194,246-259,565-572,779-811`
- Modify: `src/commands/sessionCommands.ts:679-750`
- Modify: `package.json:61-656,863-924`
- Modify: `package.nls.json`, `package.nls.ja.json`, `package.nls.zh-cn.json`
- Modify: `l10n/bundle.l10n.json`, `l10n/bundle.l10n.ja.json`, `l10n/bundle.l10n.zh-cn.json`
- Test: `src/test/unit/commands.test.ts`, `src/test/unit/keybindings.test.ts`, `src/test/unit/l10n.test.ts`

**Interfaces:**
- Consumes: `AgentHUD.getUrgentCount()`, `onDidChangeUrgentCount`, `jumpToNextAttention()`, `acknowledgeAgent()`, `acknowledgeWorkspace()`, `acknowledgeAllAgents()`, `enrichAgentsWithStateMetadata()`.
- Produces:
  - Commands `herdr-collie.jumpToNextAttention` (`Ctrl+Alt+H N`), `herdr-collie.acknowledgeAgent`, `herdr-collie.acknowledgeAllAgents`.
  - Auto-ack hooks when focusing agent/workspace terminal, peeking output, or starting worktree review.

- [ ] **Step 1: Write failing tests in `src/test/unit/keybindings.test.ts` and `src/test/unit/commands.test.ts`**

1. In `src/test/unit/keybindings.test.ts`: assert `herdr-collie.jumpToNextAttention`, `herdr-collie.acknowledgeAgent`, `herdr-collie.acknowledgeAllAgents` exist in `package.json` `contributes.commands`, and `herdr-collie.jumpToNextAttention` is bound to `ctrl+alt+h n` (both `key` and `mac`).
2. In `src/test/unit/commands.test.ts`:
   - `herdr-collie.jumpToNextAttention` calls `agentHUD.jumpToNextAttention()` and attaches to the returned agent (or shows informational message when empty), respecting Workspace Trust.
   - `herdr-collie.acknowledgeAgent` acknowledges from a `HerdrWorkspaceTreeItem` or QuickPick selection and refreshes providers.
   - `herdr-collie.acknowledgeAllAgents` calls `agentHUD.acknowledgeAllAgents()` and refreshes providers.
   - `herdr-collie.peekAgentOutput` triggers `agentHUD.acknowledgeAgent(targetAgent)`.
   - `herdr-collie.attachWorkspace` auto-acks target agent (or workspace when `isAgent === false`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx mocha -r ts-node/register src/test/unit/keybindings.test.ts src/test/unit/commands.test.ts src/test/unit/l10n.test.ts`
Expected: FAIL on missing commands/keybindings/handlers.

- [ ] **Step 3: Wire `src/extension.ts`, `src/commands/sessionCommands.ts`, `package.json`, and NLS/l10n bundles**

1. In `src/extension.ts`:
   - Pass `(agents) => agentHUD.enrichAgentsWithStateMetadata(agents)` to `workspaceProvider` as well as `agentProvider`.
   - Update `updateAgentBadge` to use `agentHUD.getUrgentCount()` and `agentHUD.onDidChangeUrgentCount` (computing tooltip from `agentHUD.getAttentionSummary()`).
   - Wrap `openOrAttachTerminal` passed into `commandCtx` (or invoke in `attachWorkspace` & `activateWorktreeReviewTarget`): when focusing an agent (`isAgent && target`), call `agentHUD.acknowledgeAgent(target)` + refresh; when focusing a workspace (`!isAgent && (targetWorkspaceId || target)`), call `agentHUD.acknowledgeWorkspace(targetWorkspaceId || target)` + refresh; in `activateWorktreeReviewTarget`, if `target.agentId`, call `agentHUD.acknowledgeAgent(target.agentId)`.
2. In `src/commands/sessionCommands.ts`:
   - In `attachWorkspace`, auto-ack on agent/workspace focus (when target belongs to `ctx.getActiveSidebarSession()`).
   - In `peekAgentOutput`, call `ctx.agentHUD.acknowledgeAgent(targetAgent)` when output is fetched and refresh providers.
   - Register `herdr-collie.jumpToNextAttention`, `herdr-collie.acknowledgeAgent`, and `herdr-collie.acknowledgeAllAgents`, pushing disposables to `context.subscriptions`.
3. In `package.json`:
   - Add `herdr-collie.jumpToNextAttention` (`$(bell)`), `herdr-collie.acknowledgeAgent` (`$(check)`), `herdr-collie.acknowledgeAllAgents` (`$(check-all)`).
   - Add `commandPalette` entries for `jumpToNextAttention`, `acknowledgeAgent`, `acknowledgeAllAgents`.
   - Update `view/title` (`acknowledgeAllAgents` on `view == herdr-collie.agents`, `navigation@2`) and `view/item/context` (`peekAgentOutput` `when` includes `errorAgent || unreadDoneAgent`, `acknowledgeAgent` inline on `errorAgent || unreadDoneAgent`).
   - Add keybinding `ctrl+alt+h n` (`key` and `mac`) for `herdr-collie.jumpToNextAttention`.
4. Update `package.nls.json`, `package.nls.ja.json`, `package.nls.zh-cn.json`, and `l10n/bundle.l10n.json`, `l10n/bundle.l10n.ja.json`, `l10n/bundle.l10n.zh-cn.json` with every new manifest key and `l10n.t(...)` string across Tasks 3–5.

- [ ] **Step 4: Run unit tests including `l10n.test.ts`**

Run: `npx mocha -r ts-node/register src/test/unit/keybindings.test.ts src/test/unit/commands.test.ts src/test/unit/l10n.test.ts`
Expected: PASS (100% l10n parity and command/keybinding checks green).

- [ ] **Step 5: Commit**

```bash
git add src/extension.ts src/commands/sessionCommands.ts package.json package.nls.json package.nls.ja.json package.nls.zh-cn.json l10n/ src/test/unit/keybindings.test.ts src/test/unit/commands.test.ts
git commit -m "feat: wire jumpToNextAttention, acknowledge commands, auto-ack hooks, and l10n"
```

---

### Task 6: Full Verification & VSIX Packaging

**Files:**
- Verify all modified/created files across workspace.

- [ ] **Step 1: Run TypeScript compile check**

Run: `pnpm run compile`
Expected: Exit code 0 with zero TypeScript errors.

- [ ] **Step 2: Run full test suite (Unit + Integration)**

Run: `pnpm test`
Expected: All unit and integration test suites pass with 0 failures and 0 skipped tests.

- [ ] **Step 3: Run production bundle & VSIX packaging check**

Run: `pnpm run package`
Expected: Produces `.vsix` cleanly with zero warnings and size under 500 KB (remove generated `.vsix` artifact afterwards so git working tree stays clean).

- [ ] **Step 4: Verify no local absolute paths leaked into staged/tracked files**

Run: `git status && git diff --stat`
Expected: Clean diff with no `.vsix` or `.log` artifacts and no local filesystem paths.
