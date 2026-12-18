"""Read-only Unix Node inventory. Emit identifiers and fixed reasons, never job data."""
import os
from pathlib import Path
import plistlib
import re
import shlex
import stat
import subprocess
import sys


class Inventory:
    def __init__(self, node):
        self.node = node.resolve()
        self.current = self.node.stat()
        self.issues = set()

    def live(self, pid, path, identity):
        who = f'PID {int(pid)}'
        if identity == (self.current.st_dev, self.current.st_ino):
            return
        if not path or not identity:
            self.issues.add(f'{who}: Node mapping unreadable')
        elif path.endswith(' (deleted)'):
            self.issues.add(f'{who}: stale mapping (deleted Node executable)')
        elif Path(path) == self.node:
            self.issues.add(f'{who}: stale mapping (managed Node inode replaced)')
        else:
            self.issues.add(f'{who}: alternate Node mapping, version unknown')

    def mac(self):
        # The first txt file is the executable, not a subsequently mapped library.
        data = query('/usr/sbin/lsof', '-nP', '-d', 'txt', '-F0pcfDin')
        pid = None
        for record in data.split(b'\0\n'):
            fields = {s[:1]: os.fsdecode(s[1:]) for s in record.split(b'\0')}
            if b'p' in fields:
                pid, command = fields[b'p'], fields.get(b'c')
            elif pid and fields.get(b'f') == 'txt':
                path = fields.get(b'n', '')
                if is_node(path):
                    key = (int(fields[b'D'], 16), int(fields[b'i'])) if b'D' in fields and b'i' in fields else None
                    self.live(pid, path, key)
                elif command == 'node' and not path.startswith('/'):
                    self.live(pid, '', None)
                pid = None

    def linux(self):
        with os.scandir('/proc') as entries:
            for entry in limited(entries, 32768):
                if not entry.name.isdecimal():
                    continue
                exe = Path(entry.path) / 'exe'
                try:
                    path = os.readlink(exe)
                    if is_node(path):
                        info = exe.stat()
                        self.live(entry.name, path, (info.st_dev, info.st_ino))
                except FileNotFoundError:
                    continue
                except PermissionError:
                    try:
                        if exe.with_name('comm').read_text().strip() in ('node', 'nodejs'):
                            self.live(entry.name, '', None)
                    except FileNotFoundError:
                        continue

    def binding(self, label, program, search):
        # A wrapper (including Python) can spawn either tool. Inspect explicit PATH
        # even when the wrapper itself isn't Node; do not open the wrapper.
        who = re.sub(r'[^a-zA-Z0-9_.@-]', '_', label)[:120]
        direct = Path(program).name
        for name in ('node', 'nodejs', 'npm', 'npx'):
            if name != direct and (not search or name not in ('node', 'npm')):
                continue
            source = 'PATH'
            found = None
            if name == direct and program.startswith('/'):
                found, source = Path(program), 'direct'
            elif search:
                for directory in limited(search.split(':'), 128):
                    if not directory.startswith('/'):
                        break
                    candidate = Path(directory) / name
                    if candidate.is_file() and os.access(candidate, os.X_OK):
                        found = candidate
                        break
            if found is None and name != direct:
                continue
            expected = self.node if name.startswith('node') else self.node.with_name(name)
            try:
                if not found or not found.is_file() or not os.access(found, os.X_OK):
                    reason = 'unresolved'
                elif found.samefile(expected):
                    continue
                else:
                    reason = 'alternate copy, version unknown'
            except OSError:
                reason = 'unreadable'
            self.issues.add(f'{who}: potential {source} {name} binding ({reason})')

    def launchd(self):
        for root in (Path.home() / 'Library/LaunchAgents', Path('/Library/LaunchAgents'), Path('/Library/LaunchDaemons')):
            if not root.exists():
                continue
            for file in limited(root.iterdir(), 2048):
                if file.suffix != '.plist':
                    continue
                try:
                    with open(file, 'rb', opener=no_links) as stream:
                        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                            raise ValueError()
                        job = plistlib.loads(stream.read(524288))
                    program = job.get('Program') or job['ProgramArguments'][0]
                    if program == '/usr/bin/env' and len(job.get('ProgramArguments', [])) > 1:
                        program = job['ProgramArguments'][1]
                    self.binding(job['Label'], program, job.get('EnvironmentVariables', {}).get('PATH'))
                except Exception:
                    name = re.sub(r'[^a-zA-Z0-9_.-]', '_', file.name)[:120]
                    self.issues.add(f'launchd {name}: inspection incomplete')

    def systemd(self, *scope):
        data = query('/usr/bin/systemctl', *scope, '--no-pager', 'show', '*.service',
                     '--property=Id,ExecStart,Environment').decode()
        for unit in data.split('\n\n'):
            fields = dict(line.split('=', 1) for line in unit.splitlines() if '=' in line)
            if not fields.get('ExecStart'):
                continue
            env = shlex.split(fields.get('Environment', ''))
            search = next((s[5:] for s in reversed(env) if s.startswith('PATH=')), None)
            for command in fields['ExecStart'].split('{ path=')[1:]:
                path, _, args = command.partition(' ; argv[]=')
                if path == '/usr/bin/env':
                    match = re.match(r'\S+ (nodejs|node|npm|npx) ', args)
                    if match:
                        path = match[1]
                self.binding(fields['Id'], path, search)


def is_node(path):
    return re.search(r'/(node|nodejs)( \(deleted\))?\Z', path)


def no_links(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK)


def limited(items, count):
    for index, item in enumerate(items):
        if index == count:
            raise ValueError()
        yield item


def query(*args):
    # The updater bounds total wall time, including filesystem calls.
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        data = child.stdout.read(16 << 20)
        if len(data) == 16 << 20:
            child.kill()
            raise ValueError()
        if child.wait():
            raise ValueError()
        return data


if __name__ == '__main__':
    audit = Inventory(Path(sys.argv[1]))
    checks = {'lsof': audit.mac, 'launchd': audit.launchd} if sys.platform == 'darwin' else {
        'proc': audit.linux, 'systemd user': lambda: audit.systemd('--user'), 'systemd system': audit.systemd}
    previous = Path(sys.argv[2])
    old = previous.read_text().splitlines() if previous.exists() else []
    for source, check in checks.items():
        audit.issues.clear()
        try:
            check()
        except Exception:
            # A failed scope isn't evidence that an earlier finding cleared.
            audit.issues.add('inspection incomplete')
            for line in old:
                if line.startswith(source + ': '):
                    audit.issues.add(line.split(': ', 1)[1])
        for issue in sorted(audit.issues):
            print(f'{source}: {issue}')
