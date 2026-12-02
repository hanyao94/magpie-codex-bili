import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

const MAX_LOG_BYTES = 12 * 1024 * 1024;
const ARCHIVE_NAME = /^\d{8}T\d{9}-\d+-\d+$/;
const THREAD_ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const UUID = new RegExp('^' + THREAD_ID + '$', 'i');
const SOCKET_LINE = new RegExp(
    '^\\d{4}-\\d{2}-\\d{2}T[\\d:.]+ \\[(info|debug)\\] (?:\\[sess=([\\w.-]+)\\] )?'
    + '\\[v=([^\\]]+)\\] \\[codex-responses-ws\\] \\[conn=(\\d+)\\] '
    + '(?:\\[session="([^"]*)"\\] )?([^\\r\\n]*)\\r?$',
    'i',
);
const SEND = /^upstream send mode=(full|delta) bytes=\d+$/i;
const SOCKET_OPEN = 'Responses socket connected (ACP request pipeline)';
const HANDSHAKE = 'upstream connected phase=handshake';
const DIAGNOSTIC = 'upstream cache-diagnostic';

export function normalizeCodexId(id) {
    return typeof id === 'string' && id.length === 36 && UUID.test(id) ? id.toLowerCase() : id;
}

function parseDiagnostic(message) {
    try {
        const diagnostic = JSON.parse(message.slice(DIAGNOSTIC.length));
        if (!Number.isSafeInteger(diagnostic?.connection) || diagnostic.connection <= 0
            || !Number.isSafeInteger(diagnostic.send) || diagnostic.send <= 0) {
            return null;
        }
        return diagnostic;
    } catch {
        return null;
    }
}

function completedUsage(diagnostic) {
    const { event, input_tokens: input, output_tokens: output } = diagnostic;
    if (event !== 'response.completed'
        || !Number.isSafeInteger(input) || input < 0
        || !Number.isSafeInteger(output) || output < 0
        || diagnostic.usage_present !== true
        || diagnostic.input_tokens_present !== true
        || diagnostic.output_tokens_present !== true) {
        return null;
    }
    return input === 0 && output === 0 ? 'zero' : 'positive';
}

function matchDiagnostic(connection, recordId, message, precedingSend) {
    const { handshake } = connection;
    const diagnostic = parseDiagnostic(message);
    if (!diagnostic || (diagnostic.phase !== 'send' && diagnostic.phase !== 'terminal')) {
        if (recordId === undefined) {
            handshake.ambiguous = true;
        } else {
            handshake.ambiguousRecords.add(recordId);
        }
        return;
    }

    const key = diagnostic.connection + ':' + diagnostic.send;
    const { requests } = handshake;
    const tracked = requests.get(key);
    if (diagnostic.phase === 'terminal') {
        if (!tracked) {
            return;
        }

        if (!tracked.terminalSeen && tracked.recordId === recordId) {
            tracked.terminalSeen = true;
            tracked.usage = completedUsage(diagnostic);
            return;
        }
    } else if (!requests.has(key) && precedingSend && precedingSend.handshake === handshake
        && precedingSend.recordId === recordId && precedingSend.mode === diagnostic.mode) {
        const generation = diagnostic.connection;
        // A handshake can bind one inner connection, which must advance on reconnect.
        if (handshake.generation === undefined) {
            handshake.generation = generation;
            if (generation <= connection.lastGeneration) {
                handshake.ambiguous = true;
            }
        } else if (generation !== handshake.generation) {
            handshake.ambiguous = true;
        }
        connection.lastGeneration = Math.max(connection.lastGeneration, generation);
        requests.set(key, precedingSend);
        return;
    }

    // Retain invalid send keys so a repeated diagnostic cannot establish a second pairing.
    if (tracked) {
        tracked.usage = null;
    }
    requests.set(key, null);
}

function collectLogSends(log, knownIds) {
    const connections = new Map();
    const sends = [];
    let pending;

    for (const line of log.split('\n')) {
        const precedingSend = pending;
        pending = undefined;

        const header = SOCKET_LINE.exec(line);
        if (!header) {
            continue;
        }

        const [, rawLevel, rawRecordId, version, outerId, rawOriginalId, message] = header;
        const level = rawLevel.toLowerCase();
        const recordId = normalizeCodexId(rawRecordId);
        const originalId = normalizeCodexId(rawOriginalId);
        if (level === 'info' && message === SOCKET_OPEN) {
            // The outer connection counter can start over when the proxy restarts.
            connections.set(outerId, { version, originalId, lastGeneration: 0 });
            continue;
        }

        const connection = connections.get(outerId);
        const sameConnection = connection?.version === version && connection.originalId === originalId;
        if (sameConnection && level === 'debug') {
            if (message === HANDSHAKE) {
                connection.handshake = { requests: new Map(), ambiguousRecords: new Set() };
            } else if (message.startsWith('client closed ') || message === 'client closed') {
                connections.delete(outerId);
            } else if (connection.handshake && (message.startsWith(DIAGNOSTIC + ' ') || message === DIAGNOSTIC)) {
                matchDiagnostic(connection, recordId, message, precedingSend);
            }
            continue;
        }

        const match = level === 'info' && message.startsWith('upstream send mode=') && SEND.exec(message);
        if (!match || !recordId || !originalId || !UUID.test(originalId)) {
            continue;
        }

        const send = { recordId, originalId, mode: match[1].toLowerCase(), usage: null };
        const handshake = sameConnection && connection.handshake;
        if (handshake) {
            send.handshake = handshake;
            pending = send;
        }
        if (knownIds.has(recordId)) {
            sends.push(send);
        }
    }

    return sends;
}

export function collectCodexRouteEvidence(logs, recordIds) {
    const knownIds = new Set([...recordIds].map(normalizeCodexId));
    const observed = new Map();
    for (const log of logs) {
        for (const { recordId, originalId, usage, handshake } of collectLogSends(log, knownIds)) {
            const record = observed.get(recordId) ?? {
                origins: new Set(),
                positiveSameId: false,
                unverifiedCrossing: false,
            };
            record.origins.add(originalId);
            const verified = handshake && !handshake.ambiguous && !handshake.ambiguousRecords.has(recordId);
            if (originalId === recordId && verified && usage === 'positive') {
                record.positiveSameId = true;
            } else if (originalId !== recordId && (!verified || usage !== 'zero')) {
                record.unverifiedCrossing = true;
            }
            observed.set(recordId, record);
        }
    }

    const evidence = new Map();
    for (const [recordId, { origins, positiveSameId, unverifiedCrossing }] of observed) {
        let originalId = null;
        if (origins.size === 1) {
            [originalId] = origins;
        } else if (positiveSameId && !unverifiedCrossing) {
            originalId = recordId;
        }
        evidence.set(recordId, originalId);
    }
    return evidence;
}

export async function readLineTail(path, maxBytes) {
    try {
        const file = await open(path, 'r');
        try {
            const info = await file.stat();
            if (!info.isFile()) {
                return null;
            }

            const { size } = info;
            const limited = size > maxBytes;
            // One lookbehind byte preserves a line that begins exactly at the read limit.
            const offset = limited ? size - maxBytes - 1 : 0;
            const buffer = Buffer.alloc(size - offset);
            const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
            if (bytesRead !== buffer.length) {
                return null;
            }

            const firstBreak = limited ? buffer.indexOf(0x0a) : -1;
            const text = limited && firstBreak < 0 ? '' : buffer.toString('utf8', firstBreak + 1);
            return { text, nonempty: size > 0 };
        } finally {
            await file.close();
        }
    } catch {
        return null;
    }
}

export async function readCodexRouteEvidence(recordIds, { env = process.env, home = homedir() } = {}) {
    if (recordIds.size === 0) {
        return new Map();
    }

    const state = env.XDG_STATE_HOME || join(home, '.local', 'state');
    const logPath = env.ACP_LOG_FILE || join(state, 'billion-context', 'bili.log');
    const archive = logPath + '.archive';
    const [active, entries] = await Promise.all([
        readLineTail(logPath, MAX_LOG_BYTES),
        readdir(archive, { withFileTypes: true }).catch(() => []),
    ]);
    const archives = entries
        .filter((entry) => ARCHIVE_NAME.test(entry.name) && (entry.isFile() || entry.isDirectory()))
        .sort((a, b) => b.name.localeCompare(a.name));
    const name = basename(logPath);
    const logs = [];

    for (const entry of archives) {
        const path = entry.isDirectory() ? join(archive, entry.name, name) : join(archive, entry.name);
        const tail = await readLineTail(path, MAX_LOG_BYTES);
        if (tail === null) {
            continue;
        }

        logs.push(tail.text);
        if (logs.length === 2) {
            break;
        }
    }

    if (active !== null) {
        logs.unshift(active.text);
    }

    return logs.length === 0 ? null : collectCodexRouteEvidence(logs, recordIds);
}
