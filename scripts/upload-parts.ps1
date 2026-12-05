# 依次把分卷上传到 GitHub Release（可在任意时刻中止）
$ErrorActionPreference = 'Continue'
$proj = Split-Path -Parent $PSScriptRoot
$parts = Join-Path $proj 'release\parts'
$releaseId = 470378507
$repo = 'DAKEZZ52/weavevoice'

$cfg = Join-Path $env:TEMP 'gitconfig_direct'
"[credential]`n`thelper = manager" | Out-File -FilePath $cfg -Encoding ascii
$env:GIT_CONFIG_GLOBAL = $cfg
$cred = "protocol=https`nhost=github.com`n`n" | git credential fill 2>&1
$token = (($cred -split "`n") | Where-Object { $_ -like 'password=*' }) -replace 'password=', ''
if ($token.Length -lt 10) { Write-Host 'TOKEN_MISSING'; exit 1 }

$files = Get-ChildItem $parts -File | Where-Object { $_.Name -match '\.7z\.\d{3}$' -or $_.Name -in @('SHA256SUMS.txt', '分卷说明.txt') } | Sort-Object Name
foreach ($f in $files) {
  $name = if ($f.Name -eq '分卷说明.txt') { 'MANUAL.txt' } else { $f.Name }
  $url = "https://uploads.github.com/repos/$repo/releases/$releaseId/assets?name=" + [uri]::EscapeDataString($name)
  $mb = [math]::Round($f.Length / 1MB, 1)
  Write-Host ("[upload] {0} ({1} MB) -> {2}" -f $f.Name, $mb, $name)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $resp = & curl.exe -sS --retry 2 --retry-delay 10 --max-time 7200 -X POST `
    -H "Authorization: Bearer $token" `
    -H "Content-Type: application/octet-stream" `
    --data-binary "@$($f.FullName)" $url 2>&1
  $sw.Stop()
  $ok = $false
  try { $o = ($resp -join "`n") | ConvertFrom-Json; if ($o.name) { $ok = $true; Write-Host ("[ok] {0} state={1} {2:N0}s" -f $o.name, $o.state, $sw.Elapsed.TotalSeconds) } } catch {}
  if (-not $ok) { Write-Host ("[fail] {0}: {1}" -f $f.Name, (($resp -join ' ') -replace '\s+', ' ').Substring(0, [Math]::Min(300, ($resp -join ' ').Length))) }
}
Remove-Item $cfg -ErrorAction SilentlyContinue
Write-Host 'ALL_DONE'
