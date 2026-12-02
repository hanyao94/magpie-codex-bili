import { readCodexChatIndex } from './codex-chat-index.mjs';
import { normalizeCodexId, readCodexRouteEvidence } from './proxy-history.mjs';

const BILI_ORIGIN = 'http://127.0.0.1:8787';
const DEFAULT_GROWTH_TOKENS = 50_000;
const MAX_GROWTH_TOKENS = 1_000_000;
const LEDGER_FIELDS = ['grossSaved', 'netSaved', 'repayCost', 'summaryCost', 'foldCount'];

class BiliError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}

function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isThreshold(value) {
    return Number.isSafeInteger(value) && value > 0 && value <= MAX_GROWTH_TOKENS;
}

function isLedger(session) {
    return session?.hasLedger === true && LEDGER_FIELDS.every((key) => Number.isFinite(session[key]));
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

function countCodexFolds(sessions) {
    let sessionCount = 0;
    let foldCount = 0;

    for (const session of sessions) {
        if (typeof session?.clientHint !== 'string'
            || !/^(?:(?:codex desktop|codex cli|codex_cli_rs|codex_exec)(?:\/|\s|$)|codex(?:\/|$))/i
                .test(session.clientHint)) {
            continue;
        }

        // Retained blocks may have been inherited from another proxy record.
        if (!Number.isSafeInteger(session.foldCount) || session.foldCount <= 0) {
            continue;
        }

        sessionCount += 1;
        foldCount += session.foldCount;
    }

    return { sessionCount, foldCount };
}

function groupDesktopSessions(desktop, routeEvidence) {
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

    return { groups: [...groups.values()], unresolved };
}

function projectDesktopChat(group, index) {
    const session = group.primary ?? group.unverified;
    const measured = isLedger(session);
    return {
        id: group.id,
        title: index?.get(group.id) ?? null,
        lastSeen: group.lastSeen,
        folds: session ? sessionFolds(session) : null,
        tokensSaved: Number.isFinite(session?.tokensSaved) ? session.tokensSaved : null,
        netSaved: measured ? session.netSaved : null,
        savedUsd: measured && Number.isFinite(session.savedUsd) ? session.savedUsd : null,
        ledgerSource: group.unverified ? 'unverified_same_id' : null,
    };
}

export function summarizeDesktopSessions(sessions, routeEvidence, index = null) {
    if (!Array.isArray(sessions)) {
        throw new BiliError('stats_unavailable');
    }

    const desktop = sessions.filter(isDesktop);
    const { groups, unresolved } = groupDesktopSessions(desktop, routeEvidence);
    const primary = groups.map(({ primary }) => primary).filter(Boolean);
    const measured = primary.filter(isLedger);
    const priced = measured.filter((session) => Number.isFinite(session.savedUsd));
    const sum = (key) => Math.round(measured.reduce((total, session) => total + session[key], 0));
    const chats = groups
        .filter(({ id }) => index === null || index.has(id))
        .sort((a, b) => (b.lastSeen ?? -Infinity) - (a.lastSeen ?? -Infinity) || a.id.localeCompare(b.id))
        .map((group) => projectDesktopChat(group, index));

    return {
        desktopCount: groups.length,
        unresolvedDesktopCount: unresolved,
        unlistedDesktopCount: groups.length - chats.length,
        indexAvailable: index !== null,
        measuredCount: measured.length,
        foldActivity: countCodexFolds([...primary, ...sessions.filter((session) => !isDesktop(session))]),
        apiEstimate: priced.length > 0 ? {
            usd: priced.reduce((total, session) => total + session.savedUsd, 0),
            sessionCount: priced.length,
        } : null,
        totals: measured.length > 0 ? Object.fromEntries(LEDGER_FIELDS.map((key) => [key, sum(key)])) : null,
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
    async function call(path, options = {}) {
        try {
            const response = await fetcher(origin + path, {
                ...options,
                redirect: 'error',
                signal: AbortSignal.timeout(4500),
            });
            if (!response.ok) {
                throw new BiliError(response.status === 409 ? 'threshold_conflict' : 'bili_unavailable');
            }

            return await response.json();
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
        async savings() {
            const result = await call('/__bili/sessions');
            if (!Array.isArray(result?.sessions)) {
                throw new BiliError('stats_unavailable');
            }

            const ids = new Set(result.sessions.filter(isDesktop).map(({ id }) => id));
            const evidence = await readCodexRouteEvidence(ids, directories);
            if (evidence === null) {
                throw new BiliError('stats_unavailable');
            }

            const originalIds = new Set([...evidence.values()].filter(Boolean));
            const index = await readCodexChatIndex(originalIds, directories);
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
