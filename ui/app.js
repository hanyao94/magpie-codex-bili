const token = document.querySelector('meta[name="codex-route-token"]').content;
const nativePage = window.codexBiliNativePage;
const panelVersion = nativePage ? 'native-1' : document.querySelector('meta[name="codex-route-panel-version"]').content;
const panelInstance = document.querySelector('meta[name="codex-route-panel-instance"]').content;
const refresh = document.querySelector('#refresh');
const connectionStatus = document.querySelector('#connection-status');
const connect = document.querySelector('#connect');
const disconnect = document.querySelector('#disconnect');
const adopt = document.querySelector('#adopt');
const rollback = document.querySelector('#rollback');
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
    route_conflict: 'Codex 的路由地址与预期不一致。请检查配置后再重试。',
    fixed_routes_required: 'Codex 仍使用旧代理地址。完成固定入口迁移后即可即时切换。',
    fixed_port_unavailable: '本机固定入口未就绪。端口恢复后面板会重新读取状态。',
    magpie_unavailable: 'Magpie 网关暂时离线，恢复后可以接入固定入口。',
    migration_backup_missing: '未找到与当前配置匹配的接入备份，无法自动恢复地址。',
    route_login_unavailable: '固定入口的登录启动项未能更新，请检查本机启动权限后重试。',
    helper_unavailable: '无法读取 Codex 路由。请检查 Codex 配置文件和插件。',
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
    chain_unavailable: '本次接入的转发检查未通过。请根据上方状态重试。',
    switch_in_progress: '正在执行另一次切换。请刷新后重试。',
    command_interrupted: '未收到操作回执。请先核对实际线路，再决定是否重试。',
    native_command_rejected: '宿主未接受本次操作，请稍后重试。',
    page_expired: '页面已过期，请刷新后重试。',
};
const routeLabels = {
    compression: '上下文压缩已启用',
    direct: '已切到 Magpie 直连',
    legacy: '仍使用旧代理地址',
    conflict: '地址冲突',
    unknown: '状态不可用',
    available: '可接入固定入口',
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
let needsReload = false;
let stale = false;
let migration;
let routeGeneration;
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
    const routeLocked = busy || !panelAvailable() || !haveRoutes;
    refresh.disabled = busy;
    connect.disabled = routeLocked || !chainReady || currentRoute === 'compression';
    disconnect.disabled = routeLocked || currentRoute === 'direct';
    adopt.hidden = !migration?.canAdopt;
    adopt.disabled = busy || !panelAvailable() || !migration?.canAdopt;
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
    if (nativePage) {
        return nativePage.call(path, method, body, routeGeneration);
    }
    let response;
    let data;
    try {
        response = await fetch(path, {
            method,
            body,
            headers: { 'X-Codex-Route-Token': token },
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
    const status = routeStatusMessage === routeActionMessage ? '' : routeStatusMessage;
    feedback.textContent = [routeActionMessage, status].filter(Boolean).join(' ');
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

function showStatus({ routes, health, error, gateway, gatewayError, migration: nextMigration }) {
    migration = nextMigration;
    routeGeneration = gateway?.generation;
    const fixed = routes?.length === 2 && routes.every(({ mode }) => mode === 'fixed');
    const originalGateway = routes?.length === 2 && routes.every(({ mode }) => mode === 'direct') && gateway?.source !== 'plugin';
    haveRoutes = (fixed || originalGateway) && (gateway?.mode === 'compression' || gateway?.mode === 'direct');
    let state = error === 'route_conflict' ? 'conflict' : 'unknown';
    if (haveRoutes) {
        state = gateway.mode;
    } else if (migration?.canAdopt) {
        state = 'available';
    } else if (routes?.some(({ mode }) => mode === 'connected')) {
        state = 'legacy';
    }
    currentRoute = state;
    chainReady = health?.billionContext === true && health?.fullPath === true;
    retryRouteStatus = error === 'helper_unavailable'
        || gatewayError === 'gateway_state_unavailable' || !chainReady || health?.magpie !== true;
    connect.textContent = '启用上下文压缩';

    loginRoute.textContent = routes?.[0]?.route ?? '—';
    providerRoute.textContent = routes?.[1]?.route ?? '—';
    routeState.textContent = routeLabels[state];
    routeState.dataset.state = state;
    routeGuidance.textContent = migration?.canAdopt
        ? '首次接入会备份并更新 Codex 的两个本机地址。已打开的聊天在重新打开 Codex 后接入。'
        : '切换从下一轮生效。正在输出或调用工具的轮次会沿用已选线路。';
    routeObserved.hidden = !fixed || gateway?.source !== 'plugin';
    if (!routeObserved.hidden) {
        routeObserved.textContent = gateway.activeMode === gateway.mode
            ? (gateway.mode === 'direct' ? '固定入口已收到经 Magpie 直连的请求。' : '固定入口已收到经压缩代理转发的请求。')
            : '正在等待所选线路的首个模型请求。首次接入时，请重新打开已在使用的 Codex。';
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

    if (state === 'available') {
        return '';
    }
    const problem = error ?? migration?.reason ?? (state === 'legacy' ? 'fixed_routes_required' : gatewayError);
    return messages[problem] ?? '';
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
    const preparing = {
        adopt: '正在核对并备份 Codex 入口…',
        rollback: '正在恢复已备份的 Codex 入口…',
        connect: '切换中，正在检查压缩代理…',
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
        message = messages[error.message];
    }

    const confirmed = await readStatus();
    const expected = action === 'connect' ? 'compression' : 'direct';
    if (action === 'adopt' && submitted && migration?.state === 'fixed') {
        message = '已接入固定入口。重新打开一次 Codex 后，可在这里直接切换。';
    } else if (action === 'rollback' && submitted && migration?.state !== 'fixed') {
        message = '已恢复接入前的地址。重新打开 Codex 后生效。';
    } else if (submitted && ['connect', 'disconnect'].includes(action) && confirmed && currentRoute === expected) {
        message = action === 'connect' ? '下一轮将启用上下文压缩。' : '下一轮将直连 Magpie。';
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
adopt.addEventListener('click', () => update('adopt'));
rollback.addEventListener('click', () => update('rollback'));

document.addEventListener('DOMContentLoaded', () => void checkConnection(), { once: true });
