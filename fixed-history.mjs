import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { checkpointDigest, completedAnswer, MAX_CHECKPOINT_BYTES } from './ledger-checkpoint.mjs';
import { RouteError } from './route-config.mjs';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const WINDOWS = new Map([
    ['gpt-6.2-sol', 500000], ['gpt-6.1-sol', 500000], ['gpt-6.1-terra', 500000],
    ['gpt-daybreak-red-latest', 372000], ['gpt-daybreak-blue-latest', 272000],
    ...['gpt-6.2-astra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol',
        'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'codex-auto-review'].map((name) => [name, 272000]),
]);

function metadata(value) {
    if (typeof value !== 'string') {
        return value ?? {};
    }
    try {
        return JSON.parse(value);
    } catch {
        return {};
    }
}

export function requestIdentity(headers, payload, socket) {
    const client = payload?.client_metadata ?? {};
    const body = metadata(client['x-codex-turn-metadata']);
    const handshake = metadata(headers.get('x-codex-turn-metadata'));
    const ids = [headers.get('session_id'), headers.get('session-id'), headers.get('thread-id'),
        body?.thread_id, client.thread_id, handshake?.thread_id].filter(Boolean);
    const normalized = ids.map((id) => typeof id === 'string' && UUID.test(id) ? id.toLowerCase() : null);
    const consistent = normalized.length > 0 && normalized[0] && normalized.every((id) => id === normalized[0]);
    // A permanent socket's handshake describes its first turn. New frames carry subsequent turn IDs.
    const turn = body?.turn_id || client.turn_id || (!socket ? handshake?.turn_id : '') || '';
    return {
        session: consistent ? normalized[0] : '',
        turn: typeof turn === 'string' && turn.length <= 128 ? turn : '',
    };
}

export function toolContinuation(input) {
    if (!Array.isArray(input)) {
        return false;
    }
    for (let index = input.length - 1; index >= 0; index--) {
        const item = input[index];
        if (item?.role === 'user') {
            return false;
        }
        if (typeof item?.type === 'string' && item.type.endsWith('_call_output')) {
            return true;
        }
    }
    return false;
}

function isBiliArtifact(item) {
    return ['compaction', 'compaction_summary'].includes(item?.type)
        && typeof item.encrypted_content === 'string' && item.encrypted_content.startsWith('bili:acp:');
}

export function clearRemoteState(payload) {
    const next = { ...payload };
    delete next.previous_response_id;
    if (next.client_metadata && Object.hasOwn(next.client_metadata, 'x-codex-turn-state')) {
        next.client_metadata = { ...next.client_metadata };
        delete next.client_metadata['x-codex-turn-state'];
    }
    return next;
}

async function budgetFor(model, configDirectory) {
    if (typeof model !== 'string' || model.startsWith('group/')) {
        return 0;
    }
    const slug = model.split('/').at(-1).toLowerCase();
    let window = WINDOWS.get(slug);
    try {
        const path = join(configDirectory, 'models_cache.json');
        if ((await stat(path)).size <= 8 * 1024 * 1024) {
            const cache = JSON.parse(await readFile(path, 'utf8'));
            const entry = cache.models?.find((item) => item.slug === model || item.slug === slug);
            if (Number.isSafeInteger(entry?.context_window) && entry.context_window > 0) {
                window = Math.min(window ?? Infinity, entry.context_window);
            }
        }
    } catch {
        // The bundled Codex model windows remain available offline.
    }
    return Math.floor((window ?? 0) * 0.9);
}

function fits(text, budget) {
    if (!budget || Buffer.byteLength(text) > MAX_CHECKPOINT_BYTES) {
        return false;
    }
    let ascii = 0;
    let other = 0;
    for (const character of text) {
        if (character.codePointAt(0) < 128) {
            ascii++;
        } else {
            other++;
        }
    }
    return Math.ceil(ascii / 4) + other <= budget;
}

async function readCheckpoint(directory, session, digest, entry) {
    if (!UUID.test(session) || !DIGEST.test(digest)) {
        throw new RouteError('checkpoint_unverified');
    }
    const path = join(directory, 'checkpoints', session + '-' + digest + '.json');
    try {
        const size = (await stat(path)).size;
        if (size <= 0 || size > MAX_CHECKPOINT_BYTES) {
            throw new Error();
        }
        const bytes = await readFile(path);
        const saved = JSON.parse(bytes.toString('utf8'));
        if (bytes.length !== size || checkpointDigest(bytes) !== digest || saved.version !== 1
            || saved.sessionId !== session || saved.entry !== entry || !DIGEST.test(saved.anchor)
            || !Number.isSafeInteger(saved.requests) || saved.requests < 1 || typeof saved.model !== 'string'
            || typeof saved.handoff !== 'string' || !saved.handoff.trim()) {
            throw new Error();
        }
        return saved;
    } catch {
        throw new RouteError('checkpoint_unverified');
    }
}

export async function restoreHistory(payload, identity, entry, state, directory, configDirectory) {
    const input = payload.input;
    const marker = Array.isArray(input) && input.some(isBiliArtifact);
    if (!marker && Array.isArray(input) && input.some((item) =>
        ['compaction', 'compaction_summary'].includes(item?.type) && typeof item.encrypted_content === 'string'
        && item.encrypted_content.length > 0 && !item.encrypted_content.startsWith('magpie1:'))) {
        return payload;
    }
    const digest = state.checkpoints?.[identity.session];
    const missing = state.unverified?.includes(identity.session);
    if (!marker && !digest && !missing) {
        return payload;
    }
    const budget = await budgetFor(payload.model, configDirectory);
    if (!digest || !Array.isArray(input)) {
        if (marker || (missing && (payload.previous_response_id || !fits(JSON.stringify(payload), budget)))) {
            throw new RouteError('checkpoint_missing');
        }
        return payload;
    }

    const saved = await readCheckpoint(directory, identity.session, digest, entry);
    let anchor = -1;
    let duplicates = false;
    let lastMarker = -1;
    for (const [index, item] of input.entries()) {
        if (isBiliArtifact(item)) {
            lastMarker = index;
        }
        const answer = completedAnswer(item);
        if (answer && checkpointDigest(answer) === saved.anchor) {
            duplicates ||= anchor >= 0;
            anchor = index;
        }
    }
    if (anchor < 0 || duplicates || lastMarker > anchor) {
        if (!marker && !payload.previous_response_id && fits(JSON.stringify(payload), budget)) {
            return payload;
        }
        throw new RouteError('checkpoint_unverified');
    }

    const before = input.slice(0, anchor + 1);
    const after = input.slice(anchor + 1);
    const removedCalls = new Set(before.map((item) => item?.call_id).filter(Boolean));
    if (after.some((item) => removedCalls.has(item?.call_id))) {
        throw new RouteError('checkpoint_tool_boundary');
    }
    const pinned = before.filter((item) => ['system', 'developer'].includes(item?.role)
        || item?.type === 'additional_tools');
    const handoff = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: saved.handoff }] };
    const next = { ...clearRemoteState(payload), input: [...pinned, handoff, ...after] };
    if (!fits(saved.handoff, await budgetFor(saved.model, configDirectory)) || !fits(JSON.stringify(next), budget)) {
        throw new RouteError('checkpoint_over_budget');
    }
    return next;
}

export function inputItems(input) {
    if (Array.isArray(input)) {
        return input;
    }
    if (typeof input === 'string') {
        return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }];
    }
    return null;
}

// Keep large response IDs bound to their upstream even when their request history cannot be cached.
export function createResponseHistory(maxBytes = 48 * 1024 * 1024) {
    const records = new Map();
    let bytes = 0;
    return {
        get(scope, id) {
            return records.get(scope + ':' + id);
        },
        remember(scope, id, input, output, route, connection, ownerSocket, requestBytes) {
            if (!scope || typeof id !== 'string' || !id || id.length > 512 || !Array.isArray(output)) {
                return;
            }
            let items = null;
            let size = 0;
            if (Array.isArray(input) && !(requestBytes > maxBytes / 2)) {
                const candidate = [...input, ...output];
                const candidateBytes = Buffer.byteLength(JSON.stringify(candidate));
                if (candidateBytes <= maxBytes / 2) {
                    items = candidate;
                    size = candidateBytes;
                }
            }
            const key = scope + ':' + id;
            const previous = records.get(key);
            if (previous) {
                bytes -= previous.size;
                records.delete(key);
            }
            while (records.size && (bytes + size > maxBytes || records.size >= 128)) {
                const oldest = records.keys().next().value;
                bytes -= records.get(oldest).size;
                records.delete(oldest);
            }
            records.set(key, { items, size, route, connection, ownerSocket });
            bytes += size;
        },
    };
}
