import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { publishRouteFile } from './route-file-publish.mjs';
import {
    analyzeRouteDocument, BILI_ORIGIN, editRouteDocument, FIXED_PREFIX, MAGPIE_ORIGIN, RouteError,
} from './route-document.mjs';

export { BILI_ORIGIN, FIXED_PREFIX, MAGPIE_ORIGIN, RouteError };

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const validDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const editsInProgress = new Set();

async function missingAsNull(operation) {
    try {
        return await operation;
    } catch (error) {
        if (error.code === 'ENOENT') {
            return null;
        }
        throw error;
    }
}

export function isBiliReady(data) {
    return data?.ok === true && typeof data.version === 'string'
        && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(data.version)
        && typeof data.instanceId === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(data.instanceId)
        && Number.isSafeInteger(data.pid) && data.pid > 0;
}

export async function checkRouteHealth(fetcher, timeout = 2000) {
    async function probe(url, isHealthy) {
        try {
            const result = await fetcher(url, { signal: AbortSignal.timeout(timeout), redirect: 'error' });
            return result.ok && isHealthy(await result.json());
        } catch {
            return false;
        }
    }
    const [billionContext, magpie, fullPath] = await Promise.all([
        probe(BILI_ORIGIN + '/__bili/health', isBiliReady),
        probe(MAGPIE_ORIGIN + '/', (value) => value?.name === 'magpie'),
        probe(BILI_ORIGIN + '/bili/' + MAGPIE_ORIGIN + '/', (value) => value?.name === 'magpie'),
    ]);
    return { billionContext, magpie, fullPath };
}

function checkedReceipt(bytes) {
    try {
        const receipt = JSON.parse(bytes);
        if (!validDigest(receipt.after)) {
            throw new Error();
        }
        if (receipt.existed === false && receipt.before === null && receipt.file === null) {
            return receipt;
        }
        // 0.1.25 recorded a filename and two hashes for every pre-existing config.
        if ((receipt.existed === undefined || receipt.existed === true) && validDigest(receipt.before)
            && typeof receipt.file === 'string' && /^config-before-adopt-[A-Za-z0-9-]+\.toml$/.test(receipt.file)) {
            return receipt;
        }
    } catch {
        // Invalid or missing evidence must never authorize restoration.
    }
    throw new RouteError('migration_backup_missing');
}

async function writeReceipt(file, bytes) {
    const stage = file + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(stage, bytes, { flag: 'wx', mode: 0o600 });
        await rename(stage, file);
    } finally {
        await rm(stage, { force: true });
    }
}

async function canonicalDirectory(directory) {
    const resolved = await missingAsNull(realpath(directory));
    if (resolved !== null) {
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }
    const name = basename(directory);
    const parent = dirname(directory);
    if (parent === directory) {
        throw new RouteError('route_write_failed');
    }
    return join(await canonicalDirectory(parent), process.platform === 'win32' ? name.toLowerCase() : name);
}

export function createRouteConfig({ env, platform, home = homedir(), fetcher = globalThis.fetch,
    fixedPrefix = FIXED_PREFIX, publish = publishRouteFile }) {
    const { configDirectory, dataDirectory } = resolvePluginDirectories({ env, platform, home });
    const configFile = resolve(configDirectory, 'config.toml');
    const profileFile = join(configDirectory, 'magpie.config.toml');
    const backupDir = join(dataDirectory, 'CodexBiliMagpieRoute', 'backups');
    let cached;

    async function receiptPath() {
        const directory = await canonicalDirectory(dirname(configFile));
        return join(backupDir, 'fixed-entry-' + digest(join(directory, 'config.toml')) + '.json');
    }

    async function loadReceipt() {
        const scoped = await missingAsNull(readFile(await receiptPath()));
        if (scoped !== null) {
            return checkedReceipt(scoped);
        }
        // 0.1.25 did not record a target path. Its unscoped record is only
        // admissible in the official default Codex home.
        if (await canonicalDirectory(dirname(configFile)) === await canonicalDirectory(resolve(home, '.codex'))) {
            const legacy = checkedReceipt(await missingAsNull(readFile(join(backupDir, 'fixed-entry.json'))));
            if (legacy.existed === undefined) {
                return legacy;
            }
        }
        throw new RouteError('migration_backup_missing');
    }

    async function assertGlobalScope() {
        if (await missingAsNull(lstat(profileFile))) {
            throw new RouteError('route_conflict', 'route_active_profile', 'magpie.config.toml');
        }
    }

    async function verifyProviderAuth(before) {
        if (!before.missing.includes('model_providers.magpie')) {
            return;
        }
        // Magpie owns requires_openai_auth during account takeover and reset. Its public
        // provider defaults apply without an account, or when Codex explicitly uses API login.
        const { forced_login_method: login, cli_auth_credentials_store: store } = before.document;
        const knownStore = store === undefined || ['file', 'auto', 'keyring', 'ephemeral'].includes(store);
        if (login === 'api' && knownStore) {
            return;
        }
        if (login === undefined && (store === undefined || store === 'file')) {
            try {
                if (await missingAsNull(lstat(join(configDirectory, 'auth.json'))) === null) {
                    return;
                }
            } catch {
                // A credential file that cannot be inspected must be left to its owner.
            }
        }
        throw new RouteError('route_conflict', 'route_auth_confirmation_required',
            'model_providers.magpie.requires_openai_auth');
    }

    async function readCurrent(allowLinked = false) {
        const info = await missingAsNull(lstat(configFile));
        if (!info) {
            return null;
        }
        const linkedFile = allowLinked && info.isSymbolicLink() && (await missingAsNull(stat(configFile)))?.isFile();
        if (!info.isFile() && !linkedFile) {
            throw new RouteError('route_conflict', 'route_unsupported_layout', 'config.toml');
        }
        return readFile(configFile);
    }

    async function inspectDocument() {
        await assertGlobalScope();
        const bytes = await readCurrent(true);
        const revision = bytes === null ? null : digest(bytes);
        if (!cached || cached.revision !== revision) {
            const before = analyzeRouteDocument(bytes, fixedPrefix);
            cached = { ...before, revision, fixedBytes: editRouteDocument(before, 'fixed', fixedPrefix) };
        }
        await verifyProviderAuth(cached);
        if (cached.routes.some(({ mode }) => mode !== 'fixed') && (await missingAsNull(lstat(configFile)))?.isSymbolicLink()) {
            throw new RouteError('route_conflict', 'route_unsupported_layout', 'config.toml');
        }
        return cached;
    }

    async function withEdit(work) {
        const key = await receiptPath();
        if (editsInProgress.has(key)) {
            throw new RouteError('switch_in_progress');
        }
        editsInProgress.add(key);
        try {
            return await work();
        } catch (error) {
            if (error instanceof RouteError) {
                throw error;
            }
            throw new RouteError('route_write_failed');
        } finally {
            editsInProgress.delete(key);
        }
    }

    async function previousBytes(receipt) {
        if (receipt.existed === false) {
            return null;
        }
        const bytes = await missingAsNull(readFile(join(backupDir, receipt.file)));
        if (bytes === null || digest(bytes) !== receipt.before) {
            throw new RouteError('migration_backup_missing');
        }
        return bytes;
    }

    async function change(action, { expectedRevision, magpieVerified = false } = {}) {
        const targets = { adopt: 'fixed', on: 'connected', off: 'direct' };
        if (!Object.hasOwn(targets, action)) {
            throw new RouteError('route_conflict');
        }
        const before = await inspectDocument();
        if (expectedRevision !== undefined && expectedRevision !== before.revision) {
            throw new RouteError('route_conflict');
        }
        const target = targets[action];
        if (before.routes.every(({ mode }) => mode === target)) {
            return { changed: false };
        }
        // A fixed symlink can participate in mode switches that need no file write.
        // The first operation that would change its bytes must stop before backup or publication.
        await readCurrent();
        if (action === 'on') {
            const { billionContext, fullPath } = await checkRouteHealth(fetcher);
            if (!billionContext || !fullPath) {
                throw new RouteError('chain_unavailable');
            }
        }
        if (before.missing.includes('model_providers.magpie') && !magpieVerified && !(await checkRouteHealth(fetcher)).magpie) {
            throw new RouteError('magpie_unavailable');
        }
        const next = action === 'adopt' ? before.fixedBytes : editRouteDocument(before, target, fixedPrefix);

        const id = randomUUID();
        const backupName = before.bytes === null ? null : 'config-before-' + action + '-' + id + '.toml';
        const receipt = { existed: before.bytes !== null, file: backupName, before: before.revision, after: digest(next) };
        await mkdir(backupDir, { recursive: true, mode: 0o700 });
        const receiptFile = await receiptPath();
        const oldReceipt = action === 'adopt' ? await missingAsNull(readFile(receiptFile)) : null;
        let receiptPublished = false;
        let backupWritten = false;
        try {
            if (backupName) {
                await writeFile(join(backupDir, backupName), before.bytes, { flag: 'wx', mode: 0o600 });
                backupWritten = true;
            }
            if (action === 'adopt') {
                await writeReceipt(receiptFile, JSON.stringify(receipt));
                receiptPublished = true;
            }
            await assertGlobalScope();
            await verifyProviderAuth(before);
            await publish(configFile, before.bytes, next);
        } catch (error) {
            const current = await readCurrent().catch(() => undefined);
            if (current !== undefined && !current?.equals(next)) {
                if (receiptPublished && oldReceipt !== null) {
                    await writeReceipt(receiptFile, oldReceipt);
                } else if (receiptPublished) {
                    await rm(receiptFile, { force: true });
                }
                if (backupWritten) {
                    await rm(join(backupDir, backupName), { force: true });
                }
            }
            throw error;
        }
        // Reparse the published bytes, including additions and active provider selection.
        const confirmed = await inspectDocument();
        // An unrelated preference can be saved immediately after publication. The
        // installed routes must still match; rollback retains the exact written hash.
        if (confirmed.document.model_provider !== before.document.model_provider
            || confirmed.routes.some(({ mode }) => mode !== target)
            || before.routes.some(({ section }) => !confirmed.routes.some((route) => route.section === section))) {
            throw new RouteError('route_conflict');
        }
        return { changed: true };
    }

    return {
        async inspect() {
            const { routes, missing, revision } = await inspectDocument();
            return { routes, missing, revision };
        },
        async status() {
            return (await inspectDocument()).routes;
        },
        async canRollback() {
            try {
                const receipt = await loadReceipt();
                const [current] = await Promise.all([readCurrent(), previousBytes(receipt)]);
                return current !== null && digest(current) === receipt.after;
            } catch {
                return false;
            }
        },
        async rollback() {
            return withEdit(async () => {
                const receipt = await loadReceipt();
                const before = await previousBytes(receipt);
                const current = await readCurrent();
                if (current === null ? before === null : before?.equals(current)) {
                    return { changed: false };
                }
                if (current === null || digest(current) !== receipt.after) {
                    throw new RouteError('route_conflict');
                }
                await publish(configFile, current, before);
                return { changed: true };
            });
        },
        switch(action, options) {
            return withEdit(() => change(action, options));
        },
    };
}
