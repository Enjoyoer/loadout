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
            result = subprocess.run([*cmd, source], cwd=tmp, text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    @unittest.skipIf(os.name == 'nt', 'Unix updater')
    def test_unix_install_and_snapshot(self):
        sh = (UPDATE / 'update.sh').read_text()
        functions = sh[sh.index('log() {'):sh.index('# Claude Code:')]
        self.fixture(['bash', '-c'], functions + r'''
rd_file() { echo "rustdesk-$1-x86_64.deb"; }
set -uo pipefail
ST=$PWD; B=$ST/backup; S=$ST/stage; LOG=$ST/log; HOME=$ST; HOST=fixture
OS=$(uname -s); ONLY='  '; MODE=run; CLV=$ST/versions; CL=$ST/claude; AG=$ST/agy
mkdir "$B" "$S" "$CLV"; touch "$CLV/1.0.0" "$CLV/0.1.0"; echo 1.0.0 > "$AG"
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
[[ -f $CLV/0.1.0 && ! -e $CLV/1.0.0 && -f $CLV/2.0.0 && -f $CLV/3.0.0 ]]
[[ $(cat "$AG") == 3.0.0 && $(cat "$B/agy") == 2.0.0 && ! -e $B/agy.pending ]]
f=claude; t=claude; busy=$CLV/2.0.0
finish_install 3.0.0 4.0.0
[[ -f $busy && -f $CLV/3.0.0 ]]
busy=; touch "$CLV/5.0.0"; finish_install 4.0.0 5.0.0
[[ ! -e $CLV/2.0.0 && ! -e $CLV/3.0.0 && -f $CLV/4.0.0 && -f $CLV/5.0.0 ]]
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
    [[ ! -e $work && ! -e $B ]]
  done
  mkdir "$B" "$work"; touch "$B/incomplete"; discard_stage
done
[[ ! -e $saved/tailscale_1.0.0_amd64.deb && -e $saved/tailscale_2.0.0_amd64.deb ]]
[[ ! -e $saved/rustdesk-1.0.0-x86_64.deb && -e $saved/rustdesk-2.0.0-x86_64.deb ]]
[[ $(cat "$saved/node/binary") == 2 && $(cat "$saved/cpa/binary") == 2 ]]
''')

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
        self.fixture(['pwsh', '-NoProfile', '-NonInteractive', '-Command'], functions + r'''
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
exit 0
''')
