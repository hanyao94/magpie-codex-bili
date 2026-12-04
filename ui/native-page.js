(() => {
    const tokenMeta = document.querySelector('meta[name="codex-route-token"]');
    if (tokenMeta?.content !== '__ROUTE_PAGE_TOKEN__') {
        return;
    }

    const slots = new Map([
        ['/api/status', 'status'],
        ['/api/savings', 'savings'],
        ['/api/threshold', 'threshold'],
    ]);
    const instancePattern = /^[0-9a-f]{32}$/;
    let reading;
    let latest;
    let lastWriteAt = -Infinity;

    function wait(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function bridgeReply(promise) {
        let timer;
        const timeout = new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('native_command_rejected')), 6000);
        });
        return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    }

    function readSnapshot() {
        if (reading) {
            return reading;
        }
        reading = new Promise((resolve) => {
            const script = document.createElement('script');
            const timeout = setTimeout(() => finish(null), 3000);
            let settled = false;
            function finish(value) {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timeout);
                script.remove();
                const age = Date.now() - value?.heartbeat;
                if (value?.protocol === 1 && instancePattern.test(value.instance)
                    && Number.isFinite(age) && age >= -5000 && age < 10000) {
                    latest = value;
                    resolve(value);
                } else {
                    resolve(null);
                }
            }
            window.codexBiliNativeSnapshot = null;
            script.src = '.runtime/panel-state.js?t=' + Date.now();
            script.onload = () => finish(window.codexBiliNativeSnapshot);
            script.onerror = () => finish(null);
            // Magpie's web bridge also recognizes relative assets added with appendChild.
            document.head.appendChild(script);
        }).finally(() => {
            reading = undefined;
        });
        return reading;
    }

    function newId() {
        return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
    }

    async function call(path, method, body, generation) {
        if (method === 'GET') {
            const slot = slots.get(path);
            const value = latest?.reads?.[slot];
            if (!value?.ok) {
                throw new Error(value?.error || 'native_read_pending');
            }
            return value.value;
        }
        const snapshot = await readSnapshot();
        const bridge = window.magpie;
        if (!snapshot || !bridge?.options) {
            throw new Error('transport');
        }
        const id = newId();
        const instance = snapshot.instance;
        const pause = lastWriteAt + 1100 - performance.now();
        if (pause > 0) {
            await wait(pause);
        }

        const command = { id, instance, issuedAt: Date.now(), path, generation };
        if (body !== undefined) {
            command.body = body;
        }
        const options = await bridgeReply(bridge.options.get()).catch(() => {
            throw new Error('native_command_rejected');
        });
        let uncertain = false;
        try {
            lastWriteAt = performance.now();
            await bridgeReply(bridge.options.set({ ...options, panelCommand: command }));
        } catch {
            // A host can retire after recording this command but before delivering its reply.
            // The receipt on disk determines its result. This page never submits the command twice.
            uncertain = true;
        }

        const until = performance.now() + (path === '/api/disconnect' ? 125000 : 50000);
        const replyDue = performance.now() + 8000;
        while (performance.now() < until) {
            const current = await readSnapshot();
            if (current && current.instance !== instance) {
                throw new Error('command_interrupted');
            }
            const receipt = current?.receipts?.find((item) => item.id === id);
            if (receipt?.state === 'done') {
                return receipt.value;
            }
            if (receipt?.state === 'failed') {
                throw new Error(receipt.error || 'helper_unavailable');
            }
            if (uncertain && !receipt && performance.now() >= replyDue) {
                throw new Error('command_interrupted');
            }
            await wait(550);
        }
        throw new Error('command_interrupted');
    }

    window.codexBiliNativePage = { readSnapshot, call };
})();
