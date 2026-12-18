import importlib.util
import io
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch


source = Path(__file__).resolve().parents[1] / 'skills/orchestration/personal-skills/scripts/auto-update/node-runtime.py'
spec = importlib.util.spec_from_file_location('node_runtime', source)
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


@unittest.skipUnless(os.name == 'posix', 'Unix inventory')
class VendorNode(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        self.node = root / 'vendor/node'
        managed = root / 'managed/node'
        for binary in (self.node, managed, managed.with_name('npm')):
            binary.parent.mkdir(exist_ok=True)
            binary.touch(mode=0o755)
        alias = root / 'alias'
        alias.symlink_to(self.node.parent, target_is_directory=True)
        self.jobs = []
        for label, first in [('alpha', self.node.parent), ('beta', alias)]:
            job = root / (label + '.plist')
            job.write_bytes(plistlib.dumps(dict(Label=label, Program='/bin/wrapper',
                                                EnvironmentVariables={'PATH': f'{first}:{managed.parent}'})))
            self.jobs.append(job)
        self.audit = runtime.Inventory(managed, '26.2.0', io.StringIO())
        # Model trusted ancestors above the fixture even on shared temp volumes.
        lstat = Path.lstat
        self.start_patch(Path, 'lstat', new=lambda path: lstat(root if path in root.parents else path))
        self.start_patch(Path, 'home', return_value=root)
        self.start_patch(runtime.select, 'select', side_effect=lambda readers, *_: (readers, [], []))
        self.popen = self.start_patch(subprocess, 'Popen')
        self.child = self.popen.return_value.__enter__.return_value
        self.child.stdout = io.BytesIO(b'v24.22.3\n')
        self.child.wait.return_value = 0
        self.verified = (subprocess.CompletedProcess([], 0),
                         subprocess.CompletedProcess([], 0, stderr=b'TeamIdentifier=ABCDEFGHIJ\n'))

    def start_patch(self, obj, name, **kwargs):
        patcher = patch.object(obj, name, **kwargs)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def scan(self, *responses):
        with patch.object(runtime.sys, 'platform', 'darwin'), \
             patch.object(Path, 'iterdir', side_effect=[self.jobs, [], []]), \
             patch.object(subprocess, 'run', side_effect=responses) as run:
            self.audit.launchd()
        return run.call_args_list

    def test_signed_bundle_and_later_npm_share_one_probe_and_report(self):
        verify, display = self.scan(*self.verified)
        self.assertEqual(display.args[0], ['/usr/bin/codesign', '-dv', str(self.node)])
        self.assertEqual(verify.args[0], ['/usr/bin/codesign', '--verify', '--strict', '-R',
                         '=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists '
                         'and certificate leaf[field.1.2.840.113635.100.6.1.13] exists', str(self.node)])
        self.assertEqual(verify.kwargs['timeout'], 15)
        self.popen.assert_called_once()
        probe = self.popen.call_args
        self.assertTrue(verify.kwargs['check'])
        self.assertEqual(probe.args[0], [str(self.node), '--version'])
        self.assertEqual(probe.kwargs['env'], {})
        self.assertEqual(probe.kwargs['stdin'], subprocess.DEVNULL)
        self.assertLessEqual(self.child.wait.call_args.kwargs['timeout'], 5)
        self.assertFalse(probe.kwargs.get('shell'))
        self.assertFalse(self.audit.issues)
        self.assertEqual(self.audit.log.getvalue(), 'Node: alpha, beta: alternate Node 24.22.3, informational\n')

    def mac_mappings(self, *responses):
        info = self.node.stat()
        data = ''.join(f'p{pid}\0cnode\0\nftxt\0D{info.st_dev:x}\0i{info.st_ino}\0n{self.node}\0\n'
                       for pid in (11, 12, 13, 14)).encode()
        first = b'11 start one\n12 start two\n13 start three\n14 start four\n'
        last = b'11 start one\n13 new start\n14 start four\n'
        with patch.object(runtime.sys, 'platform', 'darwin'), \
             patch.object(Path, 'home', return_value=self.node.parent.parent), \
             patch.object(runtime, 'query', side_effect=[first, data, last]), \
             patch.object(subprocess, 'run', side_effect=responses) as run:
            self.audit.mac()
            findings = list(self.audit.mapping_findings())
            self.assertEqual(run.call_count, len(responses))
            return findings

    def test_live_signed_mapping_groups_survivors(self):
        findings = self.mac_mappings(*self.verified)
        self.assertFalse(findings)
        self.assertEqual(self.audit.log.getvalue(),
                         'Node: ~/vendor/node (PID 11, 14): alternate Node 24.22.3, informational\n')

    def test_live_unknown_mapping_drops_exited_and_reused_pids(self):
        self.assertEqual(self.mac_mappings(subprocess.CalledProcessError(1, 'codesign')),
                         ['~/vendor/node (PID 11, 14): alternate Node mapping, version unknown'])

    def test_proc_stale_mapping_and_start_ticks(self):
        root = self.node.parent.parent
        deleted = str(root / 'bad\nname/node (deleted)')
        def stat_line(ticks):
            return b'42 (a ) tricky name) S ' + b'0 ' * 18 + ticks + b' 0'

        with patch.object(runtime.sys, 'platform', 'linux'), patch.object(Path, 'home', return_value=root), \
             patch.object(Path, 'read_bytes', side_effect=[stat_line(b'99'), FileNotFoundError(), stat_line(b'100')]):
            for pid in (42, 43, 44):
                self.audit.live(pid, deleted, (1, 2), b'99')
            self.assertEqual(list(self.audit.mapping_findings()),
                             ['~/bad_name/node (deleted) (PID 42): stale mapping (deleted Node executable)'])

    def test_launchd_bad_jobs_log_but_directory_failure_alerts(self):
        root = self.node.parent.parent
        bad = [b'not a plist', b'<?xml version="1.0"?><plist>', plistlib.dumps([]),
               plistlib.dumps({'Label': 'empty', 'ProgramArguments': []}),
               plistlib.dumps({'Program': '/bin/wrapper'}),
               plistlib.dumps({'Label': 'bad', 'Program': '/bin/wrapper', 'EnvironmentVariables': []})]
        files = []
        for i, data in enumerate(bad):
            file = root / f'job-{i}.plist'
            file.write_bytes(data)
            files.append(file)
        with patch.object(Path, 'iterdir', side_effect=[files + self.jobs, PermissionError(), []]), \
             patch.object(self.audit, 'binding') as binding:
            self.audit.launchd()
        self.assertEqual(self.audit.issues, {'inspection incomplete'})
        self.assertEqual(self.audit.log.getvalue().splitlines(), [
            f'Node: launchd: {file.name}: invalid plist or job shape, informational' for file in files])
        self.assertEqual([call.args[0] for call in binding.call_args_list], ['alpha', 'beta'])

    def test_proc_unreadable_by_owner(self):
        root = self.node.parent.parent / 'proc'
        root.mkdir()
        # Same argv for both owners must not merge an own-user alert into an info group.
        for pid, uid in [(31, 101), (32, 102), (33, 102), (34, 102), (35, 102), (36, None)]:
            directory = root / str(pid)
            directory.mkdir()
            (directory / 'comm').write_text('node\n')
            if uid:
                (directory / 'status').write_text(f'Uid:\t0\t{uid}\t{uid}\t{uid}\n')

        seen = set()

        def start(pid):
            pid = int(pid)
            if pid in seen:
                return {33: None, 34: b'changed'}.get(pid, b'original')
            seen.add(pid)
            return b'original'

        def ps(*args, **kwargs):
            self.assertEqual(args[:3], ('/bin/ps', '-ww', '-p'))
            self.assertEqual(args[4:], ('-o', 'args='))
            if args[3] == '35':
                raise ValueError()
            return b'/opt/tool/bin/node --private never-log\n'

        with patch.object(runtime.sys, 'platform', 'linux'), \
             patch.object(os, 'scandir', return_value=os.scandir(root)), \
             patch.object(os, 'readlink', side_effect=PermissionError()), \
             patch.object(os, 'geteuid', return_value=101), \
             patch('pwd.getpwuid') as account, \
             patch.object(runtime, 'proc_start', side_effect=start), \
             patch.object(runtime, 'query', side_effect=ps):
            account.return_value.pw_name = 'runner'
            self.audit.linux()
            findings = list(self.audit.mapping_findings())
        self.assertCountEqual(findings, ['/opt/tool/bin/node (PID 31): Node mapping unreadable',
                                         '/opt/tool/bin/node (PID 36): Node mapping unreadable'])
        self.assertCountEqual(self.audit.log.getvalue().splitlines(), [
            'Node: /opt/tool/bin/node (PID 32): Node mapping unreadable, uid=102 user=runner, informational',
            'Node: [unreadable] (PID 35): Node mapping unreadable, uid=102 user=runner, informational'])
        self.popen.assert_not_called()

    def test_unsigned(self):
        calls = self.scan(subprocess.CalledProcessError(1, 'codesign'))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0].args[0][0], '/usr/bin/codesign')
        self.popen.assert_not_called()
        self.assertEqual(self.audit.issues, {'~/vendor/node: potential PATH node binding (alternate copy, version unknown)'})

    def test_ad_hoc(self):
        self.scan(self.verified[0], subprocess.CompletedProcess([], 0, stderr=b'Signature=adhoc\nTeamIdentifier=not set\n'))
        self.popen.assert_not_called()
        self.assertIn('version unknown', self.audit.issues.pop())

    def test_invalid_signature(self):
        self.scan(subprocess.CalledProcessError(3, 'codesign'))
        self.popen.assert_not_called()
        self.assertIn('version unknown', self.audit.issues.pop())

    def test_writable_ancestor(self):
        self.node.parent.chmod(0o775)
        self.assertFalse(self.scan())
        self.popen.assert_not_called()
        self.assertIn('version unknown', self.audit.issues.pop())

    def test_replaced_after_verification(self):
        def replace(args, **kwargs):
            if '-dv' in args:
                self.node.rename(self.node.with_name('old'))
                self.node.touch(mode=0o755)
                return self.verified[1]
            return self.verified[0]

        with patch.object(subprocess, 'run', side_effect=replace):
            self.assertIsNone(runtime.signed_version(self.node, runtime.trusted_identity(self.node)))
        self.popen.assert_not_called()

    def test_bounded_output(self):
        self.child.stdout = io.BytesIO(b'x' * 1024)
        self.child.poll.return_value = None
        self.scan(*self.verified)
        self.assertEqual(self.child.stdout.tell(), 64)
        self.child.kill.assert_called_once()
        self.assertIn('version unknown', self.audit.issues.pop())
