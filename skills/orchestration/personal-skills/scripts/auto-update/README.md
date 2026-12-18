# Fleet auto-update

One script per host, started by the host's scheduler, brings every stack tool to its latest stable release. For each
tool it compares the installed version with the latest, keeps the replaced version as the one backup, upgrades, checks
health, and on a failed check rolls back once. It sends the owning PM one line per failure, rollback or blocked
version, and nothing on success. A version that failed is not tried again; the next release is.

Except for a single Homebrew selector, each run then reloads (`paseo agent reload`) each idle agent on this host whose CLI (Claude Code, Codex, Pi,
Antigravity) changed after the agent last started: daemon start, agent creation, or this script's last reload of it.
Busy agents, including those with running background jobs, wait for the next run; a failed reload sends one line. Not on weekdays 08:00 to 09:30 America/New_York.

- `update.sh plan|run [tool ...]` for macOS and Linux.
- `update.ps1 plan|run [tool ...]` for Windows, run elevated.

`plan` prints tool, installed and latest without installing or notifying. Both modes refresh version metadata.
The scheduler starts `run` every 15 minutes and on startup or reconnect where supported. Overlapping runs skip
on the host lock. A run waits a random 0 to 5 seconds before checking sources; plans do not wait.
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
| Homebrew formulae (`UPDATE_BREW`, default `ripgrep fd bun python@3.14`) | formulae.brew.sh | the previous keg | `brew linkage --test`; Python also imports ssl and sqlite3 |
| Node | latest LTS, SHASUMS256 | `bin/node` and npm of the prefix in use (Windows: MSI, with the Paseo daemon stopped and started around it) | version, npm, native packages of the Paseo install load, Pi starts (Windows: daemon reachable) |
| CLIProxyAPI fork (`UPDATE_CPA_PATCH`) | GitHub release; the tag plus the fork patch is built with Go | binary and catalog files; restart | version, every model served before, a tiny chat |
| Paseo | npm | install folder per version; link, systemd drop-in or task and npm shims; restart | reachable, version, Pi models, plugins running |
| RustDesk | GitHub release, sha256 digest | app, `.deb` or installer of the replaced version; restart | version, service running |
| Tailscale | pkgs.tailscale.com (macOS: the Homebrew formula's binaries in `/usr/local/bin`) | replaced `.deb`, MSI or binaries; restart | running, same tailnet IPs, same serve config |
| GenUI (vendored, `UPDATE_LOADOUT`) | npm | none on hosts: opens a re-vendor pull request in Loadout; CI, merge and sync install it | CI |

Use `brew` for the configured formulae or `brew.<formula>` for one installed formula. The separate Node LTS updater
skips Homebrew kegs. Keep `brew.rb` beside `update.sh`: it runs with Homebrew's Ruby and requires the signed packages API.
Only `brew.node` uses that transaction. It requires a matching stable bottle, a healthy baseline and already-active
runtime dependencies. It refuses pins or an existing destination and never updates a dependency. On failure it
restores split links and npm once, then checks linkage and the actual Node, npm and npx commands. If another writer
replaces a journaled path, recovery stops rather than overwriting it; `backup/brew.node/pending` blocks a retry.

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
Endpoints without validators get a normal GET. npm uses its own registry cache and revalidation. Downloads and
checksum checks still run only for an eligible update. A cached version is compared again, so a deferred
restart can proceed on the next eligible run without retrying failed versions or repeating alerts.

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
  Node. A replaced managed inode or deleted executable confirms a stale mapping, not its version.
- macOS checks regular plists in user and local LaunchAgents and local LaunchDaemons, not loaded overrides.
  Linux checks loaded user and system services via `systemctl show`. Direct programs and explicit absolute
  PATH entries are inspected, including possible `node`/`npm` lookups by wrappers. A PATH match does not prove
  use. Inherited environments, environment files, shell expansion and wrapper contents are not inspected.
- Windows compares `node.exe` start time with the last recorded Node MSI install or rollback completion and
  image creation/write times. This is only a hint: out-of-band replacements can preserve timestamps, and
  processes started during installation may already use the new image. Enabled Task Scheduler
  Exec actions are compared literally; bare names and variables need owner verification. No task path is probed.
- Hidden processes, renamed or embedded runtimes, other users' private jobs and jobs outside these sources can
  be missed. Unix alerts group matching PATH hints by job and show up to five new findings, prioritizing stale
  mappings and direct bindings. The alert gives the local file path for overflow. An unreadable inventory is
  preserved for retry. No process arguments or environment values are reported.

## Scheduling

Run from this directory. Preserve any site-specific environment variables when replacing an existing job.
On macOS, watch the system resolver file as a best-effort signal for network changes. A reconnect with no
resolver rewrite can wait for the timer. Do not use `KeepAlive.NetworkState`: it is not a reconnect trigger.

macOS (LaunchAgent; `AbandonProcessGroup` keeps a daemon the run restarted alive after it exits):

```sh
cat > ~/Library/LaunchAgents/com.loadout.auto-update.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.loadout.auto-update</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>$PWD/update.sh</string><string>run</string></array>
<key>EnvironmentVariables</key><dict><key>HOME</key><string>$HOME</string></dict>
<key>StartInterval</key><integer>900</integer>
<key>RunAtLoad</key><true/>
<key>WatchPaths</key><array><string>/var/run/resolv.conf</string></array>
<key>AbandonProcessGroup</key><true/>
<key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>
EOF
launchctl bootout gui/$(id -u)/com.loadout.auto-update 2>/dev/null
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.loadout.auto-update.plist
```

Linux (systemd user timer):

```sh
mkdir -p ~/.config/systemd/user
printf '[Service]\nType=oneshot\nKillMode=process\nExecStart=/bin/bash %s/update.sh run\n' "$PWD" > ~/.config/systemd/user/loadout-auto-update.service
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
$a = New-ScheduledTaskAction powershell.exe "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PWD\update.ps1`" run"
$t = @(
  New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)
  New-ScheduledTaskTrigger -AtStartup
  New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
)
$channel = 'Microsoft-Windows-NetworkProfile/Operational'
$logInfo = Get-WinEvent -ListLog $channel -ErrorAction SilentlyContinue
if ($logInfo -and $logInfo.IsEnabled) {
  $query = "<QueryList><Query Id='0' Path='$channel'><Select Path='$channel'>*[System[EventID=10000]]</Select></Query></QueryList>"
  $t += New-CimInstance -ClientOnly -Namespace 'root/Microsoft/Windows/TaskScheduler' -ClassName MSFT_TaskEventTrigger -Property @{ Enabled = $true; Subscription = $query }
}
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew
$p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
Register-ScheduledTask loadout-auto-update -Action $a -Trigger $t -Settings $settings -Principal $p -Force
```

Start one run now: `launchctl kickstart gui/$(id -u)/com.loadout.auto-update`,
`systemctl --user start loadout-auto-update`, or `Start-ScheduledTask loadout-auto-update`.
