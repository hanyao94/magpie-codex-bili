import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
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
const firstId = '00000000-0000-0000-0000-000000000001';
const secondId = '00000000-0000-0000-0000-000000000002';
const firstAlias = 'first-inherited';
const secondAlias = 'second-inherited';
const firstTitle = '物流面板 <img src=x>';
const secondTitle = '收货流程核对';
const firstLastSeen = '2026-12-01T10:03:00.000Z';
const initialSecondLastSeen = '2026-12-01T10:02:00.000Z';
const updatedSecondLastSeen = '2026-12-01T10:04:00.000Z';
const syntheticLog = join(probeRoot, 'synthetic-proxy.log');
const versionArchive = join(syntheticLog + '.archive', '20261201T100000000-10-1');
const indexFile = join(codex, 'session_index.jsonl');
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
const upstreamReads = [];
let service;
let pulse;
let pendingAnnouncement;
let port = Number(process.env.MAGPIE_PROBE_PORT ?? 3488);
let foldCount = 4;
let secondLastSeen = initialSecondLastSeen;
let additionalSessions = [];
let statisticsUnavailable = false;
let forwardingMode = 'healthy';
let biliHealthy = true;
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

function socketLine(recordId, originalId, outerId, level, message) {
    const record = recordId === null ? '' : ' [sess=' + recordId + ']';
    return '2026-12-01T10:00:00.000 [' + level + ']' + record + ' [v=0.1.218]'
        + ' [codex-responses-ws] [conn=' + outerId + '] [session="' + originalId + '"] ' + message + '\n';
}

function routeLine(recordId, originalId, outerId = 1) {
    return socketLine(recordId, originalId, outerId, 'info', 'upstream send mode=full bytes=100');
}

function completedRoute(recordId, originalId, outerId, inputTokens) {
    const request = { connection: 1, send: 1 };
    const sent = JSON.stringify({ ...request, phase: 'send', mode: 'full' });
    const terminal = JSON.stringify({
        ...request,
        phase: 'terminal',
        event: 'response.completed',
        usage_present: true,
        input_tokens_present: true,
        input_tokens: inputTokens,
        output_tokens_present: true,
        output_tokens: 0,
    });
    return [
        socketLine(null, originalId, outerId, 'info', 'Responses socket connected (ACP request pipeline)'),
        socketLine(recordId, originalId, outerId, 'debug', 'upstream connected phase=handshake'),
        routeLine(recordId, originalId, outerId),
        socketLine(recordId, originalId, outerId, 'debug', 'upstream cache-diagnostic ' + sent),
        socketLine(recordId, originalId, outerId, 'debug', 'upstream cache-diagnostic ' + terminal),
    ].join('');
}

function checkChats(chats, firstFolds, latestSecond, hasConflict) {
    assert.equal(chats.length, 2);

    const first = chats[latestSecond ? 1 : 0];
    const second = chats[latestSecond ? 0 : 1];
    assert.deepEqual(first, {
        node: first.node,
        title: firstTitle,
        titleElements: 0,
        lastSeen: firstLastSeen,
        folds: String(firstFolds),
        tokensSaved: '125 tokens',
        netSaved: '少用 140 tokens',
        savedUsd: '少花约 0.12 美元',
        status: 'included',
        ledgerNote: '计入汇总',
    });
    assert.deepEqual(second, {
        node: second.node,
        title: secondTitle,
        titleElements: 0,
        lastSeen: latestSecond ? updatedSecondLastSeen : initialSecondLastSeen,
        folds: '12',
        tokensSaved: '500 tokens',
        netSaved: '多用 275 tokens',
        savedUsd: '多花约 0.05 美元',
        status: hasConflict ? 'unverified_same_id' : 'included',
        ledgerNote: hasConflict ? '同 ID 代理账本原值，归属待核实，未计入汇总。' : '计入汇总',
    });
}

function checkTwoChatSummary(panel, firstFolds, hasConflict) {
    const count = hasConflict ? 1 : 2;
    const coverage = count + ' / ' + count;
    assert.deepEqual(panel.savings, {
        headings: ['汇总', '聊天明细', '当前线路', '折叠提醒阈值'],
        inclusion: '计入 ' + count + ' / 2 条聊天',
        folds: String(firstFolds + (hasConflict ? 0 : 12)),
        history: hasConflict ? '125' : '625',
        historyExact: hasConflict ? '125 tokens' : '625 tokens',
        historyCoverage: coverage + ' 条有历史量',
        net: hasConflict ? '140' : '135',
        netExact: hasConflict ? '140 tokens' : '-135 tokens',
        netLabel: hasConflict ? '多轮估算少用' : '多轮估算多用',
        usd: hasConflict ? '约 0.12' : '约 0.07',
        usdExact: hasConflict ? '0.12 美元' : '0.07 美元',
        usdLabel: '按 API 单价估算少花',
        usdCoverage: coverage + ' 条有金额',
        usdBilling: '订阅账单另算。',
        gross: hasConflict ? '200' : '300',
        repay: hasConflict ? '50' : '400',
        summary: hasConflict ? '10' : '35',
    });
    assert.equal(panel.chats.filter(({ status }) => status === 'included').length, count);
}

async function fakeFetch(address, options) {
    const url = String(address);
    assert.equal(options?.method ?? 'GET', 'GET', 'unexpected write to simulated upstream');
    if (url === 'http://127.0.0.1:8787/__bili/config') {
        upstreamReads.push('threshold');
        return Response.json({ compress: { nudgeGrowthTokens: threshold } });
    }

    if (url === 'http://127.0.0.1:8787/__bili/sessions') {
        upstreamReads.push('savings');
        if (statisticsUnavailable) {
            return new Response(null, { status: 503 });
        }

        const first = {
            id: firstId,
            clientHint: 'Codex Desktop/0.171',
            hasLedger: true,
            grossSaved: 200,
            repayCost: 50,
            summaryCost: 10,
            netSaved: 140,
            tokensSaved: 125,
            savedUsd: 0.12,
            foldCount,
            lastSeen: '2026-12-01T10:01:00.000Z',
            title: 'Must not render a proxy title',
        };
        const second = {
            ...first,
            id: secondId,
            grossSaved: 100,
            repayCost: 350,
            summaryCost: 25,
            netSaved: -275,
            tokensSaved: 500,
            savedUsd: -0.05,
            foldCount: 12,
        };
        return Response.json({ sessions: [
            first,
            second,
            { ...first, id: firstAlias, lastSeen: firstLastSeen, foldCount: 99 },
            { ...second, id: secondAlias, lastSeen: secondLastSeen, foldCount: 88 },
            { ...first, id: 'cli-record', clientHint: 'Codex CLI/0.171', foldCount: 66 },
            ...additionalSessions,
        ] });
    }

    if (url === 'http://127.0.0.1:8787/__bili/health') {
        return Response.json({ ok: biliHealthy });
    }

    if (url === 'http://127.0.0.1:3425/') {
        return Response.json({ name: 'magpie' });
    }

    if (url === 'http://127.0.0.1:8787/bili/http://127.0.0.1:3425/') {
        upstreamReads.push('forwarding-start');
        try {
            if (forwardingMode === 'timeout-once') {
                forwardingMode = 'healthy';
                await wait(3_000, undefined, { signal: options.signal });
            } else if (forwardingMode === 'timeout-offline-once') {
                forwardingMode = 'offline';
                await wait(3_000, undefined, { signal: options.signal });
            } else if (forwardingMode === 'offline') {
                return new Response(null, { status: 503 });
            }

            return Response.json({ name: 'magpie' });
        } finally {
            upstreamReads.push('forwarding-end');
        }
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
        env: { LOCALAPPDATA: localData, CODEX_HOME: codex, ACP_LOG_FILE: syntheticLog },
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
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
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
    return page;
}

async function exerciseManyChats(page, originalIndex) {
    const titles = new Map();
    for (let sequence = 3; sequence <= 35; sequence += 1) {
        const id = '00000000-0000-0000-0000-ab' + String(sequence).padStart(10, '0');
        const title = sequence === 33 || sequence === 34 ? '同名核对' : '批次核对 ' + sequence;
        titles.set(id, title);
        const entry = {
            id,
            clientHint: 'Codex Desktop/0.171',
            lastSeen: Date.parse('2026-12-01T09:00:00Z') - sequence * 60_000,
        };
        if (sequence === 4) {
            additionalSessions.push({ ...entry, blocks: 0 });
            continue;
        }

        const count = sequence === 3 ? 0 : 1;
        const amount = sequence === 5 ? 0.001 : sequence === 6 ? -0.001 : 0;
        additionalSessions.push({
            ...entry,
            hasLedger: true,
            foldCount: count,
            grossSaved: count * 100,
            netSaved: count * 100,
            repayCost: 0,
            summaryCost: 0,
            tokensSaved: sequence === 7 ? undefined : count * 100,
            savedUsd: sequence === 8 ? undefined : amount,
        });
    }

    const localIndex = Array.from(titles, ([id, title]) => JSON.stringify({ id, thread_name: title }));
    await writeFile(indexFile, [originalIndex, ...localIndex].join('\n'));
    await appendFile(syntheticLog, Array.from(titles.keys(), (id) => routeLine(id, id)).join(''));

    const frame = page.frameLocator('iframe');
    const rows = frame.locator('#chat-list > li');
    const next = frame.locator('#chat-next');
    const search = frame.getByRole('searchbox', { name: '搜索聊天标题或 ID' });
    const rawIds = () => rows.locator('.chat-title').evaluateAll((elements) => elements.map((element) => element.title));
    const named = (name) => rows.filter({ has: frame.getByRole('heading', { name, exact: true }) });
    const metricIds = [
        'stats-inclusion', 'stats-folds', 'stats-context', 'stats-context-note', 'stats-net', 'stats-usd',
        'stats-usd-note', 'stats-gross', 'stats-repay', 'stats-summary',
    ];
    const totals = () => Promise.all(metricIds.map((id) => frame.locator('#' + id).textContent()));
    const units = () => Promise.all(['folds', 'context', 'net', 'usd'].map(async (metric) => {
        const unit = frame.locator('#stats-' + metric + '-unit');
        return await unit.isVisible() ? await unit.textContent() : null;
    }));
    const indexNote = frame.locator('#stats-index-note');
    const targetId = additionalSessions.at(-1).id;

    async function refresh() {
        const result = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/savings'
            && response.request().method() === 'GET', { timeout: 12_000 });
        await frame.getByRole('button', { name: '刷新' }).click();
        assert.equal((await result).status(), 200);
        await frame.locator('#refresh:enabled').waitFor({ state: 'visible' });
    }

    await refresh();
    await frame.getByText('共 35 条', { exact: true }).waitFor();
    const allTotals = await totals();
    assert.deepEqual(allTotals, [
        '计入 33 / 35 条聊天', '38', '3,125', '32 / 33 条有历史量', '3,240', '约 0.12',
        '32 / 33 条有金额', '3,300', '50', '10',
    ]);
    assert.equal(await rows.count(), 10);
    assert.equal(await frame.locator('#chat-previous').isDisabled(), true);
    assert.equal(await named('批次核对 3').locator('.chat-folds').textContent(), '0');
    assert.equal(await named('批次核对 3').locator('.chat-net').textContent(), '0 tokens');
    assert.equal(await named('批次核对 3').locator('.chat-context').textContent(), '0 tokens');
    assert.equal(await named('批次核对 3').locator('.chat-usd').textContent(), '0.00 美元');
    assert.equal(await named('批次核对 4').locator('.chat-folds-label').textContent(), '当前保留的折叠块');
    assert.equal(await named('批次核对 4').locator('.chat-folds').textContent(), '0');
    assert.equal(await named('批次核对 4').locator('.chat-net').textContent(), '—');
    assert.match(await named('批次核对 4').locator('.chat-request').textContent(), /最近经代理的请求/);
    assert.match(await named('批次核对 4').locator('.chat-ledger-note').textContent(), /已观察到代理请求.*暂未计入汇总/);
    assert.equal(await named('批次核对 5').locator('.chat-usd').textContent(), '少花不到 0.01 美元');
    assert.equal(await named('批次核对 6').locator('.chat-usd').textContent(), '多花不到 0.01 美元');
    assert.equal(await named('批次核对 7').locator('.chat-context').textContent(), '—');
    assert.equal(await named('批次核对 7').locator('.chat-ledger-note').textContent(), '计入汇总');
    assert.equal(await named('批次核对 8').locator('.chat-usd').textContent(), '—');
    assert.equal(await named('批次核对 8').locator('.chat-ledger-note').textContent(), '计入汇总');

    const discovered = await rawIds();
    for (let pageNumber = 2; pageNumber <= 4; pageNumber += 1) {
        await next.click();
        const ids = await rawIds();
        assert.equal(ids.length, pageNumber === 4 ? 5 : 10);
        assert.deepEqual(await totals(), allTotals);
        discovered.push(...ids);
    }

    assert.deepEqual(discovered, [secondId, firstId, ...titles.keys()]);
    assert.equal(await next.isDisabled(), true);
    await refresh();
    assert.equal(await frame.locator('#chat-page').textContent(), '第 4 / 4 页');
    await frame.locator('#chat-previous').click();
    assert.deepEqual(await rawIds(), discovered.slice(20, 30));

    await search.fill('批次核对');
    await frame.getByText('匹配 31 条 · 共 35 条', { exact: true }).waitFor();
    assert.equal(await frame.locator('#chat-page').textContent(), '第 1 / 4 页');
    await search.fill('批次核对 35');
    assert.deepEqual(await rawIds(), [targetId]);
    await refresh();
    assert.equal(await search.inputValue(), '批次核对 35');
    assert.deepEqual(await rawIds(), [targetId]);
    await search.fill('同名核对');
    assert.equal(await rows.count(), 2);
    assert.equal(new Set(await rows.locator('.chat-title').allTextContents()).size, 2);
    await search.fill(targetId.toUpperCase());
    assert.deepEqual(await rawIds(), [targetId]);
    await search.fill('没有这个聊天');
    await frame.getByText('没有匹配的聊天。', { exact: true }).waitFor();
    assert.equal(await rows.count(), 0);
    assert.deepEqual(await totals(), allTotals);
    await search.fill('');
    assert.equal(await rows.count(), 10);

    await next.click();
    await writeFile(indexFile, originalIndex);
    await refresh();
    await frame.getByText('共 2 条', { exact: true }).waitFor();
    assert.deepEqual(await rawIds(), [secondId, firstId]);
    assert.equal(await search.isVisible(), false);
    assert.deepEqual(await totals(), [
        '计入 1 / 2 条聊天', '7', '125', '1 / 1 条有历史量', '140', '约 0.12',
        '1 / 1 条有金额', '200', '50', '10',
    ]);
    const estimates = frame.getByText('估算明细与覆盖范围', { exact: true });
    assert.equal(await frame.locator('#stats-coverage-note').isVisible(), false);
    await estimates.click();
    assert.equal(await frame.locator('#stats-coverage-note').isVisible(), true);
    assert.match(await frame.locator('#stats-coverage-note').textContent(), /33 个聊天未匹配本机索引，未计入/);
    await estimates.click();

    await rm(indexFile);
    await refresh();
    await frame.getByText('共 35 条', { exact: true }).waitFor();
    const fallbackTitles = await rows.locator('.chat-title').allTextContents();
    assert.equal(new Set(fallbackTitles).size, 10);
    assert.ok(fallbackTitles.every((title) => title.startsWith('聊天 00000000…')));
    assert.deepEqual(await totals(), allTotals);
    assert.equal(await indexNote.isVisible(), true);
    assert.match(await indexNote.textContent(), /本机索引暂不可用/);

    const [zeroId, incompleteId] = titles.keys();
    await writeFile(indexFile, localIndex[0]);
    await refresh();
    assert.deepEqual(await rawIds(), [zeroId]);
    assert.equal(await indexNote.isVisible(), false);
    assert.deepEqual(await totals(), [
        '计入 1 / 1 条聊天', '0', '0', '1 / 1 条有历史量', '0', '0.00',
        '1 / 1 条有金额', '0', '0', '0',
    ]);
    assert.deepEqual(await units(), ['次', 'tokens', 'tokens', '美元']);
    assert.equal(await frame.locator('#stats-estimate-label').innerText(), '多轮净节省估算');
    assert.equal(await frame.locator('#stats-usd-label').innerText(), '按 API 单价折算');
    assert.equal(await rows.locator('.chat-ledger-note').getAttribute('data-state'), 'included');
    assert.equal(await rows.locator('.chat-ledger-note').innerText(), '计入汇总');

    await writeFile(indexFile, localIndex[1]);
    await refresh();
    assert.deepEqual(await rawIds(), [incompleteId]);
    assert.deepEqual(await totals(), [
        '计入 0 / 1 条聊天', '—', '—', '', '—', '—', '', '—', '—', '—',
    ]);
    assert.deepEqual(await units(), [null, null, null, null]);
    assert.equal(await rows.locator('.chat-ledger-note').getAttribute('data-state'), 'incomplete_ledger');
    assert.match(await rows.locator('.chat-ledger-note').innerText(), /已观察到代理请求.*暂未计入汇总/);
    assert.equal(await frame.locator('#stats-usd-billing-note').innerText(), '订阅账单另算。');
    console.log('recorded zeros show neutral labels and units, while missing summary fields hide units');

    await writeFile(indexFile, originalIndex);
    await refresh();

    await page.setViewportSize({ width: 375, height: 700 });
    const narrow = await frame.locator('.summary-stats').evaluate((grid) => {
        const inclusion = document.getElementById('stats-inclusion').getBoundingClientRect();
        return {
            columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
            withinWidth: document.documentElement.scrollWidth <= window.innerWidth,
            inclusionVisible: inclusion.top >= 0 && inclusion.bottom <= window.innerHeight,
        };
    });
    assert.deepEqual(narrow, { columns: 2, withinWidth: true, inclusionVisible: true });
    await page.setViewportSize({ width: 1100, height: 900 });
    console.log('35-chat totals, pagination, search, missing and zero fields, short IDs and narrow layout passed');
}

async function exerciseRouteStatus(page) {
    const frame = page.frameLocator('iframe');
    const refresh = frame.getByRole('button', { name: '刷新', exact: true });
    const connect = frame.locator('#connect');
    const feedback = frame.locator('#feedback');
    const restartReceipt = '配置已更新。退出并重新打开 Codex 后生效。';
    const configFile = join(codex, 'config.toml');
    const chainState = (state) => frame.locator(`#chain-health[data-state="${state}"]`);
    const healthy = chainState('healthy');
    const checking = chainState('checking');
    const unavailable = chainState('unavailable');

    assert.equal(await connect.textContent(), '接入上下文压缩');
    const start = upstreamReads.length;
    forwardingMode = 'timeout-once';
    await refresh.click();
    await checking.waitFor({ timeout: 7_000 });
    assert.equal(await checking.textContent(), '复查中');
    assert.equal(await connect.isDisabled(), true);
    await healthy.waitFor({ timeout: 7_000 });
    const reads = upstreamReads.slice(start);
    assert.deepEqual(reads.slice(0, 2), ['forwarding-start', 'forwarding-end']);
    assert.deepEqual(reads.slice(2, 4).sort(), ['savings', 'threshold']);
    assert.deepEqual(reads.slice(4), ['forwarding-start', 'forwarding-end']);
    assert.deepEqual(apiPosts, []);
    assert.deepEqual(await readFile(configFile), config);
    console.log('a single forwarding timeout rechecks without another statistics read or write');

    forwardingMode = 'offline';
    await connect.click();
    await checking.waitFor({ timeout: 7_000 });
    assert.match(await feedback.textContent(), /本次接入的转发检查未通过/);
    assert.deepEqual(await readFile(configFile), config);
    assert.deepEqual(apiPosts, ['/api/connect']);
    forwardingMode = 'healthy';
    await frame.locator('#connect:enabled').waitFor({ timeout: 7_000 });
    assert.deepEqual(apiPosts, ['/api/connect'], 'recovery must not replay the failed write');

    await connect.click();
    await frame.getByRole('button', { name: '已接入上下文压缩', exact: true }).waitFor();
    assert.equal(await connect.isDisabled(), true);
    assert.equal(await feedback.textContent(), restartReceipt);
    const prefix = 'http://127.0.0.1:8787/bili/';
    const connected = Buffer.from(config.toString().replaceAll('http://127.0.0.1:3425/', prefix + 'http://127.0.0.1:3425/'));
    assert.deepEqual(await readFile(configFile), connected);
    assert.deepEqual(apiPosts, ['/api/connect', '/api/connect']);

    const outageReadStart = upstreamReads.length;
    forwardingMode = 'offline';
    await checking.waitFor({ timeout: 24_000 });
    await unavailable.waitFor({ timeout: 7_000 });
    assert.equal(await unavailable.textContent(), '不可用');
    assert.equal(await frame.locator('#bili-health').textContent(), '正常');
    assert.equal(await frame.locator('#magpie-health').textContent(), '正常');
    assert.equal(await feedback.textContent(), restartReceipt);
    assert.ok(upstreamReads.slice(outageReadStart).every((event) => event.startsWith('forwarding-')));
    assert.deepEqual(apiPosts, ['/api/connect', '/api/connect']);

    await frame.getByRole('button', { name: '恢复 Magpie 直连', exact: true }).click();
    forwardingMode = 'timeout-offline-once';
    await page.waitForRequest((request) => request.method() === 'GET'
        && new URL(request.url()).pathname === '/api/status', { timeout: 7_000 });
    const confirm = frame.getByRole('button', { name: '确认切换直连', exact: true });
    assert.equal(await confirm.isEnabled(), true, 'an in-flight health check must not lock the dialog');
    await confirm.click();
    await frame.locator('#route-state[data-state="direct"]').waitFor();
    assert.deepEqual(await readFile(configFile), config);
    assert.deepEqual(apiPosts, ['/api/connect', '/api/connect', '/api/disconnect']);

    biliHealthy = false;
    forwardingMode = 'healthy';
    await healthy.waitFor({ timeout: 7_000 });
    assert.equal(await frame.locator('#bili-health').textContent(), '不可用');
    assert.equal(await connect.isDisabled(), true, 'forwarding alone must not enable the connect write');
    biliHealthy = true;
    await frame.locator('#connect:enabled').waitFor({ timeout: 7_000 });
    assert.equal(await connect.textContent(), '接入上下文压缩');
    assert.equal(await feedback.textContent(), restartReceipt);
    assert.deepEqual(apiPosts, ['/api/connect', '/api/connect', '/api/disconnect']);
    console.log('automatic outage detection, unlocked fallback, read-only recovery and action receipts passed');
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
    const index = [
        JSON.stringify({ id: firstId, thread_name: '旧标题' }),
        '{损坏行',
        JSON.stringify({ id: firstId, thread_name: firstTitle }),
        JSON.stringify({ id: secondId, thread_name: secondTitle }),
    ].join('\n');
    await writeFile(indexFile, index);
    await mkdir(versionArchive, { recursive: true });
    await writeFile(syntheticLog, completedRoute(firstId, firstId, 1, 45)
        + routeLine(firstAlias, firstId) + completedRoute(secondId, firstId, 2, 0));
    await writeFile(join(versionArchive, 'synthetic-proxy.log'),
        completedRoute(secondId, secondId, 1, 79) + routeLine(secondAlias, secondId));

    const { startRouteService } = await import(pathToFileURL(join(plugin, 'service.mjs')).href);
    const dataDirectory = isMac ? join(fakeUser, 'Library', 'Application Support') : localData;
    const pageSecret = await loadIsolatedPageSecret(dataDirectory);
    await startFixture(startRouteService, pageSecret);
    if (port !== 3488) {
        const boot = join(plugin, 'page', 'boot.js');
        await writeFile(boot, (await readFile(boot, 'utf8')).replaceAll('3488', String(port)));
        console.log('launcher port rewritten only in the temporary test copy');
    }

    let windowsPage;
    if (isMac) {
        runNative();
    } else {
        windowsPage = await runWindows();
    }

    const initial = await waitFor('initial panel includes both indexed chats after a zero-usage crossing', (value) =>
        value.kind === 'panel' && value.route === 'direct' && value.savings?.folds === '16'
        && value.savings.net === '135' && value.threshold?.includes('50,000')
        && value.draft === '73000' && value.savingDisabled === false);
    checkChats(initial.chats, 4, false, false);
    checkTwoChatSummary(initial, 4, false);
    assert.equal(new URLSearchParams(new URL(initial.url).hash.slice(1)).get('launch'), launch);

    await stopFixture();
    const offline = await waitFor('offline panel retains both chats and the draft', (value) =>
        value.kind === 'panel' && value.documentId === initial.documentId && value.connection?.includes('自动重连')
        && value.savings?.folds === '16' && value.draft === '73000' && value.savingDisabled === true);
    assert.deepEqual(offline.chats, initial.chats);
    assert.deepEqual(offline.savings, initial.savings);

    foldCount = 7;
    secondLastSeen = updatedSecondLastSeen;
    threshold = 60_000;
    statisticsUnavailable = true;
    await startFixture(startRouteService, pageSecret);
    const failed = await waitFor('failed statistics GET retains both chats', (value) =>
        value.kind === 'panel' && value.documentId === initial.documentId
        && value.savingsStatus?.includes('统计刷新失败') && value.threshold?.includes('60,000'));
    assert.deepEqual(failed.chats, initial.chats);
    assert.deepEqual(failed.savings, initial.savings);

    statisticsUnavailable = false;
    const refreshed = await waitFor('statistics recovery reorders the two existing rows', (value) =>
        value.kind === 'panel' && value.documentId === initial.documentId && value.route === 'direct'
        && value.savings?.folds === '19' && value.threshold?.includes('60,000')
        && value.draft === '73000' && value.savingsStatus === '' && value.savingDisabled === false);
    checkChats(refreshed.chats, 7, true, false);
    checkTwoChatSummary(refreshed, 7, false);
    assert.deepEqual(refreshed.chats.map(({ node }) => node), initial.chats.map(({ node }) => node).reverse());

    await stopFixture();
    await waitFor('long outage goes back to the original native launcher', (value) => value.kind === 'launcher'
        && value.documentId > initial.documentId && value.url === launch && value.startup, 30_000);

    await appendFile(syntheticLog, routeLine(secondId, firstId));
    await startFixture(startRouteService, pageSecret);
    const reopened = await waitFor('reopened panel labels conflicting values and excludes them from totals', (value) =>
        value.kind === 'panel' && value.documentId > initial.documentId && value.route === 'direct'
        && value.savings?.folds === '7' && value.savings.net === '140'
        && value.threshold?.includes('60,000') && value.draft === '60000');
    checkChats(reopened.chats, 7, true, true);
    checkTwoChatSummary(reopened, 7, true);
    assert.equal(new URLSearchParams(new URL(reopened.url).hash.slice(1)).get('launch'), launch);
    if (windowsPage) {
        await exerciseManyChats(windowsPage, index);
    }

    assert.deepEqual(apiPosts, [], 'the loopback service must not receive a POST');
    const browserPosts = messages.filter((value) => value.kind === 'fetch-post');
    assert.deepEqual(browserPosts, [], 'the browser must not attempt a fetch POST');
    assert.deepEqual(await readFile(join(codex, 'config.toml')), config);
    assert.equal(await readFile(indexFile, 'utf8'), index);
    const artifacts = await readdir(join(dataDirectory, 'CodexBiliMagpieRoute'));
    assert.deepEqual(artifacts, ['panel-signing.key']);
    console.log('read-only recovery passed: zero POST, original Codex bytes, only a signing key');

    if (windowsPage) {
        await exerciseRouteStatus(windowsPage);
    }
} finally {
    try {
        await closeBrowser?.();
    } finally {
        await stopFixture();
        await rm(probeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}
