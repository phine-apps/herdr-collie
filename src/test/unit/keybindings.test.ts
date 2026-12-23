/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

describe('Keybindings & Command Configuration in package.json', () => {
    let pkg: any;

    before(() => {
        const pkgPath = path.resolve(__dirname, '../../../package.json');
        const content = fs.readFileSync(pkgPath, 'utf8');
        pkg = JSON.parse(content);
    });

    it('should have selectAgent and selectWorkspace commands registered', () => {
        const commandIds = pkg.contributes.commands.map((c: any) => c.command);
        expect(commandIds).to.include('herdr-collie.selectAgent');
        expect(commandIds).to.include('herdr-collie.selectWorkspace');
        expect(commandIds).to.include('herdr-collie.openWorkspaceInNewWindow');
        expect(commandIds).to.include('herdr-collie.sendContext');
        expect(commandIds).to.include('herdr-collie.attachWorkspace');
        expect(commandIds).to.include('herdr-collie.showAgentHUD');
        expect(commandIds).to.include('herdr-collie.jumpToNextAttention');
        expect(commandIds).to.include('herdr-collie.acknowledgeAgent');
        expect(commandIds).to.include('herdr-collie.acknowledgeAllAgents');
    });

    it('should define keybindings with 2-stroke ctrl+alt+h prefix chords', () => {
        const keybindings = pkg.contributes.keybindings;
        expect(keybindings).to.be.an('array');

        const shortcutMap: { [cmd: string]: string } = {};
        const macMap: { [cmd: string]: string } = {};
        keybindings.forEach((kb: any) => {
            shortcutMap[kb.command] = kb.key;
            macMap[kb.command] = kb.mac;
        });

        expect(shortcutMap['herdr-collie.sendContext']).to.equal('ctrl+alt+h s');
        expect(shortcutMap['herdr-collie.selectAgent']).to.equal('ctrl+alt+h a');
        expect(shortcutMap['herdr-collie.selectWorkspace']).to.equal('ctrl+alt+h w');
        expect(shortcutMap['herdr-collie.attachWorkspace']).to.equal('ctrl+alt+h t');
        expect(shortcutMap['herdr-collie.sendDiagnostics']).to.equal('ctrl+alt+h d');
        expect(shortcutMap['herdr-collie.showAgentHUD']).to.equal('ctrl+alt+h h');
        expect(shortcutMap['herdr-collie.launchWorktreeAgent']).to.equal('ctrl+alt+h l');
        expect(shortcutMap['herdr-collie.jumpToNextAttention']).to.equal('ctrl+alt+h n');

        expect(macMap['herdr-collie.selectAgent']).to.equal('ctrl+alt+h a');
        expect(macMap['herdr-collie.selectWorkspace']).to.equal('ctrl+alt+h w');
        expect(macMap['herdr-collie.jumpToNextAttention']).to.equal('ctrl+alt+h n');
    });

    it('should wire attention commands in commandPalette, view/title, and view/item/context menus', () => {
        const menus = pkg.contributes.menus;
        const paletteIds = (menus.commandPalette || []).map((m: any) => m.command);
        expect(paletteIds).to.include('herdr-collie.jumpToNextAttention');
        expect(paletteIds).to.include('herdr-collie.acknowledgeAgent');
        expect(paletteIds).to.include('herdr-collie.acknowledgeAllAgents');

        const ackAllTitle = (menus['view/title'] || []).find((m: any) => m.command === 'herdr-collie.acknowledgeAllAgents');
        expect(ackAllTitle).to.exist;
        expect(ackAllTitle.when).to.equal('view == herdr-collie.agents');
        expect(ackAllTitle.group).to.equal('navigation@3');

        const peekItem = (menus['view/item/context'] || []).find((m: any) => m.command === 'herdr-collie.peekAgentOutput');
        expect(peekItem?.when).to.include('errorAgent');
        expect(peekItem?.when).to.include('unreadDoneAgent');

        const ackItem = (menus['view/item/context'] || []).find((m: any) => m.command === 'herdr-collie.acknowledgeAgent');
        expect(ackItem).to.exist;
        expect(ackItem.when).to.include('errorAgent');
        expect(ackItem.when).to.include('unreadDoneAgent');
    });

    it('should NOT include mergeWorktree in keybindings', () => {
        const keybindings = pkg.contributes.keybindings;
        const mergeKb = keybindings.find((kb: any) => kb.command === 'herdr-collie.mergeWorktree');
        expect(mergeKb).to.be.undefined;
    });

    it('should set editorTextFocus condition for editor-scoped commands', () => {
        const keybindings = pkg.contributes.keybindings;
        const sendContextKb = keybindings.find((kb: any) => kb.command === 'herdr-collie.sendContext');
        const sendDiagnosticsKb = keybindings.find((kb: any) => kb.command === 'herdr-collie.sendDiagnostics');

        expect(sendContextKb?.when).to.equal('editorTextFocus');
        expect(sendDiagnosticsKb?.when).to.equal('editorTextFocus');
    });

    it('should register Phase 2 focus history and virtual Peek commands with expected icons', () => {
        const expectedCommands: Array<{ command: string; icon: string }> = [
            { command: 'herdr-collie.focusHistoryBack', icon: '$(arrow-left)' },
            { command: 'herdr-collie.focusHistoryForward', icon: '$(arrow-right)' },
            { command: 'herdr-collie.showFocusHistory', icon: '$(history)' },
            { command: 'herdr-collie.refreshPeekOutput', icon: '$(refresh)' },
            { command: 'herdr-collie.changePeekLines', icon: '$(list-flat)' },
            { command: 'herdr-collie.replyFromPeek', icon: '$(comment)' },
            { command: 'herdr-collie.approveFromPeek', icon: '$(check)' },
            { command: 'herdr-collie.denyFromPeek', icon: '$(close)' },
            { command: 'herdr-collie.acknowledgeFromPeek', icon: '$(check-all)' },
            { command: 'herdr-collie.focusFromPeek', icon: '$(terminal)' }
        ];

        const commandMap = new Map<string, any>(
            (pkg.contributes.commands || []).map((c: any) => [c.command, c])
        );

        for (const expected of expectedCommands) {
            const decl = commandMap.get(expected.command);
            expect(decl, `Missing command ${expected.command}`).to.exist;
            expect(decl.icon, `Unexpected icon for ${expected.command}`).to.equal(expected.icon);
            expect(decl.title).to.match(/^%command\./);
        }
    });

    it('should define JIS-safe focus history Back/Forward keybindings', () => {
        const keybindings = pkg.contributes.keybindings || [];
        const backKb = keybindings.find((kb: any) => kb.command === 'herdr-collie.focusHistoryBack');
        const forwardKb = keybindings.find((kb: any) => kb.command === 'herdr-collie.focusHistoryForward');

        expect(backKb).to.exist;
        expect(backKb.key).to.equal('ctrl+alt+h left');
        expect(backKb.mac).to.equal('ctrl+alt+h left');

        expect(forwardKb).to.exist;
        expect(forwardKb.key).to.equal('ctrl+alt+h right');
        expect(forwardKb.mac).to.equal('ctrl+alt+h right');
    });

    it('should wire focus history and Peek actions in view/title, editor/title, and commandPalette', () => {
        const menus = pkg.contributes.menus;

        // view/title on herdr-collie.agents (preserving acknowledgeAllAgents at navigation@3)
        const viewTitle = menus['view/title'] || [];
        const ackAllMatches = viewTitle.filter((m: any) => m.command === 'herdr-collie.acknowledgeAllAgents');
        const backMatches = viewTitle.filter((m: any) => m.command === 'herdr-collie.focusHistoryBack');
        const forwardMatches = viewTitle.filter((m: any) => m.command === 'herdr-collie.focusHistoryForward');
        const showHistoryMatches = viewTitle.filter((m: any) => m.command === 'herdr-collie.showFocusHistory');

        expect(ackAllMatches).to.have.lengthOf(1);
        expect(ackAllMatches[0].when).to.equal('view == herdr-collie.agents');
        expect(ackAllMatches[0].group).to.equal('navigation@3');

        expect(backMatches).to.have.lengthOf(1);
        expect(backMatches[0].group).to.equal('navigation@4');
        expect(backMatches[0].when).to.equal('view == herdr-collie.agents && herdr-collie.canFocusBack');

        expect(forwardMatches).to.have.lengthOf(1);
        expect(forwardMatches[0].group).to.equal('navigation@5');
        expect(forwardMatches[0].when).to.equal('view == herdr-collie.agents && herdr-collie.canFocusForward');

        expect(showHistoryMatches).to.have.lengthOf(1);
        expect(showHistoryMatches[0].group).to.equal('1_actions@1');
        expect(showHistoryMatches[0].when).to.equal('view == herdr-collie.agents');

        // editor/title for herdr-peek virtual documents
        const editorTitle = menus['editor/title'] || [];
        const expectedEditorTitle: Array<{ command: string; group: string }> = [
            { command: 'herdr-collie.refreshPeekOutput', group: 'navigation@1' },
            { command: 'herdr-collie.changePeekLines', group: 'navigation@2' },
            { command: 'herdr-collie.replyFromPeek', group: 'navigation@3' },
            { command: 'herdr-collie.focusFromPeek', group: 'navigation@4' }
        ];
        for (const item of expectedEditorTitle) {
            const matches = editorTitle.filter((m: any) => m.command === item.command);
            expect(matches, `Expected unique editor/title entry for ${item.command}`).to.have.lengthOf(1);
            expect(matches[0].group).to.equal(item.group);
            expect(matches[0].when).to.equal('resourceScheme == herdr-peek');
        }

        // commandPalette scoping
        const palette = menus.commandPalette || [];
        const unscopedFocusCmds = [
            'herdr-collie.focusHistoryBack',
            'herdr-collie.focusHistoryForward',
            'herdr-collie.showFocusHistory'
        ];
        for (const cmd of unscopedFocusCmds) {
            const matches = palette.filter((m: any) => m.command === cmd);
            expect(matches, `Expected unique commandPalette entry for ${cmd}`).to.have.lengthOf(1);
            expect(matches[0].when, `${cmd} should be unscoped in commandPalette`).to.be.undefined;
        }

        const peekScopedCmds = [
            'herdr-collie.refreshPeekOutput',
            'herdr-collie.changePeekLines',
            'herdr-collie.replyFromPeek',
            'herdr-collie.approveFromPeek',
            'herdr-collie.denyFromPeek',
            'herdr-collie.acknowledgeFromPeek',
            'herdr-collie.focusFromPeek'
        ];
        for (const cmd of peekScopedCmds) {
            const matches = palette.filter((m: any) => m.command === cmd);
            expect(matches, `Expected unique commandPalette entry for ${cmd}`).to.have.lengthOf(1);
            expect(matches[0].when, `${cmd} must be scoped to resourceScheme == herdr-peek`).to.equal('resourceScheme == herdr-peek');
        }
    });

    it('should register workspace and agent filter/clear commands with view/title and commandPalette menus', () => {
        const commandMap = new Map<string, any>(
            (pkg.contributes.commands || []).map((c: any) => [c.command, c])
        );
        const expectedCommands = [
            { command: 'herdr-collie.filterWorkspaces', icon: '$(filter)' },
            { command: 'herdr-collie.clearWorkspaceFilter', icon: '$(clear-all)' },
            { command: 'herdr-collie.filterAgents', icon: '$(filter)' },
            { command: 'herdr-collie.clearAgentFilter', icon: '$(clear-all)' }
        ];
        for (const expected of expectedCommands) {
            const decl = commandMap.get(expected.command);
            expect(decl, `Missing command ${expected.command}`).to.exist;
            expect(decl.icon).to.equal(expected.icon);
            expect(decl.title).to.match(/^%command\./);
        }

        const viewTitle = pkg.contributes.menus['view/title'] || [];
        const wsFilter = viewTitle.find((m: any) => m.command === 'herdr-collie.filterWorkspaces');
        const wsClear = viewTitle.find((m: any) => m.command === 'herdr-collie.clearWorkspaceFilter');
        const agFilter = viewTitle.find((m: any) => m.command === 'herdr-collie.filterAgents');
        const agClear = viewTitle.find((m: any) => m.command === 'herdr-collie.clearAgentFilter');

        expect(wsFilter?.when).to.equal('view == herdr-collie.workspaces');
        expect(wsClear?.when).to.equal('view == herdr-collie.workspaces && herdr-collie.workspaceFilterActive');
        expect(agFilter?.when).to.equal('view == herdr-collie.agents');
        expect(agClear?.when).to.equal('view == herdr-collie.agents && herdr-collie.agentFilterActive');

        const palette = pkg.contributes.menus.commandPalette || [];
        expect(palette.find((m: any) => m.command === 'herdr-collie.filterWorkspaces')).to.exist;
        expect(palette.find((m: any) => m.command === 'herdr-collie.clearWorkspaceFilter')?.when).to.equal('herdr-collie.workspaceFilterActive');
        expect(palette.find((m: any) => m.command === 'herdr-collie.filterAgents')).to.exist;
        expect(palette.find((m: any) => m.command === 'herdr-collie.clearAgentFilter')?.when).to.equal('herdr-collie.agentFilterActive');
    });

    it('should register workspace favorite commands and keep all workspace item actions wired for favorited contextValues', () => {
        const commandMap = new Map<string, any>(
            (pkg.contributes.commands || []).map((c: any) => [c.command, c])
        );
        expect(commandMap.get('herdr-collie.favoriteWorkspace')?.icon).to.equal('$(star-empty)');
        expect(commandMap.get('herdr-collie.unfavoriteWorkspace')?.icon).to.equal('$(star-full)');
        expect(commandMap.get('herdr-collie.toggleFavoriteWorkspace')?.icon).to.equal('$(star-full)');

        const itemContext = pkg.contributes.menus['view/item/context'] || [];
        const favInline = itemContext.find((m: any) => m.command === 'herdr-collie.favoriteWorkspace' && m.group === 'inline@-1');
        const unfavInline = itemContext.find((m: any) => m.command === 'herdr-collie.unfavoriteWorkspace' && m.group === 'inline@-1');
        expect(favInline?.when).to.include('viewItem == workspace');
        expect(favInline?.when).to.include('viewItem == worktreeWorkspace');
        expect(unfavInline?.when).to.include('viewItem == favoriteWorkspace');
        expect(unfavInline?.when).to.include('viewItem == favoriteWorktreeWorkspace');

        for (const cmd of ['herdr-collie.renameWorkspace', 'herdr-collie.closeWorkspace']) {
            const entry = itemContext.find((m: any) => m.command === cmd);
            expect(entry?.when, `${cmd} must support favoriteWorkspace`).to.include('favoriteWorkspace');
        }
        for (const cmd of ['herdr-collie.reviewWorktree', 'herdr-collie.createPullRequestFromWorktree', 'herdr-collie.mergeWorktree', 'herdr-collie.removeWorktree']) {
            const entry = itemContext.find((m: any) => m.command === cmd);
            expect(entry?.when, `${cmd} must support favoriteWorktreeWorkspace`).to.include('favoriteWorktreeWorkspace');
        }
        for (const cmd of ['herdr-collie.openWorkspaceInNewWindow', 'herdr-collie.createTab']) {
            const entry = itemContext.find((m: any) => m.command === cmd);
            expect(entry?.when, `${cmd} must support favoriteWorkspace`).to.include('favoriteWorkspace');
            expect(entry?.when, `${cmd} must support favoriteWorktreeWorkspace`).to.include('favoriteWorktreeWorkspace');
        }

        const palette = pkg.contributes.menus.commandPalette || [];
        expect(palette.find((m: any) => m.command === 'herdr-collie.favoriteWorkspace')?.when).to.equal('false');
        expect(palette.find((m: any) => m.command === 'herdr-collie.unfavoriteWorkspace')?.when).to.equal('false');
        const togglePalette = palette.find((m: any) => m.command === 'herdr-collie.toggleFavoriteWorkspace');
        expect(togglePalette).to.exist;
        expect(togglePalette.when).to.be.undefined;
    });
});
