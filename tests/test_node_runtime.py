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

    def scan(self, *responses):
        with patch.object(runtime.sys, 'platform', 'darwin'), \
             patch.object(Path, 'iterdir', side_effect=[self.jobs, [], []]), \
             patch.object(subprocess, 'run', side_effect=responses) as run:
            self.audit.launchd()
        return run.call_args_list

    def test_signed_bundle_and_later_npm_share_one_probe_and_report(self):
        calls = self.scan(subprocess.CompletedProcess([], 0, stderr=b'TeamIdentifier=ABCDEFGHIJ\n'),
                          subprocess.CompletedProcess([], 0),
                          subprocess.CompletedProcess([], 0, stdout=b'v24.22.3\n'))
        display, verify, probe = calls
        self.assertEqual(display.args[0], ['/usr/bin/codesign', '-dv', str(self.node)])
        self.assertEqual(verify.args[0][:3], ['/usr/bin/codesign', '--verify', '--strict'])
        self.assertTrue(verify.kwargs['check'])
        self.assertEqual(probe.args[0], [str(self.node), '--version'])
        self.assertEqual(probe.kwargs['env'], {})
        self.assertEqual(probe.kwargs['stdin'], subprocess.DEVNULL)
        self.assertEqual(probe.kwargs['timeout'], 5)
        self.assertFalse(probe.kwargs.get('shell'))
        self.assertFalse(self.audit.issues)
        self.assertEqual(self.audit.log.getvalue(), 'Node: alpha, beta: alternate Node 24.22.3, informational\n')

    def test_unsigned(self):
        calls = self.scan(subprocess.CalledProcessError(1, 'codesign'))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0].args[0][0], '/usr/bin/codesign')
        self.assertEqual(self.audit.issues, {'alpha, beta: potential PATH node binding (alternate copy, version unknown)'})

    def test_ad_hoc(self):
        calls = self.scan(subprocess.CompletedProcess([], 0, stderr=b'Signature=adhoc\nTeamIdentifier=not set\n'))
        self.assertEqual(len(calls), 1)
        self.assertIn('version unknown', self.audit.issues.pop())

    def test_invalid_signature(self):
        calls = self.scan(subprocess.CompletedProcess([], 0, stderr=b'TeamIdentifier=ABCDEFGHIJ\n'),
                          subprocess.CalledProcessError(1, 'codesign'))
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(call.args[0][0] == '/usr/bin/codesign' for call in calls))
        self.assertIn('version unknown', self.audit.issues.pop())
