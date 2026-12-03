import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { checkpointEntry, readCheckpointEntries } from './checkpoint-entry.mjs';
import {
    checkpointDigest,
    completedAnswer,
    ledgerDatabasePath,
    ledgerHandoff,
    MAX_CHECKPOINT_BYTES,
    serializeCheckpoint,
} from './ledger-checkpoint.mjs';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { normalizeCodexId, readCodexRouteEvidence } from './proxy-history.mjs';
import { checkRouteHealth, MAGPIE_ORIGIN, RouteError } from './route-config.mjs';

const STATUS = MAGPIE_ORIGIN + '/__magpie/codex-bili';
const VERSION = 1;
const MAX_CHECKPOINTS = 128;
const MAX_ROLLOUT_META_BYTES = 1024 * 1024;

function knownMode(value) {
    return value?.version === VERSION
        && (value.mode === 'direct' || value.mode === 'compression')
        && Number.isSafeInteger(value.generation)
        && value.generation >= 0;
}

function compressedSession(session) {
    return session?.protocol === 'responses' && session.upstreamOrigin === MAGPIE_ORIGIN
        && (session.foldCount > 0 || session.blocks > 0);
}

function parseRolloutRecord(line) {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}

async function codexRollouts(configDirectory, ids, signal) {
    const names = new Map();
    if (ids.size === 0) {
        return names;
    }

    const paths = [];
    for (const folder of ['sessions', 'archived_sessions']) {
        try {
            const entries = await readdir(join(configDirectory, folder), { recursive: true, withFileTypes: true });
            for (const entry of entries) {
                if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
                    paths.push(join(entry.parentPath, entry.name));
                }
            }
        } catch (error) {
            if (error.code !== 'ENOENT') {
                throw new RouteError('checkpoint_unverified');
            }
        }
    }

    // Paginated Codex rollout filenames name a page UUID. The native
    // session_meta at the start of each page carries the actual thread UUID.
    let next = 0;
    const read = async () => {
        while (next < paths.length) {
            signal.throwIfAborted();
            const path = paths[next++];
            const meta = await rolloutMeta(path, signal).catch(() => null);
            signal.throwIfAborted();
            const id = normalizeCodexId(meta?.id);
            if (ids.has(id)) {
                const files = names.get(id) ?? [];
                files.push({ path, provider: meta.model_provider });
                names.set(id, files);
            } else if (!id) {
                // A filename can flag an unreadable page, but cannot prove the original thread ID.
                const hints = basename(path).match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi) ?? [];
                for (const hint of hints.map(normalizeCodexId)) {
                    if (ids.has(hint)) {
                        const files = names.get(hint) ?? [];
                        files.push({ path, unreadable: true });
                        names.set(hint, files);
                    }
                }
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(12, paths.length) }, read));
    return names;
}

async function rolloutMeta(path, signal) {
    const file = await open(path, 'r');
    try {
        const buffer = Buffer.alloc(64 * 1024);
        const parts = [];
        let bytes = 0;
        while (bytes < MAX_ROLLOUT_META_BYTES) {
            signal.throwIfAborted();
            const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, MAX_ROLLOUT_META_BYTES - bytes));
            bytes += bytesRead;
            const newline = buffer.subarray(0, bytesRead).indexOf(10);
            if (newline >= 0) {
                const last = buffer.subarray(0, newline);
                const line = parts.length ? Buffer.concat([...parts, last]) : last;
                const meta = parseRolloutRecord(line.toString('utf8'));
                return meta?.type === 'session_meta' ? meta.payload : null;
            }
            if (!bytesRead) {
                break;
            }
            parts.push(Buffer.from(buffer.subarray(0, bytesRead)));
        }
        throw new RouteError('checkpoint_unverified');
    } finally {
        await file.close();
    }
}

async function nativeAnswers(id, files, signal) {
    const answers = new Map();
    for (const { path } of files) {
        const file = await open(path, 'r');
        let input;
        try {
            const { size } = await file.stat();
            const end = Buffer.alloc(1);
            if (!size || (await file.read(end, 0, 1, size - 1)).bytesRead !== 1 || end[0] !== 10) {
                throw new RouteError('checkpoint_unverified');
            }
            // Read each page as it stood at open. An older duplicate can invalidate an otherwise matching tail.
            input = file.createReadStream({ end: size - 1, signal });
            const lines = createInterface({ input, crlfDelay: Infinity });
            let first = true;
            let model;
            for await (const line of lines) {
                signal.throwIfAborted();
                if (first) {
                    const meta = parseRolloutRecord(line);
                    if (meta?.type !== 'session_meta' || normalizeCodexId(meta.payload?.id) !== id) {
                        throw new RouteError('checkpoint_unverified');
                    }
                    first = false;
                    continue;
                }
                const relevant = line.includes('"turn_context"')
                    || (line.includes('"response_item"') && line.includes('"assistant"'));
                if (!relevant) {
                    continue;
                }
                const record = parseRolloutRecord(line);
                if (!record) {
                    throw new RouteError('checkpoint_unverified');
                }
                if (record?.type === 'turn_context') {
                    model = typeof record.payload?.model === 'string' ? record.payload.model : undefined;
                } else if (record?.type === 'response_item') {
                    const text = completedAnswer(record.payload);
                    if (text) {
                        const anchor = checkpointDigest(text);
                        const count = (answers.get(anchor)?.count ?? 0) + 1;
                        answers.set(anchor, { text, model, count });
                    }
                }
            }
            if (first || input.bytesRead !== size) {
                throw new RouteError('checkpoint_unverified');
            }
        } finally {
            input?.destroy();
            await file.close();
        }
    }
    return answers;
}

function verifiedHandoff(detail, session, answers) {
    const handoff = detail?.handoffMd;
    if (normalizeCodexId(detail?.id) !== session.id || detail.protocol !== 'responses'
        || detail.upstreamOrigin !== MAGPIE_ORIGIN || detail.handoffTruncated !== false
        || !Number.isSafeInteger(detail.requests) || detail.requests <= 0 || detail.requests < session.requests
        || typeof handoff !== 'string' || Buffer.byteLength(handoff) > MAX_CHECKPOINT_BYTES
        || !handoff.startsWith('# billion-context session handoff\n')
        || !handoff.includes('\n- session id: ' + detail.id + '\n')
        || !Array.isArray(detail.blockDetails) || !detail.blockDetails.some((block) => block?.active === true)) {
        throw new RouteError('checkpoint_unverified');
    }

    // Bili appends its completed assistant response before the block summaries.
    // Folded reference previews are projections and never establish coverage.
    const blockSection = handoff.lastIndexOf('\n## Compressed block summaries\n');
    const conversation = handoff.slice(0, blockSection === -1 ? handoff.length : blockSection)
        .replace(/\p{White_Space}+$/u, '');
    let matched;
    for (const [anchor, { text, model, count }] of answers) {
        const suffix = '\n' + text;
        if (!conversation.endsWith(suffix)) {
            continue;
        }
        const start = conversation.length - suffix.length;
        const previous = conversation.slice(0, start);
        const role = [...previous.matchAll(/\n### (assistant|user|tool|developer|system)\n/g)].at(-1)?.[1];
        if (matched || count !== 1 || !model || Buffer.byteLength(model) > 256 || role !== 'assistant'
            || conversation.indexOf(suffix) !== start) {
            throw new RouteError('checkpoint_unverified');
        }
        // The final text may follow reasoning and tool calls in the same assistant section.
        matched = { anchor, model, handoff, requests: detail.requests };
    }
    if (!matched) {
        throw new RouteError('checkpoint_unverified');
    }
    return matched;
}

async function writeCheckpoint(directory, id, data) {
    const digest = checkpointDigest(data);
    const path = join(directory, id + '-' + digest + '.json');
    const staged = path + '.' + randomUUID() + '.tmp';
    try {
        const file = await open(staged, 'wx', 0o600);
        try {
            await file.writeFile(data, 'utf8');
            await file.sync();
        } finally {
            await file.close();
        }
        await rename(staged, path);
    } finally {
        await rm(staged, { force: true });
    }

    return digest;
}

async function cachedCheckpoint(directory, id, entry, answers) {
    const names = await readdir(directory).catch((error) => {
        if (error.code === 'ENOENT') {
            return [];
        }
        throw error;
    });
    let recent;
    for (const name of names) {
        const digest = name.slice(id.length + 1, -5);
        if (name !== id + '-' + digest + '.json' || !/^[a-f0-9]{64}$/.test(digest)) {
            continue;
        }
        const file = await open(join(directory, name), 'r');
        try {
            const { size } = await file.stat();
            if (size > MAX_CHECKPOINT_BYTES) {
                continue;
            }
            const bytes = await file.readFile();
            if (bytes.length !== size || checkpointDigest(bytes) !== digest) {
                continue;
            }
            const saved = parseRolloutRecord(bytes.toString('utf8'));
            const native = answers.get(saved?.anchor);
            if (saved?.version !== VERSION || saved.sessionId !== id || saved.entry !== entry
                || native?.count !== 1 || native.model !== saved.model
                || !Number.isSafeInteger(saved.requests) || saved.requests <= (recent?.requests ?? 0)) {
                continue;
            }
            recent = { digest, requests: saved.requests };
        } finally {
            await file.close();
        }
    }
    return recent?.digest;
}

export async function prepareCheckpoints(bili, directories, signal) {
    signal.throwIfAborted();
    const { env = process.env } = directories;
    const { configDirectory, dataDirectory } = resolvePluginDirectories(directories);
    const root = env.MAGPIE_CODEX_BILI_DIR || join(dataDirectory, 'CodexBiliMagpieRoute', 'gateway');
    const directory = join(root, 'checkpoints');
    const sessions = new Map();
    for (const session of await bili.sessionsForCheckpoint(signal)) {
        if (!compressedSession(session)) {
            continue;
        }
        const id = normalizeCodexId(session.id);
        if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
            continue;
        }
        if (sessions.has(id)) {
            throw new RouteError('checkpoint_unverified');
        }

        sessions.set(id, { ...session, id });
    }
    const ids = new Set(sessions.keys());
    const [rollouts, evidence, entries] = await Promise.all([
        codexRollouts(configDirectory, ids, signal),
        readCodexRouteEvidence(ids, directories),
        readCheckpointEntries(ids, directories, signal),
    ]);
    let ledgerPath;
    const prepared = [];
    const unverified = [];
    const checkpoints = {};
    for (const [id, session] of sessions) {
        signal.throwIfAborted();
        const files = rollouts.get(id) ?? [];
        const entry = checkpointEntry(id, files, entries);
        if (entry === undefined) {
            continue;
        }
        if (prepared.length + unverified.length + Object.keys(checkpoints).length >= MAX_CHECKPOINTS) {
            throw new RouteError('checkpoint_unverified');
        }
        // A known cross-thread association is never eligible to restore an
        // original thread. Unknown HTTP traffic must prove a local rollout.
        if ((evidence?.has(id) && evidence.get(id) !== id) || !entry || files.some((file) => file.unreadable)) {
            unverified.push(id);
            continue;
        }

        let answers;
        try {
            answers = await nativeAnswers(id, files, signal);
            let data;
            try {
                const detail = await bili.sessionCheckpoint(id, signal);
                data = serializeCheckpoint(id, entry, verifiedHandoff(detail, session, answers));
            } catch {
                signal.throwIfAborted();
                ledgerPath ??= await ledgerDatabasePath(bili, directories, signal);
                data = serializeCheckpoint(id, entry, ledgerHandoff(ledgerPath, session, answers, entry));
            }
            prepared.push({ id, data });
        } catch {
            signal.throwIfAborted();
            const digest = answers ? await cachedCheckpoint(directory, id, entry, answers) : undefined;
            if (digest) {
                // The gateway checks this saved anchor against the next live input.
                checkpoints[id] = digest;
            } else {
                unverified.push(id);
            }
        }
    }

    if (prepared.length > 0) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
    }
    for (const { id, data } of prepared) {
        signal.throwIfAborted();
        checkpoints[id] = await writeCheckpoint(directory, id, data);
    }
    signal.throwIfAborted();
    return { checkpoints, unverified };
}

export function createGatewaySwitch({ fetcher, bili, pageSecret, ...directories }) {
    async function get() {
        try {
            const response = await fetcher(STATUS, {
                redirect: 'error',
                signal: AbortSignal.timeout(2000),
            });
            if (response.status === 404 || response.status === 405) {
                throw new RouteError('gateway_unsupported');
            }
            const result = await response.json();
            if (response.ok && knownMode(result)) {
                return result;
            }
        } catch (error) {
            if (error instanceof RouteError) {
                throw error;
            }
        }
        throw new RouteError('gateway_state_unavailable');
    }

    return {
        get,
        async set(mode, { expectedGeneration } = {}) {
            const before = await get();
            if (expectedGeneration !== undefined && before.generation !== expectedGeneration) {
                throw new RouteError('gateway_generation_changed');
            }
            if (before.mode === mode) {
                return { changed: false, gateway: before };
            }
            if (pageSecret?.length !== 32) {
                throw new RouteError('gateway_forbidden');
            }

            let preparation;
            if (mode === 'compression') {
                const { billionContext, fullPath } = await checkRouteHealth(fetcher, 18_000);
                if (!billionContext || !fullPath) {
                    throw new RouteError('chain_unavailable');
                }
            } else {
                try {
                    preparation = await prepareCheckpoints(bili, directories, AbortSignal.timeout(85_000));
                } catch (error) {
                    throw new RouteError(error instanceof RouteError ? error.code : 'checkpoint_unavailable');
                }
            }

            const body = JSON.stringify({ version: VERSION, mode, generation: before.generation, ...preparation });
            const signature = createHmac('sha256', pageSecret).update('codex-bili-switch-v1:').update(body).digest('hex');
            let problem = 'gateway_commit_failed';
            const until = Date.now() + 20_000;
            for (;;) {
                try {
                    const response = await fetcher(STATUS, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-Magpie-Codex-Bili-Signature': signature,
                        },
                        body,
                        redirect: 'error',
                        signal: AbortSignal.timeout(4000),
                    });
                    if (!response.ok) {
                        const data = await response.json();
                        problem = data?.error ?? problem;
                        if (problem === 'gateway_turn_busy' && Date.now() < until) {
                            await new Promise((resolve) => setTimeout(resolve, 350));
                            continue;
                        }
                    }
                } catch {
                    // A failed reply can follow a completed atomic commit.
                }
                break;
            }
            const after = await get();
            if (after.mode !== mode || after.generation !== before.generation + 1) {
                throw new RouteError(problem);
            }
            return { changed: true, gateway: after };
        },
    };
}
