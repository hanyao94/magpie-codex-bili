import { createBiliClient } from './bili.mjs';
import { createGatewaySwitch } from './gateway-switch.mjs';
import { checkRouteHealth, createRouteConfig, FIXED_PREFIX, RouteError } from './route-config.mjs';

export const READS = new Set(['/api/status', '/api/savings', '/api/threshold']);
export const ACTIONS = new Map([
    ['/api/connect', 'compression'], ['/api/disconnect', 'direct'], ['/api/adopt', 'adopt'], ['/api/rollback', 'rollback'],
]);

export function panelErrorStatus(code) {
    if (code === 'threshold_invalid' || code === 'unexpected_body') {
        return 400;
    }
    if (code === 'page_expired' || code === 'forbidden') {
        return 403;
    }
    if (code === 'threshold_unverified') {
        return 502;
    }
    if (['threshold_busy', 'threshold_conflict', 'threshold_config_unsupported', 'fixed_routes_required',
        'switch_in_progress', 'route_conflict', 'migration_backup_missing', 'fixed_port_unavailable',
        'gateway_generation_changed', 'proxy_port_occupied', 'proxy_address_mismatch'].includes(code) || code.startsWith('checkpoint_')) {
        return 409;
    }
    return 503;
}

export function createPanelController({
    env = process.env, platform = process.platform, home, fetcher = globalThis.fetch, pageSecret,
    bili = createBiliClient(fetcher, undefined, { env, platform, home }), fixedRouter,
    fixedPrefix = FIXED_PREFIX, health = () => checkRouteHealth(fetcher), setLogin, prepareProxy,
}) {
    const routeConfig = createRouteConfig({ env, platform, home, fetcher, fixedPrefix });
    const legacy = createGatewaySwitch({ fetcher, bili, pageSecret, env, platform, home });
    const fixed = () => typeof fixedRouter === 'function' ? fixedRouter() : fixedRouter;
    const isFixed = (routes) => Boolean(routes?.length) && routes.every(({ mode }) => mode === 'fixed');
    let switching;
    let saving = false;

    async function status() {
        const [configuration, live] = await Promise.all([
            routeConfig.inspect().catch((error) => ({ error })),
            health(),
        ]);
        const { routes, missing, error } = configuration;
        const current = isFixed(routes);
        const router = fixed();
        const value = { health: live };
        if (error) {
            value.error = error instanceof RouteError ? error.code : 'helper_unavailable';
        } else {
            value.routes = routes;
        }
        if (current) {
            if (router) {
                value.gateway = router.state.status();
            } else {
                value.gatewayError = 'fixed_port_unavailable';
            }
        } else if (fixedRouter === undefined || routes?.every(({ mode }) => mode === 'direct')) {
            try {
                value.gateway = await legacy.get();
            } catch (cause) {
                value.gatewayError = cause.code;
            }
        }
        if (fixedRouter !== undefined) {
            const canEnable = Boolean(routes && router && live.magpie);
            let state = current ? 'fixed' : 'unavailable';
            if (value.error === 'route_conflict') {
                state = 'conflict';
            } else if (!current && canEnable) {
                state = 'available';
            }
            value.migration = {
                state, canEnable, canAdopt: canEnable && !current,
                canRollback: current && await routeConfig.canRollback(), missing: missing ?? [],
            };
            if (router) {
                value.migration.generation = router.state.status().generation;
            }
            if (error) {
                value.migration.reason = error.reason ?? value.error;
                if (error.field) {
                    value.migration.field = error.field;
                }
            } else if (!router) {
                value.migration.reason = 'fixed_port_unavailable';
            } else if (!live.magpie) {
                value.migration.reason = 'magpie_unavailable';
            } else if (!current && value.gatewayError === 'gateway_unsupported') {
                value.migration.reason = 'fixed_entry_available';
                delete value.gatewayError;
            }
        }
        return value;
    }

    async function change(mode, generation) {
        const configuration = await routeConfig.inspect();
        const { routes, revision } = configuration;
        const current = isFixed(routes);
        const router = fixed();

        if (mode === 'rollback') {
            if (generation !== undefined && router && generation !== router.state.status().generation) {
                throw new RouteError('gateway_generation_changed');
            }
            const unregister = current && setLogin && await routeConfig.canRollback();
            if (unregister) {
                // An OS registration failure leaves a working fixed entry and a retryable button.
                await setLogin(false);
            }
            let result;
            try {
                result = await routeConfig.rollback();
            } catch (error) {
                if (unregister && isFixed(await routeConfig.status().catch(() => []))) {
                    await setLogin(true);
                }
                throw error;
            }
            return { ...result, routes: await routeConfig.status() };
        }
        if (mode === 'adopt' || (mode === 'compression' && fixedRouter !== undefined)) {
            if (!router) {
                throw new RouteError('fixed_port_unavailable');
            }
            if (generation !== undefined && generation !== router.state.status().generation) {
                throw new RouteError('gateway_generation_changed');
            }
            if (!(await health()).magpie) {
                throw new RouteError('magpie_unavailable');
            }
            if (mode === 'compression') {
                if (prepareProxy) {
                    await prepareProxy();
                }
                const ready = await health();
                if (!ready.billionContext || !ready.fullPath) {
                    throw new RouteError('chain_unavailable');
                }
            }

            let registered = false;
            let attached = false;
            const attach = async () => {
                // Verify the revision captured before service startup, even when it was already fixed.
                if ((await routeConfig.inspect()).revision !== revision) {
                    throw new RouteError('route_conflict');
                }
                if (!current && setLogin) {
                    await setLogin(true);
                    registered = true;
                }
                const result = await routeConfig.switch('adopt', { expectedRevision: revision, magpieVerified: true });
                attached = result.changed;
                return result;
            };
            try {
                if (mode === 'compression') {
                    return await router.state.connect(generation, attach);
                }
                const compressed = routes.every(({ mode: entry }) => entry === 'connected');
                const result = await router.state.adopt(compressed, attach);
                return { ...result, routes: await routeConfig.status() };
            } catch (error) {
                // If publishing the staged mode failed, restore only the configuration this
                // action installed. A user's edit takes precedence over rolling back its bytes.
                if (attached && await routeConfig.canRollback()) {
                    await routeConfig.rollback();
                }
                const remaining = await routeConfig.status().catch(() => []);
                if (registered && !isFixed(remaining)) {
                    await setLogin(false);
                }
                throw error;
            }
        }
        if (current) {
            if (!router) {
                throw new RouteError('fixed_port_unavailable');
            }
            return router.state.set(mode, { expectedGeneration: generation });
        }
        if (routes.some(({ mode: entry }) => entry !== 'direct')) {
            throw new RouteError('fixed_routes_required');
        }
        return legacy.set(mode, { expectedGeneration: generation });
    }

    async function request(path, method = 'GET', body, expectedGeneration) {
        if (READS.has(path) && method === 'GET') {
            if (path === '/api/status') {
                return status();
            }
            return path === '/api/savings' ? bili.savings() : bili.threshold();
        }
        if (method !== 'POST') {
            throw new RouteError('method_not_allowed');
        }
        if (path === '/api/threshold/change') {
            if (saving) {
                throw new RouteError('threshold_busy');
            }
            if (typeof body !== 'string' || !/^[1-9][0-9]{0,6},[1-9][0-9]{0,6}$/.test(body)) {
                throw new RouteError('threshold_invalid');
            }
            saving = true;
            try {
                return await bili.setThreshold(...body.split(',').map(Number));
            } finally {
                saving = false;
            }
        }
        const mode = ACTIONS.get(path);
        if (!mode) {
            throw new RouteError('not_found');
        }
        if (switching && (switching.mode !== mode || switching.generation !== expectedGeneration)) {
            throw new RouteError('switch_in_progress');
        }
        if (!switching) {
            const promise = change(mode, expectedGeneration).finally(() => {
                switching = undefined;
            });
            switching = { mode, generation: expectedGeneration, promise };
        }
        return switching.promise;
    }
    return {
        request,
        async actual() {
            const routes = await routeConfig.status().catch(() => undefined);
            if (isFixed(routes)) {
                return fixed()?.state.status();
            }
            return legacy.get().catch(() => undefined);
        },
    };
}
