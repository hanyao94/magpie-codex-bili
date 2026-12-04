import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { RouteError } from './route-config.mjs';

export const DESKTOP_PORT = 3488;

const requireFromPlugin = createRequire(import.meta.url);
const runInstaller = promisify(execFile);
const runner = fileURLToPath(new URL('./proxy-windows.ps1', import.meta.url));
const pathVariables = [
    'ACP_LOG_FILE',
    'BILI_CONFIG_FILE',
    'BILI_SESSIONS_DIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
];

export async function resolveBiliCli(packageFile = requireFromPlugin.resolve('billion-context/package.json')) {
    const metadata = JSON.parse(await readFile(packageFile, 'utf8'));
    const expectedVersion = requireFromPlugin('./package.json').dependencies['billion-context'];
    const entry = metadata.bin?.bili;
    if (metadata.name !== 'billion-context' || metadata.version !== expectedVersion
        || typeof entry !== 'string' || !entry || isAbsolute(entry)) {
        throw new Error('BILI_CLI_INVALID');
    }

    const packageDirectory = dirname(packageFile);
    const cli = resolve(packageDirectory, entry);
    const packagePath = relative(packageDirectory, cli);
    if (!packagePath || packagePath === '..' || packagePath.startsWith('..' + sep)
        || isAbsolute(packagePath) || !(await stat(cli)).isFile()) {
        throw new Error('BILI_CLI_INVALID');
    }

    return cli;
}

async function statIfPresent(file) {
    try {
        return await stat(file);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return undefined;
        }
        throw error;
    }
}

// The packaged CLI accepts an absolute/relative file or a named profile under its XDG config directory.
export async function resolveBiliConfigFile(env, home, cwd = process.cwd()) {
    const directory = resolve(cwd, env.XDG_CONFIG_HOME || join(home, '.config'), 'billion-context');
    const reference = env.BILI_CONFIG_FILE;
    if (!reference) {
        return join(directory, 'billion-context.json');
    }
    const local = resolve(cwd, reference);
    const bare = !reference.includes('/') && !reference.includes('\\');
    if (bare && !(await statIfPresent(local))?.isFile()) {
        return join(directory, reference + '.json');
    }
    return local;
}

async function readBiliConfig(env, home) {
    const file = await resolveBiliConfigFile(env, home);
    const info = await statIfPresent(file);
    if (!info && !env.BILI_CONFIG_FILE) {
        return {};
    }
    if (!info?.isFile() || info.size > 1024 * 1024) {
        throw new Error('BILI_CONFIG_UNREADABLE');
    }
    const raw = await readFile(file, 'utf8');
    const source = raw.replace(/^\uFEFF/, '');
    const config = (globalThis.Bun?.JSONC ?? JSON).parse(source);
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('BILI_CONFIG_UNREADABLE');
    }
    return config;
}

export async function checkBiliAddress(origin, { env = process.env, home = homedir() } = {}) {
    let config;
    try {
        config = await readBiliConfig(env, home);
    } catch {
        throw new RouteError('proxy_config_unreadable');
    }

    try {
        const url = new URL(origin);
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
            || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
            throw new Error('BILI_ADDRESS_UNSUPPORTED');
        }
        const host = env.ACP_HOST ?? config.host ?? url.hostname;
        const port = env.ACP_PORT ?? env.PORT ?? config.port ?? url.port;
        if ((host !== '127.0.0.1' && host !== 'localhost') || !/^\d+$/.test(String(port))
            || Number(port) !== Number(url.port)) {
            throw new Error('BILI_ADDRESS_UNSUPPORTED');
        }
        return url;
    } catch {
        throw new RouteError('proxy_address_mismatch');
    }
}

export async function startBundledProxy(url, { env = process.env, resolveCli = resolveBiliCli, canStart } = {}) {
    let cli;
    try {
        cli = await resolveCli();
    } catch {
        throw new RouteError('proxy_dependency_missing');
    }
    if (canStart && !(await canStart())) {
        throw new RouteError('proxy_start_failed');
    }
    // This is a shared user proxy, independent of the launcher's watchdog and upgrade handoff.
    const environment = { ...env, BILI_STRICT_PORT: '1', BILI_ADVISORY_CHECK: '0', ACP_AUTO_RESTART_ON_UPDATE: '0' };
    for (const key of ['BILI_PARENT_PID', 'BILI_LAUNCH_TOKEN', 'BILI_LAUNCHER_LANE', 'BILI_UPGRADE_REPLACEMENT']) {
        delete environment[key];
    }
    const args = ['--no-env-file', cli, '--host', url.hostname, '--port', url.port, '--no-auto-update'];
    try {
        const child = spawn(process.execPath, args, {
            env: environment, detached: true, stdio: 'ignore', windowsHide: true,
        });
        await new Promise((accept, reject) => {
            child.once('error', reject);
            child.once('spawn', accept);
        });
        child.unref();
        return child;
    } catch {
        throw new RouteError('proxy_start_failed');
    }
}

export async function installProxyRecovery(port, { platform = process.platform } = {}) {
    if (platform !== 'win32' || port !== DESKTOP_PORT) {
        return;
    }

    const cli = await resolveBiliCli();
    const { dataDirectory } = resolvePluginDirectories();
    const recoveryDirectory = join(dataDirectory, 'CodexBiliMagpieRoute', 'proxy-recovery');
    const stagedConfig = join(recoveryDirectory, 'install-' + randomUUID() + '.json');
    const config = {
        bun: process.execPath,
        cli,
        workingDirectory: process.cwd(),
        environment: Object.fromEntries(pathVariables.map((name) => [name, process.env[name] || null])),
    };

    const powershell = join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
    );
    await mkdir(recoveryDirectory, { recursive: true, mode: 0o700 });
    try {
        await writeFile(stagedConfig, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
        await runInstaller(powershell, [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            runner,
            '-Mode',
            'Install',
            '-InstallConfig',
            stagedConfig,
        ], { windowsHide: true, timeout: 30_000 });
    } finally {
        await rm(stagedConfig, { force: true });
    }
}
