import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { identifyOwner, notifyOwner } from './daemon-owner.mjs';
import { setRouteLogin } from './route-login.mjs';

const run = promisify(execFile);

test('login registration scopes the environment and macOS uses an upgrade-aware per-user LaunchAgent', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'codex-router-login-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const env = { CODEX_HOME: root, LOCALAPPDATA: root, ACP_HOST: '127.0.0.1', ACP_PORT: '19008', PORT: '19009',
        TEST_UNKNOWN_PRIVATE_VALUE: 'fixture-only' };
    let invoked;
    await setRouteLogin('start', { platform: 'win32', env, home: root, invoke: async (shell, args) => {
        invoked = { shell, args };
    } });
    const args = invoked.args;
    assert.equal(args[args.indexOf('-Mode') + 1], 'Start');
    const saved = JSON.parse(await readFile(args[args.indexOf('-EnvironmentFile') + 1], 'utf8'));
    assert.deepEqual(saved, { CODEX_HOME: root, ACP_HOST: '127.0.0.1', ACP_PORT: '19008', PORT: '19009' });

    await setRouteLogin(true, { platform: 'darwin', home: root, env });
    const file = join(root, 'Library', 'LaunchAgents', 'org.magpie.codex-bili-route.plist');
    const plist = await readFile(file, 'utf8');
    assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
    assert.match(plist, /route-login\.sh/);
    assert.doesNotMatch(plist, /fixture-only/);
    assert.match(plist, /<key>ACP_PORT<\/key><string>19008<\/string>/);
    await setRouteLogin(false, { platform: 'darwin', home: root, env });
    await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('login preserves the selected relative config or XDG profile if the working directory changes', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'codex-router-profile-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, 'registration');
    const directory = join(root, 'xdg', 'billion-context');
    await mkdir(join(cwd, 'settings'), { recursive: true });
    await mkdir(directory, { recursive: true });
    const bare = join(cwd, 'local');
    const selected = join(cwd, 'settings', 'bili.json');
    const profile = join(directory, 'profile.json');
    for (const file of [bare, selected, profile]) {
        await writeFile(file, '{}');
    }
    for (const [reference, expected] of [['local', bare], ['settings/bili.json', selected], ['profile', profile]]) {
        const env = {
            CODEX_HOME: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: join(root, 'xdg'), BILI_CONFIG_FILE: reference,
        };
        let file;
        await setRouteLogin(true, { platform: 'win32', env, cwd, home: root, invoke: async (_shell, args) => {
            file = args[args.indexOf('-EnvironmentFile') + 1];
        } });
        assert.equal(JSON.parse(await readFile(file, 'utf8')).BILI_CONFIG_FILE, expected);
        await setRouteLogin(true, { platform: 'darwin', home: root, env, cwd });
        const plist = await readFile(join(root, 'Library', 'LaunchAgents', 'org.magpie.codex-bili-route.plist'), 'utf8');
        assert.ok(plist.includes('<key>BILI_CONFIG_FILE</key><string>' + expected + '</string>'));
    }
});

test('the real Windows scheduler starts and upgrades a uniquely named current-user test task', {
    skip: process.platform !== 'win32' || process.env.MAGPIE_VERIFY_TEMP_TASK !== '1',
    timeout: 160_000,
}, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'codex-router-user-task-'));
    const packageEntry = new URL('./route-daemon.mjs', import.meta.url).href;
    const script = join(root, 'route-login.ps1');
    const entry = join(root, 'probe.mjs');
    const environmentFile = join(root, 'route-login.json');
    const ready = join(root, 'ready.json');
    const name = 'CodexBiliRoute-Isolated-' + randomUUID();
    const source = await readFile(new URL('./route-login.ps1', import.meta.url), 'utf8');
    const declaration = '$name = "CodexBiliMagpieRoute-3489-$sid"';
    assert.equal(source.split(declaration).length, 2);
    await writeFile(script, source.replace(declaration, '$name = "' + name + '"'));
    const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const psOptions = { windowsHide: true, timeout: 24_000, encoding: 'utf8' };
    const execute = (mode, runtime = process.execPath) => run(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy',
        'Bypass', '-File', script, '-Mode', mode, '-Runtime', runtime, '-Entry', entry, '-EnvironmentFile', environmentFile],
    psOptions);
    const info = async () => {
        const result = await run(ps, ['-NoProfile', '-NonInteractive', '-Command',
            "$t=Get-ScheduledTask -TaskName '" + name + "' -ErrorAction Stop; [pscustomobject]@{triggers=@($t.Triggers|Where-Object{$_}).Count; level=[string]$t.Principal.RunLevel; admin=([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)} | ConvertTo-Json -Compress"],
        psOptions);
        return JSON.parse(result.stdout);
    };
    const key = Buffer.alloc(32, 95);
    let current;
    t.after(async () => {
        if (current) {
            const owner = await identifyOwner(current.panel, key);
            if (owner) {
                await notifyOwner(current.panel, key, owner.instance, 'retire');
            }
        }
        await execute('Remove');
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const env = { CODEX_HOME: root, MAGPIE_CODEX_BILI_DIR: join(root, 'gateway'),
        XDG_CONFIG_HOME: join(root, 'xdg'), BILI_CONFIG_FILE: 'legacy-profile' };
    const biliDirectory = join(env.XDG_CONFIG_HOME, 'billion-context');
    await mkdir(biliDirectory, { recursive: true });
    const profile = join(biliDirectory, 'legacy-profile.json');
    await writeFile(profile, '{}');
    await writeFile(environmentFile, JSON.stringify(env));
    await writeFile(join(root, 'config.toml'), 'openai_base_url="http://127.0.0.1:3425/backend-api/codex"\n'
        + '[model_providers.magpie]\nbase_url="http://127.0.0.1:3425/v1"\n');
    const probe = [
        "import { writeFile } from 'node:fs/promises';",
        "import { join } from 'node:path';",
        "import { startIndependentDaemon } from " + JSON.stringify(packageEntry) + ";",
        "const root = process.env.CODEX_HOME;",
        "const d = await startIndependentDaemon({port:0,routePort:0,home:root,env:{...process.env,LOCALAPPDATA:root},",
        "pageSecret:Buffer.alloc(32,95),nativeDirectory:join(root,'ui'),optionsFile:null,",
        "fetcher:async()=>new Response(null,{status:404}),health:async()=>({magpie:true,billionContext:false,fullPath:false}),",
        "bili:{threshold:async()=>({}),savings:async()=>({})}});",
        "await writeFile(join(root,'ready.json'),JSON.stringify({panel:d.server.address().port,data:d.router.port,",
        "config:process.env.BILI_CONFIG_FILE}));",
    ];
    await writeFile(entry, probe.join('\n'));
    async function readReady() {
        for (let index = 0; index < 140; index++) {
            try {
                return JSON.parse(await readFile(ready, 'utf8'));
            } catch {
                await wait(100);
            }
        }
        throw new Error('Scheduled fixture did not publish both listeners');
    }
    await execute('Start');
    current = await readReady();
    assert.equal(current.config, profile);
    const first = await identifyOwner(current.panel, key);
    assert.equal(first?.version, '0.1.26');
    const firstInfo = await info();
    assert.equal(firstInfo.triggers, 0);
    assert.match(firstInfo.level, /Limited|LeastPrivilege/);
    await execute('Install');
    assert.equal((await info()).triggers, 1);
    await notifyOwner(current.panel, key, first.instance, 'retire');
    for (let index = 0; index < 40 && await identifyOwner(current.panel, key); index++) {
        await wait(100);
    }
    await rm(ready);
    current = null;
    // The original Bun path no longer exists. Only the current version in Magpie's sibling state is eligible.
    const managed = join(root, 'magpie', 'bun');
    const currentDir = join(managed, '1.4.4');
    await mkdir(currentDir, { recursive: true });
    const { copyFile } = await import('node:fs/promises');
    await copyFile(process.execPath, join(currentDir, 'magpie-bun.exe'));
    await writeFile(join(managed, 'state.json'), '{"current":"1.4.4"}');
    await execute('Start', join(managed, '1.3.0', 'magpie-bun.exe'));
    current = await readReady();
    assert.ok(await identifyOwner(current.panel, key));
    assert.equal((await info()).triggers, 1);
    console.log('isolated Windows current-user task: elevated=' + firstInfo.admin + ', triggers=0→1→1, cold starts=2');
});
