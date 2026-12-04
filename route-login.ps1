param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Start', 'Install', 'Remove', 'Run')]
    [string]$Mode,
    [string]$Runtime,
    [string]$Entry,
    [string]$EnvironmentFile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = "CodexBiliMagpieRoute-3489-$sid"
$description = 'CodexBiliMagpieRoute: independent Codex loopback router on port 3489'

function Get-RouteRuntime([string]$Installed) {
    $versionDir = Split-Path -LiteralPath $Installed
    $bunRoot = Split-Path -LiteralPath $versionDir
    if ((Split-Path -Leaf $Installed) -eq 'magpie-bun.exe' -and (Split-Path -Leaf $bunRoot) -eq 'bun') {
        $stateFile = Join-Path $bunRoot 'state.json'
        if (Test-Path -LiteralPath $stateFile -PathType Leaf) {
            $state = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $property = $state.PSObject.Properties['current']
            if ($property -and $property.Value -match '^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$') {
                $current = Join-Path (Join-Path $bunRoot $property.Value) 'magpie-bun.exe'
                if (Test-Path -LiteralPath $current -PathType Leaf) {
                    return $current
                }
            }
        }
    }
    return $Installed
}

if ($Mode -eq 'Run') {
    $saved = Get-Content -LiteralPath $EnvironmentFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $allowed = @('CODEX_HOME', 'MAGPIE_CODEX_BILI_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
        'XDG_STATE_HOME', 'MAGPIE_HOME', 'BILI_CONFIG_FILE', 'BILI_SESSIONS_DIR', 'ACP_LOG_FILE', 'ACP_HOST', 'ACP_PORT', 'PORT')
    foreach ($key in $allowed) {
        $property = $saved.PSObject.Properties[$key]
        if ($property) {
            $value = $property.Value
            # New registrations store absolute paths. A legacy bare profile still belongs in Bili's config directory.
            if ($key -eq 'BILI_CONFIG_FILE' -and $value -and $value -notmatch '[\\/]') {
                $configHome = $env:XDG_CONFIG_HOME
                if (!$configHome) {
                    $configHome = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.config'
                }
                $value = Join-Path (Join-Path $configHome 'billion-context') ($value + '.json')
            }
            [Environment]::SetEnvironmentVariable($key, $value, 'Process')
        }
    }
    $executable = Get-RouteRuntime $Runtime
    $process = Start-Process -FilePath $executable -ArgumentList @('--no-env-file', ('"' + $Entry + '"')) -WindowStyle Hidden -PassThru
    try {
        $process.WaitForExit()
        exit $process.ExitCode
    } finally {
        $process.Dispose()
    }
}

$task = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
if ($task -and $task.Description -ne $description) {
    throw 'ROUTE_LOGIN_TASK_NAME_CONFLICT'
}
if ($Mode -eq 'Remove') {
    if ($task) {
        $task | Unregister-ScheduledTask -Confirm:$false
    }
    exit 0
}

if (!(Test-Path -LiteralPath (Get-RouteRuntime $Runtime) -PathType Leaf) -or !(Test-Path -LiteralPath $Entry -PathType Leaf)) {
    throw 'ROUTE_LOGIN_ENTRY_MISSING'
}
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' +
    $PSCommandPath + '" -Mode Run -Runtime "' + $Runtime + '" -Entry "' + $Entry + '" -EnvironmentFile "' + $EnvironmentFile + '"'
if ($Mode -eq 'Start' -and $task -and $task.Actions[0].Arguments -eq $arguments) {
    if ($task.State -ne 'Running') {
        Start-ScheduledTask -TaskPath '\' -TaskName $name
    }
    exit 0
}
$action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument $arguments
$principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$definitionArgs = @{ Action = $action; Principal = $principal; Settings = $settings; Description = $description }
if ($Mode -eq 'Install' -or ($task -and @($task.Triggers | Where-Object { $_ }).Count -gt 0)) {
    $definitionArgs.Trigger = New-ScheduledTaskTrigger -AtLogOn -User $sid
}
$definition = New-ScheduledTask @definitionArgs
Register-ScheduledTask -TaskPath '\' -TaskName $name -InputObject $definition -Force | Out-Null
if ($Mode -eq 'Start') {
    Start-ScheduledTask -TaskPath '\' -TaskName $name
}
