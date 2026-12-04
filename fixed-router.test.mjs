import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { identifyOwner, notifyOwner } from './daemon-owner.mjs';
import { userPanelPort } from './index.mjs';
import { createFixedState } from './fixed-state.mjs';
import { restoreHistory } from './fixed-history.mjs';
import { startIndependentDaemon } from './route-daemon.mjs';
import { checkRouteHealth, createRouteConfig, RouteError } from './route-config.mjs';
import { createPanelController } from './panel-controller.mjs';

const session = '10000000-0000-4000-8000-000000000001';
const answer = (text) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const user = (text) => ({ role: 'user', content: [{ type: 'input_text', text }] });
const entry = '/backend-api/codex';
const secret = Buffer.alloc(32, 41);
const sum = (value) => createHash('sha256').update(value).digest('hex');
const direct = 'http://127.0.0.1:3425';
const oldPrefix = 'http://127.0.0.1:8787/bili/';
const original = Buffer.from('\uFEFFopenai_base_url = "' + direct + entry + '" # note\r\n[model_providers.magpie]\r\n'
    + "base_url = '" + direct + "/v1'\r\n");
let fakeSequence = 0;

async function fixture(t, initial = original) {
    const root = await mkdtemp(join(tmpdir(), 'independent-route-'));
    const config = join(root, 'config.toml');
    const env = { CODEX_HOME: root, LOCALAPPDATA: join(root, 'data'), MAGPIE_CODEX_BILI_DIR: join(root, 'gateway') };
    await writeFile(config, initial);
    const calls = [];
    let cancelled = false;
    let healthy = true;
    let owner;
    const accept = [];
    function upstream(mode) {
        return Bun.serve({
            hostname: '127.0.0.1', port: 0, idleTimeout: 0,
            async fetch(request, server) {
                const url = new URL(request.url);
                if (request.headers.get('upgrade') === 'websocket') {
                    server.upgrade(request, { data: { path: url.pathname, auth: request.headers.get('authorization') } });
                    return;
                }
                const body = request.method === 'POST' ? await request.json() : null;
                calls.push({ mode, path: url.pathname + url.search, method: request.method, body, auth: request.headers.get('authorization') });
                if (body?.hold) {
                    return new Response(new ReadableStream({
                        start(controller) { controller.enqueue(new TextEncoder().encode('data: {}\n\n')); },
                        cancel() { cancelled = true; },
                    }), { headers: { 'Content-Type': 'text/event-stream' } });
                }
                if (!body) {
                    return Response.json({ name: 'magpie', proof: url.searchParams.get('self') });
                }
                const response = { id: 'response-' + ++fakeSequence, object: 'response', status: 'completed',
                    output: [answer('fixture ' + mode)] };
                if (body.stream) {
                    const event = JSON.stringify({ type: 'response.completed', response });
                    return new Response('event: response.completed\ndata: ' + event + '\n\n', {
                        headers: { 'content-type': 'text/event-stream' },
                    });
                }
                return Response.json(response);
            },
            websocket: {
                message(ws, text) {
                    const body = JSON.parse(text);
                    calls.push({ mode, path: ws.data.path, body, auth: ws.data.auth, ws: true });
                    const id = 'ws-' + ++fakeSequence;
                    const item = body.toolsRequested ? { type: 'function_call', call_id: 'call-test',
                        name: 'fixture', arguments: '{}' } : answer('fixture ' + mode);
                    ws.send(JSON.stringify({ type: 'response.created', response: { id } }));
                    ws.send(JSON.stringify({ type: 'response.output_item.done', output_index: 0, item }));
                    ws.send(JSON.stringify({ type: 'response.completed', response: { id, output: [item] } }));
                },
            },
        });
    }
    const magpie = upstream('direct');
    const bili = upstream('compression');
    const opts = { port: 0, routePort: 0, env, home: root, pageSecret: secret,
        magpieOrigin: magpie.url.origin, biliOrigin: bili.url.origin, optionsFile: null,
        bili: { async sessionsForCheckpoint() { return []; } },
        fetcher: async () => new Response(null, { status: 404 }),
        health: async () => ({ magpie: true, fullPath: healthy, billionContext: healthy }),
        startNative: async () => ({ accept(value) { accept.push(value); }, close() {} }),
    };
    owner = await startIndependentDaemon(opts);
    t.after(async () => {
        await owner.close();
        await Promise.all([magpie.stop(true), bili.stop(true)]);
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    return { owner, calls, config, root, env, opts, accept, magpie, bili,
        offline() { healthy = false; }, cancelled: () => cancelled };
}

test('a turn during failed first-use validation stays on the committed generation', async (t) => {
    const { owner } = await fixture(t);
    const state = owner.router.state;
    const identity = { session, turn: 'during-first-use' };
    const input = { input: [user('first turn')] };
    await assert.rejects(state.connect(0, async () => {
        assert.equal(state.status().mode, 'direct');
        const pending = await state.pick(identity, entry, input, session);
        assert.equal(pending.mode, 'direct');
        assert.equal(pending.generation, 0);
        throw new RouteError('route_conflict');
    }), { code: 'route_conflict' });
    assert.equal(state.status().generation, 0);
    const continuation = await state.pick(identity, entry, input, session);
    assert.equal(continuation.mode, 'direct');
    assert.equal(continuation.generation, 0);
});

test('rollback can be retried after the operating system rejects unregistering the login job', async (t) => {
    const { opts, config, owner } = await fixture(t);
    let refuseRemoval = true;
    const controller = createPanelController({
        ...opts, fixedRouter: owner.router, fixedPrefix: owner.router.prefix,
        setLogin: async (enabled) => {
            if (!enabled && refuseRemoval) {
                throw new RouteError('route_login_unavailable');
            }
        },
    });
    await controller.request('/api/adopt', 'POST');
    const adopted = await readFile(config);
    await assert.rejects(controller.request('/api/rollback', 'POST'), { code: 'route_login_unavailable' });
    assert.equal((await controller.request('/api/status')).migration.canRollback, true);
    assert.deepEqual(await readFile(config), adopted);
    refuseRemoval = false;
    await controller.request('/api/rollback', 'POST');
    assert.deepEqual(await readFile(config), original);
});

test('a foreign health response leaves first-use diagnostics accessible', async (t) => {
    const { opts, owner, config } = await fixture(t);
    const health = () => checkRouteHealth(async (url) => {
        if (url === direct + '/') {
            return Response.json({ name: 'magpie' });
        }
        return Response.json({ ok: true });
    });
    const controller = createPanelController({
        ...opts, fixedRouter: owner.router, fixedPrefix: owner.router.prefix, health,
        prepareProxy: async () => { throw new RouteError('proxy_port_occupied'); },
    });
    const snapshot = await controller.request('/api/status');
    assert.deepEqual(snapshot.health, { billionContext: false, fullPath: false, magpie: true });
    assert.equal(snapshot.migration.canEnable, true);
    await assert.rejects(controller.request('/api/connect', 'POST'), { code: 'proxy_port_occupied' });
    assert.deepEqual(await readFile(config), original);
});

function socketClient(address) {
    const ws = new WebSocket(address.replace('http:', 'ws:'), { headers: { 'session-id': session,
        authorization: 'Bearer fixture-only' } });
    const opened = new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
    });
    return {
        ws,
        async turn(body) {
            await opened;
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => finish(new Error('Timed out waiting for a terminal frame')), 4500);
                function finish(error, event) {
                    clearTimeout(timer);
                    ws.removeEventListener('message', receive);
                    ws.removeEventListener('close', closed);
                    if (error) {
                        reject(error);
                    } else {
                        resolve(event);
                    }
                }
                function closed() { finish(new Error('Socket closed')); }
                function receive({ data }) {
                    const event = JSON.parse(data);
                    if (event.type === 'error' || event.type === 'response.completed') {
                        finish(null, event);
                    }
                }
                ws.addEventListener('message', receive);
                ws.addEventListener('close', closed, { once: true });
                ws.send(JSON.stringify({ type: 'response.create', model: 'gpt-6.2-sol', ...body }));
            });
        },
    };
}

test('explicit adoption migrates both stock or legacy entries once and rollback verifies the exact backed-up bytes', async (t) => {
    for (const source of [original, Buffer.from(original.toString().replaceAll(direct, oldPrefix + direct))]) {
        const f = await fixture(t, source);
        const api = f.owner.server.panelRequest;
        const prefix = f.owner.router.prefix;
        assert.equal((await api('/api/status')).migration.canAdopt, true);
        assert.deepEqual(await readFile(f.config), source);
        assert.equal((await api('/api/adopt', 'POST')).changed, true);
        const after = await readFile(f.config);
        assert.deepEqual(after, Buffer.from(original.toString().replaceAll(direct, prefix)));
        assert.equal((await api('/api/adopt', 'POST')).changed, false);
        const status = await api('/api/status');
        assert.equal(status.migration.canRollback, true);
        assert.equal(status.gateway.mode, source === original ? 'direct' : 'compression');
        assert.equal(status.gateway.activeMode, null);
        assert.equal(status.gateway.pendingReload, true);
        await writeFile(f.config, Buffer.concat([after, Buffer.from('# concurrent\n')]));
        await assert.rejects(api('/api/rollback', 'POST'), /route_conflict/);
        await writeFile(f.config, after);
        assert.equal((await api('/api/rollback', 'POST')).changed, true);
        assert.deepEqual(await readFile(f.config), source);
    }
});

test('direct, compressed HTTP/SSE, native compact, auth and reachability proof use the selected loopback chain', async (t) => {
    const f = await fixture(t);
    const { router } = f.owner;
    const api = f.owner.server.panelRequest;
    await api('/api/adopt', 'POST');
    const headers = { 'session-id': session, authorization: 'Bearer fixture-only', 'content-type': 'application/json' };
    async function post(suffix, body) {
        const response = await fetch(router.prefix + suffix, { method: 'POST', headers, body: JSON.stringify(body) });
        assert.equal(response.status, 200, await response.clone().text());
        return response;
    }
    const first = await (await post(entry + '/responses', { model: 'gpt-6.2-sol', input: [user('one')] })).json();
    assert.equal((await api('/api/status')).gateway.activeMode, 'direct');
    await api('/api/connect', 'POST');
    assert.equal((await api('/api/status')).gateway.activeMode, null);
    const compressed = await post(entry + '/responses', {
        input: [user('two')], model: 'gpt-6.2-sol', stream: true, previous_response_id: first.id,
    });
    assert.match(await compressed.text(), /response.completed/);
    assert.equal(f.calls.at(-1).path, '/bili/' + f.magpie.url.origin + entry + '/responses');
    assert.equal(f.calls.at(-1).auth, 'Bearer fixture-only');
    assert.equal(f.calls.at(-1).body.input.length, 3);
    assert.equal(f.calls.at(-1).body.previous_response_id, undefined);
    assert.deepEqual(await (await fetch(router.prefix + '/?self=fixture')).json(), { name: 'magpie', proof: 'fixture' });
    assert.equal(f.calls.at(-1).mode, 'direct');
    f.offline();
    await api('/api/disconnect', 'POST');
    await post('/v1/responses/compact', { model: 'gpt-6.2-sol', input: [{ type: 'compaction_trigger' }] });
    assert.equal(f.calls.at(-1).path, '/v1/responses/compact');
    assert.equal(f.calls.at(-1).mode, 'direct');
    assert.equal((await api('/api/status')).gateway.activeMode, 'direct');
    const rejected = await fetch(router.prefix + '/v1/models', { headers: { Origin: 'https://fixture.invalid' } });
    assert.equal(rejected.status, 403);
    assert.equal((await fetch(router.prefix + '/bili/http://fixture.invalid/')).status, 404);
    const stream = await fetch(router.prefix + entry + '/responses', { method: 'POST', headers,
        body: JSON.stringify({ input: [user('cancel')], model: 'gpt-6.2-sol', hold: true }) });
    const reader = stream.body.getReader();
    await reader.read();
    await reader.cancel();
    for (let n = 0; n < 30 && !f.cancelled(); n++) {
        await wait(30);
    }
    assert.equal(f.cancelled(), true);
});

test('one open Responses WebSocket switches on the next user turn and keeps tool continuations with their call', async (t) => {
    const f = await fixture(t);
    const router = f.owner.router;
    const ws = socketClient(router.prefix + entry + '/responses');
    t.after(() => ws.ws.close());
    const a = await ws.turn({ input: [user('one')], toolsRequested: true, client_metadata: { turn_id: 'turn-one' } });
    assert.equal(a.type, 'response.completed', JSON.stringify(a));
    await router.state.set('compression');
    const b = await ws.turn({ input: [{ type: 'function_call_output', call_id: 'call-test', output: 'ok' }],
        previous_response_id: a.response.id, client_metadata: { turn_id: 'turn-one' } });
    assert.equal(b.type, 'response.completed', JSON.stringify(b));
    assert.equal(f.calls.at(-1).mode, 'direct');
    const c = await ws.turn({ input: [user('two')], previous_response_id: b.response.id,
        client_metadata: { turn_id: 'turn-two' } });
    assert.equal(c.type, 'response.completed', JSON.stringify(c));
    assert.deepEqual(f.calls.map(({ mode }) => mode), ['direct', 'direct', 'compression']);
    assert.deepEqual(f.calls[2].body.input.map((item) => item.type ?? item.role),
        ['user', 'function_call', 'function_call_output', 'message', 'user']);
    assert.equal(f.calls[2].body.previous_response_id, undefined);
    await router.state.set('direct');
    const d = await ws.turn({ previous_response_id: c.response.id, input: [user('three')] });
    assert.equal(d.type, 'response.completed', JSON.stringify(d));
    assert.equal(f.calls.at(-1).mode, 'direct');
    assert.equal(f.calls.length, 4);
    assert.equal(f.calls.every(({ ws, auth }) => ws && auth === 'Bearer fixture-only'), true);
    const rejected = await ws.turn({ previous_response_id: 'never-received', input: [user('invalid')] });
    assert.equal(rejected.error.code, 'previous_response_not_found');
    assert.equal(f.calls.length, 4);
});

test('owner challenge and command are bound to the listening instance and installation key', async (t) => {
    const f = await fixture(t);
    const port = f.owner.server.address().port;
    const identity = await identifyOwner(port, secret);
    assert.equal(identity?.version, '0.1.26');
    assert.equal(await identifyOwner(port, Buffer.alloc(32)), null);
    await notifyOwner(port, secret, identity.instance, 'options', { action: 'synthetic' });
    assert.deepEqual(f.accept, [{ action: 'synthetic' }]);
    await assert.rejects(notifyOwner(port, Buffer.alloc(32), identity.instance, 'options', { action: 'wrong' }));
    assert.equal(f.accept.length, 1);
    const remoteStatus = await notifyOwner(port, secret, identity.instance, 'request',
        { path: '/api/status', method: 'GET' });
    assert.equal(remoteStatus.migration.reason, 'fixed_entry_available');
});

test('a registered custom control port is distinguished from a discovery host port', async (t) => {
    const f = await fixture(t);
    const file = join(f.root, 'plugins.json');
    await writeFile(file, JSON.stringify({ plugins: [
        { spec: 'npm:codex-bili-magpie-route@0.1.25', options: { port: 46464 } },
        { spec: 'another-package', options: { port: 49494 } },
    ] }));
    assert.equal(await userPanelPort(46464, f.root, file), true);
    assert.equal(await userPanelPort(49494, f.root, file), false);
});

test('the first independent process reuses verified legacy digest references and never changes the old mode file', async (t) => {
    const f = await fixture(t);
    const directory = f.env.MAGPIE_CODEX_BILI_DIR;
    await mkdir(directory, { recursive: true });
    const digest = sum('fixture-checkpoint');
    const bytes = JSON.stringify({ version: 1, mode: 'direct', generation: 9, checkpoints: { [session]: digest } });
    await writeFile(join(directory, 'mode.json'), bytes);
    const state = await createFixedState({ directories: { env: f.env, home: f.root }, bili: {} });
    const selected = await state.pick({ session, turn: 'synthetic' }, entry, { input: [] }, 'synthetic');
    assert.equal(selected.checkpoint, digest);
    assert.equal(await readFile(join(directory, 'mode.json'), 'utf8'), bytes);
    await writeFile(join(directory, 'independent-mode.json'), 'null');
    await assert.rejects(createFixedState({ directories: { env: f.env, home: f.root } }), /gateway_state_unavailable/);
});

test('restoration validates content address, session, entry, a unique completed answer and tool boundaries', async (t) => {
    const f = await fixture(t);
    const saved = { version: 1, sessionId: session, entry, model: 'gpt-6.2-sol', requests: 2,
        anchor: sum('done'), handoff: 'verified synthetic handoff' };
    const bytes = JSON.stringify(saved);
    const digest = sum(bytes);
    const directory = f.env.MAGPIE_CODEX_BILI_DIR;
    await mkdir(join(directory, 'checkpoints'), { recursive: true });
    const file = join(directory, 'checkpoints', session + '-' + digest + '.json');
    await writeFile(file, bytes);
    const state = { checkpoints: { [session]: digest } };
    const marker = { type: 'compaction', encrypted_content: 'bili:acp:synthetic' };
    const base = { model: 'gpt-6.2-sol', previous_response_id: 'older', input: [marker, answer('done'), user('new')] };
    const restore = (body, point = entry) => restoreHistory(body, { session }, point, state, directory, f.root);
    const result = await restore(base);
    assert.deepEqual(result.input, [answer('verified synthetic handoff'), user('new')]);
    assert.equal(result.previous_response_id, undefined);
    await assert.rejects(restore(base, '/v1'), /checkpoint_unverified/);
    await assert.rejects(restore({ ...base, input: [marker, answer('done'), answer('done')] }), /checkpoint_unverified/);
    const call = { type: 'function_call', call_id: 'cut' };
    const output = { type: 'function_call_output', call_id: 'cut' };
    await assert.rejects(restore({ ...base, input: [marker, call, answer('done'), output] }), /checkpoint_tool_boundary/);
    await assert.rejects(restore({ ...base, model: 'unknown' }), /checkpoint_over_budget/);
    await writeFile(file, bytes + ' ');
    await assert.rejects(restore(base), /checkpoint_unverified/);
    const native = { ...base, input: [{ type: 'compaction', encrypted_content: 'native-test-seal' }, user('new')] };
    assert.equal(await restore(native), native);
});

test('unknown configuration refuses migration and never writes a backup', async (t) => {
    const f = await fixture(t, Buffer.from(original.toString().replace(direct, 'http://fixture.invalid')));
    const config = createRouteConfig({ env: f.env, home: f.root, platform: 'win32' });
    const originalBytes = await readFile(f.config);
    await assert.rejects(config.switch('adopt'), /route_conflict/);
    assert.deepEqual(await readFile(f.config), originalBytes);
});
