import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rename, rm, cp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const repository = fileURLToPath(new URL('../', import.meta.url));
const packageDirectory = process.env.MAGPIE_PROBE_PACKAGE_DIR || repository;
const observer = fileURLToPath(new URL('./observe-panel.js', import.meta.url));
const isMac = process.platform === 'darwin';
const windowOrigin = isMac ? 'wails://localhost' : 'http://wails.localhost';
const windowPath = '/_magpie/plugin/0123456789abcdef0123456789abcdef/';
const launch = windowOrigin + windowPath + 'index.html' + (isMac ? '' : '?_o=http%3A%2F%2Fwails.localhost');
const probeRoot = await mkdtemp(join(tmpdir(), 'magpie-desktop-probe-'));
const plugin = join(probeRoot, 'plugin');
const fakeUser = join(probeRoot, 'user');
const localData = join(fakeUser, 'local');
const codex = join(fakeUser, '.codex');
const runtime = join(plugin, 'page', '.runtime');
const sessionId = '00000000-0000-0000-0000-000000000001';
const config = Buffer.from([
    '\uFEFFmodel = "fixture-model"',
    'openai_base_url = "http://127.0.0.1:3425/backend-api/codex" # preserve bytes',
    '',
    '[model_providers.magpie]',
    'base_url = "http://127.0.0.1:3425/v1"',
    '',
].join('\r\n'));
const apiPosts = [];
const messages = [];
let service;
let pulse;
let pendingAnnouncement;
let port = Number(process.env.MAGPIE_PROBE_PORT ?? 3488);
let foldCount = 4;
let threshold = 50_000;
let closeBrowser;
let nativeWindow;

function report(message) {
    console.log(message);
    if (message.startsWith('route-probe:')) {
        messages.push(JSON.parse(message.slice('route-probe:'.length)));
    }
}

async function waitFor(label, predicate, timeout = 20_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const match = messages.find(predicate);
        if (match) {
            console.log(label + ' passed');
            return match;
        }

        if (nativeWindow && nativeWindow.exitCode !== null) {
            throw new Error('Native WKWebView exited with code ' + nativeWindow.exitCode);
        }

        await wait(100);
    }

    throw new Error('Timed out waiting for ' + label);
}

async function fakeFetch(address, options) {
    const url = String(address);
    assert.equal(options?.method ?? 'GET', 'GET', 'unexpected write to simulated upstream');
    if (url === 'http://127.0.0.1:8787/__bili/config') {
        return Response.json({ compress: { nudgeGrowthTokens: threshold } });
    }

    if (url === 'http://127.0.0.1:8787/__bili/sessions') {
        return Response.json({ sessions: [{
            id: sessionId,
            clientHint: 'Codex Desktop/0.171',
            hasLedger: true,
            foldCount,
            lastSeen: Date.now(),
        }] });
    }

    if (url === 'http://127.0.0.1:8787/__bili/health') {
        return Response.json({ ok: true });
    }

    if (url === 'http://127.0.0.1:3425/' || url === 'http://127.0.0.1:8787/bili/http://127.0.0.1:3425/') {
        return Response.json({ name: 'magpie' });
    }

    assert.fail('unexpected fetch in isolated proxy fixture ' + url);
}

async function loadIsolatedPageSecret(dataDirectory) {
    const entry = pathToFileURL(join(plugin, 'index.mjs')).href;
    const keyFile = join(dataDirectory, 'CodexBiliMagpieRoute', 'panel-signing.key');
    const script = `
        import assert from 'node:assert/strict';
        import { readFile } from 'node:fs/promises';
        import { homedir } from 'node:os';

        const [, entry, expectedHome, keyFile] = process.argv;
        assert.equal(homedir(), expectedHome, 'Bun child must resolve the isolated home');

        const { loadDesktopPageSecret } = await import(entry);
        const firstKey = await loadDesktopPageSecret();
        assert.equal(firstKey.length, 32);
        assert.deepEqual(await readFile(keyFile), firstKey, 'the default signing key must use the platform directory');
        assert.deepEqual(await loadDesktopPageSecret(), firstKey, 'the default signing key must be reused');
    `;
    await promisify(execFile)(process.execPath, ['--eval', script, '--', entry, fakeUser, keyFile], {
        env: { ...process.env, HOME: fakeUser, USERPROFILE: fakeUser, LOCALAPPDATA: localData, CODEX_HOME: codex },
    });
    console.log('default signing key location and reuse passed');
    return await readFile(keyFile);
}

async function startFixture(startRouteService, pageSecret) {
    service = await startRouteService({
        port,
        pageSecret,
        fetcher: fakeFetch,
        home: fakeUser,
        env: { LOCALAPPDATA: localData },
    });
    port = service.address().port;
    const readyFile = join(runtime, 'startup-' + port + '.js');
    service.on('request', (request, response) => {
        const { method, url, headers } = request;
        if (method === 'POST') {
            apiPosts.push(url);
        }

        response.on('finish', () => {
            console.log(JSON.stringify({
                method,
                url,
                status: response.statusCode,
                origin: headers.origin,
                site: headers['sec-fetch-site'],
                mode: headers['sec-fetch-mode'],
                destination: headers['sec-fetch-dest'],
            }));
        });
    });

    async function announce() {
        const ready = { state: 'ready', timestamp: Date.now() };
        const temporary = readyFile + '.tmp';
        await writeFile(temporary, 'window.codexBiliStartup = ' + JSON.stringify(ready) + ';\n');
        await rename(temporary, readyFile);
    }

    await announce();
    pulse = setInterval(() => {
        pendingAnnouncement ??= announce()
            .catch((error) => console.error(error))
            .finally(() => {
                pendingAnnouncement = undefined;
            });
    }, 800);
    console.log('isolated loopback service listening on ' + port);
}

async function stopFixture() {
    clearInterval(pulse);
    await pendingAnnouncement;

    if (service) {
        const listener = service;
        service = undefined;
        await new Promise((resolve, reject) => {
            listener.close((error) => error ? reject(error) : resolve());
            listener.closeAllConnections();
        });
        console.log('isolated loopback service stopped');
    }
}

async function runWindows() {
    const modulePath = process.env.MAGPIE_PLAYWRIGHT_MODULE
        || join(repository, 'node_modules', 'playwright-core', 'index.mjs');
    const { chromium } = await import(pathToFileURL(modulePath).href);
    const extensions = { html: 'text/html', js: 'text/javascript' };
    const source = windowOrigin + windowPath;
    const policy = [
        'sandbox allow-scripts',
        "default-src 'none'",
        'script-src ' + source,
        'style-src ' + source + " 'unsafe-inline'",
        "connect-src 'none'",
        "frame-src 'none'",
        "frame-ancestors 'self'",
    ].join('; ');

    async function serveWindow(request, response) {
        if (request.headers.host !== 'wails.localhost' || request.method !== 'GET') {
            response.writeHead(403).end();
            return;
        }

        response.setHeader('Cache-Control', 'no-store');
        const path = new URL(request.url, windowOrigin).pathname;
        console.log('windows asset ' + request.url);
        if (path === '/') {
            const frame = '<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" allow=""'
                + ' src="' + launch + '" style="width:100%;height:95vh;border:0"></iframe>';
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(frame);
            return;
        }

        const file = path.slice(windowPath.length);
        const allowed = ['index.html', 'boot.js', 'launch-url.js', '_magpie/bridge.js'].includes(file)
            || file === '.runtime/startup-' + port + '.js';
        if (!path.startsWith(windowPath) || !allowed) {
            response.writeHead(404).end();
            return;
        }

        const mime = extensions[file.split('.').at(-1)] + '; charset=utf-8';
        const body = file === '_magpie/bridge.js'
            ? 'window.magpie = { ready: Promise.resolve() };'
            : await readFile(join(plugin, 'page', file));
        response.writeHead(200, {
            'Content-Type': mime,
            'Content-Security-Policy': policy,
        }).end(body);
    }

    const shell = createServer((request, response) => {
        serveWindow(request, response).catch((error) => {
            const missing = error.code === 'ENOENT';
            if (!missing) {
                console.error(error);
            }

            response.writeHead(missing ? 404 : 500).end();
        });
    });
    await new Promise((resolve, reject) => {
        shell.once('error', reject);
        shell.listen(0, '127.0.0.1', resolve);
    });
    closeBrowser = () => new Promise((resolve) => {
        shell.close(resolve);
        shell.closeAllConnections();
    });

    const browser = await chromium.launch({
        channel: 'msedge',
        args: [
            '--disable-features=IsolateSandboxedIframes',
            '--no-proxy-server',
            '--host-resolver-rules=MAP wails.localhost 127.0.0.1:' + shell.address().port,
        ],
    });
    const closeShell = closeBrowser;
    closeBrowser = async () => {
        try {
            await browser.close();
        } finally {
            await closeShell();
        }
    };
    const context = await browser.newContext();
    await context.addInitScript({ path: observer });
    const page = await context.newPage();
    page.on('console', (event) => report(event.text()));
    page.on('pageerror', (error) => console.error(error));
    page.on('requestfailed', (request) => console.error(request.method(), request.url(), request.failure()));
    const screenshot = process.env.MAGPIE_PROBE_SCREENSHOT;
    if (screenshot) {
        const closeWindows = closeBrowser;
        closeBrowser = async () => {
            try {
                await page.screenshot({ path: screenshot, timeout: 5_000 });
            } catch (error) {
                console.warn('Optional Edge screenshot failed:', error.message);
            } finally {
                await closeWindows();
            }
        };
    }

    await page.goto(windowOrigin + '/', { waitUntil: 'domcontentloaded', timeout: 10_000 });
}

function runNative() {
    const binary = process.argv[2];
    assert.ok(binary, 'provide the compiled AppKit probe as the first argument');
    nativeWindow = spawn(binary, [join(plugin, 'page'), launch, observer], { stdio: ['ignore', 'pipe', 'pipe'] });
    nativeWindow.on('error', (error) => console.error(error));
    const exit = new Promise((resolve) => nativeWindow.once('close', resolve));
    closeBrowser = async () => {
        nativeWindow.kill();
        await exit;
    };
    createInterface({ input: nativeWindow.stdout }).on('line', report);
    createInterface({ input: nativeWindow.stderr }).on('line', (line) => console.error(line));
}

try {
    const manifest = JSON.parse(await readFile(join(packageDirectory, 'package.json'), 'utf8'));
    for (const file of manifest.files) {
        const target = join(plugin, file);
        await mkdir(dirname(target), { recursive: true });
        await cp(join(packageDirectory, file), target);
    }

    await mkdir(runtime, { recursive: true });
    await mkdir(codex, { recursive: true });
    await writeFile(join(codex, 'config.toml'), config);
    const syntheticLog = join(probeRoot, 'synthetic-proxy.log');
    const logLine = '2026-12-01T10:00:00.000 [info] [sess=' + sessionId + '] [v=probe]'
        + ' [codex-responses-ws] [conn=1] [session="' + sessionId + '"] upstream send mode=full bytes=100\n';
    await writeFile(syntheticLog, logLine);
    process.env.ACP_LOG_FILE = syntheticLog;

    const { startRouteService } = await import(pathToFileURL(join(plugin, 'service.mjs')).href);
    const dataDirectory = isMac ? join(fakeUser, 'Library', 'Application Support') : localData;
    const pageSecret = await loadIsolatedPageSecret(dataDirectory);
    await startFixture(startRouteService, pageSecret);
    if (port !== 3488) {
        const boot = join(plugin, 'page', 'boot.js');
        await writeFile(boot, (await readFile(boot, 'utf8')).replaceAll('3488', String(port)));
        console.log('launcher port rewritten only in the temporary test copy');
    }

    if (isMac) {
        runNative();
    } else {
        await runWindows();
    }

    const initial = await waitFor('initial panel reads statistics and threshold', (value) => value.kind === 'panel'
        && value.route === 'direct' && value.folds?.includes('共记录 4 次') && value.threshold?.includes('50,000')
        && value.draft === '73000' && value.savingDisabled === false);
    assert.equal(new URLSearchParams(new URL(initial.url).hash.slice(1)).get('launch'), launch);

    await stopFixture();
    await waitFor('offline panel retains statistics and draft', (value) => value.kind === 'panel'
        && value.documentId === initial.documentId && value.connection?.includes('自动重连')
        && value.folds?.includes('共记录 4 次') && value.draft === '73000' && value.savingDisabled === true);

    foldCount = 7;
    threshold = 60_000;
    await startFixture(startRouteService, pageSecret);
    await waitFor('listener restarts and refreshes while keeping the same draft', (value) => value.kind === 'panel'
        && value.documentId === initial.documentId && value.route === 'direct' && value.folds?.includes('共记录 7 次')
        && value.threshold?.includes('60,000') && value.draft === '73000'
        && value.connection === '' && value.savingDisabled === false);

    await stopFixture();
    await waitFor('long outage goes back to the original native launcher', (value) => value.kind === 'launcher'
        && value.documentId > initial.documentId && value.url === launch && value.startup, 30_000);

    await startFixture(startRouteService, pageSecret);
    const reopened = await waitFor('launcher reopens the panel after the long outage', (value) => value.kind === 'panel'
        && value.documentId > initial.documentId && value.route === 'direct' && value.folds?.includes('共记录 7 次')
        && value.threshold?.includes('60,000') && value.draft === '60000');
    assert.equal(new URLSearchParams(new URL(reopened.url).hash.slice(1)).get('launch'), launch);

    assert.deepEqual(apiPosts, [], 'the loopback service must not receive a POST');
    const browserPosts = messages.filter((value) => value.kind === 'fetch-post');
    assert.deepEqual(browserPosts, [], 'the browser must not attempt a fetch POST');
    assert.deepEqual(await readFile(join(codex, 'config.toml')), config);
    const artifacts = await readdir(join(dataDirectory, 'CodexBiliMagpieRoute'));
    assert.deepEqual(artifacts, ['panel-signing.key']);
    console.log('read-only recovery passed: zero POST, original Codex bytes, only a signing key');
} finally {
    try {
        await closeBrowser?.();
    } finally {
        await stopFixture();
        await rm(probeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}
