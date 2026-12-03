import { randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { DESKTOP_PORT, installProxyRecovery } from './proxy-recovery.mjs';
import { isRouteServiceRunning, startRouteService } from './service.mjs';

const READY_INTERVAL_MS = 2000;
const RECOVERY_RETRY_DELAYS_MS = [1_000, 3_000, 10_000];
const STARTUP_DIRECTORY = new URL('./page/.runtime/', import.meta.url);

export async function loadDesktopPageSecret(dataDirectory = resolvePluginDirectories().dataDirectory) {
    const directory = process.env.MAGPIE_CODEX_BILI_DIR
        ? dirname(process.env.MAGPIE_CODEX_BILI_DIR)
        : join(dataDirectory, 'CodexBiliMagpieRoute');
    const keyFile = join(directory, 'panel-signing.key');
    try {
        return await readPageSecret(keyFile);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }

    // Publish a complete key once. Overlapping hosts must read the same key.
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stagedKey = keyFile + '.' + randomUUID() + '.tmp';
    await writeFile(stagedKey, randomBytes(32), { flag: 'wx', mode: 0o600 });
    try {
        await link(stagedKey, keyFile);
    } catch (error) {
        if (error.code !== 'EEXIST') {
            throw error;
        }
    } finally {
        await rm(stagedKey, { force: true });
    }

    return await readPageSecret(keyFile);
}

async function readPageSecret(file) {
    const key = await readFile(file);
    if (key.length !== 32) {
        throw new Error('Invalid Codex route plugin signing key');
    }

    return key;
}

async function writeStartupState(port, state) {
    // Magpie serves this asset to the launcher and skips hidden folders when watching local plugins.
    await mkdir(STARTUP_DIRECTORY, { recursive: true });
    const startupState = new URL('startup-' + port + '.js', STARTUP_DIRECTORY);
    const stagedState = new URL('startup-' + port + '.' + process.pid + '.tmp', STARTUP_DIRECTORY);
    const announcement = { state, timestamp: Date.now() };
    await writeFile(stagedState, 'window.codexBiliStartup = ' + JSON.stringify(announcement) + ';\n');
    await rename(stagedState, startupState);
}

async function announceReady(server, port) {
    await writeStartupState(port, 'ready');

    // A crashed host may leave its file behind. Only the listening host renews it.
    let active = true;
    let timer;
    const pulse = async () => {
        if (!active || !server.listening) {
            return;
        }

        try {
            await writeStartupState(port, 'ready');
        } catch {
            // An interrupted file write can be retried on the next pulse.
        }

        if (active) {
            timer = setTimeout(pulse, READY_INTERVAL_MS);
            timer.unref();
        }
    };
    server.once('close', () => {
        active = false;
        clearTimeout(timer);
    });
    timer = setTimeout(pulse, READY_INTERVAL_MS);
    timer.unref();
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

async function start(port) {
    let server;
    try {
        const pageSecret = await loadDesktopPageSecret();
        // Reload may briefly overlap the previous desktop host on the same port.
        for (let attempt = 0; ; attempt++) {
            try {
                server = await startRouteService({ port, pageSecret });
                break;
            } catch (error) {
                const retries = port === DESKTOP_PORT ? 36 : 8;
                if (error.code !== 'EADDRINUSE' || attempt >= retries) {
                    throw error;
                }

                await new Promise((resolve) => setTimeout(resolve, 250));
            }
        }

        if (port === DESKTOP_PORT) {
            await announceReady(server, port);
            void registerProxyRecovery(server);
        }
    } catch (error) {
        server?.close();
        const busy = error.code === 'EADDRINUSE';
        try {
            if (port === DESKTOP_PORT && !(busy && await isRouteServiceRunning(port))) {
                await writeStartupState(port, busy ? 'port-busy' : 'failed');
            }
        } catch {
            console.error('[codex-bili-magpie-route] 无法保存插件服务启动状态。');
        }
        if (busy && port === DESKTOP_PORT) {
            // The previous Magpie host can keep the port while it drains its requests.
            scheduleDesktopStart(port);
        }
        console.error(
            busy
                ? '[codex-bili-magpie-route] 端口 ' + port + ' 已被占用。'
                : '[codex-bili-magpie-route] 本地路由服务启动失败。'
        );
    }
}

let starting;
let desktopRetry;

function scheduleDesktopStart(port) {
    if (desktopRetry) {
        return;
    }
    desktopRetry = setTimeout(() => {
        desktopRetry = undefined;
        starting = start(port);
    }, 5_000);
    desktopRetry.unref();
}

export default {
    id: 'codex-bili-magpie-route',
    server: async (_input, options) => {
        const configured = Number(options?.port ?? DESKTOP_PORT);
        if (!Number.isInteger(configured) || configured < 1024 || configured > 65535) {
            throw new Error('Invalid Codex route plugin port');
        }

        starting ??= start(configured);
        await starting;
        return {};
    },
};
