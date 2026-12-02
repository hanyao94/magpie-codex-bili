import { join } from 'node:path';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { normalizeCodexId, readLineTail } from './proxy-history.mjs';

const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const MAX_TITLE_LENGTH = 200;

function readTitle(value) {
    const title = typeof value === 'string' ? value.trim() : '';
    if (title.length <= MAX_TITLE_LENGTH) {
        return title;
    }

    return Array.from(title.slice(0, MAX_TITLE_LENGTH * 2)).slice(0, MAX_TITLE_LENGTH).join('');
}

export async function readCodexChatIndex(originalIds, directories) {
    const { configDirectory } = resolvePluginDirectories(directories);
    const tail = await readLineTail(join(configDirectory, 'session_index.jsonl'), MAX_INDEX_BYTES);
    if (tail === null) {
        return null;
    }

    const requested = new Set([...originalIds].map(normalizeCodexId));
    const titles = new Map();
    let hasValidRecord = false;
    for (const line of tail.text.split('\n')) {
        let entry;
        try {
            entry = JSON.parse(line.trim());
        } catch {
            continue;
        }

        if (typeof entry?.id !== 'string' || entry.id.trim() === '') {
            continue;
        }

        hasValidRecord = true;
        const id = normalizeCodexId(entry.id);
        if (!requested.has(id)) {
            continue;
        }

        const title = readTitle(entry.thread_name);
        if (title || !titles.has(id)) {
            titles.set(id, title || null);
        }
    }

    return tail.nonempty && !hasValidRecord ? null : titles;
}
