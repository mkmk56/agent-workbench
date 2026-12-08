[CmdletBinding()]
param(
  [string]$QueueRoot = 'C:\Claude\agent-workbench\data\agy-queue'
)

$ErrorActionPreference = 'Stop'

$RepoRoot   = 'C:\Claude\agent-workbench'
$LogFile    = Join-Path $RepoRoot 'logs\agy-runner.log'
$PendingDir = Join-Path $QueueRoot 'pending'
$RunningDir = Join-Path $QueueRoot 'running'
$ResultsDir = Join-Path $QueueRoot 'results'
$CancelDir  = Join-Path $QueueRoot 'cancel'
$LockFile   = Join-Path $QueueRoot 'runner.lock'

foreach ($d in @($QueueRoot, $PendingDir, $RunningDir, $ResultsDir, $CancelDir, (Split-Path $LogFile -Parent))) {
  if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
}

function Write-RunnerLog {
  param([string]$Message)
  $ts = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
  Add-Content -Path $LogFile -Value "[$ts] [S$((Get-Process -Id $PID).SessionId)] $Message" -Encoding UTF8
}

function Resolve-AgyExe {
  if ($env:WORKBENCH_AGY_ENTRY -and (Test-Path $env:WORKBENCH_AGY_ENTRY)) { return $env:WORKBENCH_AGY_ENTRY }
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'),
    (Join-Path $env:USERPROFILE 'AppData\Local\agy\bin\agy.exe')
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  $cmd = Get-Command 'agy' -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

# Single-instance lock (aligned with agyParallel=1).
if (Test-Path $LockFile) {
  $lockRaw = (Get-Content $LockFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  $lockPid = 0
  if ([int]::TryParse($lockRaw, [ref]$lockPid) -and (Get-Process -Id $lockPid -ErrorAction SilentlyContinue)) {
    exit 0
  }
  Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
}
Set-Content -Path $LockFile -Value $PID -Encoding ASCII

try {
  $sessionId = (Get-Process -Id $PID).SessionId
  $agyExe = Resolve-AgyExe

  while ($true) {
    $jobs = Get-ChildItem -Path $PendingDir -Filter '*.json' -ErrorAction SilentlyContinue | Sort-Object CreationTime
    if (-not $jobs -or $jobs.Count -eq 0) { break }

    foreach ($jobFile in $jobs) {
      $taskId = [System.IO.Path]::GetFileNameWithoutExtension($jobFile.Name)
      $runningPath = Join-Path $RunningDir $jobFile.Name
      $resultTmp   = Join-Path $ResultsDir "$taskId.json.tmp"
      $resultPath  = Join-Path $ResultsDir "$taskId.json"
      $cancelFlag  = Join-Path $CancelDir "$taskId.flag"
      $stdoutFile  = Join-Path $RunningDir "$taskId.stdout.txt"
      $stderrFile  = Join-Path $RunningDir "$taskId.stderr.txt"

      try {
        Move-Item -Path $jobFile.FullName -Destination $runningPath -Force
      } catch {
        continue
      }

      $startedAt = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
      $job = Get-Content -Path $runningPath -Raw -Encoding UTF8 | ConvertFrom-Json
      Write-RunnerLog "JOB_START task_id=$taskId cwd=$($job.cwd) resume=$($job.resume)"

      if (-not $agyExe) {
        $errResult = @{
          task_id       = $taskId
          exit_code     = 127
          stdout        = ''
          stderr        = 'agy.exe not found in Session 1 runner'
          cancelled     = $false
          session_id_os = $sessionId
          runner_pid    = $PID
          started_at    = $startedAt
          finished_at   = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
        }
        $errResult | ConvertTo-Json -Depth 4 | Set-Content -Path $resultTmp -Encoding UTF8
        Move-Item -Path $resultTmp -Destination $resultPath -Force
        Remove-Item $runningPath -Force -ErrorAction SilentlyContinue
        Write-RunnerLog "JOB_ERROR task_id=$taskId agy.exe not found"
        continue
      }

      # Windows PowerShell 5.1 compatible command-line quoting (handles newlines & quotes).
      function Quote-WinArg {
        param([string]$Val)
        $clean = $Val -replace "`r`n", "`n" -replace "`r", "`n" -replace "`n", " "
        $escaped = [regex]::Replace($clean, '(\\*)"', '$1$1\"')
        $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
        return '"' + $escaped + '"'
      }
      $argString = (@($job.args) | ForEach-Object { Quote-WinArg ([string]$_) }) -join ' '

      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = $agyExe
      $psi.WorkingDirectory = if ($job.cwd -and (Test-Path $job.cwd)) { $job.cwd } else { $RepoRoot }
      $psi.UseShellExecute = $false
      $psi.CreateNoWindow = $true
      $psi.RedirectStandardInput = $true
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true
      $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
      $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
      $psi.Arguments = $argString

      $proc = New-Object System.Diagnostics.Process
      $proc.StartInfo = $psi
      [void]$proc.Start()
      # Close stdin immediately so agy never hangs waiting for interactive input.
      $proc.StandardInput.Close()

      $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
      $stderrTask = $proc.StandardError.ReadToEndAsync()

      $cancelled = $false
      while (-not $proc.HasExited) {
        if (Test-Path $cancelFlag) {
          $cancelled = $true
          Write-RunnerLog "JOB_CANCEL task_id=$taskId killing pid=$($proc.Id)"
          try { & taskkill /PID $proc.Id /T /F 2>$null | Out-Null } catch { }
          break
        }
        Start-Sleep -Milliseconds 300
      }

      $proc.WaitForExit(5000) | Out-Null
      $stdoutText = ''
      $stderrText = ''
      try { $stdoutText = $stdoutTask.GetAwaiter().GetResult() } catch { }
      try { $stderrText = $stderrTask.GetAwaiter().GetResult() } catch { }
      $exitCode = if ($cancelled) { 143 } elseif ($proc.HasExited) { [int]$proc.ExitCode } else { 1 }
      $proc.Dispose()

      $resultObj = @{
        task_id       = $taskId
        exit_code     = $exitCode
        stdout        = $stdoutText
        stderr        = $stderrText
        cancelled     = $cancelled
        session_id_os = $sessionId
        runner_pid    = $PID
        started_at    = $startedAt
        finished_at   = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
      }
      $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
      [System.IO.File]::WriteAllText($resultTmp, ($resultObj | ConvertTo-Json -Depth 5), $utf8NoBom)
      Move-Item -Path $resultTmp -Destination $resultPath -Force

      Remove-Item $runningPath, $cancelFlag, $stdoutFile, $stderrFile -Force -ErrorAction SilentlyContinue
      Write-RunnerLog "JOB_DONE task_id=$taskId exit_code=$exitCode cancelled=$cancelled stdout_len=$($stdoutText.Length)"
    }
  }
} finally {
  Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
}
