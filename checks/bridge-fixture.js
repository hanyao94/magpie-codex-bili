// Magpie hosts the bridge in the plugin's own folder. The outer window alone handles options.
(() => {
    if (window === window.top) {
        addEventListener('message', async (event) => {
            const frame = document.querySelector('iframe');
            if (!frame || event.source !== frame.contentWindow || event.data?.probe !== 'request') {
                return;
            }

            const { id, method, value } = event.data;
            if (method !== 'options.get' && method !== 'options.set') {
                return;
            }

            let result;
            let error;
            try {
                const native = window.webkit?.messageHandlers?.probeOptions;
                if (native) {
                    const input = method === 'options.set' ? { method, value } : { method };
                    result = await native.postMessage(input);
                } else {
                    const options = method === 'options.set'
                        ? { method: 'POST', body: JSON.stringify(value) }
                        : { method: 'GET' };
                    const response = await fetch('/_probe/options', options);
                    if (!response.ok) {
                        throw new Error('fixture host rejected options');
                    }
                    result = await response.json();
                }
            } catch (failure) {
                error = String(failure.message || failure);
            }
            event.source.postMessage({ probe: 'reply', id, result, error }, '*');
        });
        return;
    }

    let counter = 0;
    const pending = new Map();
    addEventListener('message', (event) => {
        if (event.source !== window.parent || event.data?.probe !== 'reply') {
            return;
        }
        const { id, result, error } = event.data;
        const entry = pending.get(id);
        if (!entry) {
            return;
        }
        pending.delete(id);
        if (error) {
            entry.reject(new Error(error));
        } else {
            entry.resolve(result);
        }
    });

    function request(method, value) {
        return new Promise((resolve, reject) => {
            const id = ++counter;
            pending.set(id, { resolve, reject });
            parent.postMessage({ probe: 'request', id, method, value }, '*');
        });
    }

    window.magpie = {
        ready: Promise.resolve(),
        options: {
            get: () => request('options.get'),
            set: (value) => request('options.set', value),
        },
    };
})();
