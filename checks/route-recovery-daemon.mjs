import { writeFile } from 'node:fs/promises';
import { resolveBiliCli } from '../proxy-recovery.mjs';
import { startIndependentDaemon } from '../route-daemon.mjs';
import { BILI_ORIGIN, MAGPIE_ORIGIN } from '../route-config.mjs';
import { ensureCompressionProxy } from '../recovery-registration.mjs';

const { FIXTURE_BILI, FIXTURE_MAGPIE, FIXTURE_READY, FIXTURE_ROUTE_PORT, HOME } = process.env;
const fetcher = (url, options) => fetch(String(url).replaceAll(BILI_ORIGIN, FIXTURE_BILI)
    .replaceAll(MAGPIE_ORIGIN, FIXTURE_MAGPIE), options);
console.error(JSON.stringify({ time: new Date().toISOString(), pid: process.pid, bun: Bun.version,
    runtime: process.execPath, cli: await resolveBiliCli().catch((error) => error.message) }));
const daemon = await startIndependentDaemon({
    port: 0, routePort: Number(FIXTURE_ROUTE_PORT), home: HOME, pageSecret: Buffer.alloc(32, 56),
    magpieOrigin: FIXTURE_MAGPIE, biliOrigin: FIXTURE_BILI, fetcher, osRecovery: true,
    // Allow a bounded cold start for a newly extracted dependency on the hosted runner.
    prepareProxy: (options) => ensureCompressionProxy({ origin: FIXTURE_BILI, timeoutMs: 45_000, ...options }),
    recoveryIntervalMs: 100, recoveryBackoffMs: [50, 100, 200],
    setLogin: async () => {}, startNative: async () => ({ close() {} }),
});
await writeFile(FIXTURE_READY, JSON.stringify({ port: daemon.server.address().port, pid: process.pid }));
