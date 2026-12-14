## Description

<!-- Please include a summary of the change and which issue is fixed. Please also include relevant motivation and context. -->

Fixes # (issue)

## Type of change

- [ ] Bug fix (non-breaking change which fixes an issue)
- [ ] New feature (non-breaking change which adds functionality)
- [ ] Breaking change (fix or feature that would cause existing functionality to not work as expected)
- [ ] Documentation / tooling update

## Verification Checklist

- [ ] `pnpm run verify` (`typecheck` + unit & integration tests) passes locally
- [ ] `pnpm run verify:package` passes and VSIX stays under 500 KB (if `package.json`, bundling, or `.vscodeignore` changed)
- [ ] 3-locale l10n/NLS parity (`en`, `ja`, `zh-cn`) maintained with zero unused keys (if UI strings or manifest changed)
- [ ] Workspace Trust (Restricted Mode) guards and `restrictedConfigurations` parity verified (if CLI/Git/settings changed)
- [ ] New and modified `.ts` files include the MIT license header and appropriate tests
- [ ] Documentation updated (`README.md`, `docs/architecture.md`, or `AGENTS.md` as needed)
