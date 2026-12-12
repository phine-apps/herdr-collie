---
name: headless-vscode-testing
description: Patterns and invariants for writing fast, deterministic unit and integration tests in Herdr Collie's headless Node.js Mocha test harness (mockVscode, child_process stubbing, temp Git repos, and async race contract tests).
---

# Headless VS Code Testing Guide (Herdr Collie)

All tests execute directly under Node.js (`mocha -r ts-node/register`) without launching VS Code Electron.

## 1. Mandatory File Header & Mock Import Order
Every test file under `src/test/` MUST start with the MIT license header, and any file touching `vscode` APIs MUST import `../helpers/mockVscode` as its **first** runtime import:

```typescript
/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { expect } from 'chai';
import { mockState, mockVscode, resetMockState } from '../helpers/mockVscode';
```

Always call `resetMockState()` in `beforeEach()` and restore any monkey-patched methods (such as `cp.execFile`, `cp.spawn`, `mockVscode.commands.registerCommand`, or `process.env`) inside `afterEach()` / `try ... finally`.

## 2. Stubbing External Processes (`child_process`)
- Patch `cp.execFile` / `cp.spawn` in unit tests instead of invoking real `herdr` or `gh` binaries.
- For `execFile`, remember it can be called with either `(file, args, cb)` or `(file, args, options, cb)`:
  ```typescript
  (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
      const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
      callback?.(null, 'stdout', '');
      return {} as any;
  };
  ```
- For real Git integration tests (`src/test/integration/`), create isolated temporary repositories with `fs.mkdtempSync(path.join(os.tmpdir(), 'collie-test-'))`, initialize with `git init`, and always remove them in `afterEach`/`finally` (`fs.rmSync(tmpDir, { recursive: true, force: true })`).

## 3. Writing Async Race & Out-of-Order Contract Tests
Because stale-response races are a top bug source in this repo, explicitly test them when modifying stateful controllers (`AgentHUD`, `WorkspaceHUD`, `AgentPeekProvider`, `FocusHistoryCoordinator`, `extension.ts`):
- **Deferred promises**: Create manually controlled `{ promise, resolve, reject }` gates so request #1 resolves **after** request #2, then assert that request #1's stale data does not overwrite request #2's state.
- **Mid-flight disconnect / dispose**: Start an async refresh, trigger `disconnect` or `dispose()` before it resolves, then resolve the deferred promise and assert no UI updates or throws occur.
- **Session switch mid-flight**: Start a session-scoped CLI lookup, switch `activeSidebarSession`, then complete the callback and assert no mutations occur for the old session.

## 4. URI, Socket & Sandbox Notes
- Align virtual document URI expectations (`herdr-peek:`) with `MockUri.toString()`—avoid double-encoding query parameters.
- Unix domain socket transport tests in `socketClient.test.ts` bind a local socket; in restricted sandboxes, set `HERDR_TEST_SOCKET_DIR` to a writable directory if needed.
- Always dispose timers, watchers, and providers (`hud.dispose()`, `radar.dispose()`, `provider.dispose()`) in `finally` blocks to avoid `EMFILE` / hanging Mocha processes.

## 5. Running Tests
```bash
pnpm run compile
pnpm run test:unit
pnpm run test:integration
# Single file fast loop:
npx mocha -r ts-node/register src/test/unit/<target>.test.ts
```
