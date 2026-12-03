param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Install', 'Run', 'Remove')]
    [string]$Mode,

    [string]$InstallConfig
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$taskName = "CodexBiliMagpieRoute-8787-$userSid"
$taskPath = '\'
$taskDescription = 'CodexBiliMagpieRoute: billion-context recovery on port 8787'
$recoveryDirectory = $PSScriptRoot
if ($Mode -eq 'Install') {
    $recoveryDirectory = Split-Path -LiteralPath $InstallConfig
}

$runnerPath = Join-Path $recoveryDirectory 'proxy-windows.ps1'
$configPath = Join-Path $recoveryDirectory 'proxy-runtime.json'
$logPath = Join-Path $recoveryDirectory 'proxy-recovery.log'

function Write-RecoveryEvent([string]$Event) {
    $message = '{0:o} {1}' -f [DateTimeOffset]::UtcNow, $Event
    try {
        Add-Content -LiteralPath $logPath -Value $message -Encoding UTF8
    } catch {
        [Console]::Error.WriteLine('WINDOWS_PROXY_RECOVERY_LOG_FAILED')
    }
}

function Get-OwnedTask {
    $task = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue
    if ($task -and $task.Description -ne $taskDescription) {
        throw 'WINDOWS_PROXY_TASK_NAME_CONFLICT'
    }

    return $task
}

function Publish-RecoveryFile([string]$Source, [string]$Destination) {
    $stagingFile = Join-Path $recoveryDirectory ([guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::Copy($Source, $stagingFile)
        if ([IO.File]::Exists($Destination)) {
            [IO.File]::Replace($stagingFile, $Destination, [NullString]::Value)
        } else {
            [IO.File]::Move($stagingFile, $Destination)
        }
    } finally {
        [IO.File]::Delete($stagingFile)
    }
}

function Install-RecoveryTask {
    Get-OwnedTask | Out-Null
    Publish-RecoveryFile $PSCommandPath $runnerPath
    Publish-RecoveryFile $InstallConfig $configPath

    $powershell = Join-Path $PSHOME 'powershell.exe'
    $arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' +
        $runnerPath + '" -Mode Run'
    $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments -WorkingDirectory $recoveryDirectory
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $userSid
    $principal = New-ScheduledTaskPrincipal -UserId $userSid -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 3 -RestartInterval ([TimeSpan]::FromMinutes(1))
    $definition = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
        -Description $taskDescription
    Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -InputObject $definition -Force | Out-Null
    Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath
    Write-RecoveryEvent 'task-start-requested'
}

function Remove-RecoveryTask {
    $task = Get-OwnedTask
    if ($task) {
        $task | Disable-ScheduledTask | Out-Null
        $task | Stop-ScheduledTask
        $task | Unregister-ScheduledTask -Confirm:$false
        Write-RecoveryEvent 'task-removed'
    }
}

function Invoke-TaskUpdate([scriptblock]$Action) {
    $mutex = [Threading.Mutex]::new($false, "Global\$taskName-Install")
    $acquired = $false
    try {
        try {
            $acquired = $mutex.WaitOne([TimeSpan]::FromSeconds(10))
        } catch [Threading.AbandonedMutexException] {
            $acquired = $true
        }

        if (!$acquired) {
            throw 'WINDOWS_PROXY_TASK_BUSY'
        }

        & $Action
    } finally {
        if ($acquired) {
            $mutex.ReleaseMutex()
        }

        $mutex.Dispose()
    }
}

function Get-BunExecutable([string]$InstalledBun) {
    if ([IO.File]::Exists($InstalledBun)) {
        return $InstalledBun
    }

    $versionDirectory = Split-Path -Path $InstalledBun -Parent
    $cacheDirectory = Split-Path -Path $versionDirectory -Parent
    $isMagpieBun = (Split-Path -Leaf $InstalledBun) -eq 'magpie-bun.exe'
    $isMagpieCache = (Split-Path -Leaf $cacheDirectory) -eq 'bun' -and
        (Split-Path -Leaf (Split-Path -Parent $cacheDirectory)) -eq 'magpie'
    if (!$isMagpieBun -or !$isMagpieCache) {
        throw 'MAGPIE_BUN_UNAVAILABLE'
    }

    $cacheState = Get-Content -LiteralPath (Join-Path $cacheDirectory 'state.json') -Raw -Encoding UTF8 |
        ConvertFrom-Json
    if ($cacheState.current -notmatch '^\d+\.\d+\.\d+(-[A-Za-z0-9.-]+)?$') {
        throw 'MAGPIE_BUN_UNAVAILABLE'
    }

    $currentBun = Join-Path (Join-Path $cacheDirectory $cacheState.current) 'magpie-bun.exe'
    if (![IO.File]::Exists($currentBun)) {
        throw 'MAGPIE_BUN_UNAVAILABLE'
    }

    return $currentBun
}

function Test-ProxyPortFree {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 8787)
    try {
        $listener.ExclusiveAddressUse = $true
        $listener.Start()
        return $true
    } catch [Net.Sockets.SocketException] {
        return $false
    } finally {
        $listener.Stop()
    }
}

function Read-ProxyConfiguration {
    # Allow a concurrent installer to replace the file while this handle finishes reading.
    $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
    $file = [IO.File]::Open($configPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
    $reader = [IO.StreamReader]::new($file, [Text.Encoding]::UTF8)
    try {
        return $reader.ReadToEnd() | ConvertFrom-Json
    } finally {
        $reader.Dispose()
    }
}

function Invoke-ProxyRecovery {
    foreach ($name in @('BILI_PARENT_PID', 'BILI_LAUNCH_TOKEN', 'BILI_LAUNCHER_LANE')) {
        Remove-Item -LiteralPath "Env:\$name" -ErrorAction SilentlyContinue
    }

    $env:BILI_STRICT_PORT = '1'
    $env:BILI_ADVISORY_CHECK = '0'
    $env:ACP_AUTO_RESTART_ON_UPDATE = '0'
    $lastFailure = $false

    while ($true) {
        if (Test-ProxyPortFree) {
            try {
                # Read the current entry after every exit so Bun and path updates take effect.
                $config = Read-ProxyConfiguration
                $bun = Get-BunExecutable $config.bun
                if (![IO.File]::Exists($config.cli)) {
                    throw 'BILI_CLI_UNAVAILABLE'
                }

                foreach ($variable in $config.environment.PSObject.Properties) {
                    [Environment]::SetEnvironmentVariable($variable.Name, $variable.Value, 'Process')
                }

                $workingDirectory = $config.workingDirectory
                if (![IO.Directory]::Exists($workingDirectory)) {
                    $workingDirectory = [Environment]::GetFolderPath('UserProfile')
                }

                # Strict port mode handles a listener that appears after the bind probe.
                $arguments = '--no-env-file "' + $config.cli + '" --host 127.0.0.1 --port 8787 --no-auto-update'
                $proxy = Start-Process -FilePath $bun -ArgumentList $arguments -WorkingDirectory $workingDirectory `
                    -WindowStyle Hidden -PassThru
                try {
                    Write-RecoveryEvent ("proxy-started pid={0}" -f $proxy.Id)
                    $proxy.WaitForExit()
                    Write-RecoveryEvent ("proxy-exited code={0}" -f $proxy.ExitCode)
                } finally {
                    $proxy.Dispose()
                }

                $lastFailure = $false
            } catch {
                if (!$lastFailure) {
                    Write-RecoveryEvent 'proxy-start-failed'
                    $lastFailure = $true
                }
            }
        }

        Start-Sleep -Seconds 2
    }
}

try {
    switch ($Mode) {
        'Install' {
            Invoke-TaskUpdate { Install-RecoveryTask }
        }
        'Run' {
            Invoke-ProxyRecovery
        }
        'Remove' {
            Invoke-TaskUpdate { Remove-RecoveryTask }
        }
    }
} catch {
    Write-RecoveryEvent ("task-{0}-failed" -f $Mode.ToLowerInvariant())
    exit 1
}
