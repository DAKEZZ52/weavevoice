param(
  [string]$Src = 'E:\Koason\01_项目开发\GPT-SoVITS-desktop\release\分卷包\parts-rar',
  [string]$Key = "$env:USERPROFILE\.ssh\ecs_aliyun.pem",
  [string]$Server = 'root@47.116.205.108',
  [string]$Remote = '/www/wwwroot/weavevoice-update'
)

# 上传 1.0.3 分卷到阿里云更新站（可重复执行，已存在的同名文件会覆盖）
$files = Get-ChildItem $Src -File | Sort-Object Name
foreach ($f in $files) {
  Write-Host ("[upload] {0} ({1:N0} MB)" -f $f.Name, ($f.Length / 1MB))
  scp -i $Key -o StrictHostKeyChecking=no -o ServerAliveInterval=30 $f.FullName "$Server`:$Remote/$($f.Name)"
  if ($LASTEXITCODE -ne 0) {
    Write-Host ("[retry ] {0} 用 http1.1 重试" -f $f.Name)
    scp -i $Key -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -o "IPQoS=throughput" $f.FullName "$Server`:$Remote/$($f.Name)"
  }
}
Write-Host '[upload] 完成'
ssh -i $Key -o StrictHostKeyChecking=no $Server "ls -lh $Remote"
