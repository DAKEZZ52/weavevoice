param(
  [Parameter(Mandatory = $true)][string]$InputDir,
  [Parameter(Mandatory = $true)][string]$OutputDir,
  [string]$Payload = '',
  [string]$Model = 'HP2_all_vocals'
)

# 批量人声分离：把一整文件夹的歌（含伴奏）转成训练可用的人声 wav
# 用法：
#   powershell -File scripts\separate-all.ps1 -InputDir "D:\我的歌" -OutputDir "D:\训练素材\人声"
# 说明：CPU 处理，约 1~3 分钟/首；已存在同名输出的会自动跳过，可反复运行续跑。

$ErrorActionPreference = 'Stop'
$proj = Split-Path -Parent $PSScriptRoot
if (-not $Payload) {
  $Payload = if ($env:GPT_SOVITS_PAYLOAD) { $env:GPT_SOVITS_PAYLOAD } else {
    $cand = Join-Path (Split-Path $proj -Parent) 'payload-stage'
    if (Test-Path $cand) { $cand } else { Join-Path $proj 'release\织声-便携版\payload' }
  }
}

$py = Join-Path $Payload '.python\cpython-3.12.16-windows-x86_64-none\python.exe'
if (-not (Test-Path $py)) { $py = Join-Path $Payload 'runtime\Scripts\python.exe' }
$ff = Join-Path $Payload 'runtime\ffmpeg.exe'
$script = Join-Path $proj 'electron\py\uvr_separate.py'

foreach ($p in @($Payload, $py, $ff, $script)) {
  if (-not (Test-Path $p)) { throw "缺少文件：$p" }
}
if (-not (Test-Path $InputDir)) { throw "输入目录不存在：$InputDir" }

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUTF8 = '1'
# 用基础解释器时要把 site-packages 挂进去
$site = Join-Path $Payload 'runtime\Lib\site-packages'
if (Test-Path $site) { $env:PYTHONPATH = $site }

$files = Get-ChildItem $InputDir -File | Where-Object { $_.Extension -match '^\.(wav|mp3|flac|m4a|aac|ogg|wma|mp4|mkv)$' }
Write-Host ("找到 {0} 个音频文件，输出到 {1}" -f $files.Count, $OutputDir)

$i = 0
foreach ($f in $files) {
  $i++
  $out = Join-Path $OutputDir ($f.BaseName + '.wav')
  if (Test-Path $out) { Write-Host ("[{0}/{1}] 跳过（已存在）{2}" -f $i, $files.Count, $f.Name); continue }
  $work = Join-Path $env:TEMP ('uvr-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Force -Path $work | Out-Null
  $sw = [Diagnostics.Stopwatch]::StartNew()
  Write-Host ("[{0}/{1}] 分离中 {2}" -f $i, $files.Count, $f.Name)
  $logFile = Join-Path $work 'log.txt'
  $cmd = '"' + $py + '" -u "' + $script + '" --input "' + $f.FullName + '" --outdir "' + $work +
         '" --payload "' + $Payload + '" --ffmpeg "' + $ff + '" --model ' + $Model + ' --device cpu > "' +
         $logFile + '" 2>&1'
  & cmd /c $cmd | Out-Null
  $lines = if (Test-Path $logFile) { Get-Content $logFile -Encoding UTF8 } else { @() }
  $vocal = $null
  foreach ($line in $lines) {
    $s = "$line".Trim()
    if (-not $s.StartsWith('{')) { continue }
    try {
      $o = $s | ConvertFrom-Json
      if ($o.type -eq 'done') { $vocal = $o.vocal }
    } catch {}
  }
  $sw.Stop()
  if ($vocal -and (Test-Path $vocal)) {
    Copy-Item $vocal $out -Force
    Write-Host ("    完成 {0:N0}s → {1}" -f $sw.Elapsed.TotalSeconds, (Split-Path $out -Leaf))
  } else {
    Write-Host ("    失败，日志末行：{0}" -f (($lines | Select-Object -Last 2) -join ' / '))
  }
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}

$done = (Get-ChildItem $OutputDir -Filter '*.wav' | Measure-Object).Count
Write-Host ""
Write-Host ("全部结束：输出目录现有 {0} 个 wav" -f $done)
