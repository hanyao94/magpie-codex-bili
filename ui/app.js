const token = document.querySelector('meta[name="codex-route-token"]').content;
const nativePage = window.codexBiliNativePage;
const panelVersion = nativePage ? 'native-1' : document.querySelector('meta[name="codex-route-panel-version"]').content;
const panelInstance = document.querySelector('meta[name="codex-route-panel-instance"]').content;
const refresh = document.querySelector('#refresh');
const connectionStatus = document.querySelector('#connection-status');
const connect = document.querySelector('#connect');
const disconnect = document.querySelector('#disconnect');
const rollback = document.querySelector('#rollback');
const routePanel = document.querySelector('#route-panel');
const routeGuidance = document.querySelector('#route-guidance');
const routeObserved = document.querySelector('#route-observed');
const routeState = document.querySelector('#route-state');
const loginRoute = document.querySelector('#login-route');
const providerRoute = document.querySelector('#provider-route');
const biliHealth = document.querySelector('#bili-health');
const magpieHealth = document.querySelector('#magpie-health');
const chainHealth = document.querySelector('#chain-health');
const feedback = document.querySelector('#feedback');

const messages = {
    route_conflict: 'Codex 配置已变动。请刷新后核对当前设置，再重试。',
    route_third_party_provider: '当前 Codex 配置选用了第三方供应商。若要在这份配置启用压缩，请先在 Magpie 的「智能体 → Codex」选择并连接所需模型，再回来刷新。',
    route_active_profile: '当前 Codex 使用专用配置（profile）。如需对默认 Codex 启用压缩，请在 Magpie 的「智能体 → Codex」核对适用范围，再回来刷新。',
    route_auth_confirmation_required: 'Codex 选择了 Magpie，但缺少供应商配置。请在 Magpie 的「智能体 → Codex」用当前登录方式重新连接，再回来点击「启用上下文压缩」。Magpie 会按当前账号的状态补齐认证设置。',
    route_toml_invalid: 'Codex 的 config.toml 无法解析。请修正文件的 TOML 语法并刷新，再启用压缩。',
    route_write_failed: '插件无法写入 config.toml 或备份目录。请检查当前用户的目录写入权限，再点击启用。',
    route_unsupported_layout: '插件无法安全修改这份 TOML 的写法。请在 Magpie 的「智能体 → Codex」连接所需配置后回来刷新。',
    fixed_routes_required: '请先点击「启用上下文压缩」完成首次设置。',
    fixed_port_unavailable: '本机插件服务尚未就绪。请确认 3489 端口可用，面板会自动重试。',
    magpie_unavailable: '请先启动 Magpie 网关。面板检测到它在线后即可启用压缩。',
    proxy_port_occupied: '本机 8787 端口由其他服务占用。请释放该端口，或恢复原先的 billion-context 服务后重试。',
    proxy_start_failed: '压缩服务启动失败。请核对 billion-context 的配置文件，再点击「启用上下文压缩」重试。',
    proxy_dependency_missing: '安装包中缺少 billion-context。请通过 Magpie 重新安装 npm 插件。从本地目录安装时，请在插件目录运行 bun install --ignore-scripts。',
    proxy_address_mismatch: 'billion-context 使用自定义监听设置。请核对它的 host、port、ACP_HOST 和 ACP_PORT。当前插件使用 127.0.0.1:8787。',
    proxy_config_unreadable: '无法读取 billion-context 配置。请检查 BILI_CONFIG_FILE 指向的文件是否存在、JSON 格式及当前用户的读取权限，然后重试。',
    migration_backup_missing: '未找到与当前配置匹配的接入备份，无法自动恢复地址。',
    route_login_unavailable: '插件未能登记登录启动项。请检查当前用户的启动权限后重试。',
    helper_unavailable: '无法读取 Codex 配置。请确认当前用户可以读取和写入 Codex 配置目录，再刷新。',
    gateway_unsupported: '当前 Magpie 网关版本尚未接入即时切换。',
    gateway_state_unavailable: '暂时无法读取网关生效模式。',
    gateway_forbidden: '切换签名未通过，请重新打开面板后重试。',
    gateway_commit_failed: '网关未能保存切换，请查看当前线路后重试。',
    gateway_generation_changed: '线路已被另一操作更新，请查看当前线路后重试。',
    gateway_turn_busy: '会话仍在处理请求，等当前轮结束后可以重试。',
    checkpoint_missing: '旧会话的续聊资料缺失，切换未提交。',
    checkpoint_unverified: '未能核对旧会话的续聊历史，切换未提交。',
    checkpoint_unavailable: '暂时无法读取旧会话的续聊资料，切换未提交。',
    checkpoint_over_budget: '旧会话的续聊资料超过预算，切换未提交。',
    chain_unavailable: '压缩服务到 Magpie 的转发检查未通过。请确认两个服务均已启动，再重试。',
    switch_in_progress: '正在执行另一次切换。请刷新后重试。',
    command_interrupted: '未收到操作回执。请先核对实际线路，再决定是否重试。',
    native_command_rejected: '宿主未接受本次操作，请稍后重试。',
    page_expired: '页面已过期，请刷新后重试。',
};
const routeLabels = {
    compression: '上下文压缩已启用',
    direct: '已切到 Magpie 直连',
    legacy: '仍使用旧代理地址',
    conflict: '需要检查配置',
    unknown: '状态不可用',
    available: '可启用上下文压缩',
};

const unavailable = '暂时无法读取本地路由状态。可刷新重试，或从 Magpie 侧栏重新打开插件。';
const onlineInterval = 4000;
const recoveryInterval = 2000;
const routeCheckInterval = 15000;
const serviceVersionPattern = /^codex-bili-magpie-route\/panel-v[1-9][0-9]*$/;
const serviceInstancePattern = /^[0-9a-f]{32}$/;

let busy = false;
let haveRoutes = false;
let currentRoute = 'unknown';
let chainReady = false;
let canStartProxy = false;
let needsReload = false;
let stale = false;
let migration;
let migrationGeneration;
let gatewayGeneration;
let metricsRead;
let metricsRevision;
let lastServiceInstance = panelInstance;
let connectionFailures = 0;
let checkingConnection = false;
let refreshRequested = true;
let retryRouteStatus = false;
let lastRouteCheck = -Infinity;
let forwardingCheckFailed = false;
let routeActionVersion = 0;
let routeActionMessage = '';
let routeStatusMessage = '';
let healthTimer;

function panelAvailable() {
    return !stale && !needsReload;
}

function updateControls() {
    const locked = busy || !panelAvailable();
    const canEnable = migration?.canEnable ?? haveRoutes;
    refresh.disabled = busy;
    connect.disabled = locked || !canEnable || (!chainReady && !canStartProxy)
        || (currentRoute === 'compression' && !canStartProxy);
    disconnect.hidden = !haveRoutes;
    disconnect.disabled = locked || !haveRoutes || currentRoute === 'direct';
    rollback.hidden = !migration?.canRollback;
    rollback.disabled = busy || !panelAvailable() || !migration?.canRollback || currentRoute !== 'direct';
    metrics.updateControls();
}

function markDisconnected() {
    connectionFailures += 1;
    stale = true;
    connectionStatus.textContent = '面板服务暂时不可用，正在自动重连。已读取的数据会保留。';
    updateControls();

    if (!checkingConnection) {
        scheduleHealthCheck(0);
    }
}

function markExpired() {
    needsReload = true;
    connectionStatus.textContent = '面板凭据已过期，正在等待服务就绪后重新载入。';
    updateControls();

    if (!checkingConnection) {
        scheduleHealthCheck(0);
    }
}

function scheduleHealthCheck(delay) {
    clearTimeout(healthTimer);
    healthTimer = setTimeout(() => void checkConnection(), delay);
}

async function readServiceMarker() {
    try {
        if (nativePage) {
            const snapshot = await nativePage.readSnapshot();
            if (!snapshot) {
                return null;
            }
            const revision = [snapshot.reads?.savings?.at, snapshot.reads?.threshold?.at].join(':');
            if (revision !== metricsRevision) {
                metricsRevision = revision;
                refreshRequested = true;
            }
            return { version: panelVersion, instance: snapshot.instance };
        }
        const response = await fetch('/plugin-health', {
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'error',
            signal: AbortSignal.timeout(1500),
        });
        if (!response.ok) {
            return null;
        }

        const version = await response.text();
        const instance = response.headers.get('X-Codex-Route-Instance');
        if (serviceVersionPattern.exec(version)?.[0] !== version || !serviceInstancePattern.test(instance)) {
            return null;
        }

        return { version, instance };
    } catch {
        return null;
    }
}

async function checkConnection() {
    if (checkingConnection) {
        return;
    }

    checkingConnection = true;
    clearTimeout(healthTimer);
    try {
        const service = await readServiceMarker();
        const hasActiveOperation = busy || metrics.isSaving();
        if (!service) {
            markDisconnected();
            return;
        }

        if (service.version !== panelVersion) {
            markExpired();
        } else if (!needsReload && service.instance !== lastServiceInstance) {
            lastServiceInstance = service.instance;
            stale = true;
            connectionStatus.textContent = '面板服务已重新启动，正在等待刷新数据。';
            updateControls();
        }

        if (hasActiveOperation) {
            return;
        }

        if (needsReload) {
            if (!nativePage) {
                location.replace('/panel?t=' + Date.now() + location.hash);
            }
            return;
        }

        if (refreshRequested || stale) {
            refreshRequested = false;
            await refreshPanel();
        } else if (retryRouteStatus || performance.now() - lastRouteCheck >= routeCheckInterval) {
            await refreshPanel({ statusOnly: true });
        }
    } finally {
        checkingConnection = false;
        const waitingForRecovery = !panelAvailable() || refreshRequested || retryRouteStatus;
        scheduleHealthCheck(waitingForRecovery ? recoveryInterval : onlineInterval);
    }
}

async function requestLocal(path, method = 'GET', body) {
    const generation = path === '/api/disconnect' ? gatewayGeneration : (migrationGeneration ?? gatewayGeneration);
    if (nativePage) {
        return nativePage.call(path, method, body, generation);
    }
    let response;
    let data;
    try {
        const headers = { 'X-Codex-Route-Token': token };
        if (method === 'POST' && path !== '/api/threshold/change' && Number.isSafeInteger(generation)) {
            headers['X-Codex-Route-Generation'] = String(generation);
        }
        response = await fetch(path, {
            method,
            body,
            headers,
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'error',
            signal: AbortSignal.timeout(method === 'GET' ? readTimeout(path) : routeActionTimeout(path)),
        });
        data = await response.json();
    } catch {
        markDisconnected();
        throw new Error('transport');
    }

    if (!response.ok) {
        if (data?.error === 'page_expired') {
            markExpired();
        }

        throw new Error(data?.error);
    }

    return data;
}

function setBusy(next) {
    busy = next;
    updateControls();
}

function showFeedback() {
    const notes = new Set([routeActionMessage, routeStatusMessage]);
    notes.delete('');
    notes.delete(routeGuidance.textContent);
    feedback.textContent = [...notes].join(' ');
}

function showHealth(element, healthy) {
    if (typeof healthy !== 'boolean') {
        element.textContent = '未知';
        element.dataset.state = 'unknown';
        return;
    }

    element.textContent = healthy ? '正常' : '不可用';
    element.dataset.state = healthy ? 'healthy' : 'unavailable';
}

function routeActionTimeout(path) {
    if (path === '/api/disconnect') {
        return 120_000;
    }
    return path === '/api/connect' ? 45_000 : 15_000;
}

function readTimeout(path) {
    return path === '/api/savings' ? 40000 : 7000;
}

function configurationMessage(reason, field) {
    if (reason === 'route_custom_address') {
        const fields = ['openai_base_url', 'model_providers.magpie.base_url', 'OPENAI_BASE_URL'];
        const key = fields.includes(field) ? field : 'Codex 的线路地址';
        return key + ' 已设置自定义地址。插件已保留这份配置。如要改用本机 Magpie，请在「智能体 → Codex」确认连接后再刷新。';
    }
    if (reason === 'route_active_profile' && field === 'magpie.config.toml') {
        return '检测到 Magpie 专用配置 magpie.config.toml。若要为默认 Codex 启用压缩，请到「智能体 → Codex」将适用范围设为全部 Codex，再回来刷新。';
    }
    return messages[reason] ?? '';
}

function firstUseGuidance(missing = []) {
    if (missing.includes('config.toml')) {
        return '点击启用后，插件会启动压缩服务并为 Codex 创建所需配置。若 Codex 已打开，启用后请完整退出并重新打开一次。';
    }
    if (missing.length) {
        return '点击启用后，插件会备份现有配置并补齐缺少的地址。若 Codex 已打开，启用后请完整退出并重新打开一次。';
    }
    return '点击启用后，插件会备份并更新 Codex 的本机线路。若 Codex 已打开，启用后请完整退出并重新打开一次。';
}

function showStatus({ routes, health, error, gateway, gatewayError, migration: nextMigration }) {
    migration = nextMigration;
    migrationGeneration = migration?.generation;
    gatewayGeneration = gateway?.generation;
    const fixed = migration?.state === 'fixed' || (routes?.length > 0 && routes.every(({ mode }) => mode === 'fixed'));
    const originalGateway = routes?.length === 2 && routes.every(({ mode }) => mode === 'direct') && gateway?.source !== 'plugin';
    haveRoutes = (fixed || originalGateway) && (gateway?.mode === 'compression' || gateway?.mode === 'direct');
    let state = migration?.state === 'conflict' || error === 'route_conflict' ? 'conflict' : 'unknown';
    if (haveRoutes) {
        state = gateway.mode;
    } else if (migration?.state === 'available') {
        state = 'available';
    } else if (routes?.some(({ mode }) => mode === 'connected')) {
        state = 'legacy';
    }
    currentRoute = state;
    chainReady = health?.billionContext === true && health?.fullPath === true;
    canStartProxy = migration?.canEnable === true && health?.billionContext === false && health?.magpie === true;
    retryRouteStatus = error === 'helper_unavailable'
        || gatewayError === 'gateway_state_unavailable' || !chainReady || health?.magpie !== true;
    connect.textContent = currentRoute === 'compression' && canStartProxy ? '重新启动压缩服务' : '启用上下文压缩';

    const login = routes?.find(({ section }) => section === 'top-level');
    const provider = routes?.find(({ section }) => section === 'model_providers.magpie');
    const routeText = (entry) => entry?.mode === 'missing' ? '启用时自动配置' : entry?.route;
    loginRoute.textContent = routeText(login) ?? '—';
    providerRoute.textContent = routeText(provider) ?? (fixed || state === 'available' ? '使用 Codex 默认供应商，无需填写' : '—');
    routeState.textContent = routeLabels[state];
    routeState.dataset.state = state;
    const reason = migration?.reason ?? error ?? (state === 'legacy' ? 'fixed_routes_required' : gatewayError);
    const problem = configurationMessage(reason, migration?.field);
    if (migration && !fixed && !haveRoutes) {
        const overview = document.querySelector('.overview');
        if (overview && overview.previousElementSibling !== routePanel) {
            overview.before(routePanel);
        }
        routeGuidance.textContent = problem || firstUseGuidance(migration.missing);
    } else {
        routeGuidance.textContent = '切换从下一轮生效。正在输出或调用工具的轮次会沿用已选线路。';
    }
    routeObserved.hidden = !fixed || gateway?.source !== 'plugin';
    if (!routeObserved.hidden) {
        if (gateway.activeMode === gateway.mode) {
            routeObserved.textContent = gateway.mode === 'direct'
                ? '已收到直连 Magpie 的模型请求。'
                : '已收到经过上下文压缩服务转发的模型请求。';
        } else {
            routeObserved.textContent = '正在等待第一个模型请求。首次启用后，请重新打开已在运行的 Codex，再发送一条消息。';
        }
    }
    showHealth(biliHealth, health?.billionContext);
    showHealth(magpieHealth, health?.magpie);

    const firstForwardingFailure = !forwardingCheckFailed && health?.fullPath === false
        && health.billionContext === true && health.magpie === true;
    forwardingCheckFailed = health?.fullPath === false;
    if (firstForwardingFailure) {
        chainHealth.textContent = '复查中';
        chainHealth.dataset.state = 'checking';
    } else {
        showHealth(chainHealth, health?.fullPath);
    }

    return problem;
}

async function readStatus() {
    const actionVersion = routeActionVersion;
    lastRouteCheck = performance.now();
    for (let attempt = 0; ; attempt++) {
        try {
            const status = await requestLocal('/api/status');
            // A delayed background read can contain the configuration from before a switch.
            if (actionVersion !== routeActionVersion) {
                return null;
            }

            routeStatusMessage = showStatus(status);
            return haveRoutes;
        } catch (error) {
            if (actionVersion !== routeActionVersion) {
                return null;
            }

            if (error.message === 'transport' && attempt === 0) {
                await new Promise((resolve) => setTimeout(resolve, 350));
                if (actionVersion !== routeActionVersion) {
                    return null;
                }

                continue;
            }

            haveRoutes = false;
            migration = undefined;
            canStartProxy = false;
            retryRouteStatus = true;
            routeStatusMessage = messages[error.message] ?? unavailable;
            return false;
        }
    }
}

async function update(action) {
    if (busy || !panelAvailable()) {
        return;
    }

    routeActionVersion += 1;
    setBusy(true);
    const firstEnable = action === 'connect' && migration?.state === 'available';
    const preparing = {
        rollback: '正在恢复已备份的 Codex 入口…',
        connect: firstEnable ? '正在准备压缩服务并检查 Codex 配置…' : '正在检查压缩服务…',
        disconnect: '切换中，正在核对旧会话的续聊资料…',
    };
    routeActionMessage = preparing[action];
    showFeedback();

    let message;
    let submitted = false;
    try {
        await requestLocal('/api/' + action, 'POST');
        submitted = true;
    } catch (error) {
        message = configurationMessage(error.message, migration?.field);
    }

    const confirmed = await readStatus();
    const expected = action === 'connect' ? 'compression' : 'direct';
    if (action === 'rollback' && submitted && migration?.state !== 'fixed') {
        message = '已恢复接入前的地址。重新打开 Codex 后生效。';
    } else if (submitted && ['connect', 'disconnect'].includes(action) && confirmed && currentRoute === expected) {
        if (firstEnable) {
            message = '首次设置已完成。';
        } else {
            message = action === 'connect' ? '下一轮将启用上下文压缩。' : '下一轮将直连 Magpie。';
        }
    } else if (!message) {
        message = confirmed ? '当前线路尚未切换到目标模式。' : '暂时无法确认切换结果。';
    }

    routeActionMessage = message;
    showFeedback();
    setBusy(false);
}

async function refreshPanel({ statusOnly = false } = {}) {
    const failuresBeforeRefresh = connectionFailures;
    try {
        if (await readStatus() === null) {
            return;
        }

        showFeedback();
        if (!needsReload && connectionFailures === failuresBeforeRefresh) {
            stale = false;
            connectionStatus.textContent = '';
        }
        // Statistics can still be loading when a route is ready to use.
        if (!statusOnly && !metricsRead) {
            metricsRead = metrics.refresh().then((complete) => {
                if (!complete && !nativePage) {
                    refreshRequested = true;
                }
            }).catch(() => {
                refreshRequested = true;
            }).finally(() => {
                metricsRead = undefined;
            });
        }
    } finally {
        updateControls();
    }
}

refresh.addEventListener('click', () => {
    refreshRequested = true;
    void checkConnection();
});
connect.addEventListener('click', () => update('connect'));
disconnect.addEventListener('click', () => update('disconnect'));
rollback.addEventListener('click', () => update('rollback'));

document.addEventListener('DOMContentLoaded', () => void checkConnection(), { once: true });
