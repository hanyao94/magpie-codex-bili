import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBiliClient } from './bili.mjs';
import { identifyOwner } from './daemon-owner.mjs';
import { startFixedRouter } from './fixed-router.mjs';
import { loadDesktopPageSecret } from './panel-key.mjs';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { DESKTOP_PORT } from './proxy-recovery.mjs';
import { setRouteLogin } from './route-login.mjs';
import { startRouteService } from './service.mjs';
import { checkRouteHealth, createRouteConfig } from './route-config.mjs';

const RECOVERY_BACKOFF = [1_000, 3_000, 10_000, 30_000];

export async function startIndependentDaemon({
    port = DESKTOP_PORT, routePort = 3489, env = process.env, home = homedir(), platform = process.platform,
    fetcher = globalThis.fetch, magpieOrigin, biliOrigin, health = () => checkRouteHealth(fetcher),
    bili = createBiliClient(fetcher, biliOrigin, { env, home, platform }), pageSecret,
    nativeDirectory = fileURLToPath(new URL('./ui/.runtime/', import.meta.url)), optionsFile,
    options = {}, startNative, osRecovery = false, prepareProxy, setLogin, onClose,
    recoveryIntervalMs = 15_000, recoveryBackoffMs = RECOVERY_BACKOFF,
} = {}) {
    const { dataDirectory } = resolvePluginDirectories({ env, home, platform });
    const key = pageSecret ?? await loadDesktopPageSecret(dataDirectory, env);
    let router;
    let native;
    let server;
    let retry;
    let proxyTimer;
    let retirement;
    let retiring = false;
    let closed = false;
    let pendingOptions = options;
    let preparing;

    const startProxy = prepareProxy ?? (osRecovery ? async (options) => {
        const { ensureCompressionProxy } = await import('./recovery-registration.mjs');
        return ensureCompressionProxy({ env, home, platform, origin: biliOrigin, ...options });
    } : undefined);
    const login = setLogin ?? (osRecovery ? (enabled) => setRouteLogin(enabled, { env, home, platform }) : undefined);

    function ensureProxy(options) {
        if (!preparing) {
            preparing = Promise.resolve().then(() => startProxy(options)).finally(() => {
                preparing = undefined;
            });
        }
        return preparing;
    }

    function keepCompression(next) {
        if (!startProxy) {
            return;
        }
        const config = createRouteConfig({ env, home, platform, fetcher, fixedPrefix: next.prefix });
        const current = () => !closed && !retiring && router === next && next.state.status().mode === 'compression';
        async function canStart() {
            if (!current()) {
                return false;
            }
            const routes = await config.status();
            return current() && routes.length > 0 && routes.every(({ mode }) => mode === 'fixed');
        }
        let failures = 0;
        async function check() {
            let nextDelay = recoveryIntervalMs;
            try {
                if (await canStart()) {
                    await ensureProxy({ canStart });
                }
                failures = 0;
            } catch {
                nextDelay = recoveryBackoffMs[Math.min(failures, recoveryBackoffMs.length - 1)] ?? recoveryIntervalMs;
                if (failures === 0) {
                    console.error('[codex-bili-magpie-route] Saved compression service unavailable. Retrying.');
                }
                failures++;
            }
            if (!closed && !retiring && router === next) {
                proxyTimer = setTimeout(check, nextDelay);
                proxyTimer.unref();
            }
        }
        void check();
    }

    async function close() {
        if (closed) {
            return;
        }
        closed = true;
        clearTimeout(retry);
        clearTimeout(proxyTimer);
        clearTimeout(retirement);
        await native?.close();
        await router?.close();
        if (server?.listening) {
            await new Promise((resolve) => server.close(resolve));
        }
        onClose?.();
    }

    function retireWhenIdle() {
        retiring = true;
        clearTimeout(proxyTimer);
        clearTimeout(retirement);
        if (router?.busy()) {
            retirement = setTimeout(retireWhenIdle, 500);
            return;
        }
        void close();
    }

    async function bindRouter() {
        if (closed) {
            return;
        }
        try {
            const next = await startFixedRouter({ port: routePort, env, platform, home, fetcher, bili,
                magpieOrigin, biliOrigin, health });
            if (closed) {
                await next.close();
                return;
            }
            router = next;
            keepCompression(next);
        } catch (error) {
            if (routePort === 0) {
                throw error;
            }
            retry = setTimeout(() => {
                void bindRouter();
            }, 2500);
            retry.unref();
        }
    }

    const accept = (value) => {
        pendingOptions = value;
        return native?.accept(value);
    };
    try {
        // Win the control port before publishing state or taking the data port.
        if (!routePort) {
            await bindRouter();
        }
        server = await startRouteService({ port, pageSecret: key, env, platform, home, fetcher, bili, health,
            fixedRouter: () => router, fixedPrefix: router?.prefix ?? 'http://127.0.0.1:' + routePort + '/magpie',
            acceptOptions: accept, retire: retireWhenIdle, setLogin: login, prepareProxy: startProxy && ensureProxy });
        if (routePort) {
            await bindRouter();
        }
        const nativeStart = startNative ?? (await import('./native-panel.mjs')).startNativePanel;
        native = await nativeStart({
            directory: nativeDirectory, stateDirectory: join(dataDirectory, 'CodexBiliMagpieRoute', 'native-commands'),
            optionsFile, request: server.panelRequest, options: pendingOptions, instance: server.panelInstance,
            onError: () => console.error('[codex-bili-magpie-route] Native panel state unavailable'),
        });
        return {
            get router() {
                return router;
            },
            server,
            native,
            close,
        };
    } catch (error) {
        await close();
        throw error;
    }
}

if (import.meta.main) {
    const port = Number(process.argv[2] ?? DESKTOP_PORT);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        process.exitCode = 1;
    } else {
        try {
            const daemon = await startIndependentDaemon({ port, osRecovery: port === DESKTOP_PORT });
            const stop = () => {
                void daemon.close();
            };
            process.once('SIGTERM', stop);
            process.once('SIGINT', stop);
        } catch {
            const owner = await identifyOwner(port, await loadDesktopPageSecret()).catch(() => null);
            process.exitCode = owner ? 0 : 1;
        }
    }
}
