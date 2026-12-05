param(
  [switch]$SkipInstall,
  [switch]$SkipPayload
)

# 生成对外分发包：安装程序 + 干净 payload（不含本人训练的音色与生成记录）
# 用法： powershell -File scripts/make-release.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$payloadSrc = if ($env:GPT_SOVITS_PAYLOAD) { $env:GPT_SOVITS_PAYLOAD } else { Join-Path (Split-Path $root -Parent) 'payload-stage' }
$out = Join-Path $root 'release'

if (-not $SkipInstall) {
  Write-Host '[release] 构建安装程序…'
  $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
  $env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
  & npm run dist
  if ($LASTEXITCODE -ne 0) { throw 'electron-builder 失败' }
}

if (-not $SkipPayload) {
  if (-not (Test-Path $payloadSrc)) { throw "找不到 payload：$payloadSrc" }
  $dst = Join-Path $out 'payload-clean'
  if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
  Write-Host "[release] 复制干净 payload：$payloadSrc -> $dst"
  # 排除：自己的训练权重、生成过的音频
  $exclude = @(
    (Join-Path $payloadSrc 'GPT_weights_v2Pro'),
    (Join-Path $payloadSrc 'SoVITS_weights_v2Pro'),
    (Join-Path $payloadSrc 'output')
  )
  & robocopy $payloadSrc $dst /E /XD @exclude /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy 失败：$LASTEXITCODE" }
}

$exe = Get-ChildItem $out -Filter 'WeaveVoice-Setup-*.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($exe) {
  $hash = (Get-FileHash $exe.FullName -Algorithm SHA256).Hash
  Write-Host ""
  Write-Host ("安装程序：{0}  ({1:N1} MB)" -f $exe.Name, ($exe.Length / 1MB))
  Write-Host ("SHA256  ：{0}" -f $hash)
}
$clean = Join-Path $out 'payload-clean'
if (Test-Path $clean) {
  $size = (Get-ChildItem $clean -Recurse -File | Measure-Object Length -Sum).Sum / 1GB
  Write-Host ("干净 payload：{0}  ({1:N2} GB)" -f $clean, $size)
  $leaks = Get-ChildItem $clean -Recurse -File -Include *.ckpt, *.pth |
    Where-Object { $_.FullName -notmatch 'pretrained_models' }
  Write-Host ("自训练权重残留：{0} 个" -f @($leaks).Count)
}
