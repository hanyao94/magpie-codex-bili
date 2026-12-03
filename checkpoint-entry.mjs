import { access, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { normalizeCodexId } from './proxy-history.mjs';

const providers = new Map([['openai', '/backend-api/codex'], ['magpie', '/v1']]);
const endpoints = new Map([...providers.values()].map((entry) => [entry + '/responses', entry]));

// Magpie writes RFC 3339 request times with up to nanosecond precision and a local UTC offset.
function requestTime(value) {
    if (typeof value !== 'string') {
        return undefined;
    }
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
    if (!match) {
        return undefined;
    }
    const civil = Date.parse(match[1] + 'Z');
    const millis = Date.parse(match[1] + match[3]);
    if (!Number.isFinite(millis) || !Number.isFinite(civil)
        || new Date(civil).toISOString().slice(0, 19) !== match[1]) {
        return undefined;
    }
    return BigInt(millis) * 1_000_000n + BigInt((match[2] || '').padEnd(9, '0'));
}

async function threadEntries(ids, directory) {
    const entries = new Map();
    const path = join(directory, 'state_5.sqlite');
    try {
        await access(path);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return entries;
        }
        throw error;
    }

    const db = new DatabaseSync(path, { readOnly: true });
    try {
        db.exec('BEGIN');
        const query = db.prepare('SELECT model_provider FROM threads WHERE id = ? COLLATE NOCASE');
        for (const id of ids) {
            const rows = query.all(id);
            if (rows.length > 0) {
                entries.set(id, rows.length === 1 ? providers.get(rows[0].model_provider) ?? null : null);
            }
        }
    } finally {
        db.close();
    }
    return entries;
}

async function successfulEntries(ids, { env = process.env, home = homedir() }, signal) {
    const path = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'magpie', 'usage.jsonl');
    const entries = new Map();
    const times = new Map();
    let file;
    try {
        file = await open(path, 'r');
    } catch (error) {
        if (error.code === 'ENOENT') {
            return entries;
        }
        throw error;
    }

    try {
        const { size } = await file.stat();
        if (size === 0) {
            return entries;
        }
        // Magpie appends once per finished request. Fix the end while other chats keep writing.
        const input = file.createReadStream({ end: size - 1, signal });
        const lines = createInterface({ input, crlfDelay: Infinity });
        for await (const line of lines) {
            let record;
            try {
                record = JSON.parse(line);
            } catch {
                continue;
            }
            const id = normalizeCodexId(record?.session);
            const entry = endpoints.get(record?.ep);
            if (!ids.has(id) || record.agent !== 'codex' || !entry || !Number.isInteger(record.status)
                || record.status < 200 || record.status >= 300 || normalizeCodexId(record.native_session) !== id) {
                continue;
            }
            const time = requestTime(record.t);
            if (time === undefined) {
                continue;
            }
            const previous = times.get(id);
            if (previous === undefined || time > previous) {
                times.set(id, time);
                entries.set(id, entry);
            } else if (time === previous && entries.get(id) !== entry) {
                entries.set(id, null);
            }
        }
        if (input.bytesRead !== size) {
            throw new Error('Magpie usage log truncated');
        }
    } finally {
        await file.close();
    }
    return entries;
}

export async function readCheckpointEntries(ids, directories, signal) {
    if (ids.size === 0) {
        return { current: new Map(), observed: new Map() };
    }
    const { configDirectory } = resolvePluginDirectories(directories);
    const [current, observed] = await Promise.allSettled([
        threadEntries(ids, configDirectory),
        successfulEntries(ids, directories, signal),
    ]);
    signal?.throwIfAborted();
    return {
        current: current.status === 'fulfilled' ? current.value : new Map(),
        observed: observed.status === 'fulfilled' ? observed.value : new Map(),
    };
}

export function checkpointEntry(id, files, { current, observed }) {
    if (!files.length) {
        return current.has(id) || observed.has(id) ? null : undefined;
    }
    const historical = new Set(files.map(({ provider }) => providers.get(provider)));
    const currentEntry = current.get(id);
    const observedEntry = observed.get(id);
    if (currentEntry && currentEntry === observedEntry) {
        return currentEntry;
    }

    const known = [...historical].find(Boolean);
    if (!known && !currentEntry && !observed.has(id)) {
        return undefined;
    }
    // A changed or unknown provider needs both current records to establish its new entry.
    if (!known || historical.size !== 1 || (current.has(id) && currentEntry !== known)
        || (observed.has(id) && observedEntry !== known)) {
        return null;
    }
    return known;
}
