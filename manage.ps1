param(
  [Parameter(Position = 0)]
  [ValidateSet('status', 'start', 'stop', 'restart', 'logs', 'backup')]
  [string]$Action = 'status',
  [int]$Tail = 30
)

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root
$Port = 3001
$OutLog = Join-Path $Root 'server.out.log'
$ErrLog = Join-Path $Root 'server.err.log'

function GetServerPids {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*server.js*' } |
    Select-Object -ExpandProperty ProcessId
}

function TestHealth {
  try {
    $r = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/healthz" -TimeoutSec 3
    return $r.Content
  } catch {
    return $null
  }
}

function ShowStatus {
  $pids = @(GetServerPids)
  $portPid = (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty OwningProcess)
  if ($pids.Count -eq 0) {
    Write-Host "[停止] 没有找到运行中的 server.js 进程" -ForegroundColor Yellow
  } else {
    Write-Host ("[运行] server.js 进程 PID: " + ($pids -join ', ')) -ForegroundColor Green
  }
  if ($portPid) { Write-Host "        端口 $Port 被 PID $portPid 监听" } else { Write-Host "        端口 $Port 未监听" -ForegroundColor Yellow }
  $h = TestHealth
  if ($h) { Write-Host "        健康检查: $h" -ForegroundColor Green } else { Write-Host "        健康检查: 失败/无响应" -ForegroundColor Red }
}

function StopServer {
  $pids = @(GetServerPids)
  $portPid = (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty OwningProcess)
  if ($portPid -and ($pids -notcontains $portPid)) { $pids += $portPid }
  if (!$pids.Count) { Write-Host "没有需要停止的进程"; return }
  foreach ($id in ($pids | Select-Object -Unique)) {
    try { Stop-Process -Id $id -Force -ErrorAction Stop; Write-Host "已停止 PID $id" } catch { Write-Host "停止 PID $id 失败：$($_.Exception.Message)" -ForegroundColor Red }
  }
  Start-Sleep -Seconds 2
  if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
    Write-Host "端口 $Port 仍被占用，请手动检查（可能被其他程序占用）" -ForegroundColor Yellow
  }
}

function StartServer {
  if (@(GetServerPids).Count -gt 0 -or (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
    Write-Host "服务已在运行，先执行 .\manage.ps1 stop 再启动，避免端口冲突" -ForegroundColor Yellow
    return
  }
  Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $Root `
    -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog -WindowStyle Hidden
  for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Seconds 1
    $h = TestHealth
    if ($h) { Write-Host "启动成功：http://localhost:$Port  ->  $h" -ForegroundColor Green; return }
  }
  Write-Host "启动超时，请查看日志：Get-Content server.err.log -Tail 30" -ForegroundColor Red
}

switch ($Action) {
  'status'  { ShowStatus }
  'start'   { StartServer; ShowStatus }
  'stop'    { StopServer; ShowStatus }
  'restart' { StopServer; StartServer; ShowStatus }
  'logs'    {
    Write-Host "=== server.out.log (最后 $Tail 行) ===" -ForegroundColor Cyan
    if (Test-Path $OutLog) { Get-Content $OutLog -Tail $Tail -Encoding UTF8 }
    Write-Host "=== server.err.log (最后 $Tail 行) ===" -ForegroundColor Cyan
    if (Test-Path $ErrLog) { Get-Content $ErrLog -Tail $Tail -Encoding UTF8 }
  }
  'backup'  {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $dest = Join-Path $Root ("backup-data-$stamp")
    Copy-Item (Join-Path $Root 'data') $dest -Recurse -Force
    Write-Host "已备份数据目录 -> $dest" -ForegroundColor Green
  }
}

