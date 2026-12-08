$ErrorActionPreference = 'Stop'

$TaskName = 'AgentWorkbenchAgyRunner'
$VbsPath  = 'C:\Claude\agent-workbench\scripts\run-agy-runner-hidden.vbs'
$User     = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path $VbsPath)) {
  throw "Missing launcher script: $VbsPath"
}

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$VbsPath`"" -WorkingDirectory 'C:\Claude\agent-workbench'
$trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddSeconds(20)) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1)
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Write-Output "Registered Scheduled Task: $TaskName (Session 1 Interactive, user=$User, 1-min safety poll + on-demand trigger)"
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State | Format-Table -AutoSize
