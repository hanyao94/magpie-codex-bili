import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const PACKAGE_VERSION = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8')).version;
export const OWNER_PATH = '/_route-owner';
const CHALLENGE = /^[a-f0-9]{64}$/;

function mac(key, text) {
    return createHmac('sha256', key).update('codex-bili-owner-v1\0').update(text).digest('hex');
}

function authentic(key, body, signature) {
    return typeof signature === 'string' && CHALLENGE.test(signature)
        && timingSafeEqual(Buffer.from(mac(key, body), 'hex'), Buffer.from(signature, 'hex'));
}

export function createOwnerHandler(key, instance, accept, retire, panelRequest) {
    const nonces = new Set();
    return async function handle(request, response) {
        const failure = () => {
            response.writeHead(403);
            response.end();
        };
        if (request.headers.origin || request.headers['sec-fetch-site'] || !key || key.length !== 32) {
            failure();
            return;
        }
        if (request.method === 'GET') {
            const challenge = request.headers['x-route-challenge'];
            if (!CHALLENGE.test(challenge ?? '')) {
                failure();
                return;
            }
            const body = JSON.stringify({ version: PACKAGE_VERSION, instance, challenge });
            response.writeHead(200, { 'Content-Type': 'application/json', 'X-Route-Owner': mac(key, body) });
            response.end(body);
            return;
        }
        if (request.method !== 'POST') {
            failure();
            return;
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
            size += chunk.length;
            if (size > 32768) {
                failure();
                return;
            }
            chunks.push(chunk);
        }
        const body = Buffer.concat(chunks).toString('utf8');
        if (!authentic(key, body, request.headers['x-route-owner'])) {
            failure();
            return;
        }
        const command = JSON.parse(body);
        if (command.instance !== instance || !CHALLENGE.test(command.nonce) || nonces.has(command.nonce)
            || !Number.isFinite(command.time) || Math.abs(command.time - Date.now()) > 30_000) {
            failure();
            return;
        }
        if (nonces.size >= 2048) {
            nonces.delete(nonces.values().next().value);
        }
        nonces.add(command.nonce);
        if (command.action === 'request' && panelRequest) {
            let result;
            try {
                const { path, method, body, expectedGeneration } = command.options;
                result = { value: await panelRequest(path, method, body, expectedGeneration) };
            } catch (error) {
                result = { error: error.code ?? 'helper_unavailable' };
            }
            const reply = JSON.stringify({ nonce: command.nonce, ...result });
            response.writeHead(200, { 'Content-Type': 'application/json', 'X-Route-Owner': mac(key, reply) });
            response.end(reply);
            return;
        }
        if (command.action === 'options' && accept) {
            // Accept hands the command to the persistent owner. The transient host need not wait for slow operations.
            Promise.resolve(accept(command.options)).catch(() => {});
        } else if (command.action === 'retire' && retire) {
            response.once('finish', () => retire());
        } else {
            failure();
            return;
        }
        response.writeHead(204);
        response.end();
    };
}

export async function identifyOwner(port, key) {
    const challenge = randomBytes(32).toString('hex');
    try {
        const address = 'http://127.0.0.1:' + port + OWNER_PATH;
        const response = await fetch(address, { headers: { 'X-Route-Challenge': challenge },
            redirect: 'error', signal: AbortSignal.timeout(900) });
        if (!response.ok || !response.headers.has('x-route-owner')) {
            return null;
        }
        const body = await response.text();
        if (body.length > 512 || !authentic(key, body, response.headers.get('x-route-owner'))) {
            return null;
        }
        const data = JSON.parse(body);
        return data.challenge === challenge && /^[a-f0-9]{32}$/.test(data.instance) ? data : null;
    } catch {
        return null;
    }
}

export async function notifyOwner(port, key, instance, action, options) {
    const body = JSON.stringify({ instance, action, options, time: Date.now(), nonce: randomBytes(32).toString('hex') });
    const response = await fetch('http://127.0.0.1:' + port + OWNER_PATH, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Route-Owner': mac(key, body) },
        body, signal: AbortSignal.timeout(action === 'request' ? 120_000 : 1500), redirect: 'error',
    });
    if (action === 'request' && response.ok) {
        const reply = await response.text();
        if (authentic(key, reply, response.headers.get('x-route-owner'))) {
            const result = JSON.parse(reply);
            if (result.nonce === JSON.parse(body).nonce) {
                if (result.error) {
                    const error = new Error(result.error);
                    error.code = result.error;
                    throw error;
                }
                return result.value;
            }
        }
        throw new Error('route_owner_unavailable');
    }
    if (response.status !== 204) {
        throw new Error('route_owner_unavailable');
    }
}
