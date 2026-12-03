import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { normalizeCodexId, readCodexRouteEvidence, readLineTail } from './proxy-history.mjs';
import { checkRouteHealth, MAGPIE_ORIGIN, RouteError } from './route-config.mjs';

const STATUS = MAGPIE_ORIGIN + '/__magpie/codex-bili';
const VERSION = 1;
const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;
const MAX_ROLLOUT_TAIL = 32 * 1024 * 1024;
const MAX_CHECKPOINTS = 128;
const ENTRY = new Map([['openai', '/backend-api/codex'], ['magpie', '/v1']]);

function sha256(value) {
    return createHash('sha256').update(value).digest('hex');
}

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

function completeAssistant(record) {
    const item = record.payload;
    if (record.type !== 'response_item' || item?.type !== 'message' || item.role !== 'assistant'
        || (item.status && item.status !== 'completed') || item.phase === 'commentary'
        || !Array.isArray(item.content)
        || item.content.some(({ type, text }) => type !== 'output_text' || typeof text !== 'string')) {
        return '';
    }

    return item.content.map(({ text }) => text).join('\n').trim();
}

function parseRolloutRecord(line) {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}

async function codexRollouts(configDirectory, ids) {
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
            const path = paths[next++];
            const meta = await rolloutMeta(path).catch(() => null);
            const id = normalizeCodexId(meta?.id);
            if (ids.has(id)) {
                const files = names.get(id) ?? [];
                files.push({ path, entry: ENTRY.get(meta.model_provider) });
                names.set(id, files);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(12, paths.length) }, read));
    return names;
}

async function rolloutMeta(path) {
    const file = await open(path, 'r');
    try {
        const buffer = Buffer.alloc(64 * 1024);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        const newline = buffer.subarray(0, bytesRead).indexOf(10);
        const meta = newline < 0 ? null : parseRolloutRecord(buffer.toString('utf8', 0, newline));
        return meta?.type === 'session_meta' ? meta.payload : null;
    } finally {
        await file.close();
    }
}

async function verifiedHandoff(detail, session, files) {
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
    const conversation = handoff.slice(0, blockSection === -1 ? handoff.length : blockSection).trimEnd();
    let anchor;
    let anchorModel;
    let occurrences = 0;
    for (const { path } of files) {
        const tail = await readLineTail(path, MAX_ROLLOUT_TAIL);
        if (!tail?.nonempty) {
            throw new RouteError('checkpoint_unverified');
        }
        let model;
        for (const line of tail.text.split('\n')) {
            if (!line.includes('"turn_context"') && (!line.includes('"response_item"') || !line.includes('"assistant"'))) {
                continue;
            }
            const record = parseRolloutRecord(line);
            if (record?.type === 'turn_context' && typeof record.payload?.model === 'string') {
                model = record.payload.model;
            }
            if (!record) {
                continue;
            }

            const text = completeAssistant(record);
            const suffix = '\n' + text;
            if (!text || !conversation.endsWith(suffix)) {
                continue;
            }
            const start = conversation.length - suffix.length;
            const previous = conversation.slice(0, start);
            const role = [...previous.matchAll(/\n### (assistant|user|tool|developer|system)\n/g)].at(-1)?.[1];
            if (role !== 'assistant' || conversation.indexOf(suffix) !== start) {
                throw new RouteError('checkpoint_unverified');
            }

            // The final text may follow reasoning and tool calls in the same assistant section.
            anchor = sha256(text);
            anchorModel = model;
            occurrences += 1;
        }
    }
    if (occurrences !== 1 || !anchorModel || anchorModel.length > 256) {
        throw new RouteError('checkpoint_unverified');
    }

    return { anchor, handoff, model: anchorModel, requests: detail.requests };
}

async function writeCheckpoint(directory, checkpoint) {
    const data = JSON.stringify(checkpoint);
    if (Buffer.byteLength(data) > MAX_CHECKPOINT_BYTES) {
        throw new RouteError('checkpoint_over_budget');
    }
    const digest = sha256(data);
    const path = join(directory, checkpoint.sessionId + '-' + digest + '.json');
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

async function cachedCheckpoint(directory, id, entry) {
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
            if (bytes.length !== size || sha256(bytes) !== digest) {
                continue;
            }
            const saved = parseRolloutRecord(bytes.toString('utf8'));
            if (saved?.version !== VERSION || saved.sessionId !== id || saved.entry !== entry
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

async function prepareCheckpoints(bili, directories, signal) {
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
    const [rollouts, evidence] = await Promise.all([
        codexRollouts(configDirectory, ids),
        readCodexRouteEvidence(ids, directories),
    ]);
    const prepared = [];
    const unverified = [];
    const checkpoints = {};
    for (const [id, session] of sessions) {
        signal.throwIfAborted();
        const files = rollouts.get(id);
        if (!files?.length || files.every(({ entry }) => !entry)) {
            continue;
        }
        if (prepared.length + unverified.length + Object.keys(checkpoints).length >= MAX_CHECKPOINTS) {
            throw new RouteError('checkpoint_unverified');
        }
        const entry = files[0].entry;
        // A known cross-thread association is never eligible to restore an
        // original thread. Unknown HTTP traffic must prove a local rollout.
        if ((evidence?.has(id) && evidence.get(id) !== id) || !entry || files.some((file) => file.entry !== entry)) {
            unverified.push(id);
            continue;
        }

        try {
            const detail = await bili.sessionCheckpoint(id, signal);
            prepared.push({
                version: VERSION,
                sessionId: id,
                entry,
                ...await verifiedHandoff(detail, session, files),
            });
        } catch {
            signal.throwIfAborted();
            const digest = await cachedCheckpoint(directory, id, entry);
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
    for (const checkpoint of prepared) {
        signal.throwIfAborted();
        checkpoints[checkpoint.sessionId] = await writeCheckpoint(directory, checkpoint);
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
        async set(mode) {
            const before = await get();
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
