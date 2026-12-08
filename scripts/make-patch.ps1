param(
  [string]$Version = '',
  [int]$Build = 0,
  [string]$Notes = ''
)

# 生成热更新包：release\更新包\app.zip + latest.json
# 用法：
#   powershell -File scripts\make-patch.ps1                 # 版本取 package.json，build 自动 +1
#   powershell -File scripts\make-patch.ps1 -Version 1.0.1 -Notes "修了滑块"
#
# 发版流程：
#   1. 本脚本产出 app.zip + latest.json
#   2. 把这两个文件传到你的服务器目录（Nginx / OSS / COS 任意静态托管）
#   3. 客户端「帮助 → 检查更新」即可热更（约 3.4 MB）

$ErrorActionPreference = 'Stop'
$proj = Split-Path -Parent $PSScriptRoot
Set-Location $proj

$pkg = Get-Content (Join-Path $proj 'package.json') -Raw | ConvertFrom-Json
if (-not $Version) { $Version = $pkg.version }

$cands = @(
  (Join-Path $proj 'release\构建\resources\app'),
  (Join-Path $proj 'release\构建\win-unpacked\resources\app'),
  (Join-Path $proj 'release\win-unpacked\resources\app')
)
$appDir = $cands | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $appDir) {
  throw "找不到 resources\app，先运行 npm run dist"
}
Write-Host ("使用程序目录：" + $appDir)

$outDir = Join-Path $proj 'release\更新包'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

# build 号：默认比上次 +1
$metaFile = Join-Path $outDir 'latest.json'
if ($Build -le 0) {
  $Build = 1
  if (Test-Path $metaFile) {
    try { $Build = [int](Get-Content $metaFile -Raw | ConvertFrom-Json).build + 1 } catch { $Build = 1 }
  }
}

$zip = Join-Path $outDir 'app.zip'
Remove-Item $zip -Force -ErrorAction SilentlyContinue
$z = Join-Path $proj 'node_modules\7zip-bin\win\x64\7za.exe'
& $z a -tzip -mx1 $zip "$appDir\*" | Out-Null
if ($LASTEXITCODE -ne 0) { throw '打包失败' }

$sha = (Get-FileHash $zip -Algorithm SHA256).Hash
$size = (Get-Item $zip).Length
$json = [ordered]@{
  version = $Version
  build   = $Build
  zip     = 'app.zip'
  sha256  = $sha
  size    = $size
  notes   = $Notes
  builtAt = (Get-Date).ToString('s')
} | ConvertTo-Json
[IO.File]::WriteAllText($metaFile, $json, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ''
Write-Host ("热更包：{0}  ({1:N1} MB)" -f $zip, ($size / 1MB))
Write-Host ("版本   ：{0}  build {1}" -f $Version, $Build)
Write-Host ("SHA256 ：{0}" -f $sha)
Write-Host ''
Write-Host '把 app.zip 和 latest.json 传到服务器同一目录，客户端「帮助 → 检查更新」即可。'
