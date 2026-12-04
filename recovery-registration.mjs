import { get } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { checkBiliAddress, DESKTOP_PORT, installProxyRecovery, startBundledProxy } from './proxy-recovery.mjs';
import { BILI_ORIGIN, isBiliReady, RouteError } from './route-config.mjs';

const RECOVERY_RETRY_DELAYS_MS = [1_000, 3_000, 10_000];
const pendingStarts = new Map();
const ownedChildren = new Map();

function proxyHealth(status, data) {
    if (status === 200 && isBiliReady(data)) {
        return { state: 'ready', pid: data.pid };
    }
    if (status === 503 && data?.ok === false) {
        if (data.reason === 'starting') {
            return { state: 'starting' };
        }
        if (data.bili === true && data.status === 'startup-failed') {
            return { state: 'failed' };
        }
    }
    return { state: 'occupied' };
}

function inspectProxy(url, timeout) {
    return new Promise((resolve) => {
        const endpoint = new URL('/__bili/health', url);
        const signal = AbortSignal.timeout(timeout);
        const incomplete = () => resolve({ state: signal.aborted ? 'unresponsive' : 'occupied' });
        const request = get(endpoint, { agent: false, signal }, (response) => {
            const chunks = [];
            let size = 0;
            response.on('error', incomplete);
            response.on('aborted', incomplete);
            response.on('data', (chunk) => {
                size += chunk.length;
                if (size > 16 * 1024) {
                    resolve({ state: 'occupied' });
                    response.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            response.on('end', () => {
                try {
                    resolve(proxyHealth(response.statusCode, JSON.parse(Buffer.concat(chunks).toString('utf8'))));
                } catch {
                    resolve({ state: 'occupied' });
                }
            });
        });
        request.once('error', (error) => {
            // A timeout, malformed response or reset can belong to a real listener. Only refusal allows a launch.
            if (error.code === 'ECONNREFUSED') {
                resolve({ state: 'free' });
            } else {
                incomplete();
            }
        });
    });
}

async function ensureAt(url, options) {
    const { timeoutMs = 20_000, probeTimeoutMs = 1500, pollMs = 200 } = options;
    const deadline = Date.now() + timeoutMs;
    let starting = ownedChildren.has(url.origin);
    let launched;
    do {
        const timeout = Math.max(1, Math.min(probeTimeoutMs, deadline - Date.now()));
        const health = await inspectProxy(url, timeout);
        if (health.state === 'ready') {
            return { origin: url.origin, started: launched?.pid === health.pid };
        }
        if (health.state === 'occupied' || (health.state === 'unresponsive' && !starting)) {
            throw new RouteError('proxy_port_occupied');
        }
        if (health.state === 'failed') {
            throw new RouteError('proxy_start_failed');
        }
        if (health.state === 'starting') {
            starting = true;
        }
        if (health.state === 'free' && !ownedChildren.has(url.origin)) {
            if (launched) {
                throw new RouteError('proxy_start_failed');
            }
            launched = await startBundledProxy(url, options);
            starting = true;
            ownedChildren.set(url.origin, launched);
            const forget = () => {
                if (ownedChildren.get(url.origin) === launched) {
                    ownedChildren.delete(url.origin);
                }
            };
            launched.once('exit', forget);
            if (launched.exitCode !== null || launched.signalCode !== null) {
                forget();
            }
        }
        const remaining = deadline - Date.now();
        if (remaining > 0) {
            await delay(Math.min(pollMs, remaining));
        }
    } while (Date.now() < deadline);
    // A listener's reported PID is never a handle we own. Reap just this attempt's still-running child.
    if (launched && ownedChildren.get(url.origin) === launched && launched.exitCode === null
        && launched.signalCode === null) {
        const terminated = new Promise((resolve) => launched.once('exit', resolve));
        if (launched.kill('SIGKILL')) {
            await Promise.race([terminated, delay(1500, undefined, { ref: false })]);
        }
    }
    throw new RouteError('proxy_start_failed');
}

export async function ensureCompressionProxy(options = {}) {
    const url = await checkBiliAddress(options.origin ?? BILI_ORIGIN, options);
    let pending = pendingStarts.get(url.origin);
    if (!pending) {
        pending = ensureAt(url, options).finally(() => {
            pendingStarts.delete(url.origin);
        });
        pendingStarts.set(url.origin, pending);
    }
    return pending;
}

export async function registerProxyRecovery(server, { install = installProxyRecovery, wait = delay } = {}) {
    for (let attempt = 0; server.listening; attempt++) {
        try {
            await install(DESKTOP_PORT);
            return;
        } catch {
            if (!server.listening) {
                return;
            }

            const retryDelay = RECOVERY_RETRY_DELAYS_MS[attempt];
            if (retryDelay === undefined) {
                console.error('[codex-bili-magpie-route] WINDOWS_PROXY_RECOVERY_FAILED');
                return;
            }

            await wait(retryDelay, undefined, { ref: false });
        }
    }
}
