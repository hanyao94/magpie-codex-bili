import { setTimeout as delay } from 'node:timers/promises';
import { DESKTOP_PORT, installProxyRecovery } from './proxy-recovery.mjs';

const RECOVERY_RETRY_DELAYS_MS = [1_000, 3_000, 10_000];

export async function registerProxyRecovery(server, { install = installProxyRecovery, wait = delay } = {}) {
    for (let attempt = 0; server.listening; attempt++) {
        try {
            await install(DESKTOP_PORT);
            return;
        } catch {
            if (!server.listening) {
                return;
            }

            const retryDelay = RECOVERY_RETRY_DELAYS_MS[attempt];
            if (retryDelay === undefined) {
                console.error('[codex-bili-magpie-route] WINDOWS_PROXY_RECOVERY_FAILED');
                return;
            }

            await wait(retryDelay, undefined, { ref: false });
        }
    }
}
