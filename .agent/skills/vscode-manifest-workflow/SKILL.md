---
name: vscode-manifest-workflow
description: End-to-end checklist for adding or modifying VS Code commands, keybindings, menus, views, or configuration settings in Herdr Collie while keeping package.json, 3-locale NLS/l10n bundles, Workspace Trust, and invariant tests 100% in sync.
---

# Adding or Modifying Commands, Menus & Settings

Follow this exact sequence whenever you touch `package.json` contributions or user-facing strings.

## 1. Implement the Command in `src/commands/`
- Place new command registrations in the matching module under `src/commands/`:
  - `contextCommands.ts`: Editor/SCM/terminal context sharing
  - `reviewCommands.ts`: Inline review, diffs, checkpoints, worktree review
  - `sessionCommands.ts`: Sessions, workspaces, tabs, agents, Attention Queue, Focus History, Peek
  - `worktreeCommands.ts`: Worktree lifecycle, Swarm Playbooks, PR/CI, Conflict Radar, Integrations
- Wire the command into `src/extension.ts` via the shared `CommandContext` (`src/commands/types.ts`).
- If the command invokes external CLIs, spawns agents, or mutates Git state, guard it with `await ensureWorkspaceTrustedForAction(vscode)`.
- Wrap callback-based `execHerdr` flows in a `Promise` if the command handler is `async`.

## 2. Declare in `package.json`
- **Commands**: Add `{ "command": "herdr-collie.<id>", "title": "%command.<id>%", "icon": "$(...)" }` to `contributes.commands`. Never duplicate IDs.
- **Menus**: Wire into `commandPalette`, `view/title`, `view/item/context`, `editor/title`, `editor/context`, `scm/title`, or `terminal/context` with explicit `when` clauses (e.g. `resourceScheme == herdr-peek`, `gitOpenRepositoryCount > 0`, `!herdr-collie.inHerdrTerminal`).
- **Keybindings**: Use conflict-free 2-stroke chords prefixed with `ctrl+alt+h` (specify both `key` and `mac`), and prefer JIS-safe keys (e.g. letters, arrows, `enter`).
- **Configuration**: If a new setting affects external execution, shell commands, session targeting, or file copying:
  1. Set `"restricted": true` on the property under `contributes.configuration.properties`.
  2. Add the **exact same key** to `capabilities.untrustedWorkspaces.restrictedConfigurations`.

## 3. Update 3-Locale Manifest NLS & Runtime l10n Bundles
- **Manifest NLS** (for every `%...%` key in `package.json`):
  - `package.nls.json` (English)
  - `package.nls.ja.json` (Japanese)
  - `package.nls.zh-cn.json` (Simplified Chinese)
- **Runtime Bundles** (for every `l10n.t('...')` call in `src/`):
  - `l10n/bundle.l10n.json`
  - `l10n/bundle.l10n.ja.json`
  - `l10n/bundle.l10n.zh-cn.json`
- Preserve all placeholder tokens (`{0}`, `{1}`, ...) identically across all three locales.
- Remove any keys that are no longer referenced in `src/` (`l10n.test.ts` fails on unused keys).
- Never localize `package.json` top-level `displayName` or `description` (protected for Marketplace).

## 4. Update Tests & Verify
- Add or update assertions in:
  - `src/test/unit/keybindings.test.ts` (new commands, icons, keybindings, menu `when` clauses)
  - `src/test/unit/workspaceTrust.test.ts` (new restricted settings or Restricted Mode command guards)
  - `src/test/unit/commands.test.ts` (handler behavior)
- Run verification:
  ```bash
  pnpm run compile
  npx mocha -r ts-node/register src/test/unit/l10n.test.ts src/test/unit/keybindings.test.ts src/test/unit/workspaceTrust.test.ts src/test/unit/repoInvariants.test.ts
  pnpm test
  ```
