import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { brotliCompress, deflate, gzip, zstdCompress } from 'node:zlib';
import { startFixedRouter } from './fixed-router.mjs';
import { createResponseHistory } from './fixed-history.mjs';

test('compressed Codex requests use the decoded budget and retain their original bytes', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codex-route-body-'));
    const upstreamBodies = [];
    const upstream = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(request) {
            upstreamBodies.push({ bytes: Buffer.from(await request.arrayBuffer()), encoding: request.headers.get('content-encoding') });
            return Response.json({ id: 'resp-body-limit', output: [] });
        },
    });
    const limit = 2048;
    const router = await startFixedRouter({
        port: 0, maxRequestBytes: limit, home, env: { CODEX_HOME: home, MAGPIE_CODEX_BILI_DIR: home },
        magpieOrigin: upstream.url.origin, biliOrigin: upstream.url.origin,
        health: async () => ({ magpie: true, billionContext: true, fullPath: true }),
    });
    t.after(async () => {
        await router.close();
        await upstream.stop(true);
        await rm(home, { recursive: true, force: true, maxRetries: 5 });
    });
    async function send(body, encoding) {
        return fetch(router.prefix + '/backend-api/codex/responses', {
            method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': encoding }, body,
        });
    }

    const base = JSON.stringify({ model: 'gpt-6.2-sol', input: '' });
    const fitting = Buffer.from(base.padEnd(limit, ' '));
    const tooLarge = Buffer.from(base.padEnd(limit + 1, ' '));
    const codecs = { gzip, deflate, br: brotliCompress, zstd: zstdCompress };
    for (const [encoding, compressor] of Object.entries(codecs)) {
        const compress = promisify(compressor);
        const bytes = await compress(fitting);
        const ok = await send(bytes, encoding);
        assert.equal(ok.status, 200, encoding + ' boundary');
        assert.equal(upstreamBodies.at(-1).encoding, encoding);
        assert.deepEqual(upstreamBodies.at(-1).bytes, bytes);

        const oversized = await send(await compress(tooLarge), encoding);
        assert.equal(oversized.status, 413, encoding + ' limit');
        assert.equal((await oversized.json()).error.code, 'request_too_large');
    }
    const invalid = await send(Buffer.from('broken'), 'zstd');
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, 'invalid_request_body');
    const invalidJson = await send(await promisify(zstdCompress)(Buffer.from('{')), 'zstd');
    assert.equal(invalidJson.status, 400);
    const oversizedWire = await send(tooLarge, 'identity');
    assert.equal(oversizedWire.status, 413);
    assert.equal((await oversizedWire.json()).error.code, 'request_too_large');
    const unsupported = await send(fitting, 'unknown');
    assert.equal(unsupported.status, 415);
    assert.equal(upstreamBodies.length, 4);
});

test('a large response chain keeps its owner but never supplies partial history', () => {
    const history = createResponseHistory(512);
    const route = { mode: 'compression', generation: 2 };
    const user = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(800) }] }];
    history.remember('scope1', 'large', user, [], route, 'upstream-socket', undefined, 900);
    assert.equal(history.get('scope1', 'large').connection, 'upstream-socket');
    assert.equal(history.get('scope1', 'large').items, null);
    assert.equal(history.get('scope2', 'large'), undefined);
    history.remember('scope1', 'delta', null, [], route, 'upstream-socket');
    assert.equal(history.get('scope1', 'delta').items, null);
});
