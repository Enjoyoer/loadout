"""Read-only Unix Node inventory. Emit identifiers and fixed reasons, never job data."""
from functools import lru_cache
import json
import os
from pathlib import Path
import plistlib
import re
import shlex
import stat
import subprocess
import sys


def version(value):
    if re.fullmatch(r'[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}', value):
        return tuple(map(int, value.split('.')))


UNREADABLE = object()


@lru_cache(maxsize=64)
def package_version(path):
    if sys.platform == 'darwin':
        match = re.fullmatch(r'.*/Cellar/node(?:@[0-9]+)?/([0-9.]+)(?:_[0-9]+)?/bin/node', str(path))
        return version(match[1]) if match else None
    # Only query literal package paths, never a dpkg search pattern from a job.
    if str(path) not in ('/usr/bin/node', '/usr/bin/nodejs'):
        return None
    dpkg = '/usr/bin/dpkg-query'
    try:
        owner = query(dpkg, '-S', str(path), limit=4096).decode().strip()
        if not re.fullmatch(r'nodejs(?::[a-z0-9-]+)?: ' + re.escape(str(path)), owner):
            return None
        data = query(dpkg, '-W', '-f=${db:Status-Status} ${Version}', owner.split(': ')[0], limit=4096).decode()
        match = re.fullmatch(r'installed (?:[0-9]+:)?([0-9.]+)(?:[+-][^~\s]+)?', data)
        return version(match[1]) if match else None
    except (OSError, ValueError):
        return UNREADABLE


@lru_cache(maxsize=None)
def signed_version(image):
    # Require an Apple-issued Developer ID Application signature, not just a
    # TeamIdentifier string in the display output.
    if not image.is_absolute() or image.name not in ('node', 'nodejs'):
        return None
    codesign = '/usr/bin/codesign'
    options = dict(check=True, timeout=5, env={}, stdin=subprocess.DEVNULL)
    try:
        display = subprocess.run([codesign, '-dv', str(image)], capture_output=True, **options)
        if not re.search(rb'^TeamIdentifier=[A-Z0-9]{10}$', display.stderr, re.M):
            return None
        requirement = 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
        subprocess.run([codesign, '--verify', '--strict', '-R', requirement, str(image)],
                       capture_output=True, **options)
        result = subprocess.run([str(image), '--version'], stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, **options)
        match = re.fullmatch(rb'v([0-9]+\.[0-9]+\.[0-9]+)\n?', result.stdout)
        return version(match[1].decode()) if match else None
    except (OSError, subprocess.SubprocessError):
        return None


def npm_version(entry):
    try:
        package = entry.resolve(strict=True).parent.parent / 'package.json'
        with open(package, 'rb', opener=no_links) as stream:
            if stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                data = json.loads(stream.read(524288))
                number = data.get('version') if isinstance(data, dict) else None
                if isinstance(number, str) and version(number):
                    return number
    except (OSError, ValueError, RuntimeError):
        pass
    return 'unknown'


class Inventory:
    def __init__(self, node, managed, log):
        self.node = node.resolve()
        self.current = self.node.stat()
        self.issues = set()
        self.managed = version(managed) or package_version(self.node)
        self.log = log
        self.bundles = {}

    def alternate_reason(self, who, path, identity=None, binding=None):
        unknown = 'version unknown'
        if self.managed is UNREADABLE or not self.managed:
            return unknown
        try:
            image = path.resolve(strict=True)
            if identity:
                info = image.stat()
                if identity != (info.st_dev, info.st_ino):
                    return unknown
        except (OSError, RuntimeError):
            return unknown
        other = package_version(image)
        if sys.platform == 'darwin' and other is None:
            if binding:
                self.bundles.setdefault(image, set()).add(binding)
                return None
            other = signed_version(image)
        return self.classify(who, other)

    def classify(self, who, other):
        if other is UNREADABLE or not other:
            return 'version unknown'
        number = '.'.join(map(str, other))
        if other[0] == self.managed[0] and other < self.managed:
            return f'{number} older than managed Node'
        print(f'Node: {who}: alternate Node {number}, informational', file=self.log)
        return None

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
            reason = self.alternate_reason(who, Path(path), identity)
            if reason:
                self.issues.add(f'{who}: alternate Node mapping, {reason}')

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
                    except PermissionError:
                        self.issues.add('inspection incomplete')

    def path_cli_reason(self, who, name, entry, search):
        node = lookup('node', search)
        if not node:
            return 'unresolved Node'
        label = f'{who}: PATH {name} (npm {npm_version(entry)})'
        if node.samefile(self.node):
            print(f'Node: {label}: managed Node, informational', file=self.log)
            return None
        return self.alternate_reason(label, node, binding=(who, 'PATH'))

    def binding(self, label, program, search):
        # A wrapper (including Python) can spawn either tool. Inspect explicit PATH
        # even when the wrapper itself isn't Node; do not open the wrapper.
        who = re.sub(r'[^a-zA-Z0-9_.@-]', '_', label)[:120]
        direct = Path(program).name
        warnings = {}
        for name in ('node', 'nodejs', 'npm', 'npx'):
            if name != direct and (not search or name not in ('node', 'npm')):
                continue
            pinned = name == direct and program.startswith('/')
            source = 'direct' if pinned else 'PATH'
            expected = self.node if name.startswith('node') else self.node.with_name(name)
            try:
                found = Path(program) if pinned else lookup(name, search)
                if not found and name != direct:
                    continue
                if not found or not executable(found):
                    reason = 'unresolved'
                elif not pinned and name in ('npm', 'npx'):
                    reason = self.path_cli_reason(who, name, found, search)
                    if not reason:
                        continue
                elif found.samefile(expected):
                    continue
                else:
                    detail = 'version unknown'
                    if name.startswith('node'):
                        detail = self.alternate_reason(f'{who}: {source}', found, binding=(who, source))
                    if not detail:
                        continue
                    reason = f'alternate copy, {detail}'
            except OSError:
                reason = 'unreadable'
            warnings.setdefault((source, reason), []).append(name)
        for (source, reason), names in warnings.items():
            self.issues.add(f'{who}: potential {source} {"/".join(names)} binding ({reason})')

    def launchd(self):
        for root in (Path.home() / 'Library/LaunchAgents', Path('/Library/LaunchAgents'), Path('/Library/LaunchDaemons')):
            try:
                files = list(limited(root.iterdir(), 2048))
            except FileNotFoundError:
                continue
            except OSError:
                self.issues.add('inspection incomplete')
                continue
            for file in files:
                if file.suffix != '.plist':
                    continue
                name = re.sub(r'[^a-zA-Z0-9_.-]', '_', file.name)[:120]
                try:
                    try:
                        with open(file, 'rb', opener=no_links) as stream:
                            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                                raise ValueError()
                            data = stream.read(524288)
                    except OSError:
                        print(f'Node: launchd: {name}: plist unreadable, informational', file=self.log)
                        continue
                    job = plistlib.loads(data)
                    program = job.get('Program') or job['ProgramArguments'][0]
                    if program == '/usr/bin/env' and len(job.get('ProgramArguments', [])) > 1:
                        program = job['ProgramArguments'][1]
                    self.binding(job['Label'], program, job.get('EnvironmentVariables', {}).get('PATH'))
                except Exception:
                    self.issues.add(f'{name}: inspection incomplete')

        for image, bindings in self.bundles.items():
            jobs = sorted({job for job, _ in bindings})
            who = ', '.join(jobs[:3])
            if len(jobs) > 3:
                who += f' and {len(jobs) - 3} more'
            source = '/'.join(sorted({kind for _, kind in bindings}, reverse=True))
            reason = self.classify(who, signed_version(image))
            if reason:
                self.issues.add(f'{who}: potential {source} node binding (alternate copy, {reason})')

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


def executable(path):
    try:
        return stat.S_ISREG(path.stat().st_mode) and os.access(path, os.X_OK)
    except (FileNotFoundError, NotADirectoryError):
        return False


def lookup(name, search):
    if search:
        for directory in limited(search.split(':'), 128):
            if not directory.startswith('/'):
                break
            candidate = Path(directory) / name
            if executable(candidate):
                return candidate
    return None


def is_node(path):
    return re.search(r'/(node|nodejs)( \(deleted\))?\Z', path)


def no_links(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK)


def limited(items, count):
    for index, item in enumerate(items):
        if index == count:
            raise ValueError()
        yield item


def query(*args, limit=16 << 20):
    # The updater bounds total wall time, including filesystem calls.
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        data = child.stdout.read(limit)
        if len(data) == limit:
            child.kill()
            raise ValueError()
        if child.wait():
            raise ValueError()
        return data


def priority(issue):
    if ': stale mapping' in issue:
        return 0, issue
    if ': potential direct ' in issue:
        return 1, issue
    if ': potential PATH ' in issue:
        return 3, issue
    return 2, issue


if __name__ == '__main__':
    audit = Inventory(Path(sys.argv[1]), sys.argv[3], os.fdopen(3, 'w'))
    checks = {'lsof': audit.mac, 'launchd': audit.launchd} if sys.platform == 'darwin' else {
        'proc': audit.linux, 'systemd user': lambda: audit.systemd('--user'), 'systemd system': audit.systemd}
    previous = Path(sys.argv[2])
    try:
        old = previous.read_text().splitlines()
    except (FileNotFoundError, NotADirectoryError):
        old = []
    findings = set()
    for source, check in checks.items():
        audit.issues.clear()
        try:
            check()
        except Exception:
            audit.issues.add('inspection incomplete')
        if 'inspection incomplete' in audit.issues:
            # A failed scope isn't evidence that an earlier finding cleared.
            for line in old:
                if line.startswith(source + ': '):
                    audit.issues.add(line.split(': ', 1)[1])
        findings.update(f'{source}: {issue}' for issue in audit.issues)
    for issue in sorted(findings, key=priority):
        print(issue)
