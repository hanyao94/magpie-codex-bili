import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { RouteError } from './route-document.mjs';

let native;

// An ordinary replace loses the old name before we can tell whether an editor just
// replaced it. These primitives install the staged file atomically and return the
// exact file displaced by the operation. Creation uses a no-replace rename.
async function publisher() {
    if (native) {
        return native;
    }
    const { dlopen, read } = await import('bun:ffi');
    if (process.platform === 'win32') {
        const { symbols } = dlopen('kernel32.dll', {
            MoveFileExW: { args: ['ptr', 'ptr', 'u32'], returns: 'bool' },
            ReplaceFileW: { args: ['ptr', 'ptr', 'ptr', 'u32', 'ptr', 'ptr'], returns: 'bool' },
            GetLastError: { args: [], returns: 'u32' },
        });
        const wide = (path) => Buffer.from(path + '\0', 'utf16le');
        const check = (ok) => {
            if (!ok) {
                const code = symbols.GetLastError();
                throw new RouteError([2, 3, 80, 183].includes(code) ? 'route_conflict' : 'route_write_failed');
            }
        };
        native = {
            moveNew(from, to) {
                check(symbols.MoveFileExW(wide(from), wide(to), 8)); // MOVEFILE_WRITE_THROUGH
            },
            exchange(from, to, previous) {
                check(symbols.ReplaceFileW(wide(to), wide(from), wide(previous), 0, null, null));
                return previous;
            },
        };
        return native;
    }

    const mac = process.platform === 'darwin';
    const { symbols } = mac
        ? dlopen('/usr/lib/libSystem.B.dylib', {
            renamex_np: { args: ['ptr', 'ptr', 'u32'], returns: 'i32' }, __error: { args: [], returns: 'ptr' },
        })
        : dlopen('libc.so.6', {
            renameat2: { args: ['i32', 'ptr', 'i32', 'ptr', 'u32'], returns: 'i32' },
            __errno_location: { args: [], returns: 'ptr' },
        });
    function relocate(from, to, flags) {
        const source = Buffer.from(from + '\0');
        const destination = Buffer.from(to + '\0');
        const result = mac ? symbols.renamex_np(source, destination, flags)
            : symbols.renameat2(-100, source, -100, destination, flags); // AT_FDCWD
        if (result !== 0) {
            const code = read.i32(mac ? symbols.__error() : symbols.__errno_location());
            throw new RouteError([2, 17].includes(code) ? 'route_conflict' : 'route_write_failed');
        }
    }
    native = {
        moveNew(from, to) {
            relocate(from, to, mac ? 4 : 1); // RENAME_EXCL / RENAME_NOREPLACE
        },
        exchange(from, to) {
            relocate(from, to, 2); // RENAME_SWAP / RENAME_EXCHANGE
            return from;
        },
    };
    return native;
}

async function matches(path, expected) {
    try {
        const info = await lstat(path);
        return info.isFile() && expected !== null && (await readFile(path)).equals(expected);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return expected === null;
        }
        throw error;
    }
}

export async function publishRouteFile(path, before, after) {
    if (!(await matches(path, before))) {
        throw new RouteError('route_conflict');
    }
    const fs = await publisher();
    const base = join(dirname(path), '.' + basename(path) + '.bili-magpie-' + randomUUID());
    const stage = base + '.tmp';
    const backup = base + '.previous';
    let displaced;
    let keepStage = false;

    try {
        if (after === null) {
            // Only rollback of a plugin-created file removes a name. Verify the claimed
            // bytes and put concurrent edits back without replacing any newer file.
            fs.moveNew(path, backup);
            displaced = backup;
        } else {
            await mkdir(dirname(path), { recursive: true, mode: 0o700 });
            const mode = before === null ? 0o600 : (await lstat(path)).mode & 0o777;
            await writeFile(stage, after, { flag: 'wx', mode, flush: true });
            if (before === null) {
                fs.moveNew(stage, path);
                return;
            }
            displaced = fs.exchange(stage, path, backup);
            keepStage = displaced === stage;
        }

        if (!(await matches(displaced, before))) {
            if (after === null) {
                fs.moveNew(displaced, path);
            } else if (await matches(path, after)) {
                // Restore the intervening edit. Preserve a further competing writer's
                // displaced version if it changed during the compensating exchange.
                const intervening = fs.exchange(displaced, path, base + '.intervening');
                if (await matches(intervening, after)) {
                    await rm(intervening);
                }
            }
            throw new RouteError('route_conflict');
        }
        await rm(displaced);
        keepStage = false;
    } finally {
        if (!keepStage) {
            await rm(stage, { force: true });
        }
    }
}
