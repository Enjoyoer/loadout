# Fleet auto-update, Windows (owner rule 2026-12-14): every stack tool on this host goes to its latest stable release
# automatically. Per tool: compare installed with latest, keep the replaced version as the one backup, upgrade,
# health-check, roll back once on failure, then send the owning PM one line per failure or rollback. Silent on success.
#   powershell -NoProfile -ExecutionPolicy Bypass -File update.ps1 plan|run [tool ...]
# Tools: claude codex pi agy cursor mcporter node paseo rustdesk tailscale winget msys2. Run elevated except for msys2 (standard user).
# Stop: create <state>\STOP, or make the fleet's auto-update\switch.json say anything but "apply": "allowed".
# Optional env: UPDATE_HOST_ALIAS (host label in policy messages),
# UPDATE_PM_HOST (ssh://<alias> of the PM's daemon), UPDATE_PM_PROJECT (default config),
# UPDATE_PASEO_HOOK (a .ps1 run with the new Paseo install folder and version before the switch, for local patches).
param([string]$Mode = 'plan', [Parameter(ValueFromRemainingArguments = $true)][string[]]$Only = @())
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; $env:DISABLE_AUTOUPDATER = '1'
$LA = $env:LOCALAPPDATA; $St = "$LA\loadout\update"; $B = "$St\backup"; $S = "$St\stage"; $Log = "$St\update.log"
New-Item -ItemType Directory -Force $B, $S | Out-Null
function Log($m) { Add-Content $Log ('{0} {1}' -f [DateTime]::UtcNow.ToString('s'), $m) }
function Say($m, $p = $(if ($env:UPDATE_PM_PROJECT) { $env:UPDATE_PM_PROJECT } else { 'config' })) { Add-Content "$St\outbox.$p" "[auto-update $env:COMPUTERNAME] $m"; Log "say: $m" }
function Has($f, $line) { (Test-Path $f) -and @(Get-Content $f) -contains $line }
function Once($k, $m) { if (-not (Has "$St\said" $k)) { Add-Content "$St\said" $k; Say $m } }
$skips = @{}
function Skip-Package($package,$reason,$key=$reason) {
  Log ("$package ($reason)" -replace '[\r\n]+',' ')
  $id = ($package -split ' ',2)[0]
  $skips["$id ($key)"] = $true
  if ($Mode -eq 'plan') { "$package skip: $key" }
}
function Save-Skips($source) {
  $dir = [IO.Directory]::CreateDirectory("$St\skips.d").FullName
  [IO.File]::WriteAllLines("$dir\$source",[string[]]@($skips.Keys))
}
function Send-Skips {
  $last = "$St\skip-summary"
  if (Recent $last 86400) { return }
  $union = @(foreach ($source in 'run','winget.machine','winget.user','msys2') {
    $path = "$St\skips.d\$source"
    if (Test-Path $path) { [IO.File]::ReadAllLines($path) }
  })
  $items = @($union | Sort-Object -Unique)
  if (-not $items.Count) { return }
  $line = $items -join '; '
  if ((Test-Path $last) -and [IO.File]::ReadAllText($last) -ceq $line) { return }
  Say "$($items.Count) packages not updated: $line"
  [IO.File]::WriteAllText($last,$line)
}
function X {  # X EXE ARGS: a native command; throws on a nonzero exit (PS 5.1 makes native stderr an error under Stop).
  # No named parameters, so an argument such as -e can never bind to one.
  $exe = $args[0]; $rest = @($args | Select-Object -Skip 1); $ErrorActionPreference = 'Continue'; $o = @(& $exe @rest 2>&1 | ForEach-Object { "$_" })
  if ($LASTEXITCODE) { throw "$exe $($rest -join ' ') exit ${LASTEXITCODE}: $($o | Select-Object -Last 1)" }; $o
}
function Newer($a, $b) { try { [version]$a -gt [version]$b } catch { $false } }
function Sha($f) { (Get-FileHash $f -Algorithm SHA256).Hash.ToLower() }
function Get-File($url, $out, $sum) { X curl.exe -fsSL --max-time 900 -o $out $url | Out-Null; if ($sum -and (Sha $out) -ne $sum.ToLower()) { Remove-Item $out; throw "checksum mismatch $url" } }
function Gh-Latest($repo) { (Version-Get "https://api.github.com/repos/$repo/releases/latest" | ConvertFrom-Json).tag_name -replace '^v' }
Add-Type -AssemblyName System.Net.Http
$http = [Net.Http.HttpClient]::new()
$http.Timeout = [TimeSpan]::FromSeconds(30)
$http.DefaultRequestHeaders.UserAgent.ParseAdd('loadout-updater/1.0')
function Recent($path, $seconds) {
  [IO.File]::GetLastWriteTimeUtc($path) -gt [DateTime]::UtcNow.AddSeconds(-$seconds)
}
function Version-Get($url) {
  $hash = [Security.Cryptography.SHA256]::Create()
  try { $key = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($url))) } finally { $hash.Dispose() }
  $file = Join-Path $St "version.$key"
  $cached = $null
  if (Recent $file 21600) {
    try {
      $entry = Get-Content $file -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($entry.PSObject.Properties['body'] -and $entry.body -is [string] -and $entry.body.Length) { $cached = $entry }
    } catch { $cached = $null }
    if (-not $cached) { Remove-Item $file -ErrorAction SilentlyContinue }
  }
  $res = $null
  try {
    # Only a failed conditional fetch gets a second, unconditional attempt.
    for ($attempt = 0; $attempt -lt 2; $attempt++) {
      $req = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, $url)
      try {
        if ($cached) { $req.Headers.Add($cached.header, [string]$cached.value) }
        $res = $http.SendAsync($req).GetAwaiter().GetResult()
        if ($res.StatusCode -eq 304 -and $cached) { return $cached.body }
        if ($res.StatusCode -ne 200) { throw "metadata HTTP $($res.StatusCode)" }
        $body = $res.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        if (-not $body) { throw 'empty metadata' }
        break
      } catch {
        if (-not $cached) { throw }
        if ($res) { $res.Dispose(); $res = $null }
        $cached = $null
        Remove-Item $file -ErrorAction SilentlyContinue
      } finally { $req.Dispose() }
    }
    if ($res.Headers.ETag) { $header = 'If-None-Match'; $value = $res.Headers.ETag.ToString() }
    elseif ($res.Content.Headers.LastModified) {
      $header = 'If-Modified-Since'; $value = $res.Content.Headers.LastModified.ToString('R')
    } else { Remove-Item $file -ErrorAction SilentlyContinue; return $body }
    $snapshot = @{ header = $header; value = $value; body = $body } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText("$file.$PID", $snapshot)
    Move-Item "$file.$PID" $file -Force
    $body
  } finally { if ($res) { $res.Dispose() } }
}
function Gh-Get($repo, $tag, $name, $out) {  # a release asset, checked against GitHub's sha256 digest
  $a = (Invoke-RestMethod "https://api.github.com/repos/$repo/releases/tags/$tag" -TimeoutSec 30).assets | Where-Object name -eq $name
  if (-not (Test-Path $out)) { Get-File "https://github.com/$repo/releases/download/$tag/$name" $out ($a.digest -replace '^sha256:') }
}
function Msi($verb, $f) {  # /i or /x, silent; Restart Manager off so running Node or Paseo processes are not closed
  $flags = @($verb, "`"$f`"", '/qn', '/norestart', 'MSIRESTARTMANAGERCONTROL=Disable')
  if ($f -like '*\tailscale-setup-*.msi') { $flags += 'TS_NOLAUNCH=1' }
  $p = Start-Process msiexec.exe -WindowStyle Hidden -ArgumentList $flags -Wait -PassThru
  if ($p.ExitCode -notin 0, 3010) { throw "msiexec $verb $f exit $($p.ExitCode)" }
}
function Swap($live, $saved) {  # put $saved at $live; a running exe can be renamed but not overwritten
  $old = "$St\stage\$(Split-Path $live -Leaf).$([DateTime]::Now.Ticks).old"
  if (Test-Path $live) { Move-Item $live $old }
  Copy-Item $saved $live
  Remove-Item -LiteralPath $old -ErrorAction SilentlyContinue
}
function Later($why) { throw "LATER: $why" }
function Busy($pat) { @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match $pat }).Count -gt 0 }
$NodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source

# Claude Code: the vendor binary at ~\.local\bin\claude.exe; the replaced binary is the backup.
$CL = "$env:USERPROFILE\.local\bin\claude.exe"; $CLU = 'https://downloads.claude.ai/claude-code-releases'
$claude = @{
  cur = { if (Test-Path $CL) { ((X $CL --version) -split ' ')[0] } }
  new = { "$(Version-Get "$CLU/latest")".Trim() }
  stage = { param($c, $n) $m = Invoke-RestMethod "$CLU/$n/manifest.json" -TimeoutSec 30; if ($m.version -ne $n) { throw 'manifest is for another version' }
    Remove-Item "$S\claude.exe" -ErrorAction SilentlyContinue; Get-File "$CLU/$n/win32-x64/claude.exe" "$S\claude.exe" $m.platforms.'win32-x64'.checksum; Copy-Item $CL "$B\claude.exe" }
  apply = { param($c, $n) Swap $CL "$S\claude.exe" }
  ok = { param($v) if ("$(X $CL --version)" -ne "$v (Claude Code)") { throw "claude --version is not $v" } }
  back = { param($c, $n) Swap $CL "$B\claude.exe" }
}

# Codex CLI: npm global; the replaced package folder (with its platform binary) is the backup. Not while one runs.
$CXD = "$env:APPDATA\npm\node_modules\@openai\codex"
$codex = @{
  cur = { if (Test-Path $CXD) { ((X codex.cmd --version) -split ' ')[1] } }
  new = { X npm.cmd view '@openai/codex' version }
  stage = { param($c, $n) if (Busy '(?:[\\/]codex[\\/]bin[\\/]codex\.js|codex-win32-x64.*codex\.exe|codex-send)') { Later 'codex running' }; Copy-Item $CXD "$B\codex" -Recurse }
  apply = { param($c, $n)
    X npm.cmd install -g --no-audit --no-fund "@openai/codex@$n" | Out-Null }
  ok = { param($v) if ("$(X codex.cmd --version)" -ne "codex-cli $v") { throw "codex --version is not $v" }; X codex.cmd exec --help | Out-Null }
  back = { param($c, $n) Remove-Tree $CXD; Copy-Item "$B\codex" $CXD -Recurse }
}

# Outside CLI health/rollback: replacing a managed package can interrupt work even after an idle check.
function Check-CodexParity {
  $last = "$St\codex-parity.alert"
  $issue = $null
  try {
    $root = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { "$env:USERPROFILE\.codex" }
    # A stopped server also fails the version probe. Skip only when both installation and state are absent.
    $present = $false
    foreach ($dir in 'packages\app-server-daemon', 'app-server-daemon') {
      try { Get-Item -LiteralPath "$root\$dir" -Force -ErrorAction Stop | Out-Null; $present = $true; break }
      catch [System.Management.Automation.ItemNotFoundException] { continue }
    }
    if ($present) {
      if ("$(X codex.cmd --version)" -cnotmatch '\Acodex-cli (\d+\.\d+\.\d+)\z') { throw 'unknown CLI' }
      $installed = $Matches[1]
      $d = ((X codex.cmd app-server daemon version) -join "`n") | ConvertFrom-Json
      $versions = @($installed, $d.cliVersion, $d.managedCodexVersion, $d.appServerVersion)
      foreach ($v in $versions) {
        if ($v -isnot [string] -or $v -cnotmatch '\A\d+\.\d+\.\d+\z') { throw 'unknown version' }
      }
      if ($d.status -isnot [string] -or $d.status -cne 'running' -or $d.backend -isnot [string] -or $d.backend -cne 'pid') { throw 'unconfirmed managed server' }
      $summary = "status=running installed=$installed cliVersion=$($d.cliVersion) managedCodexVersion=$($d.managedCodexVersion) appServerVersion=$($d.appServerVersion)"
      Log "codex daemon $summary"
      if (@($versions -cne $installed).Count) { $issue = "version drift: $summary" }
    }
  } catch { $issue = 'parity unknown (stopped, unmanaged or unreadable)' }
  if (-not $issue) {
    if (Test-Path $last) { Remove-Item $last }
  } elseif (-not (Has $last $issue)) {
    Say "codex daemon $issue; inspect 'codex app-server daemon version' as the non-elevated owner. Leave stopped servers stopped; obtain approval before repair." 'config'
    Set-Content $last $issue
  }
}

# Private npm prefix; switch the version pointer only after the staged CLI runs.
$MP = "$env:USERPROFILE\.local\share\loadout\mcporter"
function Set-MpVersion($v) {
  [IO.File]::WriteAllText("$MP\current.new", "$v"); [IO.File]::Replace("$MP\current.new", "$MP\current", "$MP\previous")
}
$mcporter = @{
  cur = { if (Test-Path "$MP\current") { (Get-Content "$MP\current" -Raw).Trim() } }
  new = { X npm.cmd view mcporter version }
  stage = { param($c, $n)
    if (Test-Path "$MP\stage") { Remove-Tree "$MP\stage" }
    X npm.cmd install --prefix "$MP\stage" --ignore-scripts --no-audit --no-fund "mcporter@$n" | Out-Null
    if ("$(X "$MP\stage\node_modules\.bin\mcporter.cmd" --version)" -ne $n) { throw 'staged mcporter version mismatch' }
    if (Test-Path "$MP\v$n") { throw 'mcporter destination already exists' }
    Move-Item "$MP\stage" "$MP\v$n"
  }
  apply = { param($c, $n) Set-MpVersion $n }
  ok = { param($v) if ((& $mcporter.cur) -ne $v -or "$(X "$MP\v$v\node_modules\.bin\mcporter.cmd" --version)" -ne $v) { throw 'mcporter version mismatch' } }
  back = { param($c, $n) Set-MpVersion $c }
}

# Pi: the Loadout Pi root holds one app-<v> folder per version; the one-line file pi-app selects one (else app\).
$PIR = Get-ChildItem "$LA\loadout\pi-*" -Directory -ErrorAction SilentlyContinue | Where-Object Name -match '^pi-\d+(\.\d+)+$' | Sort-Object { [version]($_.Name -replace '^pi-') } | Select-Object -Last 1 -ExpandProperty FullName
$PIP = 'node_modules\@earendil-works\pi-coding-agent'
function Pi-App { $a = if (Test-Path "$PIR\pi-app") { (Get-Content "$PIR\pi-app" -Raw).Trim() } else { 'app' }; "$PIR\$a" }
function Pi-Point($v) { if (Test-Path "$PIR\app-$v") { [IO.File]::WriteAllText("$PIR\pi-app.new", "app-$v`n"); Move-Item "$PIR\pi-app.new" "$PIR\pi-app" -Force } else { Remove-Item "$PIR\pi-app" } }
function Rpc($exe, [string[]]$a) {  # Pi answers get_state with this host's agent folder
  $i = New-Object Diagnostics.ProcessStartInfo $exe, (($a + '--mode', 'rpc' | ForEach-Object { "`"$_`"" }) -join ' ')
  $i.UseShellExecute = $false; $i.CreateNoWindow = $true; $i.RedirectStandardInput = $true; $i.RedirectStandardOutput = $true; $i.WorkingDirectory = $S
  $i.EnvironmentVariables['PI_CODING_AGENT_DIR'] = "$PIR\agent"; $i.EnvironmentVariables.Remove('PASEO_AGENT_ID')
  $p = [Diagnostics.Process]::Start($i); $p.StandardInput.WriteLine('{"id":"1","type":"get_state"}'); $p.StandardInput.Close()
  $o = $p.StandardOutput.ReadToEndAsync(); if (-not $p.WaitForExit(120000)) { $p.Kill(); throw 'pi rpc timed out' }
  if ($o.Result -notmatch '"command":"get_state","success":true') { throw 'pi rpc get_state failed' }
}
$pi = @{
  cur = { if ($PIR) { (Get-Content "$(Pi-App)\$PIP\package.json" -Raw | ConvertFrom-Json).version } }
  new = { X npm.cmd view '@earendil-works/pi-coding-agent' version }
  stage = { param($c, $n) $a = "$PIR\app-$n"
    if (-not (Test-Path $a)) {
      if (Test-Path "$a.stage") { Remove-Tree "$a.stage" }; New-Item -ItemType Directory "$a.stage" | Out-Null
      [IO.File]::WriteAllText("$a.stage\package.json", "{`"name`":`"loadout-pi-app`",`"version`":`"$n`",`"private`":true,`"dependencies`":{`"@earendil-works/pi-coding-agent`":`"$n`"}}")
      Push-Location "$a.stage"; try { X npm.cmd install --ignore-scripts --no-audit --no-fund | Out-Null } finally { Pop-Location }; Move-Item "$a.stage" $a
    }
    Rpc $NodeExe "$a\$PIP\dist\bundle\cli.js", '--no-session' }
  apply = { param($c, $n) Pi-Point $n }
  ok = { param($v) if ((& $pi.cur) -ne $v) { throw "Pi is not $v" }; Rpc $NodeExe "$PIR\launch.mjs" }
  back = { param($c, $n) Pi-Point $c }
}

# Antigravity CLI: updates itself; the copy kept in the backup folder is the backup.
$AG = "$LA\agy\bin\agy.exe"
# Cursor CLI: its launcher runs the newest folder in versions\ (YYYY.MM.DD-commit); versions compare by date, and
# rollback removes the new folder so the kept one is newest again.
$CU = "$LA\cursor-agent"
$cursorPattern = '^[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9a-f]+$'
function Cursor-Version { "$(X "$CU\cursor-agent.cmd" --version)".Trim() }
$cursor = @{
  cur = { if (Test-Path "$CU\cursor-agent.cmd") { ((Cursor-Version) -split '-')[0] } }
  new = { if ((Version-Get 'https://cursor.com/install?win32=true') -match "\`$version = '([\d.]+)-") { $Matches[1] } }
  stage = { param($c, $n) if (Busy 'cursor-agent[\\/]versions') { Later 'cursor-agent running' } }
  apply = { param($c, $n) Invoke-Expression (Invoke-RestMethod 'https://cursor.com/install?win32=true' -TimeoutSec 60) }
  ok = { param($v) if ((& $cursor.cur) -ne $v) { throw "cursor-agent is not $v" } }
  back = { param($c, $n)
    foreach ($item in Get-ChildItem -LiteralPath "$CU\versions" -Directory -Force) {
      if ($item.Name -cnotmatch $cursorPattern -or !$item.Name.StartsWith("$n-") -or $item.Name -in $cursorBefore) { continue }
      if (In-Use $item.FullName) { throw 'Cursor install busy' }
      Remove-Tree $item.FullName
    } }
}

$agy = @{
  cur = { if (Test-Path $AG) { ("$(X $AG --version)" -split ' ')[0] } }
  new = { if ("$(Version-Get https://antigravity-cli-auto-updater-974169037036.us-central1.run.app)" -match 'Stable Version: (\d[\d.]*\d)') { $Matches[1] } }
  stage = { param($c, $n) Copy-Item $AG "$B\agy.exe" }
  apply = { param($c, $n) X $AG update | Out-Null }
  ok = { param($v) if ((& $agy.cur) -ne $v) { throw "agy is not $v" } }
  back = { param($c, $n) Swap $AG "$B\agy.exe" }
}

# Node (latest LTS) from the official MSI; the replaced version's MSI is the backup. The MSI stops every running node.exe,
# so the Paseo daemon is stopped before it and started after it; health loads each native package of the Paseo install,
# starts Pi and needs the daemon reachable again.
function Paseo-Root { $shim = Get-Content "$env:APPDATA\npm\paseo.cmd" -Raw; if ($shim -match '(?i)(\\paseo-[\d.]+\\release)') { "$LA$($Matches[1])" } }
function Daemon-Stop { if (Get-ScheduledTask -TaskName paseo-daemon -ErrorAction SilentlyContinue) {
    try { X paseo.cmd daemon stop | Out-Null } catch { Log "daemon stop: $_" }; Stop-ScheduledTask -TaskName paseo-daemon } }
function Daemon-Start { if (Get-ScheduledTask -TaskName paseo-daemon -ErrorAction SilentlyContinue) { Start-ScheduledTask -TaskName paseo-daemon } }
function Daemon-Ok { if (-not (Get-ScheduledTask -TaskName paseo-daemon -ErrorAction SilentlyContinue)) { return }
  for ($i = 0; $i -lt 36; $i++) { try { if ((X paseo.cmd daemon status --json | Out-String | ConvertFrom-Json).connectedDaemon -eq 'reachable') { return } } catch { }; Start-Sleep 5 }
  throw 'Paseo daemon not reachable' }
function Daemon-Heal($limit = 180) {  # any installer may stop node.exe: the daemon must answer again before a tool counts as done
  if (-not (Get-ScheduledTask -TaskName paseo-daemon -ErrorAction SilentlyContinue)) { return }
  try { if ((X paseo.cmd daemon status --json | Out-String | ConvertFrom-Json).connectedDaemon -eq 'reachable') { return } } catch { }
  Log 'Paseo daemon not reachable; starting paseo-daemon'
  $timer = [Diagnostics.Stopwatch]::StartNew(); Start-ScheduledTask -TaskName paseo-daemon; Daemon-Ok
  if ($timer.Elapsed.TotalSeconds -gt $limit) { throw 'Paseo startup deadline exceeded' } }
function Node-Msi($v, $dir) { $f = "node-v$v-x64.msi"; if (-not (Test-Path "$dir\$f")) {
    $sum = ((Invoke-RestMethod "https://nodejs.org/dist/v$v/SHASUMS256.txt" -TimeoutSec 30) -split "`n" | Where-Object { $_ -match " $f$" }) -split ' ' | Select-Object -First 1
    Get-File "https://nodejs.org/dist/v$v/$f" "$dir\$f" $sum }; "$dir\$f" }
function Install-NodeMsi($file) {
  Msi '/i' $file
  # MSI may preserve both image timestamps. Record completion before restarting the daemon.
  try { Set-Content "$St\node-msi.utc" ([DateTime]::UtcNow.ToFileTimeUtc()) }
  catch { Log 'Node MSI completion time unavailable' }
}
function Node-ImageVersion($file) {
  try {
    $info = $file.VersionInfo
    foreach ($value in $info.ProductVersion, $info.FileVersion) {
      if ($value -match '^v?([0-9]+\.[0-9]+\.[0-9]+)(?:\.0)?$') { return [version]$Matches[1] }
    }
  } catch { }
}
function Check-NodeRuntime {
  $last = "$St\node-runtime.alert"
  $issues = @(
    try {
      $disk = Get-Item -LiteralPath $NodeExe
      $managed = Node-ImageVersion $disk
      # Only read file metadata on fixed drives. Never run discovered images or resolve task paths.
      $versions = @{}
      try {
        $fixed = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -Property DeviceID -OperationTimeoutSec 10 |
          Select-Object -ExpandProperty DeviceID)
      } catch { $fixed = @() }
      $stamp = if ($disk.CreationTimeUtc -gt $disk.LastWriteTimeUtc) { $disk.CreationTimeUtc } else { $disk.LastWriteTimeUtc }
      if (Test-Path "$St\node-msi.utc") {
        $installed = [DateTime]::FromFileTimeUtc([long](Get-Content "$St\node-msi.utc" -Raw))
        if ($installed -gt $stamp) { $stamp = $installed }
      }
      Get-CimInstance Win32_Process -Filter "Name='node.exe'" -Property ProcessId,ExecutablePath,CreationDate -OperationTimeoutSec 10 |
        Select-Object -First 4097 | ForEach-Object -Begin { $count = 0 } -Process {
          if (++$count -gt 4096) { throw 'limit' }
          $who = "PID $([int]$_.ProcessId)"
          if (-not $_.ExecutablePath) { "$who mapping unreadable" }
          elseif ($_.ExecutablePath -ne $NodeExe) {
            $path = $_.ExecutablePath
            if (-not $versions.ContainsKey($path)) {
              $versions[$path] = $null
              if ($managed -and $path -match '^([a-z]:)\\(?:[^:]+\\)?node\.exe$' -and $fixed -contains $Matches[1]) {
                try { $versions[$path] = Node-ImageVersion (Get-Item -LiteralPath $path -ErrorAction Stop) } catch { }
              }
            }
            $version = $versions[$path]
            if (-not $version) { "$who alternate Node path, version unknown" }
            elseif ($version.Major -eq $managed.Major -and $version -lt $managed) { "$who alternate Node $version older than managed $managed" }
            else { Log "Node: $who alternate Node $version (managed $managed), informational" }
          }
          elseif (-not $_.CreationDate) { "$who start time unreadable" }
          elseif ($_.CreationDate.ToUniversalTime() -lt $stamp) { "$who potentially stale: started before managed MSI completion, image creation or write" }
        }
    } catch { 'process inspection incomplete' }
    try {
      Get-CimInstance -Namespace Root\Microsoft\Windows\TaskScheduler -ClassName MSFT_ScheduledTask -Filter "State <> 1" -Property TaskPath,TaskName,Actions -OperationTimeoutSec 10 |
        Select-Object -First 4097 | ForEach-Object -Begin { $count = 0 } -Process {
          if (++$count -gt 4096) { throw 'limit' }
          $task = ("$($_.TaskPath)$($_.TaskName)" -replace '[^a-zA-Z0-9_.\\-]', '_') -replace '^(.{160}).+$', '$1'
          foreach ($action in $_.Actions) {
            if (-not $action.PSObject.Properties['Execute']) { continue }
            $exe = ([string]$action.Execute).Trim('"')
            if ($exe -notmatch '(?:^|[\\/])(node|npm|npx)(?:\.exe|\.cmd|\.ps1)?$') { continue }
            $tool = $Matches[1].ToLowerInvariant()
            if ($exe -eq $NodeExe -or ($tool -ne 'node' -and $exe -eq "$(Split-Path $NodeExe)\$tool.cmd")) { continue }
            if ($exe -match '^[a-z]:[\\/]') { "task $task potential alternate $tool binding" }
            else { "task $task unresolved $tool binding; check task account PATH" }
          }
        }
    } catch { 'task inspection incomplete' }
  )
  $previous = @(if (Test-Path $last) { Get-Content $last })
  $issues = @($issues | Sort-Object -Unique)
  $fresh = @($issues | Where-Object { $previous -notcontains $_ })
  if ($fresh.Count) {
    $summary = ($fresh | Select-Object -First 16) -join '; '
    if ($fresh.Count -gt 16) { $summary += '; additional findings in node-runtime.alert' }
    Say "Node: $summary. Owner: verify images and task bindings against managed Node; correct pins and use owner-approved idle restarts only." 'config'
  }
  if ($issues -contains 'process inspection incomplete') { $issues += @($previous -match '^PID ') }
  if ($issues -contains 'task inspection incomplete') { $issues += @($previous -match '^task \\') }
  Set-Content $last @($issues | Sort-Object -Unique)
}
$node = @{
  cur = { if ($NodeExe) { "$(X $NodeExe --version)".TrimStart('v') } }
  new = { ((Version-Get https://nodejs.org/dist/index.json | ConvertFrom-Json) | Where-Object { $_.lts -and $_.version -notmatch '-' } | Select-Object -First 1).version.TrimStart('v') }
  stage = { param($c, $n) Node-Msi $c $B | Out-Null; Node-Msi $n $S | Out-Null }
  apply = { param($c, $n) Daemon-Stop; try { Install-NodeMsi "$S\node-v$n-x64.msi" } finally { Daemon-Start } }
  ok = { param($v) if ("$(X $NodeExe --version)" -ne "v$v") { throw "node is not $v" }; X npm.cmd --version | Out-Null
    $r = Paseo-Root; if ($r) { Get-ChildItem $r -Recurse -Filter *.node | ForEach-Object { $_.FullName -replace '^(.*\\node_modules\\(@[^\\]+\\)?[^\\]+)\\.*$', '$1' } |
        Sort-Object -Unique | ForEach-Object { X $NodeExe -e 'require(process.argv[1])' $_ | Out-Null } }
    if ($PIR) { Rpc $NodeExe "$PIR\launch.mjs" }; Daemon-Ok }
  back = { param($c, $n) Daemon-Stop; try { Msi '/x' "$S\node-v$n-x64.msi"; Install-NodeMsi "$B\node-v$c-x64.msi" } finally { Daemon-Start } }
}

# Paseo: an npm install per version in %LOCALAPPDATA%\paseo-<v>\release; the paseo-daemon task's arguments and the npm
# shims point at one. Health: reachable, the version, Pi models, plugins running.
function PCli($v) { $ErrorActionPreference = 'Continue'; (& $NodeExe --disable-warning=DEP0040 "$LA\paseo-$v\release\node_modules\@getpaseo\cli\bin\paseo" @args 2>$null) -join "`n" }
function PSwitch($from, $to) {
  PCli $from daemon stop | Out-Null; Stop-ScheduledTask -TaskName paseo-daemon
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'paseo' -and $_.CommandLine -match 'daemon run' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep 5; $a = (Get-ScheduledTask -TaskName paseo-daemon).Actions[0]; $a.Arguments = $a.Arguments.Replace("\paseo-$from\release", "\paseo-$to\release")
  Set-ScheduledTask -TaskName paseo-daemon -Action $a | Out-Null
  foreach ($f in 'paseo', 'paseo.cmd', 'paseo.ps1') { $p = "$env:APPDATA\npm\$f"
    Set-Content $p ([regex]::Replace((Get-Content $p -Raw), "paseo-$([regex]::Escape($from))([\\/])release", "paseo-$to`$1release")) -NoNewline }
  $script:started = [Diagnostics.Stopwatch]::StartNew()
  Start-ScheduledTask -TaskName paseo-daemon
}
function Running($v) { @((PCli $v plugin ls --json | ConvertFrom-Json) | Where-Object { $_.status -eq 'running' }).Count }
$paseo = @{
  cur = { if (Get-ScheduledTask -TaskName paseo-daemon -ErrorAction SilentlyContinue) { X paseo.cmd --version } }
  new = { X npm.cmd view '@getpaseo/cli' version }
  stage = { param($c, $n) $r = "$LA\paseo-$n\release"
    if (-not (Test-Path "$r\node_modules\@getpaseo\cli\bin\paseo")) {
      if (Test-Path "$r.stage") { Remove-Tree "$r.stage" }; New-Item -ItemType Directory "$r.stage" | Out-Null
      [IO.File]::WriteAllText("$r.stage\package.json", "{`"private`":true,`"dependencies`":{`"@getpaseo/cli`":`"$n`"}}")
      Push-Location "$r.stage"; try { X npm.cmd install --no-audit --no-fund | Out-Null } finally { Pop-Location }; Move-Item "$r.stage" $r
    }
    if ($env:UPDATE_PASEO_HOOK) { & $env:UPDATE_PASEO_HOOK $r $n }
    if ((PCli $n --version).Trim() -ne $n) { throw "staged Paseo is not $n" }; Set-Content "$B\paseo-plugins" (Running $c) }
  apply = { param($c, $n) PSwitch $c $n }
  ok = { param($v) $ready = $false
    for ($i = 0; $i -lt 60; $i++) {
      $ds = try { PCli $v daemon status --json | ConvertFrom-Json } catch { $null }
      if (-not $ready -and $started.Elapsed.TotalSeconds -gt $budget) { throw 'Paseo startup deadline exceeded' }
      if ($ds -and $ds.connectedDaemon -eq 'reachable' -and $ds.daemonVersion -eq $v) {
        $ready = $true
        if (@(PCli $v provider models pi --json | ConvertFrom-Json).Count -gt 0) { break }
      }
      Start-Sleep 10 }
    if ($i -eq 60) { throw "Paseo daemon or Pi not ready on $v" }
    Start-Sleep 30; if ((Running $v) -lt [int](Get-Content "$B\paseo-plugins")) { throw 'fewer plugins running' } }
  back = { param($c, $n) PSwitch $n $c }
}

# RustDesk from its GitHub releases (silent installer); the replaced version's installer is the backup.
function Rd-Ver { $k = Get-ItemProperty 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
    Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -eq 'RustDesk' } | Select-Object -First 1; if ($k) { ($k.DisplayVersion -split '\.')[0..2] -join '.' } }
function Rd-UI {
  # The server also runs in the interactive session. Track main UI and tray separately.
  foreach ($row in Get-CimInstance Win32_Process -Filter "Name='rustdesk.exe'") {
    if ($row.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId -and
        $row.CommandLine -match '^(?:"[^"]+"|[^"]+\.exe)(?:\s+(--tray))?\s*$') {
      $role = if ($Matches[1]) { 'tray' } else { 'main' }
      $row | Add-Member -NotePropertyName Role -NotePropertyValue $role -PassThru
    }
  }
}
function Rd-Install($f) {
  $running = @(Rd-UI | Select-Object -ExpandProperty Role)
  $since = [datetime]::UtcNow
  $p = Start-Process $f -WindowStyle Hidden -ArgumentList '--silent-install' -PassThru
  $null = $p.Handle
  $p.WaitForExit() # Do not wait for the lifetime of a relaunched UI.
  foreach ($delay in 0,20) {
    if ($delay) { Start-Sleep $delay }
    $rows = Rd-UI | Where-Object { $_.Role -notin $running }
    Stop-Relaunch $rows $since (Split-Path $f -Leaf)
    if ($p.ExitCode) { throw "$f exit $($p.ExitCode)" }
  }
}
$rustdesk = @{
  cur = { Rd-Ver }
  new = { Gh-Latest rustdesk/rustdesk }
  stage = { param($c, $n)
    Gh-Get rustdesk/rustdesk $c "rustdesk-$c-x86_64.exe" "$B\rustdesk-$c-x86_64.exe"; Gh-Get rustdesk/rustdesk $n "rustdesk-$n-x86_64.exe" "$S\rustdesk-$n-x86_64.exe" }
  apply = { param($c, $n) Rd-Install "$S\rustdesk-$n-x86_64.exe" }
  ok = { param($v) if ((Rd-Ver) -ne $v) { throw "RustDesk is not $v" }; if ((Get-Service RustDesk).Status -ne 'Running') { throw 'RustDesk service not running' } }
  back = { param($c, $n) Rd-Install "$B\rustdesk-$c-x86_64.exe" }
}

# Tailscale from the vendor MSI; the replaced version's MSI is the backup. Health: running, same tailnet IPs, same serve.
function Ts { $j = X tailscale.exe status --json | Out-String | ConvertFrom-Json; if ($j.BackendState -eq 'Running') { "$($j.Version -replace '-.*') $($j.Self.TailscaleIPs -join ',')" } }
function Ts-Msi($v, $dir) { $f = "tailscale-setup-$v-amd64.msi"; $u = "https://pkgs.tailscale.com/stable/$f"
  if (-not (Test-Path "$dir\$f")) { Get-File $u "$dir\$f" "$(Invoke-RestMethod "$u.sha256" -TimeoutSec 30)".Trim() }; "$dir\$f" }
$tailscale = @{
  cur = { if (Get-Command tailscale.exe -ErrorAction SilentlyContinue) { ((Ts) -split ' ')[0] } }
  new = { (Version-Get 'https://pkgs.tailscale.com/stable/?mode=json' | ConvertFrom-Json).MSIsVersion }
  stage = { param($c, $n)
    Ts-Msi $c $B | Out-Null; Ts-Msi $n $S | Out-Null; ((Ts) -split ' ')[1] | Set-Content "$B\ts-ips"; X tailscale.exe serve status --json | Set-Content "$B\ts-serve.json" }
  apply = { param($c, $n) Msi '/i' "$S\tailscale-setup-$n-amd64.msi" }
  ok = { param($v) $want = "$v $((Get-Content "$B\ts-ips").Trim())"; for ($i = 0; $i -lt 24 -and "$(try { Ts } catch { })" -ne $want; $i++) { Start-Sleep 5 }
    if ((Ts) -ne $want) { throw "Tailscale is not running $v with the same IPs" }
    if (((X tailscale.exe serve status --json) -join "`n").Trim() -ne ((Get-Content "$B\ts-serve.json") -join "`n").Trim()) { throw 'serve config changed' } }
  back = { param($c, $n) try { Msi '/i' "$B\tailscale-setup-$c-amd64.msi" } catch { Msi '/x' "$S\tailscale-setup-$n-amd64.msi"; Msi '/i' "$B\tailscale-setup-$c-amd64.msi" } }
}

function Flush {  # one message per PM; what could not be delivered waits for the next run
  $h = if ($env:UPDATE_PM_HOST) { @('--host', $env:UPDATE_PM_HOST) } else { @() }
  foreach ($f in Get-ChildItem "$St\outbox.*" -ErrorAction SilentlyContinue) {
    try { $id = @($(foreach ($r in 'pm', 'mpm') { X paseo.cmd ls @h --label "role=$r" --label "project=$($f.Extension.TrimStart('.'))" -q }) | Where-Object { $_ })
      if ($id.Count -ne 1) { throw "$($id.Count) PM matches" }
      X paseo.cmd send @h --behavior steer --no-wait $id[0] ((Get-Content $f.FullName) -join "`n") | Out-Null; Remove-Item $f.FullName } catch { Log "notify: $_" }
  }
}

# Idle agents still on a replaced CLI: reload each one whose provider's CLI changed after the agent last started
# (daemon start, agent creation, or this script's last reload of it). Busy ones wait for the next run.
function Restart-Window {
  $et = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTime]::UtcNow, 'Eastern Standard Time')
  $et.DayOfWeek -ge 1 -and $et.DayOfWeek -le 5 -and $et.TimeOfDay -ge '08:00' -and $et.TimeOfDay -lt '09:30'
}
function Reload-Idle {
  if (Restart-Window) { return }
  $d = try { [DateTime](Get-Content "$env:USERPROFILE\.paseo\paseo.pid" -Raw | ConvertFrom-Json).startedAt } catch { [DateTime]::MinValue }
  $last = @{}; if (Test-Path "$St\reloaded") { Get-Content "$St\reloaded" | ForEach-Object { $i, $x = $_ -split ' '; $last[$i] = [DateTime]$x } }
  $agents = try { X paseo.cmd ls -g --json | Out-String | ConvertFrom-Json } catch { Log "reload: $_"; return }
  function Mt($f, $p = 'LastWriteTime') { $i = Get-Item $f -ErrorAction SilentlyContinue; if ($i) { $i.$p } }
  foreach ($p in @{ claude = Mt $CL; codex = Mt $CXD CreationTime; pi = Mt "$PIR\pi-app"; antigravity = Mt $AG }.GetEnumerator()) {
    if (-not $p.Value) { continue }
    foreach ($a in $agents | Where-Object { ($_.provider -split '/')[0] -eq $p.Key -and $_.status -eq 'idle' -and -not $_.waitingOn -and ($_ | ConvertTo-Json -Compress -Depth 3) -notmatch '"runningCount":[1-9]' }) {
      $since = @($d, [DateTime]$a.createdAt, $last[$a.id]) | Where-Object { $_ } | Sort-Object | Select-Object -Last 1
      if ($since -ge $p.Value) { continue }
      try { X paseo.cmd agent reload $a.id | Out-Null; Add-Content "$St\reloaded" "$($a.id) $([DateTime]::Now.ToString('o'))"; Log "reloaded idle $($p.Key) agent $($a.id)" }
      catch { Once "reload $($a.id) $($p.Value.Ticks)" "reload of idle $($p.Key) agent $($a.id) onto the updated CLI failed: $_" }
    }
  }
}

function Elevated {
  $identity = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
  $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
if ($Mode -eq 'run') {
  $sw = if ($env:LOADOUT_FLEET) { "$env:LOADOUT_FLEET\auto-update\switch.json" } else { "$env:APPDATA\loadout\fleet\auto-update\switch.json" }
  function Stopped { (Test-Path "$St\STOP") -or ((Test-Path $sw) -and (Get-Content $sw -Raw) -notmatch '"apply":\s*"allowed"') }
  if (Stopped) { Log "stopped by $St\STOP or $sw"; exit 0 }
  try { $lock = [IO.File]::Open("$St\update.lock", 'OpenOrCreate', 'ReadWrite', 'None') } catch { exit 0 }
  $stamp = Join-Path $St 'last-check'
  $retryIds = @()
  if (-not $Only.Count -or $Only -contains 'winget' -or ($Only -contains 'msys2' -and -not (Elevated))) {
    $scope = if (Elevated) { 'machine' } else { 'user' }
    $queue = "$St\winget.$scope.logon"
    $logon = $null
    try { $logon = "$(X whoami.exe /logonid)".Trim() } catch { Log "logon lookup failed: $_" }
    if ($logon -notmatch '^S-1-5-5-\d+-\d+$') { Log 'unknown session; skipping logon retry'; $logon = $null }
    elseif (Test-Path $queue) {
      $pendingIds = @([IO.File]::ReadAllLines($queue))
      if ($pendingIds.Count -gt 1 -and $pendingIds[0] -ne $logon) {
        $retryIds = @($pendingIds[1..($pendingIds.Count-1)])
      }
    }
  }
  if (-not $retryIds.Count) {
    if (-not $Only.Count -and (Recent $stamp 300)) { exit 0 }
    Start-Sleep -Seconds (Get-Random -Maximum 6)
  }
  if (Stopped) { exit 0 }
  if (-not $Only.Count) { [IO.File]::WriteAllText($stamp, '') }
  if ((Test-Path $Log) -and (Get-Item $Log).Length -gt 5MB) { Move-Item $Log "$Log.1" -Force }
  Get-ChildItem -LiteralPath $S -File | Where-Object { $_.Name -cmatch '^(claude|agy)\.exe\.[0-9]{18}\.old$' -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } | Remove-Item -ErrorAction SilentlyContinue
  if (-not $retryIds.Count) { Flush }
} elseif ($Mode -ne 'plan') { Get-Content $PSCommandPath -TotalCount 8 | Select-Object -Skip 1; exit 2 }

function In-Use($dir) {
  $prefix = if ($dir -like '*\py.exe') { $dir } else { $dir.TrimEnd('\') + '\' }
  if (Busy ([regex]::Escape($prefix))) { return $true }
  foreach ($proc in Get-Process) {
    if ($proc.Path -and $proc.Path.StartsWith($prefix, 'OrdinalIgnoreCase')) { return $true }
    foreach ($module in $proc.Modules) {
      if ($module.FileName -and $module.FileName.StartsWith($prefix, 'OrdinalIgnoreCase')) { return $true }
    }
  }
  return $false
}
# Windows PowerShell 5.1 follows nested junctions on recursive deletion.
function Assert-Tree($dir) {
  if ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "linked tree: $dir" }
  foreach ($child in Get-ChildItem -LiteralPath $dir -Force) {
    if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "linked child: $($child.FullName)" }
    if ($child.PSIsContainer) { Assert-Tree $child.FullName }
  }
}
function Remove-Tree($dir) {
  if (-not (Test-Path -LiteralPath $dir)) { return }
  Assert-Tree $dir
  Remove-Item -LiteralPath $dir -Recurse -Force
}
function Remove-Install($dir) {
  if (In-Use $dir) { throw "busy install: $dir" }
  if ($name -eq 'paseo') {
    if ((Get-Item -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'linked Paseo install' }
    $release = Join-Path $dir 'release'
    if (!(Test-Path -LiteralPath $release -PathType Container)) { return }
    if (!(Test-Path -LiteralPath "$release\node_modules\@getpaseo\cli\bin\paseo" -PathType Leaf)) { return }
    Remove-Tree $release
    if (Get-ChildItem -LiteralPath $dir -Force) { return }
  }
  Remove-Tree $dir
}
function Install-Version($leaf) { [version](($leaf -replace '^(app-|v|paseo-)', '') -split '-')[0] }
function Keep-Install($root, $previous, $current, $pattern) {
  if ($previous -notmatch $pattern -or $current -notmatch $pattern) { throw 'unexpected install name' }
  $old = Get-Item -LiteralPath (Join-Path $root $previous)
  $active = Get-Item -LiteralPath (Join-Path $root $current)
  if (($old.Attributes -bor $active.Attributes) -band [IO.FileAttributes]::ReparsePoint) { throw 'linked install' }
  $record = "$B\$name.previous"
  $keep = @("$previous $($old.CreationTimeUtc.Ticks)")
  if (Test-Path -LiteralPath $record) {
    $entries = Get-Content -LiteralPath $record
  } else {
    $marker = switch ($name) {
      pi { "$PIP\package.json" }
      mcporter { 'node_modules\.bin\mcporter.cmd' }
      paseo { 'release\node_modules\@getpaseo\cli\bin\paseo' }
    }
    $seed = Get-ChildItem -LiteralPath $root -Directory | Where-Object {
      $_.Name -cmatch $pattern -and !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
        (Install-Version $_.Name) -lt (Install-Version $previous) -and
        (!$marker -or (Test-Path -LiteralPath (Join-Path $_.FullName $marker) -PathType Leaf))
    } | Sort-Object { Install-Version $_.Name } -Descending | Select-Object -First 1
    $entries = if ($seed) { "$($seed.Name) $($seed.CreationTimeUtc.Ticks)" }
  }
  foreach ($line in $entries) {
    $leaf, $ticks = $line -split ' ', 2
    if ($leaf -cnotmatch $pattern -or $leaf -in $previous, $current) { continue }
    $dir = Join-Path $root $leaf
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
    $item = Get-Item -LiteralPath $dir
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint -or $item.CreationTimeUtc.Ticks -ne $ticks) { continue }
    try { Remove-Install $dir } catch { Log "retained $dir : $_"; $keep += $line }
  }
  if (Test-Path -LiteralPath "$record.new") { throw 'unresolved install record' }
  Set-Content -LiteralPath "$record.new" -Value $keep
  Move-Item -LiteralPath "$record.new" -Destination $record -Force
}
function Finish-Install {
  switch ($name) {
    pi { Keep-Install $PIR "app-$c" "app-$n" '^app-[0-9]+\.[0-9]+\.[0-9]+$' }
    mcporter { Keep-Install $MP "v$c" "v$n" '^v[0-9]+\.[0-9]+\.[0-9]+$' }
    paseo { if ((Paseo-Root) -ne "$LA\paseo-$n\release") { throw 'unexpected Paseo target' }
      Keep-Install $LA "paseo-$c" "paseo-$n" '^paseo-[0-9]+\.[0-9]+\.[0-9]+$' }
    cursor { Keep-Install "$CU\versions" $priorCursor (Cursor-Version) $cursorPattern }
  }
}
function Publish-Backup($pending, $destination) {
  $pattern = switch ($name) {
    node { '^node-v[0-9]+\.[0-9]+\.[0-9]+-x64\.msi$' }
    rustdesk { '^rustdesk-[0-9]+\.[0-9]+\.[0-9]+-x86_64\.exe$' }
    tailscale { '^tailscale-setup-[0-9]+\.[0-9]+\.[0-9]+-amd64\.msi$' }
  }
  $items = @(Get-ChildItem -LiteralPath $pending)
  if (!$items.Count -or ($pattern -and !($items.Name -cmatch $pattern))) { throw 'missing rollback installer' }
  foreach ($item in $items) {
    $target = Join-Path $destination $item.Name
    if (Test-Path -LiteralPath $target -PathType Container) {
      if ($item.Name -ne 'codex' -or ((Get-Item -LiteralPath $target).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'unexpected backup directory' }
      Remove-Tree $target
    }
    Move-Item -LiteralPath $item.FullName -Destination $target -Force
  }
  if ($pattern -and ($items.Name -match $pattern)) {
    Get-ChildItem -LiteralPath $destination -File | Where-Object {
      $_.Name -cmatch $pattern -and $_.Name -notin $items.Name -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
    } | Remove-Item
  }
  (Get-Item -LiteralPath $pending).Delete()
}
# WinGet --all cannot exclude IDs. Freeze its list, then target only eligible rows.
function Msys-Busy {
  foreach ($p in Get-Process) {
    if ($p.ProcessName -match '^(msys2|mingw|ucrt64|clang64|pacman)' -or
        $p.Path -match '\\(msys64|msys32|msys2|mingw32|mingw64|ucrt64|clang64)\\') { return $true }
  }
  return $false
}
function Sweep-Command($exe,$arguments,[bool]$commit,$seconds) {
  $file = Join-Path $St ([guid]::NewGuid().ToString())
  try {
    $p = Start-Process $exe -ArgumentList $arguments -NoNewWindow -PassThru -RedirectStandardOutput $file -RedirectStandardError "$file.err"
    $null = $p.Handle
    if (-not $p.WaitForExit($seconds * 1000)) {
      if ($commit) { throw "installer overrun: $exe PID $($p.Id) left running" }
      & "$env:WINDIR\System32\taskkill.exe" /PID $p.Id /T /F | Out-Null
      throw "$exe timed out before install"
    }
    $p.WaitForExit()
    $output = @(Get-Content -Encoding UTF8 $file)
    $errors = @(Get-Content -Encoding UTF8 "$file.err")
    if ($p.ExitCode -in 3010,1641,0x8a150109,0x8a15010a,0x8a15010b) { throw "reboot required: $($p.ExitCode)" }
    if ($p.ExitCode -ne 0) { throw "$exe exit $($p.ExitCode): $(($output + $errors) | Select-Object -Last 3)" }
    $output
    if ($commit) { $errors }
  } finally { Remove-Item -LiteralPath $file,"$file.err" -ErrorAction SilentlyContinue }
}
function Winget {
  $commit = $args[0] -in 'install','upgrade' -and $args -contains '--version'
  $arguments = ($args | ForEach-Object { '"' + $_ + '"' }) -join ' '
  Sweep-Command winget.exe $arguments $commit $(if ($commit -or $args[0] -eq 'download') { 600 } else { 90 })
}
function Msys-Pacman($operation,[bool]$commit=$false) {
  $cmd = '--noprofile --norc -c "export PATH=/usr/bin LC_ALL=C; exec /usr/bin/pacman ' + $operation + ' </dev/null"'
  Sweep-Command $bash $cmd $commit 600
}
function Sweep-Failure($manager,$failure) {
  $reason = $failure.Exception.Message -replace ' PID \d+','' -replace '[\r\n]+',' '
  if ($manager -eq 'WinGet') { $reason = $reason -replace '( exit -?\d+):[\s\S]*','$1' }
  Once "$manager $script:sweepTarget $reason" "$manager sweep incomplete: $failure"
}
function Sweep-Space($manager) {
  $volume = [IO.DriveInfo]::new($env:SystemDrive)
  $pct = [math]::Floor(100.0 * $volume.AvailableFreeSpace / $volume.TotalSize)
  if ($pct -lt 10) { Skip-Package $manager "low disk $pct% free" 'low disk'; return $false }
  return $true
}
function Msys-Sweep {
  $script:sweepTarget = 'inventory'
  $bash = "$env:SystemDrive\msys64\usr\bin\bash.exe"
  if (-not (Test-Path -LiteralPath $bash)) { return }
  if ($Mode -eq 'plan') { 'msys2: standard user only, signed rollback required for pacman and its dependencies'; return }
  if (Elevated) { Log 'MSYS2 (run as standard user)'; return }
  $skips = @{}
  if (-not (Sweep-Space MSYS2)) { Save-Skips msys2; return }
  $stamp = "$St\msys2.check"
  if ((Stopped) -or (Restart-Window) -or (Recent $stamp 21600)) { return }
  [IO.File]::WriteAllText($stamp, '')
  Msys-Update
  Save-Skips msys2
}
function Msys-Update {
  if (Msys-Busy) { Skip-Package MSYS2 'busy'; return }
  $ignore = "--ignore '*python*,*nodejs*,*npm*,bun,*-bun,*openssh*,*tailscale*,*rustdesk*,*paseo*,*proxy*,*bridge*,*tunnel*,*cloudflared*,*docker*,*driver*,*qemu*,*virtualbox*,*amnezia*'"
  $before = @(Msys-Pacman '-Q')
  if (-not ($before -match '^msys2-runtime ')) { throw 'missing MSYS2 runtime inventory' }
  Set-Content -LiteralPath "$St\msys2.prior" -Value $before
  $rollback = @(); $prior = @(); $uncovered = @(); $current = $before
  # pacman needs these to restore anything, so they never update without a rollback archive.
  $core = @('pacman','bash','msys2-runtime','gnupg'); $seen = @()
  while ($next = @($core | Where-Object { $_ -notin $seen })) {
    $seen += $next
    $deps = @(Msys-Pacman "-Qi $($next -join ' ')") -match '^Depends On\s*:' -replace '^Depends On\s*:\s*','' -split '\s+' |
      ForEach-Object { $_ -replace '[<>=].*$','' } | Where-Object { $n = $_; $n -and @($before | Where-Object { $_.StartsWith("$n ") }).Count }
    $core = @($core + $deps | Sort-Object -Unique)
  }
  $fetch = "$S\msys2-prior"
  Remove-Tree $fetch
  New-Item -ItemType Directory -Path $fetch -Force | Out-Null
  $msysFetch = '/' + $fetch.Substring(0,1).ToLower() + ($fetch.Substring(2) -replace '\\','/')
  for ($pass = 1; $pass -le 2; $pass++) {
    if ((Stopped) -or (Restart-Window) -or (Msys-Busy)) { Skip-Package MSYS2 'deferred'; return }
    Msys-Pacman "-Syuw --noconfirm $ignore" | Out-Null
    $targets = @(Msys-Pacman "-Sup --print-format '%n' --noconfirm $ignore")
    if (-not $targets.Count) { Log 'msys2 up to date'; return }
    foreach ($package in $targets) {
      if ($package -notmatch '^[a-zA-Z0-9@+_.-]+$') { throw 'unrecognized pacman plan' }
      $old = @($current | Where-Object { $_.StartsWith("$package ") })
      if ($old.Count -ne 1) { Skip-Package MSYS2 "new dependency $package needs review"; return }
      $version = ($old[0].Split(' ')[1] -replace '^\d+:','')
      $archive = @(Get-ChildItem -LiteralPath "$env:SystemDrive\msys64\var\cache\pacman\pkg" -File | Where-Object {
        $_.Name.StartsWith("$package-$version-") -and $_.Name -match '^[a-zA-Z0-9@+_.-]+-(any|x86_64|i686)\.pkg\.tar\.(xz|zst|gz)$'
      })
      $path = $null
      # pacman -U --print accepts a missing signature, so require the .sig before asking it.
      if ($archive.Count -eq 1 -and (Test-Path -LiteralPath "$($archive[0].FullName).sig")) {
        try { Msys-Pacman "-U --print --noconfirm '/var/cache/pacman/pkg/$($archive[0].Name)'" | Out-Null; $path = "/var/cache/pacman/pkg/$($archive[0].Name)" }
        catch { Log "msys2 cached $($archive[0].Name) failed signature check" }
      }
      if (-not $path) {
        # MSYS2 keeps prior builds on its repository. Stage outside the pacman cache;
        # with the .sig present, pacman -U --print rejects a mismatched signature.
        foreach ($arch in 'x86_64','any') {
          $name = "$package-$version-$arch.pkg.tar.zst"
          try {
            Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -Uri "https://repo.msys2.org/msys/x86_64/$name" -OutFile "$fetch\$name"
            Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -Uri "https://repo.msys2.org/msys/x86_64/$name.sig" -OutFile "$fetch\$name.sig"
            Msys-Pacman "-U --print --noconfirm '$msysFetch/$name'" | Out-Null
            $path = "$msysFetch/$name"; break
          } catch { Remove-Item -LiteralPath "$fetch\$name","$fetch\$name.sig" -Force -ErrorAction SilentlyContinue }
        }
      }
      if (-not $path) {
        if ($package -in $core) { Skip-Package MSYS2 "no rollback archive for $($old[0])" "no rollback archive for $package"; return }
        Log "msys2 prior $($old[0]) has no rollback archive; updating without one"
        $uncovered += $old[0]; continue
      }
      $rollback += $path; $prior += $old[0]
    }
    if ((Stopped) -or (Restart-Window) -or (Msys-Busy)) { Skip-Package MSYS2 'deferred'; return }
    try {
      try { $result = @(Msys-Pacman "-Su --noconfirm $ignore" $true) } catch {
        if ("$_" -match 'installer overrun') { throw }
        # A core replacement can close its own shell. Require a changed runtime and healthy DB.
        $runtime = @(Msys-Pacman '-Q msys2-runtime')
        if ($runtime.Count -ne 1 -or $runtime[0] -in $current) { throw }
        $result = @()
      }
      $after = @(Msys-Pacman '-Q')
      if (-not ($after -match '^msys2-runtime ')) { throw 'missing MSYS2 runtime after update' }
      Msys-Pacman '-Dk' | Out-Null
      Msys-Pacman "-Qk $($targets -join ' ')" | Out-Null
    } catch {
      if ("$_" -match 'installer overrun' -or (Msys-Busy)) { throw }
      $failure = $_
      if ($rollback.Count) { Msys-Pacman "-U --noconfirm $(($rollback | ForEach-Object { "'$_'" }) -join ' ')" $true | Out-Null }
      $restored = @(Msys-Pacman '-Q')
      $unrestored = @($prior | Where-Object { $_ -notin $restored } | Sort-Object -Unique)
      if ($unrestored.Count) { throw "MSYS2 rollback unverified: $($unrestored -join ', ')" }
      $residual = @($uncovered | Where-Object { $_ -notin $restored })
      try { Msys-Pacman '-Dk' | Out-Null; $db = 'healthy' } catch { $db = 'UNHEALTHY' }
      if ($residual.Count) { throw "MSYS2 partial rollback, still changed: $($residual -join ', '); database $db; $failure" }
      throw "MSYS2 restored prior packages (database $db): $failure"
    }
    $moved = @(Compare-Object $before $after | Where-Object SideIndicator -eq '=>').Count
    Log "msys2 pass=$pass packages changed since start=$moved"
    if (($current -match '^msys2-runtime ')[0] -eq ($after -match '^msys2-runtime ')[0] -and
        -not ($result -match 'restart.*(shell|MSYS2)|MSYS2.*(closed|terminated)|close.*MSYS2|terminate.*MSYS2')) { break }
    $current = $after
  }
}
function Winget-Rows($lines) {
  $header = $null; $explicit = $false
  foreach ($line in $lines) {
    if ($line -match 'require explicit targeting') { $explicit = $true; continue }
    if ($line -match '^Name\s+Id\s+Version(\s+Available)?(\s+Source)?\s*$') {
      $header = $line; $start = $line.IndexOf('Id'); $v = $line.IndexOf('Version')
      $a = $line.IndexOf('Available'); $end = $line.IndexOf('Source'); continue
    }
    if (-not $header -or $line.Length -le $v) { continue }
    $id = $line.Substring($start,$v-$start).Trim()
    if ($id -notmatch '^[a-z0-9][a-z0-9_+.-]*\.[a-z0-9_+-]+$') { continue }
    $last = if ($end -gt 0 -and $end -lt $line.Length) { $end } else { $line.Length }
    $split = if ($a -gt 0 -and $a -lt $last) { $a } else { $last }
    [pscustomobject]@{ Id=$id; Explicit=$explicit; Old=$line.Substring($v,$split-$v).Trim(); New=$line.Substring($split,$last-$split).Trim() }
  }
  if (-not $header) { throw 'No readable WinGet table' }
}
$sshPackage = 'Microsoft.OpenSSH.Preview'
$sshRoot = "$env:ProgramFiles\Loadout-OpenSSH"
$sshTask = 'loadout-openssh-install'
$pythonPackages = 'Python.Python.3.13','Python.Python.3.14','Python.Launcher'
function Winget-Hold($id) {
  if ($id -eq $sshPackage -or $id -in $pythonPackages) { return }
  if ($id -in 'Microsoft.Edge','Google.Chrome','Google.Chrome.EXE','Zoom.Zoom','Zoom.Zoom.EXE') { return 'self-updater' }
  if ($id -eq 'TaskSlinger.TaskSlinger') { return 'self-installer' }
  switch -Regex ($id) {
    'vcredist|dotnet\.(desktopruntime|runtime|aspnetcore|hostingbundle)|windowsappruntime|windowsappsdk|vclibs|webview2runtime' { return 'shared runtime (reboot review)' }
    'chromeremotedesktophost|cliproxy|tunnel|cloudflared|bridge|openssh|tailscale|rustdesk|nodejs|python|(^|\.)(bun|node)($|\.)|paseo\.cli' { return 'guarded runtime or access' }
    'multipass|vagrant|docker|virtualbox|vmware|hyper-v|hyperv|sandbox|\.wsl|subsystemforlinux|qemu|podman|rancherdesktop|virtualization' { return 'virtualization' }
    'amnezia' { return 'separate owner' }
    'roblox|rsilauncher|modrinth|specialk|bettergi|anticheat|gameinput|ubisoft|epicgames|steam|battle\.?net|eadesktop|gog\.galaxy|riotgames' { return 'game' }
    'afterburner|signalrgb|razer\.synapse|logi(tech)?\.(logi)?optionsplus|icue|ghub|fancontrol|pawnio|openrgb|physx|driver|nvidia|radeon|geforce|powerpanel|hwinfo|presentmon|gpu-z' { return 'hardware' }
    '(^|\.)(preview|beta|insider|nightly)' { return 'installer review' }
  }
}
function Winget-Review($id,$version,$scope) {
  $query = @('--id',$id,'--exact','--version',$version,'--source','winget','--disable-interactivity')
  $info = @(Winget show @query --scope $scope)
  $types = @($info -match '^\s*Installer Type:')
  if ($types.Count -ne 1) { throw 'unknown installer type' }
  $kind = ($types[0] -replace '^\s*Installer Type:\s*','').Trim()
  if ($kind -match '^(portable|msix|appx|wix|msi)( \(zip\))?$') { return }
  if ($kind -notin 'exe','inno','nullsoft','burn') { return "unverified installer type $kind" }
  $stage = Join-Path $S ([guid]::NewGuid().ToString())
  New-Item -ItemType Directory -Path $stage | Out-Null
  try {
    Winget download @query --scope $scope --download-directory $stage --skip-dependencies --accept-package-agreements --accept-source-agreements | Out-Null
    $files = @(Get-ChildItem -LiteralPath $stage -File -Filter '*.exe')
    if ($files.Count -ne 1) { throw 'expected one executable installer' }
    $manifest = @(Get-ChildItem -LiteralPath $stage -File -Filter '*.yaml')
    if ($manifest | Select-String -SimpleMatch '--internal-install' -Quiet) { return 'self-installer' }
    if ($kind -eq 'exe') {
      if (-not $manifest.Count) { throw 'missing installer manifest' }
      if (-not ($manifest | Select-String '^\s*Silent:\s*[^\s#]' -Quiet)) { return 'installer opens a window' }
    }
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($files[0].FullName))
    try {
      if ($reader.ReadUInt16() -ne 0x5a4d) { throw 'invalid DOS header' }
      $reader.BaseStream.Position = 0x3c
      $pe = $reader.ReadUInt32()
      $reader.BaseStream.Position = $pe
      if ($reader.ReadUInt32() -ne 0x4550) { throw 'invalid PE header' }
      # Subsystem is 68 bytes into both PE32 and PE32+ optional headers.
      $reader.BaseStream.Position = $pe + 24 + 68
      $subsystem = $reader.ReadUInt16()
      if ($subsystem -eq 3) { return 'installer opens a window' }
      if ($subsystem -ne 2) { return "unverified PE subsystem $subsystem" }
    } finally { $reader.Dispose() }
  } finally { Remove-Tree $stage }
}
function Stop-Relaunch($rows,$since,$key) {
  foreach ($row in $rows) {
    try {
      $p = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
      if (-not $p) { continue }
      $null = $p.Handle
      if ($p.StartTime.ToUniversalTime() -lt $since -or $p.Path -ne $row.ExecutablePath -or
          $p.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or $p.SessionId -eq 0) { continue }
      $p.Kill()
      Log "$key stopped post-install relaunch: $($row.Name)"
    } catch { Once "relaunch error $key" "$key could not stop post-install relaunch: $_" }
  }
}
function Winget-Apply($options,$dir,$key) {
  $prefix = $dir.TrimEnd('\') + '\'
  $since = [datetime]::UtcNow
  $failure = $null
  try { Winget @options | Out-Null } catch {
    if ("$_" -match 'installer overrun') { throw }
    $failure = $_
  }
  try {
    $rows = Get-CimInstance Win32_Process | Where-Object {
      $_.ExecutablePath -and ($_.ExecutablePath.StartsWith($prefix,'OrdinalIgnoreCase') -or $_.ExecutablePath -eq $dir)
    }
    Stop-Relaunch $rows $since $key
  } catch { Once "relaunch error $key" "$key cannot check post-install relaunch: $_" }
  if ($failure) { throw $failure }
}
function Winget-Busy($id) {
  $app = ($id -replace '\.EXE$' -split '\.')[-1]
  $names = @($app, ($app -replace '(Desktop|Studio)$'))
  $names += switch -Regex ($id) {
    '^Microsoft.Edge$' { 'msedge' }
    '^Microsoft.Teams$' { 'ms-teams' }
    'AndroidCLI' { 'adb' }
    'GitHub.cli' { 'gh' }
    'ripgrep' { 'rg' }
    '7zip' { '7z'; '7zFM' }
    'VisualStudio' { 'devenv'; 'msbuild' }
    'Temurin|Oracle\.JDK' { 'java'; 'javaw'; 'javac' }
    '^Google\.AndroidStudio$' { 'studio' }
    '^Autodesk\.Fusion$' { 'Fusion360'; 'FusionLauncher' }
    'auth-desktop' { 'ente' }
  }
  foreach ($p in Get-Process) {
    if ($id -in $pythonPackages) {
      if ($p.ProcessName -match '^(pyw?|pythonservice|pythonw?([0-9._-].*)?)$') { return $true }
      foreach ($module in $p.Modules) {
        if ($module -and $module.ModuleName -match '^python\d+.*\.dll$') { return $true }
      }
    }
    if ($p.ProcessName -in $names -or ($p.ProcessName -replace '(32|64)$') -in $names) { return $true }
  }
  return $false
}
function Python-Location($id) {
  $paths = if ($id -eq 'Python.Launcher') {
    # The machine-wide launcher lives alongside unrelated Windows executables.
    "$env:WINDIR\py.exe", "$env:LOCALAPPDATA\Programs\Python\Launcher\py.exe" | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
  } else {
    $version = $id.Substring('Python.Python.'.Length)
    foreach ($hive in 'HKLM:', 'HKCU:') {
      $key = Get-Item -LiteralPath "$hive\Software\Python\PythonCore\$version\InstallPath" -ErrorAction SilentlyContinue
      if ($key) {
        $path = $key.GetValue('')
        if ($path -match '^[a-z]:\\' -and (Test-Path -LiteralPath "$path\python.exe" -PathType Leaf)) { $path.TrimEnd('\') }
      }
    }
  }
  $unique = @($paths | Sort-Object -Unique)
  if ($unique.Count -eq 1) { $unique[0] }
}
function Python-Patch($id,$old,$new) {
  if ($old -notmatch '^(\d+\.\d+)\.\d+$') { return }
  $minor = $Matches[1]
  if ($id -ne 'Python.Launcher' -and $id -ne "Python.Python.$minor") { return }
  $patch = '^' + [regex]::Escape($minor) + '\.\d+$'
  if ($new -match $patch -and (Newer $new $old)) { return $new }
  Winget show --id $id --exact --versions --source winget --disable-interactivity |
    ForEach-Object { $_.Trim() } | Where-Object { $_ -match $patch -and (Newer $_ $old) } |
    Sort-Object { [version]$_ } -Descending | Select-Object -First 1
}
function Check-SshLogin([bool]$trial = $false) {
  if ($env:UPDATE_PM_HOST -notmatch '^ssh://([a-z0-9][a-z0-9_.-]*)$') { throw 'missing SSH probe relay' }
  $relay = $Matches[1]; $target = $env:COMPUTERNAME.ToLowerInvariant()
  if ($target -notmatch '^[a-z0-9][a-z0-9-]*$') { throw 'invalid SSH return host' }
  # A directory shared with the machine PATH cannot prove the user PATH was merged.
  $check = @'
$ErrorActionPreference = 'Stop'
$machine = [Environment]::GetEnvironmentVariable('Path','Machine').Split(';')
$session = $env:Path.Split(';')
foreach ($entry in [Environment]::GetEnvironmentVariable('Path','User').Split(';')) {
  if ($entry.Trim() -and $entry -notin $machine -and $entry -in $session) {
    hostname
    exit $LASTEXITCODE
  }
}
exit 42
'@
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($check))
  # Use the inbox client, independent of the upgraded package, and never reuse a control socket.
  $flags = @('-n','-T','-oBatchMode=yes','-oControlPath=none','-oStrictHostKeyChecking=yes','-oUpdateHostKeys=no','-oConnectTimeout=10')
  $out = [IO.Path]::GetTempFileName()
  try {
    $probe = Start-Process "$env:WINDIR\System32\OpenSSH\ssh.exe" -NoNewWindow -PassThru `
      -ArgumentList ($flags + @($relay,'ssh') + $flags + @($target,'powershell.exe','-NoProfile','-NonInteractive','-EncodedCommand',$encoded)) -RedirectStandardOutput $out
    $null = $probe.Handle  # Keep ExitCode available after WaitForExit on Windows PowerShell.
    if (-not $probe.WaitForExit(30000)) { $probe.Kill(); throw 'SSH login timed out' }
    $probe.WaitForExit()
    if ($trial -and $probe.ExitCode -eq 42) { return $false }
    if ($probe.ExitCode -ne 0 -or [IO.File]::ReadAllText($out).Trim() -ne $target) { throw 'fresh SSH login failed host or user PATH check' }
    if ($trial) { return $true }
  } finally { Remove-Item -LiteralPath $out -ErrorAction SilentlyContinue }
}
# These functions also run in the detached SYSTEM task, without a profile or relay credentials.
function Ssh-Rules {
  $ids = @{}
  foreach ($filter in Get-NetFirewallPortFilter) {
    if ($filter.Protocol -notin 'TCP','6','Any') { continue }
    foreach ($port in $filter.LocalPort) {
      if ($port -eq '22' -or ($port -match '^(\d+)-(\d+)$' -and [int]$Matches[1] -le 22 -and [int]$Matches[2] -ge 22)) {
        $ids[$filter.InstanceID] = $true
      }
    }
  }
  foreach ($app in Get-NetFirewallApplicationFilter) {
    if ($app.Program -match '(^|\\)sshd\.exe$') { $ids[$app.InstanceID] = $true }
  }
  foreach ($rule in Get-NetFirewallRule -Direction Inbound) {
    if ($ids[$rule.InstanceID] -or $rule.DisplayName -eq 'OpenSSH SSH Server Preview (sshd)') {
      $remote = ($rule | Get-NetFirewallAddressFilter).RemoteAddress | Sort-Object
      [pscustomobject]@{ Name=$rule.Name; Enabled=($rule.Enabled -eq 'True'); Allow=($rule.Action -eq 'Allow');
        Scope="$($rule.Action):$($rule.Profile):$($remote -join ',')" }
    }
  }
}
function Restore-SshRules($root) {
  $saved = Get-Content "$root\pending.json" -Raw | ConvertFrom-Json
  $expected = @{}
  foreach ($rule in $saved.rules) { if ($rule.Enabled) { $expected[$rule.Name] = $rule.Scope } }
  $current = @(Ssh-Rules)
  foreach ($rule in $current) {
    if ($rule.Enabled -and $rule.Allow -and $expected[$rule.Name] -ne $rule.Scope) {
      Disable-NetFirewallRule -Name ([WildcardPattern]::Escape($rule.Name))
    }
  }
  foreach ($rule in $current) {
    if (-not $rule.Enabled -and $expected[$rule.Name] -eq $rule.Scope) {
      Enable-NetFirewallRule -Name ([WildcardPattern]::Escape($rule.Name))
    }
  }
  $actual = @(Ssh-Rules | Where-Object Enabled)
  if ($actual.Count -ne $expected.Count -or @($actual | Where-Object { $expected[$_.Name] -ne $_.Scope }).Count) {
    throw 'OpenSSH firewall differs from pre-install snapshot'
  }
}
function Ssh-AclMatches($path,$security) {
  $actual = Get-Acl -LiteralPath $path
  $sid = [Security.Principal.SecurityIdentifier]
  $section = [Security.AccessControl.AccessControlSections]::Access
  $actual.GetOwner($sid) -eq $security.GetOwner($sid) -and
    $actual.AreAccessRulesProtected -eq $security.AreAccessRulesProtected -and
    ($actual.GetSecurityDescriptorSddlForm($section) -creplace '^D:[A-Z]*','') -ceq ($security.GetSecurityDescriptorSddlForm($section) -creplace '^D:[A-Z]*','')
}
function Repair-Ssh($root) {
  $live = "$env:ProgramData\ssh"
  $changed = $false
  try {
    $descriptors = Get-Content "$root\acl.json" -Raw | ConvertFrom-Json
    foreach ($file in Get-ChildItem -LiteralPath "$root\backup" -File -Force) {
      if ($file.Name -notmatch '^(sshd_config|administrators_authorized_keys|ssh_host_[a-z0-9_]+_key(\.pub)?)$') { continue }
      $dest = Join-Path $live $file.Name
      $security = [Security.AccessControl.FileSecurity]::new()
      $security.SetSecurityDescriptorSddlForm($descriptors.(".\" + $file.Name))
      if (-not (Test-Path -LiteralPath $dest) -or (Get-FileHash -LiteralPath $dest).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash -or
          -not (Ssh-AclMatches $dest $security)) {
        & "$env:WINDIR\System32\robocopy.exe" "$root\backup" $live $file.Name /COPY:DAT /IS /IT /R:1 /W:1 | Out-Null
        if ($LASTEXITCODE -ge 8) { throw 'OpenSSH restore copy failed' }
        Set-Acl -LiteralPath $dest -AclObject $security
        if ((Get-FileHash -LiteralPath $dest).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash -or
            -not (Ssh-AclMatches $dest $security)) { throw 'OpenSSH configuration restore failed' }
        $changed = $true
      }
    }
  } finally {
    try { Restore-SshRules $root } finally {
      Set-Service sshd -StartupType Automatic
      if ((Get-Service sshd).Status -ne 'Running') { Start-Service sshd } elseif ($changed) { Restart-Service sshd }
      $service = Get-Service sshd
      if ($service.Status -ne 'Running' -or $service.StartType -ne 'Automatic') { throw 'sshd not running automatically' }
    }
  }
}
# sshd -T never returns on a bad config when its output is captured through a pipe, as X does (10.4, reproduced under conhost --headless); file redirects exit at once.
function Test-Sshd($file) {
  $so = [IO.Path]::GetTempFileName(); $se = "$so.err"
  try {
    $p = Start-Process "$env:ProgramFiles\OpenSSH\sshd.exe" -NoNewWindow -PassThru -RedirectStandardOutput $so -RedirectStandardError $se `
      -ArgumentList '-T','-f',"`"$file`"",'-C',"user=$([Environment]::UserName)"
    $null = $p.Handle
    if (-not $p.WaitForExit(20000)) { $p.Kill(); throw 'sshd -T timed out' }
    $p.WaitForExit()
    if ($p.ExitCode) { throw "sshd -T exit $($p.ExitCode): $(@(Get-Content $se) | Select-Object -Last 1)" }
    @(Get-Content $so)
  } finally { Remove-Item $so,$se -ErrorAction SilentlyContinue }
}
# Inside quotes sshd_config unescapes \\ \' \"; an unescaped trailing \ would swallow the closing quote.
function Ssh-Quote($v) { [regex]::Replace($v,'\\(?=[\\''"]|$)','\\') }
function Sync-SshPath {
  # Only the host with the original Loadout backup and its exact terminal block opts in.
  if (!(Test-Path "$sshRoot\sshd_config.before-path-*")) { return }
  $config = "$env:ProgramData\ssh\sshd_config"
  $backup = "$sshRoot\sshd_config.path-backup"
  $temp = "$sshRoot\sshd_config.path-new"
  $pending = "$sshRoot\path-pending"
  function Restore-SshPath {
    [IO.File]::Copy($backup,$temp,$true)
    if (Test-Path $config) { [IO.File]::Replace($temp,$config,[NullString]::Value) }
    else { [IO.File]::Move($temp,$config) }
    Restart-Service sshd
    [IO.File]::Delete($pending)
  }
  if (Test-Path $pending) {
    Assert-Tree $sshRoot
    Assert-Tree "$env:ProgramData\ssh"
    Restore-SshPath
    Check-SshLogin
    return
  }
  if ((Get-Service sshd).Status -ne 'Running') { Start-Service sshd }
  if ((Stopped) -or (Restart-Window)) { return }
  $text = [IO.File]::ReadAllText($config)
  $block = [regex]::Match($text, '\r\nMatch User ([\w.-]+)\r\n    SetEnv "Path=([^"\r\n]+)"\r\n\z')
  if (!$block.Success -or $block.Groups[1].Value -ne [Environment]::UserName) { return }
  $sshd = "$env:ProgramFiles\OpenSSH\sshd.exe"
  $version = (Get-Item $sshd).VersionInfo.FileVersion
  $stamp = "$sshRoot\path-required.version"
  $native = $version -ne '10.4.0.0' -and !(Has $stamp $version)
  $machine = [Environment]::GetEnvironmentVariable('Path','Machine')
  $user = [Environment]::GetEnvironmentVariable('Path','User')
  $path = "$machine;$user"
  $old = $block.Groups[2]
  $value = Ssh-Quote $path
  if (!$native -and $value -ceq $old.Value) { return }
  # A failed refresh waits for a changed PATH or OpenSSH version, or 6 hours, so it cannot restart sshd every run.
  $failed = "$St\sshpath.failed"; $tag = "$version $path"
  if ((Test-Path $failed) -and (Recent $failed 21600) -and (Has $failed $tag)) { return }
  Assert-Tree $sshRoot
  Assert-Tree "$env:ProgramData\ssh"
  $prefix = $text.Substring(0,$block.Index)
  $changed = $false
  try {
    # Try native merging once per new version. Fall back to the current registry snapshot.
    do {
      $candidate = $prefix
      if (!$native) {
        if ($path -match '["\x00-\x1f]' -or !$machine -or !$user) { throw 'unsafe SSH PATH' }
        $candidate = $text.Remove($old.Index,$old.Length).Insert($old.Index,$value)
      }
      [IO.File]::WriteAllText($temp,$candidate)
      $effective = Test-Sshd $temp
      if (!$native -and $effective -cnotcontains "SetEnv Path=$path") { throw 'invalid SSH PATH snapshot' }
      if (!$changed) {
        $null = Check-SshLogin $true  # A stale PATH is repairable; a failed relay is not.
        if ((Stopped) -or (Restart-Window)) { return }
        if ([IO.File]::ReadAllText($config) -cne $text) { throw 'sshd_config changed during PATH refresh' }
        [IO.File]::Copy($config,$backup,$true)
        [IO.File]::WriteAllText($pending,$version)
        $changed = $true
      }
      [IO.File]::Replace($temp,$config,[NullString]::Value)
      Restart-Service sshd
      if (!$native) { Check-SshLogin; break }
      if (Check-SshLogin $true) { break }
      $native = $false
    } while ($true)
    if (!$native) { [IO.File]::WriteAllText($stamp,$version) }
    [IO.File]::Delete($pending)
    Log "OpenSSH $version verified user PATH (native=$native)"
    Remove-Item $failed -ErrorAction SilentlyContinue
  } catch {
    if ($changed) { Restore-SshPath }
    [IO.File]::WriteAllText($failed,$tag)  # only once sshd runs the restored config; a failed restart retries next run
    if ($changed) { Check-SshLogin }
    Once "sshpath $tag" "OpenSSH PATH refresh failed$(if ($changed) { ' and was rolled back' }): $_"
  } finally { [IO.File]::Delete($temp) }
}
function Start-SshUpdate($old,$new) {
  if ($new -notmatch '^\d+(\.\d+){3}$' -or -not (Elevated)) { throw 'requires a numeric MSI release and elevation' }
  Check-SshLogin
  $hosts = @(X paseo.cmd host ls --json | Out-String | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object enabled)
  if (-not $hosts.Count -or @($hosts | Where-Object status -ne 'online').Count) { throw 'Paseo hosts not online before switch' }
  $rules = @(Ssh-Rules)
  if (-not @($rules | Where-Object { $_.Enabled -and $_.Allow }).Count) { throw 'missing scoped SSH firewall rules' }
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
  if (-not (Test-Path $sshRoot)) { [IO.Directory]::CreateDirectory($sshRoot,$acl) | Out-Null }
  Assert-Tree $sshRoot
  Set-Acl -LiteralPath $sshRoot -AclObject $acl
  if (Test-Path "$sshRoot\pending.json") { throw 'verification pending' }
  $stage = "$sshRoot\download"
  if (Test-Path $stage) { Remove-Tree $stage }
  Winget download --id $sshPackage --exact --version $new --source winget --download-directory $stage --skip-dependencies --accept-package-agreements --accept-source-agreements --disable-interactivity | Out-Null
  $msi = @(Get-ChildItem -LiteralPath $stage -File -Filter '*.msi')
  if ($msi.Count -ne 1) { throw 'expected one OpenSSH MSI' }
  $signature = Get-AuthenticodeSignature -LiteralPath $msi[0].FullName
  if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|, )O=Microsoft Corporation(,|$)') { throw 'invalid OpenSSH publisher' }
  Move-Item -LiteralPath $msi[0].FullName -Destination "$sshRoot\install.msi" -Force
  $live = "$env:ProgramData\ssh"
  foreach ($file in 'sshd_config','administrators_authorized_keys','ssh_host_*_key') {
    if (-not (Test-Path "$live\$file" -PathType Leaf)) { throw "missing $file" }
  }
  Assert-Tree $live
  # Archive security descriptors separately: even public files must stay private in the backup.
  if (Test-Path "$sshRoot\backup") { Remove-Tree "$sshRoot\backup" }
  $descriptors = @{}
  foreach ($item in @(Get-Item $live) + @(Get-ChildItem $live -Recurse -Force)) {
    $descriptors['.' + $item.FullName.Substring($live.Length)] = (Get-Acl -LiteralPath $item.FullName).Sddl
  }
  $descriptors | ConvertTo-Json | Set-Content "$sshRoot\acl.json" -Encoding UTF8
  & "$env:WINDIR\System32\robocopy.exe" $live "$sshRoot\backup" /E /COPY:DAT /XJ /R:1 /W:1 /XD logs /XF sshd.pid | Out-Null
  if ($LASTEXITCODE -ge 8) { throw 'OpenSSH backup failed' }
  foreach ($file in Get-ChildItem $live -File -Force | Where-Object Name -ne sshd.pid) {
    if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath "$sshRoot\backup\$($file.Name)").Hash) { throw 'OpenSSH backup mismatch' }
  }
  $worker = @'
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (-not (Test-Path "$root\pending.json")) { exit 1 }
try {
  $p = Start-Process "$env:WINDIR\System32\msiexec.exe" -WindowStyle Hidden -ArgumentList '/i',('"' + $root + '\install.msi"'),'/qn','/norestart' -PassThru -Wait
  Set-Content "$root\exit" $p.ExitCode
} finally { Repair-Ssh $root }
'@
  $helpers = foreach ($fn in 'Ssh-Rules','Restore-SshRules','Ssh-AclMatches','Repair-Ssh') {
    "function $fn {" + (Get-Item "Function:\$fn").Definition + "}"
  }
  Set-Content "$sshRoot\install.ps1" ($helpers + $worker)
  $action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\conhost.exe' -Argument ('--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + $sshRoot + '\install.ps1"')
  Register-ScheduledTask -TaskName $sshTask -User SYSTEM -RunLevel Highest -Action $action -Force | Out-Null
  if ((Stopped) -or (Restart-Window)) { return }
  Remove-Item "$sshRoot\exit","$sshRoot\restarted" -ErrorAction SilentlyContinue
  Set-Content "$St\winget.$sshPackage.prior" $old
  Log "OpenSSH $old -> $new detached; MSI rollback is impossible"
  @{old=$old; new=$new; rules=$rules; hosts=@($hosts.registrationId)} | ConvertTo-Json -Depth 4 | Set-Content "$sshRoot\pending.tmp"
  Move-Item "$sshRoot\pending.tmp" "$sshRoot\pending.json"
  Start-ScheduledTask -TaskName $sshTask
}
function Verify-SshUpdate {
  $pending = "$sshRoot\pending.json"
  if (-not (Test-Path $pending)) { return }
  $task = Get-ScheduledTask -TaskName $sshTask -ErrorAction SilentlyContinue
  if ($task -and $task.State -in 'Running','Queued') {
    if (-not (Recent $pending 600)) { Once "ssh overrun $((Get-Content $pending -Raw | ConvertFrom-Json).new)" 'OpenSSH MSI overrun; task left running' }
    return
  }
  $saved = Get-Content $pending -Raw | ConvertFrom-Json
  $key = "winget $sshPackage $($saved.new)"
  try {
    Repair-Ssh $sshRoot
    $probeFailed = $false
    try { Check-SshLogin } catch {
      $retry = "$sshRoot\restarted"
      if (-not (Test-Path $retry)) {
        [IO.File]::WriteAllText($retry, '')
        Restart-Service sshd
        try { Check-SshLogin } catch { $probeFailed = $true }
      } else { $probeFailed = $true }
    }
    $online = { @(X paseo.cmd host ls --json | Out-String | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object status -eq 'online' | Select-Object -ExpandProperty registrationId) }
    $connected = try { & $online } catch { @() }
    if (@($saved.hosts | Where-Object { $_ -notin $connected }).Count) {
      try { Daemon-Stop } finally { Daemon-Start }
      Daemon-Ok
      $connected = & $online
      if (@($saved.hosts | Where-Object { $_ -notin $connected }).Count) { throw 'Paseo tunnels offline after daemon restart' }
    }
    if ($probeFailed) { throw 'fresh SSH login failed host or user PATH check after one sshd restart' }
    $code = Get-Content "$sshRoot\exit"
    if ($code -in 3010,1641) { throw 'OpenSSH requires reboot review' }
    if ($code -ne '0') { throw 'MSI did not report success' }
    Winget-Check $sshPackage $saved.new $null
    Log "$key verified fresh login, user PATH and Paseo tunnels"
  } catch {
    Add-Content "$St\failed" $key
    Once $key "$key verification failed: $_; use RustDesk for recovery, MSI rollback impossible"
  }
  Remove-Item -LiteralPath $pending
  if ($task) { Unregister-ScheduledTask -TaskName $sshTask -Confirm:$false }
}
function Msi-Location($code) {
  $msi = New-Object -ComObject WindowsInstaller.Installer
  $db = $msi.OpenDatabase($msi.ProductInfo($code,'LocalPackage'),0)
  $view = $db.OpenView('SELECT Component.ComponentId, File.FileName FROM Component, File WHERE Component.Component = File.Component_')
  $view.Execute()
  $dir = $null
  while ($record = $view.Fetch()) {
    if ($record.StringData(2) -notmatch '\.exe$' -or -not $record.StringData(1)) { continue }
    $path = $msi.ComponentPath($code,$record.StringData(1))
    if ($path -notmatch '^[a-z]:\\' -or -not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
    if (-not $dir) { $dir = Split-Path -Parent $path }
    while (-not $path.StartsWith("$dir\",'OrdinalIgnoreCase')) {
      $dir = Split-Path -Parent $dir
      if (-not $dir) { return }
    }
  }
  $dir
}
function Registry-Location($entry) {
  $hive = if ($entry.Scope -eq 'Machine') { 'HKLM' } else { 'HKCU' }
  $roots = foreach ($view in 'Software','Software\WOW6432Node') { "$($hive):\$view\Microsoft\Windows\CurrentVersion\Uninstall" }
  $all = @(foreach ($root in $roots) {
    if (Test-Path -LiteralPath $root) { Get-ChildItem -LiteralPath $root }
  })
  $keys = @($all | Where-Object PSChildName -eq $entry.Code)
  if (-not $keys.Count -and $entry.Upgrade) {
    $products = (New-Object -ComObject WindowsInstaller.Installer).RelatedProducts($entry.Upgrade.ToUpperInvariant())
    $codes = for ($i=0; $i -lt $products.Count; $i++) { $products.Item($i) }
    $keys = @($all | Where-Object PSChildName -in @($codes))
  }
  if (-not $keys.Count -and $entry.Publisher) {
    $keys = @($all | Where-Object { $_.GetValue('DisplayName') -eq $entry.Name -and $_.GetValue('Publisher') -eq $entry.Publisher })
  }
  if ($keys.Count -ne 1) { return }
  $key = $keys[0]
  $dir = $key.GetValue('InstallLocation')
  if ($dir -match '^[a-z]:\\' -and [IO.Path]::GetFullPath($dir) -eq $dir) { return $dir }
  $bases = @($env:ProgramFiles,${env:ProgramFiles(x86)})
  if ($entry.Scope -eq 'User') { $bases += $LA }
  $paths = foreach ($field in 'UninstallString','DisplayIcon') {
    if ($key.GetValue($field) -match '^"?([a-z]:\\[^"<>|]+?\.(?:exe|ico))"?(?:,\s*-?\d+|\s.*)?$') {
      $file = $Matches[1]
      if (Test-Path -LiteralPath $file -PathType Leaf) { Split-Path -Parent $file }
    }
  }
  if ($key.GetValue('WindowsInstaller') -eq 1) { $paths = @(Msi-Location $key.PSChildName) + @($paths) }
  foreach ($dir in $paths) {
    if (-not $dir -or [IO.Path]::GetFullPath($dir) -ne $dir) { continue }
    foreach ($base in $bases) {
      if (-not $base -or -not $dir.StartsWith("$base\",'OrdinalIgnoreCase')) { continue }
      $under = '^"?' + [regex]::Escape($dir) + '(?:\\|"?$)'
      foreach ($other in $all) {
        if ($other.Name -ne $key.Name -and @($other.GetValue('InstallLocation'),$other.GetValue('DisplayIcon'),$other.GetValue('UninstallString')) -match $under) { return }
      }
      return $dir
    }
  }
}
function Winget-Locations($lines) {
  $locations = @{}; $id = $null
  foreach ($line in $lines) {
    if ($line -match '^\(\d+/\d+\) (.+) \[([^\]]+)\]$') {
      $id = $Matches[2]
      if ($locations.ContainsKey($id)) { $locations[$id] = $null; $id = $null }
      else { $locations[$id] = @{ Name=$Matches[1]; Code=$null; Dir=$null; Scope=$null; Publisher=$null; Upgrade=$null; Store=$false } }
    } elseif ($id -and $line -match '^Installed Scope: (User|Machine)\s*$') {
      $locations[$id].Scope = $Matches[1]
    } elseif ($id -and $line -match '^Product Code: (.+)$') {
      $locations[$id].Code = $Matches[1].Trim()
    } elseif ($id -and $line -match '^Upgrade Code: (.+)$') {
      $locations[$id].Upgrade = $Matches[1].Trim()
    } elseif ($id -and $line -match '^Publisher: (.+)$') {
      $locations[$id].Publisher = $Matches[1].Trim()
    } elseif ($id -and $line -match '^Local Identifier: MSIX\\') {
      $locations[$id].Store = $true
    } elseif ($id -and $line -match '^Installed Location: ([A-Za-z]:\\.+)$') {
      $locations[$id].Dir = $Matches[1]
    }
  }
  $locations
}
function Winget-Check($id,$version,$dir,[bool]$restore=$false,$scope='machine') {
  $rows = @(Winget-Rows (Winget list --id $id --exact --scope $scope --source winget --disable-interactivity))
  if ($rows.Count -ne 1 -or $rows[0].Id -ne $id -or $rows[0].Old -eq 'Unknown') { throw "cannot verify $id" }
  $item = $rows[0]
  if ($restore) {
    if ($item.Old -ne $version) { throw "prior version not installed: $id" }
  } elseif ($item.New -and ($id -ne 'Python.Launcher' -or (Python-Patch $id $item.Old $item.New))) {
    throw "upgrade still available for $id"
  }
  if ($id -like 'Python.Python.*') { X "$dir\python.exe" -I -S -c 'import ssl, sqlite3' | Out-Null }
  if ($id -eq 'Paseo.Paseo' -and (Paseo-DesktopVersion) -ne $version) { throw 'Paseo executable version mismatch' }
}
function Paseo-DesktopVersion {
  $files = @(Get-Item -LiteralPath "$LA\Programs\Paseo\Paseo.exe","$env:ProgramFiles\Paseo\Paseo.exe" -ErrorAction SilentlyContinue)
  if ($files.Count -ne 1 -or $files[0].VersionInfo.ProductVersion -notmatch '^(\d+\.\d+\.\d+)(?:\.0)?$') { throw 'ambiguous Paseo install' }
  $Matches[1]
}
function Winget-Defer($id,$new) {
  if (-not $logonPackage) { Skip-Package "$id $new ($dir)" 'busy'; return }
  Log "$id $new busy; staged for next logon"
  if ($Mode -eq 'plan') { "$id $new busy; stage for logon ($dir)"; return }
  $deferred.Add($id)
}
function Winget-Sweep([string[]]$retry = @()) {
  $script:sweepTarget = 'inventory'
  $scope = if (Elevated) { 'machine' } else { 'user' }
  $stamp = "$St\winget.$scope.check"
  if ($Mode -eq 'run') {
    if ((Stopped) -or (Restart-Window)) { return }
    $skips = @{}
    if (-not (Sweep-Space WinGet)) {
      if (-not $retry.Count) { Save-Skips "winget.$scope" }
      return
    }
    if (-not $retry.Count) {
      if (Recent $stamp 21600) { return }
      [IO.File]::WriteAllText($stamp, '')
    }
    $deferred = [Collections.Generic.List[string]]::new()
  }
  $lines = Winget upgrade --source winget --disable-interactivity
  if ($lines -match '^No (available upgrade|applicable update)') {
    if ($Mode -eq 'run') {
      if (-not $retry.Count) { Save-Skips "winget.$scope" }
      [IO.File]::WriteAllText($queue,'')
    }
    return
  }
  $rows = Winget-Rows $lines
  $locations = Winget-Locations (Winget list --upgrade-available --details --source winget --disable-interactivity)
  foreach ($row in ($rows | Sort-Object { $_.Id -eq $sshPackage })) {
    $id=$row.Id; $old=$row.Old; $new=$row.New; $hold=Winget-Hold $id
    if ($id -eq 'MSYS2.MSYS2') { continue }
    $target = $id -in 'Google.AndroidStudio','Autodesk.Fusion' -or $id -match '^Oracle\.JDK\.'
    $logonPackage = $target -or $id -in 'AutoHotkey.AutoHotkey','Python.Launcher'
    if ($retry.Count -and (-not $logonPackage -or $id -notin $retry)) { continue }
    $entry = $locations[$id]
    if ($id -eq 'Microsoft.WSL') {
      $hostLabel = if ($env:UPDATE_HOST_ALIAS) { $env:UPDATE_HOST_ALIAS } else { 'this PC' }
      Skip-Package "$id $new" "forbidden: no virtualization on $hostLabel"; continue
    }
    if ($entry -and $entry.Store -and -not $entry.Scope -and -not $hold) {
      Log "$id $new Store updates it"
      if ($Mode -eq 'plan') { "$id $new Store updates it" }
      continue
    }
    if (-not $entry -or -not $entry.Scope) { Skip-Package "$id $new" 'unknown install scope'; continue }
    if ($Mode -eq 'run' -and $entry.Scope -ne $scope) { Log "$id $new delegated to $($entry.Scope) task"; continue }
    if ($row.Explicit -and -not $hold -and -not $target) { $hold='installer review' }
    if ($id -in $pythonPackages) {
      try { $new = Python-Patch $id $old $new } catch {
        Skip-Package "$id $old" 'cannot determine patch'; continue
      }
      if (-not $new) { continue }
    }
    if ($Mode -eq 'run' -and ((Stopped) -or (Restart-Window))) { return }
    $key = "winget $id $new"
    $script:sweepTarget = "$id $new"
    if ($hold) { Skip-Package "$id $new" "held: $hold"; continue }
    if ((Has "$St\failed" $key) -or $old -eq 'Unknown' -or -not $new) { continue }
    if ($id -eq $sshPackage) {
      if ($Mode -eq 'plan') { "$id $old -> $new (SSH task)"; continue }
      try { Start-SshUpdate $old $new } catch {
        if (-not (Test-Path "$sshRoot\pending.json")) { Skip-Package "$id $new" "OpenSSH staging: $_" 'OpenSSH staging' }
      }
      break
    }
    try {
      $dir = $entry.Dir
      if (-not $dir -and $id -in $pythonPackages) { $dir = Python-Location $id }
      if (-not $dir -and $entry -and $id -notin $pythonPackages) { $dir = Registry-Location $entry }
      $busy = (Winget-Busy $id) -or ($dir -and (In-Use $dir))
    } catch { Skip-Package "$id $new" "busy check failed: $_" 'busy check failed'; continue }
    if ($Mode -eq 'run' -and $id -in $pythonPackages -and $id -ne 'Python.Launcher') {
      $counter = "$St\$id.busy"
      if ($busy) {
        Add-Content $counter $new
        if (@(Get-Content $counter -Tail 4 | Where-Object { $_ -eq $new }).Count -eq 4) {
          Skip-Package "$id $new" 'deferred for four sweeps'; continue
        }
      } else { Remove-Item $counter -ErrorAction SilentlyContinue }
    }
    $type = if ($id -eq 'Python.Launcher' -and $dir -like '*\py.exe') { 'Leaf' } else { 'Container' }
    if (-not $dir -or -not (Test-Path -LiteralPath $dir -PathType $type)) {
      Skip-Package "$id $new" 'unknown InstallLocation'; continue
    }
    if ($id -eq 'Paseo.Paseo') {
      try { $old = Paseo-DesktopVersion } catch { Skip-Package "$id $new" 'cannot read Paseo desktop version'; continue }
      if (-not (Newer $new $old)) { continue }
    }
    if ($new -match '(alpha|beta|preview|nightly|insider|[-.]rc\d*)') { continue }
    if ($old -notmatch '^v?\d[\w.+ ()-]*$' -or $new -notmatch '^v?\d[\w.+ ()-]*$') { Skip-Package "$id $new" 'needs version review'; continue }
    # Never use a shared installation root as a process termination boundary.
    if ($dir.TrimEnd('\') -in @($env:WINDIR,$env:ProgramFiles,${env:ProgramFiles(x86)},$env:USERPROFILE,$LA,"$LA\Programs",$env:APPDATA,$env:ProgramData) -or $dir -match '^[a-z]:\\+$') {
      Skip-Package "$id $new" 'shared InstallLocation'; continue
    }
    if ($busy) { Winget-Defer $id $new; continue }
    if ($Mode -eq 'plan') { "$id $old -> $new $($entry.Scope) ($dir) pending installer review"; continue }
    try { $review = Winget-Review $id $new $scope }
    catch {
      $reason = if ("$_" -match 'exit -1978335215:') { 'installer hash mismatch' } else { 'installer review' }
      Skip-Package "$id $new" "staged: $_" $reason; continue
    }
    if ($review) { Skip-Package "$id $new" $review; continue }
    $options = @('--id',$id,'--exact','--scope',$scope,'--source','winget','--silent','--disable-interactivity','--skip-dependencies','--accept-package-agreements','--accept-source-agreements')
    if ((Stopped) -or (Restart-Window)) { return }
    try { if ((Winget-Busy $id) -or (In-Use $dir)) { Winget-Defer $id $new; continue } }
    catch { Skip-Package "$id $new" "busy check failed: $_" 'busy check failed'; continue }
    Set-Content -LiteralPath "$St\winget.$id.prior" -Value $old
    try {
      Winget-Apply (@('upgrade') + $options + @('--version',$new)) $dir $key
      Winget-Check $id $new $dir $false $scope; Log "$id $old -> $new ok"
    } catch {
      Log "$key failed: $_"
      if ("$_" -match 'installer overrun|timed out|1618\b') { throw "$key $_" }
      if ("$_" -match 'reboot|restart required|3010\b|sign.in|licen[cs]e|elevation|UAC|interactive install') {
        Add-Content "$St\failed" $key
        Once $key "$id $new needs installer review: $_ (prior --version $old)"; continue
      }
      Add-Content "$St\failed" $key
      try {
        if ((Winget-Busy $id) -or (In-Use $dir)) { throw 'busy' }
        try { Winget-Check $id $old $dir $true $scope } catch {
          if ("$_" -match 'timed out') { throw }
          $review = Winget-Review $id $old $scope
          if ($review) { throw "rollback staged: $review" }
          if ((Winget-Busy $id) -or (In-Use $dir)) { throw 'busy' }
          Winget-Apply (@('install') + $options + @('--version',$old,'--force')) $dir $key
          Winget-Check $id $old $dir $true $scope
        }
        Say "$id $new failed; verified prior $old"
      } catch { if ("$_" -match 'installer overrun') { throw }; Say "$id $new failed; check prompts or reboot, restore pin $id --version $old" }
    }
  }
  if ($Mode -eq 'plan') { "Expected WinGet summary before installer review: $($skips.Count)"; return }
  if ($logon) { [IO.File]::WriteAllLines($queue,[string[]](@($logon) + $deferred.ToArray())) }
  if (-not $retry.Count) { Save-Skips "winget.$scope" }
}

function Rollout { X $NodeExe "$PSScriptRoot\rollout.mjs" @args }
function Turns { Rollout gate "$(Paseo-Root)\node_modules\@getpaseo\cli\bin\paseo" $St }
function Reject-Version {
  try { Rollout fail $name $n } catch { Say "$name $n failure broadcast incomplete: $_" }
}
function Update-One($shared = $false, $budget = 300) {
  $retry = Join-Path $St "stage-failed.$name.$([version]$n)"
  if (Recent $retry 21600) { Skip-Package "$name $n" 'staging failed'; return }
  $saved = $B; $work = $null; $pending = $null
  if ($name -in 'claude','agy','codex','node','rustdesk','tailscale') {
    $pending = "$B\$name.pending"; $B = $pending
    $work = "$S\$name.work"; $S = $work
    if ((Test-Path $pending) -or (Test-Path $work)) { Once "pending $name $n" "$name unresolved staging or rollback; inspect $pending and $work"; return }
  }
  try {
    if ($pending) { New-Item -ItemType Directory $pending, $work | Out-Null }
    $candidate = $null; $created = $null
    if ($name -eq 'cursor') {
      $priorCursor = Cursor-Version
      $cursorBefore = @(Get-ChildItem -LiteralPath "$CU\versions" -Directory -Force | ForEach-Object Name)
    } elseif ($n -cmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
      $candidate = switch ($name) {
        pi { "$PIR\app-$n" }
        mcporter { "$MP\v$n" }
        paseo { "$LA\paseo-$n" }
      }
      if ($candidate -and (Test-Path -LiteralPath $candidate)) { $candidate = $null }
    }
    & $t.stage $c $n
    if ($candidate) { $created = (Get-Item -LiteralPath $candidate).CreationTimeUtc.Ticks }
  } catch {
    Log "$name stage: $_"
    if ("$_" -notlike 'LATER:*') {
      [IO.File]::WriteAllText($retry, '')
      Skip-Package "$name $n" 'staging failed'
    }
    if ($pending) { foreach ($dir in $pending,$work) { if (Test-Path -LiteralPath $dir) { Remove-Tree $dir } } }
    return
  }
  try {
    & $t.apply $c $n
    if ($name -ne 'paseo') { if ($shared) { Daemon-Heal $budget } else { Daemon-Heal } }
    & $t.ok $n
    if ($shared) { Turns }
    Log "$name $c -> $n ok"
  }
  catch {
    $why = "$_"; Log "$name failed: $why"; Add-Content "$St\failed" "$name $n"
    try { & $t.back $c $n; Daemon-Heal; & $t.ok $c; Say "$name $n failed ($why); rolled back to $c" }
    catch { Log "$name rollback: $_"; Say "$name $n failed ($why) and the rollback to $c FAILED ($_); backup in $B, needs a person"; return }
    finally { if ($shared) { Reject-Version } }
    try {
      if ($pending) { Remove-Tree $pending; Remove-Tree $work }
      if ($created -and (Test-Path -LiteralPath $candidate) -and (Get-Item -LiteralPath $candidate).CreationTimeUtc.Ticks -eq $created) {
        if ($name -eq 'paseo' -and (Paseo-Root) -ne "$LA\paseo-$c\release") { throw 'unexpected Paseo rollback target' }
        Remove-Install $candidate
      }
    } catch { Say "$name failed install retained: $_" }
    return
  }
  try {
    if ($pending) { Publish-Backup $pending $saved; Remove-Tree $work }
    Finish-Install
  } catch { Say "$name updated but retention failed: $_"; return }
  if ($shared) {
    try { Rollout pass $name $n $c }
    catch {
      $B = $saved
      try { & $t.back $c $n; & $t.ok $c; Say "$name $n receipt failed; restored $c" }
      catch { Say "$name $n receipt and rollback FAILED: $_" }
    }
  }
}

if ($Mode -eq 'run' -and (Elevated) -and (Test-Path "$sshRoot\pending.json")) {
  if (Restart-Window) { exit 0 }
  Verify-SshUpdate
  Flush
  if (Test-Path "$sshRoot\pending.json") { exit 0 }
}
if ($Mode -eq 'run' -and (Elevated)) {
  try { Sync-SshPath } catch { Say "OpenSSH PATH maintenance failed: $_"; Flush }
}
if ($Mode -eq 'run' -and $retryIds.Count) {
  try { Winget-Sweep $retryIds } catch {
    [IO.File]::WriteAllLines($queue,[string[]](@($logon) + $retryIds))
    Sweep-Failure WinGet $_; Flush; exit 1
  }
}
foreach ($name in 'claude', 'codex', 'pi', 'agy', 'cursor', 'mcporter', 'node', 'paseo', 'rustdesk', 'tailscale') {
  if ($Only.Count -and $Only -notcontains $name) { continue }
  $t = Get-Variable $name -ValueOnly; $c = try { "$(& $t.cur)".Trim() } catch { '' }; if (-not $c) { continue }
  $shared = $false; $budget = 300
  $ordered = $name -in 'paseo','pi','codex','claude' -and (Test-Path "$HOME.localstateloadout
olloutorder.json")
  $n = if ($Only -contains 'rollback-only') { 'rollback-only' } else { try { "$(& $t.new)".Trim() } catch { '' } }
  $targetVersion = if ($n) { $n } else { '?' }
  if ($Mode -eq 'plan') {
    $note = if ($ordered) { try { " ($(Rollout plan $name $c $targetVersion))" } catch { ' (cannot read rollout state)' } }
    '{0,-12} {1,-14} {2}{3}' -f $name, $c, $targetVersion, $note; continue
  }
  Log "$name installed=$c latest=$n"
  if ($ordered) {
    try { $decision = Rollout decide $name $c $targetVersion }
    catch { Skip-Package $name "rollout state: $_" 'cannot read rollout state'; continue }
    if ($decision -match '^back (\d+\.\d+\.\d+)$') {
      $prior = $Matches[1]
      try { & $t.back $prior $c; & $t.ok $prior; Rollout restored $name $c; Log "$name $c withdrawn; restored $prior" }
      catch { Say "$name $c rollback to $prior FAILED: $_" }
      continue
    }
    if ($decision -eq 'current' -or $Only -contains 'rollback-only') { continue }
    if ($decision -eq 'overdue') { Once "wait $name $n" "$name $n awaiting rollout receipt for 24h; held"; continue }
    $shared = $decision -ne 'ungated'
  }
  if ($shared) {
    if ($decision -notmatch '^apply (\d+)$') { Skip-Package $name "rollout: $decision"; continue }
    $budget = [int]$Matches[1]
    if ($c -eq $n) {
      try { Turns; Rollout pass $name $n $c } catch { Reject-Version; Say "$name $n failed rollout gates: $_" }
      continue
    }
  }
  if ($name -eq 'paseo' -and (Restart-Window)) { Skip-Package $name 'restart window'; continue }
  if (-not $n -or -not (Newer $n $c) -or (Has "$St\failed" "$name $n")) { continue }
  Update-One $shared $budget
}
if ($Mode -eq 'run') {
  if (-not $Only.Count -and -not (Stopped)) { Save-Skips run }
  if ($NodeExe -and (-not $Only.Count -or $Only -contains 'node')) {
    try { Check-NodeRuntime } catch { Log 'Node runtime alert state unavailable' }
  }
  if (-not $Only.Count -or $Only -contains 'codex') { Check-CodexParity }
  if (-not $Only.Count -or @($Only | Where-Object { $_ -notin 'winget','msys2' }).Count) { Reload-Idle }
}
if ((-not $Only.Count -or $Only -contains 'winget' -or ($Only -contains 'msys2' -and -not (Elevated))) -and (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
  try { Winget-Sweep } catch { if ($Mode -eq 'run') { Sweep-Failure WinGet $_ } else { throw } }
}
if (-not $Only.Count -or $Only -contains 'msys2') {
  try { Msys-Sweep } catch { if ($Mode -eq 'run') { Sweep-Failure MSYS2 $_ } else { throw } }
}
if ($Mode -eq 'run') { Send-Skips; Flush }
exit 0
