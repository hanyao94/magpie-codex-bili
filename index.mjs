import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { identifyOwner, notifyOwner, PACKAGE_VERSION } from './daemon-owner.mjs';
import { ownEntry, registryFor } from './native-panel.mjs';
import { loadDesktopPageSecret } from './panel-key.mjs';
import { DESKTOP_PORT } from './proxy-recovery.mjs';
import { setRouteLogin } from './route-login.mjs';
import { startRouteService } from './service.mjs';

export { loadDesktopPageSecret } from './panel-key.mjs';
export { registerProxyRecovery } from './recovery-registration.mjs';

let currentOptions = {};
let interval;
let starting;
const auxiliary = new Map();
const packageRoot = dirname(fileURLToPath(import.meta.url));

export async function userPanelPort(port, directory = packageRoot, file = registryFor(directory)) {
    try {
        if ((await stat(file)).size > 4 * 1024 * 1024) {
            return false;
        }
        const registry = JSON.parse(await readFile(file, 'utf8'));
        return Array.isArray(registry.plugins) && registry.plugins.some((entry) =>
            ownEntry(entry, directory) && Number(entry.options?.port) === port);
    } catch {
        return false;
    }
}

function occupied(port) {
    return new Promise((resolve) => {
        const socket = connect({ host: '127.0.0.1', port });
        const finish = (value) => {
            socket.destroy();
            resolve(value);
        };
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
        socket.setTimeout(700, () => finish(true));
    });
}

async function launch() {
    if (process.platform === 'win32') {
        // Magpie owns the complete Windows host job. The user task creates the router in its own lifetime.
        await setRouteLogin('start');
        return;
    }
    const entry = fileURLToPath(new URL('./route-daemon.mjs', import.meta.url));
    const child = spawn(process.execPath, ['--no-env-file', entry], {
        detached: true, stdio: 'ignore', windowsHide: true,
    });
    await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
    });
    child.unref();
}

async function ensureOwner(port, sendOptions) {
    const key = await loadDesktopPageSecret();
    let owner = await identifyOwner(port, key);
    if (owner && owner.version !== PACKAGE_VERSION) {
        // Only the process proving possession of this installation's key can be retired.
        const compare = (left, right) => left.localeCompare(right, 'en', { numeric: true });
        if (compare(owner.version, PACKAGE_VERSION) < 0) {
            await notifyOwner(port, key, owner.instance, 'retire');
            for (let attempt = 0; attempt < 20 && await occupied(port); attempt++) {
                await delay(100);
            }
            owner = null;
        }
    }
    if (!owner) {
        if (await occupied(port)) {
            return;
        }
        await launch();
        for (let attempt = 0; attempt < 26 && !owner; attempt++) {
            await delay(180);
            owner = await identifyOwner(port, key);
        }
        sendOptions = true;
    }
    if (owner && sendOptions) {
        await notifyOwner(port, key, owner.instance, 'options', currentOptions);
    }
}

function startOwner(port, sendOptions) {
    starting ??= ensureOwner(port, sendOptions)
        .catch(() => console.error('[codex-bili-magpie-route] Local router owner unavailable'))
        .finally(() => {
            starting = undefined;
        });
    return starting;
}

export default {
    id: 'codex-bili-magpie-route',
    server: async (_input, options = {}) => {
        const port = Number(options.port ?? DESKTOP_PORT);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
            throw new Error('Invalid Codex route plugin port');
        }
        const desktop = port === DESKTOP_PORT || await userPanelPort(port);
        if (desktop) {
            currentOptions = options;
            await startOwner(DESKTOP_PORT, true);
            if (!interval) {
                interval = setInterval(() => {
                    void startOwner(DESKTOP_PORT, false);
                }, 5000);
                interval.unref();
            }
        }
        if (port !== DESKTOP_PORT && port !== 3489) {
            // An explicitly configured service port shares the authenticated desktop controller.
            // Magpie also assigns temporary service ports to isolated discovery hosts.
            if (!auxiliary.has(port)) {
                const key = await loadDesktopPageSecret();
                const request = async (path, method, body, expectedGeneration) => {
                    const owner = await identifyOwner(DESKTOP_PORT, key);
                    if (!owner) {
                        throw new Error('route_owner_unavailable');
                    }
                    return notifyOwner(DESKTOP_PORT, key, owner.instance, 'request',
                        { path, method, body, expectedGeneration });
                };
                const upstreamController = desktop ? {
                    request,
                    actual: () => request('/api/status', 'GET').then((status) => status.gateway).catch(() => undefined),
                } : undefined;
                const pending = startRouteService({ port, pageSecret: key, upstreamController }).catch(() => {
                    auxiliary.delete(port);
                });
                auxiliary.set(port, pending);
            }
            await auxiliary.get(port);
        }
        return {};
    },
};
