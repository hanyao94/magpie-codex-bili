(() => {
    if (window === window.top) {
        return;
    }

    const documentId = performance.timeOrigin;
    const report = (value) => {
        const native = window.webkit?.messageHandlers?.routeProbe;
        if (native) {
            native.postMessage(value);
        } else {
            console.debug('route-probe:' + JSON.stringify(value));
        }
    };

    const originalFetch = window.fetch;
    window.fetch = function (...args) {
        const [input, options] = args;
        const request = input instanceof Request ? input : undefined;
        const method = options?.method ?? request?.method ?? 'GET';
        if (String(method).toUpperCase() === 'POST') {
            report({ kind: 'fetch-post', url: request?.url ?? String(input) });
        }

        return Reflect.apply(originalFetch, this, args);
    };

    const text = (id) => document.getElementById(id)?.textContent?.trim();
    let last = '';
    let drafted = false;
    function observe() {
        const input = document.querySelector('#growth-tokens');
        const route = document.querySelector('#route-state')?.dataset.state;
        const threshold = text('threshold-status');
        const refresh = document.querySelector('#refresh');
        if (input?.value === '50000' && !input.disabled && route === 'direct' && !refresh.disabled && !drafted) {
            drafted = true;
            input.value = '73000';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }

        const state = {
            kind: input ? 'panel' : 'launcher',
            url: location.href,
            documentId,
            route,
            folds: text('stats-folds'),
            threshold,
            draft: input?.value,
            savingDisabled: document.querySelector('#threshold-save')?.disabled,
            connection: text('connection-status'),
            startup: text('startup'),
        };
        const encoded = JSON.stringify(state);
        if (encoded !== last) {
            last = encoded;
            report(state);
        }
    }

    addEventListener('securitypolicyviolation', (event) => report({
        kind: 'csp',
        url: location.href,
        directive: event.violatedDirective,
        blocked: event.blockedURI,
    }));
    addEventListener('error', (event) => {
        if (event.message) {
            report({ kind: 'script-error', url: location.href, message: event.message });
        }
    });
    setInterval(observe, 150);
    addEventListener('DOMContentLoaded', observe, { once: true });
})();
