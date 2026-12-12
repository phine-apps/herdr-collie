# Herdr Collie — Architecture & System Design

This document details the internal architecture, module responsibilities, IPC communication protocols, Workspace Trust boundaries, and key data flows of **Herdr Collie**.

---

## 1. High-Level System Architecture

Herdr Collie connects the **VS Code Extension Host** to the **Herdr CLI & Daemon** and its managed AI agents via Unix domain sockets (NDJSON), terminal integration, and Git worktrees.

```mermaid
flowchart TD
    subgraph VSCode["VS Code Process"]
        subgraph Collie["Herdr Collie Extension"]
            Ext["extension.ts<br/>(Lifecycle, Trust & Orchestration)"]
            Cmds["commands/*.ts<br/>(context, review, session, worktree)"]
            Trust["workspaceTrust.ts<br/>(Restricted Mode Guards)"]
            SockClient["socketClient.ts<br/>(Unix Domain Socket NDJSON Client)"]
            Bridge["herdrBridge.ts & configManager.ts<br/>(Terminal Bridge & Embedded TOML)"]
            HUD["agentHUD.ts & attentionTracker.ts<br/>(Attention Queue, OSC 7501, Approvals)"]
            FocusPeek["focusHistory.ts & agentPeekProvider.ts<br/>(Focus Stack & herdr-peek Virtual Doc)"]
            WorktreeMgr["worktreeManager.ts & swarmPlaybooks.ts<br/>(Worktrees, Swarms, GH/PR, Quoting)"]
            ReviewMgr["reviewManager.ts & conflictRadar.ts<br/>(Inline Review, Checkpoints, Radar)"]
            MicroTask["microTaskManager.ts & terminalLinkProvider.ts<br/>(CodeLens, QuickFix, Terminal Links)"]
        end
        EditorUI["VS Code Editor, SCM & Terminal"]
        StatusBar["Status Bar, TreeViews & Virtual Docs"]
    end

    subgraph Herdr["Herdr Platform"]
        SocketFile["Unix Domain Socket<br/>(~/.config/herdr/sessions/&lt;s&gt;/herdr.sock)"]
        Daemon["Herdr Daemon / Event Broker"]
        subgraph Swarm["Worktree Swarm"]
            Pane1["Terminal Pane 1 (Claude Code)"]
            Pane2["Terminal Pane 2 (Antigravity CLI)"]
            Pane3["Terminal Pane 3 (Custom Agent)"]
        end
    end

    subgraph GitFS["File System & Git"]
        MainRepo["Main Repository Working Tree"]
        Worktree1["Worktree: .worktrees/feat-auth"]
        Worktree2["Worktree: ../repo-fix-bug"]
    end

    EditorUI -->|Context & Terminal Events| Ext
    Ext --> Trust
    Ext --> Cmds
    Ext --> HUD
    Ext --> FocusPeek
    Ext --> Bridge
    Cmds --> WorktreeMgr
    Cmds --> ReviewMgr
    Cmds --> MicroTask

    HUD --> StatusBar
    FocusPeek --> StatusBar
    SockClient <-->|JSON-RPC / NDJSON| SocketFile
    SocketFile <--> Daemon
    Daemon --> Swarm

    WorktreeMgr -->|git worktree add/merge| GitFS
    Swarm -->|Edits code in| GitFS
```

---

## 2. Core Modules & Responsibilities

| Module | Source File | Responsibilities |
| :--- | :--- | :--- |
| **Extension Entrypoint** | `src/extension.ts` | Initializes providers, enforces Workspace Trust startup/grant transitions, manages active session state, and wires `src/commands/*`. |
| **Command Modules** | `src/commands/{context,review,session,worktree}Commands.ts`, `types.ts` | Modularized command handlers (60+ commands) split by domain, receiving shared dependencies via `CommandContext`. |
| **Workspace Trust Guards** | `src/workspaceTrust.ts` | Enforces VS Code Restricted Mode (`isWorkspaceTrusted`, `ensureWorkspaceTrustedForAction`) across background services and user wizards. |
| **Socket IPC Client** | `src/socketClient.ts` | Connects to Herdr's Unix domain socket, handles subscriptions (`events.subscribe`), caches snapshots (`session.snapshot`), enforces 5 MB buffer bounds, and narrows RPC fallbacks to unsupported-method errors. |
| **Terminal Bridge & Config** | `src/herdrBridge.ts`, `src/configManager.ts` | Manages Herdr terminal creation/auto-restore, legacy title matching, Windows `herdr` path detection, and embedded TOML config sync preserving user `HERDR_CONFIG_PATH`. |
| **Attention Queue & HUD** | `src/agentHUD.ts`, `src/attentionTracker.ts` | Pure Attention Queue state machine (OSC 7501 status, unread `done`/`error`, cyclic jump), live StatusBar HUD, interactive approvals, and closed-loop diagnostic verification. |
| **Focus History & Peek** | `src/focusHistory.ts`, `src/agentPeekProvider.ts` | Debounced focus history navigation (`Back` / `Forward` / QuickPick) and actionable `herdr-peek:` virtual documents with refresh, line-count toggle, approve/deny, and reply actions. |
| **Sidebar & Workspace HUD** | `src/sidebarProviders.ts`, `src/workspaceHUD.ts`, `src/workspaceDragAndDrop.ts` | TreeDataProviders for Sessions, Workspaces (tab hierarchy + drag-and-drop), and Agents (Grouped/Priority sort), plus active workspace StatusBar switcher. |
| **Git Worktree & Swarms** | `src/worktreeManager.ts`, `src/swarmPlaybooks.ts`, `src/gitContext.ts` | Worktree provisioning with mid-way failure rollback, `.env*` & `postCreateCommand` bootstrap, scorecards, GH Issue/PR CI integration, Best-of-N / Implementer+Reviewer playbooks, and shell-aware quoting (POSIX / PowerShell / `cmd.exe`). |
| **Review & Conflict Radar** | `src/reviewManager.ts`, `src/conflictRadar.ts` | Inline comments (`vscode.comments`), cross-worktree diffs, checkpoints & ordered rollback, and overlapping-edit detection across bare and standard worktree layouts. |
| **Micro-Tasks & Terminal Tools** | `src/microTaskManager.ts`, `src/terminalShellManager.ts`, `src/terminalLinkProvider.ts` | CodeLens, diagnostic QuickFix, specificity-ranked agent dispatch, Shell Integration failure monitor, and clickable file link resolution from active Herdr pane CWD. |
| **Parsers, Formatters & Executors** | `src/parsers.ts`, `src/formatters.ts`, `src/executors.ts` | Resilient JSON/snapshot/OSC 7501 parsers, dynamic code-fence escaping, linear-time control-sequence stripping (ReDoS-safe), and discrete-arg `execFile` wrappers with caller `env` override preservation. |

---

## 3. Communication Protocols & Key Data Flows

### A. Socket Protocol (NDJSON over Unix Domain Socket)
Herdr Collie communicates with Herdr's background socket (`~/.config/herdr/herdr.sock` or `~/.config/herdr/sessions/<session>/herdr.sock`) using newline-delimited JSON (NDJSON):

1. **Automatic Subscription**: Upon connecting, Collie subscribes to workspace, tab, pane, and agent lifecycle events (`events.subscribe`).
2. **Snapshot Querying**: `session.snapshot` feeds `AgentHUD`, `WorkspaceHUD`, `FocusHistoryCoordinator`, `TerminalLinkProvider`, and sidebar trees.
3. **Interactive Input & Key Injection**: Prefers `pane.send_input` / `agent.start` / `agent.prompt`, falling back to legacy `pane.send_text` + `pane.send_keys` **only** when the server returns an unsupported-method error (`unknown method` / `-32601`).

### B. Attention Queue, Focus History & Actionable Peek Flow

```mermaid
sequenceDiagram
    autonumber
    participant Agent as AI Agent (OSC 7501)
    participant Daemon as Herdr Daemon
    participant Sock as HerdrSocketClient
    participant HUD as AgentHUD / AttentionTracker
    participant Focus as FocusHistoryCoordinator
    participant Peek as AgentPeekProvider
    participant Dev as Developer (VS Code UI)

    Agent->>Daemon: Status transition (blocked / error / done)
    Daemon->>Sock: Push Event / Snapshot update
    Sock->>HUD: Update AttentionTracker queue & Activity Bar badge
    Dev->>HUD: Jump to Next Attention (Ctrl+Alt+H N) or Peek Output
    HUD->>Focus: Record focus transition (debounced)
    Dev->>Peek: Open `herdr-peek:` virtual document
    Peek->>Sock: Fetch pane scrollback (guarded by fetchSeq)
    Dev->>Peek: Click Approve / Deny / Reply / Acknowledge
    Peek->>Sock: Dispatch action & refresh virtual doc
```

### C. Workspace Trust (Restricted Mode) Boundary
- **Untrusted Startup**: `extension.ts` skips `configManager` initialization, `autoStartServer`, passive socket connection, and background Git scans. `HerdrReviewChangesProvider` returns a Restricted Mode placeholder without invoking Git.
- **Trust Grant Transition**: `vscode.workspace.onDidGrantWorkspaceTrust` initializes `configManager`, refreshes review/sidebar views, and connects to Herdr if `autoStartServer` is enabled or a session socket already exists.
- **Restricted Settings**: All trust-sensitive settings (`autoStartServer`, `defaultAgentCommand`, `worktree.postCreateCommand`, `worktree.copyFiles`, `sessionName`, `agentHUD.autoVerifyDiagnostics`) are marked `"restricted": true` and mirrored in `capabilities.untrustedWorkspaces.restrictedConfigurations`.

---

## 4. Security & Reliability Invariants

1. **Option & Command Injection Defense**: Discrete argument arrays via `child_process.execFile`; strict validation rejecting leading `-` and `..` in branch names, session names, and pane/agent IDs.
2. **Cross-Platform Shell Quoting**: `detectShellQuotingKind` distinguishes POSIX, PowerShell (escaping ASCII and Unicode single quotes), and `cmd.exe`; on Windows with an unknown shell, untrusted prompt interpolation is omitted.
3. **ReDoS & Buffer Protection**: Linear-time control-sequence stripping (`stripTerminalControlSequences`), pre-strip input bounds on GitHub Issue bodies and CI logs, and a 5 MB response buffer cap in `HerdrSocketClient`.
4. **Prompt Injection Defense**: `formatCodeFence(content, lang)` dynamically expands backtick fences to prevent untrusted snippets from breaking out of Markdown containers.
5. **Async Race & Rollback Safety**: Monotonic sequence counters (`refreshSequence`, `fetchSeq`) and session capture guards prevent stale async completions; Worktree/Swarm provisioning and review checkpoints roll back cleanly on failure.
