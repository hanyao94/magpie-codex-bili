import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolvePluginDirectories } from './plugin-paths.mjs';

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
