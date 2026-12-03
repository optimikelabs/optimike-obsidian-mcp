# Write-perimeter race on Windows (NTFS). Synthetic vaults in a new directory
# created by this run only. Each scenario: a racer (Node, fs.renameSync =
# MoveFileExW, like Obsidian Desktop), the C# creator, then the independent
# observer (NTFS change journal replayed for the whole run) and a final
# inventory. Nothing outside the new work directory and
# -Results is written or removed.
param(
  [string]$Work = '',
  [ValidateRange(1, 20000)][int]$Count = 3000,
  [string]$Results = (Join-Path $PSScriptRoot 'results')
)
$ErrorActionPreference = 'Stop'
if (-not $Work) { $Work = Join-Path ([IO.Path]::GetTempPath()) ('write-perimeter-' + [guid]::NewGuid().ToString('N')) }
if (Test-Path -LiteralPath $Work) { throw "Work directory already exists, refusing to reuse it: $Work" }
New-Item -ItemType Directory $Work | Out-Null
New-Item -ItemType Directory -Force $Results | Out-Null
$dll = Join-Path $Work 'WinPerimeter.dll'
Add-Type -TypeDefinition (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'WinPerimeter.cs') -Raw -Encoding utf8) -OutputAssembly $dll -OutputType Library
Add-Type -Path $dll
$racer = Join-Path $PSScriptRoot 'racer.mjs'
$inventory = Join-Path $PSScriptRoot 'inventory.mjs'

function Join-Args([string[]]$Items) {
  ($Items | ForEach-Object { if ($_ -like '-*') { $_ } else { '"' + $_ + '"' } }) -join ' '
}
function Wait-File([string]$Path, $Process, [string]$What) {
  $deadline = (Get-Date).AddSeconds(60)
  while (-not (Test-Path -LiteralPath $Path)) {
    if ($Process.HasExited -or (Get-Date) -gt $deadline) { throw "$What did not start" }
    Start-Sleep -Milliseconds 20
  }
}

# Identity self-test (file, hard link, distinct file; two reading paths).
Write-Host ([WinPerimeter]::SelfTest((Join-Path $Work 'identity'), (Join-Path $Results 'win-identity.selftest.json')))

function Invoke-Scenario([string]$Id, [string]$Allowed, [string]$RenameRel, [string]$Hold, [string]$Mode = 'rename', [string]$Names = 'ascii') {
  $root = Join-Path $Work $Id
  if (Test-Path -LiteralPath $root) { throw "scenario directory already exists: $root" }
  $vault = Join-Path $root 'vault'
  $control = Join-Path $root 'control'
  New-Item -ItemType Directory (Join-Path $vault $Allowed), (Join-Path $vault 'Out'), $control | Out-Null
  Set-Content -LiteralPath (Join-Path $vault ($Allowed + '/seed.md')) -Value 'seed'
  # Observer: journal position and directory identities before the racer starts.
  $token = [WinPerimeter]::ObserverStart($vault, $Allowed)
  $stop = Join-Path $control 'stop'; $ready = Join-Path $control 'ready'
  $from = Join-Path $vault $RenameRel
  $to = Join-Path $vault ('Out/' + (Split-Path $RenameRel -Leaf))
  $racerOut = Join-Path $Results "$Id.racer.json"
  $proc = Start-Process -FilePath node -PassThru -NoNewWindow -ArgumentList (Join-Args @($racer, '--mode', $Mode, '--from', $from, '--to', $to, '--stop', $stop, '--ready', $ready, '--out', $racerOut))
  Wait-File $ready $proc "racer for $Id"
  Start-Sleep -Milliseconds 200
  $json = [WinPerimeter]::Run($vault, $Allowed, (Join-Path $root 'stage'), $Count, $Hold, $Names, 'win', (Join-Path $Results "$Id.creator.json"))
  New-Item -ItemType File $stop | Out-Null
  $proc.WaitForExit()
  node $inventory --vault $vault --allowed $Allowed --out (Join-Path $Results "$Id.inventory.json") | Out-Null
  Write-Host "$Id creator $json"
  Write-Host "$Id observer $([WinPerimeter]::ObserverFinish($token, $vault, $Allowed, 'note-', (Join-Path $Results "$Id.observer.json")))"
}

# Sync effect probe: the client's folder deletion call against a held
# directory, empty or with one note inside.
function Invoke-RmProbe([string]$Id, [bool]$WithContent) {
  $dir = Join-Path $Work "$Id/vault/Probe"
  New-Item -ItemType Directory $dir | Out-Null
  $content = ''
  if ($WithContent) { $content = Join-Path $dir 'note.md'; Set-Content -LiteralPath $content -Value 'note' }
  $holder = [WinPerimeter]::HoldOpen($dir, $false)
  try { node (Join-Path $PSScriptRoot 'probe-rm.mjs') $dir (Join-Path $Results "$Id.probe.json") $content } finally { $holder.Dispose() }
}

# Base topology: Agents renamed to Out/Agents and back.
Invoke-Scenario 'win-witness' 'Agents' 'Agents' 'none'
Invoke-Scenario 'win-hold-perop' 'Agents' 'Agents' 'perop'
Invoke-Scenario 'win-hold-perop-sharedelete' 'Agents' 'Agents' 'perop-sharedelete'
Invoke-Scenario 'win-hold-persistent' 'Agents' 'Agents' 'persistent'
# Nested: Team/Agents allowed, parent Team renamed.
Invoke-Scenario 'win-nested-witness' 'Team/Agents' 'Team' 'none'
Invoke-Scenario 'win-nested-hold-leaf' 'Team/Agents' 'Team' 'perop'
Invoke-Scenario 'win-nested-hold-chain' 'Team/Agents' 'Team' 'perop-chain'
# Variants of the effective settings, each with its own witness.
# Persistent holds are not deployable (they block the user's own renames), so
# the variants cover the per-creation hold only.
foreach ($h in @('none', 'perop')) {
  $suffix = if ($h -eq 'none') { 'witness' } else { "hold-$h" }
  Invoke-Scenario "win-sub-$suffix" 'Agents/Sub' 'Agents/Sub' $h
  Invoke-Scenario "win-delete-$suffix" 'Agents' 'Agents' $h 'delete'
  Invoke-Scenario "win-link-$suffix" 'Agents' 'Agents' $h 'link'
  Invoke-Scenario "win-unicode-$suffix" 'Agents' 'Agents' $h 'rename' 'unicode'
}
Invoke-RmProbe 'win-probe-held' $false
Invoke-RmProbe 'win-probe-held-content' $true
