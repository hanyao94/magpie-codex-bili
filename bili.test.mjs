import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBiliClient, summarizeDesktopSessions } from './bili.mjs';
import { readCodexChatIndex } from './codex-chat-index.mjs';
import { collectCodexRouteEvidence, readCodexRouteEvidence } from './proxy-history.mjs';
import { startRouteService } from './service.mjs';

const FIRST_CHAT = '00000000-0000-0000-0000-000000000001';
const SECOND_CHAT = '00000000-0000-0000-0000-000000000002';
const UNINDEXED_CHAT = '00000000-0000-0000-0000-000000000003';
const ALIAS_ONLY_CHAT = '00000000-0000-0000-0000-000000000004';
const NO_EVIDENCE_CHAT = '00000000-0000-0000-0000-000000000005';

async function temporaryDirectory(context) {
    const directory = await mkdtemp(join(tmpdir(), 'magpie-chat-stats-test-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

function routeLine(recordId, originalId) {
    return "2026-12-01T04:12:56.333 [info] [sess=" + recordId
        + "] [v=0.1.218] [codex-responses-ws] [conn=3] [session=\"" + originalId
        + "\"] upstream send mode=full bytes=1600\n";
}

test('savings use only measured Codex Desktop ledgers and retain a negative net', () => {
    const measured = {
        id: 'measured',
        clientHint: 'Codex Desktop/0.171',
        hasLedger: true,
        grossSaved: 9950,
        netSaved: -19717,
        repayCost: 29327,
        summaryCost: 340,
        foldCount: 2,
        savedUsd: -0.2,
        lastSeen: '2026-12-01T07:00:00.000Z',
        title: 'not returned',
    };
    const sessions = [
        measured,
        { ...measured, clientHint: 'Claude Code', netSaved: 20000 },
        { ...measured, id: 'incomplete', hasLedger: false, netSaved: 30000 },
        {
            ...measured,
            id: 'earlier',
            lastSeen: '2026-12-01T06:00:00.000Z',
            grossSaved: 200.25,
            repayCost: 50,
            summaryCost: 33,
            netSaved: 117.25,
            savedUsd: undefined,
            tokensSaved: 0,
        },
    ];

    const result = summarizeDesktopSessions(sessions, new Map([
        ['measured', 'measured'],
        ['incomplete', 'incomplete'],
        ['earlier', 'earlier'],
    ]));

    assert.equal(result.desktopCount, 3);
    assert.equal(result.measuredCount, 2);
    assert.deepEqual(result.apiEstimate, { usd: -0.2, sessionCount: 1 });
    assert.deepEqual(result.foldedHistory, { tokens: 0, sessionCount: 1 });
    const { grossSaved, netSaved, repayCost, summaryCost } = result.totals;
    assert.equal(netSaved, -19599.75);
    assert.equal(grossSaved, 10150.25);
    assert.equal(repayCost, 29377);
    assert.equal(summaryCost, 373);
    assert.equal(grossSaved - repayCost - summaryCost, netSaved);
    assert.deepEqual(result.chats.find(({ id }) => id === 'measured'), {
        id: 'measured',
        title: null,
        lastSeen: Date.parse(measured.lastSeen),
        folds: { count: 2, retainedOnly: false },
        netSaved: -19717,
        savedUsd: -0.2,
        tokensSaved: null,
        summaryStatus: 'included',
    });
});

test('API estimates cancel at proxy precision after chats reorder and preserve a four-decimal remainder', () => {
    const ledger = {
        clientHint: 'Codex Desktop/0.171',
        hasLedger: true,
        foldCount: 0,
        grossSaved: 0,
        netSaved: 0,
        repayCost: 0,
        summaryCost: 0,
    };
    const sessions = [
        { ...ledger, id: FIRST_CHAT, lastSeen: 3000, savedUsd: 0.10 },
        { ...ledger, id: SECOND_CHAT, lastSeen: 2000, savedUsd: 0.01 },
        { ...ledger, id: UNINDEXED_CHAT, lastSeen: 1000, savedUsd: -0.11 },
    ];
    const evidence = new Map(sessions.map(({ id }) => [id, id]));
    const index = new Map(sessions.map(({ id }) => [id, null]));
    const reordered = [sessions[0], { ...sessions[1], lastSeen: 500 }, sessions[2]];

    const initial = summarizeDesktopSessions(sessions, evidence, index);
    const updated = summarizeDesktopSessions(reordered, evidence, index);
    assert.deepEqual(initial.chats.map(({ id }) => id), [FIRST_CHAT, SECOND_CHAT, UNINDEXED_CHAT]);
    assert.deepEqual(updated.chats.map(({ id }) => id), [FIRST_CHAT, UNINDEXED_CHAT, SECOND_CHAT]);
    assert.deepEqual(initial.apiEstimate, { usd: 0, sessionCount: 3 });
    assert.deepEqual(updated.apiEstimate, initial.apiEstimate);

    const revised = [reordered[0], reordered[1], { ...reordered[2], savedUsd: -0.1099 }];
    const result = summarizeDesktopSessions(revised, evidence, index);
    assert.deepEqual(result.apiEstimate, { usd: 0.0001, sessionCount: 3 });
});

test('fold totals require valid complete listed Desktop ledgers and preserve a recorded zero', () => {
    const ledger = {
        clientHint: 'Codex Desktop/0.171',
        hasLedger: true,
        foldCount: 0,
        grossSaved: 0,
        netSaved: 0,
        repayCost: 0,
        summaryCost: 0,
    };
    const index = new Map([['desktop', null], ['incomplete', null], ['invalid', null]]);
    const result = summarizeDesktopSessions([
        { ...ledger, id: 'desktop' },
        { ...ledger, id: 'incomplete', hasLedger: false, foldCount: 4, tokensSaved: 50, savedUsd: 0.1 },
        { ...ledger, id: 'invalid', foldCount: 2.5, blocks: 2 },
        { ...ledger, id: 'cli', clientHint: 'Codex CLI/0.171', foldCount: 3, tokensSaved: 50, savedUsd: 0.1 },
    ], new Map([...index.keys(), 'cli'].map((id) => [id, id])), index);

    assert.equal(result.desktopCount, 3);
    assert.equal(result.measuredCount, 1);
    assert.deepEqual(result.totals, { grossSaved: 0, netSaved: 0, repayCost: 0, summaryCost: 0, foldCount: 0 });
    assert.equal(result.foldedHistory, null);
    assert.equal(result.apiEstimate, null);
    assert.deepEqual(result.chats.map(({ summaryStatus }) => summaryStatus), [
        'included', 'incomplete_ledger', 'incomplete_ledger',
    ]);
    assert.deepEqual(result.chats[2].folds, { count: 2, retainedOnly: true });
});

test('refresh reorders named chats and retains each original ledger exactly once', () => {
    const first = {
        id: FIRST_CHAT,
        clientHint: 'Codex Desktop/0.171',
        lastSeen: 1000,
        hasLedger: true,
        foldCount: 4,
        tokensSaved: 200,
        grossSaved: 200,
        repayCost: 50,
        summaryCost: 10,
        netSaved: 140,
        savedUsd: 0.1,
        title: 'proxy title must stay private',
        requestBody: 'proxy request must stay private',
    };
    const second = {
        ...first,
        id: SECOND_CHAT,
        lastSeen: 2000,
        foldCount: 0,
        tokensSaved: 0,
        grossSaved: 0,
        repayCost: 0,
        summaryCost: 0,
        netSaved: 0,
        savedUsd: 0,
    };
    const firstAlias = { ...first, id: 'first-alias', foldCount: 90, netSaved: 5000, lastSeen: 3000 };
    const secondAlias = { ...second, id: 'second-alias', foldCount: 80, netSaved: 4000, lastSeen: 4000 };
    const sessions = [first, second, firstAlias, secondAlias];
    const evidence = new Map([
        [FIRST_CHAT, FIRST_CHAT],
        [SECOND_CHAT, SECOND_CHAT],
        [firstAlias.id, FIRST_CHAT],
        [secondAlias.id, SECOND_CHAT],
    ]);
    const index = new Map([[FIRST_CHAT, '第一个聊天'], [SECOND_CHAT, '第二个聊天']]);

    const initial = summarizeDesktopSessions(sessions, evidence, index);
    const updated = summarizeDesktopSessions([
        first, second, { ...firstAlias, lastSeen: 5000 }, secondAlias,
    ], evidence, index);

    assert.deepEqual(initial.chats.map(({ title }) => title), ['第二个聊天', '第一个聊天']);
    assert.deepEqual(updated.chats.map(({ title }) => title), ['第一个聊天', '第二个聊天']);
    assert.deepEqual(updated.chats[0], { ...initial.chats[1], lastSeen: 5000 });
    assert.deepEqual(updated.chats[1], initial.chats[0]);
    assert.deepEqual(initial.chats[0], {
        id: SECOND_CHAT,
        title: '第二个聊天',
        lastSeen: 4000,
        folds: { count: 0, retainedOnly: false },
        tokensSaved: 0,
        netSaved: 0,
        savedUsd: 0,
        summaryStatus: 'included',
    });
    assert.equal(updated.desktopCount, 2);
    assert.equal(updated.measuredCount, 2);
    assert.equal(updated.unlistedDesktopCount, 0);
    assert.equal(updated.totals.foldCount, 4);
    assert.equal(updated.totals.netSaved, 140);
    assert.deepEqual(updated.foldedHistory, { tokens: 200, sessionCount: 2 });
    assert.deepEqual(updated.apiEstimate, { usd: 0.1, sessionCount: 2 });
    assert.deepEqual(updated.totals, initial.totals);
    assert.doesNotMatch(JSON.stringify(updated), /proxy (title|request) must stay private/);
});

test('confirmed chats retain conflicted same-ID values without counting them in history', () => {
    const ledger = {
        clientHint: 'Codex Desktop/0.171',
        hasLedger: true,
        grossSaved: 200,
        repayCost: 50,
        summaryCost: 10,
        foldCount: 4,
        netSaved: 140,
        tokensSaved: 125,
        savedUsd: 0.12,
        lastSeen: 1000,
    };
    const records = [
        { ...ledger, id: FIRST_CHAT },
        { ...ledger, id: SECOND_CHAT, foldCount: 7, netSaved: -1.75, savedUsd: -0.05, lastSeen: 9000 },
        { ...ledger, id: 'inherited-first', foldCount: 90, netSaved: 5000, lastSeen: 3000 },
        { ...ledger, id: 'inherited-second', foldCount: 80, netSaved: 4000, lastSeen: 4000 },
        { ...ledger, id: UNINDEXED_CHAT, netSaved: 30, lastSeen: 2000 },
        { ...ledger, id: NO_EVIDENCE_CHAT, lastSeen: 10000 },
        { ...ledger, id: ALIAS_ONLY_CHAT, foldCount: 100, netSaved: 300, savedUsd: 0.5 },
        { ...ledger, id: 'alias-without-primary', lastSeen: 2000 },
    ];
    const index = new Map([
        [FIRST_CHAT, '来源已核实'],
        [SECOND_CHAT, '来源待核实'],
        [ALIAS_ONLY_CHAT, '账本未知'],
        [NO_EVIDENCE_CHAT, '无转发证据'],
    ]);
    const logs = [
        [routeLine(FIRST_CHAT, FIRST_CHAT), routeLine(SECOND_CHAT, SECOND_CHAT)].join(""),
        [
            routeLine('inherited-first', FIRST_CHAT),
            routeLine(SECOND_CHAT, FIRST_CHAT),
            routeLine('inherited-second', SECOND_CHAT),
            routeLine(UNINDEXED_CHAT, UNINDEXED_CHAT),
            routeLine(ALIAS_ONLY_CHAT, FIRST_CHAT),
            routeLine('alias-without-primary', ALIAS_ONLY_CHAT),
        ].join(""),
    ];

    const evidence = collectCodexRouteEvidence(logs, new Set(records.map(({ id }) => id)));
    const named = summarizeDesktopSessions(records, evidence, index);
    const fallback = summarizeDesktopSessions(records, evidence);

    assert.equal(evidence.get(SECOND_CHAT), null);
    assert.equal(evidence.get(ALIAS_ONLY_CHAT), FIRST_CHAT);
    assert.equal(named.desktopCount, 4);
    assert.equal(named.unlistedDesktopCount, 1);
    assert.equal(named.unresolvedDesktopCount, 2);
    assert.equal(named.measuredCount, 1);
    assert.deepEqual(named.totals, {
        grossSaved: 200,
        netSaved: 140,
        repayCost: 50,
        summaryCost: 10,
        foldCount: 4,
    });
    assert.deepEqual(named.foldedHistory, { tokens: 125, sessionCount: 1 });
    assert.deepEqual(named.apiEstimate, { usd: 0.12, sessionCount: 1 });
    assert.deepEqual(named.chats.map(({ id }) => id), [SECOND_CHAT, FIRST_CHAT, ALIAS_ONLY_CHAT]);
    assert.deepEqual(named.chats[0], {
        id: SECOND_CHAT,
        title: '来源待核实',
        lastSeen: 4000,
        folds: { count: 7, retainedOnly: false },
        tokensSaved: 125,
        netSaved: -1.75,
        savedUsd: -0.05,
        summaryStatus: 'unverified_same_id',
    });
    assert.deepEqual(named.chats[2], {
        id: ALIAS_ONLY_CHAT,
        title: '账本未知',
        lastSeen: 2000,
        folds: null,
        tokensSaved: null,
        netSaved: null,
        savedUsd: null,
        summaryStatus: 'incomplete_ledger',
    });
    assert.equal(fallback.indexAvailable, false);
    assert.equal(fallback.unlistedDesktopCount, 0);
    assert.equal(fallback.chats.length, 4);
    assert.ok(fallback.chats.every(({ title }) => title === null));
    assert.equal(fallback.measuredCount, 2);
    assert.equal(fallback.totals.foldCount, 8);
    assert.equal(fallback.totals.netSaved, 170);
    assert.deepEqual(fallback.foldedHistory, { tokens: 250, sessionCount: 2 });
    assert.deepEqual(fallback.apiEstimate, { usd: 0.24, sessionCount: 2 });

    const unmatched = summarizeDesktopSessions(records, evidence, new Map());
    assert.deepEqual(unmatched.chats, []);
    assert.equal(unmatched.measuredCount, 0);
    assert.equal(unmatched.totals, null);
    assert.equal(unmatched.foldedHistory, null);
    assert.equal(unmatched.apiEstimate, null);
    assert.deepEqual(summarizeDesktopSessions(records, new Map(), index).chats, []);
});

test('the Codex index only returns requested IDs and their last usable title within the read bound', async (context) => {
    const directory = await temporaryDirectory(context);
    const index = join(directory, 'session_index.jsonl');
    const directories = { env: { CODEX_HOME: directory } };
    const requested = new Set([FIRST_CHAT, SECOND_CHAT, ALIAS_ONLY_CHAT, NO_EVIDENCE_CHAT]);
    const title = "<img src=x>第二个标题";
    const lines = [
        JSON.stringify({ id: ALIAS_ONLY_CHAT, thread_name: '超出读取范围' }),
        'x'.repeat(4 * 1024 * 1024),
        JSON.stringify({ id: FIRST_CHAT, thread_name: '旧标题' }),
        JSON.stringify({ id: FIRST_CHAT, thread_name: title, input: "private request" }),
        JSON.stringify({ id: FIRST_CHAT, thread_name: ' ' }),
        '{坏行',
        JSON.stringify({ id: SECOND_CHAT, thread_name: ['invalid'] }),
        JSON.stringify({ id: NO_EVIDENCE_CHAT, thread_name: '🪶'.repeat(201) }),
        JSON.stringify({ id: UNINDEXED_CHAT, thread_name: '与请求 ID 无关' }),
    ];

    await writeFile(index, lines.join('\n'));
    assert.deepEqual(await readCodexChatIndex(requested, directories), new Map([
        [FIRST_CHAT, title],
        [SECOND_CHAT, null],
        [NO_EVIDENCE_CHAT, '🪶'.repeat(200)],
    ]));

    await rm(index);
    assert.equal(await readCodexChatIndex(requested, directories), null);
    await mkdir(index);
    assert.equal(await readCodexChatIndex(requested, directories), null);
});

test('index and log tails keep the first complete line at the exact byte limit', async (context) => {
    const home = await temporaryDirectory(context);
    const index = join(home, 'session_index.jsonl');
    const log = join(home, 'proxy.log');
    const indexLine = JSON.stringify({ id: FIRST_CHAT, thread_name: '边界处的标题' }) + '\r\n';
    const outsideIndex = JSON.stringify({ id: SECOND_CHAT, thread_name: '窗口之外' }) + '\r\n';
    const logLine = routeLine('first-in-tail', FIRST_CHAT);
    const indexPadding = 'x'.repeat(4 * 1024 * 1024 - Buffer.byteLength(indexLine));
    const logPadding = 'x'.repeat(12 * 1024 * 1024 - Buffer.byteLength(logLine));
    await writeFile(index, outsideIndex + indexLine + indexPadding);
    await writeFile(log, routeLine('outside-tail', SECOND_CHAT) + logLine + logPadding);

    const directories = { home, env: { CODEX_HOME: home, ACP_LOG_FILE: log } };
    assert.deepEqual(await readCodexChatIndex(new Set([FIRST_CHAT, SECOND_CHAT]), directories), new Map([
        [FIRST_CHAT, '边界处的标题'],
    ]));
    assert.deepEqual(
        await readCodexRouteEvidence(new Set(['first-in-tail', 'outside-tail']), directories),
        new Map([['first-in-tail', FIRST_CHAT]]),
    );
});

test('an index with no valid records is unavailable only when its file is nonempty', async (context) => {
    const directory = await temporaryDirectory(context);
    const index = join(directory, 'session_index.jsonl');
    const directories = { env: { CODEX_HOME: directory } };
    const requested = new Set([FIRST_CHAT]);

    await writeFile(index, '{坏行\n{"id":7}\n{"thread_name":"missing id"}\n');
    assert.equal(await readCodexChatIndex(requested, directories), null);

    await writeFile(index, '');
    assert.deepEqual(await readCodexChatIndex(requested, directories), new Map());

    await writeFile(index, JSON.stringify({ id: SECOND_CHAT, thread_name: '另一个聊天' }));
    assert.deepEqual(await readCodexChatIndex(requested, directories), new Map());
});

test('route evidence reads the two most recent readable files or version directories', async (context) => {
    const directory = await temporaryDirectory(context);
    const path = join(directory, 'custom.log');
    const archive = path + '.archive';
    const currentArchive = join(archive, '20261202T000000000-100-1');
    const missingLog = join(archive, '20261203T000000000-100-1');
    const invalidLog = join(archive, '20261204T000000000-100-1', 'custom.log');
    await mkdir(currentArchive, { recursive: true });
    await mkdir(missingLog, { recursive: true });
    await mkdir(invalidLog, { recursive: true });
    await writeFile(join(currentArchive, 'custom.log'), routeLine('version-directory', SECOND_CHAT));
    await writeFile(join(currentArchive, 'unrelated.log'), routeLine('ignored-file', FIRST_CHAT));
    await writeFile(join(archive, '20261201T000000000-100-1'), routeLine('flat-archive', FIRST_CHAT));
    await writeFile(join(archive, '20261130T000000000-100-1'), routeLine('outside-archive', UNINDEXED_CHAT));
    await writeFile(join(archive, 'not-an-archive'), routeLine('ignored-file', FIRST_CHAT));
    await writeFile(path, [
        routeLine('outside-log-tail', UNINDEXED_CHAT),
        'x'.repeat(12 * 1024 * 1024),
        '\n',
        routeLine('current', FIRST_CHAT),
    ].join(''));

    const ids = new Set([
        'current', 'version-directory', 'flat-archive', 'ignored-file', 'outside-archive', 'outside-log-tail',
    ]);
    const evidence = await readCodexRouteEvidence(ids, { env: { ACP_LOG_FILE: path } });

    assert.deepEqual(evidence, new Map([
        ['current', FIRST_CHAT],
        ['flat-archive', FIRST_CHAT],
        ['version-directory', SECOND_CHAT],
    ]));

    await rm(path);
    assert.deepEqual(await readCodexRouteEvidence(ids, { env: { ACP_LOG_FILE: path } }), new Map([
        ['flat-archive', FIRST_CHAT],
        ['version-directory', SECOND_CHAT],
    ]));
});

test('statistics GET joins route evidence and local titles and can retry after a failed read', async (context) => {
    const home = await temporaryDirectory(context);
    const codex = join(home, 'codex-data');
    const log = join(home, 'proxy.log');
    await mkdir(codex);
    await writeFile(log, routeLine(FIRST_CHAT, FIRST_CHAT));
    await writeFile(join(codex, 'session_index.jsonl'), JSON.stringify({
        id: FIRST_CHAT,
        thread_name: '索引中的真实标题',
        input: 'request content',
    }));
    const calls = [];
    const client = createBiliClient(async (url, options) => {
        calls.push({ url, method: options.method });
        if (calls.length === 1) {
            return new Response(null, { status: 503 });
        }

        return Response.json({ sessions: [{
            id: FIRST_CHAT,
            clientHint: 'Codex Desktop/0.171',
            blocks: 0,
            tokensSaved: 0,
            title: 'proxy title',
            history: 'request content',
        }] });
    }, undefined, { home, env: { CODEX_HOME: codex, ACP_LOG_FILE: log } });

    await assert.rejects(client.savings(), { code: 'bili_unavailable' });
    const result = await client.savings();

    assert.equal(result.indexAvailable, true);
    assert.deepEqual(result.chats, [{
        id: FIRST_CHAT,
        title: '索引中的真实标题',
        lastSeen: null,
        folds: { count: 0, retainedOnly: true },
        tokensSaved: 0,
        netSaved: null,
        savedUsd: null,
        summaryStatus: 'incomplete_ledger',
    }]);
    assert.equal(result.totals, null);
    assert.equal(result.foldedHistory, null);
    assert.equal(result.apiEstimate, null);
    assert.doesNotMatch(JSON.stringify(result), /request content|proxy title/);
    assert.deepEqual(calls, Array(2).fill({
        url: 'http://127.0.0.1:8787/__bili/sessions',
        method: undefined,
    }));
});

test('threshold update preserves unrelated settings and refuses a stale or out-of-range value', async () => {
    let config = {
        passthrough: false,
        sentinel: ['keep'],
        compress: { nudgeGrowthTokens: 100000, tierNudgeTokens: { t1: 80000 }, unknown: { keep: 42 } },
    };
    const writes = [];
    const client = createBiliClient(async (url, options) => {
        assert.equal(url, 'http://127.0.0.1:8787/__bili/config');
        if (options.method === 'PUT') {
            config = JSON.parse(JSON.parse(options.body).file);
            writes.push(config);
            return Response.json({ ok: true });
        }

        return Response.json({ compress: config.compress, raw: JSON.stringify(config) });
    });

    const before = await client.threshold();
    const result = await client.setThreshold(85000, before.growthTokens);

    assert.equal(before.hasOverrides, true);
    assert.equal(result.changed, true);
    assert.equal(result.threshold.growthTokens, 85000);
    assert.deepEqual(config.compress.unknown, { keep: 42 });
    assert.deepEqual(config.sentinel, ['keep']);
    await assert.rejects(client.setThreshold(80000, 100000), { code: 'threshold_conflict' });
    await assert.rejects(client.setThreshold(1000001, 85000), { code: 'threshold_invalid' });
    assert.equal((await client.setThreshold(85000, 85000)).changed, false);
    assert.equal(writes.length, 1);
});

function callServer(port, path, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
            let output = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { output += chunk; });
            res.on('end', () => resolve({ statusCode: res.statusCode, output }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

test('statistics GET distinguishes missing logs from empty logs and joins UUIDs case-insensitively', async (context) => {
    const home = await temporaryDirectory(context);
    const log = join(home, 'proxy.log');
    const index = join(home, 'session_index.jsonl');
    const chat = '7a3fe2de-0fa1-4690-9098-fedcba987654';
    const opaque = 'Opaque-Alias';
    const primary = {
        id: chat.toUpperCase(),
        clientHint: 'Codex Desktop/0.171',
        hasLedger: true,
        foldCount: 4,
        tokensSaved: 100,
        grossSaved: 100,
        repayCost: 15,
        summaryCost: 5,
        netSaved: 80,
        savedUsd: 0.12,
        lastSeen: 1000,
    };
    const server = await startRouteService({
        port: 0,
        home,
        env: { CODEX_HOME: home, ACP_LOG_FILE: log },
        fetcher: async (url, options) => {
            assert.equal(url, 'http://127.0.0.1:8787/__bili/sessions');
            assert.equal(options.method, undefined);
            return Response.json({ sessions: [
                primary,
                { ...primary, id: opaque, lastSeen: 2000 },
            ] });
        },
    });
    context.after(() => server.close());
    const port = server.address().port;
    const page = await callServer(port, '/', {
        headers: { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Mode': 'navigate' },
    });
    assert.equal(page.statusCode, 200);
    const token = page.output.match(/name="codex-route-token" content="([^"]+)"/)[1];
    const statistics = () => callServer(port, '/api/savings', {
        headers: { Origin: 'null', 'X-Codex-Route-Token': token },
    });

    const unavailable = await statistics();
    assert.equal(unavailable.statusCode, 503);
    assert.deepEqual(JSON.parse(unavailable.output), { error: 'stats_unavailable' });

    await writeFile(log, '');
    const empty = await statistics();
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(JSON.parse(empty.output).chats, []);

    await writeFile(log, [
        routeLine(chat, chat.toUpperCase()),
        routeLine(chat.toUpperCase(), chat),
        routeLine(opaque, chat),
        routeLine(opaque.toLowerCase(), SECOND_CHAT),
    ].join(''));
    await writeFile(index, JSON.stringify({ id: chat.toUpperCase(), thread_name: '来自本机索引' }));
    const recovered = await statistics();
    assert.equal(recovered.statusCode, 200);
    const result = JSON.parse(recovered.output);
    assert.deepEqual(result.chats, [{
        id: chat,
        title: '来自本机索引',
        lastSeen: 2000,
        folds: { count: 4, retainedOnly: false },
        tokensSaved: 100,
        netSaved: 80,
        savedUsd: 0.12,
        summaryStatus: 'included',
    }]);
    assert.deepEqual(result.totals, {
        grossSaved: 100,
        netSaved: 80,
        repayCost: 15,
        summaryCost: 5,
        foldCount: 4,
    });
    assert.deepEqual(result.foldedHistory, { tokens: 100, sessionCount: 1 });
    assert.deepEqual(result.apiEstimate, { usd: 0.12, sessionCount: 1 });
});

test('threshold HTTP endpoint requires a fresh page capability and a bounded valid input', async (context) => {
    const writes = [];
    const server = await startRouteService({
        port: 0,
        bili: {
            async setThreshold(...args) {
                writes.push(args);
                return { changed: true, threshold: { growthTokens: args[0] } };
            },
        },
    });
    context.after(() => server.close());
    const port = server.address().port;
    const page = await callServer(port, '/', {
        headers: { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Mode': 'navigate' },
    });
    assert.equal(page.statusCode, 200);
    const token = page.output.match(/name="codex-route-token" content="([^"]+)"/)[1];
    const approved = { Origin: 'null', 'X-Codex-Route-Token': token };
    const save = (payload, headers) => callServer(port, '/api/threshold/change', {
        method: 'POST', headers: { 'Content-Length': Buffer.byteLength(payload), ...headers }, body: payload,
    });

    assert.equal((await save('85000,100000', { Origin: 'null' })).statusCode, 403);
    assert.equal((await save('85000,100000', { ...approved, Origin: 'https://example.com' })).statusCode, 403);
    assert.equal((await save('invalid', approved)).statusCode, 400);
    assert.equal((await save('85000,1000000000000', approved)).statusCode, 400);
    assert.deepEqual(writes, []);
    assert.equal((await save('85000,100000', approved)).statusCode, 200);
    assert.deepEqual(writes, [[85000, 100000]]);
});
