import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { startNativePanel } from './native-panel.mjs';

const instance = '1234567890abcdef'.repeat(2);
const firstMode = { gateway: { source: 'plugin', mode: 'direct', generation: 1 } };

async function setup(t) {
    const root = await mkdtemp(join(tmpdir(), 'native-bili-panel-'));
    const directory = join(root, 'package', 'ui', '.runtime');
    const stateDirectory = join(root, 'receipts');
    const registry = join(root, 'plugins.json');
    let panel;
    t.after(async () => {
        await panel?.close();
        await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    });
    return {
        directory, stateDirectory, registry,
        async start(request, extra = {}) {
            await panel?.close();
            panel = await startNativePanel({ directory, stateDirectory, instance, request, optionsFile: null, ...extra });
            return panel;
        },
        async snapshot() {
            const source = await readFile(join(directory, 'panel-state.js'), 'utf8');
            const context = { window: {} };
            runInNewContext(source, context);
            return JSON.parse(JSON.stringify(context.window.codexBiliNativeSnapshot));
        },
    };
}

function command(path, fields = {}) {
    return { panelCommand: { id: randomBytes(16).toString('hex'), instance, issuedAt: Date.now(), path, ...fields } };
}

async function waitFor(check) {
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
        const result = await check();
        if (result) {
            return result;
        }
        await delay(50);
    }
    assert.fail('页面状态未在时限内刷新');
}

test('native page status and threshold are ready while statistics are still being read', async (t) => {
    const run = await setup(t);
    let finishSavings;
    const savings = new Promise((resolve) => {
        finishSavings = resolve;
    });
    t.after(() => finishSavings({ chats: [] }));
    const writes = [];
    await run.start(async (path, method) => {
        if (method === 'POST') {
            writes.push(path);
        }
        if (path === '/api/savings') {
            return savings;
        }
        return path === '/api/status' ? firstMode : { growthTokens: 50000 };
    });

    await waitFor(async () => (await run.snapshot()).reads.threshold?.ok);
    const early = await run.snapshot();
    assert.equal(early.reads.status.value.gateway.generation, 1);
    assert.equal(early.reads.savings, undefined);
    finishSavings({ chats: [{ title: '</script> 核对\u2028记录' }] });

    await waitFor(async () => (await run.snapshot()).reads.savings?.ok);
    const script = await readFile(join(run.directory, 'panel-state.js'), 'utf8');
    assert.equal(script.includes('</script>'), false);
    assert.equal((await run.snapshot()).reads.savings.value.chats[0].title, '</script> 核对\u2028记录');
    assert.deepEqual(writes, []);
});

test('only a fresh explicit native command from this instance executes, once across re-delivery and restarts', async (t) => {
    const run = await setup(t);
    const submitted = [];
    let mode = firstMode;
    const request = async (path, method, body, generation) => {
        if (method === 'POST') {
            submitted.push({ path, body, generation });
            mode = { gateway: { mode: 'compression', generation: 2 } };
            return { changed: true };
        }
        return path === '/api/status' ? mode : {};
    };
    const panel = await run.start(request);
    const click = command('/api/connect', { generation: 1 });
    const stale = command('/api/disconnect', { issuedAt: Date.now() - 300000 });
    const wrongInstance = command('/api/disconnect', { instance: '0'.repeat(32) });
    const badBody = command('/api/threshold/change', { body: '1000001,50000' });

    await Promise.all([panel.accept(click), panel.accept(click), panel.accept(stale), panel.accept(wrongInstance),
        panel.accept(badBody), panel.accept(command('/arbitrary'))]);
    const result = await run.snapshot();
    assert.equal(result.receipts.find((item) => item.id === click.panelCommand.id).state, 'done');
    assert.equal(result.reads.status.value.gateway.generation, 2);
    await run.start(request, { options: click });
    await waitFor(async () => (await run.snapshot()).receipts.some((item) => item.state === 'done'));
    assert.deepEqual(submitted, [{ path: '/api/connect', body: undefined, generation: 1 }]);
});

test('a restarted host can deliver an option through its installed registry without replaying it', async (t) => {
    const run = await setup(t);
    const clicks = [];
    const request = async (path, method) => {
        if (method === 'POST') {
            clicks.push(path);
            return { changed: true };
        }
        return path === '/api/status' ? firstMode : {};
    };
    const desired = command('/api/connect', { generation: 1 });
    const other = { spec: 'another-plugin', options: command('/api/disconnect') };
    await writeFile(run.registry, JSON.stringify({ plugins: [other] }));
    const panel = await run.start(request, { optionsFile: run.registry });
    await waitFor(async () => (await run.snapshot()).reads.status?.ok);
    assert.deepEqual(clicks, []);
    const entry = { spec: 'codex-bili-magpie-route@latest', options: desired };
    await writeFile(run.registry, JSON.stringify({ plugins: [other, entry] }));

    await waitFor(async () => (await run.snapshot()).receipts.some((receipt) => receipt.state === 'done'));
    await panel.accept(desired);
    assert.deepEqual(clicks, ['/api/connect']);
});

test('an interrupted native command has a visible failure and is never sent twice', async (t) => {
    const run = await setup(t);
    await mkdir(run.stateDirectory, { recursive: true });
    const call = command('/api/disconnect');
    const { id } = call.panelCommand;
    await writeFile(join(run.stateDirectory, id + '.json'), JSON.stringify({ id, state: 'pending' }));
    let writes = 0;
    const panel = await run.start(async (_path, method) => {
        if (method === 'POST') {
            writes++;
        }
        return {};
    });

    await panel.accept(call);
    const receipt = (await run.snapshot()).receipts.find((item) => item.id === id);
    assert.equal(receipt.error, 'command_interrupted');
    assert.equal(writes, 0);
});

test('the static page accepts a fresh protocol heartbeat and stays read-only with old or expired state', async () => {
    const source = await readFile(new URL('./ui/native-page.js', import.meta.url), 'utf8');
    const window = {};
    let snapshot;
    const requested = [];
    const document = {
        querySelector: () => ({ content: '__ROUTE_PAGE_TOKEN__' }),
        createElement: () => ({ remove() {} }),
        head: {
            appendChild(script) {
                requested.push(script.src);
                window.codexBiliNativeSnapshot = snapshot;
                queueMicrotask(script.onload);
            },
        },
    };
    runInNewContext(source, { window, document, setTimeout, clearTimeout, performance });
    const page = window.codexBiliNativePage;
    snapshot = { protocol: 1, instance, heartbeat: Date.now(), reads: { status: { ok: true, value: firstMode } } };
    assert.equal((await page.readSnapshot()).instance, instance);
    assert.equal((await page.call('/api/status', 'GET')).gateway.mode, 'direct');

    snapshot = { ...snapshot, protocol: 'panel-v22-queued' };
    assert.equal(await page.readSnapshot(), null);
    snapshot = { ...snapshot, protocol: 1, heartbeat: Date.now() - 20000 };
    assert.equal(await page.readSnapshot(), null);
    assert.ok(requested.every((uri) => /^\.runtime\/panel-state\.js\?t=\d+$/.test(uri)));
});
