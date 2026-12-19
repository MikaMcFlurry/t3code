# Shared paths and helpers for the T3 Code Mika fork scripts.
$ErrorActionPreference = 'Stop'

$T3Mika = [ordered]@{
  Repo            = Split-Path -Parent $PSScriptRoot
  Root            = 'D:\T3-Mika'
  Home            = 'D:\T3-Mika\home'
  AppData         = 'D:\T3-Mika\appdata'
  Backups         = 'D:\T3-Mika\backups'
  Temp            = 'D:\T3-Dev\_cache\tmp'
  VpEnv           = 'D:\T3-Dev\_tools\vite-plus\env.ps1'
  OfficialHome    = Join-Path $env:USERPROFILE '.t3'
  OfficialProfile = Join-Path $env:APPDATA 't3code-v2'
  OfficialExe     = Join-Path $env:LOCALAPPDATA 'Programs\t3code\T3 Code (Beta).exe'
  AppUserModelId  = 'com.mikamcflurry.t3code.mika'
  # "takeover" keeps the official identity (phone works unchanged, one app at a time);
  # "parallel" has its own identity (pair the phone once more, both apps can run).
  ModeFile        = 'D:\T3-Mika\mode.txt'
  OfficialPort    = 3773
}

function Get-T3MikaMode {
  if (Test-Path $T3Mika.ModeFile) { (Get-Content $T3Mika.ModeFile -Raw).Trim() } else { 'takeover' }
}

function Initialize-T3MikaToolchain {
  . $T3Mika.VpEnv
  New-Item -ItemType Directory -Force $T3Mika.Temp | Out-Null
  $env:TEMP = $T3Mika.Temp
  $env:TMP = $T3Mika.Temp
}

function Test-T3OfficialRunning {
  [bool](Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $T3Mika.OfficialExe })
}

function Test-T3MikaRunning {
  # The fork runs electron.exe from the repo checkout.
  $repo = $T3Mika.Repo
  [bool](Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($repo) })
}

# Highest DB migration a build knows, read from its Migrations.ts manifest.
function Get-T3MigrationHead([string]$GitRef) {
  $source = git -C $T3Mika.Repo show "${GitRef}:apps/server/src/persistence/Migrations.ts"
  if ($LASTEXITCODE -ne 0) { throw "Migrations.ts not found at $GitRef" }
  ($source | Select-String '^\s*\[(\d+),' | ForEach-Object { [int]$_.Matches[0].Groups[1].Value } |
    Measure-Object -Maximum).Maximum
}

# Highest migration recorded in a state database (read-only).
function Get-T3DatabaseHead([string]$DatabasePath) {
  if (-not (Test-Path $DatabasePath)) { return 0 }
  Initialize-T3MikaToolchain
  $script = "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1],{readOnly:true});const r=d.prepare('select max(migration_id) m from effect_sql_migrations').get();console.log(r.m??0)"
  [int](node -e $script $DatabasePath)
}

function Get-T3OfficialVersion {
  if (-not (Test-Path $T3Mika.OfficialExe)) { return $null }
  (Get-Item $T3Mika.OfficialExe).VersionInfo.ProductVersion -replace '\.0$', ''
}

# Mirror a directory; robocopy exit codes below 8 mean success.
function Copy-T3Directory([string]$From, [string]$To, [string[]]$ExcludeDirs = @(), [string[]]$ExcludeFiles = @()) {
  $robo = @($From, $To, '/MIR', '/R:1', '/W:1', '/NFL', '/NDL', '/NP', '/NJH')
  if ($ExcludeDirs.Count -gt 0) { $robo += '/XD'; $robo += $ExcludeDirs }
  # Excluded files are neither copied nor purged from the target.
  if ($ExcludeFiles.Count -gt 0) { $robo += '/XF'; $robo += $ExcludeFiles }
  robocopy @robo | Out-Host
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE): $From -> $To" }
  $global:LASTEXITCODE = 0
}

# Adopts the origin state of every local mika/* branch that another machine moved (an agent on an
# iMac resolving conflicts, say), so the next rebase and merge start from it instead of an old
# local copy. A branch keeps its local state when it has a commit origin lacks (compared by
# subject, because rebases change hashes). mika/main is generated: the newer commit wins.
# Run it while no mika/* branch is checked out here.
function Sync-T3MikaFromOrigin([switch]$RequireFetch) {
  git fetch -q origin
  if ($LASTEXITCODE -ne 0 -and $RequireFetch) { throw 'Ersatzstand ohne aktuellen Abruf von origin nicht sicher.' }
  if ($LASTEXITCODE -ne 0) { Write-Warning 'origin nicht erreichbar, lokale Branches bleiben.'; return }
  $remote = git for-each-ref --format='%(refname:short)' refs/remotes/origin/mika/
  foreach ($ref in $remote) {
    $branch = $ref.Substring('origin/'.Length)
    $theirs = git rev-parse $ref
    $ours = git rev-parse -q --verify "refs/heads/$branch" 2>$null
    if (-not $ours) { continue }
    if ($ours -eq $theirs) { continue }
    git merge-base --is-ancestor $theirs $ours
    if ($LASTEXITCODE -eq 0) { continue }
    $adopt = $false
    git merge-base --is-ancestor $ours $theirs
    if ($LASTEXITCODE -eq 0) {
      $adopt = $true
    } elseif ($branch -eq 'mika/main') {
      $adopt = [long](git log -1 --format=%ct $theirs) -gt [long](git log -1 --format=%ct $ours)
    } else {
      $baseOurs = git merge-base $ours upstream/main
      $baseTheirs = git merge-base $theirs upstream/main
      $theirSubjects = @(git log --no-merges --format=%s "$baseTheirs..$theirs")
      $missing = @(git log --no-merges --format=%s "$baseOurs..$ours" | Where-Object { $theirSubjects -notcontains $_ })
      $adopt = $missing.Count -eq 0
      if (-not $adopt) { Write-Warning "$branch hat lokale Commits, die origin fehlen; bleibt lokal: $($missing -join '; ')" }
    }
    if ($adopt) {
      git branch -f $branch $theirs 2>$null
      if ($LASTEXITCODE -ne 0) { Write-Warning "$branch ist woanders ausgecheckt; nicht Ã¼bernommen." }
    }
  }
}

# Pin the last published feature set. A PR head is intentionally older than the other heads.
function Get-T3MikaPublishedSnapshot([string[]]$Branches, [string[]]$PrHeads) {
  $main = git rev-parse -q --verify refs/remotes/origin/mika/main
  if (-not $main -or $main -ne (git rev-parse mika/main)) { return }
  $previous = git merge-base $main upstream/main
  if (-not $previous) { return }
  $base = $null
  $heads = @{}
  $changed = $false
  foreach ($branch in $Branches) {
    $head = git rev-parse -q --verify "refs/remotes/origin/$branch"
    if (-not $head) { return }
    $heads[$branch] = $head
    if ($PrHeads -contains $branch) { continue }
    $common = git merge-base $head upstream/main
    if (-not $common -or ($base -and $base -ne $common)) { return }
    $base = $common
    git merge-base --is-ancestor $head $main
    if ($LASTEXITCODE -eq 1) { $changed = $true }
    elseif ($LASTEXITCODE -ne 0) { return }
  }
  if (-not $base -or -not $changed) { return }
  git merge-base --is-ancestor $previous $base
  if ($LASTEXITCODE -ne 0) { return }
  foreach ($branch in $PrHeads) {
    if (-not $heads.ContainsKey($branch)) { continue }
    $common = git merge-base $heads[$branch] upstream/main
    if (-not $common) { return }
    git merge-base --is-ancestor $common $base
    if ($LASTEXITCODE -ne 0) { return }
  }
  return @{ Base = $base; Heads = $heads; Main = $main }
}

function Publish-T3MikaBuild([string]$Built) {
  $file = Join-Path (git rev-parse --git-common-dir) 't3mika-pending.json'
  if (-not (Test-Path $file)) { return }
  $plan = Get-Content $file -Raw | ConvertFrom-Json
  if ($plan.Result -ne $Built -or (git rev-parse HEAD) -ne $Built) { return }
  $leases = $plan.Leases
  $specs = $plan.Specs
  git push -q --atomic @leases origin @specs
  if ($LASTEXITCODE) { throw "Push von $Built fehlgeschlagen." }
  Remove-Item -LiteralPath $file
}
