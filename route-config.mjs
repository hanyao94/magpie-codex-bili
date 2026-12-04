import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolvePluginDirectories } from './plugin-paths.mjs';

export const MAGPIE_ORIGIN = 'http://127.0.0.1:3425';
export const BILI_ORIGIN = 'http://127.0.0.1:8787';
export const FIXED_PREFIX = 'http://127.0.0.1:3489/magpie';
const BILI_PREFIX = BILI_ORIGIN + '/bili/';
const ROUTES = [
    {
        key: 'openai_base_url',
        section: 'top-level',
        direct: MAGPIE_ORIGIN + '/backend-api/codex',
    },
    {
        key: 'base_url',
        section: 'model_providers.magpie',
        direct: MAGPIE_ORIGIN + '/v1',
    },
];
const MAGPIE_TABLE = /^[ \t]*\[[ \t]*(?:model_providers|"model_providers"|'model_providers')[ \t]*\.[ \t]*(?:magpie|"magpie"|'magpie')[ \t]*\][ \t]*(?:#.*)?$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class RouteError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}

function documentFrom(text) {
    try {
        return Bun.TOML.parse(text.replace(/^\uFEFF/, ''));
    } catch {
        throw new RouteError('route_conflict');
    }
}

function effectiveRoutes(document, prefix) {
    return ROUTES.map(({ key, section, direct }) => {
        const table = section === 'top-level' ? document : document.model_providers?.magpie;
        const route = table?.[key];
        if (route === prefix + direct.slice(MAGPIE_ORIGIN.length)) {
            return { key, section, route, mode: 'fixed' };
        }
        if (route === direct) {
            return { key, section, route, mode: 'direct' };
        }

        if (route === BILI_PREFIX + direct) {
            return { key, section, route, mode: 'connected' };
        }

        throw new RouteError('route_conflict');
    });
}

function findEditLocations(text, routes) {
    const locations = new Map();
    let section = 'top-level';

    for (const entry of text.matchAll(/^[^\r\n]+/gm)) {
        const line = entry[0].replace(/^\uFEFF/, '');
        if (/^[ \t]*\[/.test(line)) {
            section = MAGPIE_TABLE.test(line) ? 'model_providers.magpie' : '';
            continue;
        }

        const route = routes.find((item) => item.section === section);
        if (!route) {
            continue;
        }

        const key = route.key;
        const pattern = new RegExp(
            '^[ \\t]*(?:' + key + '|"' + key + '"|\\x27' + key + '\\x27)[ \\t]*=[ \\t]*'
            + '(["\\x27])(https?://[^"\\x27]+)\\1[ \\t]*(?:#.*)?$'
        );
        const value = pattern.exec(line)?.[2];
        if (value === undefined) {
            continue;
        }

        if (value !== route.route || locations.has(key)) {
            throw new RouteError('route_conflict');
        }

        locations.set(key, entry.index + entry[0].indexOf(value));
    }

    if (locations.size !== routes.length) {
        throw new RouteError('route_conflict');
    }

    return locations;
}

function applyEdits(original, before, routes, target, prefix) {
    const locations = findEditLocations(original, routes);
    const edits = routes.map(({ key, route }, index) => ({
        index: locations.get(key),
        from: route,
        to: target === 'fixed'
            ? prefix + ROUTES[index].direct.slice(MAGPIE_ORIGIN.length)
            : (target === 'connected' ? BILI_PREFIX : '') + ROUTES[index].direct,
    }));

    let next = original;
    for (const { from, to, index } of edits.sort((left, right) => right.index - left.index)) {
        next = next.slice(0, index) + to + next.slice(index + from.length);
    }

    const after = documentFrom(next);
    if (effectiveRoutes(after, prefix).some(({ mode }) => mode !== target)) {
        throw new RouteError('route_conflict');
    }

    // Validate that the original text offsets changed only the two parsed TOML settings.
    after.openai_base_url = before.openai_base_url;
    after.model_providers.magpie.base_url = before.model_providers.magpie.base_url;
    if (!isDeepStrictEqual(before, after)) {
        throw new RouteError('route_conflict');
    }

    return next;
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
        probe(BILI_ORIGIN + '/__bili/health', (value) => value?.ok === true),
        probe(MAGPIE_ORIGIN + '/', (value) => value?.name === 'magpie'),
        probe(BILI_PREFIX + MAGPIE_ORIGIN + '/', (value) => value?.name === 'magpie'),
    ]);
    return { billionContext, magpie, fullPath };
}

export function createRouteConfig({ env, platform, home, fetcher, fixedPrefix = FIXED_PREFIX }) {
    const { configDirectory, dataDirectory } = resolvePluginDirectories({ env, platform, home });
    const configFile = join(configDirectory, 'config.toml');
    const backupDir = join(dataDirectory, 'CodexBiliMagpieRoute', 'backups');
    const receiptFile = join(backupDir, 'fixed-entry.json');
    const digest = (value) => createHash('sha256').update(value).digest('hex');

    async function readConfig() {
        const bytes = await readFile(configFile);
        let text;
        try {
            text = UTF8.decode(bytes);
        } catch {
            throw new RouteError('route_conflict');
        }

        const document = documentFrom(text);
        return { bytes, text, document, routes: effectiveRoutes(document, fixedPrefix) };
    }

    const config = {
        async status() {
            return (await readConfig()).routes;
        },
        async canRollback() {
            try {
                const receipt = JSON.parse(await readFile(receiptFile, 'utf8'));
                if (!/^config-before-adopt-[A-Za-z0-9-]+\.toml$/.test(receipt.file)) {
                    return false;
                }
                const [current, backup] = await Promise.all([
                    readFile(configFile), readFile(join(backupDir, receipt.file)),
                ]);
                return digest(current) === receipt.after && digest(backup) === receipt.before;
            } catch {
                return false;
            }
        },
        async rollback() {
            const receipt = JSON.parse(await readFile(receiptFile, 'utf8').catch(() => {
                throw new RouteError('migration_backup_missing');
            }));
            if (!/^config-before-adopt-[A-Za-z0-9-]+\.toml$/.test(receipt.file)) {
                throw new RouteError('migration_backup_missing');
            }
            const { bytes } = await readConfig();
            const previous = await readFile(join(backupDir, receipt.file));
            if (digest(previous) !== receipt.before) {
                throw new RouteError('migration_backup_missing');
            }
            if (digest(bytes) === receipt.before) {
                return { changed: false };
            }
            if (digest(bytes) !== receipt.after) {
                throw new RouteError('route_conflict');
            }
            const staged = configFile + '.bili-magpie-' + randomUUID() + '.tmp';
            try {
                await writeFile(staged, previous, { flag: 'wx', mode: (await stat(configFile)).mode & 0o777 });
                if (!(await readFile(configFile)).equals(bytes)) {
                    throw new RouteError('route_conflict');
                }
                await rename(staged, configFile);
                if (!(await readFile(configFile)).equals(previous)) {
                    throw new RouteError('route_conflict');
                }
            } finally {
                await rm(staged, { force: true });
            }
            return { changed: true };
        },
        async switch(action) {
            const connect = action === 'on';
            const adopt = action === 'adopt';
            const { bytes, text, document, routes } = await readConfig();
            const targets = { adopt: 'fixed', on: 'connected', off: 'direct' };
            const expectedMode = targets[action];
            if (!expectedMode) {
                throw new RouteError('route_conflict');
            }
            if (connect) {
                const { billionContext, fullPath } = await checkRouteHealth(fetcher);
                if (!billionContext || !fullPath) {
                    throw new RouteError('chain_unavailable');
                }
            }

            if (!(await readFile(configFile)).equals(bytes)) {
                throw new RouteError('route_conflict');
            }

            if (routes.every(({ mode }) => mode === expectedMode)) {
                return { changed: false };
            }

            const next = applyEdits(text, document, routes, expectedMode, fixedPrefix);
            const id = randomUUID();
            const staged = configFile + '.bili-magpie-' + id + '.tmp';
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const backupName = 'config-before-' + action + '-' + timestamp + '-' + id + '.toml';
            const backup = join(backupDir, backupName);
            const { mode } = await stat(configFile);
            let savedBackup = false;
            try {
                await writeFile(staged, next, { encoding: 'utf8', flag: 'wx', mode: mode & 0o777 });
                await mkdir(backupDir, { recursive: true, mode: 0o700 });
                await writeFile(backup, bytes, { flag: 'wx', mode: 0o600 });
                savedBackup = true;
                if (adopt) {
                    const receipt = { file: backupName, before: digest(bytes), after: digest(next) };
                    const stagedReceipt = receiptFile + '.' + id + '.tmp';
                    try {
                        await writeFile(stagedReceipt, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
                        await rename(stagedReceipt, receiptFile);
                    } finally {
                        await rm(stagedReceipt, { force: true });
                    }
                }
                if (!(await readFile(configFile)).equals(bytes)) {
                    throw new RouteError('route_conflict');
                }

                await rename(staged, configFile);
                savedBackup = false;
                if (!(await readFile(configFile)).equals(Buffer.from(next))) {
                    throw new RouteError('route_conflict');
                }
            } catch (error) {
                await rm(staged, { force: true }).catch(() => {});
                if (savedBackup) {
                    await rm(backup, { force: true }).catch(() => {});
                }

                throw error;
            }

            return { changed: true };
        },
    };
    return config;
}
