import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_LOG_BYTES = 12 * 1024 * 1024;
const ARCHIVE_NAME = /^\d{8}T\d{9}-\d+-\d+$/;
const THREAD_ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const SEND = new RegExp(
    '^\\d{4}-\\d{2}-\\d{2}T[\\d:.]+ \\[info\\] \\[sess=([\\w.-]+)\\] '
    + '\\[v=[^\\]]+\\] \\[codex-responses-ws\\] \\[conn=\\d+\\] '
    + '\\[session="(' + THREAD_ID + ')"\\] upstream send mode=(?:full|delta) bytes=\\d+\\r?$',
    'i',
);

export function collectCodexRouteEvidence(logs, recordIds) {
    const evidence = new Map();
    for (const log of logs) {
        for (const line of log.split('\n')) {
            if (!line.includes('upstream send mode=')) {
                continue;
            }

            const match = SEND.exec(line);
            if (!match || !recordIds.has(match[1])) {
                continue;
            }

            const [, recordId, nativeId] = match;
            const original = nativeId.toLowerCase();
            if (evidence.has(recordId) && evidence.get(recordId) !== original) {
                evidence.set(recordId, null);
            } else {
                evidence.set(recordId, original);
            }
        }
    }

    return evidence;
}

async function readLogTail(path) {
    const file = await open(path, 'r');
    try {
        const { size } = await file.stat();
        const offset = Math.max(0, size - MAX_LOG_BYTES);
        const buffer = Buffer.alloc(size - offset);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        const text = buffer.toString('utf8', 0, bytesRead);
        return offset > 0 ? text.slice(text.indexOf('\n') + 1) : text;
    } finally {
        await file.close();
    }
}

export async function readCodexRouteEvidence(recordIds) {
    if (recordIds.size === 0) {
        return new Map();
    }

    const state = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
    const logPath = process.env.ACP_LOG_FILE || join(state, 'billion-context', 'bili.log');
    const archive = logPath + '.archive';
    const entries = await readdir(archive, { withFileTypes: true }).catch(() => []);
    const latestArchives = entries
        .filter((entry) => entry.isFile() && ARCHIVE_NAME.test(entry.name))
        .map((entry) => entry.name)
        .sort()
        .slice(-2);
    const paths = [logPath, ...latestArchives.map((name) => join(archive, name))];
    const logs = await Promise.all(paths.map((file) => readLogTail(file).catch(() => '')));
    return collectCodexRouteEvidence(logs, recordIds);
}
