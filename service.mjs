import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createOwnerHandler, OWNER_PATH } from './daemon-owner.mjs';
import { ACTIONS, createPanelController, panelErrorStatus, READS } from './panel-controller.mjs';

const HOST = '127.0.0.1';
const PORT = 3488;
const DESKTOP_ORIGINS = 'http://wails.localhost wails://localhost';
const TOKEN_HEADER = 'x-codex-route-token';
const GENERATION_HEADER = 'x-codex-route-generation';
const INSTANCE_HEADER = 'X-Codex-Route-Instance';
const TOKEN_PLACEHOLDER = '__ROUTE_PAGE_TOKEN__';
const VERSION_PLACEHOLDER = '__ROUTE_PANEL_VERSION__';
const INSTANCE_PLACEHOLDER = '__ROUTE_PANEL_INSTANCE__';
const SERVICE_ID = 'codex-bili-magpie-route/panel-v26';
const ASSETS = [
    { path: '/launch-url.js?v=1', file: './page/launch-url.js', type: 'text/javascript; charset=utf-8' },
    { path: '/app.js?v=26', file: './ui/app.js', type: 'text/javascript; charset=utf-8' },
    { path: '/metrics.js?v=20', file: './ui/metrics.js', type: 'text/javascript; charset=utf-8' },
    { path: '/style.css?v=20', file: './ui/style.css', type: 'text/css; charset=utf-8' },
];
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
    bili, fixedRouter, fixedPrefix, health, acceptOptions, retire, setLogin, upstreamController,
    pageSecret, prepareProxy,
} = {}) {
    const controller = upstreamController ?? createPanelController({
        env, platform, home, fetcher, bili, fixedRouter, fixedPrefix, health, pageSecret, setLogin, prepareProxy,
    });
    const tokens = makePageTokens(pageSecret);
    // A new listener can replace the old one between health checks without changing the version.
    const instance = randomBytes(16).toString('hex');
    const template = await readFile(new URL('./ui/panel.html', import.meta.url), 'utf8');
    const owner = createOwnerHandler(pageSecret, instance, acceptOptions, retire, controller.request);
    const page = template
        .replace(/<script\b[^>]*\bdata-native-only\b[^>]*><\/script>/gi, '')
        .replace(/(src|href)="(?!\/)(app\.js|metrics\.js|style\.css|launch-url\.js)/g, '$1="/$2')
        .replace('href="/style.css"', 'href="/style.css?v=20"')
        .replace('src="/app.js"', 'src="/app.js?v=26"')
        .replace('src="/metrics.js"', 'src="/metrics.js?v=20"')
        .replace(VERSION_PLACEHOLDER, SERVICE_ID)
        .replace(INSTANCE_PLACEHOLDER, instance);
    const assets = new Map(await Promise.all(ASSETS.map(async ({ path, file, type }) => {
        const body = await readFile(new URL(file, import.meta.url));
        return [path, { type, body }];
    })));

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
        if (path === OWNER_PATH && (acceptOptions || retire)) {
            await owner(request, response);
            return;
        }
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
            const requested = String(request.headers['access-control-request-headers'] ?? '')
                .toLowerCase().split(',').map((header) => header.trim()).sort().join(',');
            const allowed = requested === TOKEN_HEADER || (action && requested === GENERATION_HEADER + ',' + TOKEN_HEADER);
            if (request.headers['access-control-request-method'] !== method || !allowed) {
                sendJson(response, 403, { error: 'forbidden' });
                return;
            }

            response.writeHead(204, {
                'Access-Control-Allow-Origin': 'null',
                'Access-Control-Allow-Headers': requested,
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

        try {
            let body;
            if (thresholdWrite) {
                const change = await readThresholdChange(request);
                if (!change) {
                    sendJson(response, 400, { error: 'threshold_invalid' });
                    return;
                }
                body = change.join(',');
            }
            const header = request.headers[GENERATION_HEADER];
            const generation = header === undefined ? undefined : Number(header);
            if (header !== undefined && (!action || !/^(0|[1-9]\d{0,15})$/.test(header)
                || !Number.isSafeInteger(generation))) {
                sendJson(response, 400, { error: 'gateway_generation_invalid' });
                return;
            }
            sendJson(response, 200, await controller.request(path, method, body, generation));
        } catch (error) {
            if (thresholdWrite || path === '/api/savings' || path === '/api/threshold') {
                if (error.code === 'threshold_busy') {
                    sendJson(response, 409, { error: error.code });
                } else {
                    sendBiliError(response, error);
                }
                return;
            }
            const reason = error.code ?? 'helper_unavailable';
            if (reason === 'switch_in_progress') {
                sendJson(response, 409, { error: reason });
                return;
            }
            sendJson(response, panelErrorStatus(reason), { error: reason, gateway: await controller.actual() });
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

    server.panelRequest = controller.request;
    server.panelInstance = instance;
    return server;
}
