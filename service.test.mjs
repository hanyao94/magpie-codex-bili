import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { loadDesktopPageSecret } from './index.mjs';
import { isRouteServiceRunning, startRouteService } from './service.mjs';

const directLogin = 'http://127.0.0.1:3425/backend-api/codex';
const directProvider = 'http://127.0.0.1:3425/v1';
const biliPrefix = 'http://127.0.0.1:8787/bili/';
const syntheticSecret = 'synthetic-test-secret';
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
    async function fetcher(url) {
        const { online } = JSON.parse(await readFile(probe, 'utf8'));
        if (!online) {
            throw new Error('isolated health probe unavailable');
        }

        if (url.endsWith('/__bili/config')) {
            return Response.json({ compress: { nudgeGrowthTokens: 85_000 } });
        }

        if (url.endsWith('/__bili/health')) {
            return Response.json({ ok: true, secret: syntheticSecret });
        }

        return Response.json({ name: 'magpie', secret: syntheticSecret });
    }

    const server = await startRouteService({ port: 0, env, home, platform, fetcher });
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

test('both HTML documents serve the same versioned launch guard', async (context) => {
    const run = await fixture(context);
    const source = await readFile(new URL('./page/launch-url.js', import.meta.url), 'utf8');
    const launcher = await readFile(new URL('./page/index.html', import.meta.url), 'utf8');
    assert.match(launcher, /src="launch-url\.js\?v=1"[\s\S]*src="boot\.js\?v=10"/);

    const { html } = await loadPage(run.origin);
    assert.match(html, /src="\/launch-url\.js\?v=1"[\s\S]*src="\/app\.js\?v=16"/);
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
            assert.equal((await run.api('connect', 'POST')).status, 200);
            await run.verifyConfig(connected, 1, { on: original });
            assert.equal((await run.api('disconnect', 'POST')).status, 200);
            await run.verifyConfig(original, 2, { on: original, off: connected });
        }
    }
});

test('opening and refreshing are read-only, and switching restores the original bytes', async (context) => {
    const run = await fixture(context);
    const before = await run.api('status');
    assert.equal(before.status, 200);
    assert.deepEqual(before.data.routes.map(({ route }) => route), [directLogin, directProvider]);
    assert.deepEqual(before.data.health, { billionContext: true, magpie: true, fullPath: true });
    await run.verifyConfig(original, 0);

    assert.deepEqual(await run.api('connect', 'POST'), { status: 200, data: { changed: true } });
    await run.verifyConfig(connected, 1);
    const after = await run.api('status');
    assert.deepEqual(after.data.routes.map(({ route }) => route), [
        biliPrefix + directLogin,
        biliPrefix + directProvider,
    ]);

    assert.deepEqual(await run.api('connect', 'POST'), { status: 200, data: { changed: false } });
    await run.verifyConfig(connected, 1);
    assert.deepEqual(await run.api('disconnect', 'POST'), { status: 200, data: { changed: true } });
    await run.verifyConfig(original, 2);
    assert.deepEqual((await run.api('status')).data.routes, before.data.routes);
});

test('an unhealthy proxy blocks connect and permits restoring direct routes', async (context) => {
    const run = await fixture(context);
    await run.setOnline(false);

    assert.deepEqual(await run.api('connect', 'POST'), { status: 503, data: { error: 'chain_unavailable' } });
    await run.verifyConfig(original, 0);
    const offline = await run.api('status');
    assert.deepEqual(offline.data.health, { billionContext: false, magpie: false, fullPath: false });

    await writeFile(run.config, connected);
    assert.deepEqual(await run.api('disconnect', 'POST'), { status: 200, data: { changed: true } });
    await run.verifyConfig(original, 1);
});

test('unknown configured addresses are never returned or changed', async (context) => {
    const unexpected = Buffer.from(original.toString().replace(directProvider, 'https://example.test/private/v1'));
    const run = await fixture(context, unexpected);

    assert.deepEqual((await run.api('status')).data, {
        error: 'route_conflict',
        health: { billionContext: true, magpie: true, fullPath: true },
    });
    assert.deepEqual(await run.api('connect', 'POST'), { status: 409, data: { error: 'route_conflict' } });
    assert.deepEqual(await run.api('disconnect', 'POST'), { status: 409, data: { error: 'route_conflict' } });
    await run.verifyConfig(unexpected, 0);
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
