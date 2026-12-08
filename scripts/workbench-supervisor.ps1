[CmdletBinding()]
param(
  [switch]$Status,
  [switch]$RotateOnly,
  [int]$MaxLogMB = 50,
  [int]$KeepArchives = 5
)

$ErrorActionPreference = 'Stop'

$RepoRoot     = 'C:\Claude\agent-workbench'
$LogDir       = Join-Path $RepoRoot 'logs'
$SupLog       = Join-Path $LogDir 'supervisor.log'
$StateFile    = Join-Path $LogDir 'supervisor-state.json'
$LockFile     = Join-Path $LogDir 'supervisor.lock'
$PidFile      = Join-Path $LogDir 'server.pid'
$LastExitFile = Join-Path $LogDir 'server-last-exit.txt'
$EngineCmd    = Join-Path $RepoRoot 'scripts\run-engine-supervised.cmd'
$HealthUrl    = 'http://127.0.0.1:8080/health'
$BackoffSecs  = @(0, 60, 120, 300, 600)

if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }

function Write-SupLog {
  param([string]$Message)
  $ts = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
  Add-Content -Path $SupLog -Value "[$ts] $Message" -Encoding UTF8
}

function Read-State {
  if (Test-Path $StateFile) {
    try {
      return (Get-Content -Path $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json)
    } catch { }
  }
  return [PSCustomObject]@{
    consecutive_failures    = 0
    next_allowed_restart_at = $null
    last_healthy_at         = $null
    last_pid                = $null
    last_restart_at         = $null
    total_restarts          = 0
  }
}

function Save-State {
  param($State)
  $State | ConvertTo-Json -Depth 4 | Set-Content -Path $StateFile -Encoding UTF8
}

function Get-Port8080Listener {
  try {
    $conn = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($conn -and $conn.OwningProcess -gt 0) { return [int]$conn.OwningProcess }
  } catch { }
  try {
    $lines = & netstat -ano -p tcp 2>$null
    foreach ($line in $lines) {
      if ($line -match '^\s*TCP\s+\S+:8080\s+\S+\s+LISTENING\s+(\d+)\s*$') {
        $p = [int]$Matches[1]
        if ($p -gt 0) { return $p }
      }
    }
  } catch { }
  return $null
}

function Test-EngineHealth {
  try {
    $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 3 -ErrorAction Stop
    return ($null -ne $resp -and $resp.ok -eq $true)
  } catch {
    return $false
  }
}

# Read last N lines from a potentially multi-GB file without loading it all into RAM.
function Read-TailLines {
  param([string]$Path, [int]$Count = 50)
  if (-not (Test-Path $Path)) { return @('(log file not found)') }
  try {
    $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
      $chunkSize = [Math]::Min($fs.Length, 262144) # last 256 KB
      if ($chunkSize -le 0) { return @('(log file empty)') }
      $fs.Seek(-$chunkSize, [System.IO.SeekOrigin]::End) | Out-Null
      $buf = New-Object byte[] $chunkSize
      $read = $fs.Read($buf, 0, $chunkSize)
      $text = [System.Text.Encoding]::UTF8.GetString($buf, 0, $read)
      $lines = $text -split "`r?`n" | Where-Object { $_ -ne '' }
      if ($lines.Count -le $Count) { return $lines }
      return $lines[($lines.Count - $Count)..($lines.Count - 1)]
    } finally {
      $fs.Dispose()
    }
  } catch {
    return @("(failed to read tail: $($_.Exception.Message))")
  }
}

function Rotate-SingleLog {
  param(
    [string]$FilePath,
    [long]$MaxBytes,
    [int]$Keep,
    [bool]$EngineRunning
  )
  if (-not (Test-Path $FilePath)) { return }
  $item = Get-Item $FilePath -ErrorAction SilentlyContinue
  if (-not $item -or $item.Length -lt $MaxBytes) { return }

  $stamp   = (Get-Date).ToString('yyyyMMdd-HHmmss')
  $dir     = $item.DirectoryName
  $base    = [System.IO.Path]::GetFileNameWithoutExtension($item.Name)
  $ext     = $item.Extension
  $archive = Join-Path $dir "$base.$stamp$ext"
  $sizeMB  = [Math]::Round($item.Length / 1MB, 1)

  try {
    if (-not $EngineRunning) {
      Move-Item -Path $FilePath -Destination $archive -Force
      Write-SupLog "LOG_ROTATE (move) file=$($item.Name) size=${sizeMB}MB -> $(Split-Path $archive -Leaf)"
    } else {
      # Safe copytruncate while engine may hold an append handle.
      $src = [System.IO.File]::Open($FilePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
      $dst = [System.IO.File]::Open($archive, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
      try {
        $src.CopyTo($dst)
      } finally {
        $dst.Dispose()
        $src.Dispose()
      }
      $trunc = [System.IO.File]::Open($FilePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
      try {
        $trunc.SetLength(0)
      } finally {
        $trunc.Dispose()
      }
      Write-SupLog "LOG_ROTATE (copytruncate) file=$($item.Name) size=${sizeMB}MB -> $(Split-Path $archive -Leaf)"
    }
  } catch {
    Write-SupLog "LOG_ROTATE_WARN file=$($item.Name) size=${sizeMB}MB err=$($_.Exception.Message)"
    return
  }

  # Prune archives beyond $Keep
  $pattern = "$base.*$ext"
  $archives = Get-ChildItem -Path $dir -Filter $pattern -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -ne $item.Name } |
    Sort-Object LastWriteTime -Descending
  if ($archives.Count -gt $Keep) {
    foreach ($old in $archives[$Keep..($archives.Count - 1)]) {
      Remove-Item $old.FullName -Force -ErrorAction SilentlyContinue
      Write-SupLog "LOG_PRUNE removed=$($old.Name)"
    }
  }
}

function Rotate-EngineLogs {
  param([bool]$EngineRunning)
  $maxBytes = [long]$MaxLogMB * 1MB
  Rotate-SingleLog -FilePath (Join-Path $LogDir 'server-direct.log') -MaxBytes $maxBytes -Keep $KeepArchives -EngineRunning $EngineRunning
  Rotate-SingleLog -FilePath (Join-Path $LogDir 'server.log')        -MaxBytes $maxBytes -Keep $KeepArchives -EngineRunning $false
}

if ($Status) {
  $st = Read-State
  $listenerPid = Get-Port8080Listener
  $healthy = Test-EngineHealth
  $task = Get-ScheduledTask -TaskName 'AgentWorkbenchSupervisor' -ErrorAction SilentlyContinue
  [PSCustomObject]@{
    port_8080_pid        = $listenerPid
    health_ok            = $healthy
    task_state           = if ($task) { $task.State.ToString() } else { 'not_installed' }
    consecutive_failures = $st.consecutive_failures
    next_allowed_restart = $st.next_allowed_restart_at
    total_restarts       = $st.total_restarts
    last_restart_at      = $st.last_restart_at
    last_healthy_at      = $st.last_healthy_at
    supervisor_log       = $SupLog
  } | ConvertTo-Json -Depth 3
  exit 0
}

# Acquire lightweight lock so overlapping scheduled ticks cannot race.
if (Test-Path $LockFile) {
  $lockPidRaw = (Get-Content $LockFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  $lockPid = 0
  if ([int]::TryParse($lockPidRaw, [ref]$lockPid) -and (Get-Process -Id $lockPid -ErrorAction SilentlyContinue)) {
    exit 0
  }
  Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
}
Set-Content -Path $LockFile -Value $PID -Encoding ASCII

try {
  $state = Read-State
  $listenerPid = Get-Port8080Listener
  $healthy = Test-EngineHealth

  if ($RotateOnly) {
    Rotate-EngineLogs -EngineRunning ($null -ne $listenerPid)
    exit 0
  }

  if ($healthy) {
    $effectivePid = if ($null -ne $listenerPid) { $listenerPid } elseif (Test-Path $PidFile) { [int]((Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()) } else { $null }
    Rotate-EngineLogs -EngineRunning $true
    if ($state.consecutive_failures -gt 0 -or $state.last_pid -ne $effectivePid) {
      $state.consecutive_failures = 0
      $state.next_allowed_restart_at = $null
      $state.last_pid = $effectivePid
    }
    $state.last_healthy_at = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
    Save-State $state
    exit 0
  }

  if ($null -ne $listenerPid -and -not $healthy) {
    Write-SupLog "HEALTH_WARN port=8080 occupied by pid=$listenerPid but /health failed; skipping spawn to avoid duplicate instance"
    exit 0
  }

  # Port 8080 is NOT listening -> engine is down!
  $now = Get-Date
  if ($state.next_allowed_restart_at) {
    try {
      $nextAt = [DateTimeOffset]::Parse($state.next_allowed_restart_at)
      if ([DateTimeOffset]::Now -lt $nextAt) {
        Write-SupLog "BACKOFF_SKIP consecutive_failures=$($state.consecutive_failures) next_allowed=$($state.next_allowed_restart_at)"
        exit 0
      }
    } catch { }
  }

  # Forensics: record old PID, exit code, and last 50 lines of engine log.
  $oldPid = if (Test-Path $PidFile) { (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim() } else { "$($state.last_pid)" }
  if (-not $oldPid) { $oldPid = 'unknown' }
  $exitInfo = if (Test-Path $LastExitFile) { (Get-Content $LastExitFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim() } else { 'EXIT_CODE=unknown (no wrapper exit record)' }

  Write-SupLog "=== ENGINE_DOWN detected === old_pid=$oldPid $exitInfo"
  $tail = Read-TailLines -Path (Join-Path $LogDir 'server-direct.log') -Count 50
  Write-SupLog "--- BEGIN LAST 50 LINES (server-direct.log) ---"
  foreach ($line in $tail) {
    Add-Content -Path $SupLog -Value "  | $line" -Encoding UTF8
  }
  Write-SupLog "--- END LAST 50 LINES ---"

  # Rotate while engine is stopped (instant & lossless).
  Rotate-EngineLogs -EngineRunning $false

  # Clear stale exit file before starting fresh instance.
  if (Test-Path $LastExitFile) { Remove-Item $LastExitFile -Force -ErrorAction SilentlyContinue }

  # Launch via wrapper (relying on engine's built-in reconcile, never killing tasks).
  Write-SupLog "RESTART_START invoking $EngineCmd"
  Start-Process -FilePath 'cmd.exe' -ArgumentList "/c `"$EngineCmd`"" -WorkingDirectory $RepoRoot -WindowStyle Hidden | Out-Null

  # Wait up to 10s for /health to come up.
  $cameUp = $false
  $newPid = $null
  for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Seconds 1
    $newPid = Get-Port8080Listener
    if ($null -ne $newPid -and (Test-EngineHealth)) {
      $cameUp = $true
      break
    }
  }

  if ($cameUp) {
    $state.consecutive_failures = 0
    $state.next_allowed_restart_at = $null
    $state.last_pid = $newPid
    $state.last_restart_at = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
    $state.last_healthy_at = $state.last_restart_at
    $state.total_restarts = [int]$state.total_restarts + 1
    Save-State $state
    Write-SupLog "RESTART_OK new_pid=$newPid port=8080 health=ok total_restarts=$($state.total_restarts)"
  } else {
    $fails = [int]$state.consecutive_failures + 1
    $idx = [Math]::Min($fails, $BackoffSecs.Count - 1)
    $delaySec = $BackoffSecs[$idx]
    $state.consecutive_failures = $fails
    $state.next_allowed_restart_at = ([DateTimeOffset]::Now.AddSeconds($delaySec)).ToString('yyyy-MM-ddTHH:mm:sszzz')
    Save-State $state
    Write-SupLog "RESTART_FAILED consecutive_failures=$fails backoff=${delaySec}s next_allowed=$($state.next_allowed_restart_at)"
  }
} finally {
  Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
}
