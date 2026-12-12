/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

function collectTsFiles(dir: string, options?: { excludeTest?: boolean }): string[] {
    const results: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (options?.excludeTest && entry.name === 'test') {
                continue;
            }
            results.push(...collectTsFiles(fullPath, options));
        } else if (entry.isFile() && entry.name.endsWith('.ts')) {
            results.push(fullPath);
        }
    }
    return results;
}

describe('Repository Invariants (Manifest, Command Wiring & License Headers)', () => {
    const projectRoot = path.resolve(__dirname, '../../../');
    const srcDir = path.join(projectRoot, 'src');
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));

    it('should include the MIT license header in every TypeScript file under src/', () => {
        const allTsFiles = collectTsFiles(srcDir);
        const missingHeader: string[] = [];

        for (const filePath of allTsFiles) {
            const head = fs.readFileSync(filePath, 'utf8').slice(0, 200);
            if (!head.includes('Licensed under the MIT License.')) {
                missingHeader.push(path.relative(projectRoot, filePath));
            }
        }

        expect(
            missingHeader,
            `Files missing MIT license header: ${missingHeader.join(', ')}`
        ).to.be.empty;
    });

    it('should register every command declared in package.json contributes.commands inside src/', () => {
        const declaredCommands: string[] = (pkg.contributes?.commands || []).map((c: any) => c.command);
        expect(declaredCommands.length).to.be.greaterThan(0);

        const sourceFiles = collectTsFiles(srcDir, { excludeTest: true });
        const registeredCommands = new Set<string>();
        const registerRe = /registerCommand\(\s*['"](herdr-collie\.[a-zA-Z0-9_.-]+)['"]/g;

        for (const filePath of sourceFiles) {
            const content = fs.readFileSync(filePath, 'utf8');
            let match: RegExpExecArray | null;
            while ((match = registerRe.exec(content)) !== null) {
                registeredCommands.add(match[1]);
            }
        }

        const missingRegistrations = declaredCommands.filter(cmd => !registeredCommands.has(cmd));
        expect(
            missingRegistrations,
            `Commands declared in package.json but never registered via registerCommand(): ${missingRegistrations.join(', ')}`
        ).to.be.empty;
    });

    it('should not reference undeclared herdr-collie.* commands in package.json menus or keybindings', () => {
        const declaredSet = new Set<string>(
            (pkg.contributes?.commands || []).map((c: any) => c.command)
        );
        const unknownRefs: string[] = [];

        const menus: Record<string, Array<{ command?: string }>> = pkg.contributes?.menus || {};
        for (const [menuName, entries] of Object.entries(menus)) {
            for (const entry of entries || []) {
                if (entry.command?.startsWith('herdr-collie.') && !declaredSet.has(entry.command)) {
                    unknownRefs.push(`menus.${menuName}: ${entry.command}`);
                }
            }
        }

        for (const kb of pkg.contributes?.keybindings || []) {
            if (kb.command?.startsWith('herdr-collie.') && !declaredSet.has(kb.command)) {
                unknownRefs.push(`keybindings: ${kb.command}`);
            }
        }

        expect(
            unknownRefs,
            `Undeclared commands referenced in package.json: ${unknownRefs.join(', ')}`
        ).to.be.empty;
    });

    it('should not declare duplicate command IDs in package.json contributes.commands', () => {
        const declaredCommands: string[] = (pkg.contributes?.commands || []).map((c: any) => c.command);
        const seen = new Set<string>();
        const duplicates: string[] = [];
        for (const cmd of declaredCommands) {
            if (seen.has(cmd)) {
                duplicates.push(cmd);
            }
            seen.add(cmd);
        }
        expect(duplicates, `Duplicate command IDs in package.json: ${duplicates.join(', ')}`).to.be.empty;
    });
});
