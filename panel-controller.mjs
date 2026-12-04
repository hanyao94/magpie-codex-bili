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
        'gateway_generation_changed'].includes(code) || code.startsWith('checkpoint_')) {
        return 409;
    }
    return 503;
}

export function createPanelController({
    env = process.env, platform = process.platform, home, fetcher = globalThis.fetch, pageSecret,
    bili = createBiliClient(fetcher, undefined, { env, platform, home }), fixedRouter,
    fixedPrefix = FIXED_PREFIX, health = () => checkRouteHealth(fetcher), setLogin,
}) {
    const routeConfig = createRouteConfig({ env, platform, home, fetcher, fixedPrefix });
    const legacy = createGatewaySwitch({ fetcher, bili, pageSecret, env, platform, home });
    const fixed = () => typeof fixedRouter === 'function' ? fixedRouter() : fixedRouter;
    const isFixed = (routes) => routes?.length === 2 && routes.every(({ mode }) => mode === 'fixed');
    let switching;
    let saving = false;

    async function status() {
        const [route, live] = await Promise.all([
            routeConfig.status().then((routes) => ({ routes }))
                .catch((error) => ({ error: error instanceof RouteError ? error.code : 'helper_unavailable' })),
            health(),
        ]);
        const { routes } = route;
        let gateway;
        let gatewayError;
        if (isFixed(routes)) {
            const router = fixed();
            if (router) {
                gateway = router.state.status();
            } else {
                gatewayError = 'fixed_port_unavailable';
            }
        } else {
            try {
                gateway = await legacy.get();
            } catch (error) {
                gatewayError = error.code;
            }
        }
        const value = { ...route, ...(gateway ? { gateway } : { gatewayError }), health: live };
        if (fixedRouter !== undefined) {
            const current = isFixed(routes);
            const ready = Boolean(fixed());
            const canAdopt = Boolean(routes && !current && ready && live.magpie);
            let migrationState = 'unavailable';
            if (route.error === 'route_conflict') {
                migrationState = 'conflict';
            } else if (current) {
                migrationState = 'fixed';
            } else if (canAdopt) {
                migrationState = 'available';
            }
            value.migration = { state: migrationState, canAdopt, canRollback: current && await routeConfig.canRollback() };
            if (route.error) {
                value.migration.reason = route.error;
            } else if (!ready) {
                value.migration.reason = 'fixed_port_unavailable';
            } else if (!live.magpie) {
                value.migration.reason = 'magpie_unavailable';
            } else if (canAdopt && gatewayError === 'gateway_unsupported') {
                value.migration.reason = 'fixed_entry_available';
                delete value.gatewayError;
            }
        }
        return value;
    }

    async function change(mode, generation) {
        const routes = await routeConfig.status();
        const router = fixed();
        if (mode === 'adopt' || mode === 'rollback') {
            if (mode === 'adopt' && !router) {
                throw new RouteError('fixed_port_unavailable');
            }
            if (mode === 'adopt' && !(await health()).magpie) {
                throw new RouteError('chain_unavailable');
            }
            if (generation !== undefined && router && generation !== router.state.status().generation) {
                throw new RouteError('gateway_generation_changed');
            }
            if (mode === 'adopt' && setLogin) {
                await setLogin(true);
            }
            let result;
            try {
                if (mode === 'adopt') {
                    const compressed = routes.every(({ mode: entry }) => entry === 'connected');
                    result = await router.state.adopt(compressed, () => routeConfig.switch('adopt'));
                } else {
                    result = await routeConfig.rollback();
                }
            } catch (error) {
                if (mode === 'adopt' && !isFixed(routes) && setLogin) {
                    await setLogin(false);
                }
                throw error;
            }
            if (mode === 'rollback' && setLogin) {
                await setLogin(false);
            }
            return { ...result, routes: await routeConfig.status() };
        }
        if (isFixed(routes)) {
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
