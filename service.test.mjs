import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { loadDesktopPageSecret } from './index.mjs';
import { createRouteConfig } from './route-config.mjs';
import { isRouteServiceRunning, startRouteService } from './service.mjs';

const directLogin = 'http://127.0.0.1:3425/backend-api/codex';
const directProvider = 'http://127.0.0.1:3425/v1';
const biliPrefix = 'http://127.0.0.1:8787/bili/';
const syntheticSecret = 'synthetic-test-secret';
const pageKey = Buffer.alloc(32, 42);
const gatewayStatus = 'http://127.0.0.1:3425/__magpie/codex-bili';
const directMode = { version: 1, mode: 'direct', generation: 0 };
const original = Buffer.from([
    '\uFEFFmodel = "keep-model"',
    'openai_base_url = "' + directLogin + '" # keep this comment',
    'test_secret = "' + syntheticSecret + '"',
    '',
    '[model_providers.magpie]',
    "base_url = '" + directProvider + "'",
    'name = "Magpie"',
    '',
    '[model_providers.crs]',
    'base_url = "http://127.0.0.1:1234/v1"',
    '',
].join('\r\n'));
const connected = Buffer.from(original.toString()
    .replace(directLogin, biliPrefix + directLogin)
    .replace(directProvider, biliPrefix + directProvider));

const navHeaders = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };

function send(url, { headers, method = 'GET', body }) {
    return new Promise((resolve, reject) => {
        const outgoing = request(url, { headers, method }, (response) => {
            let text = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
                text += chunk;
            });
            response.on('error', reject);
            response.on('end', () => resolve({ response, text }));
        });
        outgoing.on('error', reject);
        outgoing.end(body);
    });
}

async function loadPage(origin) {
    const { response, text } = await send(origin + '/', { headers: navHeaders });
    return { response, html: text };
}

test('overlapping desktop hosts load one signing key and accept the already-open panel', async (context) => {
    const temp = await mkdtemp(join(tmpdir(), 'codex-bili-magpie-key-'));
    context.after(() => rm(temp, { recursive: true, force: true }));
    const [firstKey, nextKey] = await Promise.all([loadDesktopPageSecret(temp), loadDesktopPageSecret(temp)]);
    assert.equal(firstKey.length, 32);
    assert.deepEqual(firstKey, nextKey);
    const bili = { threshold: async () => ({ growthTokens: 100000 }) };
    const first = await startRouteService({ port: 0, pageSecret: firstKey, bili });
    context.after(() => first.close());
    const next = await startRouteService({ port: 0, pageSecret: nextKey, bili });
    context.after(() => next.close());
    const firstOrigin = 'http://127.0.0.1:' + first.address().port;
    const nextOrigin = 'http://127.0.0.1:' + next.address().port;
    const { html } = await loadPage(firstOrigin);
    const token = html.match(/name="codex-route-token" content="([^"]+)"/)[1];
    const nextHtml = (await loadPage(nextOrigin)).html;
    const instancePattern = /name="codex-route-panel-instance" content="([a-f0-9]{32})"/;
    assert.notEqual(html.match(instancePattern)[1], nextHtml.match(instancePattern)[1]);

    const result = await send(nextOrigin + '/api/threshold', {
        headers: { Origin: 'null', 'X-Codex-Route-Token': token },
    });
    assert.equal(result.response.statusCode, 200);
    assert.deepEqual(JSON.parse(result.text), { growthTokens: 100000 });
});

async function fixture(context, initial = original, {
    platform = process.platform,
    explicitHome = true,
    localAppData = true,
    gatewayAvailable = true,
    initialMode = directMode,
    checkpointFixture,
    commitDelay = 0,
    commitError,
    requiredSession,
} = {}) {
    const temp = await mkdtemp(join(tmpdir(), 'codex-bili-magpie-test-'));
    context.after(() => rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const home = join(temp, 'home');
    const explicitConfig = join(temp, 'codex');
    const config = join(explicitHome ? explicitConfig : join(home, '.codex'), 'config.toml');
    const localData = join(temp, 'data');
    const windowsData = localAppData ? localData : join(home, 'AppData', 'Local');
    const data = platform === 'darwin' ? join(home, 'Library', 'Application Support') : windowsData;
    const backups = join(data, 'CodexBiliMagpieRoute', 'backups');
    const probe = join(temp, 'probe.json');
    await mkdir(dirname(config), { recursive: true });
    await Promise.all([
        writeFile(config, initial),
        writeFile(probe, JSON.stringify({ online: true })),
    ]);
    const env = {
        CODEX_HOME: explicitHome ? explicitConfig : undefined,
        LOCALAPPDATA: localAppData ? localData : undefined,
    };
    let gateway = initialMode;
    const commits = [];
    async function fetcher(url, options) {
        if (url === gatewayStatus) {
            if (!gatewayAvailable) {
                return new Response(null, { status: 404 });
            }
            if (options?.method === 'POST') {
                const signature = createHmac('sha256', pageKey)
                    .update('codex-bili-switch-v1:').update(options.body).digest('hex');
                assert.equal(options.headers['X-Magpie-Codex-Bili-Signature'], signature);
                const next = JSON.parse(options.body);
                commits.push(next);
                if (next.generation !== gateway.generation || commitError) {
                    return Response.json({ error: commitError ?? 'gateway_generation_changed', gateway }, { status: 409 });
                }
                if (next.mode === 'direct' && requiredSession && !next.checkpoints?.[requiredSession]) {
                    return Response.json({ error: 'checkpoint_missing', gateway }, { status: 409 });
                }

                await new Promise((resolve) => setTimeout(resolve, commitDelay));
                gateway = { version: 1, mode: next.mode, generation: next.generation + 1 };
            }
            return Response.json(gateway);
        }
        const { online } = JSON.parse(await readFile(probe, 'utf8'));
        if (!online && url !== 'http://127.0.0.1:3425/') {
            throw new Error('isolated health probe unavailable');
        }

        if (url.endsWith('/__bili/config')) {
            return Response.json({ compress: { nudgeGrowthTokens: 85_000 } });
        }

        if (url.endsWith('/__bili/health')) {
            return Response.json({ ok: true, version: '0.1.218', pid: 12,
                instanceId: '463d9d2b-1fc6-4bb6-ad8c-7670bc95f8f3', secret: syntheticSecret });
        }
        if (url.endsWith('/__bili/sessions')) {
            return Response.json({ sessions: checkpointFixture ? [checkpointFixture.session] : [] });
        }
        if (checkpointFixture && url.endsWith('/' + checkpointFixture.session.id + '/detail')) {
            return Response.json(checkpointFixture.detail);
        }

        return Response.json({ name: 'magpie', secret: syntheticSecret });
    }

    const server = await startRouteService({ port: 0, env, home, platform, fetcher, pageSecret: pageKey });
    context.after(() => new Promise((resolve, reject) => {
        server.close((error) => {
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        });
        server.closeAllConnections();
    }));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const { response, html } = await loadPage(origin);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    const ancestors = response.headers['content-security-policy']
        .split('; ')
        .find((directive) => directive.startsWith('frame-ancestors '));
    assert.equal(ancestors, 'frame-ancestors http://wails.localhost wails://localhost');
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    const token = html.match(/name="codex-route-token" content="([^"]+)"/)[1];

    return {
        config,
        origin,
        token,
        env,
        data,
        home,
        platform,
        fetcher,
        commits,
        async setOnline(online) {
            await writeFile(probe, JSON.stringify({ online }));
        },
        async verifyConfig(expected, backupCount, expectedBackups) {
            assert.deepEqual(await readFile(config), expected);
            const entries = await readdir(backups).catch((error) => {
                if (error.code === 'ENOENT') {
                    return [];
                }

                throw error;
            });
            assert.equal(entries.length, backupCount);
            for (const [action, bytes] of Object.entries(expectedBackups ?? {})) {
                const entry = entries.find((file) => file.startsWith('config-before-' + action + '-'));
                assert.ok(entry, 'missing backup for ' + action);
                assert.deepEqual(await readFile(join(backups, entry)), bytes);
            }
        },
        async api(path, method = 'GET', headers = {}, body) {
            const bodyHeaders = body ? { 'Content-Length': Buffer.byteLength(body) } : {};
            const { response, text } = await send(origin + '/api/' + path, {
                method,
                headers: { Origin: 'null', 'X-Codex-Route-Token': token, ...bodyHeaders, ...headers },
                body,
            });
            assert.equal(text.includes(syntheticSecret), false);
            assert.equal(text.includes(temp.replaceAll('\\', '\\\\')), false);
            return { status: response.statusCode, data: text.length ? JSON.parse(text) : null };
        },
    };
}

test('both desktop launch and fallback accept only the supported native page addresses', async () => {
    const script = await readFile(new URL('./page/launch-url.js', import.meta.url), 'utf8');
    const check = runInNewContext(script + '\n desktopLaunchUrl;');
    const path = '/_magpie/plugin/0123456789abcdeF0123456789abcdeF/index.html';
    const windows = 'http://wails.localhost' + path;
    const macOS = 'wails://localhost' + path;

    for (const url of [windows, windows + '?_o=http%3A%2F%2Fwails.localhost', macOS]) {
        const fragment = new URLSearchParams({ launch: check(url) });
        assert.equal(check(fragment.get('launch')), url);
    }

    for (const url of [
        undefined, null, '', 'https://wails.localhost' + path, 'http://localhost' + path,
        'wails://localhost.evil.test' + path, 'wails://user@localhost' + path, 'wails://localhost:80' + path,
        macOS + '?_o=http%3A%2F%2Fwails.localhost', macOS + '?', macOS + '#draft', macOS + '\n',
        macOS.replace('index.html', '../index.html'), macOS.replace('/0123', '/123'),
        windows + '?_o=https%3A%2F%2Fexternal.test', windows + '?_o=http%3A%2F%2Fwails.localhost&extra=1',
    ]) {
        assert.equal(check(url), null, String(url));
    }
});

test('native assets stay in the Magpie page and the signed HTTP panel serves its versioned resources', async (context) => {
    const run = await fixture(context);
    const source = await readFile(new URL('./page/launch-url.js', import.meta.url), 'utf8');
    const native = await readFile(new URL('./ui/panel.html', import.meta.url), 'utf8');
    assert.match(native, /data-native-only src="_magpie\/bridge\.js"/);
    assert.match(native, /data-native-only src="native-page\.js"/);

    const { html } = await loadPage(run.origin);
    assert.doesNotMatch(html, /data-native-only|_magpie\/bridge\.js|native-page\.js/);
    for (const path of ['/app.js?v=26', '/metrics.js?v=20', '/style.css?v=20']) {
        assert.ok(html.includes('="' + path + '"'));
        assert.equal((await send(run.origin + path, { headers: {} })).response.statusCode, 200);
    }
    const asset = await send(run.origin + '/launch-url.js?v=1', { headers: {} });
    assert.equal(asset.response.statusCode, 200);
    assert.equal(asset.text, source);
    assert.equal((await send(run.origin + '/launch-url.js', { headers: {} })).response.statusCode, 404);
});

test('the two platforms use the expected Codex and backup paths for explicit and default home', async (context) => {
    for (const platform of ['win32', 'darwin']) {
        for (const explicitHome of [true, false]) {
            const run = await fixture(context, original, { platform, explicitHome, localAppData: explicitHome });
            assert.equal((await run.api('threshold')).data.growthTokens, 85_000);
            assert.equal((await run.api('status')).data.routes.length, 2);
            const { env, home, fetcher } = run;
            const migration = createRouteConfig({ env, home, platform, fetcher });
            await migration.switch('on');
            await run.verifyConfig(connected, 1, { on: original });
            await migration.switch('off');
            await run.verifyConfig(original, 2, { on: original, off: connected });
        }
    }
});

test('switching commits and reads the gateway mode while both Codex routes remain fixed', async (context) => {
    const run = await fixture(context);
    const before = await run.api('status');
    assert.equal(before.status, 200);
    assert.deepEqual(before.data.routes.map(({ route }) => route), [directLogin, directProvider]);
    assert.deepEqual(before.data.health, { billionContext: true, magpie: true, fullPath: true });
    await run.verifyConfig(original, 0);

    assert.deepEqual(before.data.gateway, directMode);
    const compression = { version: 1, mode: 'compression', generation: 1 };
    assert.deepEqual(await run.api('connect', 'POST'), { status: 200, data: { changed: true, gateway: compression } });
    await run.verifyConfig(original, 0);
    const after = await run.api('status');
    assert.deepEqual(after.data.gateway, compression);
    assert.deepEqual(after.data.routes, before.data.routes);

    assert.deepEqual(await run.api('connect', 'POST'), { status: 200, data: { changed: false, gateway: compression } });
    assert.deepEqual(await run.api('disconnect', 'POST'), {
        status: 200,
        data: { changed: true, gateway: { ...directMode, generation: 2 } },
    });
    await run.verifyConfig(original, 0);
    assert.deepEqual((await run.api('status')).data.routes, before.data.routes);
});

test('an unhealthy proxy blocks compression and an unsupported gateway cannot change the routes', async (context) => {
    const run = await fixture(context);
    await run.setOnline(false);

    assert.deepEqual(await run.api('connect', 'POST'), {
        status: 503,
        data: { error: 'chain_unavailable', gateway: directMode },
    });
    await run.verifyConfig(original, 0);
    const offline = await run.api('status');
    assert.deepEqual(offline.data.health, { billionContext: false, magpie: true, fullPath: false });

    const old = await fixture(context, original, { gatewayAvailable: false });
    assert.equal((await old.api('status')).data.gatewayError, 'gateway_unsupported');
    assert.deepEqual(await old.api('connect', 'POST'), { status: 503, data: { error: 'gateway_unsupported' } });
    await old.verifyConfig(original, 0);
    assert.deepEqual(run.commits, []);
});

test('unknown configured addresses are never returned or changed', async (context) => {
    const unexpected = Buffer.from(original.toString().replace(directProvider, 'https://example.test/private/v1'));
    const run = await fixture(context, unexpected);

    assert.deepEqual((await run.api('status')).data, {
        error: 'route_conflict',
        gateway: directMode,
        health: { billionContext: true, magpie: true, fullPath: true },
    });
    const conflict = { status: 409, data: { error: 'route_conflict', gateway: directMode } };
    assert.deepEqual(await run.api('connect', 'POST'), conflict);
    assert.deepEqual(await run.api('disconnect', 'POST'), conflict);
    await run.verifyConfig(unexpected, 0);
});

test('concurrent presses for the same mode share one gateway commit', async (context) => {
    const run = await fixture(context, original, { commitDelay: 50 });
    const first = run.api('connect', 'POST');
    const second = run.api('connect', 'POST');
    const results = await Promise.all([first, second]);
    assert.deepEqual(results, [
        { status: 200, data: { changed: true, gateway: { version: 1, mode: 'compression', generation: 1 } } },
        { status: 200, data: { changed: true, gateway: { version: 1, mode: 'compression', generation: 1 } } },
    ]);
    assert.equal(run.commits.length, 1);
    await run.verifyConfig(original, 0);
});

const originalThread = '019a3bbb-f751-79fb-8cf1-812fc7a4c6f0';
const originalAssistant = 'The original report was committed in deadbeef.';
const compressionMode = { version: 1, mode: 'compression', generation: 9 };

function checkpointFixture(answer = originalAssistant) {
    const session = {
        id: originalThread,
        protocol: 'responses',
        upstreamOrigin: 'http://127.0.0.1:3425',
        requests: 25,
        foldCount: 3,
    };
    const detail = {
        ...session,
        handoffTruncated: false,
        blockDetails: [{ active: true, blockId: 'b1', startRef: 'm1', endRef: 'm22' }],
        handoffMd: [
            '# billion-context session handoff',
            '',
            '- session id: ' + originalThread,
            '',
            '## Conversation (persisted folded snapshot, 12 messages)',
            '',
            '### assistant',
            '',
            answer,
            '',
            '## Compressed block summaries',
            '',
            'Earlier summaries',
        ].join('\n'),
    };
    return { session, detail };
}

async function fixtureRollout(run) {
    const folder = join(dirname(run.config), 'sessions', '2026', '12', '02');
    await mkdir(folder, { recursive: true });
    const meta = { type: 'session_meta', payload: { id: originalThread, model_provider: 'openai' } };
    const turn = { type: 'turn_context', payload: { turn_id: 'turn-1', model: 'gpt-6.2-sol' } };
    const reply = {
        type: 'response_item',
        payload: {
            type: 'message',
            role: 'assistant',
            phase: 'final_answer',
            status: 'completed',
            content: [{ type: 'output_text', text: originalAssistant }],
        },
    };
    const seq = (rows) => rows.map((row) => JSON.stringify(row) + '\n').join('');
    const paged = join(folder, 'rollout-2026-12-02T12-00-00-019a3bbb-f751-79fb-8cf1-812fc7a4c6f1.jsonl');
    const history = seq([meta, turn, reply]);
    await writeFile(join(folder, 'rollout-2026-12-02T00-00-00-' + originalThread + '.jsonl'), seq([meta]));
    await writeFile(paged, history);
    return { paged, history };
}

test('direct mode prepares a versioned checkpoint from a paginated original rollout', async (context) => {
    const data = checkpointFixture(['> **Thinking...**', '', originalAssistant].join('\n'));
    const run = await fixture(context, original, { initialMode: compressionMode, checkpointFixture: data });
    const { paged, history } = await fixtureRollout(run);
    assert.deepEqual(await run.api('disconnect', 'POST'), {
        status: 200,
        data: { changed: true, gateway: { version: 1, mode: 'direct', generation: 10 } },
    });
    const digest = run.commits[0].checkpoints[originalThread];
    assert.match(digest, /^[a-f0-9]{64}$/);
    const file = originalThread + '-' + digest + '.json';
    const contents = await readFile(join(run.data, 'CodexBiliMagpieRoute', 'gateway', 'checkpoints', file), 'utf8');
    const hash = (value) => createHash('sha256').update(value).digest('hex');

    assert.equal(hash(contents), digest);
    assert.deepEqual(JSON.parse(contents), {
        version: 1,
        sessionId: originalThread,
        entry: '/backend-api/codex',
        anchor: hash(originalAssistant),
        handoff: data.detail.handoffMd,
        model: 'gpt-6.2-sol',
        requests: 25,
    });
    assert.equal(await readFile(paged, 'utf8'), history);
    await run.verifyConfig(original, 0);
});

test('a mismatching anchor and a failed gateway commit both preserve compression', async (context) => {
    const mismatch = await fixture(context, original, {
        initialMode: compressionMode,
        checkpointFixture: checkpointFixture('A different assistant response.'),
        requiredSession: originalThread,
    });
    await fixtureRollout(mismatch);
    assert.deepEqual(await mismatch.api('disconnect', 'POST'), {
        status: 409,
        data: { error: 'checkpoint_missing', gateway: compressionMode },
    });
    assert.deepEqual(mismatch.commits[0].checkpoints, {});
    assert.deepEqual(mismatch.commits[0].unverified, [originalThread]);

    const refused = await fixture(context, original, {
        initialMode: compressionMode,
        checkpointFixture: checkpointFixture(),
        commitError: 'gateway_commit_failed',
    });
    await fixtureRollout(refused);
    assert.deepEqual(await refused.api('disconnect', 'POST'), {
        status: 503,
        data: { error: 'gateway_commit_failed', gateway: compressionMode },
    });
    assert.equal(refused.commits.length, 1);
    await refused.verifyConfig(original, 0);
});

test('a newer incomplete export keeps the last verified checkpoint for the same conversation', async (context) => {
    const data = checkpointFixture();
    const run = await fixture(context, original, {
        initialMode: compressionMode,
        checkpointFixture: data,
        requiredSession: originalThread,
    });
    await fixtureRollout(run);

    assert.equal((await run.api('disconnect', 'POST')).data.gateway.mode, 'direct');
    const originalDigest = run.commits[0].checkpoints[originalThread];
    assert.match(originalDigest, /^[a-f0-9]{64}$/);
    assert.equal((await run.api('connect', 'POST')).data.gateway.mode, 'compression');

    data.detail.handoffTruncated = true;
    assert.equal((await run.api('disconnect', 'POST')).data.gateway.mode, 'direct');
    assert.deepEqual(run.commits[2].checkpoints, { [originalThread]: originalDigest });
    assert.deepEqual(run.commits[2].unverified, []);
});

test('an unverifiable idle archive is recorded without blocking the direct mode', async (context) => {
    const idle = await fixture(context, original, {
        initialMode: compressionMode,
        checkpointFixture: checkpointFixture('An incomplete export.'),
    });
    await fixtureRollout(idle);
    assert.equal((await idle.api('disconnect', 'POST')).data.gateway.mode, 'direct');
    assert.deepEqual(idle.commits[0].checkpoints, {});
    assert.deepEqual(idle.commits[0].unverified, [originalThread]);
});

test('wrong hosts, origins, tokens, methods and arbitrary actions cannot write', async (context) => {
    const run = await fixture(context);
    const forbidden = { status: 403, data: { error: 'forbidden' } };

    for (const headers of [
        { Host: 'untrusted.example' },
        { Origin: 'https://untrusted.example' },
        { Origin: 'http://wails.localhost' },
        { Origin: 'wails://localhost' },
    ]) {
        assert.deepEqual(await run.api('connect', 'POST', headers), forbidden);
        assert.deepEqual(await run.api('disconnect', 'POST', headers), forbidden);
    }

    for (const token of ['', 'invalid']) {
        const headers = { 'X-Codex-Route-Token': token };
        const expired = { status: 403, data: { error: 'page_expired' } };
        assert.deepEqual(await run.api('connect', 'POST', headers), expired);
        assert.deepEqual(await run.api('disconnect', 'POST', headers), expired);
    }

    assert.equal((await fetch(run.origin + '/api/status', { headers: { Origin: 'null' } })).status, 403);
    assert.equal((await fetch(run.origin + '/')).status, 403);
    assert.equal((await run.api('connect')).status, 405);
    assert.equal((await run.api('connect', 'POST', {}, 'unexpected')).status, 400);
    assert.equal((await run.api('on', 'POST')).status, 404);
    assert.equal((await run.api('connect?path=config.toml', 'POST')).status, 404);
    await run.verifyConfig(original, 0);
});

test('a sandboxed browser receives a narrow preflight and a fresh page credential', async (context) => {
    const run = await fixture(context);
    const headers = {
        Origin: 'null',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'x-codex-route-token',
    };
    const preflight = await fetch(run.origin + '/api/connect', { method: 'OPTIONS', headers });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'null');
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'x-codex-route-token');
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');

    const versioned = await fetch(run.origin + '/api/connect', {
        method: 'OPTIONS',
        headers: { ...headers, 'Access-Control-Request-Headers': 'x-codex-route-token, x-codex-route-generation' },
    });
    assert.equal(versioned.status, 204);
    assert.equal(versioned.headers.get('access-control-allow-headers'), 'x-codex-route-generation,x-codex-route-token');
    const latest = await run.api('connect', 'POST', { 'X-Codex-Route-Generation': '0' });
    assert.equal(latest.status, 200);
    const stale = await run.api('disconnect', 'POST', { 'X-Codex-Route-Generation': '0' });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error, 'gateway_generation_changed');
    assert.deepEqual(stale.data.gateway, latest.data.gateway);
    assert.equal(run.commits.length, 1);

    const rejected = await fetch(run.origin + '/api/connect', {
        method: 'OPTIONS',
        headers: { ...headers, Origin: 'https://untrusted.example' },
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.get('access-control-allow-origin'), null);

    const { html } = await loadPage(run.origin);
    assert.equal(html.includes(run.token), false);
    await run.verifyConfig(original, 0);
});

test('the sandbox can read only the fixed public health marker without a page credential', async (context) => {
    const run = await fixture(context);
    const url = run.origin + '/plugin-health';
    const sandbox = await send(url, { headers: { Origin: 'null' } });
    assert.equal(sandbox.response.statusCode, 200);
    assert.equal(sandbox.response.headers['access-control-allow-origin'], 'null');
    assert.equal(sandbox.response.headers['cache-control'], 'no-store');
    assert.equal(sandbox.response.headers.vary, 'Origin');
    assert.equal(sandbox.response.headers['access-control-expose-headers'], 'X-Codex-Route-Instance');
    const instance = sandbox.response.headers['x-codex-route-instance'];
    assert.match(instance, /^[a-f0-9]{32}$/);
    assert.match(sandbox.text, /^codex-bili-magpie-route\/panel-v[1-9][0-9]*$/);

    const { html } = await loadPage(run.origin);
    assert.equal(html.match(/name="codex-route-panel-version" content="([^"]+)"/)[1], sandbox.text);
    assert.equal(html.match(/name="codex-route-panel-instance" content="([^"]+)"/)[1], instance);

    const sameOrigin = await send(url, { headers: {} });
    assert.equal(sameOrigin.response.headers['x-codex-route-instance'], instance);
    assert.equal(sameOrigin.response.headers['access-control-allow-origin'], undefined);

    const otherOrigin = await send(url, { headers: { Origin: 'https://untrusted.example' } });
    assert.equal(otherOrigin.response.headers['access-control-allow-origin'], undefined);
    assert.equal(otherOrigin.response.headers['x-codex-route-instance'], undefined);
    const wrongHost = await send(url, { headers: { Host: 'untrusted.example', Origin: 'null' } });
    assert.equal(wrongHost.response.statusCode, 403);
    assert.equal(wrongHost.response.headers['access-control-allow-origin'], undefined);
    const otherMethod = await send(url, { method: 'POST', headers: { Origin: 'null' } });
    assert.equal(otherMethod.response.headers['access-control-allow-origin'], undefined);

    for (const path of ['status', 'savings', 'threshold']) {
        const result = await send(run.origin + '/api/' + path, { headers: { Origin: 'null' } });
        assert.equal(result.response.statusCode, 403);
        assert.deepEqual(JSON.parse(result.text), { error: 'page_expired' });
    }

    await run.verifyConfig(original, 0);
});

test('the service refuses to start on an occupied port', async (context) => {
    const run = await fixture(context);
    const port = Number(new URL(run.origin).port);
    assert.equal(await isRouteServiceRunning(port), true);
    await assert.rejects(
        startRouteService({ port, env: run.env }),
        { code: 'EADDRINUSE' }
    );
    await run.verifyConfig(original, 0);
});

test('an unrelated listener is not recognized as the plugin service', async (context) => {
    const server = createServer((_request, response) => response.end('unrelated'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    context.after(() => new Promise((resolve) => server.close(resolve)));

    assert.equal(await isRouteServiceRunning(server.address().port), false);
});
