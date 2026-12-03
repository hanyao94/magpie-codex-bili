import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createBiliClient } from './bili.mjs';
import { checkpointEntry, readCheckpointEntries } from './checkpoint-entry.mjs';
import { createGatewaySwitch, prepareCheckpoints } from './gateway-switch.mjs';
import {
    checkpointDigest,
    completedAnswer,
    ledgerDatabasePath,
    ledgerHandoff,
    MAX_CHECKPOINT_BYTES,
} from './ledger-checkpoint.mjs';
import { MAGPIE_ORIGIN } from './route-config.mjs';

const id = '019a3bbb-f751-79fb-8cf1-812fc7a4c6f0';
const otherId = '019a3bbb-f751-79fb-8cf1-812fc7a4c6f1';
const session = { id, protocol: 'responses', upstreamOrigin: MAGPIE_ORIGIN, requests: 13, foldCount: 3 };
const answer = 'The verified\nanswer.';
const anchor = checkpointDigest(answer);
const model = 'gpt-6.2-sol';

test('a deferred direct request refuses a newer gateway generation before preparation', async () => {
    let reads = 0;
    const gateway = createGatewaySwitch({
        fetcher: async (_url, options) => {
            assert.equal(options.method, undefined);
            reads++;
            return Response.json({ version: 1, mode: 'compression', generation: 9 });
        },
    });

    await assert.rejects(gateway.set('direct', { expectedGeneration: 7 }), { code: 'gateway_generation_changed' });
    assert.equal(reads, 1);
});
const entries = new Map([[anchor, { count: 1, text: answer, model }]]);
const completed = {
    type: 'message',
    role: 'assistant',
    status: 'completed',
    phase: 'final_answer',
    content: [{ type: 'output_text', text: answer }],
};
const sequence = [20, 2, 8, 1, 10, 11];

async function tempHome(context) {
    const home = await mkdtemp(join(tmpdir(), 'magpie-ledger-test-'));
    context.after(() => rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 }));
    return home;
}

function seedLedger(path) {
    const db = new DatabaseSync(path);
    db.exec(`
        CREATE TABLE sessions (session_id TEXT PRIMARY KEY, protocol TEXT, origin TEXT, namespace TEXT,
            tail_json TEXT, stats_json TEXT);
        CREATE TABLE messages (session_id TEXT, seq INTEGER, msg_id TEXT, role TEXT, kind TEXT, ref TEXT,
            ref_num INTEGER, content_hash TEXT, retired_at INTEGER, PRIMARY KEY(session_id, seq));
        CREATE TABLE content (hash TEXT PRIMARY KEY, algo TEXT, byte_len INTEGER, bytes BLOB);
        CREATE TABLE blocks (session_id TEXT, block_id TEXT, ord INTEGER, active INTEGER,
            start_seq INTEGER, end_seq INTEGER, start_ref INTEGER, end_ref INTEGER,
            covered_hash TEXT, payload_json TEXT);
    `);
    const snapshot = (seqs) => JSON.stringify({ tailFolded: false, tailSeqs: seqs });
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run(
        id, 'responses', MAGPIE_ORIGIN, 'proxy', snapshot(sequence), JSON.stringify({ requests: 11 }),
    );
    const stored = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const content = db.prepare('INSERT INTO content VALUES (?, ?, ?, ?)');
    function message(seq, ref, role, kind, item, retired = null, metadata = {}) {
        const bytes = Buffer.from(JSON.stringify({ id: 'id-' + seq, role, rawResponsesItem: item, ...metadata }));
        const hash = checkpointDigest(bytes);
        content.run(hash, 'sha256', bytes.length, bytes);
        stored.run(id, seq, 'id-' + seq, role, kind, 'm' + ref, ref, hash, retired);
    }
    message(20, 1, 'user', 'text', { type: 'message', role: 'user', content: 'Folded original' });
    message(2, 2, 'user', 'text', { type: 'message', role: 'user', content: 'Raw gap before answer' });
    message(8, 3, 'assistant', 'reasoning', { type: 'reasoning', summary: [] });
    message(1, 4, 'assistant', 'text', completed);
    message(10, 5, 'assistant', 'tool-call', { type: 'function_call', name: 'pendingCall', call_id: 'c1' });
    message(11, 6, 'tool', 'tool-result', { type: 'function_call_output', output: 'pendingOutput', call_id: 'c1' });
    message(7, 1, 'user', 'text', { type: 'message', role: 'user', content: 'Retired version' }, 100);
    function block(blockId, ord, start, end, startRef, endRef, members, summary) {
        const payload = {
            blockId,
            active: true,
            effectiveMessageIds: members.map((seq) => 'id-' + seq),
            directMessageIds: members.map((seq) => 'id-' + seq),
            summary,
            startRef: 'm' + startRef,
            endRef: 'm' + endRef,
        };
        db.prepare('INSERT INTO blocks VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)').run(
            id, blockId, ord, start, end, startRef, endRef, coveredHash(payload), JSON.stringify(payload),
        );
    }
    // Storage extrema 1..20 span a logical block whose last answer has storage seq 1 and ref m4.
    block('b1', 1, 1, 20, 1, 4, [20, 8, 1, 7], 'Summary through the prior answer');
    block('b2', 2, 8, 8, 3, 3, [8], 'Overlapping evidence');
    return { db, message, snapshot, block };
}

function coveredHash({ effectiveMessageIds, directMessageIds }) {
    return checkpointDigest(JSON.stringify({ effectiveMessageIds, directMessageIds }));
}

async function withEvidence(home, provider, records) {
    const dir = join(home, '.codex');
    await mkdir(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, 'state_5.sqlite'));
    try {
        db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, model_provider TEXT)');
        db.prepare('INSERT INTO threads VALUES (?, ?)').run(id, provider);
    } finally {
        db.close();
    }
    const usage = join(home, '.config', 'magpie', 'usage.jsonl');
    await mkdir(dirname(usage), { recursive: true });
    await writeFile(usage, records.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function success(ep, overrides = {}) {
    return {
        agent: 'codex', session: id, native_session: id, ep, status: 200, t: '2026-12-03T08:00:00Z', ...overrides,
    };
}

test('migrated entries require the latest successful request for the exact original ID', async (t) => {
    for (const [provider, entry] of [['openai', '/backend-api/codex'], ['magpie', '/v1']]) {
        const home = await tempHome(t);
        const endpoint = entry + '/responses';
        const earlier = entry === '/v1' ? '/backend-api/codex/responses' : '/v1/responses';
        await withEvidence(home, provider, [
            success(endpoint, {
                session: id.toUpperCase(), native_session: id.toUpperCase(), t: '2026-12-03T00:00:00.000000002-08:00',
            }),
            success(earlier, { t: '2026-12-03T08:00:00.000000001Z' }),
            success(earlier, { t: 'missing' }),
            success(earlier, { status: 429 }),
            success(earlier, { agent: 'other' }),
            success(earlier, { native_session: otherId }),
        ]);
        const found = await readCheckpointEntries(new Set([id]), { env: {}, home });
        assert.equal(checkpointEntry(id, [{ provider: 'crs' }], found), entry);
        assert.equal(checkpointEntry(id, [{ provider: 'crs' }, { provider }], found), entry);
        found.current.set(id, earlier.slice(0, -'/responses'.length));
        assert.equal(checkpointEntry(id, [{ provider }], found), null);
        found.current.clear();
        assert.equal(checkpointEntry(id, [{ provider: 'crs' }], found), null);
    }
});

test('a known historical entry survives missing optional data while unrelated providers are skipped', async (t) => {
    const home = await tempHome(t);
    const found = await readCheckpointEntries(new Set([id]), { env: {}, home });
    assert.equal(checkpointEntry(id, [{ provider: 'openai' }], found), '/backend-api/codex');
    assert.equal(checkpointEntry(id, [{ provider: 'magpie' }], found), '/v1');
    assert.equal(checkpointEntry(id, [{ provider: 'crs' }], found), undefined);
    assert.equal(checkpointEntry(id, [{ provider: 'openai' }, { provider: 'magpie' }], found), null);
});

test('equal request times at different endpoints are ambiguous until a newer original request', async (t) => {
    const home = await tempHome(t);
    const a = '/backend-api/codex/responses';
    const b = '/v1/responses';
    await withEvidence(home, 'openai', [success(a), success(b, { t: '2026-12-03T00:00:00-08:00' }), success(a)]);
    const args = [new Set([id]), { env: {}, home }];
    const tied = await readCheckpointEntries(...args);
    assert.equal(checkpointEntry(id, [{ provider: 'openai' }], tied), null);
    assert.equal(checkpointEntry(id, [{ provider: 'crs' }], tied), null);
    const log = join(home, '.config', 'magpie', 'usage.jsonl');
    await appendFile(log, JSON.stringify(success(a, { t: '2026-12-03T08:00:01Z' })) + '\n');
    const latest = await readCheckpointEntries(...args);
    assert.equal(checkpointEntry(id, [{ provider: 'crs' }], latest), '/backend-api/codex');
});

test('loss of an optional source preserves independent evidence and never proves a migration', async (t) => {
    const home = await tempHome(t);
    await withEvidence(home, 'magpie', [success('/v1/responses')]);
    await writeFile(join(home, '.codex', 'state_5.sqlite'), 'unreadable sqlite');
    const found = await readCheckpointEntries(new Set([id]), { env: {}, home });
    assert.equal(found.observed.get(id), '/v1');
    assert.equal(checkpointEntry(id, [{ provider: 'magpie' }], found), '/v1');
    assert.equal(checkpointEntry(id, [{ provider: 'openai' }], found), null);
    assert.equal(checkpointEntry(id, [{ provider: 'crs' }], found), null);
    const noUsage = await tempHome(t);
    await withEvidence(noUsage, 'magpie', []);
    const usage = join(noUsage, '.config', 'magpie', 'usage.jsonl');
    await rm(usage);
    await mkdir(usage);
    const current = await readCheckpointEntries(new Set([id]), { env: {}, home: noUsage });
    assert.equal(current.current.get(id), '/v1');
    assert.equal(checkpointEntry(id, [{ provider: 'openai' }], current), null);
    assert.equal(checkpointEntry(id, [{ provider: 'crs' }], current), null);
});

test('the running Bili instance selects its own ledger location', async (t) => {
    const home = await tempHome(t);
    const custom = join(home, 'named-instance');
    const path = join(home, '.config', 'billion-context', 'named.json');
    await mkdir(dirname(path), { recursive: true });
    const raw = JSON.stringify({ sessions: { dir: custom } });
    await writeFile(path, raw);
    const client = createBiliClient(async () => Response.json({ path, raw }), undefined, { home, env: {} });
    assert.equal(await ledgerDatabasePath(client, { env: {}, home }), join(custom, 'index.db'));
    const override = join(home, 'explicit');
    const overridePath = await ledgerDatabasePath(client, { env: { BILI_SESSIONS_DIR: override }, home });
    assert.equal(overridePath, join(override, 'index.db'));
    await assert.rejects(() => ledgerDatabasePath(client, { env: { BILI_SESSIONS_DIR: './relative' }, home }));
    await assert.rejects(() => ledgerDatabasePath(client, { env: { BILI_SESSIONS_DIR: '//other/share' }, home }));
    await writeFile(path, '{}');
    await assert.rejects(() => ledgerDatabasePath(client, { env: {}, home }));
    const defaults = createBiliClient(async () => Response.json({ path, raw: '{}' }), undefined, { home, env: {} });
    assert.equal(await ledgerDatabasePath(defaults, { env: { XDG_DATA_HOME: custom }, home }),
        join(custom, 'billion-context', 'sessions', 'index.db'));
});

test('the normal switch preserves an ongoing tool turn after a folded final in a migrated original chat', async (t) => {
    const home = await tempHome(t);
    await withEvidence(home, 'openai', [success('/backend-api/codex/responses')]);
    const ledger = join(home, 'index.db');
    seedLedger(ledger).db.close();
    const before = await readFile(ledger);
    const folder = join(home, '.codex', 'archived_sessions');
    await mkdir(folder, { recursive: true });
    const records = [
        { type: 'session_meta', payload: { id, model_provider: 'crs' } },
        { type: 'turn_context', payload: { model } },
        { type: 'response_item', payload: completed },
        { type: 'response_item', payload: { type: 'function_call_output', output: 'pendingOutput' } },
    ];
    const rollout = join(folder, 'rollout-2026-12-03-' + otherId + '.jsonl');
    await writeFile(rollout, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    let mode = { version: 1, generation: 0, mode: 'compression' };
    let body;
    const gatewayDir = join(home, 'gateway');
    const gateway = createGatewaySwitch({
        home,
        env: { BILI_SESSIONS_DIR: home, MAGPIE_CODEX_BILI_DIR: gatewayDir },
        pageSecret: Buffer.alloc(32, 42),
        bili: {
            sessionsForCheckpoint: async () => [session],
            sessionCheckpoint: async () => ({
                ...session,
                handoffTruncated: false,
                blockDetails: [{ active: true }],
                handoffMd: [
                    '# billion-context session handoff',
                    '- session id: ' + id,
                    '### tool',
                    '',
                    answer,
                ].join('\n'),
            }),
        },
        fetcher: async (_url, options) => {
            if (options.method === 'POST') {
                body = JSON.parse(options.body);
                mode = { ...mode, mode: body.mode, generation: 1 };
            }
            return Response.json(mode);
        },
    });
    assert.equal((await gateway.set('direct')).gateway.generation, 1);
    assert.deepEqual(body.unverified, []);
    const digest = body.checkpoints[id];
    const bytes = await readFile(join(gatewayDir, 'checkpoints', id + '-' + digest + '.json'));
    const saved = JSON.parse(bytes);
    assert.equal(checkpointDigest(bytes), digest);
    assert.equal(saved.entry, '/backend-api/codex');
    assert.equal(saved.anchor, anchor);
    assert.equal(saved.requests, 11);
    assert.equal(saved.model, model);
    const summary = saved.handoff.indexOf('Summary through the prior answer');
    const rawGap = saved.handoff.indexOf('Raw gap before answer');
    assert.ok(summary >= 0 && rawGap > summary && saved.handoff.indexOf('Overlapping evidence') > rawGap);
    assert.equal(saved.handoff.match(/Summary through the prior answer/g).length, 1);
    assert.doesNotMatch(saved.handoff, /pendingCall|pendingOutput|Folded original|Retired version/);
    assert.deepEqual(await readFile(ledger), before);
});

test('an uncovered completed answer uses its exact raw item and maintains snapshot order', async (t) => {
    const path = join(await tempHome(t), 'index.db');
    const { db } = seedLedger(path);
    db.prepare('DELETE FROM blocks WHERE block_id = ?').run('b1');
    db.close();
    const saved = ledgerHandoff(path, session, entries);
    assert.equal(saved.anchor, anchor);
    assert.match(saved.handoff, /Folded original[\s\S]+Raw gap before answer[\s\S]+Overlapping evidence/);
    assert.ok(saved.handoff.endsWith(JSON.stringify(completed) + '\n'));
    assert.doesNotMatch(saved.handoff, /pendingOutput/);
});

test('a more recent native final can still be pending in the persisted ledger', async (t) => {
    const path = join(await tempHome(t), 'index.db');
    seedLedger(path).db.close();
    const newer = 'A new final after the last persisted request';
    const native = new Map(entries);
    native.set(checkpointDigest(newer), { model, text: newer, count: 1 });
    const saved = ledgerHandoff(path, session, native);
    assert.equal(saved.anchor, anchor);
    assert.doesNotMatch(saved.handoff, /new final|pendingOutput/);
});

test('assistant anchors use the same Unicode whitespace as the gateway', () => {
    const content = [{ type: 'output_text', text: '\u0085text\uFEFF\u3000' }];
    assert.equal(completedAnswer({ ...completed, content }), 'text\uFEFF');
    assert.equal(completedAnswer({ ...completed, phase: 'commentary' }), '');
    assert.equal(completedAnswer({ ...completed, status: 'in_progress' }), '');
});

function secondAnswer(fixture, extra) {
    const newer = 'A later complete answer';
    fixture.message(6, 8, 'assistant', 'text', { ...completed, content: [{ type: 'output_text', text: newer }] });
    fixture.db.prepare('UPDATE sessions SET tail_json = ?').run(fixture.snapshot([...sequence, ...extra, 6]));
    const candidates = new Map(entries);
    candidates.set(checkpointDigest(newer), { count: 1, text: newer, model });
    return candidates;
}

test('candidate selection uses chronological snapshot order and accepts a later proven final', async (t) => {
    const path = join(await tempHome(t), 'index.db');
    const fixture = seedLedger(path);
    const candidates = secondAnswer(fixture, []);
    fixture.db.close();
    const saved = ledgerHandoff(path, session, candidates);
    assert.equal(saved.anchor, checkpointDigest('A later complete answer'));
    assert.match(saved.handoff, /pendingCall[\s\S]+pendingOutput[\s\S]+A later complete answer/);
});

for (const [name, value, metadata] of [
    ['a media CAS object', [{ type: 'input_image', image_url: { $media: '0'.repeat(64) } }]],
    ['a media CAS data URL', [{
        type: 'input_image',
        image_url: 'data:image/png;base64,{$media:' + 'a'.repeat(64) + '}',
    }]],
    ['a canonical image reference', 'Image attachment', { imageBase64: { $media: 'a'.repeat(64) } }],
    ['a prefix whose escaped checkpoint exceeds 2 MiB', '"'.repeat(600_000)],
    ['an unavailable raw row', null],
]) {
    test('a later final with ' + name + ' falls back to the last complete prefix', async (t) => {
        const path = join(await tempHome(t), 'index.db');
        const fixture = seedLedger(path);
        const item = { type: 'message', role: 'user', content: value ?? 'Missing' };
        fixture.message(16, 7, 'user', 'text', item, null, metadata);
        if (value === null) {
            fixture.db.exec('DELETE FROM content WHERE hash = (SELECT content_hash FROM messages WHERE seq = 16)');
        }
        const candidates = secondAnswer(fixture, [16]);
        const laterOnly = new Map(candidates);
        laterOnly.delete(anchor);
        fixture.db.close();
        assert.throws(() => ledgerHandoff(path, session, laterOnly));
        const saved = ledgerHandoff(path, session, candidates);
        assert.equal(saved.anchor, anchor);
        assert.doesNotMatch(saved.handoff, /pendingCall|pendingOutput|\$media|A later complete answer/);
    });
}

test('a later block with unknown members only permits an independently covered earlier prefix', async (t) => {
    const path = join(await tempHome(t), 'index.db');
    const fixture = seedLedger(path);
    const candidates = secondAnswer(fixture, []);
    fixture.block('b3', 3, 6, 11, 5, 8, [10, 11, 6, 99], 'Unverifiable newer summary');
    fixture.db.close();
    const saved = ledgerHandoff(path, session, candidates);
    assert.equal(saved.anchor, anchor);
    assert.doesNotMatch(saved.handoff, /Unverifiable newer summary/);
});

function exported(thread = id, content = answer) {
    return {
        ...session,
        id: thread,
        handoffTruncated: false,
        blockDetails: [{ active: true }],
        handoffMd: ['# billion-context session handoff', '- session id: ' + thread, '', '### assistant', '', content]
            .join('\n'),
    };
}

async function nativePage(home, thread = id, metadata = {}, item = completed, turnModel = model) {
    const dir = join(home, '.codex', 'sessions');
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'rollout-long-' + thread + '.jsonl');
    const records = [
        { type: 'session_meta', payload: { id: thread, model_provider: 'openai', ...metadata } },
        { type: 'turn_context', payload: { model: turnModel } },
        { type: 'response_item', payload: item },
    ];
    await writeFile(path, records.map((row) => JSON.stringify(row)).join('\n') + '\n');
    return path;
}

async function prepare(home, overrides = {}, signal = AbortSignal.timeout(30_000)) {
    const root = join(home, 'gateway');
    const bili = {
        sessionsForCheckpoint: async () => [session],
        sessionCheckpoint: async (thread) => exported(thread),
        checkpointSessionsDirectory: async () => home,
        ...overrides,
    };
    return prepareCheckpoints(bili, { env: { MAGPIE_CODEX_BILI_DIR: root }, home }, signal);
}

test('an oversized serialized export falls back to the same chat ledger', async (t) => {
    const home = await tempHome(t);
    await nativePage(home);
    seedLedger(join(home, 'index.db')).db.close();
    const detail = exported(id, '"'.repeat(1_050_000) + '\n' + answer);
    assert.ok(Buffer.byteLength(detail.handoffMd) < MAX_CHECKPOINT_BYTES);
    const result = await prepare(home, { sessionCheckpoint: async () => detail });
    const path = join(home, 'gateway', 'checkpoints', id + '-' + result.checkpoints[id] + '.json');
    const saved = JSON.parse(await readFile(path));
    assert.equal(saved.anchor, anchor);
    assert.equal(saved.requests, 11);
    assert.ok(saved.handoff.includes('Summary through the prior answer'));
});

test('the online export matches Go Unicode trimming and enforces the model identifier byte limit', async (t) => {
    const home = await tempHome(t);
    const item = { ...completed, content: [{ type: 'output_text', text: '\u0085padded\uFEFF\u0085' }] };
    const detail = { sessionCheckpoint: async () => exported(id, 'padded\uFEFF\u0085') };
    await nativePage(home, id, {}, item);
    assert.match((await prepare(home, detail)).checkpoints[id], /^[0-9a-f]{64}$/);
    await nativePage(home, id, {}, item, '名'.repeat(86));
    assert.deepEqual(await prepare(home, detail), { checkpoints: {}, unverified: [id] });
});

test('a transient config read failure for one session lets the next read its own ledger', async (t) => {
    const home = await tempHome(t);
    await nativePage(home);
    await nativePage(home, otherId);
    seedLedger(join(home, 'index.db')).db.close();
    let reads = 0;
    const result = await prepare(home, {
        sessionsForCheckpoint: async () => [{ ...session, id: otherId }, session],
        sessionCheckpoint: async () => ({}),
        checkpointSessionsDirectory: async () => {
            reads++;
            if (reads === 1) {
                throw new Error('config temporarily unavailable');
            }
            return home;
        },
    });
    assert.equal(reads, 2);
    assert.deepEqual(result.unverified, [otherId]);
    assert.match(result.checkpoints[id], /^[0-9a-f]{64}$/);
});

test('an evidenced original chat with no native page remains unverified', async (t) => {
    const home = await tempHome(t);
    await withEvidence(home, 'openai', [success('/backend-api/codex/responses')]);
    assert.deepEqual(await prepare(home), { checkpoints: {}, unverified: [id] });
});

test('metadata can exceed 64 KiB but is bounded, and a truncated page cannot establish uniqueness', async (t) => {
    const home = await tempHome(t);
    await withEvidence(home, 'openai', [success('/backend-api/codex/responses')]);
    await nativePage(home, id, { info: 'x'.repeat(96 * 1024) });
    assert.match((await prepare(home)).checkpoints[id], /^[0-9a-f]{64}$/);
    const path = await nativePage(home, id, { info: 'x'.repeat(2 * 1024 * 1024) });
    assert.deepEqual(await prepare(home), { checkpoints: {}, unverified: [id] });
    await nativePage(home);
    await appendFile(path, '{"type":"response_item","payload":');
    assert.deepEqual(await prepare(home), { checkpoints: {}, unverified: [id] });
    await assert.rejects(() => prepare(home, {}, AbortSignal.abort()), { name: 'AbortError' });
});

test('a duplicated final outside the last 32 MiB of a page remains ambiguous', async (t) => {
    const home = await tempHome(t);
    const path = await nativePage(home);
    const filler = JSON.stringify({ type: 'event_msg', payload: 'x'.repeat(256 * 1024) }) + '\n';
    for (let count = 0; count < 129; count++) {
        await appendFile(path, filler);
    }
    const recent = [{ type: 'turn_context', payload: { model } }, { type: 'response_item', payload: completed }];
    await appendFile(path, recent.map((record) => JSON.stringify(record)).join('\n') + '\n');
    assert.deepEqual(await prepare(home), { checkpoints: {}, unverified: [id] });
});

const variants = [
    ['a repeated native final', () => {}, new Map([[anchor, { model, text: answer, count: 2 }]])],
    ['a repeated ledger final', ({ db, message, snapshot }) => {
        message(12, 7, 'assistant', 'text', completed);
        db.prepare('UPDATE sessions SET tail_json = ?').run(snapshot([...sequence, 12]));
    }],
    ['a stale or missing original', ({ db }) => {
        db.exec('DELETE FROM content WHERE hash = (SELECT content_hash FROM messages WHERE seq = 2)');
    }],
    ['an unverifiable content digest', ({ db }) => {
        db.exec(`UPDATE content SET bytes = zeroblob(byte_len)
            WHERE hash = (SELECT content_hash FROM messages WHERE seq = 2)`);
    }],
    ['a block whose declared end disagrees with the folded final', ({ db }) => {
        db.exec("UPDATE blocks SET end_ref = 99 WHERE block_id = 'b1'");
    }],
    ['missing storage coordinates', ({ db }) => {
        db.exec("UPDATE blocks SET start_seq = NULL WHERE block_id = 'b1'");
    }],
    ['a storage coordinate belonging to another message', ({ db }) => {
        db.exec("UPDATE blocks SET end_seq = 10 WHERE block_id = 'b1'");
    }],
    ['changed effective membership under the old Bili coverage hash', ({ db }) => {
        const data = JSON.parse(db.prepare("SELECT payload_json FROM blocks WHERE block_id = 'b1'").get().payload_json);
        data.effectiveMessageIds.push('id-2');
        db.prepare("UPDATE blocks SET payload_json = ? WHERE block_id = 'b1'").run(JSON.stringify(data));
    }],
    ['changed direct membership under the old Bili coverage hash', ({ db }) => {
        const data = JSON.parse(db.prepare("SELECT payload_json FROM blocks WHERE block_id = 'b1'").get().payload_json);
        data.directMessageIds.pop();
        db.prepare("UPDATE blocks SET payload_json = ? WHERE block_id = 'b1'").run(JSON.stringify(data));
    }],
    ['a model identifier exceeding 256 UTF-8 bytes', () => {}, new Map([[anchor, {
        count: 1, text: answer, model: '名'.repeat(86),
    }]])],
    ['a compressed block covering a later live action', ({ db }) => {
        const row = db.prepare("SELECT payload_json FROM blocks WHERE block_id = 'b1'").get();
        const payload = JSON.parse(row.payload_json);
        payload.effectiveMessageIds.push('id-10');
        db.prepare("UPDATE blocks SET payload_json = ?, covered_hash = ? WHERE block_id = 'b1'").run(
            JSON.stringify(payload), coveredHash(payload),
        );
    }],
    ['an incomplete snapshot sequence', ({ db, snapshot }) => {
        db.prepare('UPDATE sessions SET tail_json = ?').run(snapshot(sequence.filter((seq) => seq !== 2)));
    }],
    ['a folded projection', ({ db }) => {
        db.prepare('UPDATE sessions SET tail_json = ?').run(JSON.stringify({ tailFolded: true, tailSeqs: sequence }));
    }],
    ['a different upstream', ({ db }) => {
        db.exec("UPDATE sessions SET origin = 'https://example.test'");
    }],
    ['an oversized raw prefix', ({ db, message, snapshot }) => {
        message(12, 8, 'user', 'text', { type: 'message', role: 'user', content: 'x'.repeat(MAX_CHECKPOINT_BYTES) });
        db.prepare('UPDATE sessions SET tail_json = ?').run(snapshot([12, ...sequence]));
    }, entries, 'checkpoint_over_budget'],
];

for (const [name, change, candidates = entries, code = 'checkpoint_unverified'] of variants) {
    test('ledger recovery refuses ' + name, async (t) => {
        const path = join(await tempHome(t), 'index.db');
        const fixture = seedLedger(path);
        change(fixture);
        fixture.db.close();
        assert.throws(() => ledgerHandoff(path, session, candidates), { code });
    });
}
