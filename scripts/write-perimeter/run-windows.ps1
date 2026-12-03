# Write-perimeter race on Windows (NTFS). Synthetic vaults under -Work only.
# Each scenario: a racer (Node, fs.renameSync = MoveFileExW, like Obsidian
# Desktop) renames a directory in a loop while the C# creator publishes notes.
param(
  [string]$Work = (Join-Path ([IO.Path]::GetTempPath()) 'write-perimeter'),
  [int]$Count = 3000,
  [string]$Results = (Join-Path $PSScriptRoot 'results')
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'WinPerimeter.cs') -Raw)
New-Item -ItemType Directory -Force $Results | Out-Null
$racer = Join-Path $PSScriptRoot 'racer.mjs'

function Invoke-Scenario([string]$Id, [string]$Allowed, [string]$RenameRel, [string]$Hold) {
  $root = Join-Path $Work $Id
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
  $vault = Join-Path $root 'vault'
  New-Item -ItemType Directory -Force (Join-Path $vault $Allowed), (Join-Path $vault 'Out'), (Join-Path $root 'control') | Out-Null
  Set-Content -LiteralPath (Join-Path $vault ($Allowed + '/seed.md')) -Value 'seed'
  $stop = Join-Path $root 'control/stop'; $ready = Join-Path $root 'control/ready'
  $from = Join-Path $vault $RenameRel
  $to = Join-Path $vault ('Out/' + (Split-Path $RenameRel -Leaf))
  $racerOut = Join-Path $Results "$Id.racer.json"
  $argLine = (@($racer, '--from', $from, '--to', $to, '--stop', $stop, '--ready', $ready, '--out', $racerOut) | ForEach-Object { if ($_ -like '--*') { $_ } else { '"' + $_ + '"' } }) -join ' '
  $proc = Start-Process -FilePath node -ArgumentList $argLine -PassThru -NoNewWindow
  $deadline = (Get-Date).AddSeconds(30)
  while (-not (Test-Path -LiteralPath $ready)) {
    if ($proc.HasExited -or (Get-Date) -gt $deadline) { throw "racer did not start for $Id" }
    Start-Sleep -Milliseconds 20
  }
  Start-Sleep -Milliseconds 200
  $json = [WinPerimeter]::Run($vault, $Allowed, (Join-Path $root 'stage'), $Count, $Hold, (Join-Path $Results "$Id.creator.json"), '')
  New-Item -ItemType File $stop | Out-Null
  $proc.WaitForExit()
  Write-Host "$Id creator $json"
  Write-Host "$Id racer $(Get-Content -LiteralPath $racerOut -Raw)"
}

# Sync effect probe: the client's folder deletion call against a held directory.
function Invoke-RmProbe([string]$Id) {
  $root = Join-Path $Work $Id
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
  $dir = Join-Path $root 'vault/Probe'
  New-Item -ItemType Directory -Force $dir | Out-Null
  $holder = [WinPerimeter]::HoldOpen($dir, $false)
  try { node (Join-Path $PSScriptRoot 'probe-rm.mjs') $dir (Join-Path $Results "$Id.probe.json") } finally { $holder.Dispose() }
}
Invoke-Scenario 'win-witness' 'Agents' 'Agents' 'none'
Invoke-Scenario 'win-hold-perop' 'Agents' 'Agents' 'perop'
Invoke-Scenario 'win-hold-perop-sharedelete' 'Agents' 'Agents' 'perop-sharedelete'
Invoke-Scenario 'win-hold-persistent' 'Agents' 'Agents' 'persistent'
Invoke-Scenario 'win-nested-witness' 'Team/Agents' 'Team' 'none'
Invoke-Scenario 'win-nested-hold-leaf' 'Team/Agents' 'Team' 'perop'
Invoke-Scenario 'win-nested-hold-chain' 'Team/Agents' 'Team' 'perop-chain'
Invoke-RmProbe 'win-probe-held'
