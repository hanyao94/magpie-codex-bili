import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import { readCodexChatIndex } from './codex-chat-index.mjs';
import { normalizeCodexId, readCodexRouteEvidence } from './proxy-history.mjs';
import { MAGPIE_ORIGIN } from './route-config.mjs';

const BILI_ORIGIN = 'http://127.0.0.1:8787';
const DEFAULT_GROWTH_TOKENS = 50_000;
const MAX_GROWTH_TOKENS = 1_000_000;
const USD_LEDGER_SCALE = 10_000;
const LEDGER_FIELDS = ['grossSaved', 'netSaved', 'repayCost', 'summaryCost', 'foldCount'];
const CHECKPOINT_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;
const CHECKPOINT_REQUEST_TIMEOUT = 40_000;
const STATISTICS_TIMEOUT = 70_000;
const CHAT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

class BiliError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}

function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function checkpointJson(response) {
    if (Number(response.headers.get('content-length')) > CHECKPOINT_RESPONSE_MAX_BYTES || !response.body) {
        throw new BiliError('checkpoint_unavailable');
    }
    let size = 0;
    const chunks = [];
    const reader = response.body.getReader();
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) {
                break;
            }
            size += value.byteLength;
            if (size > CHECKPOINT_RESPONSE_MAX_BYTES) {
                await reader.cancel();
                throw new BiliError('checkpoint_unavailable');
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
}

function isThreshold(value) {
    return Number.isSafeInteger(value) && value > 0 && value <= MAX_GROWTH_TOKENS;
}

function isLedger(session) {
    return session?.hasLedger === true
        && Number.isSafeInteger(session.foldCount)
        && session.foldCount >= 0
        && LEDGER_FIELDS.every((key) => Number.isFinite(session[key]));
}

function isDesktop(session) {
    return typeof session?.clientHint === 'string' && /^Codex Desktop(?:\/|\s|$)/i.test(session.clientHint);
}

function sessionTime(session) {
    const time = typeof session.lastSeen === 'string' ? Date.parse(session.lastSeen) : session.lastSeen;
    return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? time : null;
}

function sessionFolds(session) {
    if (Number.isSafeInteger(session.foldCount) && session.foldCount >= 0) {
        return { count: session.foldCount, retainedOnly: false };
    }

    const retained = session.blocks;
    return {
        count: Number.isSafeInteger(retained) && retained >= 0 ? retained : null,
        retainedOnly: true,
    };
}

function groupDesktopSessions(desktop, routeEvidence, index) {
    const groups = new Map();
    const recordsById = new Map();
    let unresolved = 0;

    for (const session of desktop) {
        const id = normalizeCodexId(session.id);
        const seen = sessionTime(session);
        const previous = recordsById.get(id);
        if (!previous || (seen ?? -Infinity) > (sessionTime(previous) ?? -Infinity)) {
            recordsById.set(id, session);
        }

        const originalId = routeEvidence.get(id);
        if (!originalId) {
            unresolved += 1;
            continue;
        }

        const group = groups.get(originalId) ?? { id: originalId, lastSeen: null };
        if (seen !== null && (group.lastSeen === null || seen > group.lastSeen)) {
            group.lastSeen = seen;
        }
        groups.set(originalId, group);
    }

    for (const group of groups.values()) {
        const sameId = recordsById.get(group.id);
        const association = routeEvidence.get(group.id);
        group.primary = association === group.id ? sameId : undefined;
        // 这条聊天已由其他转发记录确认。冲突的同 ID 账本只可用于展示。
        group.unverified = association === null ? sameId : undefined;
    }

    // HTTP forwarding has no WebSocket handshake evidence. An indexed same-ID ledger
    // stays visible as history without contributing unconfirmed savings to the totals.
    for (const [id, ledger] of recordsById) {
        if (!index?.has(id) || groups.has(id) || routeEvidence.has(id) || !CHAT_ID.test(id)
            || ledger.protocol !== 'responses' || ledger.upstreamOrigin !== MAGPIE_ORIGIN
            || !Number.isSafeInteger(ledger.requests) || ledger.requests <= 0) {
            continue;
        }
        groups.set(id, { id, indexedLedger: ledger, lastSeen: sessionTime(ledger) });
    }

    return { groups: [...groups.values()], unresolved };
}

function projectDesktopChat(group, index) {
    const session = group.primary ?? group.unverified ?? group.indexedLedger;
    const measured = isLedger(session);
    let summaryStatus = 'incomplete_ledger';
    if (group.indexedLedger) {
        summaryStatus = 'indexed_ledger';
    } else if (group.unverified) {
        summaryStatus = 'unverified_same_id';
    } else if (measured) {
        summaryStatus = 'included';
    }

    return {
        id: group.id,
        title: index?.get(group.id) ?? null,
        lastSeen: group.lastSeen,
        folds: session ? sessionFolds(session) : null,
        tokensSaved: Number.isFinite(session?.tokensSaved) ? session.tokensSaved : null,
        netSaved: measured ? session.netSaved : null,
        savedUsd: measured && Number.isFinite(session.savedUsd) ? session.savedUsd : null,
        summaryStatus,
    };
}

export function summarizeDesktopSessions(sessions, routeEvidence, index = null) {
    if (!Array.isArray(sessions)) {
        throw new BiliError('stats_unavailable');
    }

    const desktop = sessions.filter(isDesktop);
    const { groups, unresolved } = groupDesktopSessions(desktop, routeEvidence, index);
    const listed = groups
        .filter(({ id }) => index === null || index.has(id))
        .sort((a, b) => (b.lastSeen ?? -Infinity) - (a.lastSeen ?? -Infinity) || a.id.localeCompare(b.id));
    const chats = [];
    const measured = [];
    for (const group of listed) {
        const chat = projectDesktopChat(group, index);
        chats.push(chat);
        if (chat.summaryStatus === 'included') {
            measured.push(group.primary);
        }
    }

    const history = measured.filter(({ tokensSaved }) => Number.isFinite(tokensSaved));
    const priced = measured.filter(({ savedUsd }) => Number.isFinite(savedUsd));
    const sum = (ledgers, key) => ledgers.reduce((total, ledger) => total + ledger[key], 0);
    // The proxy reports each API estimate to four decimal places.
    const usdUnits = priced.reduce((total, { savedUsd }) => total + Math.round(savedUsd * USD_LEDGER_SCALE), 0);

    return {
        desktopCount: groups.length,
        unresolvedDesktopCount: unresolved,
        unlistedDesktopCount: groups.length - chats.length,
        indexAvailable: index !== null,
        measuredCount: measured.length,
        totals: measured.length > 0
            ? Object.fromEntries(LEDGER_FIELDS.map((key) => [key, sum(measured, key)]))
            : null,
        foldedHistory: history.length > 0 ? {
            tokens: sum(history, 'tokensSaved'),
            sessionCount: history.length,
        } : null,
        apiEstimate: priced.length > 0 ? {
            usd: usdUnits / USD_LEDGER_SCALE,
            sessionCount: priced.length,
        } : null,
        chats,
    };
}

function thresholdStatus({ compress, passthrough }) {
    const configured = compress?.nudgeGrowthTokens;
    const usable = configured === undefined || isThreshold(configured);
    return {
        growthTokens: configured ?? DEFAULT_GROWTH_TOKENS,
        source: configured === undefined ? 'default' : 'configured',
        hasOverrides: compress?.tierNudgeTokens?.t1 !== undefined,
        editable: usable,
        passThrough: passthrough?.enabled === true,
    };
}

function parseConfig(raw) {
    if (typeof raw !== 'string') {
        throw new BiliError('threshold_config_unsupported');
    }

    try {
        // The proxy accepts JSONC; use the same syntax when running under Magpie's Bun host.
        const config = globalThis.Bun?.JSONC?.parse(raw) ?? JSON.parse(raw);
        if (!isObject(config) || (config.compress != null && !isObject(config.compress))) {
            throw new Error('Invalid configuration shape');
        }

        return config;
    } catch {
        throw new BiliError('threshold_config_unsupported');
    }
}

export function createBiliClient(fetcher = globalThis.fetch, origin = BILI_ORIGIN, directories = {}) {
    async function call(path, options = {}, checkpoint = false, timeout = checkpoint ? CHECKPOINT_REQUEST_TIMEOUT : 4500) {
        try {
            const deadline = AbortSignal.timeout(timeout);
            const response = await fetcher(origin + path, {
                ...options,
                redirect: 'error',
                signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
            });
            if (!response.ok) {
                throw new BiliError(response.status === 409 ? 'threshold_conflict' : 'bili_unavailable');
            }

            return await (checkpoint ? checkpointJson(response) : response.json());
        } catch (error) {
            if (error instanceof BiliError) {
                throw error;
            }

            throw new BiliError('bili_unavailable');
        }
    }

    async function configuration() {
        const result = await call('/__bili/config');
        if (!isObject(result) || !Object.hasOwn(result, 'compress') || result.parseError
            || result.compress?.externalSummary?.invalid === true) {
            throw new BiliError('threshold_config_unsupported');
        }

        return result;
    }

    return {
        async sessionsForCheckpoint(signal) {
            const result = await call('/__bili/sessions', { signal }, true);
            if (!Array.isArray(result?.sessions)) {
                throw new BiliError('checkpoint_unavailable');
            }

            return result.sessions;
        },
        async sessionCheckpoint(id, signal) {
            return call('/__bili/sessions/' + encodeURIComponent(id) + '/detail', { signal }, true);
        },
        async checkpointSessionsDirectory(signal) {
            const config = await call('/__bili/config', { signal });
            if (!isObject(config) || config.parseError || typeof config.path !== 'string' || !isAbsolute(config.path)) {
                throw new BiliError('checkpoint_unavailable');
            }
            const { env = process.env, home = homedir() } = directories;
            const root = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'billion-context');
            const file = env.BILI_CONFIG_FILE;
            if (!isAbsolute(root) || (file && !isAbsolute(file) && !/^[\w.-]+$/.test(file))) {
                throw new BiliError('checkpoint_unavailable');
            }
            const trusted = file && isAbsolute(file) ? file : join(root, file ? file + '.json' : 'billion-context.json');
            const named = !file && relative(root, dirname(config.path)) === '' && extname(config.path) === '.json';
            if ((!named && relative(trusted, config.path) !== '') || /^[\\/]{2}/.test(config.path)) {
                throw new BiliError('checkpoint_unavailable');
            }
            let raw;
            try {
                raw = await readFile(config.path, { encoding: 'utf8', signal });
            } catch (error) {
                if (error.code === 'ENOENT' && config.raw == null) {
                    return undefined;
                }
                throw error;
            }
            const local = parseConfig(raw.replace(/^\uFEFF/, '')).sessions?.dir;
            const reported = config.raw == null ? undefined : parseConfig(config.raw).sessions?.dir;
            if (local !== reported || (local != null && (typeof local !== 'string' || !local.trim()))) {
                throw new BiliError('checkpoint_unavailable');
            }
            return local?.trim();
        },
        async savings() {
            const result = await call('/__bili/sessions', {}, true, STATISTICS_TIMEOUT);
            if (!Array.isArray(result?.sessions)) {
                throw new BiliError('stats_unavailable');
            }

            const ids = new Set(result.sessions.filter(isDesktop).map(({ id }) => id));
            const evidence = await readCodexRouteEvidence(ids, directories);
            if (evidence === null) {
                throw new BiliError('stats_unavailable');
            }

            const candidateIds = new Set([...ids, ...evidence.values()].filter(Boolean));
            const index = await readCodexChatIndex(candidateIds, directories);
            return summarizeDesktopSessions(result.sessions, evidence, index);
        },
        async threshold() {
            return thresholdStatus(await configuration());
        },
        async setThreshold(growthTokens, expectedGrowthTokens) {
            if (!isThreshold(growthTokens) || !isThreshold(expectedGrowthTokens)) {
                throw new BiliError('threshold_invalid');
            }

            const before = await configuration();
            const current = thresholdStatus(before);
            if (current.growthTokens !== expectedGrowthTokens) {
                throw new BiliError('threshold_conflict');
            }

            if (current.growthTokens === growthTokens) {
                return { changed: false, threshold: current };
            }

            // Use the full-config API to retain fields beyond the partial compress parser's allowlist.
            // Read and merge inside the service. This text is never sent to the plugin page.
            const config = before.raw === undefined && before.compress === null ? {} : parseConfig(before.raw);
            config.compress = { ...config.compress, nudgeGrowthTokens: growthTokens };
            const result = await call('/__bili/config', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ file: JSON.stringify(config) }),
            });
            if (result?.ok !== true) {
                throw new BiliError('threshold_unverified');
            }

            const after = thresholdStatus(await configuration());
            if (after.growthTokens !== growthTokens) {
                throw new BiliError('threshold_unverified');
            }

            return { changed: true, threshold: after };
        },
    };
}
