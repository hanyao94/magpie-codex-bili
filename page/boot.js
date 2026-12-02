const startup = document.querySelector('#startup');
const retry = document.querySelector('#retry');
const startedAt = Date.now();
const deadline = startedAt + 15000;
const launchPattern =
    /^http:\/\/wails\.localhost\/_magpie\/plugin\/[0-9a-fA-F]{32}\/index\.html(?:\?_o=http%3A%2F%2Fwails\.localhost)?$/;
const launchUrl = launchPattern.test(location.href) ? location.href : '';
const bridgeWait = 5000;

function showFailure(message) {
    startup.textContent = message;
    retry.hidden = false;
}

async function openRoutePage() {
    // The native launch document can have an opaque effective origin in the sandbox.
    if (!launchUrl) {
        startup.textContent = '此页面仅支持 Windows Magpie 桌面版。';
        return;
    }

    // The host starts when it serves this document. A broken bridge promise must
    // not prevent the independently served readiness file from being checked.
    const bridgeReady = window.magpie?.ready;
    if (bridgeReady) {
        let timeout;
        try {
            await Promise.race([
                bridgeReady,
                new Promise((resolve) => { timeout = setTimeout(resolve, bridgeWait); }),
            ]);
        } catch {
            showFailure('正在等待本地路由服务。');
        } finally {
            clearTimeout(timeout);
        }
    }
    checkStartup();
}

function checkStartup() {
    const state = document.createElement('script');
    // Clear the previous sample so a failed load cannot look like a fresh signal.
    window.codexBiliStartup = null;
    state.src = '.runtime/startup-3488.js?t=' + Date.now();
    function waitForService(message) {
        const timedOut = Date.now() >= deadline;
        if (message || timedOut) {
            showFailure(message ?? '路由服务尚未就绪，正在自动重试。');
        }

        setTimeout(checkStartup, timedOut ? 2000 : 400);
    }

    state.addEventListener('error', () => {
        state.remove();
        waitForService();
    }, { once: true });
    state.addEventListener('load', () => {
        state.remove();
        const announcement = window.codexBiliStartup;
        const timestamp = announcement?.timestamp;
        if (!Number.isFinite(timestamp) || timestamp < startedAt || timestamp > Date.now()) {
            waitForService();
            return;
        }

        switch (announcement.state) {
            case 'ready':
                location.replace('http://127.0.0.1:3488/panel?t=' + Date.now()
                    + '#' + new URLSearchParams({ launch: launchUrl }));
                break;
            case 'starting':
                waitForService();
                break;
            case 'port-busy':
                waitForService('端口 3488 已被占用，正在等待路由服务。');
                break;
            default:
                waitForService('路由服务暂未启动，正在自动重试。');
        }
    }, { once: true });
    document.head.append(state);
}

retry.addEventListener('click', () => location.reload());
void openRoutePage();
