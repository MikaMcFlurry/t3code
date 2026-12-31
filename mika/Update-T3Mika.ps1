<#
.SYNOPSIS
  Pulls the latest upstream T3 Code, replays every Mika branch on top and rebuilds.
.DESCRIPTION
  mika/main is regenerated each time: upstream main plus a merge of every branch in branches.txt.
  Feature branches are rebased onto upstream main so they stay ready for upstream pull requests.
  On a conflict the script stops, leaves the repo clean and names the branch; resolve it by hand
  or let an agent do it (see mika/README.md), then run the script again.
#>
param([switch]$SkipFetch, [switch]$NoBuild, [switch]$NoPush, [switch]$PublishedFallback)
. "$PSScriptRoot\T3Mika.Common.ps1"
Initialize-T3MikaToolchain
Set-Location $T3Mika.Repo

if ((Test-T3MikaRunning) -and -not $NoBuild) { throw 'Bitte zuerst T3 Code Mika beenden.' }
git config rerere.enabled true
git config rerere.autoUpdate true
if (git status --porcelain) { throw 'Es gibt uncommittete Änderungen im Fork. Bitte erst committen oder verwerfen.' }

if (-not $SkipFetch) {
  git fetch -q upstream --tags
  if ($LASTEXITCODE -ne 0) { throw 'Upstream konnte nicht abgerufen werden.' }
  git switch -q main
  if ($LASTEXITCODE -ne 0) { throw 'Checkout von main fehlgeschlagen.' }
  git merge -q --ff-only upstream/main
  if ($LASTEXITCODE -ne 0) { throw 'main lässt sich nicht vorspulen. main darf keine eigenen Commits haben.' }
  # Branch states another machine pushed (conflicts resolved on an iMac) replace stale local ones.
  Sync-T3MikaFromOrigin -RequireFetch:$PublishedFallback
}
$branches = git show mika/tooling:mika/branches.txt |
  ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') }
if ($LASTEXITCODE -ne 0 -or -not $branches) { throw 'Branchliste fehlt.' }

# Conflicts between the Mika branches are resolved once and the resolutions committed to
# mika/tooling (mika/rr-cache, see mika/README.md); rerere replays them below like resolutions made
# on this machine. Read them and the catalog merge driver from the branch: the working tree may not
# hold mika/ right now, and rebases of the feature branches run without it.
$gitCommon = (Resolve-Path (git rev-parse --git-common-dir)).Path
$rrTemp = Join-Path ([IO.Path]::GetTempPath()) "t3mika-rr-$PID"
New-Item -ItemType Directory -Force $rrTemp | Out-Null
try {
  $paths = @('mika/t3mika-merge-catalog.mjs')
  if (git ls-tree --name-only mika/tooling mika/rr-cache) { $paths += 'mika/rr-cache' }
  git archive -o (Join-Path $rrTemp 'tooling.tar') mika/tooling @paths
  tar -xf (Join-Path $rrTemp 'tooling.tar') -C $rrTemp
  Copy-Item (Join-Path $rrTemp 'mika\t3mika-merge-catalog.mjs') $gitCommon -Force
  if (Test-Path (Join-Path $rrTemp 'mika\rr-cache')) {
    Get-ChildItem (Join-Path $rrTemp 'mika\rr-cache') -Directory | ForEach-Object {
      $target = Join-Path $gitCommon "rr-cache\$($_.Name)"
      # One conflict id can have multiple resolutions (postimage, postimage.1, ...).
      foreach ($post in Get-ChildItem $_.FullName -File -Filter 'postimage*') {
        if (Test-Path (Join-Path $target $post.Name)) { continue }
        $pre = Join-Path $post.DirectoryName ($post.Name -replace '^postimage', 'preimage')
        New-Item -ItemType Directory -Force $target | Out-Null
        Copy-Item -LiteralPath $pre, $post.FullName -Destination $target -Force
      }
    }
  }
} finally {
  Remove-Item -Recurse -Force $rrTemp -ErrorAction SilentlyContinue
}
# agentContextBudget.json holds measured byte counts that every branch adding an MCP tool changes
# on the same lines. Merges keep mika/main's side; the exact-match budget test guards upstream CI only.
git config merge.t3mika-keep.name 'keep mika/main side'
git config merge.t3mika-keep.driver true
# The translation catalogs merge key by key: branches that add strings add them on neighbouring
# lines, which a line merge reports as a conflict. git runs drivers through sh: forward slashes.
$catalogDriver = (Join-Path $gitCommon 't3mika-merge-catalog.mjs') -replace '\\', '/'
git config merge.t3mika-catalog.name 'GT catalogs, key by key'
git config merge.t3mika-catalog.driver "node '$catalogDriver' %O %A %B %P"
$attributes = Join-Path $gitCommon 'info\attributes'
foreach ($rule in @(
    'apps/server/src/provider/agentContextBudget.json merge=t3mika-keep',
    'apps/*/src/i18n/translations/*.json merge=t3mika-catalog'
  )) {
  if (-not ((Test-Path $attributes) -and (Select-String -Quiet -SimpleMatch $rule $attributes))) {
    New-Item -ItemType Directory -Force (Split-Path $attributes) | Out-Null
    Add-Content $attributes $rule
  }
}

$lockBefore = git rev-parse 'mika/main:pnpm-lock.yaml' 2>$null
$mergeBase = 'main'
$mergeHeads = @{}
$failed = @()
foreach ($branch in $branches) {
  git switch -q $branch
  if ($LASTEXITCODE -ne 0) { throw "Checkout von $branch fehlgeschlagen." }
  # --update-refs carries stacked branches (e.g. auto-model under routine-auto) along.
  git rebase -q --update-refs main 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) {
    git rebase --abort
    if ($LASTEXITCODE -ne 0) { throw "Rebase von $branch konnte nicht sauber beendet werden." }
    $failed += $branch
    Write-Warning "Konflikt beim Rebase von $branch auf das neue upstream main."
    continue
  }
}
# Branches with an open upstream PR of their own: rebased here, never pushed.
$prHeads = @()
if ($failed.Count -gt 0) {
  git switch -q mika/main
  $reason = "Rebase gestoppt. Konflikte in: $($failed -join ', ')."
  if ($LASTEXITCODE -ne 0 -or -not $PublishedFallback -or -not $NoBuild -or $SkipFetch -or $NoPush) {
    throw $reason
  }
  $snapshot = Get-T3MikaPublishedSnapshot $branches $prHeads
  if (-not $snapshot) { throw "$reason Kein neuer gemeinsamer Stand auf origin." }
  $mergeBase = $snapshot.Base
  $mergeHeads = $snapshot.Heads
  Write-Warning "$reason Versuche den veröffentlichten Stand auf $mergeBase."
}

# Merge in a worktree of its own with current dependencies: the commit hooks lint against
# node_modules, and the app's node_modules are only refreshed while the app is closed.
$mergeDir = Join-Path (Split-Path $T3Mika.Repo) 'wt\t3mika-merge'
if (-not (Test-Path (Join-Path $mergeDir '.git'))) {
  git worktree prune
  git worktree add -q --detach $mergeDir main
}
Push-Location $mergeDir
try {
  git merge --abort 2>$null
  git checkout -q --force --detach $mergeBase
  if ($LASTEXITCODE -ne 0) { throw "Merge-Basis $mergeBase nicht verfügbar." }
  git clean -qfd
  vp i *> $null
  foreach ($branch in $branches) {
    $lock = git rev-parse 'HEAD:pnpm-lock.yaml'
    $head = $mergeHeads[$branch] ?? $branch
    git merge -q --no-ff $head -m "merge: $branch"
    $merged = $LASTEXITCODE -eq 0
    # rerere replays conflict resolutions recorded on earlier updates; commit when none remain.
    if (-not $merged -and (git rev-parse -q --verify MERGE_HEAD) -and -not (git diff --name-only --diff-filter=U)) {
      # A branch that changes dependencies needs them installed before the hooked commit.
      if ($lock -ne (git rev-parse ':pnpm-lock.yaml')) { vp i *> $null }
      git add -A
      git commit -q --no-edit
      $merged = $LASTEXITCODE -eq 0
    }
    if (-not $merged) {
      git merge --abort
      throw "Die Branches vertragen sich untereinander nicht ($branch). Build unverändert."
    }
    if ($lock -ne (git rev-parse 'HEAD:pnpm-lock.yaml')) { vp i *> $null }
  }
  $result = git rev-parse HEAD
} finally {
  Pop-Location
}
git switch -q mika/main
if ($LASTEXITCODE -ne 0 -or (git status --porcelain)) { throw 'mika/main nicht sauber ausgecheckt.' }
if ($failed.Count -gt 0) {
  # Keep the conflict visible to SafeUpdate. It builds a changed mika/main after catching this.
  if ((git rev-parse "$result^{tree}") -eq (git rev-parse 'mika/main^{tree}')) { throw $reason }
}

# SafeUpdate may defer the build to another timer tick. Freeze both sides of every
# refspec now so a later fetch or a local edit cannot change what gets published.
$pending = Join-Path $gitCommon 't3mika-pending.json'
if ($NoPush) {
  Remove-Item $pending -ErrorAction SilentlyContinue
} else {
  $refs = [ordered]@{ 'mika/main' = $result }
  if (!$failed.Count) {
    if (-not $SkipFetch) { $refs['main'] = git rev-parse main }
    git for-each-ref --merged=$result --format='%(refname:short) %(objectname)' refs/heads/mika/ |
      ForEach-Object {
        $name, $sha = $_ -split ' '
        if ($name -ne 'mika/main' -and $prHeads -notcontains $name) { $refs[$name] = $sha }
      }
    if ($LASTEXITCODE -ne 0) { throw 'Branchstand unvollständig.' }
  }
  $leases = foreach ($name in $refs.Keys) {
    if ($name -eq 'main') { continue } # Fast-forward only.
    $old = git rev-parse -q --verify "refs/remotes/origin/$name" 2>$null
    if ($failed.Count) { $old = $snapshot.Main }
    "--force-with-lease=refs/heads/${name}:$old"
  }
  $specs = foreach ($name in $refs.Keys) { "$($refs[$name]):refs/heads/$name" }
  @{ Result = $result; Leases = @($leases); Specs = @($specs) } |
    ConvertTo-Json | Set-Content "$pending.tmp"
  Move-Item -LiteralPath "$pending.tmp" -Destination $pending -Force
}
git reset -q --hard $result
if ($LASTEXITCODE -ne 0) { throw 'mika/main konnte nicht aktualisiert werden.' }
if ($failed.Count -gt 0) { throw "$reason Ersatzstand $result auf Basis $mergeBase bereit." }

if ($NoBuild) { return }
if ($lockBefore -ne (git rev-parse 'mika/main:pnpm-lock.yaml')) { vp i; if ($LASTEXITCODE) { throw 'Installation fehlgeschlagen.' } }
vp run build:desktop
if ($LASTEXITCODE -ne 0) { throw 'Build fehlgeschlagen. Die letzte funktionierende Version: git log mika/main@{1}.' }
if (-not $NoPush) { Publish-T3MikaBuild $result }
Write-Host "T3 Code Mika ist aktuell: $(git log -1 --format='%h %s' main)"
