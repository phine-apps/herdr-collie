/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import * as net from 'net';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { HerdrSocketClient, DEFAULT_HERDR_SUBSCRIPTIONS, getSessionSocketPath, validateSessionName, sanitizeSessionName, normalizeConfiguredSessionName, isSafeCliTargetId } from '../../socketClient';

function getTestSocketDir(): string {
    return process.env['HERDR_TEST_SOCKET_DIR'] || os.tmpdir();
}

function makeTestSocketPath(sockDir: string, name: string): string {
    if (process.platform === 'win32') {
        return `\\\\.\\pipe\\${name}`;
    }
    return path.join(sockDir, name);
}

function unlinkSocketIfNeeded(sockPath: string): void {
    if (!sockPath || sockPath.startsWith('\\\\.\\pipe\\')) return;
    try { if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath); } catch {}
}

function assertUnixSocketSupported(sockDir: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const probePath = makeTestSocketPath(sockDir, `herdr-probe-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
        const probeServer = net.createServer((s) => s.destroy());
        const cleanup = () => {
            try { probeServer.close(); } catch {}
            unlinkSocketIfNeeded(probePath);
        };
        probeServer.once('error', (err: NodeJS.ErrnoException) => {
            cleanup();
            reject(new Error(`Unix domain socket unavailable in test environment (${err.code || err.message}). Run outside sandbox or set HERDR_TEST_SOCKET_DIR.`));
        });
        probeServer.listen(probePath, () => {
            const client = net.createConnection(probePath);
            client.once('connect', () => {
                client.destroy();
                cleanup();
                resolve();
            });
            client.once('error', (err: NodeJS.ErrnoException) => {
                client.destroy();
                cleanup();
                reject(new Error(`Unix domain socket connection blocked in test environment (${err.code || err.message}). Run outside sandbox or set HERDR_TEST_SOCKET_DIR.`));
            });
        });
    });
}

describe('HerdrSocketClient Unit Tests', function() {
    this.timeout(10000);

    describe('Socket Transport Tests', function() {
        let mockServer: net.Server;
        let tempSockPath: string;
        let activeSockets: Set<net.Socket> = new Set();
        let lastClientSocket: net.Socket | null = null;
        let receivedServerData: string[] = [];
        const createdClients: HerdrSocketClient[] = [];

        const createClient = (socketPathOrSession?: string): HerdrSocketClient => {
            const client = socketPathOrSession && (socketPathOrSession.includes('/') || socketPathOrSession.includes('\\'))
                ? HerdrSocketClient.fromSocketPath(socketPathOrSession)
                : new HerdrSocketClient(socketPathOrSession);
            createdClients.push(client);
            return client;
        };

        before(async () => {
            await assertUnixSocketSupported(getTestSocketDir());
        });

        beforeEach((done) => {
            receivedServerData = [];
            activeSockets.clear();
            tempSockPath = makeTestSocketPath(getTestSocketDir(), `herdr-test-${Date.now()}-${Math.random().toString(36).substring(7)}.sock`);

            mockServer = net.createServer((socket) => {
            activeSockets.add(socket);
            lastClientSocket = socket;
            socket.on('close', () => activeSockets.delete(socket));
            socket.on('error', () => {}); // Ignore client disconnect errors
            socket.on('data', (data) => {
                const str = data.toString();
                receivedServerData.push(str);
                const lines = str.split('\n').filter(Boolean);
                for (const line of lines) {
                    try {
                        const msg = JSON.parse(line);
                        if (!socket.destroyed) {
                            if (msg.method === 'events.subscribe') {
                                socket.write(JSON.stringify({ id: msg.id, result: { subscribed: true } }) + '\n');
                            } else if (msg.method === 'session.snapshot') {
                                socket.write(JSON.stringify({
                                    id: msg.id,
                                    result: {
                                        snapshot: {
                                            workspaces: [
                                                { workspace_id: 'ws-sock-1', label: 'SockWS', focused: true }
                                            ],
                                            agents: [
                                                { id: 'agent-sock-1', name: 'Bot', status: 'running' }
                                            ]
                                        }
                                    }
                                }) + '\n');
                            } else if (msg.method === 'pane.send_keys' || msg.method === 'pane.send_text' || msg.method === 'pane.send_input' || msg.method === 'agent.send_keys' || msg.method === 'agent.prompt') {
                                socket.write(JSON.stringify({ id: msg.id, result: { success: true } }) + '\n');
                            } else if (msg.method === 'integration.list') {
                                socket.write(JSON.stringify({
                                    id: msg.id,
                                    result: {
                                        integrations: [
                                            { target: 'claude', installed: true, current: true },
                                            { target: 'antigravity_cli', installed: true, current: false }
                                        ]
                                    }
                                }) + '\n');
                            } else if (
                                msg.method === 'integration.install'
                                || msg.method === 'agent.start'
                                || msg.method === 'worktree.create'
                                || msg.method === 'workspace.create'
                                || msg.method === 'pane.split'
                            ) {
                                socket.write(JSON.stringify({ id: msg.id, result: { echoed: msg.params } }) + '\n');
                            } else if (msg.method === 'fail.method') {
                                socket.write(JSON.stringify({
                                    id: msg.id,
                                    error: { code: 'test_error', message: 'Test failure' }
                                }) + '\n');
                            }
                        }
                    } catch (e) {}
                }
            });
        });

        mockServer.once('error', (err) => done(err));
        mockServer.listen(tempSockPath, () => done());
    });

    afterEach(async () => {
        while (createdClients.length > 0) {
            try {
                createdClients.pop()!.dispose();
            } catch {}
        }

        for (const sock of activeSockets) {
            try {
                sock.destroy();
            } catch (e) {}
        }
        activeSockets.clear();

        if (mockServer) {
            await Promise.race([
                new Promise<void>((resolve) => {
                    mockServer.close(() => {
                        unlinkSocketIfNeeded(tempSockPath);
                        resolve();
                    });
                }),
                new Promise<void>((resolve) => setTimeout(resolve, 1000))
            ]);
        }
    });

    it('connects to socket and automatically subscribes to events', (done) => {
        const client = createClient(tempSockPath);
        client.on('connect', () => {
            expect(client.isConnected).to.be.true;
            // Allow small tick for subscribe message to be processed
            setTimeout(() => {
                const subscribeCall = receivedServerData.some(d => d.includes('events.subscribe'));
                expect(subscribeCall).to.be.true;
                client.dispose();
                done();
            }, 50);
        });
        client.connect();
    });

    it('fetches session.snapshot successfully', async () => {
        const client = createClient(tempSockPath);
        await new Promise<void>((resolve) => {
            client.on('connect', () => resolve());
            client.connect();
        });

        const snapshot = await client.getSnapshot();
        expect(snapshot).to.not.be.null;
        expect(snapshot?.workspaces).to.have.lengthOf(1);
        expect(snapshot?.workspaces?.[0].workspace_id).to.equal('ws-sock-1');
        expect(snapshot?.agents).to.have.lengthOf(1);
        expect(snapshot?.agents?.[0].status).to.equal('running');

        client.dispose();
    });

    it('receives pushed events and emits event signal', (done) => {
        const client = createClient(tempSockPath);
        client.on('event', (ev: any) => {
            expect(ev.type).to.equal('workspace_updated');
            expect(ev.workspace_id).to.equal('ws-sock-1');
            client.dispose();
            done();
        });

        client.on('connect', () => {
            setTimeout(() => {
                if (lastClientSocket) {
                    lastClientSocket.write(JSON.stringify({
                        type: 'workspace_updated',
                        workspace_id: 'ws-sock-1'
                    }) + '\n');
                }
            }, 30);
        });

        client.connect();
    });

    it('handles request errors properly', async () => {
        const client = createClient(tempSockPath);
        await new Promise<void>((resolve) => {
            client.on('connect', () => resolve());
            client.connect();
        });

        try {
            await client.request('fail.method', {});
            expect.fail('Should have failed');
        } catch (e: any) {
            expect(e.message).to.include('Test failure');
        } finally {
            client.dispose();
        }
    });

    it('sends pane keys, agent keys, and pane input successfully', async () => {
        const client = createClient(tempSockPath);
        await new Promise<void>((resolve) => {
            client.on('connect', () => resolve());
            client.connect();
        });

        const resKeys = await client.sendPaneKeys('w1:p1', ['y', 'enter']);
        expect(resKeys).to.deep.equal({ success: true });

        const resAgentKeys = await client.sendAgentKeys('bot-1', ['n', 'enter']);
        expect(resAgentKeys).to.deep.equal({ success: true });

        const resInput = await client.sendPaneInput('w1:p1', 'hello', ['enter']);
        expect(resInput).to.deep.equal({ success: true });

        client.dispose();
    });

    it('cleans up and rejects pending requests on dispose', async () => {
        const client = createClient(tempSockPath);
        await new Promise<void>((resolve) => {
            client.on('connect', () => resolve());
            client.connect();
        });

        const reqPromise = client.request('non_existent_long_method', {}, 10000);
        client.dispose();

        try {
            await reqPromise;
            expect.fail('Should have rejected');
        } catch (e: any) {
            expect(e.message).to.include('disposed');
        }
    });

    it('supports Protocol 22 integration, agent.start, and worktree.create RPCs', async () => {
        const client = createClient(tempSockPath);
        await new Promise<void>((resolve) => {
            client.on('connect', () => resolve());
            client.connect();
        });

        const integrations = await client.listIntegrations();
        expect(integrations).to.have.lengthOf(2);
        expect(integrations[1].target).to.equal('antigravity_cli');

        const installedRes = await client.installIntegration('antigravity-cli');
        expect(installedRes.echoed).to.deep.equal({ target: 'antigravity_cli' });

        const startedRes = await client.startAgent({ name: 'feat-a', kind: 'claude', paneId: 'w1:p1', timeoutMs: 25000 });
        expect(startedRes.echoed).to.deep.equal({
            name: 'feat-a',
            kind: 'claude',
            pane_id: 'w1:p1',
            timeout_ms: 25000
        });

        const wtRes = await client.createWorktree({ branch: 'feat/test', base: 'main' });
        expect(wtRes.echoed).to.deep.include({ branch: 'feat/test', base: 'main', focus: false, trust_repository: false });

        const wsRes = await client.createWorkspace({ cwd: '/tmp/wt', label: 'feat/test', focus: true });
        expect(wsRes.echoed).to.deep.equal({ cwd: '/tmp/wt', label: 'feat/test', focus: true });

        const splitRes = await client.splitPane({ direction: 'right', targetPaneId: 'w1:p1', cwd: '/tmp/wt', focus: false });
        expect(splitRes.echoed).to.deep.equal({ direction: 'right', target_pane_id: 'w1:p1', cwd: '/tmp/wt', focus: false });

        client.dispose();
    });
    });

    describe('getSessionSocketPath', () => {
        let origSocketPath: string | undefined;
        let origSession: string | undefined;
        let origXdg: string | undefined;
        let origAppData: string | undefined;
        let origPlatformDesc: PropertyDescriptor | undefined;

        beforeEach(() => {
            origSocketPath = process.env['HERDR_SOCKET_PATH'];
            origSession = process.env['HERDR_SESSION'];
            origXdg = process.env['XDG_CONFIG_HOME'];
            origAppData = process.env['APPDATA'];
            origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
            delete process.env['HERDR_SOCKET_PATH'];
            delete process.env['HERDR_SESSION'];
            delete process.env['XDG_CONFIG_HOME'];
            delete process.env['APPDATA'];
        });

        afterEach(() => {
            if (origPlatformDesc) {
                Object.defineProperty(process, 'platform', origPlatformDesc);
            }
            if (origSocketPath !== undefined) {
                process.env['HERDR_SOCKET_PATH'] = origSocketPath;
            } else {
                delete process.env['HERDR_SOCKET_PATH'];
            }
            if (origSession !== undefined) {
                process.env['HERDR_SESSION'] = origSession;
            } else {
                delete process.env['HERDR_SESSION'];
            }
            if (origXdg !== undefined) {
                process.env['XDG_CONFIG_HOME'] = origXdg;
            } else {
                delete process.env['XDG_CONFIG_HOME'];
            }
            if (origAppData !== undefined) {
                process.env['APPDATA'] = origAppData;
            } else {
                delete process.env['APPDATA'];
            }
        });

        const expectedDefaultConfigDir = () => process.platform === 'win32'
            ? path.join(os.homedir(), 'AppData', 'Roaming', 'herdr')
            : path.join(os.homedir(), '.config', 'herdr');

        it('resolves default socket path when no session or default is provided', () => {
            const expected = path.join(expectedDefaultConfigDir(), 'herdr.sock');
            expect(getSessionSocketPath()).to.equal(expected);
            expect(getSessionSocketPath('default')).to.equal(expected);
        });

        it('resolves named session socket path', () => {
            const expected = path.join(expectedDefaultConfigDir(), 'sessions', 'vscode', 'herdr.sock');
            expect(getSessionSocketPath('vscode')).to.equal(expected);
        });

        it('honors HERDR_SOCKET_PATH env when no session is explicitly provided', () => {
            process.env['HERDR_SOCKET_PATH'] = '/custom/path/to/herdr.sock';
            expect(getSessionSocketPath()).to.equal('/custom/path/to/herdr.sock');
        });

        it('honors HERDR_SOCKET_PATH when session matches HERDR_SESSION', () => {
            process.env['HERDR_SOCKET_PATH'] = '/custom/path/to/herdr.sock';
            process.env['HERDR_SESSION'] = 'test-session';
            expect(getSessionSocketPath('test-session')).to.equal('/custom/path/to/herdr.sock');
            // But if asking for different session, resolves that session's path
            expect(getSessionSocketPath('other-session')).to.equal(path.join(expectedDefaultConfigDir(), 'sessions', 'other-session', 'herdr.sock'));
        });

        it('honors HERDR_SOCKET_PATH for explicit "default" session when HERDR_SESSION is unset or default', () => {
            process.env['HERDR_SOCKET_PATH'] = '/custom/path/to/herdr.sock';
            expect(getSessionSocketPath('default')).to.equal('/custom/path/to/herdr.sock');

            process.env['HERDR_SESSION'] = 'default';
            expect(getSessionSocketPath('default')).to.equal('/custom/path/to/herdr.sock');

            process.env['HERDR_SESSION'] = 'other-session';
            expect(getSessionSocketPath('default')).to.equal(path.join(expectedDefaultConfigDir(), 'herdr.sock'));
        });

        it('sanitizes malicious session names to prevent directory traversal', () => {
            const result = getSessionSocketPath('../../tmp/malicious');
            expect(result).to.not.include('..');
            expect(result).to.equal(path.join(expectedDefaultConfigDir(), 'sessions', 'malicious', 'herdr.sock'));
        });

        it('honors XDG_CONFIG_HOME on Unix and APPDATA on Windows and ignores relative paths', () => {
            Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
            process.env['XDG_CONFIG_HOME'] = '/xdg/config';
            expect(getSessionSocketPath()).to.equal(path.join('/xdg/config', 'herdr', 'herdr.sock'));
            expect(getSessionSocketPath('vscode')).to.equal(path.join('/xdg/config', 'herdr', 'sessions', 'vscode', 'herdr.sock'));

            process.env['XDG_CONFIG_HOME'] = 'relative/xdg';
            expect(getSessionSocketPath()).to.equal(path.join(os.homedir(), '.config', 'herdr', 'herdr.sock'));

            Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
            process.env['APPDATA'] = 'C:\\Users\\dev\\AppData\\Roaming';
            expect(getSessionSocketPath()).to.equal(path.join('C:\\Users\\dev\\AppData\\Roaming', 'herdr', 'herdr.sock'));
            expect(getSessionSocketPath('vscode')).to.equal(path.join('C:\\Users\\dev\\AppData\\Roaming', 'herdr', 'sessions', 'vscode', 'herdr.sock'));

            process.env['APPDATA'] = 'relative\\appdata';
            expect(getSessionSocketPath()).to.equal(path.join(os.homedir(), 'AppData', 'Roaming', 'herdr', 'herdr.sock'));
        });
    });

    describe('validateSessionName', () => {
        it('rejects empty or whitespace-only session names', () => {
            expect(validateSessionName('')).to.equal('Session name cannot be empty');
            expect(validateSessionName('   ')).to.equal('Session name cannot be empty');
        });

        it('rejects session names starting with a hyphen', () => {
            expect(validateSessionName('-session')).to.equal('Session name cannot start with a hyphen (-)');
            expect(validateSessionName('--flag')).to.equal('Session name cannot start with a hyphen (-)');
        });

        it('rejects session names with path traversal or invalid characters', () => {
            expect(validateSessionName('../evil')).to.include('can only contain alphanumeric');
            expect(validateSessionName('my session')).to.include('can only contain alphanumeric');
            expect(validateSessionName('sess/1')).to.include('can only contain alphanumeric');
            expect(validateSessionName('sess;rm')).to.include('can only contain alphanumeric');
        });

        it('accepts valid session names', () => {
            expect(validateSessionName('default')).to.be.null;
            expect(validateSessionName('vscode')).to.be.null;
            expect(validateSessionName('project_1')).to.be.null;
            expect(validateSessionName('backend-api-2')).to.be.null;
        });
    });

    describe('sanitizeSessionName', () => {
        it('strips leading hyphens and disallowed characters while keeping valid characters', () => {
            expect(sanitizeSessionName('-foo')).to.equal('foo');
            expect(sanitizeSessionName('--flag;rm -rf')).to.equal('flagrm-rf');
            expect(sanitizeSessionName('---')).to.equal('');
            expect(sanitizeSessionName('  my_session-2  ')).to.equal('my_session-2');
            expect(sanitizeSessionName(undefined)).to.equal('');
        });
    });

    describe('normalizeConfiguredSessionName', () => {
        it('returns valid trimmed session names and falls back on unsafe or invalid inputs', () => {
            expect(normalizeConfiguredSessionName('  feature_1-dev  ')).to.equal('feature_1-dev');
            expect(normalizeConfiguredSessionName('--evil')).to.equal('vscode');
            expect(normalizeConfiguredSessionName('../escape')).to.equal('vscode');
            expect(normalizeConfiguredSessionName('with spaces')).to.equal('vscode');
            expect(normalizeConfiguredSessionName('')).to.equal('vscode');
            expect(normalizeConfiguredSessionName(undefined, 'default')).to.equal('default');
        });
    });

    describe('Session Validation, Target Guards & Missing-Daemon Backoff', () => {
        it('rejects path-like or unsafe session names in new HerdrSocketClient while allowing fromSocketPath()', () => {
            expect(() => new HerdrSocketClient('/tmp/herdr.sock')).to.throw();
            expect(() => new HerdrSocketClient('../evil')).to.throw();
            expect(() => new HerdrSocketClient('--flag')).to.throw();
            expect(() => HerdrSocketClient.fromSocketPath('')).to.throw();

            const direct = HerdrSocketClient.fromSocketPath(path.join(getTestSocketDir(), 'valid.sock'));
            expect(direct).to.be.instanceOf(HerdrSocketClient);
            direct.dispose();
        });

        it('validates CLI target IDs via isSafeCliTargetId', () => {
            expect(isSafeCliTargetId('w1:p1')).to.be.true;
            expect(isSafeCliTargetId('tab-1_main')).to.be.true;
            expect(isSafeCliTargetId('-evil')).to.be.false;
            expect(isSafeCliTargetId('--option')).to.be.false;
            expect(isSafeCliTargetId('id;rm -rf /')).to.be.false;
            expect(isSafeCliTargetId('id with space')).to.be.false;
            expect(isSafeCliTargetId('')).to.be.false;
            expect(isSafeCliTargetId(null)).to.be.false;
        });

        it('does not emit disconnect before first successful connection and supports retryNow()', async () => {
            const missingSock = path.join(getTestSocketDir(), `herdr-missing-${Date.now()}.sock`);
            const client = HerdrSocketClient.fromSocketPath(missingSock);
            let disconnectCount = 0;
            let errorCount = 0;
            client.on('disconnect', () => { disconnectCount++; });
            client.on('error', () => { errorCount++; });

            try {
                client.connect();
                await new Promise(resolve => setTimeout(resolve, 60));
                expect(disconnectCount).to.equal(0);
                expect(errorCount).to.be.greaterThan(0);

                const prevErrors = errorCount;
                client.retryNow();
                await new Promise(resolve => setTimeout(resolve, 60));
                expect(errorCount).to.be.greaterThan(prevErrors);
                expect(disconnectCount).to.equal(0);
            } finally {
                client.dispose();
            }
        });

        it('does not crash or emit events if underlying socket emits error/close/data/connect after dispose()', () => {
            const { EventEmitter } = require('events');
            const netModule = require('net');
            const origCreateConn = netModule.createConnection;
            const fakeSocket: any = new EventEmitter();
            fakeSocket.destroy = () => {};
            fakeSocket.write = () => true;
            netModule.createConnection = () => fakeSocket;

            const client = HerdrSocketClient.fromSocketPath(path.join(getTestSocketDir(), 'dispose-race.sock'));
            let eventsAfterDispose = 0;
            client.on('connect', () => { eventsAfterDispose++; });
            client.on('event', () => { eventsAfterDispose++; });
            client.on('disconnect', () => { eventsAfterDispose++; });

            try {
                client.connect();
                client.dispose();

                // Queued events arriving on the destroyed/connecting socket after dispose() must not throw unhandled 'error'
                expect(() => {
                    fakeSocket.emit('connect');
                    fakeSocket.emit('data', Buffer.from(JSON.stringify({ type: 'pane.updated' }) + '\n'));
                    fakeSocket.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
                    fakeSocket.emit('close');
                }).to.not.throw();
                expect(eventsAfterDispose).to.equal(0);
            } finally {
                netModule.createConnection = origCreateConn;
            }
        });

        it('decodes multi-byte UTF-8 characters split across socket data chunks without corruption', async () => {
            const { EventEmitter } = require('events');
            const netModule = require('net');
            const origCreateConn = netModule.createConnection;
            const sockets: any[] = [];

            netModule.createConnection = () => {
                const sock: any = new EventEmitter();
                sock.destroy = () => {};
                sock.write = (_data: string, cb?: (err?: Error) => void) => {
                    if (cb) cb();
                    return true;
                };
                sockets.push(sock);
                return sock;
            };

            const client = HerdrSocketClient.fromSocketPath(path.join(getTestSocketDir(), 'utf8-chunk.sock'));
            const receivedEvents: any[] = [];
            client.on('event', (ev: any) => receivedEvents.push(ev));

            try {
                // 1. Subscription socket multi-byte split across chunks
                client.connect();
                const subSock = sockets[0];
                subSock.emit('connect');

                const subPayload = Buffer.from(JSON.stringify({ type: 'pane.updated', text: '🚀日本語テスト' }) + '\n', 'utf8');
                const emojiIdx = subPayload.indexOf(Buffer.from('🚀', 'utf8'));
                const splitAt = emojiIdx + 2; // Split right in the middle of the 4-byte UTF-8 rocket emoji
                subSock.emit('data', subPayload.subarray(0, splitAt));
                subSock.emit('data', subPayload.subarray(splitAt));

                expect(receivedEvents).to.have.lengthOf(1);
                expect(receivedEvents[0].text).to.equal('🚀日本語テスト');

                // 2. Per-request socket multi-byte split across chunks
                const reqPromise = client.request<{ label: string }>('workspace.create', {});
                const reqSock = sockets[1];
                reqSock.emit('connect');

                const reqPayload = Buffer.from(JSON.stringify({ id: 'collie_1', result: { label: '日本語🚀完了' } }) + '\n', 'utf8');
                const reqEmojiIdx = reqPayload.indexOf(Buffer.from('🚀', 'utf8'));
                const reqSplitAt = reqEmojiIdx + 2;
                reqSock.emit('data', reqPayload.subarray(0, reqSplitAt));
                reqSock.emit('data', reqPayload.subarray(reqSplitAt));

                const res = await reqPromise;
                expect(res.label).to.equal('日本語🚀完了');
            } finally {
                client.dispose();
                netModule.createConnection = origCreateConn;
            }
        });

        it('ignores mismatched response IDs, preserves string error messages, consumes parsed lines, and enforces 5 MiB buffer limit in request()', async () => {
            const { EventEmitter } = require('events');
            const netModule = require('net');
            const origCreateConn = netModule.createConnection;
            const sockets: any[] = [];

            netModule.createConnection = () => {
                const sock: any = new EventEmitter();
                sock.destroy = () => {};
                sock.write = (_data: string, cb?: (err?: Error) => void) => {
                    if (cb) cb();
                    return true;
                };
                sockets.push(sock);
                return sock;
            };

            const client = HerdrSocketClient.fromSocketPath(path.join(getTestSocketDir(), 'req-strict.sock'));

            try {
                // 1. Mismatched ID response followed by matching ID response across chunks
                const req1 = client.request<{ ok: boolean }>('session.snapshot', {});
                const sock1 = sockets[0];
                sock1.emit('connect');
                sock1.emit('data', Buffer.from(JSON.stringify({ id: 'other_999', result: { wrong: true } }) + '\n', 'utf8'));
                sock1.emit('data', Buffer.from(JSON.stringify({ id: 'collie_1', result: { ok: true } }) + '\n', 'utf8'));
                expect(await req1).to.deep.equal({ ok: true });

                // 2. String msg.error is preserved verbatim instead of falling back to generic message
                const req2 = client.request('pane.send_keys', {});
                const sock2 = sockets[1];
                sock2.emit('connect');
                sock2.emit('data', Buffer.from(JSON.stringify({ id: 'collie_2', error: 'pane not found: w1:p9' }) + '\n', 'utf8'));
                try {
                    await req2;
                    expect.fail('Expected string error rejection');
                } catch (err: any) {
                    expect(err.message).to.equal('pane not found: w1:p9');
                }

                // 3. Oversized (> 5 MiB) unframed response rejects immediately instead of growing unboundedly
                const req3 = client.request('session.snapshot', {}, 10000);
                const sock3 = sockets[2];
                sock3.emit('connect');
                sock3.emit('data', Buffer.alloc(5 * 1024 * 1024 + 16, 'a'));
                try {
                    await req3;
                    expect.fail('Expected buffer overflow rejection');
                } catch (err: any) {
                    expect(err.message).to.include('maximum buffer size');
                }
            } finally {
                client.dispose();
                netModule.createConnection = origCreateConn;
            }
        });

        it('sendPaneInput only falls back to send_text/send_keys on unsupported-method errors, not timeouts', async () => {
            const client = new HerdrSocketClient('default', '/tmp/unused-send-input.sock');
            const calls: Array<{ method: string; params: any }> = [];

            // Case 1: Timeout error -> must NOT fall back (prevents duplicate input)
            (client as any).request = async (method: string, params: any) => {
                calls.push({ method, params });
                throw new Error("Herdr socket request 'pane.send_input' timed out");
            };

            let threw = false;
            try {
                await client.sendPaneInput('w1:p1', 'y', ['enter']);
            } catch (err: any) {
                threw = true;
                expect(err.message).to.include('timed out');
            }
            expect(threw).to.be.true;
            expect(calls.map(c => c.method)).to.deep.equal(['pane.send_input']);

            // Case 2: Unknown/unsupported method error -> falls back to pane.send_text + pane.send_keys
            calls.length = 0;
            (client as any).request = async (method: string, params: any) => {
                calls.push({ method, params });
                if (method === 'pane.send_input') {
                    throw new Error('Unknown method: pane.send_input');
                }
                return { ok: true };
            };

            const res = await client.sendPaneInput('w1:p1', 'hello', ['enter']);
            expect(res).to.deep.equal({ ok: true });
            expect(calls.map(c => c.method)).to.deep.equal(['pane.send_input', 'pane.send_text', 'pane.send_keys']);

            client.dispose();
        });

        it('sendAgentPrompt sends { target, text } matching Herdr AgentPromptParams schema and subscriptions include pane.agent_status_changed', async () => {
            const client = new HerdrSocketClient('default', '/tmp/unused-agent-prompt.sock');
            const calls: Array<{ method: string; params: any }> = [];
            (client as any).request = async (method: string, params: any) => {
                calls.push({ method, params });
                return { ok: true };
            };

            try {
                await client.sendAgentPrompt('w1:p1', 'run tests');
                expect(calls).to.deep.equal([
                    { method: 'agent.prompt', params: { target: 'w1:p1', text: 'run tests' } }
                ]);
                expect(DEFAULT_HERDR_SUBSCRIPTIONS).to.deep.include({ type: 'pane.agent_status_changed' });
            } finally {
                client.dispose();
            }
        });

        it('consumes events.subscribe RPC responses (id=collie_sub) without emitting spurious events and surfaces subscribe errors', () => {
            const { EventEmitter } = require('events');
            const netModule = require('net');
            const origCreateConn = netModule.createConnection;
            const fakeSocket: any = new EventEmitter();
            fakeSocket.destroy = () => {};
            fakeSocket.write = (_data: string, cb?: (err?: Error) => void) => {
                cb?.();
                return true;
            };
            netModule.createConnection = () => fakeSocket;

            const client = HerdrSocketClient.fromSocketPath(path.join(getTestSocketDir(), 'sub-ack.sock'));
            const events: any[] = [];
            const errors: Error[] = [];
            client.on('event', (ev) => events.push(ev));
            client.on('error', (err) => errors.push(err));

            try {
                client.connect();
                fakeSocket.emit('connect');

                // Success RPC ack for events.subscribe must NOT emit 'event' or 'error'
                fakeSocket.emit('data', Buffer.from(JSON.stringify({ id: 'collie_sub', result: { subscribed: true } }) + '\n'));
                expect(events).to.have.lengthOf(0);
                expect(errors).to.have.lengthOf(0);

                // Error RPC response for events.subscribe must emit 'error' and NOT 'event'
                fakeSocket.emit('data', Buffer.from(JSON.stringify({ id: 'collie_sub', error: { code: 'invalid_subscription', message: 'Bad subscription' } }) + '\n'));
                expect(events).to.have.lengthOf(0);
                expect(errors).to.have.lengthOf(1);
                expect(errors[0].message).to.equal('Bad subscription');

                // Actual pushed subscription event must still be emitted
                fakeSocket.emit('data', Buffer.from(JSON.stringify({
                    event: 'pane.agent_status_changed',
                    data: { pane_id: 'w1:p1', workspace_id: 'w1', agent_status: 'blocked', display_agent: 'Claude' }
                }) + '\n'));
                expect(events).to.have.lengthOf(1);
                expect(events[0].event).to.equal('pane.agent_status_changed');
            } finally {
                client.dispose();
                netModule.createConnection = origCreateConn;
            }
        });

        it('falls back to legacy events.subscribe without pane.agent_status_changed when older servers reject the topic', () => {
            const { EventEmitter } = require('events');
            const netModule = require('net');
            const origCreateConn = netModule.createConnection;
            const writtenPayloads: any[] = [];
            const fakeSocket: any = new EventEmitter();
            fakeSocket.destroy = () => {};
            fakeSocket.write = (data: string, cb?: (err?: Error) => void) => {
                writtenPayloads.push(JSON.parse(data.trim()));
                cb?.();
                return true;
            };
            netModule.createConnection = () => fakeSocket;

            const client = HerdrSocketClient.fromSocketPath(path.join(getTestSocketDir(), 'sub-fallback.sock'));
            const events: any[] = [];
            const errors: Error[] = [];
            client.on('event', (ev) => events.push(ev));
            client.on('error', (err) => errors.push(err));

            try {
                client.connect();
                fakeSocket.emit('connect');
                expect(writtenPayloads).to.have.lengthOf(1);
                expect(writtenPayloads[0].id).to.equal('collie_sub');
                expect(writtenPayloads[0].params.subscriptions).to.deep.include({ type: 'pane.agent_status_changed' });

                // Older Herdr server rejects pane.agent_status_changed -> client silently retries without it
                fakeSocket.emit('data', Buffer.from(JSON.stringify({
                    id: 'collie_sub',
                    error: { code: 'invalid_params', message: 'unknown variant `pane.agent_status_changed`' }
                }) + '\n'));
                expect(errors).to.have.lengthOf(0);
                expect(events).to.have.lengthOf(0);
                expect(writtenPayloads).to.have.lengthOf(2);
                expect(writtenPayloads[1].id).to.equal('collie_sub_fallback');
                expect(writtenPayloads[1].params.subscriptions).to.not.deep.include({ type: 'pane.agent_status_changed' });

                // Fallback ack succeeds cleanly without emitting event/error
                fakeSocket.emit('data', Buffer.from(JSON.stringify({
                    id: 'collie_sub_fallback',
                    result: { subscribed: true }
                }) + '\n'));
                expect(errors).to.have.lengthOf(0);
                expect(events).to.have.lengthOf(0);

                // If fallback also fails, error is surfaced (and no infinite retry loop)
                fakeSocket.emit('data', Buffer.from(JSON.stringify({
                    id: 'collie_sub_fallback',
                    error: { code: 'internal_error', message: 'Fallback failed' }
                }) + '\n'));
                expect(errors).to.have.lengthOf(1);
                expect(errors[0].message).to.equal('Fallback failed');
                expect(writtenPayloads).to.have.lengthOf(2);

                // Reconnect resets fallback state and also triggers fallback on structured error.code (e.g. unknown_event)
                fakeSocket.emit('connect');
                expect(writtenPayloads).to.have.lengthOf(3);
                fakeSocket.emit('data', Buffer.from(JSON.stringify({
                    id: 'collie_sub',
                    error: { code: 'unknown_event', message: 'invalid params' }
                }) + '\n'));
                expect(errors).to.have.lengthOf(1);
                expect(writtenPayloads).to.have.lengthOf(4);
                expect(writtenPayloads[3].id).to.equal('collie_sub_fallback');
            } finally {
                client.dispose();
                netModule.createConnection = origCreateConn;
            }
        });

        it('preserves MAX_DISCONNECT_RETRIES (8) and fast disconnect backoff across ECONNREFUSED retries after disconnect', () => {
            const { EventEmitter } = require('events');
            const netModule = require('net');
            const origCreateConn = netModule.createConnection;
            const origSetTimeout = global.setTimeout;
            const origClearTimeout = global.clearTimeout;

            const sockets: any[] = [];
            const scheduledTimers: Array<{ fn: () => void; delay: number }> = [];

            netModule.createConnection = () => {
                const sock: any = new EventEmitter();
                sock.destroy = () => {};
                sock.write = () => true;
                sockets.push(sock);
                return sock;
            };
            (global as any).setTimeout = (fn: () => void, delay: number) => {
                const entry = { fn, delay };
                scheduledTimers.push(entry);
                return entry;
            };
            (global as any).clearTimeout = () => {};

            const client = HerdrSocketClient.fromSocketPath(path.join(getTestSocketDir(), 'disconnect-retries.sock'));
            let disconnectCount = 0;
            client.on('disconnect', () => { disconnectCount++; });

            try {
                // Establish initial connection, then drop it
                client.connect();
                sockets[0].emit('connect');
                sockets[0].emit('close');

                expect(disconnectCount).to.equal(1);
                expect(scheduledTimers).to.have.lengthOf(1);
                expect(scheduledTimers[0].delay).to.equal(300);

                // Simulate 8 consecutive ECONNREFUSED retries while daemon restarts
                for (let attempt = 1; attempt <= 8; attempt++) {
                    const timer = scheduledTimers[attempt - 1];
                    timer.fn();
                    const retrySock = sockets[attempt];
                    expect(retrySock).to.exist;
                    retrySock.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
                    retrySock.emit('close');
                }

                // All 8 disconnect retries should have been scheduled with fast backoff (<= 5000ms), then stop
                expect(disconnectCount).to.equal(1);
                expect(scheduledTimers).to.have.lengthOf(8);
                for (const t of scheduledTimers) {
                    expect(t.delay).to.be.at.most(5000);
                }
            } finally {
                client.dispose();
                netModule.createConnection = origCreateConn;
                global.setTimeout = origSetTimeout;
                global.clearTimeout = origClearTimeout;
            }
        });

        it('emits error and destroys socket when event stream exceeds 5 MiB buffer limit', () => {
            const { EventEmitter } = require('events');
            const netModule = require('net');
            const origCreateConn = netModule.createConnection;
            let destroyedWith: Error | undefined;
            const fakeSocket: any = new EventEmitter();
            fakeSocket.destroy = (err?: Error) => {
                destroyedWith = err;
            };
            fakeSocket.write = (_data: string, cb?: (err?: Error) => void) => {
                cb?.();
                return true;
            };
            netModule.createConnection = () => fakeSocket;

            const client = HerdrSocketClient.fromSocketPath(path.join(getTestSocketDir(), 'overflow-stream.sock'));
            const emittedErrors: Error[] = [];
            client.on('error', (err) => emittedErrors.push(err));

            try {
                client.connect();
                fakeSocket.emit('connect');
                fakeSocket.emit('data', Buffer.alloc(5 * 1024 * 1024 + 32, 'x'));

                expect(emittedErrors.some(e => e.message.includes('maximum buffer size'))).to.be.true;
                expect(destroyedWith?.message).to.include('maximum buffer size');
            } finally {
                client.dispose();
                netModule.createConnection = origCreateConn;
            }
        });
    });
});

