"""Exercise the updater transactions with fake installers and private fixture paths only."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

UPDATE = Path(__file__).resolve().parents[1] / 'skills/orchestration/personal-skills/scripts/auto-update'


class BackupRetention(unittest.TestCase):
    def fixture(self, cmd, source):
        with tempfile.TemporaryDirectory() as tmp:
            if cmd[-1] == '-File':
                script = Path(tmp) / 'fixture.ps1'
                script.write_text(source, encoding='utf-8')
                source = script
            result = subprocess.run([*cmd, source], cwd=tmp, text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    @unittest.skipIf(os.name == 'nt', 'Unix updater')
    def test_paseo_desktop(self):
        sh = (UPDATE / 'update.sh').read_text()
        functions = sh[sh.index('log() {'):sh.index('# Claude Code:')]
        functions += sh[sh.index('desktop_version()'):sh.index('# Tailscale: Linux')]
        self.fixture(['/bin/bash', '-c'], functions + r'''
set -uo pipefail
ST=$PWD; B=$ST/backup; S=$ST/stage; LOG=$ST/log; HOST=fixture; PD=$ST/Paseo.app
OS=Darwin; MODE=run; ONLY=' paseo-desktop '; next=2.0.0; running=yes
mkdir "$B" "$S" "$PD"; echo 1.0.0 > "$PD/version"
window() { return 1; }; stopped() { return 1; }; pgrep() { [[ $running == yes ]]; }
idle_path() { [[ $1 == "$PD" ]]; }; desktop_version() { cat "$1/version"; }; stat() { echo 1; }
gh_latest() { echo "$next"; }; gh_get() { echo "$next" > "$4"; }
ditto() { mkdir "$4/Paseo.app"; cp "$3" "$4/Paseo.app/version"; }
codesign() { [[ $(desktop_version "$5") != 4.0.0 ]]; }
spctl() { echo 'source=Notarized Developer ID'; }
timeout() { [[ $ELECTRON_RUN_AS_NODE == 1 && $(desktop_cur) != 3.0.0 ]]; }
check() { update desktop paseo-desktop 1; }
check; check
[[ $(desktop_cur) == 1.0.0 && ! -e $ST/said && ! -e $ST/outbox.config && ! -e $ST/failed ]] || exit 1
running=no; check
[[ $(desktop_cur) == 2.0.0 && $(desktop_version "$B/Paseo.app") == 1.0.0 ]] || exit 1
next=3.0.0; check
[[ $(desktop_cur) == 2.0.0 && $(grep -c 'rolled back' "$ST/outbox.config") == 1 ]] || exit 1
next=4.0.0; check; check
[[ $(desktop_cur) == 2.0.0 && $(grep -c 'staging failed' "$ST/outbox.config") == 1 && $(grep -c 'step desktop_apply' "$LOG") == 2 ]]
''')

    @unittest.skipIf(os.name == 'nt', 'Unix updater')
    def test_unix_install_and_snapshot(self):
        sh = (UPDATE / 'update.sh').read_text()
        functions = sh[sh.index('log() {'):sh.index('# Claude Code:')]
        self.fixture(['/bin/bash', '-c'], functions + r'''
rd_file() { echo "rustdesk-$1-x86_64.deb"; }
set -uo pipefail
ST=$PWD; B=$ST/backup; S=$ST/stage; LOG=$ST/log; HOME=$ST; HOST=fixture
OS=$(uname -s); ONLY='  '; MODE=run; CLV=$ST/versions; CL=$ST/claude; AG=$ST/agy
mkdir "$B" "$S" "$CLV"; touch "$CLV/1.0.0" "$CLV/0.1.0" "$CLV/0.9.0"; chmod +x "$CLV/0.9.0"; echo 1.0.0 > "$AG"
idle_path() { [[ $1 != "$busy" ]]; }; busy=
claude_cur() { echo "$current"; }; claude_new() { echo "$next"; }
claude_stage() { touch "$CLV/$2"; }; claude_apply() { :; }; claude_back() { :; }
claude_ok() { [[ $1 != 4.0.0 ]]; }
agy_cur() { cat "$AG"; }; agy_new() { echo "$next"; }; agy_stage() { :; }
agy_apply() { echo "$2" > "$AG"; }; agy_ok() { [[ $1 != 4.0.0 ]]; }; agy_back() { cp "$B/agy" "$AG"; }
for i in 1 2 3; do
  current=$i.0.0; next=$((i+1)).0.0
  update claude; update agy
done
set -e
[[ ! -e $CLV/4.0.0 && ! -e $CLV/0.9.0 ]] || exit 1
[[ -f $CLV/0.1.0 && ! -e $CLV/1.0.0 && -f $CLV/2.0.0 && -f $CLV/3.0.0 ]] || exit 1
[[ $(cat "$AG") == 3.0.0 && $(cat "$B/agy") == 2.0.0 && ! -e $B/agy.pending ]] || exit 1
agy_stage() { echo attempt >> "$ST/attempts"; return 1; }
next=5.0.0; set +e; update agy; update agy; set -e
[[ $(cat "$ST/attempts") == attempt && ! -e $B/agy.pending && $(cat "$B/agy") == 2.0.0 ]] || exit 1
f=claude; t=claude; busy=$CLV/2.0.0
touch "$CLV/4.0.0"; finish_install 3.0.0 4.0.0
[[ -f $busy && -f $CLV/3.0.0 ]] || exit 1
busy=; touch "$CLV/5.0.0"; finish_install 4.0.0 5.0.0
[[ ! -e $CLV/2.0.0 && ! -e $CLV/3.0.0 && -f $CLV/4.0.0 && -f $CLV/5.0.0 ]] || exit 1
for f in cpa node rustdesk tailscale; do
  t=$f; saved=$ST/backup; B=$saved/$f.pending; work=$S/$f.work; OS=Linux
  for i in 1 2; do
    mkdir "$B" "$work"; touch "$work/$i"
    case $f in
      cpa|node) mkdir "$B/$f"; echo "$i" > "$B/$f/binary" ;;
      tailscale) touch "$B/tailscale_$i.0.0_amd64.deb" "$B/ts-ips" ;;
      rustdesk) touch "$B/rustdesk-$i.0.0-x86_64.deb" ;;
    esac
    commit_stage "$i.0.0" "$((i+1)).0.0"
    [[ ! -e $work && ! -e $B ]] || exit 1
  done
  mkdir "$B" "$work"; touch "$B/incomplete"; discard_stage
done
[[ ! -e $saved/tailscale_1.0.0_amd64.deb && -e $saved/tailscale_2.0.0_amd64.deb ]] || exit 1
[[ ! -e $saved/rustdesk-1.0.0-x86_64.deb && -e $saved/rustdesk-2.0.0-x86_64.deb ]] || exit 1
[[ $(cat "$saved/node/binary") == 2 && $(cat "$saved/cpa/binary") == 2 ]]
''')

    @unittest.skipIf(os.name == 'nt', 'Unix updater')
    def test_bash_guards_and_cleanup(self):
        sh = (UPDATE / 'update.sh').read_text()
        functions = sh[sh.index('log() {'):sh.index('# Claude Code:')]
        for start, end in [('node_put()', 'node_apply()'), ('rd_app()', 'rustdesk_apply()'),
                           ('mcporter_stage()', 'mp_point()'), ('cleanup_legacy()', '\nBREW_FORMULAE=')]:
            functions += sh[sh.index(start):sh.index(end, sh.index(start))] + '\n'
        functions += sh[sh.index('genui_pr()'):sh.index('  tar -xzf "$archive"')] + '  touch unexpected\n}\n'
        self.fixture(['/bin/bash', '-c'], functions + r'''
set -uo pipefail
ST=$PWD; S=$ST/stage; B=$ST/backup; LOG=$ST/log; HOME=$ST; OS=$(uname -s)
CLV=$ST/versions; CL=$ST/claude; PIR=; BREW_FORMULAE=; NP=$ST/node; NM=$NP/npm; NODE=$NP/bin/node
MP=$ST/mp; CPA=$ST/cliproxyapi; RDA=$ST/RustDesk.app; MODE=cleanup-plan
mkdir -p "$B" "$S" "$CLV" "$NP/bin" "$NM/npm.old" "$RDA.old" "$MP/v2.0.0" || exit 1
printf live > "$NODE"; printf replacement > candidate
sudo() { touch unexpected; return 1; }; sign() { :; }; npm() { return 0; }
step node_put candidate missing; [[ $? != 0 && $(cat "$NODE") == live ]] || exit 1
step rd_app missing; [[ $? != 0 && ! -e unexpected ]] || exit 1
f=mcporter; t=$f; saved=$B; B=$ST/pending; work=''; mkdir "$B"; touch "$B/agy" target; ln -s "$PWD/target" "$saved/agy"
step commit_stage 1 2; [[ $? != 0 && -L $saved/agy && -e $B/agy ]] || exit 1
B=$saved; saved=''; mkdir -p "$ST/work/plugins/genui"
git() { :; }; npm() { echo wrong-file; }
step genui_pr "$ST" "$ST/work" 1.0.0 abc; [[ $? != 0 && ! -e $ST/work/plugins/genui/unexpected ]] || exit 1
npm() { mkdir -p "$MP/stage/node_modules/.bin"; printf '#!/bin/sh\necho 2.0.0\n' > "$MP/stage/node_modules/.bin/mcporter"; chmod +x "$MP/stage/node_modules/.bin/mcporter"; }
step mcporter_stage 1.0.0 2.0.0; [[ $? != 0 && ! -e $MP/v2.0.0/stage ]] || exit 1
f=paseo; PSR=$ST/other; ptop() { echo "$1"; }; proot() { echo "$ST/paseo-2.0.0"; }
step install_layout 1.0.0 2.0.0; [[ $? != 0 ]] || exit 1
touch "$CLV/1.0.0" "$CLV/2.0.0"; chmod +x "$CLV/1.0.0"
ln -s "$CLV/2.0.0" "$CL"
local_node=$HOME/.local/node-v
for v in 1 2 3 4; do
  dist=$local_node$v.0.0-darwin-arm64
  mkdir -p "$dist/bin" "$dist/lib/node_modules/npm"
  touch "$dist/bin/node" "$dist/lib/node_modules/npm/package.json"; chmod +x "$dist/bin/node"
done
ln -s "$dist" "$HOME/.local/node-stable"; ln -s "$dist" "${local_node}5.0.0-darwin-arm64"
mkdir -p "$B/node/npm"; ln "${local_node}3.0.0-darwin-arm64/bin/node" "$B/node/node"
timeout() { printf 'ftxt\nn%s\nn%s\n' "${local_node}2.0.0-darwin-arm64/bin/node" "$S/rustdesk-1.0.0-aarch64.dmg"; }
ps() { echo fixture; }
mkdir -p "$S/node-v1.0.0-linux-x64/bin" "$S/cpa-1.0.0/.git" "$S/other.work"; touch "$S/node-v1.0.0-linux-x64/bin/node"
echo 'module github.com/router-for-me/CLIProxyAPI/v8' > "$S/cpa-1.0.0/go.mod"
touch "$S/paseo-plugin-genui-1.0.0.tgz" "$S/rustdesk-1.0.0-aarch64.dmg" "$S/note" "$B/other.previous"
ln -s "$S/note" "$S/paseo-plugin-genui-2.0.0.tgz"
cleanup_legacy > plan || exit 1
[[ -d ${local_node}1.0.0-darwin-arm64 && $(grep '^remove .*/.local/node-v' plan) == "remove ${local_node}1.0.0-darwin-arm64" ]] || exit 1
grep -q 'seed .*claude.previous' plan && grep -q 'remove .*cpa-1.0.0' plan || exit 1
[[ ! -e $B/claude.previous && -d $S/cpa-1.0.0 ]] || exit 1
MODE=cleanup; cleanup_legacy || exit 1
[[ ! -e ${local_node}1.0.0-darwin-arm64 && -L ${local_node}5.0.0-darwin-arm64 ]] || exit 1
for v in 2 3 4; do [[ -f $local_node$v.0.0-darwin-arm64/bin/node ]] || exit 1; done
[[ $(cat "$B/claude.previous") == '1.0.0 '* && -f $CLV/1.0.0 && -f $CL ]] || exit 1
[[ ! -e $S/cpa-1.0.0 && ! -e $S/node-v1.0.0-linux-x64 && ! -e $S/paseo-plugin-genui-1.0.0.tgz ]] || exit 1
[[ -e $S/note && -L $S/paseo-plugin-genui-2.0.0.tgz && -e $S/rustdesk-1.0.0-aarch64.dmg && -d $S/other.work && -e $B/other.previous ]] || exit 1
''')

    @unittest.skipIf(os.name == 'nt', 'Homebrew requires macOS or Linux')
    @unittest.skipUnless(shutil.which('ruby'), 'Ruby required')
    def test_brew_node_journal(self):
        ruby = (UPDATE / 'brew.rb').read_text()
        transaction = ruby[ruby.index('class NodeUpdate'):ruby.index('if $PROGRAM_NAME')]
        self.fixture(['ruby', '-e'], r'''
require 'pathname'
require 'json'
require 'fileutils'
HOMEBREW_PREFIX = Pathname.pwd
class FormulaInstaller
  def initialize(*args, **opts); end
  def self.locked; []; end
  def prelude; end
  def pour_bottle?; true; end
  def fetch; end
  def lock; end
  def unlock; end
end
''' + transaction + r'''
class Fixture < NodeUpdate
  def check_plan; end
  def links; { 'node' => [@from] }; end
  def health(v); raise 'unhealthy' if v == '4'; end
  def switch(installer); (@backup/'npm').write(@from); end
  def restore; end
end
saved = Pathname.pwd/'brew.node'
%w[1 2 3].each do |v|
  begin
    Fixture.new(v, v.next, saved).run
  rescue SystemExit => e
    raise unless e.status == 10 && v == '3'
  end
  expected = v == '3' ? '2' : v
  raise unless (saved/'npm').read == expected && JSON.parse((saved/'links.json').read)['node'] == expected
  raise if Pathname('brew.node.pending').exist?
end
''')

    @unittest.skipUnless(shutil.which('pwsh'), 'PowerShell required')
    def test_windows_installer_and_install(self):
        ps = (UPDATE / 'update.ps1').read_text()
        functions = ps[ps.index('function In-Use'):ps.index("foreach ($name in 'claude'")]
        functions += ps[ps.index('function Recent('):ps.index('function Version-Get(')]
        functions += ps[ps.index('$cursorPattern ='):ps.index('$agy = @{')]
        self.fixture(['pwsh', '-NoProfile', '-NonInteractive', '-File'], functions + r'''
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$St = $PWD.Path; $B = "$St/backup"; $S = "$St/stage"; $MP = "$St/mp"
New-Item -ItemType Directory $B, $S, $MP | Out-Null
function In-Use { $false }
function Daemon-Heal {}
function Log {}
function Say($m) { if ($m -notmatch 'rolled back') { throw $m } }
function Once($k,$m) { throw $m }
foreach ($name in 'node','tailscale','rustdesk','codex','mcporter') {
  $t = @{
    stage = { param($c,$n)
      switch ($name) {
        node { Set-Content "$B/node-v$c-x64.msi" $c }
        tailscale { Set-Content "$B/tailscale-setup-$c-amd64.msi" $c }
        rustdesk { Set-Content "$B/rustdesk-$c-x86_64.exe" $c }
        codex { New-Item -ItemType Directory "$B/codex" | Out-Null; Set-Content "$B/codex/version" $c }
        mcporter { New-Item -ItemType Directory -Force "$MP/v$c", "$MP/v$n" | Out-Null }
      }
    }
    apply = {}; back = {}; ok = { param($v) if ($v -eq '4.0.0') { throw 'fixture failure' } }
  }
  foreach ($i in 1,2,3) { $c = "$i.0.0"; $n = "$($i+1).0.0"; Update-One }
}
if (@(Get-ChildItem $B -File | Where-Object Extension -in '.exe','.msi').Count -ne 3) { throw 'installer count' }
foreach ($file in 'node-v2.0.0-x64.msi','tailscale-setup-2.0.0-amd64.msi','rustdesk-2.0.0-x86_64.exe','codex/version') {
  if ((Get-Content "$B/$file") -ne '2.0.0') { throw $file }
}
if ((Test-Path "$MP/v1.0.0") -or !(Test-Path "$MP/v2.0.0") -or !(Test-Path "$MP/v3.0.0") -or (Get-ChildItem $S)) { throw 'retention' }
if (Test-Path "$MP/v4.0.0") { throw 'failed candidate retained' }
$name = 'cursor'; $t = $cursor; $CU = "$St/cursor"; $c = '2026.01.01'; $n = '2026.01.02'
New-Item -ItemType Directory "$CU/versions/$c-a", "$CU/versions/$n-b" | Out-Null
New-Item -ItemType File "$CU/cursor-agent.cmd" | Out-Null
function Cursor-Version { if (Test-Path "$CU/versions/$n-c") { Set-Content "$St/crashed" 'bad'; throw 'crash' }; "$c-a" }
$t.stage = {}; $t.apply = { New-Item -ItemType Directory "$CU/versions/$n-c" | Out-Null; throw 'partial install' }
Update-One
if ((Test-Path "$St/crashed") -or (Test-Path "$CU/versions/$n-c") -or !(Test-Path "$CU/versions/$n-b")) { throw 'Cursor rollback' }
if (!$IsWindows) {
  New-Item -ItemType Directory "$St/protected/a", "$St/unrelated" | Out-Null
  New-Item -ItemType SymbolicLink -Path "$St/protected/a/link" -Target "$St/unrelated" | Out-Null
  try { Remove-Tree "$St/protected"; throw 'missed link' } catch { if ("$_" -notlike 'linked child:*') { throw } }
}
exit 0
''')
