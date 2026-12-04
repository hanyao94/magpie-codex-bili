import { randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolvePluginDirectories } from './plugin-paths.mjs';

export async function loadDesktopPageSecret(dataDirectory = resolvePluginDirectories().dataDirectory, env = process.env) {
    const directory = env.MAGPIE_CODEX_BILI_DIR
        ? dirname(env.MAGPIE_CODEX_BILI_DIR)
        : join(dataDirectory, 'CodexBiliMagpieRoute');
    const keyFile = join(directory, 'panel-signing.key');
    try {
        return await readPageSecret(keyFile);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }

    // Publish a complete key once. Overlapping hosts must read the same key.
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stagedKey = keyFile + '.' + randomUUID() + '.tmp';
    await writeFile(stagedKey, randomBytes(32), { flag: 'wx', mode: 0o600 });
    try {
        await link(stagedKey, keyFile);
    } catch (error) {
        if (error.code !== 'EEXIST') {
            throw error;
        }
    } finally {
        await rm(stagedKey, { force: true });
    }

    return await readPageSecret(keyFile);
}

async function readPageSecret(file) {
    const key = await readFile(file);
    if (key.length !== 32) {
        throw new Error('Invalid Codex route plugin signing key');
    }

    return key;
}
