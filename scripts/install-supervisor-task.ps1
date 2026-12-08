$ErrorActionPreference = 'Stop'

$TaskName = 'AgentWorkbenchSupervisor'
$VbsPath  = 'C:\Claude\agent-workbench\scripts\run-supervisor-hidden.vbs'
$User     = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path $VbsPath)) {
  throw "Missing launcher script: $VbsPath"
}

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$VbsPath`"" -WorkingDirectory 'C:\Claude\agent-workbench'
$trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddSeconds(15)) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Write-Output "Registered Scheduled Task: $TaskName (every 1 minute, user=$User, Session 1 Interactive)"
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State | Format-Table -AutoSize
