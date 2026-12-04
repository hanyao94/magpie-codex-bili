import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { Transform } from 'node:stream';
import { promisify } from 'node:util';
import { brotliDecompress, gunzip, inflate, zstdDecompress } from 'node:zlib';
import { createBiliClient } from './bili.mjs';
import { clearRemoteState, createResponseHistory, inputItems, requestIdentity, restoreHistory } from './fixed-history.mjs';
import { createFixedState } from './fixed-state.mjs';
import { BILI_ORIGIN, MAGPIE_ORIGIN, RouteError } from './route-config.mjs';

const HOST = '127.0.0.1';
// Magpie 0.1.5538 accepts at least 512 MiB of decoded Responses history.
const BODY_LIMIT = 512 * 1024 * 1024;
const QUEUE_LIMIT = 64 * 1024 * 1024;
const RESPONSE_LIMIT = 16 * 1024 * 1024;
const HOP = new Set(['host', 'connection', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'upgrade',
    'transfer-encoding', 'proxy-authorization', 'proxy-authenticate', 'x-codex-route-token',
    'x-magpie-codex-bili-signature', 'x-magpie-codex-bili-return-token', 'x-bili-hop']);
const ENTRY = /^\/magpie(\/(?:v1|backend-api\/codex))(\/[-A-Za-z0-9/_~.]*)?(\?[^#\r\n]*)?$/;
const ENCODINGS = {
    gzip: promisify(gunzip),
    deflate: promisify(inflate),
    br: promisify(brotliDecompress),
    zstd: promisify(zstdDecompress),
};

function problem(code, status = 409) {
    return { type: 'error', status, error: { type: 'invalid_request_error', code, message: 'Codex route: ' + code } };
}

function errorReply(code, status) {
    return Response.json(problem(code, status), { status, headers: { 'Cache-Control': 'no-store' } });
}

function endpoint(url) {
    const { pathname, search } = new URL(url);
    if (pathname === '/magpie' || pathname === '/magpie/') {
        return { entry: '', path: '/' + search, suffix: '/', root: true };
    }
    const match = ENTRY.exec(pathname + search);
    if (!match || pathname.includes('//') || pathname.split('/').some((part) => part === '.' || part === '..')) {
        return null;
    }
    const suffix = match[2] || '/';
    return { entry: match[1], path: match[1] + suffix + (match[3] ?? ''), suffix };
}

function loopbackOrigin(value) {
    const url = new URL(value);
    if (url.protocol !== 'http:' || url.hostname !== HOST || url.username || url.password
        || url.pathname !== '/' || url.search || url.hash) {
        throw new TypeError('Invalid loopback upstream');
    }
    return url.origin;
}

function copyHeaders(headers, { websocket = false, rewrite = false } = {}) {
    const next = {};
    const skip = new Set((headers.get('connection') ?? '').toLowerCase().split(',').map((part) => part.trim()));
    for (const [name, value] of headers) {
        const key = name.toLowerCase();
        if (HOP.has(key) || skip.has(key) || key.startsWith('proxy-') || key.startsWith('sec-websocket-')
            || (rewrite && ['content-length', 'content-encoding', 'x-codex-turn-state'].includes(key))
            || (websocket && ['content-length', 'accept-encoding'].includes(key))) {
            continue;
        }
        next[key] = value;
    }
    return next;
}

function inspectScope(headers, identity, entry, anonymous) {
    const owner = identity.session || anonymous;
    if (!owner) {
        return '';
    }
    const hash = createHash('sha256');
    for (const name of ['authorization', 'chatgpt-account-id', 'openai-organization', 'x-api-key']) {
        hash.update(headers.get(name) ?? '').update('\0');
    }
    return hash.update(entry).update('\0').update(owner).digest('hex');
}

async function readBody(request, limit) {
    if (Number(request.headers.get('content-length')) > limit) {
        throw new RouteError('request_too_large');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request.body ?? []) {
        size += chunk.byteLength;
        if (size > limit) {
            throw new RouteError('request_too_large');
        }
        chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
}

async function decodedJson(bytes, contentEncoding, limit) {
    const encoding = contentEncoding?.trim().toLowerCase();
    if (encoding && encoding !== 'identity' && !Object.hasOwn(ENCODINGS, encoding)) {
        throw new RouteError('unsupported_content_encoding');
    }
    try {
        let decoded = bytes;
        if (encoding && encoding !== 'identity') {
            decoded = await ENCODINGS[encoding](bytes, { maxOutputLength: limit });
        }
        return { payload: JSON.parse(decoded.toString('utf8')), size: decoded.length };
    } catch (error) {
        if (error.code === 'ERR_BUFFER_TOO_LARGE' || error.code === 'ERR_STRING_TOO_LONG') {
            throw new RouteError('request_too_large');
        }
        throw new RouteError('invalid_request_body');
    }
}

function gatherEvent(event, capture) {
    if (event?.type === 'response.created' && typeof event.response?.id === 'string') {
        capture.created = event.response.id;
    }
    if (event?.type === 'response.interrupt.accepted' && event.response_id === capture.created) {
        capture.interrupted = event.response_id;
    }
    if (event?.type === 'response.output_item.done' && Number.isSafeInteger(event.output_index)
        && event.output_index >= 0 && event.output_index < 32768 && event.item) {
        const size = Buffer.byteLength(JSON.stringify(event.item));
        capture.bytes = (capture.bytes ?? 0) + size;
        if (capture.bytes <= RESPONSE_LIMIT) {
            capture.items.set(event.output_index, event.item);
        }
    }
    if (event?.type === 'response.incomplete' && capture.interrupted && event.response?.id === capture.interrupted
        && event.response.incomplete_details?.reason === 'interrupted' && (capture.bytes ?? 0) <= RESPONSE_LIMIT) {
        const ordered = [...capture.items].sort(([left], [right]) => left - right).map(([, item]) => item);
        const tool = (item) => typeof item?.type === 'string' && item.type.endsWith('_call') && Boolean(item.call_id);
        const lastCall = ordered.findLastIndex(tool);
        const retained = ordered.slice(0, lastCall + 1).filter((item) => tool(item) || item.type === 'reasoning');
        capture.finish(capture.interrupted, retained, true);
        return;
    }
    if (event?.type !== 'response.completed') {
        return;
    }
    let output = event.response?.output;
    if ((!Array.isArray(output) || !output.length) && capture.items.size) {
        const ordered = [...capture.items].sort(([left], [right]) => left - right);
        if (ordered.every(([index], position) => index === position) && capture.bytes <= RESPONSE_LIMIT) {
            output = ordered.map(([, item]) => item);
        } else {
            return;
        }
    }
    capture.finish(event.response?.id, output);
}

function observeStream(type, capture) {
    const decoder = new TextDecoder();
    const sse = type.includes('text/event-stream');
    let pending = '';
    let data = [];
    let skip = false;
    const parse = (value) => {
        try {
            const decoded = JSON.parse(value);
            if (sse) {
                gatherEvent(decoded, capture);
            } else if (decoded.status === 'completed' || decoded.object === 'response') {
                capture.finish(decoded.id, decoded.output);
            }
        } catch {
            // A parse failure must never change the bytes or manufacture a response chain.
        }
    };
    function lines() {
        let end;
        while ((end = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, end).replace(/\r$/, '');
            pending = pending.slice(end + 1);
            if (!line) {
                if (!skip && data.length) {
                    parse(data.join('\n'));
                }
                skip = false;
                data = [];
            } else if (!skip && line.startsWith('data:')) {
                data.push(line.slice(5).replace(/^ /, ''));
            }
        }
    }
    return new Transform({
        transform(chunk, _encoding, done) {
            if (pending !== null) {
                pending += decoder.decode(chunk, { stream: true });
                if (sse) {
                    lines();
                }
                if (pending.length > RESPONSE_LIMIT) {
                    pending = sse ? '' : null;
                    skip = true;
                    data = [];
                }
            }
            done(null, chunk);
        },
        flush(done) {
            if (pending !== null) {
                pending += decoder.decode() + (sse ? '\n\n' : '');
                if (sse) {
                    lines();
                } else {
                    parse(pending);
                }
            }
            done();
        },
    });
}

async function forwardHttp({ request, target, headers, body, capture, onAccepted, onEnded }) {
    return new Promise((resolve, reject) => {
        const outgoing = httpRequest(target, { method: request.method, headers, signal: request.signal }, (upstream) => {
            upstream.once('close', onEnded);
            const rawHeaders = new Headers();
            for (let index = 0; index < upstream.rawHeaders.length; index += 2) {
                rawHeaders.append(upstream.rawHeaders[index], upstream.rawHeaders[index + 1]);
            }
            const responseHeaders = copyHeaders(rawHeaders);
            const status = upstream.statusCode ?? 502;
            if (status >= 200 && status < 300) {
                onAccepted();
            }
            let stream = upstream;
            const type = rawHeaders.get('content-type') ?? '';
            if (capture && status >= 200 && status < 300 && !rawHeaders.has('content-encoding')
                && (type.includes('text/event-stream') || type.includes('application/json'))) {
                stream = upstream.pipe(observeStream(type, capture));
                upstream.on('error', (error) => stream.destroy(error));
            }
            const iterator = stream[Symbol.asyncIterator]();
            const downstream = new ReadableStream({
                async pull(controller) {
                    try {
                        const { value, done } = await iterator.next();
                        if (done) {
                            controller.close();
                        } else {
                            controller.enqueue(new Uint8Array(value));
                        }
                    } catch (error) {
                        controller.error(error);
                    }
                },
                cancel() {
                    outgoing.destroy();
                    upstream.destroy();
                    stream.destroy();
                },
            });
            const noBody = request.method === 'HEAD' || [204, 205, 304].includes(status);
            if (noBody) {
                upstream.resume();
            }
            resolve(new Response(noBody ? null : downstream, { status, headers: responseHeaders }));
        });
        outgoing.on('error', (error) => {
            onEnded();
            reject(error);
        });
        outgoing.end(body);
    });
}

export async function startFixedRouter({
    port = 3489, env = process.env, platform = process.platform, home, fetcher = globalThis.fetch,
    magpieOrigin = MAGPIE_ORIGIN, biliOrigin = BILI_ORIGIN, health, maxRequestBytes = BODY_LIMIT,
    bili = createBiliClient(fetcher, biliOrigin, { env, platform, home }),
} = {}) {
    if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes <= 0 || maxRequestBytes > BODY_LIMIT) {
        throw new RangeError('Invalid request byte limit');
    }
    const magpie = loopbackOrigin(magpieOrigin);
    const compression = loopbackOrigin(biliOrigin) + '/bili/' + magpie;
    const state = await createFixedState({ directories: { env, platform, home }, bili, fetcher, health });
    const history = createResponseHistory();
    const transfers = new Set();
    const sockets = new Set();
    const targetFor = (route, path) => (route.mode === 'compression' ? compression : magpie) + path;
    let listener;

    async function prepare(headers, point, payload, socket, requestSize) {
        const identity = requestIdentity(headers, payload, Boolean(socket));
        const scope = inspectScope(headers, identity, point.entry, socket?.id);
        const previous = payload.previous_response_id && scope ? history.get(scope, payload.previous_response_id) : null;
        if (previous?.ownerSocket && previous.ownerSocket !== socket?.id) {
            throw new RouteError('previous_response_not_found');
        }
        const route = await state.pick(identity, point.entry, payload, scope, previous);
        const items = inputItems(payload.input);
        let full = items;
        if (payload.previous_response_id) {
            full = previous?.items && items ? [...previous.items, ...items] : null;
        }
        let next = payload;
        const connection = socket?.upstream;
        if (payload.previous_response_id) {
            const transferable = previous && (previous.route.mode !== route.mode
                || (socket && (!connection || previous.connection !== connection.id)));
            if (transferable) {
                if (!full) {
                    throw new RouteError('previous_response_not_found');
                }
                next = { ...clearRemoteState(payload), input: full };
            } else if (!previous && (socket || route.generation > 0)) {
                throw new RouteError('previous_response_not_found');
            }
        }
        if (route.mode === 'direct') {
            const saved = { checkpoints: { [identity.session]: route.checkpoint },
                unverified: route.unverified ? [identity.session] : [] };
            next = await restoreHistory(next, identity, point.entry, saved, state.directory, state.configDirectory);
        }
        return { next, route, changed: next !== payload,
            capture: (id) => ({
                items: new Map(),
                finish(response, output, interrupted = false) {
                    const retained = next !== payload ? inputItems(next.input) : full;
                    history.remember(scope, response, retained, output, route, id, interrupted ? socket?.id : undefined,
                        next === payload ? requestSize : undefined);
                },
            }) };
    }

    async function handle(request, server) {
        if (request.headers.get('host') !== HOST + ':' + server.port || request.headers.has('origin')
            || ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].some((key) =>
                request.headers.has(key))) {
            return errorReply('forbidden', 403);
        }
        const point = endpoint(request.url);
        if (!point) {
            return errorReply('not_found', 404);
        }
        if (point.root && !['GET', 'HEAD'].includes(request.method)) {
            return errorReply('method_not_allowed', 405);
        }
        if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
            if (point.suffix !== '/responses' || request.method !== 'GET') {
                return errorReply('not_found', 404);
            }
            const upgraded = server.upgrade(request, { data: {
                id: randomUUID(), point, headers: request.headers, queue: [], pendingBytes: 0,
                upstream: null, turn: null, dead: false, sending: false,
            } });
            return upgraded ? undefined : errorReply('invalid_upgrade', 400);
        }
        if (!['HEAD', 'GET', 'POST', 'DELETE'].includes(request.method)) {
            return errorReply('method_not_allowed', 405);
        }
        try {
            let bytes = request.body ? await readBody(request, maxRequestBytes) : undefined;
            const isResponse = request.method === 'POST' && ['/responses', '/responses/compact'].includes(point.suffix);
            let route = state.status();
            let capture;
            let changed = false;
            if (isResponse) {
                const { payload, size } = await decodedJson(
                    bytes ?? Buffer.alloc(0), request.headers.get('content-encoding'), maxRequestBytes,
                );
                if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                    throw new RouteError('invalid_request_body');
                }
                const prepared = await prepare(request.headers, point, payload, undefined, size);
                ({ route, changed } = prepared);
                if (changed) {
                    bytes = Buffer.from(JSON.stringify(prepared.next));
                }
                capture = prepared.capture(null);
            }
            const headers = copyHeaders(request.headers, { rewrite: changed });
            if (bytes && changed) {
                headers['content-length'] = String(bytes.length);
            }
            if (isResponse) {
                headers['accept-encoding'] = 'identity';
            }
            const target = point.root ? magpie + point.path : targetFor(route, point.path);
            const transfer = Symbol();
            transfers.add(transfer);
            return await forwardHttp({ request, target, headers, body: bytes, capture,
                onEnded: () => transfers.delete(transfer),
                onAccepted() {
                    if (isResponse) {
                        state.note(route);
                    }
                },
            });
        } catch (error) {
            if (error instanceof RouteError) {
                const status = { invalid_request_body: 400, request_too_large: 413, unsupported_content_encoding: 415 }[error.code] ?? 409;
                return errorReply(error.code, status);
            }
            return errorReply('chain_unavailable', 502);
        }
    }

    function rejectFrame(ws, code, status = 409) {
        ws.send(JSON.stringify(problem(code, status)));
    }

    function upstreamFor(ws, route, rewrite) {
        const data = ws.data;
        if (data.upstream?.mode === route.mode && data.upstream.socket.readyState <= WebSocket.OPEN) {
            return data.upstream;
        }
        const previous = data.upstream;
        data.upstream = null;
        previous?.socket.close();
        const target = targetFor(route, data.point.path).replace(/^http:/, 'ws:');
        const socket = new WebSocket(target, { headers: copyHeaders(data.headers, { websocket: true, rewrite }) });
        const upstream = { id: randomUUID(), mode: route.mode, socket };
        data.upstream = upstream;
        upstream.ready = new Promise((resolve, reject) => {
            socket.addEventListener('open', resolve, { once: true });
            socket.addEventListener('error', reject, { once: true });
            socket.addEventListener('close', reject, { once: true });
        });
        socket.addEventListener('message', ({ data: frame }) => {
            if (data.dead || data.upstream !== upstream || typeof frame !== 'string') {
                return;
            }
            let event;
            try {
                event = JSON.parse(frame);
            } catch {
                ws.close(1011, 'Invalid upstream event');
                return;
            }
            if (ws.send(frame) === 0) {
                ws.close(1011, 'Downstream unavailable');
                return;
            }
            const turn = data.turn;
            if (turn && ['response.created', 'response.completed'].includes(event.type) && !turn.accepted) {
                state.note(turn.route);
                turn.accepted = true;
            }
            if (turn) {
                gatherEvent(event, turn.capture);
            }
            if (['response.completed', 'response.incomplete', 'response.failed', 'response.cancelled', 'error'].includes(event.type)) {
                data.turn = null;
                void pump(ws);
            }
        });
        socket.addEventListener('close', () => {
            if (data.upstream !== upstream || data.dead) {
                return;
            }
            data.upstream = null;
            if (data.turn || data.sending) {
                ws.close(1011, 'Upstream disconnected');
            }
        });
        return upstream;
    }

    async function pump(ws) {
        const data = ws.data;
        if (data.dead || data.turn || data.sending || !data.queue.length) {
            return;
        }
        data.sending = true;
        const { frame, payload, size } = data.queue.shift();
        data.pendingBytes -= size;
        try {
            const prepared = await prepare(data.headers, data.point, payload, data, size);
            if (data.dead) {
                return;
            }
            const upstream = upstreamFor(ws, prepared.route, prepared.changed);
            await upstream.ready;
            if (data.dead || data.upstream !== upstream) {
                return;
            }
            data.turn = { route: prepared.route, capture: prepared.capture(upstream.id), accepted: false };
            upstream.socket.send(prepared.changed ? JSON.stringify(prepared.next) : frame);
        } catch (error) {
            data.turn = null;
            if (!data.dead) {
                rejectFrame(ws, error.code ?? 'chain_unavailable', error instanceof RouteError ? 409 : 502);
            }
        } finally {
            data.sending = false;
            if (!data.turn && data.queue.length) {
                void pump(ws);
            }
        }
    }

    listener = Bun.serve({
        hostname: HOST, port, reusePort: false, idleTimeout: 0,
        // readBody enforces the stricter application limit for both fixed-length and chunked uploads.
        // The transport needs room for the next chunk to let the client receive the 413 response.
        maxRequestBodySize: maxRequestBytes + 1024 * 1024,
        fetch: handle,
        websocket: {
            idleTimeout: 0, maxPayloadLength: maxRequestBytes, backpressureLimit: RESPONSE_LIMIT, closeOnBackpressureLimit: true,
            open(ws) {
                sockets.add(ws.data);
            },
            message(ws, frame) {
                if (typeof frame !== 'string') {
                    ws.close(1003, 'Expected a text frame');
                    return;
                }
                let payload;
                try {
                    payload = JSON.parse(frame);
                } catch {
                    rejectFrame(ws, 'invalid_request_body', 400);
                    return;
                }
                if (payload?.type === 'response.interrupt' || payload?.type === 'response.cancel') {
                    if (ws.data.turn && ws.data.upstream?.socket.readyState === WebSocket.OPEN) {
                        ws.data.upstream.socket.send(frame);
                    } else {
                        ws.send(JSON.stringify({ type: 'response.interrupt.failed', response_id: payload.response_id }));
                    }
                    return;
                }
                if (payload?.type !== 'response.create') {
                    rejectFrame(ws, 'unsupported_message', 400);
                    return;
                }
                const size = Buffer.byteLength(frame);
                // One full history may arrive behind a socket warmup. Limit additional queued frames separately.
                const waiting = ws.data.queue.length > 0;
                if (ws.data.queue.length >= 8 || size > maxRequestBytes
                    || (waiting && size + ws.data.pendingBytes > Math.min(QUEUE_LIMIT, maxRequestBytes))) {
                    ws.close(1009, 'Queue full');
                    return;
                }
                ws.data.queue.push({ frame, payload, size });
                ws.data.pendingBytes += size;
                void pump(ws);
            },
            close(ws) {
                sockets.delete(ws.data);
                ws.data.dead = true;
                ws.data.queue.length = 0;
                ws.data.upstream?.socket.close();
            },
        },
    });
    return {
        port: listener.port,
        prefix: 'http://' + HOST + ':' + listener.port + '/magpie',
        state,
        busy: () => transfers.size > 0 || [...sockets].some((socket) => socket.sending || socket.turn || socket.queue.length),
        close: () => listener.stop(true),
    };
}
