import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareCheckpoints } from './gateway-switch.mjs';
import { toolContinuation } from './fixed-history.mjs';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { checkRouteHealth, RouteError } from './route-config.mjs';

const MODES = new Set(['direct', 'compression']);
const RETENTION = 24 * 60 * 60 * 1000;
const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function loadJson(file, fallback) {
    try {
        return JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') {
            return fallback;
        }
        throw new RouteError('gateway_state_unavailable');
    }
}

async function saveJson(directory, name, value) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, name);
    const staged = file + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(staged, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
        await rename(staged, file);
    } finally {
        await rm(staged, { force: true });
    }
}

function validSaved(state) {
    return state?.version === 1 && MODES.has(state.mode) && Number.isSafeInteger(state.generation)
        && state.generation >= 0 && state.checkpoints && typeof state.checkpoints === 'object'
        && !Array.isArray(state.checkpoints) && Object.entries(state.checkpoints).every(([id, sum]) =>
            SESSION_ID.test(id) && typeof sum === 'string' && /^[0-9a-f]{64}$/.test(sum))
        && Array.isArray(state.unverified) && state.unverified.every((id) => SESSION_ID.test(id));
}

export async function createFixedState({ directories, bili, fetcher, health = () => checkRouteHealth(fetcher) }) {
    const { dataDirectory, configDirectory } = resolvePluginDirectories(directories);
    const directory = directories.env?.MAGPIE_CODEX_BILI_DIR || join(dataDirectory, 'CodexBiliMagpieRoute', 'gateway');
    const missing = Symbol();
    let state = await loadJson(join(directory, 'independent-mode.json'), missing);
    let persisted = state !== missing;
    if (state === missing) {
        state = { version: 1, mode: 'direct', generation: 0, checkpoints: {}, unverified: [] };
        const legacyFile = join(directory, 'mode.json');
        try {
            if ((await stat(legacyFile)).size <= 1024 * 1024) {
                const legacy = JSON.parse(await readFile(legacyFile, 'utf8'));
                const material = { ...legacy, checkpoints: legacy.checkpoints ?? {}, unverified: legacy.unverified ?? [] };
                if (validSaved(material) && material.generation > 0) {
                    // Import references only. Every saved payload must still match its digest, live answer and entry.
                    state.checkpoints = material.checkpoints;
                    state.unverified = material.unverified;
                }
            }
        } catch {
            // An unreadable previous installation cannot prove an old compressed prefix.
        }
    }
    if (!validSaved(state)) {
        throw new RouteError('gateway_state_unavailable');
    }
    const savedPins = await loadJson(join(directory, 'independent-turns.json'), []);
    if (!Array.isArray(savedPins)) {
        throw new RouteError('gateway_state_unavailable');
    }
    const pins = new Map(savedPins.filter((pair) => Array.isArray(pair) && typeof pair[0] === 'string'
        && MODES.has(pair[1]?.mode) && Number.isSafeInteger(pair[1]?.generation)
        && pair[1]?.seen >= Date.now() - RETENTION));
    const observed = { direct: 0, compression: 0 };
    let observedGeneration = -1;
    let lastActual = null;
    let committing;
    let writingPins = Promise.resolve();

    function status() {
        return {
            version: 1, source: 'plugin', mode: state.mode, generation: state.generation,
            observed: { ...observed }, activeMode: observedGeneration === state.generation ? lastActual : null,
            pendingReload: observedGeneration !== state.generation, historyAvailability: state.historyAvailability ?? 'ready',
        };
    }

    async function commit(mode, expectedGeneration) {
        const before = state;
        if (expectedGeneration !== undefined && expectedGeneration !== before.generation) {
            throw new RouteError('gateway_generation_changed');
        }
        if (mode === state.mode) {
            return { changed: false, gateway: status() };
        }
        const available = await health();
        let preparation = { checkpoints: state.checkpoints, unverified: state.unverified, historyAvailability: 'ready' };
        if (mode === 'compression') {
            if (!available.billionContext || !available.fullPath) {
                throw new RouteError('chain_unavailable');
            }
        } else {
            // Direct access remains usable when Bili is down. Old compressed input must still prove its history.
            try {
                if (!available.billionContext) {
                    throw new Error();
                }
                preparation = { ...await prepareCheckpoints(bili, directories, AbortSignal.timeout(85_000)),
                    historyAvailability: 'ready' };
            } catch (error) {
                if (error instanceof RouteError) {
                    throw error;
                }
                const seen = [...pins.values()].filter((pin) => pin.mode === 'compression' && pin.session)
                    .map((pin) => pin.session);
                preparation = { checkpoints: state.checkpoints, unverified: [...new Set([...state.unverified, ...seen])],
                    historyAvailability: 'cached-only' };
            }
        }
        const next = { version: 1, mode, generation: state.generation + 1, ...preparation };
        if (!validSaved(next)) {
            throw new RouteError('gateway_state_unavailable');
        }
        await saveJson(directory, 'independent-mode.json', next);
        state = next;
        persisted = true;
        return { changed: true, gateway: status() };
    }

    async function selectAndAttach(mode, generation, migrate) {
        const before = state;
        const hadSavedMode = persisted;
        const selected = await commit(mode, generation);
        try {
            const result = await migrate();
            return { changed: selected.changed || result.changed, gateway: status() };
        } catch (error) {
            if (selected.changed && state.generation === selected.gateway.generation) {
                if (hadSavedMode) {
                    await saveJson(directory, 'independent-mode.json', before);
                } else {
                    await rm(join(directory, 'independent-mode.json'), { force: true });
                }
                state = before;
                persisted = hadSavedMode;
                if (observedGeneration === selected.gateway.generation) {
                    observedGeneration = -1;
                    lastActual = null;
                }
            }
            throw error;
        }
    }

    return {
        directory, configDirectory, status,
        async adopt(previouslyCompressed, migrate) {
            if (!previouslyCompressed || state.generation !== 0 || observed.direct || observed.compression) {
                return migrate();
            }
            return selectAndAttach('compression', 0, migrate);
        },
        connect(expectedGeneration, migrate) {
            return selectAndAttach('compression', expectedGeneration, migrate);
        },
        async set(mode, { expectedGeneration } = {}) {
            if (!MODES.has(mode)) {
                throw new RouteError('route_conflict');
            }
            if (committing) {
                if (committing.mode !== mode || committing.expectedGeneration !== expectedGeneration) {
                    throw new RouteError('switch_in_progress');
                }
                return committing.promise;
            }
            const promise = commit(mode, expectedGeneration).finally(() => {
                committing = undefined;
            });
            committing = { mode, expectedGeneration, promise };
            return promise;
        },
        async pick(identity, entry, payload, scope, previous) {
            const session = identity.session;
            const key = entry + ':' + scope;
            const turnKey = key + ':' + identity.turn;
            const now = Date.now();
            const follows = toolContinuation(payload.input);
            const pinned = identity.turn ? pins.get(turnKey) : (follows && (previous?.route ?? pins.get(key)));
            if (pinned && (pinned.seen ?? now) >= now - RETENTION) {
                await writingPins;
                return pinned;
            }

            const route = {
                session, mode: state.mode, generation: state.generation, seen: now,
                checkpoint: state.checkpoints[session], unverified: state.unverified.includes(session),
            };
            if (!scope || (!session && !identity.turn)) {
                return route;
            }
            for (const [stored, pin] of pins) {
                if (pin.seen < now - RETENTION) {
                    pins.delete(stored);
                }
            }
            if (pins.size >= 16384) {
                throw new RouteError('gateway_state_unavailable');
            }
            pins.set(key, route);
            if (identity.turn) {
                pins.set(turnKey, route);
            }
            const persist = () => saveJson(directory, 'independent-turns.json', [...pins]);
            writingPins = writingPins.catch(() => {}).then(persist);
            await writingPins;
            return route;
        },
        note(route) {
            observed[route.mode]++;
            if (route.generation === state.generation) {
                observedGeneration = route.generation;
                lastActual = route.mode;
            }
        },
    };
}
