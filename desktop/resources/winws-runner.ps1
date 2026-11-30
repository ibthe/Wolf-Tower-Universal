param(
  [Parameter(Mandatory=$true)][string]$BinDir,
  [Parameter(Mandatory=$true)][string]$ArgsFile,
  [Parameter(Mandatory=$true)][string]$StopFile,
  [Parameter(Mandatory=$true)][string]$HeartbeatFile,
  [Parameter(Mandatory=$true)][string]$StatusFile,
  [Parameter(Mandatory=$true)][string]$LogFile
)
$ErrorActionPreference = 'Stop'
function Write-Status([string]$value) {
  [System.IO.File]::WriteAllText($StatusFile, $value, [System.Text.Encoding]::UTF8)
}
try {
  $arguments = Get-Content -LiteralPath $ArgsFile -Raw | ConvertFrom-Json
  $exe = Join-Path $BinDir 'winws.exe'
  if (!(Test-Path -LiteralPath $exe)) { throw "winws.exe not found: $exe" }
  $argLine = ($arguments | ForEach-Object {
    if ([string]$_ -match '\\s') { '"' + ([string]$_).Replace('"','\\"') + '"' } else { [string]$_ }
  }) -join ' '
  $proc = Start-Process -FilePath $exe -ArgumentList $argLine -WorkingDirectory $BinDir -PassThru -WindowStyle Hidden -RedirectStandardOutput $LogFile -RedirectStandardError ($LogFile + '.err')
  Write-Status ("running:" + $proc.Id)
  while (!$proc.HasExited) {
    if (Test-Path -LiteralPath $StopFile) { break }
    if (!(Test-Path -LiteralPath $HeartbeatFile)) { break }
    $age = (Get-Date) - (Get-Item -LiteralPath $HeartbeatFile).LastWriteTime
    if ($age.TotalSeconds -gt 15) { break }
    Start-Sleep -Milliseconds 250
    $proc.Refresh()
  }
  if (!$proc.HasExited) {
    Stop-Process -Id $proc.Id -Force
    try { Wait-Process -Id $proc.Id -Timeout 5 } catch {}
  }
  Write-Status 'stopped'
} catch {
  Write-Status ("error:" + $_.Exception.Message)
}
