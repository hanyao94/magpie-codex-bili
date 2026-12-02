import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

const MAX_LOG_BYTES = 12 * 1024 * 1024;
const ARCHIVE_NAME = /^\d{8}T\d{9}-\d+-\d+$/;
const THREAD_ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const UUID = new RegExp('^' + THREAD_ID + '$', 'i');
const SEND = new RegExp(
    '^\\d{4}-\\d{2}-\\d{2}T[\\d:.]+ \\[info\\] \\[sess=([\\w.-]+)\\] '
    + '\\[v=[^\\]]+\\] \\[codex-responses-ws\\] \\[conn=\\d+\\] '
    + '\\[session="(' + THREAD_ID + ')"\\] upstream send mode=(?:full|delta) bytes=\\d+\\r?$',
    'i',
);

export function normalizeCodexId(id) {
    return typeof id === 'string' && id.length === 36 && UUID.test(id) ? id.toLowerCase() : id;
}

export function collectCodexRouteEvidence(logs, recordIds) {
    const knownIds = new Set([...recordIds].map(normalizeCodexId));
    const evidence = new Map();
    for (const log of logs) {
        for (const line of log.split('\n')) {
            if (!line.includes('upstream send mode=')) {
                continue;
            }

            const match = SEND.exec(line);
            if (!match) {
                continue;
            }

            const recordId = normalizeCodexId(match[1]);
            if (!knownIds.has(recordId)) {
                continue;
            }

            const original = normalizeCodexId(match[2]);
            if (evidence.has(recordId) && evidence.get(recordId) !== original) {
                evidence.set(recordId, null);
            } else {
                evidence.set(recordId, original);
            }
        }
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
