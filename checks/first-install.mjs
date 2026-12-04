import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { codexSession, fixtureKey, modelFixture, nativeCodex, packageRegistry, providerId, syntheticChatgptLogin,
    until, upstreamModel }
    from './first-install-fixture.mjs';

const run = promisify(execFile);
const ports = [3425, 3430, 3488, 3489, 8787];
const bili = 'http://127.0.0.1:8787';
const magpie = 'http://127.0.0.1:3425';
const fixed = 'http://127.0.0.1:3489/magpie';
const { GITHUB_ACTIONS, FIRST_INSTALL_HOSTED, RUNNER_TEMP, FIRST_INSTALL_SCENARIO: scenario,
    FIRST_INSTALL_MAGPIE: exe, FIRST_INSTALL_HOST_DIR: hostDir, FIRST_INSTALL_TOOLS: tools,
    FIRST_INSTALL_ARCHIVE: archive, MAGPIE_PROBE_PACKAGE_DIR: unpacked } = process.env;
assert.equal(GITHUB_ACTIONS, 'true', 'Default ports and per-user startup jobs require a disposable runner');
assert.equal(FIRST_INSTALL_HOSTED, 'github-hosted');
assert.ok(['default', 'magpie'].includes(scenario));

function occupied(port) {
    return new Promise((resolve) => {
        const socket = connect({ host: '127.0.0.1', port });
        socket.on('connect', () => {
            socket.destroy();
            resolve(true);
        });
        socket.on('error', () => resolve(false));
    });
}

async function maybeRead(file) {
    try {
        return await readFile(file);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
        return null;
    }
}

async function snapshot(file) {
    const bytes = await maybeRead(file);
    if (bytes === null) {
        return { exists: false };
    }
    const metadata = await stat(file, { bigint: true });
    return { exists: true, sha256: createHash('sha256').update(bytes).digest('hex'),
        mtimeNs: String(metadata.mtimeNs), size: bytes.length };
}

async function parsedConfig() {
    const result = await run(env.MAGPIE_BUN, ['-e',
        'console.log(JSON.stringify(Bun.TOML.parse(await Bun.file(process.argv[1]).text())))', config], { env });
    return JSON.parse(result.stdout);
}

function requireFixedEntry(document) {
    assert.equal(document.openai_base_url, fixed + '/backend-api/codex');
    if (scenario === 'magpie') {
        assert.equal(document.model_provider, 'magpie');
        assert.equal(document.model_providers.magpie.base_url, fixed + '/v1');
    }
}

function checkStockHostEdits(beforeBytes, afterBytes) {
    const before = beforeBytes.toString('utf8');
    const newline = before.includes('\r\n') ? '\r\n' : '\n';
    // Official 0.1.5538 codexEnableEfforts adds the local fixture model's "none"
    // effort. Its markCodex hook also removes this host-owned note on a fixed URL.
    const note = "# magpie: for Codex threads started on magpie; unused while model_provider doesn't name magpie";
    const desktop = ['[desktop]', 'enabled-reasoning-efforts = ["low", "medium", "high", "xhigh", "ultra", "persistent", "none"]', ''].join(newline);
    const withoutNote = before.replace(newline + note + newline, newline);
    const permitted = [before, withoutNote];
    if (!before.split(newline).includes('[desktop]')) {
        permitted.push(before + newline + desktop, withoutNote + newline + desktop);
    }
    assert.ok(permitted.some((candidate) => afterBytes.equals(Buffer.from(candidate))),
        'Unexpected change to Codex settings, routes, credentials, or user comments');
}

function changedPaths(before, after, parent = '') {
    if (JSON.stringify(before) === JSON.stringify(after)) {
        return [];
    }
    const table = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!table(before) || !table(after)) {
        return [parent];
    }
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .flatMap((key) => changedPaths(before[key], after[key], parent ? parent + '.' + key : key));
}

const work = await mkdtemp(join(RUNNER_TEMP, 'magpie-first-install-'));
const evidence = join(RUNNER_TEMP, 'first-install-evidence');
const codexHome = join(work, 'codex');
const config = join(codexHome, 'config.toml');
const preserved = ['# user-owned preferences survive installation', 'model_reasoning_effort = "medium"',
    'check_for_update_on_startup = false', 'model_provider = "magpie"'];
const key = randomBytes(24).toString('hex');
const env = { ...process.env, CODEX_HOME: codexHome, XDG_CONFIG_HOME: join(work, 'config'),
    XDG_DATA_HOME: join(work, 'data'), XDG_STATE_HOME: join(work, 'state'),
    MAGPIE_CODEX_BILI_DIR: join(work, 'plugin-state'), MAGPIE_WEB_KEY: key,
    BILI_SESSIONS_DIR: join(work, 'data', 'billion-context', 'sessions'),
    BILI_ADVISORY_CHECK: '0', ACP_AUTO_RESTART_ON_UPDATE: '0', NO_PROXY: '127.0.0.1,localhost' };
for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'CHATGPT_BASE_URL',
    'CODEX_ACCESS_TOKEN', 'BILI_CONFIG_FILE', 'ACP_HOST', 'ACP_PORT', 'PORT']) {
    delete env[name];
}
await mkdir(evidence, { recursive: true });
await mkdir(codexHome);
const events = [];
async function record(stage, detail = {}) {
    events.push({ stage, at: new Date().toISOString(), ...detail });
    await writeFile(join(evidence, 'evidence.json'), JSON.stringify({ scenario, platform: process.platform, events }, null, 2));
    console.log(stage, JSON.stringify(detail));
}

async function cli(...args) {
    try {
        return await run(exe, args, { cwd: work, env, timeout: 270_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    } catch (error) {
        throw new Error('magpie ' + args.slice(0, 2).join(' ') + ' failed: '
            + String(error.stderr || error.stdout || error.message).slice(-1500));
    }
}

async function jsonAt(url) {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
        if (response.ok) {
            return await response.json();
        }
    } catch {
        // Starts, shutdowns and read-model refreshes can briefly close local sockets.
    }
    return null;
}

async function usage(threadId) {
    const contents = await maybeRead(join(hostDir, 'data', 'usage.jsonl'));
    const found = [];
    for (const line of contents?.toString('utf8').split('\n') ?? []) {
        if (!line.includes(threadId)) {
            continue;
        }
        try {
            const entry = JSON.parse(line);
            if ((entry.session === threadId || entry.native_session === threadId) && entry.status === 200) {
                found.push({ endpoint: entry.ep, status: entry.status });
            }
        } catch {
            // The gateway may still be appending the last line.
        }
    }
    return found;
}

async function proxyLedger(threadId) {
    const ledger = await jsonAt(bili + '/__bili/sessions/' + threadId + '/detail');
    if (ledger?.id === threadId && ledger.protocol === 'responses' && ledger.upstreamOrigin === magpie) {
        return { requests: ledger.requests, protocol: ledger.protocol, upstreamOrigin: ledger.upstreamOrigin };
    }
    return null;
}

function startCodex(toolDirectory, environment, directory, accountService) {
    const args = ['app-server', '--listen', 'stdio://'];
    if (accountService) {
        args.push('-c', 'chatgpt_base_url=' + JSON.stringify(accountService.origin));
    }
    const child = spawn(nativeCodex(toolDirectory), args, {
        env: environment, cwd: directory, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    child.stderr.resume();
    return codexSession(child, directory);
}

let host;
let browser;
let page;
let frame;
let session;
let login;
let registry;
let upstream;
let hostDiagnostics = '';
const nativeProject = process.env.FIRST_INSTALL_XCTEST;
let xcodeResult;
let nativeObservation;

async function startDesktopTest(environment) {
    assert.equal(process.platform, 'darwin');
    const bundle = dirname(dirname(dirname(exe)));
    const channel = join(work, 'ui-test-channel');
    await mkdir(channel);
    const launchEnvironment = {};
    for (const name of ['CODEX_HOME', 'MAGPIE_BUN', 'MAGPIE_CODEX_BILI_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
        'XDG_STATE_HOME', 'BILI_SESSIONS_DIR', 'BILI_ADVISORY_CHECK', 'ACP_AUTO_RESTART_ON_UPDATE', 'PATH',
        'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
        launchEnvironment[name] = environment[name];
    }
    const fileURL = (path) => pathToFileURL(path).href;
    await writeFile(join(nativeProject, 'desktop-run.json'), JSON.stringify({
        bundle: fileURL(bundle), channel: fileURL(channel), evidence: fileURL(evidence), environment: launchEnvironment,
    }));
    const log = createWriteStream(join(evidence, 'native-xcodebuild.log'));
    host = spawn('xcrun', ['xcodebuild', 'test', '-project', join(nativeProject, 'OfficialDesktop.xcodeproj'),
        '-scheme', 'OfficialDesktop', '-destination', 'platform=macOS', '-parallel-testing-enabled', 'NO',
        '-only-testing:OfficialDesktopUITests/MagpieDesktopUITests/testClickCompressionAndDirect',
        '-resultBundlePath', join(evidence, 'Desktop.xcresult'), '-derivedDataPath', join(nativeProject, 'build')],
    { cwd: nativeProject, stdio: ['ignore', 'pipe', 'pipe'] });
    host.stdout.pipe(log, { end: false });
    host.stderr.pipe(log, { end: false });
    xcodeResult = new Promise((resolve) => {
        host.on('error', (error) => {
            hostDiagnostics = error.message;
            resolve(-1);
        });
        host.once('close', (code) => {
            log.end();
            resolve(code ?? -1);
        });
    });
}

async function nativeStage(stage, command) {
    const channel = join(work, 'ui-test-channel');
    if (command) {
        await writeFile(join(channel, command + '.go'), '');
    }
    const content = await Promise.race([
        until('official desktop UI ' + stage, () => maybeRead(join(channel, stage + '.done')), 180_000),
        xcodeResult.then(async (code) => {
            const last = await maybeRead(join(channel, stage + '.done'));
            if (code !== 0 || last === null) {
                throw new Error('Native XCUITest exited ' + code + ' while waiting for ' + stage + '. See native-xcodebuild.log');
            }
            return last;
        }),
    ]);
    nativeObservation = content.toString('utf8');
}

async function screenshot(name) {
    if (nativeProject) {
        await access(join(evidence, name + '.png'));
        return;
    }
    await page.screenshot({ path: join(evidence, name + '.png'), timeout: 12_000 });
    const parent = await page.locator('body').ariaSnapshot({ timeout: 5000 });
    const panel = frame ? await frame.locator('body').ariaSnapshot({ timeout: 5000 }).catch(() => '') : '';
    await writeFile(join(evidence, name + '.txt'), parent + '\n\n' + panel);
}

try {
    for (const port of ports) {
        assert.equal(await occupied(port), false, 'Clean VM required, port already in use: ' + port);
    }
    assert.equal(await maybeRead(join(hostDir, 'data', 'plugins.json')), null);
    if (scenario === 'magpie') {
        await writeFile(config, preserved.join('\n') + '\n');
    } else {
        login = await syntheticChatgptLogin(join(codexHome, 'auth.json'));
    }
    const startingConfig = await snapshot(config);
    const beforeAuth = await snapshot(join(codexHome, 'auth.json'));
    const version = await cli('--version');
    assert.match(version.stdout + version.stderr, /\b0\.1\.5538\b/);
    await cli('update', 'auto', 'off');
    await record('clean-profile', { ports, config: startingConfig, magpieVersion: '0.1.5538' });
    upstream = await modelFixture();
    await cli('provider', 'add', 'FirstInstall', 'id=' + providerId, 'responses=' + upstream.origin + '/v1',
        'key=' + fixtureKey, 'models=' + upstreamModel);

    const manifest = JSON.parse(await readFile(join(unpacked, 'package.json'), 'utf8'));
    registry = await packageRegistry(archive, manifest);
    await cli('plugin', 'registry', registry.origin);
    // Adding a provider can make stock Magpie fill its own supplier table. Capture those
    // edits before the plugin is installed and verify the user's existing settings.
    const before = await snapshot(config);
    if (scenario === 'magpie') {
        const hostConfig = await readFile(config, 'utf8');
        for (const line of preserved) {
            assert.ok(hostConfig.includes(line), 'Host setup lost a user preference');
        }
        assert.ok(!hostConfig.includes(fixed), 'Plugin routing appeared before installation');
    } else {
        assert.deepEqual(before, { exists: false });
    }
    await record('official-provider-configured-before-plugin', { config: before });
    await cli('plugin', 'add', 'npm:' + manifest.name + '@' + manifest.version);
    assert.ok(registry.hits.manifest > 0 && registry.hits.archive > 0);
    const installedDir = join(hostDir, 'data', 'plugins', 'node_modules', manifest.name);
    const installed = JSON.parse(await readFile(join(installedDir, 'package.json'), 'utf8'));
    assert.deepEqual(installed, manifest);
    for (const file of installed.files) {
        assert.deepEqual(await readFile(join(installedDir, file)), await readFile(join(unpacked, file)), file);
    }
    const installedBili = join(hostDir, 'data', 'plugins', 'node_modules', 'billion-context', 'package.json');
    const dependency = JSON.parse(await readFile(installedBili, 'utf8'));
    assert.equal(dependency.version, manifest.dependencies['billion-context']);
    const fromBili = createRequire(installedBili);
    for (const name of Object.keys(dependency.dependencies ?? {})) {
        await access(fromBili.resolve(name));
    }
    assert.deepEqual(await snapshot(config), before, 'Installation changed Codex configuration');
    await record('installed-frozen-archive', { name: installed.name, version: installed.version, integrity: registry.integrity,
        bili: dependency.version, biliDependencies: Object.keys(dependency.dependencies ?? {}), config: before });

    const { chromium, webkit } = await import(pathToFileURL(join(tools, 'node_modules', 'playwright-core', 'index.mjs')));
    const windows = process.platform === 'win32';
    const debugPort = 19229;
    if (windows) {
        assert.equal(await occupied(debugPort), false);
        env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=' + debugPort;
    }
    const localNetwork = { ...env, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
        ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' };
    let enable;
    if (nativeProject) {
        await startDesktopTest(localNetwork);
        await nativeStage('01-before-enable');
    } else {
        host = spawn(exe, windows ? ['app'] : ['web', '--no-open'], {
            env: localNetwork, cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
        });
        for (const stream of [host.stdout, host.stderr]) {
            stream.on('data', (chunk) => {
                hostDiagnostics = (hostDiagnostics + chunk).slice(-4000);
            });
        }
        host.on('error', (error) => {
            hostDiagnostics = error.message;
        });
        if (windows) {
            const address = 'http://127.0.0.1:' + debugPort;
            await until('official desktop WebView2', () => jsonAt(address + '/json/version'), 90_000);
            browser = await chromium.connectOverCDP(address);
            page = await until('Magpie desktop main window with the plugin sidebar', async () => {
                for (const window of browser.contexts().flatMap((context) => context.pages())) {
                    if (await window.locator('button[data-plugin-page]').filter({ hasText: 'Codex 上下文压缩' }).count()) {
                        return window;
                    }
                }
            }, 90_000);
        } else {
            await until('official Magpie web host', () => occupied(3430));
            browser = await webkit.launch();
            page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
            await page.goto('http://127.0.0.1:3430/?k=' + key, { waitUntil: 'domcontentloaded' });
        }
        const releaseNotes = page.locator('#modal .whatsnew');
        await page.addLocatorHandler(releaseNotes, async () => {
            await releaseNotes.getByRole('button', { name: /^(Close|关闭|關閉)$/ }).click();
        });
        const menu = page.locator('button[data-plugin-page]').filter({ hasText: 'Codex 上下文压缩' });
        await menu.waitFor({ state: 'attached', timeout: 90_000 });
        await menu.click({ timeout: 20_000 });
        const iframe = page.locator('iframe.plugin-frame[title="Codex 上下文压缩"]');
        assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
        frame = iframe.contentFrame();
        await frame.locator('#route-state[data-state="available"]').waitFor({ timeout: 90_000 });
        enable = frame.getByRole('button', { name: '启用上下文压缩', exact: true });
        await until('enable button ready', () => enable.isEnabled());
    }
    assert.deepEqual(await snapshot(config), before, 'Opening the official menu changed Codex configuration');
    assert.deepEqual(await snapshot(join(codexHome, 'auth.json')), beforeAuth);
    assert.equal(await occupied(8787), false, 'Bili started before the user enabled compression');
    assert.equal(upstream.calls.length, 0);
    await screenshot('01-before-enable');
    await record('opened-menu-without-changing-config', { config: before, biliListening: false,
        hostSurface: nativeProject ? 'Magpie.app / XCUITest' : (windows ? 'Magpie desktop WebView2' : 'Magpie web in WebKit') });
    const observed = frame?.locator('#route-observed');
    const observation = () => nativeProject ? nativeObservation : observed.innerText();
    if (nativeProject) {
        await nativeStage('02-enabled-awaiting-request', 'enable');
    } else {
        await enable.click();
        await frame.locator('#route-state[data-state="compression"]').waitFor({ timeout: 90_000 });
    }
    assert.match(await observation(), /等待/);
    const activeConfig = await readFile(config, 'utf8');
    const parsed = await parsedConfig();
    requireFixedEntry(parsed);
    if (scenario === 'default') {
        assert.equal(parsed.model_provider, undefined);
        assert.equal(parsed.model_providers?.magpie, undefined);
    } else {
        for (const text of preserved) {
            assert.ok(activeConfig.includes(text), 'User preference changed: ' + text);
        }
        assert.equal(parsed.model_providers.magpie.base_url, fixed + '/v1');
        assert.equal(parsed.model_providers.magpie.wire_api, 'responses');
        assert.equal(parsed.model_providers.magpie.experimental_bearer_token, 'magpie');
    }
    const adopted = await snapshot(config);
    await screenshot('02-enabled-awaiting-request');
    await record('enabled-with-one-click', { config: adopted, openaiBaseUrl: parsed.openai_base_url,
        providerBaseUrl: parsed.model_providers?.magpie?.base_url ?? null, observed: await observation() });

    assert.deepEqual(await snapshot(join(codexHome, 'auth.json')), beforeAuth);
    const provider = login ? 'openai' : 'magpie';
    // ChatGPT's discovery requests also stay on loopback. Model traffic must use the unoverridden
    // fixed openai_base_url read from the plugin's config.toml; both PIDs have to prove that below.
    session = startCodex(tools, localNetwork, work, login);
    const firstPid = session.pid;
    const threadId = await session.start({ provider, login });
    const first = await session.turn(threadId, 'Reply with ' + upstream.marker, upstream.marker);
    await until('compressed provider request', () => upstream.calls.some((call) => call.hasMarker && !call.direct));
    const ledger = await until('billion-context Responses ledger', async () => {
        const detail = await proxyLedger(threadId);
        return detail?.requests > 0 && detail;
    });
    const firstUsage = await until('Magpie usage entry', async () => {
        const rows = await usage(threadId);
        return rows.length > 0 && rows;
    });
    if (login) {
        assert.ok(login.discovery.authenticatedChecks > 0);
        assert.ok(firstUsage.some(({ endpoint }) => endpoint === '/backend-api/codex/responses'));
    }
    if (nativeProject) {
        await nativeStage('03-compressed-request-forwarded', 'compression');
    }
    await until('visible forwarding acknowledgement', async () => /已收到.*压缩/.test(await observation()));
    await screenshot('03-compressed-request-forwarded');
    await record('compression-forwarded', { caller: 'Codex app-server', provider,
        authentication: login ? 'synthetic ChatGPT account verified by account/read' : 'Magpie local bearer',
        codexPid: firstPid, threadId, first, ledger, magpieUsage: firstUsage, upstream: upstream.calls.at(-1) });

    // Isolate the switch from both real Codex launches. Stock Magpie can refresh its
    // model catalogue when a signed page command reloads the plugin host.
    const beforeSwitch = await snapshot(config);
    const afterFirstTurn = await parsedConfig();
    const beforeSwitchBytes = await readFile(config);
    requireFixedEntry(afterFirstTurn);
    await record('codex-settings-after-first-turn', { config: beforeSwitch,
        changedKeys: Object.keys({ ...parsed, ...afterFirstTurn })
            .filter((key) => JSON.stringify(parsed[key]) !== JSON.stringify(afterFirstTurn[key])) });
    if (nativeProject) {
        await nativeStage('native-direct-selected', 'direct');
    } else {
        await frame.getByRole('button', { name: '切到 Magpie 直连', exact: true }).click();
        await frame.locator('#route-state[data-state="direct"]').waitFor({ timeout: 60_000 });
    }
    const afterSwitch = await snapshot(config);
    if (JSON.stringify(afterSwitch) !== JSON.stringify(beforeSwitch)) {
        const afterSwitchBytes = await readFile(config);
        await writeFile(join(evidence, 'direct-before-config.toml'), beforeSwitchBytes);
        await writeFile(join(evidence, 'direct-after-config.toml'), afterSwitchBytes);
        const afterDocument = await parsedConfig();
        const entries = (doc) => ({
            openai: doc.openai_base_url ?? null, magpie: doc.model_providers?.magpie?.base_url ?? null,
        });
        await record('direct-config-write-diagnostic', { before: beforeSwitch, after: afterSwitch,
            changedPaths: changedPaths(afterFirstTurn, afterDocument), routesBefore: entries(afterFirstTurn),
            routesAfter: entries(afterDocument) });
        checkStockHostEdits(beforeSwitchBytes, afterSwitchBytes);
        requireFixedEntry(afterDocument);
    }
    if (login) {
        await session.close();
        session = startCodex(tools, localNetwork, work, login);
        assert.notEqual(session.pid, firstPid);
        const resumed = await session.start({ provider, login, resumeId: threadId });
        assert.equal(resumed, threadId);
    }
    const second = await session.turn(threadId, 'Recall the previous marker and append /DIRECT', upstream.marker + '/DIRECT');
    assert.ok(upstream.calls.some((call) => call.authenticated && call.hasMarker && call.direct));
    const directUsage = await until('additional Magpie direct usage entry', async () => {
        const rows = await usage(threadId);
        return rows.length > firstUsage.length && rows;
    });
    if (login) {
        assert.ok(directUsage.slice(firstUsage.length).some(({ endpoint }) => endpoint === '/backend-api/codex/responses'));
    }
    assert.deepEqual(await proxyLedger(threadId), ledger, 'Direct request unexpectedly reached Bili');
    requireFixedEntry(await parsedConfig());
    assert.deepEqual(await snapshot(join(codexHome, 'auth.json')), beforeAuth);
    if (nativeProject) {
        await nativeStage('04-direct-request-forwarded', 'completed');
        assert.equal(await xcodeResult, 0, 'Native Magpie XCUITest failed');
    }
    await until('visible direct acknowledgement', async () => /已收到.*直连/.test(await observation()));
    await screenshot('04-direct-request-forwarded');
    await record('direct-forwarded-on-same-thread', { provider, firstCodexPid: firstPid, directCodexPid: session.pid,
        reopened: Boolean(login), threadId, second, magpieUsage: directUsage, ledger,
        upstream: upstream.calls.at(-1), observed: await observation() });
} catch (error) {
    if (page) {
        await screenshot('failure').catch(() => {});
    }
    await record('failed', { message: error.message.replaceAll(key, '[redacted]'),
        host: hostDiagnostics.replaceAll(key, '[redacted]') });
    process.exitCode = 1;
} finally {
    await session?.close();
    await browser?.close().catch(() => {});
    host?.kill();
    await upstream?.close();
    await registry?.close();
    await login?.close();
}
