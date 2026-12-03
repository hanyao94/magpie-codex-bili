import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { registerProxyRecovery } from './index.mjs';
import { DESKTOP_PORT, resolveBiliCli } from './proxy-recovery.mjs';

const runProcess = promisify(execFile);
const runner = fileURLToPath(new URL('./proxy-windows.ps1', import.meta.url));
const recoveryModule = new URL('./proxy-recovery.mjs', import.meta.url).href;
const windowsTaskTestOptions = {
    skip: process.platform !== 'win32',
    timeout: 30_000,
};

async function testDirectory(context) {
    const directory = await mkdtemp(join(tmpdir(), 'magpie-proxy-recovery-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

test('恢复解析固定版本清单中的真实 bili 入口', async (context) => {
    const directory = await testDirectory(context);
    const packageDirectory = join(directory, 'billion-context');
    const manifest = join(packageDirectory, 'package.json');
    const cli = join(packageDirectory, 'dist', 'real-cli.js');
    const metadata = {
        name: 'billion-context',
        version: '0.1.218',
        main: './unused.js',
        bin: { bili: './dist/real-cli.js' },
    };

    await mkdir(dirname(cli), { recursive: true });
    await writeFile(cli, '');
    await writeFile(manifest, JSON.stringify(metadata));
    assert.equal(await resolveBiliCli(manifest), cli);

    await writeFile(manifest, JSON.stringify({ ...metadata, version: '0.1.219' }));
    await assert.rejects(resolveBiliCli(manifest), /BILI_CLI_INVALID/);

    await writeFile(join(directory, 'other.js'), '');
    await writeFile(manifest, JSON.stringify({ ...metadata, bin: { bili: '../other.js' } }));
    await assert.rejects(resolveBiliCli(manifest), /BILI_CLI_INVALID/);
});

test('非桌面端口和非 Windows 平台跳过代理任务', async (context) => {
    assert.equal(DESKTOP_PORT, 3488);
    const directory = await testDirectory(context);
    const check = [
        'const { installProxyRecovery } = await import(process.env.TEST_PROXY_RECOVERY_MODULE);',
        'await installProxyRecovery(3489, { platform: "win32" });',
        'await installProxyRecovery(3488, { platform: "darwin" });',
    ].join('\n');

    await runProcess(process.execPath, ['-e', check], {
        env: {
            ...process.env,
            LOCALAPPDATA: directory,
            SystemRoot: directory,
            TEST_PROXY_RECOVERY_MODULE: recoveryModule,
        },
        windowsHide: true,
        timeout: 10_000,
    });
    assert.deepEqual(await readdir(directory), []);
});

test('桌面登记失败后延迟重试，服务关闭后停止', async () => {
    const server = { listening: true };
    const attempts = [];
    const delays = [];

    await registerProxyRecovery(server, {
        async install(port) {
            attempts.push(port);
            throw new Error('fixture-install-failure');
        },
        async wait(milliseconds) {
            delays.push(milliseconds);
            if (delays.length === 3) {
                server.listening = false;
            }
        },
    });

    assert.deepEqual(attempts, [3488, 3488, 3488]);
    assert.deepEqual(delays, [1_000, 3_000, 10_000]);
});

test('桌面登记重试成功后结束', async () => {
    const server = { listening: true };
    const attempts = [];
    const delays = [];

    await registerProxyRecovery(server, {
        async install(port) {
            attempts.push(port);
            if (attempts.length === 1) {
                throw new Error('fixture-install-failure');
            }
        },
        async wait(milliseconds) {
            delays.push(milliseconds);
        },
    });

    assert.deepEqual(attempts, [3488, 3488]);
    assert.deepEqual(delays, [1_000]);
});

const taskHarness = String.raw`
param([string]$Runner, [string]$Payload)

$ErrorActionPreference = 'Stop'
Import-Module ScheduledTasks
$global:fixtureTask = $null
$global:fixtureTaskEvents = @()

function Get-ScheduledTask {
    [CmdletBinding()]
    param($TaskName, $TaskPath)

    $global:fixtureTaskEvents += "get:$TaskPath$TaskName"
    return $global:fixtureTask
}

function Register-ScheduledTask {
    param($TaskName, $TaskPath, $InputObject, [switch]$Force)

    if (!$Force) {
        throw 'Expected idempotent registration'
    }

    $global:fixtureTaskEvents += "register:$TaskPath$TaskName"
    $global:fixtureTask = $InputObject
}

function Start-ScheduledTask {
    param($TaskName, $TaskPath)
    $global:fixtureTaskEvents += "start:$TaskPath$TaskName"
}

function Disable-ScheduledTask {
    param([Parameter(ValueFromPipeline)]$InputObject)
    $global:fixtureTaskEvents += 'disable'
}

function Stop-ScheduledTask {
    param([Parameter(ValueFromPipeline)]$InputObject)
    $global:fixtureTaskEvents += 'stop'
}

function Unregister-ScheduledTask {
    param([Parameter(ValueFromPipeline)]$InputObject, [switch]$Confirm)
    $global:fixtureTaskEvents += 'remove'
    $global:fixtureTask = $null
}

$taskCommands = @(
    'Get-ScheduledTask', 'Register-ScheduledTask', 'Start-ScheduledTask',
    'Disable-ScheduledTask', 'Stop-ScheduledTask', 'Unregister-ScheduledTask'
)
foreach ($name in $taskCommands) {
    if ((Get-Command $name).ScriptBlock.File -ne $PSCommandPath) {
        throw "Fixture would access the task scheduler: $name"
    }
}

& $Runner -Mode Install -InstallConfig $Payload
if ($LASTEXITCODE -eq 1) {
    throw ('First fixture install failed: ' + $Error[0])
}

& $Runner -Mode Install -InstallConfig $Payload
if ($LASTEXITCODE -eq 1) {
    throw ('Repeated fixture install failed: ' + $Error[0])
}

$installed = $global:fixtureTask
$installedRunner = Join-Path (Split-Path -Parent $Payload) 'proxy-windows.ps1'
& $installedRunner -Mode Remove
if ($LASTEXITCODE -eq 1) {
    throw ('Fixture removal failed: ' + $Error[0])
}

function Resolve-Sid($Account) {
    if ($Account -match '^S-1-') {
        return $Account
    }

    return [Security.Principal.NTAccount]::new($Account).Translate([Security.Principal.SecurityIdentifier]).Value
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
[pscustomobject]@{
    task = "\CodexBiliMagpieRoute-8787-$sid"
    arguments = $installed.Actions[0].Arguments
    workingDirectory = $installed.Actions[0].WorkingDirectory
    account = (Resolve-Sid $installed.Principal.UserId)
    logonType = $installed.Principal.LogonType.ToString()
    runLevel = $installed.Principal.RunLevel.ToString()
    triggerUser = (Resolve-Sid $installed.Triggers[0].UserId)
    triggerClass = $installed.Triggers[0].CimClass.CimClassName
    policy = $installed.Settings.MultipleInstances.ToString()
    limit = $installed.Settings.ExecutionTimeLimit
    events = $global:fixtureTaskEvents
    removed = ($null -eq $global:fixtureTask)
} | ConvertTo-Json -Compress
`;

async function runHarness(directory, script, ...args) {
    const harness = join(directory, 'harness.ps1');
    await writeFile(harness, script);
    const powershell = join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
    );
    const { stdout } = await runProcess(powershell, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', harness, runner, ...args,
    ], { windowsHide: true, timeout: 25_000 });
    return JSON.parse(stdout);
}

test('Windows 恢复任务可重复登记和按当前用户移除', windowsTaskTestOptions, async (context) => {
    const directory = await testDirectory(context);
    const payload = join(directory, 'install.json');
    const config = '{"fixture":true}';
    await writeFile(payload, config);

    const result = await runHarness(directory, taskHarness, payload);
    assert.match(result.task, /^\\CodexBiliMagpieRoute-8787-S-1-/);
    assert.match(result.arguments, / -Mode Run$/);
    assert.ok(result.arguments.includes('"' + join(directory, 'proxy-windows.ps1') + '"'));
    assert.equal(result.workingDirectory, directory);
    assert.ok(result.task.endsWith(result.account));
    assert.equal(result.account, result.triggerUser);
    assert.equal(result.logonType, 'Interactive');
    assert.equal(result.runLevel, 'Limited');
    assert.equal(result.triggerClass, 'MSFT_TaskLogonTrigger');
    assert.equal(result.policy, 'IgnoreNew');
    assert.equal(result.limit, 'PT0S');
    assert.equal(result.removed, true);
    assert.deepEqual(result.events, [
        'get:' + result.task,
        'register:' + result.task,
        'start:' + result.task,
        'get:' + result.task,
        'register:' + result.task,
        'start:' + result.task,
        'get:' + result.task,
        'disable',
        'stop',
        'remove',
    ]);
    assert.equal(await readFile(join(directory, 'proxy-runtime.json'), 'utf8'), config);
});

const workerHarness = String.raw`
param([string]$Runner, [string]$ConfigPath, [string]$ReplacementConfig)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$tokens = $null
$parserErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($Runner, [ref]$tokens, [ref]$parserErrors)
if ($parserErrors.Count) {
    throw $parserErrors[0].Message
}

# Execute the production worker functions inside this fixture without registering a task.
$functions = $ast.FindAll({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -in @('Get-BunExecutable', 'Read-ProxyConfiguration', 'Invoke-ProxyRecovery')
}, $false)
foreach ($definition in $functions) {
    . ([scriptblock]::Create($definition.Extent.Text))
}

$script:checks = 0
$script:events = @()
$script:launches = @()
$env:BILI_PARENT_PID = '8888'
$env:BILI_LAUNCH_TOKEN = 'test-token'
$env:BILI_LAUNCHER_LANE = 'test-lane'

function Test-ProxyPortFree {
    $script:checks += 1
    return $script:checks -gt 1
}

function Start-Process {
    param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, [switch]$PassThru)

    $script:launches += [pscustomobject]@{
        check = $script:checks
        bun = $FilePath
        arguments = $ArgumentList
        workingDirectory = $WorkingDirectory
        log = $env:ACP_LOG_FILE
        strictPort = $env:BILI_STRICT_PORT
        detached = (!$env:BILI_PARENT_PID -and !$env:BILI_LAUNCH_TOKEN -and !$env:BILI_LAUNCHER_LANE)
    }
    $process = [pscustomobject]@{ Id = 9000 + $script:checks; ExitCode = 7 }
    Add-Member -InputObject $process -MemberType ScriptMethod -Name WaitForExit -Value {}
    Add-Member -InputObject $process -MemberType ScriptMethod -Name Dispose -Value {}
    return $process
}

function Write-RecoveryEvent($Event) {
    $script:events += $Event
}

function Start-Sleep($Seconds) {
    if ($Seconds -le 0) {
        throw 'Expected a delay between checks'
    }

    if ($script:checks -eq 2) {
        [IO.File]::Replace($ReplacementConfig, $ConfigPath, [NullString]::Value)
    }

    if ($script:checks -eq 3) {
        throw 'FixtureComplete'
    }
}

try {
    Invoke-ProxyRecovery
} catch {
    if ($_.Exception.Message -ne 'FixtureComplete') {
        throw
    }
}

[pscustomobject]@{ launches = $script:launches; events = $script:events } | ConvertTo-Json -Compress
`;

test('Windows 等待占用端口并在代理退出后用当前 Bun 重试', windowsTaskTestOptions, async (context) => {
    const directory = await testDirectory(context);
    const cache = join(directory, 'magpie', 'bun');
    const bun = join(cache, '1.4.5', 'magpie-bun.exe');
    const cli = join(directory, '代理 CLI.js');
    const log = join(directory, '代理日志.log');
    const nextLog = join(directory, '更新后的代理日志.log');
    const configPath = join(directory, 'proxy-runtime.json');
    const replacementConfig = join(directory, 'proxy-runtime.next.json');
    const config = {
        bun: join(cache, '1.4.4', 'magpie-bun.exe'),
        cli,
        workingDirectory: directory,
        environment: { ACP_LOG_FILE: log },
    };

    await mkdir(dirname(bun), { recursive: true });
    await writeFile(bun, '');
    await writeFile(cli, '');
    await writeFile(join(cache, 'state.json'), '{"current":"1.4.5"}');
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(replacementConfig, JSON.stringify({
        ...config,
        environment: { ACP_LOG_FILE: nextLog },
    }));

    const result = await runHarness(directory, workerHarness, configPath, replacementConfig);
    assert.equal(result.launches.length, 2);
    for (const [index, launch] of result.launches.entries()) {
        assert.equal(launch.check, index + 2);
        assert.equal(launch.bun, bun);
        assert.equal(launch.arguments, '--no-env-file "' + cli + '" --host 127.0.0.1 --port 8787 --no-auto-update');
        assert.equal(launch.workingDirectory, directory);
        assert.equal(launch.log, index === 0 ? log : nextLog);
        assert.equal(launch.strictPort, '1');
        assert.equal(launch.detached, true);
    }

    assert.deepEqual(result.events, [
        'proxy-started pid=9002',
        'proxy-exited code=7',
        'proxy-started pid=9003',
        'proxy-exited code=7',
    ]);
});
