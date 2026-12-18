# Fleet auto-update

One script per host, started by the host's scheduler, brings every stack tool to its latest stable release. For each
tool it compares the installed version with the latest, keeps the replaced version as the one backup, upgrades, checks
health, and on a failed check rolls back once. It sends the owning PM one line per failure, rollback or blocked
version, and nothing on success. A version that failed is not tried again; the next release is.

Except for a single manager or Homebrew formula selector, each run then reloads (`paseo agent reload`) each idle agent on this host whose CLI (Claude Code, Codex, Pi,
Antigravity) changed after the agent last started: daemon start, agent creation, or this script's last reload of it.
Busy agents, including those with running background jobs, wait for the next run; a failed reload sends one line. Not on weekdays 08:00 to 09:30 America/New_York.

- `update.sh plan|run [tool ...]` for macOS and Linux.
- `update.ps1 plan|run [tool ...]` for Windows, run elevated except for the standard-user `msys2` selector.

`plan` prints tool, installed and latest without installing or notifying. Both modes refresh version metadata.
The scheduler starts `run` every 15 minutes and on startup or reconnect where supported. Overlapping runs skip
on the host lock. After locking, a full run skips if the previous full check started less than five minutes
ago (`last-check`). Explicit tool selections bypass this debounce. A run waits a random 0 to 5 seconds before checking sources; plans do not wait.
Shared services (`cpa`, `paseo`, `rustdesk`, `tailscale`) restart in the same run. On macOS and Linux they skip
weekdays 08:00 to 09:30 America/New_York.

| Tool | Latest | Backup and switch | Health |
|---|---|---|---|
| Claude Code | `downloads.claude.ai` latest, checksum from its manifest | binary per version, link swap (Windows: file swap) | `--version` |
| Codex CLI | npm | npm folder per version, link swap (Windows: npm global, folder copy) | `--version`, `exec --help` |
| Pi | npm | `app-<v>` folder beside, `pi-app` pointer; the new Pi answers RPC before the pointer moves | the launcher answers RPC |
| Antigravity CLI | its updater's stable version | binary copy, `agy update` | `--version` |
| mcporter | npm | private npm prefixes in `~/.local/share/loadout/mcporter/v<version>`, switch `current` (plain version text) after staging | `--version` |
| Bitwarden CLI (macOS, npm global) | npm | package directory and CLI link | `--version` |
| uv (Linux, pipx default location) | PyPI | pipx environment | uv and uvx versions |
| Homebrew formulae (`UPDATE_BREW`, default `bun python@3.14`) | formulae.brew.sh | the previous keg | `brew linkage --test`; Python also imports ssl and sqlite3 |
| Node | latest LTS, SHASUMS256 | `bin/node` and npm of the prefix in use (Windows: MSI, with the Paseo daemon stopped and started around it) | version, npm, native packages of the Paseo install load, Pi starts (Windows: daemon reachable) |
| CLIProxyAPI fork (`UPDATE_CPA_PATCH`) | GitHub release; the tag plus the fork patch is built with Go | binary and catalog files; restart | version, every model served before, a tiny chat |
| Paseo | npm | install folder per version; link, systemd drop-in or task and npm shims; restart | reachable, version, Pi models, plugins running |
| Paseo Desktop (`paseo-desktop`) | getpaseo/paseo stable GitHub release, asset SHA256 | macOS bundle rename or standalone Debian amd64 package; keep the old bundle or verified prior package | version, notarized Developer ID and bundle identity or dpkg verification, headless Electron startup |
| RustDesk | GitHub release, sha256 digest | app, `.deb` or installer of the replaced version; restart | version, service running |
| Tailscale | pkgs.tailscale.com (macOS: the Homebrew formula's binaries in `/usr/local/bin`) | replaced `.deb`, MSI or binaries; restart | running, same tailnet IPs, same serve config |
| Models (source checkout via `UPDATE_LOADOUT`, run only) | bridge and CPA lists, Codex cache | seed `model-seen.json` silently per source; alert Config on new uncatalogued IDs (first five plus overflow and rejected counts) | no model calls or catalog changes |
| GenUI (vendored, `UPDATE_LOADOUT`) | npm | none on hosts: opens a re-vendor pull request in Loadout; CI, merge and sync install it | CI |

### Package sweeps

A full run includes `homebrew` (macOS), `winget` and `msys2` (Windows), or `apt` and `snap` (Linux, if installed).
Use those selectors alone for a manager-only inventory (`plan`) or sweep (`run`). Plans show candidates,
not a promise to install. Each manager has its own six-hour `<manager>.check` start stamp under the same
lock, STOP and fleet switch as the 15-minute run. Sweeps skip the weekday restart window above. They
record `<kind>.<package>.prior` before changing a package and leave running applications for a later sweep.
No application launch for verification, forced exit of pre-existing apps or automatic reboot. Windows
stops new post-install relaunches as described below. The SSH exception can interrupt sessions.
Process matching is best effort, not an installer sandbox.

- **Homebrew:** unpinned formulae (including ripgrep and fd) use the previous-keg transaction below,
  linkage and a same-name binary's `--version` when supported before upgrade. Defer multi-package plans so
  dependencies get their own checks. Skip version decreases and runtime dependencies recorded in the installed
  receipts of held, pinned or separately managed kegs. Casks include auto-updaters via `--greedy-auto-updates`, not unversioned
  latest releases. Only idle single-app bundles with simple artifacts use `--no-quit`; save the app and
  Caskroom metadata and verify bundle version and signature. Complex installers need review.
- **WinGet:** `upgrade --all` has no exclusion flag. Enumerate the winget source once and run silent,
  noninteractive exact-ID upgrades with both agreement flags and no dependency expansion. No unknown
  versions. Skip missing installation directories and defer if a process image or loaded module is under
  the installation directory. Stage shared runtimes (Visual C++, .NET, Windows App Runtime) and reboot
  results for review. Stop pre-install commands after 90 seconds; alert but never kill an installer after
  ten minutes. Require the exact ID to be installed with no applicable upgrade remaining, not an exact
  match between installer and catalog version strings. Paseo desktop waits for exit, uses the
  EXE version even if registration is stale, relies on WinGet's installer hash and verifies the EXE
  without launching it. If changed and unhealthy, try one direct install of the previous `--version`;
  report the pin if unavailable or unverified. This does not update the Paseo daemon.
  Python 3.13, 3.14 and Python Launcher take only same-minor patches and wait for interpreters to exit.
  When WinGet omits the directory, use an unambiguous PythonCore InstallPath from HKLM/HKCU or the
  installed `py.exe` launcher path. Alert once after four consecutive busy sweeps; smoke-test interpreters
  with `import ssl, sqlite3`.
  Fusion, Oracle JDK and Android Studio (explicitly targeted) also wait while in use.
- **Microsoft.OpenSSH.Preview:** automatic exception to the idle and rollback rules. Live sessions and
  tunnels can drop. Require a fresh login via `UPDATE_PM_HOST` (`ssh://alias`; relay trusts the computer
  name), online Paseo hosts and existing inbound SSH rules. Record the prior version and one private,
  ACL-preserving backup of ProgramData SSH configuration and keys. A detached SYSTEM task installs
  the Microsoft-signed WinGet MSI, restores changed configuration and keys, preserves firewall scope and
  starts sshd automatically. Snapshot inbound TCP 22 and sshd rules, including GUID names and the MSI
  display name. Disable new allows and require the original enabled set and scopes, even after a file
  restore error. Verification stays pending until an elevated run checks the fresh login and
  Paseo host registrations, restarting sshd once on login failure and using the existing daemon task for
  disconnected tunnels. MSI downgrade is blocked. On failed verification alert Config once for RustDesk recovery.
- **MSYS2:** skip the WinGet bootstrap installer. Run the `msys2` selector as a standard user only.
  Wait for MSYS2 and related toolchains to be idle. Record `pacman -Q` in `msys2.prior`, download with
  `-Syuw` and require prior archives in cache. Ignore guarded packages. Never kill a `-Su` or `-U` transaction;
  alert on overrun (ten minutes). After a runtime switch or shell restart request, use a fresh shell for
  a second pass. Check database and package files; on failure restore cached versions once with `-U`.
- **apt:** noninteractive, manually installed upgradable packages only. Wait up to 60 seconds
  for the dpkg lock. Respect apt holds, simulate an isolated
  upgrade, save the exact old .deb from cache or repository first, then verify dpkg status and version.
  A missing rollback archive blocks installation. **snap:** refresh stable snaps individually, verify the
  revision and revert to the recorded revision on failure. These selectors do not alter OS update timers.

Never sweep the following. These exclusions also apply where a tool has a separate guarded path:

- `rbw`: patched fork, guarded install.
- CLIProxyAPI, bridges, tunnels, other OpenSSH packages, Chrome Remote Desktop, Tailscale and RustDesk: protect remote access.
  Node, Bun and Python outside the Windows patch paths above: live runtimes. Paseo on Linux: CLI/daemon owner.
- Docker Desktop on macOS and virtualization on Windows (including WSL): system policy. AmneziaVPN: VPN owner.
- Hardware and drivers (iCUE, G HUB, FanControl, PawnIO, OpenRGB, PhysX, GPU drivers, PowerPanel): alert only.
  Games, launchers and anti-cheat (Roblox, RSI, Modrinth, Special K, BetterGI): skip.
- Sign-in, licence clicks, elevation, restart requirements and unapproved explicit-target installers: stage for review
  in the deduplicated Config outbox, not unattended interaction. Linux kernel and firmware changes stay
  with system maintenance.

### Guarded updates

Paseo Desktop is separate from the daemon. Its in-app updater installs through quit, so the scheduled
check uses the same release source without requesting a quit. It checks processes and open bundle paths
before and after staging, defers silently while busy and observes the shared restart window. A missing Mac
bundle is recovered from a verified pending backup. Linux requires `gh attestation verify` for the new package.
The rollback package must match the installed version and its GitHub release digest, even for older
releases without attestations. The smoke launches the executable in Electron's Node mode, not the UI. If someone launches during a failed switch, recovery leaves
the pending backup for inspection rather than replacing a running app. Linux skips APT-sourced packages;
Windows belongs to the WinGet sweep, not this selector.

Use `brew` for the configured formulae or `brew.<formula>` for one installed formula. The separate Node LTS updater
skips Homebrew kegs. Keep `brew.rb` beside `update.sh`: it runs with Homebrew's Ruby and requires the signed packages API.
Only `brew.node` uses that transaction. It requires a matching stable bottle, a healthy baseline and already-active
runtime dependencies. It refuses pins or an existing destination and never updates a dependency. On failure it
restores split links and npm once, then checks linkage and the actual Node, npm and npx commands. If another writer
replaces a journaled path, recovery stops rather than overwriting it; `backup/brew.node.pending/` blocks a retry.

Other formulae use Homebrew's usual upgrade and post-install steps, including the Pi credential check. With a
Node pin, the updater disables automatic dependent upgrades and excludes Node and the runtime dependencies in its
installed receipts from Homebrew's install plan. This is not a sandbox for arbitrary formula post-install scripts.

The CLIProxyAPI fork keeps its local catalog edits: rows the old version's catalog files had and the new ones lack are
added back after the restart. A patch that no longer applies to a new tag reports once that the fork needs a rebase.

Optional environment: `UPDATE_PM_HOST` (`ssh://<alias>` of the PM's daemon), `UPDATE_PM_PROJECT` (default `config`),
`UPDATE_BREW`, `UPDATE_LOADOUT`, `UPDATE_CPA_PATCH`, `UPDATE_CPA_MODEL` (default `claude-opus-5-5`), and
`UPDATE_PASEO_HOOK` (run with the new Paseo install folder and version before the switch, for local patches).

State: `${XDG_STATE_HOME:-~/.local/state}/loadout/update/` (`%LOCALAPPDATA%\loadout\update\`): `update.log`,
`backup/`, `stage/`, `failed` (versions never retried), `said`, and `outbox.<project>` for lines not yet delivered.
Direct HTTP version checks store the validator and response together in `version.<URL hash>`. They send
`If-None-Match` (or `If-Modified-Since`) when available and reuse the body only on HTTP 304, never on failure.
After six hours the next request is unconditional. A failed conditional check or a 304 without a cached body
drops the snapshot and retries once without a validator. Endpoints without validators get a normal GET. npm uses its own registry cache and revalidation. Downloads and
checksum checks still run only for an eligible update. A cached version is compared again, so a deferred
restart can proceed on the next eligible run without retrying failed versions or repeating alerts.
A staging failure writes a `stage-failed.*` stamp for that tool and version. Staging can retry after six hours;
a newer version is eligible immediately. This does not apply to Windows busy-process deferrals.

Backups replace the previous copy after health passes. A failed rollback leaves its pending copy for recovery;
inspect it before retrying. Versioned installs keep the current and immediately preceding targets. The updater
records the previous target's identity rather than sweeping a vendor directory. A still-running version stays
until a subsequent successful switch can retire it. Homebrew cleanup is limited to the recorded, unlinked keg;
other formulae, pinned kegs and split links are not cleanup candidates. On first switch without a record,
the updater adopts only the newest matching install older than the one being replaced. After a verified
rollback it can retire a failed candidate created by this run, never a preexisting version.

For the Unix transition run `update.sh cleanup-plan` first. Review its listing, then run `update.sh cleanup`.
Both take the updater lock and honor STOP. Cleanup records, but never deletes, the newest earlier Claude,
Pi and configured Homebrew formula installs (excluding Node). It removes only idle legacy CPA source trees,
Node distributions, RustDesk disk images and GenUI packages in stage. It also checks `~/.local/node-v<version>-<os>-<arch>`
for idle distributions, protecting `node-stable` and the fixed Node/npm rollback. Existing records, pending backups,
work directories and symlinks are not cleanup targets. Neither command checks for or installs updates.

Stop one host with a `STOP` file there. Stop every host with `auto-update/switch.json` in the fleet directory set to
anything but `"apply": "allowed"`; the fleet push copies it.

## Node runtime alerts

A selected `run` with managed Node also checks local runtime bindings, even when no upgrade is needed or an
upgrade rolls back. This check only reports to Config. `node-runtime.alert` holds outstanding findings; a clean
observation rearms them. A failed inventory source reports incomplete coverage instead of clearing its findings.
Inspect the named PID or job as its owner, verify the actual image and intended Node line, fix obsolete bindings
and use the service's own restart procedure only when idle. A different copy is not proof of an old version or CVE.

- Keep `node-runtime.py` beside `update.sh` (Python 3, `timeout`, 30-second scan). For visible `node`/`nodejs`
  images, macOS compares the first `lsof` text device/inode and Linux the `/proc` executable against managed
  Node. The inventory groups PIDs by mapped device and inode, displays sanitized paths with home as `~`,
  and drops exited or reused PIDs after the version checks (macOS `ps` start time, Linux `/proc` start ticks).
  On Linux, an unreadable Node executable owned by another effective UID is logged with UID and username
  instead of alerting. An unreadable executable with the same or unknown owner still alerts. A path from
  the first word of `ps -o args=` is a display hint only, never used to verify or run a binary.
  A replaced managed inode or deleted executable confirms a stale mapping, not its version. For alternate
  Node mappings and bindings, Linux checks ownership and version of Debian's packaged Node and macOS reads
  the resolved Homebrew Cellar version. Without that metadata, macOS probes a resolved node or nodejs only
  after strict Developer ID Application signature verification with a Team ID. The image and all ancestors
  must belong to root or the effective user and deny group and other writes. The probe rechecks device and
  inode, runs only `--version` with an empty environment and closed input, and stops at five seconds or 64
  output bytes. Jobs sharing a bundle are grouped by resolved binary; alerts use its path, not the job list. Different majors and same-major versions at least as new as managed Node are logged only. Unknown
  versions still warrant inspection.
- macOS checks regular plists in user and local LaunchAgents and local LaunchDaemons, not loaded overrides.
  Unreadable or malformed individual plists and unsupported job shapes are logged only. Directory inspection
  failures and unknown Node versions still trigger alerts.
  Linux checks loaded user and system services via `systemctl show`. Direct programs and explicit absolute
  PATH entries are inspected, including possible `node`/`npm` lookups by wrappers. PATH `npm` and `npx`
  bindings are classified by `node` on that same PATH. The npm package version is for logging only.
  A PATH match does not prove use. Inherited environments, environment files, shell expansion and wrapper
  contents are not inspected.
- Windows compares `node.exe` start time with the last recorded Node MSI install or rollback completion and
  image creation/write times. This is only a hint: out-of-band replacements can preserve timestamps, and
  processes started during installation may already use the new image. For alternate process images on fixed
  drives, Windows reads ProductVersion or FileVersion without running the image. Different majors and versions
  at least as new on the managed major are logged only. Older same-major or unknown versions still alert.
  Enabled Task Scheduler
  Exec actions are compared literally; bare names and variables need owner verification. No task path is probed.
- Hidden processes, renamed or embedded runtimes, other users' private jobs and jobs outside these sources can
  be missed. Unix alerts group matching PATH hints by job and show up to five new findings, prioritizing stale
  mappings and direct bindings. The alert gives the local file path for overflow. An unreadable inventory is
  preserved for retry. No process arguments or environment values are reported.

## Scheduling

Change the existing schedulers in place when the updater is idle. Keep the installed command and environment.

macOS: edit only the timing and trigger keys, preserving `ProgramArguments`, `EnvironmentVariables` and
`AbandonProcessGroup`. The resolver file is a best-effort network signal; reconnects without a rewrite wait
for the timer. Do not use `KeepAlive.NetworkState`: it is not a reconnect trigger.

```sh
(
  set -e
  plist=~/Library/LaunchAgents/com.loadout.auto-update.plist
  plutil -replace StartInterval -integer 900 "$plist"
  plutil -insert RunAtLoad -bool YES "$plist" 2>/dev/null || plutil -replace RunAtLoad -bool YES "$plist"
  plutil -extract WatchPaths xml1 -o - "$plist" >/dev/null 2>&1 || plutil -insert WatchPaths -array "$plist"
  plutil -extract WatchPaths xml1 -o - "$plist" | grep -Fq '<string>/var/run/resolv.conf</string>' ||
    plutil -insert WatchPaths.0 -string /var/run/resolv.conf "$plist"
  plutil -lint "$plist"
  launchctl bootout gui/$(id -u)/com.loadout.auto-update 2>/dev/null || true
  launchctl bootstrap gui/$(id -u) "$plist"
)
```

Linux: replace only the user timer. Leave the existing service, including its `ExecStart` and environment, intact.

```sh
printf '[Timer]\nOnBootSec=1min\nOnUnitActiveSec=15min\nRandomizedDelaySec=30s\nPersistent=false\n[Install]\nWantedBy=timers.target\n' > ~/.config/systemd/user/loadout-auto-update.timer
systemctl --user daemon-reload && systemctl --user enable loadout-auto-update.timer && systemctl --user restart loadout-auto-update.timer
```

On Linux with NetworkManager, add this to the existing root-owned dispatcher hook (replace `ACCOUNT` with the
user running the timer). Without a dispatcher the timer handles recovery. The user manager must be running;
boot before login requires lingering. No extra service is needed.

```sh
case "$2" in
  up|vpn-up) systemctl --user --machine=ACCOUNT@.host --no-block start loadout-auto-update.service ;;
esac
```

Windows (elevated PowerShell; the interactive task needs a signed-in user, so logon covers a missed boot).
The connect trigger uses NetworkProfile event 10000 when its operational log is enabled:

```powershell
$task = Get-ScheduledTask -TaskName loadout-auto-update -TaskPath '\' -ErrorAction Stop
$action = $task.Actions[0]
if ($task.Actions.Count -ne 1) { throw 'Review multiple actions before changing this task' }
$psArgs = $action.Arguments
if ($action.Execute -like '*conhost.exe' -and $psArgs -match '^--headless powershell\.exe (.+)$') {
  $psArgs = $Matches[1]
} elseif ((Split-Path -Leaf $action.Execute) -ne 'powershell.exe') { throw 'Review custom task wrapper' }
$action.Execute = 'C:\Windows\System32\conhost.exe'
$action.Arguments = '--headless powershell.exe -NonInteractive ' + ($psArgs -replace '^-NonInteractive +','')
$t = @(
  New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)
  New-ScheduledTaskTrigger -AtStartup
  New-ScheduledTaskTrigger -AtLogOn -User $task.Principal.UserId
)
$channel = 'Microsoft-Windows-NetworkProfile/Operational'
$logInfo = Get-WinEvent -ListLog $channel -ErrorAction SilentlyContinue
if ($logInfo -and $logInfo.IsEnabled) {
  $query = "<QueryList><Query Id='0' Path='$channel'><Select Path='$channel'>*[System[EventID=10000]]</Select></Query></QueryList>"
  $cls = Get-CimClass -Namespace 'root/Microsoft/Windows/TaskScheduler' -ClassName MSFT_TaskEventTrigger
  $e = New-CimInstance -CimClass $cls -ClientOnly
  $e.Enabled = $true
  $e.Subscription = $query
  $t += $e
}
$settings = $task.Settings
$settings.MultipleInstances = (New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew).MultipleInstances
Set-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -Action $action -Trigger $t -Settings $settings
```

Keep the main principal, working directory, script arguments and environment assignments. On MSYS2 hosts the operator also registers a separate
**standard-user** task from the installed updater directory. Use the same interactive account and user
environment as the main task. Offset the trigger to avoid the shared lock. The elevated task skips pacman;
the standard task still respects the six-hour stamp and requires cached prior versions.

```powershell
$script = (Resolve-Path -LiteralPath .\update.ps1).Path
$account = (Get-ScheduledTask -TaskName loadout-auto-update -TaskPath '\').Principal.UserId
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\conhost.exe' -Argument ('--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + $script + '" run msys2')
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(7) -RepetitionInterval (New-TimeSpan -Minutes 15)
Register-ScheduledTask -TaskName loadout-auto-update-msys2 -Action $action -Trigger $trigger -Principal $principal -Force
```

The updater itself registers the detached OpenSSH SYSTEM task in session 0. Its action is shown for
review only; do not register it separately or point it at a user-writable script:

```powershell
$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\conhost.exe' -Argument ('--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + $sshRoot + '\install.ps1"')
Register-ScheduledTask -TaskName $sshTask -User SYSTEM -RunLevel Highest -Action $action -Force | Out-Null
```

**Windows review gate: no visible window on either interactive desktop.** Check the installed actions
and observe a scheduled run while signed in. Hiding PowerShell alone can still flash a console at startup.
Native CLI calls inherit the headless console. WinGet, MSYS2 bash and batch-mode SSH use
`-NoNewWindow`; Pi RPC requests no window. MSI and RustDesk run hidden with `/qn` and
`--silent-install` respectively. WinGet requests `--silent --disable-interactivity` on both upgrade and
rollback. Stage installers requiring interaction; never retry in interactive mode.

Before upgrade or rollback, inspect the exact WinGet version. Download executable installers for PE
inspection. Stage console or unrecognized installers and self-installers (TaskSlinger or manifests with
`--internal-install`) for review. Portable binaries are copied, not run. After an idle package's installer
exits, stop and report new processes in its installation directory in the updater's interactive session.
Tailscale uses `TS_NOLAUNCH=1`. RustDesk checks for newly introduced main and tray roles immediately
and after its existing service delay, preserving pre-existing roles and the server.

Cleanup cannot prevent an initial flash or distinguish a manual launch during installation. It can miss
late launches or processes outside the installation directory. Check vendor installers that ignore silent
flags, start apps or trigger OS prompts, Cursor's downloaded script, CLI self-updates, npm and pacman
hooks, and `UPDATE_PASEO_HOOK`. The separately scheduled `paseo-daemon` must also start headlessly;
it does not inherit the updater console.

To trigger a check (subject to the five-minute debounce): `launchctl kickstart gui/$(id -u)/com.loadout.auto-update`,
`systemctl --user start loadout-auto-update`, or `Start-ScheduledTask loadout-auto-update`.
