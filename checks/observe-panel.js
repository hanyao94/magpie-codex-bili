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
    function inspectSummary() {
        const amount = (id) => document.getElementById(id)?.title;
        const visibleText = (id) => {
            const element = document.getElementById(id);
            return element?.getClientRects().length ? element.textContent.trim() : undefined;
        };

        return {
            headings: Array.from(document.querySelectorAll('main > section h2'), (heading) => heading.textContent),
            inclusion: text('stats-inclusion'),
            folds: text('stats-folds'),
            history: text('stats-context'),
            historyExact: amount('stats-context'),
            historyCoverage: text('stats-context-note'),
            net: text('stats-net'),
            netExact: amount('stats-net'),
            netLabel: visibleText('stats-estimate-label'),
            usd: text('stats-usd'),
            usdExact: amount('stats-usd'),
            usdLabel: visibleText('stats-usd-label'),
            usdCoverage: text('stats-usd-note'),
            usdBilling: visibleText('stats-usd-billing-note'),
            gross: text('stats-gross'),
            repay: text('stats-repay'),
            summary: text('stats-summary'),
        };
    }

    const chatNodes = new WeakMap();
    let nextChatNode = 0;

    function inspectChats() {
        return Array.from(document.querySelectorAll('#chat-list .chat-row'), (row) => {
            let node = chatNodes.get(row);
            if (node === undefined) {
                node = ++nextChatNode;
                chatNodes.set(row, node);
            }

            const value = (selector) => row.querySelector(selector).textContent;
            const title = row.querySelector('.chat-title');
            return {
                node,
                title: title.textContent,
                titleElements: title.childElementCount,
                lastSeen: row.querySelector('time').dateTime,
                folds: value('.chat-folds'),
                tokensSaved: value('.chat-context'),
                netSaved: value('.chat-net'),
                savedUsd: value('.chat-usd'),
                status: row.querySelector('.chat-ledger-note').dataset.state,
                ledgerNote: value('.chat-ledger-note'),
            };
        });
    }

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
            savings: inspectSummary(),
            savingsStatus: text('stats-status'),
            chats: inspectChats(),
            threshold,
            draft: input?.value,
            savingDisabled: document.querySelector('#threshold-save')?.disabled,
            connectDisabled: document.querySelector('#connect')?.disabled,
            disconnectDisabled: document.querySelector('#disconnect')?.disabled,
            chain: text('chain-health'),
            bili: text('bili-health'),
            magpie: text('magpie-health'),
            feedback: text('feedback'),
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
    setInterval(() => report({
        kind: 'alive',
        documentId,
        url: location.href,
        draft: document.querySelector('#growth-tokens')?.value,
        savingDisabled: document.querySelector('#threshold-save')?.disabled,
        connectDisabled: document.querySelector('#connect')?.disabled,
        disconnectDisabled: document.querySelector('#disconnect')?.disabled,
        invalidProtocol: window.codexBiliNativeSnapshot?.protocol === 2,
    }), 1000);
    addEventListener('DOMContentLoaded', observe, { once: true });
})();
