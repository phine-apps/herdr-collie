# Publishing Guide

## Prerequisites

1. **VS Code Marketplace**:
- You need a Personal Access Token (PAT) from Azure DevOps.
- Login: `vsce login <publisher-name>`

## Commands

### Package

To create a `.vsix` file for testing or manual upload:

```bash
pnpm run package
```

Install the generated package locally from the Extensions view using **Install from VSIX...**, or with the CLI:

```bash
code --install-extension herdr-collie-<version>.vsix
```

### Publish to VS Code Marketplace

```bash
pnpm run publish:vsce
```

> **Note:** Because the extension is bundled with `esbuild` and managed with `pnpm`, publishing uses `vsce publish --no-dependencies` (configured in `publish:vsce`).

## Release Checklist

1. Run `pnpm run verify` (`typecheck` and unit/integration tests).
2. Build and size-check a local package with `pnpm run verify:package` (or `pnpm run package`).
3. Install the `.vsix` locally and smoke-test features (including both Trusted and Restricted Mode workspaces).
4. Update `package.json` and `CHANGELOG.md` for the release version.
