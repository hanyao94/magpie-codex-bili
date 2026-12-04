import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RouteError } from './route-config.mjs';
import { resolvePluginDirectories } from './plugin-paths.mjs';
import { resolveBiliConfigFile } from './proxy-recovery.mjs';

const run = promisify(execFile);
const label = 'org.magpie.codex-bili-route';
const entry = fileURLToPath(new URL('./route-daemon.mjs', import.meta.url));
const escapeXml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const environmentKeys = ['CODEX_HOME', 'MAGPIE_CODEX_BILI_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
    'MAGPIE_HOME', 'BILI_CONFIG_FILE', 'BILI_SESSIONS_DIR', 'ACP_LOG_FILE', 'ACP_HOST', 'ACP_PORT', 'PORT'];

export async function setRouteLogin(enabled, { platform = process.platform, home = homedir(),
    invoke = run, env = process.env, cwd = process.cwd() } = {}) {
    try {
        const variables = Object.fromEntries(environmentKeys.filter((key) => env[key]).map((key) => [key, env[key]]));
        if (enabled && env.BILI_CONFIG_FILE) {
            // The scheduler may start in System32 or /, where a bare name can select a different file.
            variables.BILI_CONFIG_FILE = await resolveBiliConfigFile(env, home, cwd);
        }
        if (platform === 'win32') {
            const runner = fileURLToPath(new URL('./route-login.ps1', import.meta.url));
            const shell = join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
            const { dataDirectory } = resolvePluginDirectories({ platform, env, home });
            const folder = join(dataDirectory, 'CodexBiliMagpieRoute');
            const environmentFile = join(folder, 'route-login.json');
            const modes = new Map([['start', 'Start'], [true, 'Install'], [false, 'Remove']]);
            const mode = modes.get(enabled);
            if (enabled) {
                await mkdir(folder, { mode: 0o700, recursive: true });
                const temporary = environmentFile + '.' + randomUUID() + '.tmp';
                try {
                    await writeFile(temporary, JSON.stringify(variables), { flag: 'wx', mode: 0o600 });
                    await rename(temporary, environmentFile);
                } finally {
                    await rm(temporary, { force: true });
                }
            }
            const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner,
                '-Mode', mode, '-Runtime', process.execPath, '-Entry', entry, '-EnvironmentFile', environmentFile];
            await invoke(shell, args, { windowsHide: true, timeout: 20_000 });
            return;
        }
        if (platform !== 'darwin') {
            throw new Error();
        }
        const directory = join(home, 'Library', 'LaunchAgents');
        const file = join(directory, label + '.plist');
        const old = await readFile(file, 'utf8').catch((error) => {
            if (error.code === 'ENOENT') {
                return '';
            }
            throw error;
        });
        if (old && !old.includes('<key>Label</key><string>' + label + '</string>')) {
            throw new Error();
        }
        if (!enabled) {
            if (old) {
                // Removing the login record leaves the panel's current owner available for the rollback acknowledgement.
                await rm(file);
            }
            return;
        }
        const plistEnvironment = Object.entries(variables).map(([key, value]) =>
            '<key>' + key + '</key><string>' + escapeXml(value) + '</string>').join('');
        const runner = fileURLToPath(new URL('./route-login.sh', import.meta.url));
        const args = ['/bin/sh', runner, process.execPath, entry].map((arg) =>
            '<string>' + escapeXml(arg) + '</string>').join('');
        const plist = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>'
            + '<key>Label</key><string>' + label + '</string><key>ProgramArguments</key><array>' + args + '</array>'
            + '<key>RunAtLoad</key><true/><key>EnvironmentVariables</key><dict>' + plistEnvironment + '</dict>'
            + '</dict></plist>\n';
        if (old !== plist) {
            await mkdir(directory, { recursive: true });
            const staged = file + '.' + randomUUID() + '.tmp';
            try {
                await writeFile(staged, plist, { mode: 0o600, flag: 'wx' });
                await rename(staged, file);
            } finally {
                await rm(staged, { force: true });
            }
        }
        // launchd reads user LaunchAgents at the next GUI login. The current owner is already serving.
    } catch {
        throw new RouteError('route_login_unavailable');
    }
}
