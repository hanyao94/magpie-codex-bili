import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAGPIE_ORIGIN, RouteError } from './route-config.mjs';

export const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;

export function serializeCheckpoint(id, entry, handoff) {
    const data = JSON.stringify({ version: 1, sessionId: id, entry, ...handoff });
    if (Buffer.byteLength(data) > MAX_CHECKPOINT_BYTES) {
        throw new RouteError('checkpoint_over_budget');
    }
    return data;
}

export function checkpointDigest(value) {
    return createHash('sha256').update(value).digest('hex');
}

// The gateway hashes these same Responses items when cutting the next live request.
export function completedAnswer(item) {
    if (item?.type !== 'message' || item.role !== 'assistant' || (item.status && item.status !== 'completed')
        || item.phase === 'commentary' || !Array.isArray(item.content)
        || item.content.some((part) => part?.type !== 'output_text' || typeof part.text !== 'string')) {
        return '';
    }
    // Go's strings.TrimSpace uses Unicode White_Space, including U+0085 and excluding U+FEFF.
    return item.content.map(({ text }) => text).join('\n').replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
}

export async function ledgerDatabasePath(bili, { env = process.env, home = homedir() }, signal) {
    const directory = env.BILI_SESSIONS_DIR || await bili.checkpointSessionsDirectory(signal);
    const data = env.XDG_DATA_HOME || join(home, '.local', 'share');
    const root = directory ?? join(data, 'billion-context', 'sessions');
    // Bili resolves relative paths in its own process. A plugin cannot infer that working directory.
    verify(typeof root === 'string' && isAbsolute(root) && !/^[\\/]{2}/.test(root)
        && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(root)));
    return join(root, 'index.db');
}

function verify(condition) {
    if (!condition) {
        throw new RouteError('checkpoint_unverified');
    }
}

function snapshotMessages(db, id, tail) {
    verify(tail?.tailFolded === false && Array.isArray(tail.tailSeqs) && tail.tailSeqs.length > 0);
    const rows = db.prepare(`
        SELECT seq, msg_id, role, kind, ref, ref_num, content_hash, retired_at
        FROM messages WHERE session_id = ?
    `).all(id);
    const live = new Map();
    const retired = new Set();
    for (const row of rows) {
        if (row.retired_at === null) {
            live.set(row.seq, row);
        } else {
            retired.add(row.msg_id);
        }
    }

    const positions = new Map();
    const bySeq = new Map();
    const messages = tail.tailSeqs.map((seq, index) => {
        const row = live.get(seq);
        verify(Number.isSafeInteger(seq) && seq >= 0 && row && !positions.has(row.msg_id));
        positions.set(row.msg_id, index);
        bySeq.set(seq, index);
        return row;
    });
    // A live row outside the purported full snapshot has no provable place in the handoff.
    verify(positions.size === live.size);
    return { messages, positions, bySeq, retired };
}

function readRawMessage(query, message, requireFullContent = false) {
    const row = query.get(message.content_hash);
    verify(row && row.algo === 'sha256' && row.bytes?.length === row.byte_len
        && checkpointDigest(row.bytes) === message.content_hash);
    let stored;
    try {
        const content = new TextDecoder('utf-8', { fatal: true }).decode(row.bytes);
        if (requireFullContent) {
            // Bili stores media references in either the canonical image slot or an embedded Responses data URL.
            verify(!content.includes('"$media":') && !content.includes(';base64,{$media:'));
        }
        stored = JSON.parse(content);
    } catch {
        throw new RouteError('checkpoint_unverified');
    }
    const item = stored?.rawResponsesItem;
    verify(stored?.id === message.msg_id && stored.role === message.role
        && item && typeof item === 'object' && typeof item.type === 'string');
    if (item.type === 'message') {
        const role = item.role === 'developer' ? 'system' : item.role;
        verify((role === message.role || item.role === message.role)
            && (typeof item.content === 'string' || Array.isArray(item.content)));
    }
    return item;
}

function matchingAnswers(snapshot, raw, nativeAnswers) {
    const matches = [];
    const seen = new Set();
    const repeated = new Set();
    let firstUnreadable = Infinity;
    for (const [index, message] of snapshot.messages.entries()) {
        if (message.role !== 'assistant' || message.kind === 'reasoning' || message.kind === 'tool-call') {
            continue;
        }
        let text;
        try {
            text = completedAnswer(readRawMessage(raw, message));
        } catch (error) {
            if (error.code !== 'checkpoint_unverified') {
                throw error;
            }
            firstUnreadable = Math.min(firstUnreadable, index);
            continue;
        }
        if (!text) {
            continue;
        }
        const anchor = checkpointDigest(text);
        const native = nativeAnswers.get(anchor);
        if (native?.count !== 1 || !native.model || Buffer.byteLength(native.model) > 256 || native.text !== text) {
            continue;
        }
        if (seen.has(anchor)) {
            repeated.add(anchor);
        }
        seen.add(anchor);
        matches.push({ index, anchor, model: native.model });
    }
    // Persisted requests can lag behind a native final. Keep the newest unique common answer first.
    return matches.reverse().filter(({ index, anchor }) => index < firstUnreadable && !repeated.has(anchor));
}

function recordedReference(ref, number) {
    return Number.isSafeInteger(number) && typeof ref === 'string'
        && /^m\d+$/.test(ref) && Number(ref.slice(1)) === number;
}

function snapshotBlocks(db, id, { messages, positions, bySeq, retired }) {
    const rows = db.prepare(`
        SELECT block_id, start_seq, end_seq, start_ref, end_ref, covered_hash, payload_json
        FROM blocks WHERE session_id = ? AND active = 1 ORDER BY ord, block_id
    `).all(id);
    const blocks = [];
    for (const row of rows) {
        const data = JSON.parse(row.payload_json);
        const effective = data?.effectiveMessageIds;
        const direct = data?.directMessageIds;
        verify(data?.blockId === row.block_id && data.active === true && Array.isArray(effective)
            && effective.length > 0 && Array.isArray(direct));
        // Bili hashes these two original, ordered arrays together before persisting the block.
        const covered = JSON.stringify({ effectiveMessageIds: effective, directMessageIds: direct });
        const ids = new Set(effective);
        verify(checkpointDigest(covered) === row.covered_hash && ids.size === effective.length
            && effective.every((key) => typeof key === 'string' && key.length > 0)
            && direct.every((key) => ids.has(key)));
        const members = new Set();
        let complete = true;
        for (const member of effective) {
            const index = positions.get(member);
            if (index !== undefined) {
                members.add(index);
            } else if (!retired.has(member)) {
                // Bili keeps superseded message versions in effectiveMessageIds after they retire.
                complete = false;
            }
        }
        if (members.size === 0) {
            continue;
        }

        // SQLite stores physical extrema; a late logical message can have an early storage sequence.
        const bounds = [...members];
        complete = complete && typeof data.summary === 'string' && Boolean(data.summary.trim())
            && recordedReference(data.startRef, row.start_ref) && recordedReference(data.endRef, row.end_ref)
            && members.has(bySeq.get(row.start_seq)) && members.has(bySeq.get(row.end_seq))
            && bounds.every((index) => messages[index].seq >= row.start_seq && messages[index].seq <= row.end_seq);
        blocks.push({
            id: row.block_id,
            summary: data.summary,
            members,
            complete,
            first: bounds.reduce((min, index) => Math.min(min, index)),
            last: bounds.reduce((max, index) => Math.max(max, index)),
            endRef: row.end_ref,
            recordedEndRef: data.endRef,
        });
    }
    verify(blocks.length > 0);
    return blocks;
}

function safeBoundary(index, message, blocks) {
    return blocks.every((block) => {
        if (block.first > index) {
            return true;
        }
        if (!block.complete || block.last > index) {
            return false;
        }
        if (!block.members.has(index)) {
            return true;
        }
        return block.last === index && block.endRef === message.ref_num && block.recordedEndRef === message.ref
            && recordedReference(message.ref, message.ref_num);
    });
}

function renderPrefix(id, messages, cut, blocks, raw) {
    const covering = new Map();
    for (const block of blocks) {
        if (block.last > cut) {
            continue;
        }
        for (const index of block.members) {
            const group = covering.get(index) ?? [];
            group.push(block);
            covering.set(index, group);
        }
    }

    const parts = [];
    let bytes = 0;
    function append(value) {
        bytes += Buffer.byteLength(value);
        if (bytes > MAX_CHECKPOINT_BYTES) {
            throw new RouteError('checkpoint_over_budget');
        }
        parts.push(value);
    }
    append('# billion-context session handoff\n\n- session id: ' + id + '\n');
    const emitted = new Set();
    for (let index = 0; index <= cut; index++) {
        const group = covering.get(index);
        if (!group) {
            const item = readRawMessage(raw, messages[index], true);
            const wire = JSON.stringify(item);
            append('\n### Message ' + (index + 1) + '\n' + wire + '\n');
            continue;
        }

        // Mark each run in the original order, including gaps and overlapping compression blocks.
        const first = index;
        const ids = group.map((block) => block.id).join(', ');
        while (index < cut) {
            const next = covering.get(index + 1);
            if (next?.length !== group.length || next.some((block, offset) => block !== group[offset])) {
                break;
            }
            index++;
        }
        append('\n### Messages ' + (first + 1) + '–' + (index + 1) + ' (' + ids + ')\n');
        for (const block of group) {
            if (!emitted.has(block.id)) {
                append('\n[' + block.id + ']\n' + block.summary + '\n');
                emitted.add(block.id);
            }
        }
    }
    return parts.join('');
}

export function ledgerHandoff(path, session, nativeAnswers, entry = '/backend-api/codex') {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        db.exec('BEGIN');
        const row = db.prepare(`
            SELECT protocol, origin, namespace, tail_json, stats_json FROM sessions WHERE session_id = ?
        `).get(session.id);
        verify(row?.protocol === 'responses' && row.origin === MAGPIE_ORIGIN && row.namespace === 'proxy');
        const { requests } = JSON.parse(row.stats_json);
        verify(Number.isSafeInteger(requests) && requests > 0);
        const snapshot = snapshotMessages(db, session.id, JSON.parse(row.tail_json));
        const raw = db.prepare('SELECT algo, byte_len, bytes FROM content WHERE hash = ?');
        const blocks = snapshotBlocks(db, session.id, snapshot);
        let reason = 'checkpoint_unverified';
        for (const { index, anchor, model } of matchingAnswers(snapshot, raw, nativeAnswers)) {
            if (!safeBoundary(index, snapshot.messages[index], blocks)) {
                continue;
            }
            try {
                const handoff = renderPrefix(session.id, snapshot.messages, index, blocks, raw);
                const candidate = { anchor, model, handoff, requests };
                serializeCheckpoint(session.id, entry, candidate);
                return candidate;
            } catch (error) {
                if (error.code !== 'checkpoint_unverified' && error.code !== 'checkpoint_over_budget') {
                    throw error;
                }
                reason = error.code;
            }
        }
        throw new RouteError(reason);
    } finally {
        // Closing this read-only transaction releases the WAL snapshot without changing the ledger.
        db.close();
    }
}
