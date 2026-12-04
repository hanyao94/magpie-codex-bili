import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const repository = fileURLToPath(new URL('../', import.meta.url));
const packageDirectory = process.env.MAGPIE_PROBE_PACKAGE_DIR || repository;
const observer = fileURLToPath(new URL('./observe-panel.js', import.meta.url));
const mockBridge = fileURLToPath(new URL('./bridge-fixture.js', import.meta.url));
const isMac = process.platform === 'darwin';
const windowOrigin = isMac ? 'wails://localhost' : 'http://wails.localhost';
let windowPath = '/_magpie/plugin/0123456789abcdef0123456789abcdef/';
let entryFile;
let launch;
const probeRoot = await mkdtemp(join(tmpdir(), 'magpie-desktop-probe-'));
const plugin = join(probeRoot, 'plugin');
const fakeUser = join(probeRoot, 'user');
const localData = join(fakeUser, 'local');
const codex = join(fakeUser, '.codex');
const runtime = join(plugin, 'ui', '.runtime');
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
    'openai_base_url = "http://127.0.0.1:3489/magpie/backend-api/codex" # preserve bytes',
    '',
    '[model_providers.magpie]',
    'base_url = "http://127.0.0.1:3489/magpie/v1"',
    '',
].join('\r\n'));
const commandDirectory = join(probeRoot, 'commands');
const apiPosts = [];
const bridgeWrites = [];
const messages = [];
let fixtureOptions = { retained: 'existing' };
let loseNextReply = false;
let failNextCompression = false;
let nativePanel;
let createController;
let fixedState;
let startNativePanel;
let stopOptions;
let foldCount = 4;
let secondLastSeen = initialSecondLastSeen;
let additionalSessions = [];
let statisticsUnavailable = false;
let forwardingMode = 'healthy';
let biliHealthy = true;
let magpieHealthy = true;
let threshold = 50_000;
let closeBrowser;
let nativeWindow;

function report(message) {
    if (message.startsWith('route-probe:')) {
        messages.push(JSON.parse(message.slice('route-probe:'.length)));
    } else if (!message.startsWith('native asset ')) {
        console.log(message);
    }
}

async function waitFor(label, predicate, timeout = 20_000, after = 0) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const match = messages.slice(after).find(predicate);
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
    if (url === 'http://127.0.0.1:3425/__magpie/codex-bili') {
        return new Response(null, { status: 404 }); // official Magpie 0.1.5538
    }
    if (url === 'http://127.0.0.1:8787/__bili/config' && options?.method === 'PUT') {
        const body = JSON.parse(options.body);
        const update = JSON.parse(body.file);
        assert.equal(update.existingSetting, true);
        threshold = update.compress.nudgeGrowthTokens;
        return Response.json({ ok: true });
    }
    assert.equal(options?.method ?? 'GET', 'GET', 'unexpected write to simulated upstream');
    if (url === 'http://127.0.0.1:8787/__bili/config') {
        const compress = { nudgeGrowthTokens: threshold };
        return Response.json({ compress, raw: JSON.stringify({ compress, existingSetting: true }) });
    }
    if (url === 'http://127.0.0.1:8787/__bili/sessions') {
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
        return Response.json({ ok: biliHealthy, version: '0.1.218', pid: 25,
            instanceId: 'ba7f9ec5-d70b-441d-ad80-e1b97df28b10' });
    }

    if (url === 'http://127.0.0.1:3425/') {
        return magpieHealthy ? Response.json({ name: 'magpie' }) : new Response(null, { status: 503 });
    }

    if (url === 'http://127.0.0.1:8787/bili/http://127.0.0.1:3425/') {
        if (forwardingMode !== 'healthy' || !magpieHealthy) {
            return new Response(null, { status: 503 });
        }
        return Response.json({ name: 'magpie' });
    }
    assert.fail('unexpected fetch in isolated proxy fixture ' + url);
}

async function startFixture() {
    const controller = await createController();
    nativePanel = await startNativePanel({
        directory: runtime,
        stateDirectory: commandDirectory,
        optionsFile: null,
        options: fixtureOptions,
        request: (path, method, body, generation) => {
            if (method === 'POST') {
                apiPosts.push(path);
                if (path === '/api/connect' && failNextCompression) {
                    failNextCompression = false;
                    forwardingMode = 'offline';
                }
            }
            return controller.request(path, method, body, generation);
        },
    });
    return nativePanel.instance;
}

async function stopFixture() {
    const old = nativePanel;
    nativePanel = undefined;
    await old?.close();
}

async function serveOptions(request, response) {
    if (request.method === 'GET') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(fixtureOptions));
        return;
    }
    assert.equal(request.method, 'POST');
    let body = '';
    for await (const chunk of request) {
        body += chunk.toString();
        assert.ok(body.length < 4096);
    }
    const next = JSON.parse(body);
    assert.equal(next.retained, 'existing', 'the panel must preserve unrelated plugin options');
    assert.match(next.panelCommand?.id ?? '', /^[0-9a-f]{32}$/);
    bridgeWrites.push(next.panelCommand.path);
    fixtureOptions = next;
    void nativePanel?.accept(next).catch((error) => console.error('fixture delivery failed:', error.message));
    if (loseNextReply) {
        loseNextReply = false;
        response.writeHead(503).end(); // delivery succeeded but the bridge lost its reply
        return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(next));
}

async function listen(server) {
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return server.address().port;
}

async function closeServer(server) {
    await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
    });
}

async function runWindows() {
    const modulePath = process.env.MAGPIE_PLAYWRIGHT_MODULE
        || join(repository, 'node_modules', 'playwright-core', 'index.mjs');
    const { chromium } = await import(pathToFileURL(modulePath).href);
    const extensions = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
    const source = windowOrigin + windowPath;
    const policy = [
        'sandbox allow-scripts',
        "default-src 'none'",
        'script-src ' + source,
        'style-src ' + source + " 'unsafe-inline'",
        'img-src ' + source + ' data:',
        'font-src ' + source,
        'media-src ' + source,
        "connect-src 'none'",
        "frame-src 'none'",
        "worker-src 'none'",
        "object-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
        "frame-ancestors 'self'",
    ].join('; ');

    async function serveWindow(request, response) {
        if (request.headers.host !== 'wails.localhost') {
            response.writeHead(403).end();
            return;
        }
        response.setHeader('Cache-Control', 'no-store');
        const path = new URL(request.url, windowOrigin).pathname;
        if (path === '/_probe/options') {
            await serveOptions(request, response);
            return;
        }
        if (request.method !== 'GET') {
            response.writeHead(405).end();
            return;
        }
        if (path === '/') {
            const frame = '<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" allow=""'
                + ' src="' + launch + '" style="width:100%;height:95vh;border:0"></iframe>';
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
                .end('<!doctype html><meta charset="utf-8"><script src="/_probe/host.js"></script>' + frame);
            return;
        }
        if (path === '/_probe/host.js') {
            response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(await readFile(mockBridge));
            return;
        }
        const file = path.slice(windowPath.length);
        const allowed = [entryFile, 'native-page.js', 'metrics.js', 'app.js', 'style.css',
            '_magpie/bridge.js', '.runtime/panel-state.js'];
        if (!path.startsWith(windowPath) || !allowed.includes(file)) {
            response.writeHead(404).end();
            return;
        }
        const mime = extensions[file.split('.').at(-1)] + '; charset=utf-8';
        const body = await readFile(file === '_magpie/bridge.js' ? mockBridge : join(plugin, 'ui', file));
        response.writeHead(200, { 'Content-Type': mime, 'Content-Security-Policy': policy }).end(body);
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
    const shellPort = await listen(shell);
    closeBrowser = () => closeServer(shell);
    const browser = await chromium.launch({
        channel: 'msedge',
        args: ['--no-proxy-server', '--host-resolver-rules=MAP wails.localhost 127.0.0.1:' + shellPort],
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
    page.on('console', (event) => {
        if (event.text().startsWith('route-probe:')) {
            report(event.text());
        }
    });
    page.on('pageerror', (error) => console.error(error));
    page.on('request', (request) => {
        if (!request.url().startsWith(windowOrigin + '/')) {
            messages.push({ kind: 'external-request' });
        }
    });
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
        await nativePanel.refresh('savings', true);
        const ready = page.waitForResponse((response) =>
            new URL(response.url()).pathname === windowPath + '.runtime/panel-state.js');
        await frame.getByRole('button', { name: '刷新', exact: true }).click();
        assert.equal((await ready).status(), 200);
        await frame.locator('body').evaluate(() => new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve))));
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

async function clickControl(page, id) {
    if (page) {
        await page.frameLocator('iframe').locator('#' + id).click({ timeout: 9000 });
        return;
    }
    nativeWindow.stdin.write(id + '\n');
}

async function exerciseRouteStatus(page) {
    const count = messages.length;
    forwardingMode = 'offline';
    await nativePanel.refresh('status', true);
    await clickControl(page, 'refresh');
    await waitFor('first isolated forwarding failure is marked for recheck',
        (sample) => sample.chain === '复查中' && sample.connectDisabled, 12000, count);
    await waitFor('repeat forwarding failure keeps a healthy agent and proxy visible',
        (sample) => sample.chain === '不可用' && sample.bili === '正常' && sample.magpie === '正常'
            && sample.connectDisabled, 18000, count);
    assert.deepEqual(bridgeWrites, []);
    forwardingMode = 'healthy';
    await nativePanel.refresh('status', true);
    await clickControl(page, 'refresh');
    await waitFor('a recovered data path enables compression without writing',
        (sample) => sample.chain === '正常' && !sample.connectDisabled, 12000, count);

    let after = messages.length;
    failNextCompression = true;
    await clickControl(page, 'connect');
    await waitFor('failed user switch leaves direct mode and retains the reason',
        (sample) => sample.route === 'direct' && sample.feedback?.includes('转发检查未通过'), 18000, after);
    assert.equal(fixedState.status().generation, 0);
    assert.deepEqual(apiPosts, ['/api/connect']);
    forwardingMode = 'healthy';
    await nativePanel.refresh('status', true);
    await clickControl(page, 'refresh');
    await waitFor('failed command is never automatically repeated',
        (sample) => sample.chain === '正常' && !sample.connectDisabled, 12000, after);
    assert.deepEqual(apiPosts, ['/api/connect']);

    after = messages.length;
    loseNextReply = true;
    await clickControl(page, 'connect');
    await waitFor('compression committed once even when the options reply was lost',
        (sample) => sample.route === 'compression' && sample.connectDisabled && !sample.disconnectDisabled
            && sample.feedback?.includes('下一轮将启用上下文压缩'), 20000, after);
    assert.deepEqual(apiPosts, ['/api/connect', '/api/connect']);
    assert.equal(fixedState.status().generation, 1);

    after = messages.length;
    forwardingMode = 'offline';
    biliHealthy = false;
    await nativePanel.refresh('status', true);
    await clickControl(page, 'refresh');
    await waitFor('proxy outage leaves the direct action usable',
        (sample) => sample.route === 'compression' && sample.bili === '不可用' && !sample.disconnectDisabled,
        14000, after);
    await clickControl(page, 'disconnect');
    await waitFor('explicit direct switch succeeds while Bili is offline',
        (sample) => sample.route === 'direct' && sample.feedback?.includes('下一轮将直连 Magpie'), 20000, after);
    assert.equal(fixedState.status().generation, 2);
    assert.deepEqual(apiPosts, ['/api/connect', '/api/connect', '/api/disconnect']);
    assert.deepEqual(bridgeWrites, apiPosts);
    assert.deepEqual(await readFile(join(codex, 'config.toml')), config);
    biliHealthy = true;
    forwardingMode = 'healthy';

    // On restart, Magpie delivers saved options again. The old command must not be applied a second time.
    after = messages.length;
    const oldHost = nativePanel.instance;
    await stopFixture();
    const restarted = await startFixture();
    assert.notEqual(oldHost, restarted);
    await nativePanel.refresh('status', true);
    await clickControl(page, 'refresh');
    await waitFor('restart keeps direct mode and accepts no old command',
        (sample) => sample.route === 'direct' && !sample.connectDisabled && sample.chain === '正常', 15000, after);
    assert.equal(fixedState.status().generation, 2);
    assert.deepEqual(bridgeWrites, apiPosts);

    after = messages.length;
    await clickControl(page, 'threshold-save');
    await waitFor('the retained draft is saved only after the explicit threshold button',
        (sample) => sample.threshold?.includes('73,000') && sample.savingDisabled && sample.draft === '73000',
        18000, after);
    assert.equal(threshold, 73000);
    assert.deepEqual(apiPosts, ['/api/connect', '/api/connect', '/api/disconnect', '/api/threshold/change']);
    assert.deepEqual(bridgeWrites, apiPosts);

    after = messages.length;
    magpieHealthy = false;
    await nativePanel.refresh('status', true);
    await clickControl(page, 'refresh');
    await waitFor('Magpie going offline leaves the local page readable and prevents compression',
        (sample) => sample.kind === 'panel' && sample.magpie === '不可用' && sample.connectDisabled
            && sample.draft === '73000', 14000, after);
    assert.deepEqual(bridgeWrites, apiPosts);
}

async function runNative() {
    const binary = process.argv[2];
    assert.ok(binary, 'provide the compiled AppKit probe as the first argument');
    const options = createServer((req, res) => {
        if (req.url !== '/_probe/options') {
            res.writeHead(404).end();
            return;
        }
        serveOptions(req, res).catch(() => res.writeHead(500).end());
    });
    const port = await listen(options);
    stopOptions = () => closeServer(options);
    nativeWindow = spawn(binary, [join(plugin, 'ui'), launch, observer, mockBridge,
        'http://127.0.0.1:' + port + '/_probe/options'], { stdio: ['pipe', 'pipe', 'pipe'] });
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
    assert.equal(manifest.magpie.page.file, 'ui/panel.html', 'the installed host must select the native entry');
    entryFile = basename(manifest.magpie.page.file);
    launch = windowOrigin + windowPath + entryFile + (isMac ? '' : '?_o=http%3A%2F%2Fwails.localhost');
    for (const file of manifest.files) {
        const target = join(plugin, file);
        await mkdir(dirname(target), { recursive: true });
        await cp(join(packageDirectory, file), target);
    }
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


    const module = (file) => import(pathToFileURL(join(plugin, file)).href);
    ({ startNativePanel } = await module('native-panel.mjs'));
    const { createPanelController } = await module('panel-controller.mjs');
    const { createFixedState } = await module('fixed-state.mjs');
    const { createBiliClient } = await module('bili.mjs');
    const { checkRouteHealth } = await module('route-config.mjs');
    const directories = {
        home: fakeUser,
        platform: process.platform,
        env: { LOCALAPPDATA: localData, CODEX_HOME: codex, ACP_LOG_FILE: syntheticLog },
    };
    const bili = createBiliClient(fakeFetch, undefined, directories);
    const health = () => checkRouteHealth(fakeFetch);
    createController = async () => {
        fixedState = await createFixedState({ directories, bili, fetcher: fakeFetch, health });
        return createPanelController({ ...directories, bili, fetcher: fakeFetch, health, fixedRouter: { state: fixedState } });
    };

    let page;
    if (isMac) {
        await runNative();
    } else {
        page = await runWindows();
    }
    const cold = await waitFor('cold start renders the static panel before a daemon exists',
        (sample) => sample.kind === 'panel' && sample.url === launch && sample.connectDisabled
            && sample.disconnectDisabled && sample.connection?.includes('自动重连'));
    assert.deepEqual(bridgeWrites, []);
    await mkdir(runtime, { recursive: true });
    const invalidSnapshot = { protocol: 2, heartbeat: Date.now(), instance: 'a'.repeat(32), reads: {}, receipts: [] };
    await writeFile(join(runtime, 'panel-state.js'), 'window.codexBiliNativeSnapshot = ' + JSON.stringify(invalidSnapshot));
    await waitFor('unsupported snapshot keeps the cold page readable without accepting writes',
        (sample) => sample.kind === 'alive' && sample.invalidProtocol && sample.connectDisabled && sample.disconnectDisabled,
        10000, messages.length);
    const initialInstance = await startFixture();
    const initial = await waitFor('initial panel includes both indexed chats after a zero-usage crossing',
        (value) => value.kind === 'panel' && value.documentId === cold.documentId && value.route === 'direct'
            && value.savings?.folds === '16' && value.savings.net === '135'
            && value.threshold?.includes('50,000') && value.draft === '73000' && !value.savingDisabled);
    checkChats(initial.chats, 4, false, false);
    checkTwoChatSummary(initial, 4, false);
    assert.equal(initial.url, launch);

    await stopFixture();
    const offline = await waitFor('stale heartbeat locks writes and retains chats and the draft',
        (value) => value.documentId === initial.documentId && value.connection?.includes('自动重连')
            && value.savings?.folds === '16' && value.draft === '73000' && value.savingDisabled);
    assert.deepEqual(offline.chats, initial.chats);
    assert.deepEqual(offline.savings, initial.savings);
    await wait(16_200); // exceed the old launcher navigation timeout after the offline UI appears
    await waitFor('long outage keeps the original native frame and its draft',
        (value) => value.kind === 'alive' && value.documentId === initial.documentId && value.url === launch
            && value.draft === '73000' && value.savingDisabled, 5000, messages.length);
    assert.deepEqual(bridgeWrites, []);

    foldCount = 7;
    secondLastSeen = updatedSecondLastSeen;
    threshold = 60_000;
    statisticsUnavailable = true;
    const replacement = await startFixture();
    assert.notEqual(replacement, initialInstance);
    const failed = await waitFor('statistics failure after restart preserves rows while the threshold recovers',
        (value) => value.documentId === initial.documentId && value.savingsStatus?.includes('统计刷新失败')
            && value.threshold?.includes('60,000'));
    assert.deepEqual(failed.chats, initial.chats);
    assert.deepEqual(failed.savings, initial.savings);

    statisticsUnavailable = false;
    await nativePanel.refresh('savings', true);
    const refreshed = await waitFor('the recovered native document reorders the same original rows',
        (value) => value.documentId === initial.documentId && value.route === 'direct'
            && value.savings?.folds === '19' && value.savings.net === '135' && value.threshold?.includes('60,000')
            && value.draft === '73000' && value.savingsStatus === '' && !value.savingDisabled);
    checkChats(refreshed.chats, 7, true, false);
    checkTwoChatSummary(refreshed, 7, false);
    assert.deepEqual(refreshed.chats.map(({ node }) => node), initial.chats.map(({ node }) => node).reverse());

    await appendFile(syntheticLog, routeLine(secondId, firstId));
    await nativePanel.refresh('savings', true);
    const conflict = await waitFor('the open page excludes conflicting values without losing the draft',
        (value) => value.documentId === initial.documentId && value.route === 'direct' &&
            value.savings?.folds === '7' && value.savings.net === '140' && value.draft === '73000');
    checkChats(conflict.chats, 7, true, true);
    checkTwoChatSummary(conflict, 7, true);
    if (page) {
        await exerciseManyChats(page, index);
    }

    assert.deepEqual(apiPosts, []);
    assert.deepEqual(bridgeWrites, []);
    assert.deepEqual(await readFile(join(codex, 'config.toml')), config);
    assert.equal(await readFile(indexFile, 'utf8'), index);
    await exerciseRouteStatus(page);

    // A fresh Magpie process creates a new native URL and discards the old iframe.
    await closeBrowser();
    closeBrowser = undefined;
    await stopOptions?.();
    stopOptions = undefined;
    await stopFixture();
    windowPath = '/_magpie/plugin/fedcba9876543210fedcba9876543210/';
    const oldLaunch = launch;
    launch = windowOrigin + windowPath + entryFile + (isMac ? '' : '?_o=http%3A%2F%2Fwails.localhost');
    const beforeReopen = messages.length;
    magpieHealthy = true;
    await startFixture();
    if (isMac) {
        await runNative();
    } else {
        page = await runWindows();
    }
    await waitFor('fresh native URL reopens with the persisted mode and threshold after restart',
        (sample) => sample.kind === 'panel' && sample.url === launch && sample.route === 'direct'
            && !sample.connectDisabled && sample.magpie === '正常' && sample.threshold?.includes('73,000'),
        20000, beforeReopen);
    assert.equal(fixedState.status().generation, 2);
    assert.deepEqual(bridgeWrites, ['/api/connect', '/api/connect', '/api/disconnect', '/api/threshold/change']);
    assert.deepEqual(bridgeWrites, apiPosts);
    assert.deepEqual(messages.filter((value) => ['fetch-post', 'script-error', 'csp', 'external-request'].includes(value.kind)), []);
    assert.ok(messages.slice(0, beforeReopen).filter((value) => value.kind === 'panel').every((value) => value.url === oldLaunch));
    assert.ok(messages.slice(beforeReopen).filter((value) => value.kind === 'panel').every((value) => value.url === launch));
    console.log('Native panel recovery, stock routing state and command receipts passed; zero automatic writes.');
} finally {
    try {
        await closeBrowser?.();
    } finally {
        await stopOptions?.();
        await stopFixture();
        assert.ok(dirname(probeRoot) === tmpdir() && basename(probeRoot).startsWith('magpie-desktop-probe-'));
        await rm(probeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}
