param(
  [string]$ConfigPath = (Join-Path (Split-Path $PSScriptRoot -Parent) ".env"),
  [string]$TaskName = "OmoDiscordBridge"
)

$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Split-Path $PSScriptRoot -Parent)).Path
$Config = (Resolve-Path $ConfigPath).Path
$Bun = (Get-Command bun -ErrorAction Stop).Source
$null = Get-Command omo -ErrorAction Stop

Push-Location $Root
try {
  & $Bun install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw "bun install failed" }
  & $Bun run typecheck
  if ($LASTEXITCODE -ne 0) { throw "bun run typecheck failed" }
  & $Bun test
  if ($LASTEXITCODE -ne 0) { throw "bun test failed" }
  & $Bun run check
  if ($LASTEXITCODE -ne 0) { throw "bun run check failed" }
} finally {
  Pop-Location
}

$StateDir = Join-Path $env:LOCALAPPDATA "omo-discord-bridge"
New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
$Launcher = Join-Path $StateDir "run.cmd"
$Log = Join-Path $StateDir "bridge.log"

@"
@echo off
cd /d "$Root"
"$Bun" --env-file="$Config" "$Root\src\bridge.ts" >> "$Log" 2>&1
"@ | Set-Content -Encoding ASCII $Launcher

$Action = New-ScheduledTaskAction `
  -Execute $env:ComSpec `
  -Argument "/d /c `"$Launcher`"" `
  -WorkingDirectory $Root
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 20 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $Action `
  -Trigger $Trigger `
  -Settings $Settings `
  -Description "Discord to OMO bridge for the current user" `
  -Force | Out-Host

Start-ScheduledTask -TaskName $TaskName

Write-Host "Installed $TaskName. Log: $Log"
