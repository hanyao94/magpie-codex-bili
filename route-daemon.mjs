import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBiliClient } from './bili.mjs';
import { identifyOwner } from './daemon-owner.mjs';
import { startFixedRouter } from './fixed-router.mjs';
import { loadDesktopPageSecret } from './panel-key.mjs';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { DESKTOP_PORT } from './proxy-recovery.mjs';
import { registerProxyRecovery } from './recovery-registration.mjs';
import { setRouteLogin } from './route-login.mjs';
import { startRouteService } from './service.mjs';
import { checkRouteHealth } from './route-config.mjs';

export async function startIndependentDaemon({
    port = DESKTOP_PORT, routePort = 3489, env = process.env, home = homedir(), platform = process.platform,
    fetcher = globalThis.fetch, magpieOrigin, biliOrigin, health = () => checkRouteHealth(fetcher),
    bili = createBiliClient(fetcher, biliOrigin, { env, home, platform }), pageSecret,
    nativeDirectory = fileURLToPath(new URL('./ui/.runtime/', import.meta.url)), optionsFile,
    options = {}, startNative, osRecovery = false, onClose,
} = {}) {
    const { dataDirectory } = resolvePluginDirectories({ env, home, platform });
    const key = pageSecret ?? await loadDesktopPageSecret(dataDirectory, env);
    let router;
    let native;
    let server;
    let retry;
    let retirement;
    let closed = false;
    let pendingOptions = options;

    async function close() {
        if (closed) {
            return;
        }
        closed = true;
        clearTimeout(retry);
        clearTimeout(retirement);
        await native?.close();
        await router?.close();
        if (server?.listening) {
            await new Promise((resolve) => server.close(resolve));
        }
        onClose?.();
    }

    function retireWhenIdle() {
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
            acceptOptions: accept, retire: retireWhenIdle, setLogin: osRecovery ? setRouteLogin : undefined });
        if (routePort) {
            await bindRouter();
        }
        const nativeStart = startNative ?? (await import('./native-panel.mjs')).startNativePanel;
        native = await nativeStart({
            directory: nativeDirectory, stateDirectory: join(dataDirectory, 'CodexBiliMagpieRoute', 'native-commands'),
            optionsFile, request: server.panelRequest, options: pendingOptions, instance: server.panelInstance,
            onError: () => console.error('[codex-bili-magpie-route] Native panel state unavailable'),
        });
        if (osRecovery) {
            void registerProxyRecovery(server);
        }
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
