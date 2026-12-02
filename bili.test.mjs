import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { createBiliClient, summarizeDesktopSessions } from './bili.mjs';
import { collectCodexRouteEvidence } from './proxy-history.mjs';
import { startRouteService } from './service.mjs';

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
        { ...measured, id: 'earlier', lastSeen: '2026-12-01T06:00:00.000Z', netSaved: 117, savedUsd: undefined },
    ];

    const result = summarizeDesktopSessions(sessions, new Map([
        ['measured', 'measured'],
        ['incomplete', 'incomplete'],
        ['earlier', 'earlier'],
    ]));

    assert.equal(result.desktopCount, 3);
    assert.equal(result.measuredCount, 2);
    assert.deepEqual(result.apiEstimate, { usd: -0.2, sessionCount: 1 });
    assert.equal(result.totals.netSaved, -19600);
    assert.equal(result.totals.grossSaved, 19900);
    assert.equal(result.totals.repayCost, 58654);
    assert.equal(result.totals.summaryCost, 680);
    assert.deepEqual(result.current, {
        lastSeen: Date.parse(measured.lastSeen),
        folds: { count: 2, retainedOnly: false },
        netSaved: -19717,
        savedUsd: -0.2,
        tokensSaved: null,
    });
});

test('Codex fold totals count Desktop and CLI ledger entries without summing inherited blocks', () => {
    const result = summarizeDesktopSessions([
        { id: 'desktop', clientHint: 'Codex Desktop/0.171', foldCount: 4, blocks: 2 },
        { clientHint: 'codex_cli_rs/0.171', blocks: 3 },
        { clientHint: 'Codex Desktop/0.171', blocks: 2 },
        { clientHint: 'Codex CLI/0.171', foldCount: 3, blocks: 1 },
        { clientHint: 'Codex CLI/0.171', foldCount: 0, blocks: 0 },
        { clientHint: 'Claude Code', foldCount: 900 },
        { clientHint: 'Codex relay', foldCount: 80 },
        { protocol: 'responses', blocks: 19 },
    ], new Map([['desktop', 'desktop']]));

    assert.equal(result.measuredCount, 0);
    assert.deepEqual(result.foldActivity, { sessionCount: 2, foldCount: 7 });
});

test('the latest Desktop session does not borrow savings from earlier records', () => {
    const recent = { id: 'recent', clientHint: 'Codex Desktop/0.171', lastSeen: 3000, blocks: 0, tokensSaved: 0 };
    const older = {
        id: 'older',
        clientHint: 'Codex Desktop/0.171',
        lastSeen: 2000,
        hasLedger: true,
        foldCount: 4,
        grossSaved: 200,
        repayCost: 50,
        summaryCost: 10,
        netSaved: 140,
        savedUsd: 0.1,
    };

    const result = summarizeDesktopSessions([
        older,
        { ...older, clientHint: 'codex_cli_rs/0.171', lastSeen: 4000 },
        recent,
    ], new Map([['recent', 'recent'], ['older', 'older']]));

    assert.equal(result.desktopCount, 2);
    assert.equal(result.measuredCount, 1);
    assert.equal(result.totals.netSaved, 140);
    assert.deepEqual(result.current, {
        lastSeen: 3000,
        folds: { count: 0, retainedOnly: true },
        netSaved: null,
        savedUsd: null,
        tokensSaved: 0,
    });
});

test('route evidence deduplicates inherited records and omits ambiguous or missing provenance', () => {
    const primary = '01a23026-f222-70a1-872a-ee99e2a94a01';
    const other = '01a23052-6763-7d71-beb5-7e3bd230bf9e';
    const forward = (record, native) => '2026-12-01T04:12:56.333 [info] [sess=' + record
        + '] [v=0.1.218] [codex-responses-ws] [conn=3] [session="' + native
        + '"] upstream send mode=full bytes=1600';
    const session = { clientHint: 'Codex Desktop/0.171', hasLedger: true, grossSaved: 200,
        netSaved: 140, repayCost: 50, summaryCost: 10, foldCount: 4, lastSeen: 1000 };
    const records = [
        { ...session, id: primary },
        { ...session, id: 'inherited', foldCount: 90, netSaved: 5000, lastSeen: 3000 },
        { ...session, id: 'ambiguous', lastSeen: 9000 },
        { ...session, id: 'missing', lastSeen: 8000 },
        { ...session, id: 'alias-without-primary', lastSeen: 2000 },
    ];
    const logs = [
        forward(primary, primary) + '\n' + forward('ambiguous', primary),
        [forward('inherited', primary), forward('ambiguous', other), forward('alias-without-primary', other)].join('\n'),
    ];
    const evidence = collectCodexRouteEvidence(logs, new Set(records.map(({ id }) => id)));
    const result = summarizeDesktopSessions(records, evidence);

    assert.equal(evidence.get('ambiguous'), null);
    assert.equal(result.desktopCount, 2);
    assert.equal(result.unresolvedDesktopCount, 2);
    assert.equal(result.measuredCount, 1);
    assert.equal(result.totals.netSaved, 140);
    assert.deepEqual(result.foldActivity, { sessionCount: 1, foldCount: 4 });
    assert.equal(result.current.lastSeen, 3000);
    assert.equal(result.current.netSaved, 140);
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
