/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import * as path from 'path';
import cp = require('child_process');
import { execHerdr, runGitCmd, getSessionSocketPath, ensureSessionServerRunning, setPreServerStartHook, isCommandAvailable, isProcessDescendantRunning, HERDR_CMD_MAX_BUFFER_BYTES, HERDR_CMD_TIMEOUT_MS } from '../../executors';

describe('executors Unit Tests', () => {
    let originalExecFile: any;
    let recordedCalls: { file: string; args: string[]; options: any }[] = [];
    let mockError: any = null;
    let mockStdout = '{"result": {}}';
    let mockStderr = '';

    beforeEach(() => {
        recordedCalls = [];
        mockError = null;
        mockStdout = '{"result": {}}';
        mockStderr = '';
        originalExecFile = cp.execFile;
        // Mock cp.execFile
        (cp as any).execFile = (file: string, args: string[], optionsOrCallback?: any, callback?: any) => {
            let options = typeof optionsOrCallback === 'object' ? optionsOrCallback : {};
            let cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
            recordedCalls.push({ file, args, options });
            if (cb) {
                cb(mockError, mockStdout, mockStderr);
            }
            return {} as any;
        };
    });

    afterEach(() => {
        (cp as any).execFile = originalExecFile;
    });

    describe('execHerdr', () => {
        it('should invoke herdr binary via execFile with exact argument arrays', (done) => {
            execHerdr(['workspace', 'list'], (err: any, stdout: any) => {
                expect(err).to.be.null;
                expect(recordedCalls).to.have.lengthOf(1);
                expect(recordedCalls[0].file).to.equal('herdr');
                expect(recordedCalls[0].args).to.deep.equal(['workspace', 'list']);
                done();
            });
        });

        it('should execute synchronously without callback', () => {
            execHerdr(['agent', 'list']);
            expect(recordedCalls).to.have.lengthOf(1);
            expect(recordedCalls[0].args).to.deep.equal(['agent', 'list']);
        });

        it('should merge options and preserve custom env while removing HERDR variables', (done) => {
            process.env['HERDR_WORKSPACE'] = 'nested-ws';
            process.env['HERDR_WORKSPACE_ID'] = 'ws-1';
            process.env['HERDR_TAB_ID'] = 'tab-1';
            process.env['HERDR_PANE_ID'] = 'pane-123';
            process.env['HERDR_AGENT'] = 'agent-xyz';
            process.env['HERDR_SOCKET_PATH'] = '/tmp/nested.sock';
            process.env['HERDR_ENV'] = '1';

            const customOptions = { cwd: '/custom/dir', env: { CUSTOM_VAR: 'value' } };

            execHerdr(['workspace', 'create'], customOptions, (err: any, stdout: any) => {
                expect(err).to.be.null;
                expect(recordedCalls).to.have.lengthOf(1);
                const opts = recordedCalls[0].options;
                expect(opts.cwd).to.equal('/custom/dir');
                expect(opts.env.CUSTOM_VAR).to.equal('value');
                expect(opts.env).to.not.have.property('HERDR_WORKSPACE');
                expect(opts.env).to.not.have.property('HERDR_WORKSPACE_ID');
                expect(opts.env).to.not.have.property('HERDR_TAB_ID');
                expect(opts.env).to.not.have.property('HERDR_PANE_ID');
                expect(opts.env).to.not.have.property('HERDR_AGENT');
                expect(opts.env).to.not.have.property('HERDR_SOCKET_PATH');
                expect(opts.env).to.not.have.property('HERDR_ENV');

                delete process.env['HERDR_WORKSPACE'];
                delete process.env['HERDR_WORKSPACE_ID'];
                delete process.env['HERDR_TAB_ID'];
                delete process.env['HERDR_PANE_ID'];
                delete process.env['HERDR_AGENT'];
                delete process.env['HERDR_SOCKET_PATH'];
                delete process.env['HERDR_ENV'];
                done();
            });
        });

        it('should allow options.env to override existing process.env values while still stripping nested HERDR_* vars', (done) => {
            const origCustom = process.env['CUSTOM_OVERRIDE_TEST'];
            const origConfig = process.env['HERDR_CONFIG_PATH'];
            const origWs = process.env['HERDR_WORKSPACE'];
            process.env['CUSTOM_OVERRIDE_TEST'] = 'from-process';
            process.env['HERDR_CONFIG_PATH'] = '/original/config.toml';
            process.env['HERDR_WORKSPACE'] = 'nested-ws';

            const customOptions = {
                env: {
                    ...process.env,
                    CUSTOM_OVERRIDE_TEST: 'from-caller',
                    HERDR_CONFIG_PATH: '/override/config.toml'
                }
            };

            execHerdr(['workspace', 'list'], customOptions, (err: any) => {
                try {
                    expect(err).to.be.null;
                    expect(recordedCalls).to.have.lengthOf(1);
                    const opts = recordedCalls[0].options;
                    expect(opts.env.CUSTOM_OVERRIDE_TEST).to.equal('from-caller');
                    expect(opts.env.HERDR_CONFIG_PATH).to.equal('/override/config.toml');
                    expect(opts.env).to.not.have.property('HERDR_WORKSPACE');
                    done();
                } finally {
                    if (origCustom !== undefined) process.env['CUSTOM_OVERRIDE_TEST'] = origCustom;
                    else delete process.env['CUSTOM_OVERRIDE_TEST'];
                    if (origConfig !== undefined) process.env['HERDR_CONFIG_PATH'] = origConfig;
                    else delete process.env['HERDR_CONFIG_PATH'];
                    if (origWs !== undefined) process.env['HERDR_WORKSPACE'] = origWs;
                    else delete process.env['HERDR_WORKSPACE'];
                }
            });
        });

        it('should pass strings with shell injection characters safely as literal arguments', (done) => {
            const maliciousPayload = 'test"; $(whoami); `rm -rf /` && echo "pwned';
            execHerdr(['agent', 'prompt', 'agent-1', maliciousPayload], (err: any, stdout: any) => {
                expect(err).to.be.null;
                expect(recordedCalls).to.have.lengthOf(1);
                expect(recordedCalls[0].args).to.deep.equal([
                    'agent',
                    'prompt',
                    'agent-1',
                    maliciousPayload
                ]);
                expect(recordedCalls[0].args[3]).to.equal(maliciousPayload);
                done();
            });
        });

        it('should not auto-start server or retry on server_not_running when skipAutoStart is true', (done) => {
            const origSpawn = cp.spawn;
            let spawnCalled = false;
            (cp as any).spawn = () => {
                spawnCalled = true;
                return {} as any;
            };
            mockError = { code: 1, message: 'server_not_running' };
            mockStderr = 'server_not_running';

            execHerdr(['server', 'reload-config'], { skipAutoStart: true }, (err: any) => {
                try {
                    expect(err).to.not.be.null;
                    expect(recordedCalls).to.have.lengthOf(1);
                    expect(spawnCalled).to.be.false;
                    done();
                } finally {
                    (cp as any).spawn = origSpawn;
                }
            });
        });

        it('should apply default timeout and maxBuffer while honoring explicit caller overrides', (done) => {
            execHerdr(['workspace', 'list'], () => {
                expect(recordedCalls[0].options.timeout).to.equal(HERDR_CMD_TIMEOUT_MS);
                expect(recordedCalls[0].options.maxBuffer).to.equal(HERDR_CMD_MAX_BUFFER_BYTES);

                execHerdr(['workspace', 'list'], { timeout: 5000, maxBuffer: 1024 }, () => {
                    expect(recordedCalls[1].options.timeout).to.equal(5000);
                    expect(recordedCalls[1].options.maxBuffer).to.equal(1024);
                    done();
                });
            });
        });
    });

    describe('runGitCmd', () => {
        it('should execute git command with arguments and resolve stdout', async () => {
            mockStdout = 'main\n';
            const result = await runGitCmd(['branch', '--show-current'], '/repo');
            expect(result).to.equal('main\n');
            expect(recordedCalls[0].file).to.equal('git');
            expect(recordedCalls[0].args).to.deep.equal(['branch', '--show-current']);
            expect(recordedCalls[0].options.cwd).to.equal('/repo');
        });

        it('forces English Git messages by stripping LC_ALL and setting LC_MESSAGES=C and LANGUAGE=C while preserving LC_CTYPE', async () => {
            const origLcAll = process.env['LC_ALL'];
            const origLcCtype = process.env['LC_CTYPE'];
            const origLcMessages = process.env['LC_MESSAGES'];
            const origLanguage = process.env['LANGUAGE'];
            const origLowerLcAll = process.env['lc_all'];
            const origLowerLcCtype = process.env['lc_ctype'];
            process.env['LC_ALL'] = 'ja_JP.UTF-8';
            delete process.env['LC_CTYPE'];
            process.env['lc_ctype'] = '';
            process.env['LC_MESSAGES'] = 'ja_JP.UTF-8';
            process.env['LANGUAGE'] = 'ja';
            process.env['lc_all'] = 'ja_JP.UTF-8';
            try {
                mockStdout = '';
                await runGitCmd(['status'], '/repo');
                const env = recordedCalls[0].options.env;
                expect(env).to.not.have.property('LC_ALL');
                expect(env).to.not.have.property('lc_all');
                expect(env).to.not.have.property('lc_ctype');
                expect(env.LC_CTYPE).to.equal('ja_JP.UTF-8');
                expect(env.LC_MESSAGES).to.equal('C');
                expect(env.LANGUAGE).to.equal('C');
            } finally {
                if (origLcAll !== undefined) process.env['LC_ALL'] = origLcAll; else delete process.env['LC_ALL'];
                if (origLcCtype !== undefined) process.env['LC_CTYPE'] = origLcCtype; else delete process.env['LC_CTYPE'];
                if (origLcMessages !== undefined) process.env['LC_MESSAGES'] = origLcMessages; else delete process.env['LC_MESSAGES'];
                if (origLanguage !== undefined) process.env['LANGUAGE'] = origLanguage; else delete process.env['LANGUAGE'];
                if (origLowerLcAll !== undefined) process.env['lc_all'] = origLowerLcAll; else delete process.env['lc_all'];
                if (origLowerLcCtype !== undefined) process.env['lc_ctype'] = origLowerLcCtype; else delete process.env['lc_ctype'];
            }
        });

        it('should reject with helpful error message when Git is missing', async () => {
            mockError = { code: 'ENOENT', message: 'spawn git ENOENT' };
            try {
                await runGitCmd(['status'], '/repo');
                expect.fail('Should have rejected');
            } catch (err: any) {
                expect(err.message).to.include('Git CLI is not installed or not in PATH');
            }
        });

        it('should resolve stdout even if non-zero exit code occurs for non-fatal diff', async () => {
            mockError = { code: 1, message: 'diff found' };
            mockStdout = 'diff output here';
            const result = await runGitCmd(['diff'], '/repo');
            expect(result).to.equal('diff output here');
        });

        it('should reject non-diff commands when exit code is non-zero', async () => {
            mockError = { code: 1, message: 'Command failed' };
            mockStderr = 'fatal: merge conflict';
            try {
                await runGitCmd(['merge', '--', 'feature-branch'], '/repo');
                expect.fail('Should have rejected non-diff command');
            } catch (err: any) {
                expect(err.message).to.include('fatal: merge conflict');
            }
        });

        it('sets 10 MiB maxBuffer + timeout on cp.execFile and maps ERR_CHILD_PROCESS_STDIO_MAXBUFFER cleanly', async () => {
            mockStdout = 'ok\n';
            await runGitCmd(['diff', 'HEAD'], '/repo');
            expect(recordedCalls[0].options.maxBuffer).to.equal(10 * 1024 * 1024);
            expect(recordedCalls[0].options.timeout).to.equal(60_000);

            mockError = { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: 'stdout maxBuffer length exceeded' };
            try {
                await runGitCmd(['diff', 'HEAD'], '/repo');
                expect.fail('Should have rejected maxBuffer overflow');
            } catch (err: any) {
                expect(err.message).to.include('10 MiB buffer limit');
            }
        });

        it('preserves normal Git errors containing "not found" instead of misclassifying as missing Git CLI', async () => {
            mockError = { code: 1, message: "Command failed: git branch -d foo\nerror: branch 'foo' not found." };
            mockStderr = "error: branch 'foo' not found.";
            try {
                await runGitCmd(['branch', '-d', 'foo'], '/repo');
                expect.fail('Should have rejected');
            } catch (err: any) {
                expect(err.message).to.include("branch 'foo' not found");
                expect(err.message).to.not.include('Git CLI is not installed');
            }

            mockError = { code: 128, message: 'Command failed: git fetch\nremote: Repository not found.' };
            mockStderr = 'remote: Repository not found.';
            try {
                await runGitCmd(['fetch'], '/repo');
                expect.fail('Should have rejected');
            } catch (err: any) {
                expect(err.message).to.include('Repository not found');
                expect(err.message).to.not.include('Git CLI is not installed');
            }
        });
    });

    describe('getSessionSocketPath', () => {
        let origSocketPath: string | undefined;
        let origSession: string | undefined;

        beforeEach(() => {
            origSocketPath = process.env['HERDR_SOCKET_PATH'];
            origSession = process.env['HERDR_SESSION'];
            delete process.env['HERDR_SOCKET_PATH'];
            delete process.env['HERDR_SESSION'];
        });

        afterEach(() => {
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
        });

        it('resolves default socket path', () => {
            expect(getSessionSocketPath()).to.include('herdr.sock');
            expect(getSessionSocketPath('default')).to.include('herdr.sock');
        });

        it('resolves custom session socket path', () => {
            expect(getSessionSocketPath('vscode')).to.include(path.join('sessions', 'vscode', 'herdr.sock'));
        });
    });

    describe('isCommandAvailable', () => {
        it('returns false for empty binary name', async () => {
            const available = await isCommandAvailable('');
            expect(available).to.be.false;
        });

        it('returns true when which/where succeeds', async () => {
            mockError = null;
            const available = await isCommandAvailable('claude');
            expect(available).to.be.true;
            expect(recordedCalls[0].args).to.deep.equal(['claude']);
        });

        it('returns false when binary is not found', async () => {
            mockError = new Error('not found');
            const available = await isCommandAvailable('nonexistent-tool');
            expect(available).to.be.false;
        });

        it('executes custom check arguments when provided', async () => {
            mockError = null;
            const available = await isCommandAvailable('gh', ['copilot', '--help']);
            expect(available).to.be.true;
            expect(recordedCalls[0].file).to.equal('gh');
            expect(recordedCalls[0].args).to.deep.equal(['copilot', '--help']);
        });
    });

    describe('isProcessDescendantRunning', () => {
        let origPlatformDesc: PropertyDescriptor | undefined;

        beforeEach(() => {
            origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
            Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
        });

        afterEach(() => {
            if (origPlatformDesc) {
                Object.defineProperty(process, 'platform', origPlatformDesc);
            }
        });

        it('returns false for invalid rootPid or empty process name', async () => {
            expect(await isProcessDescendantRunning(0, 'herdr')).to.be.false;
            expect(await isProcessDescendantRunning(-1, 'herdr')).to.be.false;
            expect(await isProcessDescendantRunning(1234, '')).to.be.false;
        });

        it('returns false when ps command fails or returns error', async () => {
            mockError = new Error('ps failed');
            mockStdout = '';
            const result = await isProcessDescendantRunning(1000, 'herdr');
            expect(result).to.be.false;
        });

        it('returns true when target process is a direct child of rootPid', async () => {
            mockStdout = [
                'PPID   PID COMM',
                '   1   100 /bin/zsh',
                ' 100   101 /opt/homebrew/bin/herdr',
                '   1   200 other-process'
            ].join('\n');
            const result = await isProcessDescendantRunning(100, 'herdr');
            expect(result).to.be.true;
        });

        it('returns true when target process is a nested descendant of rootPid', async () => {
            mockStdout = [
                'PPID   PID COMM',
                '   1   100 /bin/zsh',
                ' 100   101 /bin/sh',
                ' 101   102 herdr',
                '   1   200 other-process'
            ].join('\n');
            const result = await isProcessDescendantRunning(100, 'herdr');
            expect(result).to.be.true;
        });

        it('returns false when targetProcessName contains malicious or invalid characters', async () => {
            expect(await isProcessDescendantRunning(100, "herdr'; rm -rf /;")).to.be.false;
            expect(await isProcessDescendantRunning(100, "herdr$(whoami)")).to.be.false;
            expect(await isProcessDescendantRunning(100, "herdr*")).to.be.false;
        });

        it('returns true when target process path contains spaces', async () => {
            mockStdout = [
                'PPID   PID COMM',
                '   1   100 /bin/zsh',
                ' 100   101 /opt/custom path/bin/herdr'
            ].join('\n');
            const result = await isProcessDescendantRunning(100, 'herdr');
            expect(result).to.be.true;
        });

        it('returns false when target process is not a descendant of rootPid', async () => {
            mockStdout = [
                'PPID   PID COMM',
                '   1   100 /bin/zsh',
                ' 100   101 /bin/ls',
                '   1   500 herdr',
                ' 500   501 python'
            ].join('\n');
            const result = await isProcessDescendantRunning(100, 'herdr');
            expect(result).to.be.false;
        });

        it('casts ProcessId and ParentProcessId to [int] with $null guards in Windows PowerShell script', async () => {
            const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
            Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
            try {
                mockStdout = '1\r\n';
                const result = await isProcessDescendantRunning(1234, 'herdr');
                expect(result).to.be.true;
                expect(recordedCalls).to.have.lengthOf(1);
                expect(recordedCalls[0].file).to.equal('powershell');
                const psScript = recordedCalls[0].args[recordedCalls[0].args.length - 1];
                expect(psScript).to.include('$null -eq $p.ProcessId');
                expect(psScript).to.include('[int]$p.ProcessId');
                expect(psScript).to.include('$null -ne $p.ParentProcessId');
                expect(psScript).to.include('[int]$p.ParentProcessId');
            } finally {
                if (origPlatformDesc) {
                    Object.defineProperty(process, 'platform', origPlatformDesc);
                }
            }
        });

        it('awaits preServerStartHook before checking or starting session server in ensureSessionServerRunning', async () => {
            const net = require('net');
            const origCreateConn = net.createConnection;
            const events: string[] = [];

            net.createConnection = () => {
                const { EventEmitter } = require('events');
                const sock: any = new EventEmitter();
                sock.destroy = () => {};
                events.push('socket:connect');
                process.nextTick(() => sock.emit('connect'));
                return sock;
            };

            setPreServerStartHook(async () => {
                await new Promise(r => setTimeout(r, 20));
                events.push('hook:ready');
            });

            try {
                const ok = await ensureSessionServerRunning(`hook-test-${Date.now()}`);
                expect(ok).to.be.true;
                expect(events).to.deep.equal(['hook:ready', 'socket:connect']);
            } finally {
                setPreServerStartHook(null);
                net.createConnection = origCreateConn;
            }
        });

        it('times out hanging socket probes in ensureSessionServerRunning without deadlocking activeServerStartPromises', async () => {
            const net = require('net');
            const { EventEmitter } = require('events');
            const origCreateConn = net.createConnection;
            const origSpawn = cp.spawn;
            let destroyCount = 0;

            // Mock socket that never emits 'connect' or 'error' (and also omit setTimeout to verify timer fallback)
            net.createConnection = () => {
                const sock: any = new EventEmitter();
                sock.destroy = () => {
                    destroyCount++;
                };
                return sock;
            };
            (cp as any).spawn = () => {
                const child: any = new EventEmitter();
                child.unref = () => {};
                process.nextTick(() => child.emit('error', new Error('spawn failed')));
                return child;
            };

            const sessionName = `hung-probe-${Date.now()}`;
            try {
                const firstResult = await Promise.race([
                    ensureSessionServerRunning(sessionName),
                    new Promise<string>((_, reject) => setTimeout(() => reject(new Error('ensureSessionServerRunning deadlocked')), 1500))
                ]);
                expect(firstResult).to.be.false;
                expect(destroyCount).to.be.greaterThan(0);

                // Second call for the same session must not deadlock in activeServerStartPromises
                const secondResult = await Promise.race([
                    ensureSessionServerRunning(sessionName),
                    new Promise<string>((_, reject) => setTimeout(() => reject(new Error('second call deadlocked')), 1500))
                ]);
                expect(secondResult).to.be.false;
            } finally {
                net.createConnection = origCreateConn;
                (cp as any).spawn = origSpawn;
            }
        });
    });
});

