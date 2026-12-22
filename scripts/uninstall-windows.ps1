param([string]$TaskName = "OmoDiscordBridge")

$ErrorActionPreference = "Stop"
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "Removed $TaskName. Repository, configuration, tokens, and OMO sessions were not deleted."
