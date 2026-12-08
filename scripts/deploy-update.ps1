param(
  [string]$Notes = '',
  [string]$SshKey = "$env:USERPROFILE\.ssh\ecs_aliyun.pem",
  [string]$Server = 'root@47.116.205.108',
  [string]$RemoteDir = '/www/wwwroot/weavevoice-update'
)

# 一条命令发新版：打包热更包 → 传到阿里云更新站 → 打印结果
# 用法： powershell -File scripts\deploy-update.ps1 -Notes "修了滑块"
$ErrorActionPreference = 'Stop'
$proj = Split-Path -Parent $PSScriptRoot

Write-Host '[1/3] 生成热更包…'
& (Join-Path $PSScriptRoot 'make-patch.ps1') -Notes $Notes | Out-Host

$zip = Join-Path $proj 'release\更新包\app.zip'
$meta = Join-Path $proj 'release\更新包\latest.json'
if (-not (Test-Path $zip)) { throw '没有生成 app.zip' }

Write-Host '[2/3] 上传到服务器…'
& scp -i $SshKey -o StrictHostKeyChecking=no $zip "${Server}:${RemoteDir}/app.zip"
if ($LASTEXITCODE -ne 0) { throw '上传 app.zip 失败' }
& scp -i $SshKey -o StrictHostKeyChecking=no $meta "${Server}:${RemoteDir}/latest.json"
if ($LASTEXITCODE -ne 0) { throw '上传 latest.json 失败' }

Write-Host '[3/3] 验证…'
$j = [IO.File]::ReadAllText($meta, [Text.Encoding]::UTF8) | ConvertFrom-Json
$url = 'http://47.116.205.108/latest.json'
try {
  $live = Invoke-RestMethod -Uri $url -TimeoutSec 15
  Write-Host ("线上版本：{0}  build {1}" -f $live.version, $live.build)
  Write-Host ("本地包  ：{0}  build {1}" -f $j.version, $j.build)
  if ($live.build -ne $j.build) { Write-Warning '线上 build 与本地不一致，稍等几秒再刷新' }
} catch {
  Write-Warning ("验证失败：" + $_.Exception.Message)
}

Write-Host ''
Write-Host '完成。客户端下次启动会自动检查并下载，关闭软件时自动生效。'
