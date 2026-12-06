# 单卷重传：绕过 HTTP/2 连接重置，失败自动整卷重试
param([string]$Part = 'WeaveVoice-1.0.0-portable.7z.003')

$ErrorActionPreference = 'Continue'
$proj = Split-Path -Parent $PSScriptRoot
$file = Join-Path $proj ("release\parts\" + $Part)
$releaseId = 470378507
$repo = 'DAKEZZ52/weavevoice'

$cfg = Join-Path $env:TEMP 'gitconfig_direct'
"[credential]`n`thelper = manager" | Out-File -FilePath $cfg -Encoding ascii
$env:GIT_CONFIG_GLOBAL = $cfg
$cred = "protocol=https`nhost=github.com`n`n" | git credential fill 2>&1
$token = (($cred -split "`n") | Where-Object { $_ -like 'password=*' }) -replace 'password=', ''
if ($token.Length -lt 10) { Write-Host 'TOKEN_MISSING'; exit 1 }

if (-not (Test-Path $file)) { Write-Host "MISSING $file"; exit 1 }
$mb = [math]::Round((Get-Item $file).Length / 1MB, 1)

for ($i = 1; $i -le 4; $i++) {
  Write-Host ("[try {0}] {1} ({2} MB)" -f $i, $Part, $mb)
  $url = "https://uploads.github.com/repos/$repo/releases/$releaseId/assets?name=" + [uri]::EscapeDataString($Part)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $resp = & curl.exe -sS --http1.1 --retry 0 --max-time 5400 -X POST `
    -H "Authorization: Bearer $token" `
    -H "Content-Type: application/octet-stream" `
    -H "Connection: keep-alive" `
    --data-binary "@$file" $url 2>&1
  $sw.Stop()
  $ok = $false
  try { $o = ($resp -join "`n") | ConvertFrom-Json; if ($o.name) { $ok = $true; Write-Host ("[ok] {0} state={1} {2:N0}s" -f $o.name, $o.state, $sw.Elapsed.TotalSeconds) } } catch {}
  if ($ok) { break }
  Write-Host ("[fail] {0}：{1}" -f $Part, (($resp -join ' ') -replace '\s+', ' ').Substring(0, [Math]::Min(200, ($resp -join ' ').Length)))
  # 清掉可能产生的半成品
  $assetJson = (& curl.exe -sS -H "Authorization: Bearer $token" -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$repo/releases/$releaseId/assets" 2>&1) -join "`n"
  try {
    $existing = $assetJson | ConvertFrom-Json
    $old = $existing | Where-Object { $_.name -eq $Part }
    if ($old) {
      & curl.exe -sS -X DELETE -H "Authorization: Bearer $token" "https://api.github.com/repos/$repo/releases/assets/$($old.id)" | Out-Null
      Write-Host '[clean] 已清理半成品，10 秒后整卷重传'
    }
  } catch {}
  Start-Sleep -Seconds 10
}
Remove-Item $cfg -ErrorAction SilentlyContinue
Write-Host 'RETRY_DONE'
