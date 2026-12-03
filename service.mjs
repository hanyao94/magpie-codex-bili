import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createBiliClient } from './bili.mjs';
import { createGatewaySwitch } from './gateway-switch.mjs';
import { checkRouteHealth, createRouteConfig, RouteError } from './route-config.mjs';

const HOST = '127.0.0.1';
const PORT = 3488;
const DESKTOP_ORIGINS = 'http://wails.localhost wails://localhost';
const TOKEN_HEADER = 'x-codex-route-token';
const INSTANCE_HEADER = 'X-Codex-Route-Instance';
const TOKEN_PLACEHOLDER = '__ROUTE_PAGE_TOKEN__';
const VERSION_PLACEHOLDER = '__ROUTE_PANEL_VERSION__';
const INSTANCE_PLACEHOLDER = '__ROUTE_PANEL_INSTANCE__';
const SERVICE_ID = 'codex-bili-magpie-route/panel-v22';
const ASSETS = [
    { path: '/launch-url.js?v=1', file: './page/launch-url.js', type: 'text/javascript; charset=utf-8' },
    { path: '/app.js?v=18', file: './ui/app.js', type: 'text/javascript; charset=utf-8' },
    { path: '/metrics.js?v=20', file: './ui/metrics.js', type: 'text/javascript; charset=utf-8' },
    { path: '/style.css?v=20', file: './ui/style.css', type: 'text/css; charset=utf-8' },
];
const READS = new Set(['/api/status', '/api/savings', '/api/threshold']);
const ACTIONS = new Map([
    ['/api/connect', 'compression'],
    ['/api/disconnect', 'direct'],
]);

function makePageTokens(secret = randomBytes(32)) {
    // Keep credentials valid across host restarts of the same panel. An updated panel reloads once.
    const signature = (nonce) => createHmac('sha256', secret).update(SERVICE_ID + ':' + nonce).digest('base64url');

    return {
        issue() {
            const nonce = randomBytes(32).toString('base64url');
            return nonce + '.' + signature(nonce);
        },
        has(token) {
            if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(token)) {
                return false;
            }

            const [nonce, actual] = token.split('.');
            return timingSafeEqual(Buffer.from(actual), Buffer.from(signature(nonce)));
        },
    };
}

function sendJson(response, code, payload) {
    response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(payload));
}

export async function isRouteServiceRunning(port = PORT) {
    try {
        const response = await fetch('http://' + HOST + ':' + port + '/plugin-health', {
            redirect: 'error',
            signal: AbortSignal.timeout(350),
        });
        return response.ok && await response.text() === SERVICE_ID;
    } catch {
        return false;
    }
}

async function readThresholdChange(request) {
    const length = Number(request.headers['content-length']);
    if (!Number.isInteger(length) || length < 3 || length > 15 || request.headers['transfer-encoding']) {
        return null;
    }

    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > 15) {
            return null;
        }

        chunks.push(chunk);
    }

    const body = Buffer.concat(chunks).toString('utf8');
    if (!/^[1-9][0-9]{0,6},[1-9][0-9]{0,6}$/.test(body)) {
        return null;
    }

    return body.split(',').map(Number);
}

function sendBiliError(response, error) {
    const codes = {
        stats_unavailable: 503,
        threshold_invalid: 400,
        threshold_config_unsupported: 409,
        threshold_conflict: 409,
        threshold_unverified: 502,
    };
    const code = typeof error.code === 'string' && Object.hasOwn(codes, error.code)
        ? error.code
        : 'bili_unavailable';
    sendJson(response, codes[code] ?? 503, { error: code });
}

export async function startRouteService({
    port = PORT,
    env = process.env,
    platform = process.platform,
    home,
    fetcher = globalThis.fetch,
    bili = createBiliClient(fetcher, undefined, { env, platform, home }),
    pageSecret,
} = {}) {
    const routeConfig = createRouteConfig({ env, platform, home, fetcher });
    const gateway = createGatewaySwitch({ fetcher, bili, pageSecret, env, platform, home });
    const tokens = makePageTokens(pageSecret);
    // A new listener can replace the old one between health checks without changing the version.
    const instance = randomBytes(16).toString('hex');
    const template = await readFile(new URL('./ui/index.html', import.meta.url), 'utf8');
    const page = template
        .replace(VERSION_PLACEHOLDER, SERVICE_ID)
        .replace(INSTANCE_PLACEHOLDER, instance);
    const assets = new Map(await Promise.all(ASSETS.map(async ({ path, file, type }) => {
        const body = await readFile(new URL(file, import.meta.url));
        return [path, { type, body }];
    })));

    let switching;
    let savingThreshold = false;
    let expectedHost = HOST + ':' + port;
    const handle = async (request, response) => {
        const origin = 'http://' + expectedHost;
        response.setHeader('Connection', 'close');
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('Referrer-Policy', 'no-referrer');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Content-Security-Policy', [
            'default-src \'none\'',
            'script-src ' + origin,
            'style-src ' + origin,
            'connect-src ' + origin,
            'frame-ancestors ' + DESKTOP_ORIGINS,
            'base-uri \'none\'',
            'form-action \'none\'',
        ].join('; '));

        if (request.headers.host !== expectedHost) {
            sendJson(response, 403, { error: 'forbidden' });
            return;
        }

        const path = request.url;
        if (request.method === 'GET' && path === '/plugin-health') {
            response.setHeader('Vary', 'Origin');
            if (request.headers.origin === undefined || request.headers.origin === 'null') {
                response.setHeader(INSTANCE_HEADER, instance);
            }

            if (request.headers.origin === 'null') {
                response.setHeader('Access-Control-Allow-Origin', 'null');
                response.setHeader('Access-Control-Expose-Headers', INSTANCE_HEADER);
            }

            response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            response.end(SERVICE_ID);
            return;
        }

        const panelNavigation = path === '/' || /^\/panel\?t=\d{13}$/.test(path);
        if (request.method === 'GET' && panelNavigation) {
            if (request.headers['sec-fetch-mode'] !== 'navigate'
                || request.headers['sec-fetch-dest'] !== 'iframe') {
                sendJson(response, 403, { error: 'forbidden' });
                return;
            }

            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            response.end(page.replace(TOKEN_PLACEHOLDER, tokens.issue()));
            return;
        }

        if (request.method === 'GET' && assets.has(path)) {
            const asset = assets.get(path);
            response.writeHead(200, {
                'Content-Type': asset.type,
                'Cross-Origin-Resource-Policy': 'cross-origin',
            });
            response.end(asset.body);
            return;
        }

        const thresholdWrite = path === '/api/threshold/change';
        const isRead = READS.has(path);
        const action = ACTIONS.get(path);
        if (!isRead && !action && !thresholdWrite) {
            sendJson(response, 404, { error: 'not_found' });
            return;
        }

        // Magpie 的 allow-scripts iframe 具有不透明来源，WebView 的 API 请求以 null 发出。
        // 只回应这个来源的预检，实际请求还必须带服务签发的页面凭据。
        if (request.headers.origin !== 'null') {
            sendJson(response, 403, { error: 'forbidden' });
            return;
        }

        const method = isRead ? 'GET' : 'POST';
        if (request.method === 'OPTIONS') {
            if (request.headers['access-control-request-method'] !== method
                || request.headers['access-control-request-headers'] !== TOKEN_HEADER) {
                sendJson(response, 403, { error: 'forbidden' });
                return;
            }

            response.writeHead(204, {
                'Access-Control-Allow-Origin': 'null',
                'Access-Control-Allow-Headers': TOKEN_HEADER,
                'Access-Control-Allow-Methods': method,
                Vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
            });
            response.end();
            return;
        }

        if (request.method !== method) {
            response.setHeader('Allow', method);
            sendJson(response, 405, { error: 'method_not_allowed' });
            return;
        }

        if (!tokens.has(request.headers[TOKEN_HEADER])) {
            response.setHeader('Access-Control-Allow-Origin', 'null');
            response.setHeader('Vary', 'Origin');
            sendJson(response, 403, { error: 'page_expired' });
            return;
        }

        response.setHeader('Access-Control-Allow-Origin', 'null');
        response.setHeader('Vary', 'Origin');
        if (!thresholdWrite && (request.headers['transfer-encoding']
            || (request.headers['content-length'] && request.headers['content-length'] !== '0'))) {
            sendJson(response, 400, { error: 'unexpected_body' });
            return;
        }

        if (path === '/api/savings' || path === '/api/threshold') {
            try {
                const result = path === '/api/savings' ? await bili.savings() : await bili.threshold();
                sendJson(response, 200, result);
            } catch (error) {
                sendBiliError(response, error);
            }

            return;
        }

        if (thresholdWrite) {
            if (savingThreshold) {
                sendJson(response, 409, { error: 'threshold_busy' });
                return;
            }

            savingThreshold = true;
            try {
                const change = await readThresholdChange(request);
                if (!change) {
                    sendJson(response, 400, { error: 'threshold_invalid' });
                    return;
                }

                sendJson(response, 200, await bili.setThreshold(...change));
            } catch (error) {
                sendBiliError(response, error);
            } finally {
                savingThreshold = false;
            }

            return;
        }

        if (path === '/api/status') {
            const [routeResult, health, gatewayResult] = await Promise.all([
                routeConfig.status()
                    .then((routes) => ({ routes }))
                    .catch((error) => ({ error: error instanceof RouteError ? error.code : 'helper_unavailable' })),
                checkRouteHealth(fetcher),
                gateway.get()
                    .then((mode) => ({ gateway: mode }))
                    .catch((error) => ({ gatewayError: error.code })),
            ]);
            sendJson(response, 200, { ...routeResult, ...gatewayResult, health });
            return;
        }

        if (switching && switching.mode !== action) {
            sendJson(response, 409, { error: 'switch_in_progress' });
            return;
        }

        if (!switching) {
            const change = async () => {
                const routes = await routeConfig.status();
                if (routes.some(({ mode }) => mode !== 'direct')) {
                    throw new RouteError('fixed_routes_required');
                }

                return gateway.set(action);
            };
            const promise = change().finally(() => {
                switching = undefined;
            });
            switching = { mode: action, promise };
        }
        try {
            sendJson(response, 200, await switching.promise);
        } catch (error) {
            const reason = error instanceof RouteError ? error.code : 'helper_unavailable';
            const code = reason === 'route_conflict' || reason === 'fixed_routes_required'
                || reason.startsWith('checkpoint_') ? 409 : 503;
            const actual = await gateway.get().catch(() => undefined);
            sendJson(response, code, { error: reason, gateway: actual });
        }
    };

    const server = createServer((request, response) => {
        void handle(request, response).catch(() => {
            if (!response.headersSent) {
                sendJson(response, 500, { error: 'service_unavailable' });
            } else {
                response.destroy();
            }
        });
    });

    // 启动时由系统以排他绑定检查端口。失败时不接管其他监听器。
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: HOST, port, exclusive: true }, () => {
            server.removeListener('error', reject);
            expectedHost = HOST + ':' + server.address().port;
            resolve();
        });
    });

    return server;
}
