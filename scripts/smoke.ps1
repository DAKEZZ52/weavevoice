param(
  [switch]$SkipBuild,
  [string]$PayloadDir = $env:GPT_SOVITS_PAYLOAD,
  [int]$TimeoutSec = 300
)

# 一条命令做回归：构建 → 带自检启动 → 解析 SELFTEST_RESULT → 退出码
# 用法： powershell -File scripts/smoke.ps1 [-SkipBuild] [-PayloadDir D:\payload]
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not $PayloadDir) {
  $PayloadDir = if ($env:GPT_SOVITS_PAYLOAD) { $env:GPT_SOVITS_PAYLOAD } else { Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'payload-stage' }
}
if (-not (Test-Path $PayloadDir)) {
  throw "找不到 payload：$PayloadDir（用 -PayloadDir 指过去）"
}

if (-not $SkipBuild) {
  Write-Host '[smoke] 构建前端…'
  & npm run build:web
  if ($LASTEXITCODE -ne 0) { throw 'build:web 失败' }
}

$env:GPT_SOVITS_PAYLOAD = $PayloadDir
$env:GSO_SELFTEST = '1'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electron)) { throw "缺少 electron 二进制：$electron" }

$log = Join-Path $env:TEMP ('vv-smoke-' + (Get-Date -Format 'HHmmss') + '.log')
Write-Host "[smoke] 启动自检，日志 $log"
$proc = Start-Process -FilePath $electron -ArgumentList '.' -WorkingDirectory $root `
  -RedirectStandardOutput $log -RedirectStandardError ($log + '.err') -PassThru

$deadline = (Get-Date).AddSeconds($TimeoutSec)
$line = $null
while ((Get-Date) -lt $deadline) {
  if ($proc.HasExited) { break }
  if (Test-Path $log) {
    $hit = Select-String -Path $log -Pattern '^SELFTEST_RESULT:(.+)$' | Select-Object -Last 1
    if ($hit) { $line = $hit.Matches[0].Groups[1].Value; break }
  }
  Start-Sleep -Seconds 2
}

# 先探后端（进程仍在跑），再收尾
$api = $false
for ($k = 0; $k -lt 10 -and -not $api; $k++) {
  try {
    $r = Invoke-WebRequest 'http://127.0.0.1:9880/openapi.json' -UseBasicParsing -TimeoutSec 3
    $api = ($r.StatusCode -eq 200)
  } catch {
    $api = $false
    Start-Sleep -Seconds 1
  }
}

if (-not $proc.HasExited) { try { $proc.Kill() } catch {} }
Get-Process python -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -like '*payload*' } |
  ForEach-Object { try { $_.Kill() } catch {} }

if (-not $line) {
  Write-Host '[smoke] 没拿到自检结果，下面是日志尾部：' -ForegroundColor Red
  Get-Content $log -ErrorAction SilentlyContinue | Select-Object -Last 30
  exit 1
}

$ok = $line -match '^\s*OK\b'
Write-Host ("[smoke] 自检: {0}" -f $line)
Write-Host ("[smoke] 后端 /openapi.json: {0}" -f $(if ($api) { '200' } else { '不可达' }))

if (-not $ok -or -not $api) { exit 1 }
Write-Host '[smoke] 通过' -ForegroundColor Green
exit 0