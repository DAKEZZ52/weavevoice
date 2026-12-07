# 上传单个文件到 Release（同名先删），用于安装包等零散产物
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [Parameter(Mandatory = $true)][string]$Name,
  [int]$ReleaseId = 470378507,
  [string]$Repo = 'DAKEZZ52/weavevoice'
)

$ErrorActionPreference = 'Continue'
$cfg = Join-Path $env:TEMP 'gitconfig_direct'
"[credential]`n`thelper = manager" | Out-File -FilePath $cfg -Encoding ascii
$env:GIT_CONFIG_GLOBAL = $cfg
$cred = "protocol=https`nhost=github.com`n`n" | git credential fill 2>&1
$token = (($cred -split "`n") | Where-Object { $_ -like 'password=*' }) -replace 'password=', ''
if ($token.Length -lt 10) { Write-Host 'TOKEN_MISSING'; exit 1 }
if (-not (Test-Path $Path)) { Write-Host "MISSING $Path"; exit 1 }

$assetJson = (& curl.exe -sS -H "Authorization: Bearer $token" -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$Repo/releases/$ReleaseId/assets" 2>&1) -join "`n"
try {
  ($assetJson | ConvertFrom-Json) | Where-Object { $_.name -eq $Name } | ForEach-Object {
    Write-Host ("[clean] 删除同名附件 {0}" -f $_.name)
    & curl.exe -sS -X DELETE -H "Authorization: Bearer $token" "https://api.github.com/repos/$Repo/releases/assets/$($_.id)" | Out-Null
  }
} catch {}

$mb = [math]::Round((Get-Item $Path).Length / 1MB, 1)
Write-Host ("[upload] {0} -> {1} ({2} MB)" -f (Split-Path $Path -Leaf), $Name, $mb)
$url = "https://uploads.github.com/repos/$Repo/releases/$ReleaseId/assets?name=" + [uri]::EscapeDataString($Name)
$sw = [Diagnostics.Stopwatch]::StartNew()
$resp = & curl.exe -sS --http1.1 --retry 2 --retry-delay 10 --max-time 3600 -X POST `
  -H "Authorization: Bearer $token" `
  -H "Content-Type: application/octet-stream" `
  --data-binary "@$Path" $url 2>&1
$sw.Stop()
$ok = $false
try { $o = ($resp -join "`n") | ConvertFrom-Json; if ($o.name) { $ok = $true; Write-Host ("[ok] {0} state={1} {2:N0}s" -f $o.name, $o.state, $sw.Elapsed.TotalSeconds) } } catch {}
if (-not $ok) { Write-Host ("[fail] " + (($resp -join ' ') -replace '\s+', ' ')) }
Remove-Item $cfg -ErrorAction SilentlyContinue
Write-Host 'DONE'
