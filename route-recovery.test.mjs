import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { identifyOwner, notifyOwner } from './daemon-owner.mjs';
import { isBiliReady } from './route-config.mjs';
import { startIndependentDaemon } from './route-daemon.mjs';

const secret = Buffer.alloc(32, 56);
const runner = fileURLToPath(new URL('./checks/route-recovery-daemon.mjs', import.meta.url));

async function until(read, description, timeout = 12_000) {
    const deadline = Date.now() + timeout;
    do {
        const result = await read();
        if (result) {
            return result;
        }
        await wait(25);
    } while (Date.now() < deadline);
    assert.fail('Timed out waiting for ' + description);
}

async function unusedPort() {
    const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = listener.port;
    await listener.stop(true);
    return port;
}

function isolatedEnv(root) {
    return {
        HOME: root, USERPROFILE: root, LOCALAPPDATA: root, CODEX_HOME: root, MAGPIE_HOME: join(root, 'magpie'),
        MAGPIE_CODEX_BILI_DIR: join(root, 'gateway'), XDG_CONFIG_HOME: join(root, 'config'),
        XDG_DATA_HOME: join(root, 'data'), XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
        BILI_SESSIONS_DIR: join(root, 'sessions'), ACP_LOG_FILE: join(root, 'bili.log'), ACP_HOST: '127.0.0.1',
    };
}

function startProcess(env) {
    const child = spawn(process.execPath, ['--no-env-file', runner], { env, stdio: 'ignore', windowsHide: true });
    const exit = new Promise((resolve) => child.once('exit', resolve));
    return {
        async ready() {
            const record = await until(async () => {
                assert.equal(child.exitCode, null, 'fixture daemon exited during startup');
                const bytes = await readFile(env.FIXTURE_READY, 'utf8').catch(() => '');
                return bytes && JSON.parse(bytes);
            }, 'the fixture daemon to listen');
            const owner = await identifyOwner(record.port, secret);
            assert.ok(owner);
            return (path, method = 'GET') =>
                notifyOwner(record.port, secret, owner.instance, 'request', { path, method });
        },
        async close() {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
            }
            await exit;
        },
    };
}

function biliPackage() {
    if (process.env.MAGPIE_TEST_BILI_PACKAGE) {
        return process.env.MAGPIE_TEST_BILI_PACKAGE;
    }
    try {
        return createRequire(import.meta.url).resolve('billion-context/package.json');
    } catch {
        return undefined;
    }
}

test('a cold daemon and a crashed real Bili recover on the saved route; direct login starts no proxy', {
    skip: !process.versions.bun || !biliPackage(), timeout: 60_000,
}, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'codex-bili-cold-'));
    const marker = randomUUID();
    const magpie = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        fetch(request) {
            return Response.json({ name: 'magpie', marker, path: new URL(request.url).pathname });
        },
    });
    const routePort = await unusedPort();
    const proxyPort = await unusedPort();
    const origin = 'http://127.0.0.1:' + proxyPort;
    const env = {
        ...isolatedEnv(root), ACP_PORT: String(proxyPort), FIXTURE_BILI: origin,
        FIXTURE_MAGPIE: magpie.url.origin, FIXTURE_ROUTE_PORT: String(routePort),
    };
    env.NODE_PATH = dirname(dirname(biliPackage()));
    for (const key of ['SystemRoot', 'TEMP', 'TMP', 'PATH']) {
        if (process.env[key]) {
            env[key] = process.env[key];
        }
    }
    const configFile = join(env.XDG_CONFIG_HOME, 'billion-context', 'billion-context.json');
    const route = 'http://127.0.0.1:' + routePort + '/magpie/v1/models';
    let daemon;
    let foreign;
    async function health() {
        const response = await fetch(origin + '/__bili/health', { signal: AbortSignal.timeout(500) }).catch(() => null);
        const value = response?.ok && await response.json().catch(() => null);
        return isBiliReady(value) && value;
    }
    async function crashOwned() {
        const value = await health();
        if (value) {
            // Only the process using this test's private configuration and random port can be stopped.
            const config = await (await fetch(origin + '/__bili/config')).json();
            assert.equal(config.path, configFile);
            process.kill(value.pid, 'SIGKILL');
        }
    }
    async function boot() {
        daemon = startProcess({ ...env, FIXTURE_READY: join(root, randomUUID() + '.json') });
        return daemon.ready();
    }
    t.after(async () => {
        await daemon?.close();
        await foreign?.stop(true);
        await crashOwned();
        await magpie.stop(true);
        await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    });
    await writeFile(join(root, 'config.toml'), 'model_provider = "magpie"\n');
    let api = await boot();
    await api('/api/status');
    await wait(280);
    assert.equal(await health(), false);
    await api('/api/connect', 'POST');
    const first = await health();
    assert.ok(first);
    await daemon.close();
    await crashOwned();
    await until(async () => !(await health()), 'the first process to exit');

    const probes = [];
    foreign = Bun.serve({ hostname: '127.0.0.1', port: proxyPort, fetch(request) {
        if (new URL(request.url).pathname === '/__bili/health') {
            probes.push(Date.now());
        }
        return new Response('foreign');
    } });
    api = await boot();
    await until(() => probes.length >= 4, 'recovery to retry the occupied port');
    for (const [index, delay] of [50, 100, 200].entries()) {
        assert.ok(probes[index + 1] - probes[index] >= delay - 5, 'each failure observes its retry delay');
    }
    assert.equal(await (await fetch(origin + '/alive')).text(), 'foreign');
    await foreign.stop(true);
    foreign = undefined;
    const restored = await until(health, 'the saved compression route to restart Bili');
    assert.notEqual(restored.instanceId, first.instanceId);
    assert.deepEqual(await (await fetch(route)).json(), { name: 'magpie', marker, path: '/v1/models' });

    await crashOwned();
    await until(async () => {
        const value = await health();
        return value && value.instanceId !== restored.instanceId;
    }, 'a fresh Bili instance after the crash');
    assert.deepEqual(await (await fetch(route)).json(), { name: 'magpie', marker, path: '/v1/models' });
    await api('/api/disconnect', 'POST');
    await daemon.close();
    await crashOwned();
    await until(async () => !(await health()), 'the direct-mode proxy to exit');
    api = await boot();
    await api('/api/status');
    await wait(300);
    assert.equal(await health(), false);
    assert.deepEqual(await (await fetch(route)).json(), { name: 'magpie', marker, path: '/v1/models' });
});

test('recovery checks mode, the attached config and shutdown again immediately before starting', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'codex-bili-recovery-gate-'));
    const env = isolatedEnv(root);
    let daemon;
    let release;
    let starts = 0;
    let checks = 0;
    let accepted;
    const gate = () => {
        const pending = Promise.withResolvers();
        release = pending.resolve;
        return pending.promise;
    };
    t.after(async () => {
        release?.();
        await daemon?.close();
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    await mkdir(env.MAGPIE_CODEX_BILI_DIR);
    daemon = await startIndependentDaemon({
        port: 0, routePort: 0, home: root, env, pageSecret: secret,
        health: async () => ({ magpie: true, billionContext: true, fullPath: true }),
        fetcher: async () => new Response(null, { status: 404 }), bili: { sessionsForCheckpoint: async () => [] },
        startNative: async () => ({ close() {} }), recoveryIntervalMs: 35, recoveryBackoffMs: [25],
        async prepareProxy(options) {
            if (options?.canStart) {
                checks++;
                await gate();
                accepted = await options.canStart();
                if (!accepted) {
                    return;
                }
            }
            starts++;
        },
    });
    const api = daemon.server.panelRequest;
    await api('/api/status', 'GET');
    await wait(100);
    assert.equal(starts, 0);
    for (const mode of ['rollback', 'disconnect', 'close']) {
        const pending = checks + 1;
        await api('/api/connect', 'POST');
        const explicit = starts;
        await until(() => checks === pending, 'a guarded recovery check');
        await wait(75);
        assert.equal(checks, pending, 'one recovery check may be in flight');
        if (mode === 'close') {
            await daemon.close();
        } else {
            await api('/api/' + mode, 'POST');
        }
        accepted = undefined;
        release();
        await until(() => accepted === false, 'the stale attempt to decline startup');
        await wait(95);
        assert.equal(checks, pending, mode + ' prevents further attempts');
        assert.equal(starts, explicit);
    }
});
