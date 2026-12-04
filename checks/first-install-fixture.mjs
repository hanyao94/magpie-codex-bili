import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { brotliDecompress, gunzip, zstdDecompress } from 'node:zlib';

export const upstreamModel = 'gpt-5.1';
export const providerId = 'firstinstall';
export const qualifiedModel = providerId + '/' + upstreamModel;
export const fixtureKey = 'first-install-synthetic-upstream';

export async function syntheticChatgptLogin(file) {
    const accountId = 'first-install-account';
    const email = 'first-install@example.invalid';
    const claims = {
        sub: 'first-install-user', email, exp: Math.floor(Date.now() / 1000) + 3600,
        'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: 'plus',
            chatgpt_user_id: 'first-install-user', user_id: 'first-install-user' },
    };
    const base64 = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');
    // Locally decoded test claims with no valid issuer signature or usable refresh credential.
    const token = base64({ alg: 'RS256', typ: 'JWT' }) + '.' + base64(claims) + '.c3ludGhldGlj';
    const auth = { auth_mode: 'chatgpt', last_refresh: new Date().toISOString(),
        tokens: { id_token: token, access_token: token, refresh_token: 'fixture-only', account_id: accountId } };
    await writeFile(file, JSON.stringify(auth), { mode: 0o600 });

    const discovery = { authenticatedChecks: 0 };
    const server = await listen((request, response) => {
        const path = new URL(request.url, 'http://localhost').pathname;
        if (request.method === 'GET' && path.endsWith('/accounts/check')) {
            if (request.headers.authorization !== 'Bearer ' + token) {
                response.writeHead(401).end();
                return;
            }
            discovery.authenticatedChecks++;
            json(response, { accounts: [{ id: accountId, workspace_backend_origin: 'https://first-install.example.invalid',
                account_routing_override: 'NO_CONSTRAINT' }] });
        } else if (path.includes('/plugins/') || path.endsWith('/settings/user')) {
            json(response, { data: [] });
        } else {
            response.writeHead(404).end();
        }
    });
    return { ...server, email, discovery };
}

export function nativeCodex(tools) {
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const triple = arch + (process.platform === 'win32' ? '-pc-windows-msvc' : '-apple-darwin');
    const require = createRequire(join(tools, 'node_modules', '@openai', 'codex', 'package.json'));
    const platformPackage = '@openai/codex-' + process.platform + '-' + process.arch + '/package.json';
    return join(dirname(require.resolve(platformPackage)), 'vendor', triple, 'bin',
        process.platform === 'win32' ? 'codex.exe' : 'codex');
}

export async function until(description, read, timeout = 60_000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        const result = await read();
        if (result) {
            return result;
        }
        await wait(200);
    }
    throw new Error('Timed out waiting for ' + description);
}

async function listen(handle) {
    const server = createServer((request, response) => {
        Promise.resolve(handle(request, response)).catch((error) => {
            console.error('Fixture request failed', error.message);
            response.writeHead(500).end();
        });
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        origin: 'http://127.0.0.1:' + server.address().port,
        close: () => {
            server.closeAllConnections();
            return new Promise((resolve) => server.close(resolve));
        },
    };
}

function json(response, value) {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(value));
}

export async function desktopTestChannel(evidence) {
    const token = randomBytes(24).toString('hex');
    const stages = new Set(['00-official-window', '00-official-menu', '01-before-enable',
        '02-enabled-awaiting-request', '03-compressed-request-forwarded', 'native-direct-selected',
        '04-direct-request-forwarded', 'native-failure']);
    const commands = new Set();
    const observations = new Map();
    const server = await listen(async (request, response) => {
        const [, key, kind, name, ...extra] = request.url.split('/');
        if (key !== token || extra.length) {
            response.writeHead(404).end();
            return;
        }
        if (kind === 'command' && request.method === 'GET') {
            response.writeHead(commands.has(name) ? 200 : 202, { 'Cache-Control': 'no-store' }).end();
            return;
        }
        if (kind !== 'observation' || request.method !== 'POST' || !stages.has(name)) {
            response.writeHead(404).end();
            return;
        }

        const chunks = [];
        let bytes = 0;
        for await (const chunk of request) {
            bytes += chunk.length;
            if (bytes > 16 * 1024 * 1024) {
                response.writeHead(413).end();
                return;
            }
            chunks.push(chunk);
        }
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const screenshot = Buffer.from(result.screenshot, 'base64');
        assert.ok(screenshot.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')));
        assert.equal(typeof result.observation, 'string');
        assert.equal(typeof result.tree, 'string');
        await writeFile(join(evidence, name + '.png'), screenshot);
        await writeFile(join(evidence, name + '.txt'), result.tree);
        observations.set(name, result.observation);
        response.writeHead(204).end();
    });
    return { ...server, url: server.origin + '/' + token + '/', commands, observations };
}

export async function packageRegistry(archive, manifest) {
    const tarball = await readFile(archive);
    const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
    const path = '/' + manifest.name;
    const archivePath = path + '/-/' + manifest.name + '-' + manifest.version + '.tgz';
    const hits = { manifest: 0, archive: 0 };
    const server = await listen(async (request, response) => {
        const requested = new URL(request.url, 'http://localhost');
        if (requested.pathname === path) {
            hits.manifest++;
            const dist = { tarball: server.origin + archivePath, integrity };
            json(response, {
                name: manifest.name,
                'dist-tags': { latest: manifest.version },
                versions: { [manifest.version]: { ...manifest, dist } },
            });
            return;
        }
        if (requested.pathname === archivePath) {
            hits.archive++;
            response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            response.end(tarball);
            return;
        }
        // Dependencies retain the official npm metadata, integrity and tarball URLs.
        const upstream = await fetch('https://registry.npmjs.org' + requested.pathname + requested.search);
        response.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' });
        response.end(Buffer.from(await upstream.arrayBuffer()));
    });
    return { ...server, integrity, hits };
}

export async function modelFixture() {
    const marker = 'FIRST-' + randomBytes(8).toString('hex');
    const calls = [];
    const codecs = { gzip: promisify(gunzip), br: promisify(brotliDecompress), zstd: promisify(zstdDecompress) };
    const server = await listen(async (req, res) => {
        const path = new URL(req.url, 'http://localhost').pathname;
        if (req.method === 'GET' && path.endsWith('/models')) {
            json(res, { object: 'list', data: [{ id: upstreamModel, object: 'model' }] });
            return;
        }
        if (req.method !== 'POST' || path !== '/v1/responses') {
            res.writeHead(404).end();
            return;
        }
        const chunks = [];
        for await (const chunk of req) {
            chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks);
        const decode = codecs[req.headers['content-encoding']];
        const body = JSON.parse((decode ? await decode(raw) : raw).toString('utf8'));
        const text = JSON.stringify(body.input);
        const direct = text.includes('append /DIRECT');
        const hasMarker = text.includes(marker);
        const authenticated = req.headers.authorization === 'Bearer ' + fixtureKey;
        calls.push({ path, model: body.model, direct, hasMarker, authenticated });
        if (!authenticated || body.model !== upstreamModel || !hasMarker) {
            res.writeHead(400).end();
            return;
        }
        const textReply = direct ? marker + '/DIRECT' : marker;
        const content = { type: 'output_text', text: textReply, annotations: [] };
        const item = {
            type: 'message', id: 'msg_' + calls.length, role: 'assistant',
            status: 'completed', phase: 'final_answer', content: [content],
        };
        const response = {
            id: 'resp_' + calls.length, object: 'response', status: 'completed', model: upstreamModel,
            output: [item], usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28,
                input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
        };
        if (!body.stream) {
            json(res, response);
            return;
        }
        const events = [
            { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
            { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
            { type: 'response.content_part.added', item_id: item.id, output_index: 0, content_index: 0,
                part: { ...content, text: '' } },
            { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: textReply },
            { type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0, text: textReply },
            { type: 'response.content_part.done', item_id: item.id, output_index: 0, content_index: 0, part: content },
            { type: 'response.output_item.done', output_index: 0, item },
            { type: 'response.completed', response },
        ];
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(events.map((event, index) => 'event: ' + event.type + '\ndata: '
            + JSON.stringify({ ...event, sequence_number: index }) + '\n\n').join(''));
    });
    return { ...server, calls, marker };
}

export function codexSession(child, cwd) {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const messages = [];
    let nextId = 0;
    let exit;
    let startupError;
    child.once('exit', (code) => {
        exit = code ?? 'signal';
    });
    child.once('error', (error) => {
        startupError = error;
    });
    function send(message) {
        child.stdin.write(JSON.stringify(message) + '\n');
    }
    lines.on('line', (line) => {
        const message = JSON.parse(line);
        if (message.method && message.id != null) {
            send({ id: message.id, error: { code: -32601, message: 'No external actions in this chat' } });
        } else {
            messages.push(message);
        }
    });
    async function event(description, predicate) {
        return until(description, () => {
            if (startupError || exit !== undefined) {
                throw startupError ?? new Error('Codex exited ' + exit);
            }
            return messages.find(predicate);
        }, 95_000);
    }
    async function rpc(method, params) {
        const id = ++nextId;
        send({ id, method, params });
        const reply = await event(method, (message) => !message.method && message.id === id);
        assert.equal(reply.error, undefined, method + ' failed: ' + reply.error?.message);
        return reply.result;
    }
    return {
        pid: child.pid,
        async start({ provider = 'magpie', login, resumeId } = {}) {
            await rpc('initialize', { clientInfo: { name: 'codex_cli_rs', title: 'First install', version: '1' },
                capabilities: { experimentalApi: true } });
            send({ method: 'initialized' });
            if (login) {
                const { account } = await rpc('account/read', { refreshToken: false });
                assert.equal(account?.type, 'chatgpt');
                assert.equal(account.email, login.email);
            }
            const options = { cwd, model: qualifiedModel, modelProvider: provider,
                approvalPolicy: 'never', sandbox: 'read-only', baseInstructions: 'Echo the marker. Do not call tools.' };
            const result = resumeId
                ? await rpc('thread/resume', { ...options, threadId: resumeId })
                : await rpc('thread/start', { ...options, ephemeral: !login });
            return result.thread.id;
        },
        async turn(threadId, text, expected) {
            const { turn } = await rpc('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] });
            const done = await event('turn completion', (message) => message.method === 'turn/completed'
                && message.params.threadId === threadId && message.params.turn.id === turn.id);
            assert.equal(done.params.turn.status, 'completed', JSON.stringify(done.params.turn.error));
            const answer = messages.findLast((message) => message.method === 'item/completed'
                && message.params.turnId === turn.id && message.params.item?.type === 'agentMessage');
            const itemTypes = messages.filter((message) => message.method === 'item/completed')
                .map((message) => message.params.item?.type);
            assert.equal(answer?.params.item.text, expected, 'Completed Codex items: ' + itemTypes.join(', '));
            return { turnId: turn.id, matched: true };
        },
        async close() {
            lines.close();
            child.stdin.end();
            if (child.exitCode === null && child.signalCode === null) {
                const stopped = new Promise((resolve) => child.once('exit', resolve));
                child.kill();
                await stopped;
            }
        },
    };
}
