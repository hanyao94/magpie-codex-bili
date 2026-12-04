import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const READS = {
    status: { path: '/api/status', interval: 3000 },
    savings: { path: '/api/savings', interval: 15000 },
    threshold: { path: '/api/threshold', interval: 5000 },
};
const ACTIONS = new Set(['/api/connect', '/api/disconnect', '/api/adopt', '/api/rollback', '/api/threshold/change']);
const COMMAND_LIFETIME = 150000;
const HEARTBEAT_MS = 1500;
const RECEIPT_LIFETIME = 24 * 60 * 60 * 1000;
const ID = /^[0-9a-f]{32}$/;

async function atomicWrite(file, text) {
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
        for (let attempt = 0; ; attempt++) {
            try {
                await rename(temporary, file);
                break;
            } catch (error) {
                if (attempt >= 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
                    throw error;
                }
                await delay((attempt + 1) * 30);
            }
        }
    } finally {
        await rm(temporary, { force: true });
    }
}

function errorCode(error, fallback) {
    return typeof error?.code === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(error.code) ? error.code : fallback;
}

export function registryFor(packageRoot) {
    const modules = dirname(packageRoot);
    if (basename(modules) === 'node_modules' && basename(dirname(modules)) === 'plugins') {
        return join(dirname(dirname(modules)), 'plugins.json');
    }
    return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie', 'plugins.json');
}

export function ownEntry(entry, packageRoot) {
    if (entry?.off || typeof entry?.spec !== 'string') {
        return false;
    }
    if (isAbsolute(entry.spec)) {
        return normalizedPath(entry.spec) === normalizedPath(packageRoot);
    }
    return /^(?:npm:)?codex-bili-magpie-route(?:@[^/\\]+)?$/.test(entry.spec);
}

function normalizedPath(value) {
    const path = resolve(value);
    return process.platform === 'win32' ? path.toLowerCase() : path;
}

function validCommand(command, instance) {
    if (!command || typeof command.id !== 'string' || !ID.test(command.id)
        || command.instance !== instance || !ACTIONS.has(command.path)
        || !Number.isSafeInteger(command.issuedAt) || command.issuedAt > Date.now() + 5000
        || Date.now() - command.issuedAt > COMMAND_LIFETIME) {
        return false;
    }
    if (command.generation !== undefined && (!Number.isSafeInteger(command.generation) || command.generation < 0)) {
        return false;
    }
    if (command.path === '/api/threshold/change') {
        return typeof command.body === 'string' && /^[1-9]\d{0,6},[1-9]\d{0,6}$/.test(command.body)
            && command.body.split(',').every((field) => Number(field) <= 1000000);
    }
    return command.body === undefined;
}

// The host serves this asset only within the installed plugin's own page directory.
// No control token, model request or conversation body belongs in a page snapshot.
function snapshotScript(snapshot) {
    const literal = JSON.stringify(snapshot).replace(/[<\u2028\u2029]/g, (character) => {
        return '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0');
    });
    return 'window.codexBiliNativeSnapshot = ' + literal + ';\n';
}

export async function startNativePanel({
    directory,
    stateDirectory,
    request,
    instance = randomBytes(16).toString('hex'),
    options,
    optionsFile,
    onError,
}) {
    if (!ID.test(instance) || !stateDirectory) {
        throw new Error('Invalid native panel instance or command directory');
    }
    const packageRoot = dirname(dirname(directory));
    const registry = optionsFile === undefined ? registryFor(packageRoot) : optionsFile;
    const file = join(directory, 'panel-state.js');
    await Promise.all([
        mkdir(directory, { recursive: true, mode: 0o700 }),
        mkdir(stateDirectory, { recursive: true, mode: 0o700 }),
    ]);

    const reads = {};
    const pending = new Map();
    const next = new Map();
    const receipts = new Map();
    const activeCommands = new Set();
    let closed = false;
    let published = Promise.resolve();
    let lastRegistryVersion;
    let registryRead = false;
    let lastPrune = 0;

    function publish() {
        const job = published.then(async () => {
            if (!closed) {
                const snapshot = { protocol: 1, instance, heartbeat: Date.now(), reads, receipts: [...receipts.values()] };
                await atomicWrite(file, snapshotScript(snapshot));
            }
        });
        published = job.catch(() => onError?.('native_snapshot_unavailable'));
        return job;
    }

    async function refresh(name, force = false) {
        if (closed || !Object.hasOwn(READS, name)) {
            return;
        }
        const previous = pending.get(name);
        if (previous) {
            await previous;
            if (!force || closed) {
                return;
            }
        }
        const { path, interval } = READS[name];
        const started = Date.now();
        const work = (async () => {
            try {
                const value = await request(path, 'GET');
                reads[name] = { ok: true, at: Date.now(), value };
            } catch (error) {
                reads[name] = { ok: false, at: Date.now(), error: errorCode(error, 'helper_unavailable') };
            } finally {
                const cooldown = name === 'savings' ? Math.max(interval, (Date.now() - started) * 3) : interval;
                next.set(name, Date.now() + cooldown);
            }
        })();
        pending.set(name, work);
        try {
            await work;
        } finally {
            if (pending.get(name) === work) {
                pending.delete(name);
            }
        }
        await publish();
    }

    function remember(receipt) {
        receipts.delete(receipt.id);
        receipts.set(receipt.id, receipt);
        if (receipts.size > 16) {
            receipts.delete(receipts.keys().next().value);
        }
    }

    async function prune() {
        if (Date.now() - lastPrune < RECEIPT_LIFETIME) {
            return;
        }
        lastPrune = Date.now();
        for (const name of await readdir(stateDirectory)) {
            if (!/^[0-9a-f]{32}\.json$/.test(name)) {
                continue;
            }
            const path = join(stateDirectory, name);
            const info = await stat(path).catch(() => null);
            if (info?.isFile() && Date.now() - info.mtimeMs > RECEIPT_LIFETIME) {
                await unlink(path).catch(() => {});
            }
        }
    }

    async function runCommand(updatedOptions) {
        const command = updatedOptions?.panelCommand;
        if (closed || !validCommand(command, instance) || receipts.has(command.id)) {
            return;
        }
        const path = join(stateDirectory, command.id + '.json');
        const receipt = { id: command.id, state: 'pending' };
        // Claim before changing a route. A lost reply or host rotation may re-deliver options.
        remember(receipt);
        try {
            await writeFile(path, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
        } catch (error) {
            if (error.code !== 'EEXIST') {
                remember({ id: command.id, state: 'failed', error: 'helper_unavailable' });
            } else {
                const prior = await readFile(path, 'utf8').then(JSON.parse).catch(() => null);
                if (prior?.id === command.id && ['done', 'failed'].includes(prior.state)) {
                    remember(prior);
                } else {
                    remember({ id: command.id, state: 'failed', error: 'command_interrupted' });
                }
            }
            await publish();
            return;
        }
        let finished;
        try {
            const result = await request(command.path, 'POST', command.body, command.generation);
            const value = { changed: result?.changed === true };
            if (command.path === '/api/threshold/change' && result?.threshold) {
                value.threshold = result.threshold;
            }
            finished = { id: command.id, state: 'done', value };
        } catch (error) {
            finished = { id: command.id, state: 'failed', error: errorCode(error, 'helper_unavailable') };
        }
        await atomicWrite(path, JSON.stringify(finished));
        await refresh(command.path === '/api/threshold/change' ? 'threshold' : 'status', true);
        remember(finished);
        await publish();
        await prune();
    }

    function accept(updatedOptions) {
        const pendingCommand = runCommand(updatedOptions);
        activeCommands.add(pendingCommand);
        return pendingCommand.finally(() => {
            activeCommands.delete(pendingCommand);
        });
    }

    async function readRegistry() {
        if (!registry || registryRead || closed) {
            return;
        }
        registryRead = true;
        try {
            const info = await stat(registry);
            const version = info.mtimeMs + ':' + info.size;
            if (lastRegistryVersion === version || info.size > 4 * 1024 * 1024) {
                return;
            }
            const value = JSON.parse(await readFile(registry, 'utf8'));
            if (!Array.isArray(value.plugins)) {
                return;
            }
            for (const entry of value.plugins) {
                if (ownEntry(entry, packageRoot)) {
                    await accept(entry.options);
                }
            }
            lastRegistryVersion = version;
        } catch {
            // A package without a registry uses its normal host options callback.
        } finally {
            registryRead = false;
        }
    }

    function tick() {
        for (const name of Object.keys(READS)) {
            if (!pending.has(name) && Date.now() >= (next.get(name) ?? 0)) {
                void refresh(name).catch(() => {});
            }
        }
        void publish().catch(() => {});
        void readRegistry();
    }

    await publish();
    tick();
    const timer = setInterval(tick, HEARTBEAT_MS);
    timer.unref?.();
    void accept(options).catch(() => onError?.('native_command_unavailable'));
    return {
        instance,
        accept,
        refresh,
        async close() {
            closed = true;
            clearInterval(timer);
            await Promise.allSettled([...activeCommands]);
            await published;
        },
    };
}
