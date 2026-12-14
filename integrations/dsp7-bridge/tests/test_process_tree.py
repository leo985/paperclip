import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from process_tree import ProcessTree, kill_job_member, windows_process_exited
from platform_support import WINDOWS
from pilot import BridgeError

class WindowsJobMembershipTest(unittest.TestCase):
    def test_exit_probe_accepts_only_absent_or_signaled_processes(self):
        kernel = Mock()
        with patch('process_tree.ctypes.WinDLL', return_value=kernel, create=True), patch('process_tree.ctypes.get_last_error', create=True) as last_error:
            kernel.OpenProcess.return_value = None
            last_error.return_value = 5  # Access denied says nothing about process exit.
            self.assertFalse(windows_process_exited(303))
            last_error.return_value = 87  # No such process.
            self.assertTrue(windows_process_exited(303))
            kernel.OpenProcess.return_value = 101
            kernel.WaitForSingleObject.side_effect = [258, 0xFFFFFFFF, 0]
            self.assertFalse(windows_process_exited(303))
            self.assertFalse(windows_process_exited(303))
            self.assertTrue(windows_process_exited(303))
            self.assertEqual(kernel.CloseHandle.call_count, 3)

    def test_stop_queries_membership_before_terminating(self):
        kernel = Mock()
        kernel.OpenProcess.return_value = 101

        def query_membership(process, job, member):
            self.assertEqual((process, job), (101, 202))
            member._obj.value = 1
            return True

        kernel.IsProcessInJob.side_effect = query_membership
        with patch('process_tree.ctypes.WinDLL', return_value=kernel, create=True), patch('process_tree._JOB_HANDLES', [202]):
            kill_job_member(303)

        self.assertEqual(kernel.method_calls, [
            unittest.mock.call.OpenProcess(0x1001, False, 303),
            unittest.mock.call.IsProcessInJob(101, 202, unittest.mock.ANY),
            unittest.mock.call.TerminateProcess(101, 1),
            unittest.mock.call.CloseHandle(101),
        ])

@unittest.skipIf(WINDOWS,'POSIX session subprocess integration; Windows job tested on Windows')
class ProcessTreeTest(unittest.TestCase):
    def test_kills_child_after_launcher_has_already_exited_and_preserves_unrelated_process(self):
        unrelated=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)'],start_new_session=True)
        with tempfile.TemporaryDirectory() as tmp:
            marker=Path(tmp)/'ready'
            code="import subprocess,sys; p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)']);open(sys.argv[1],'w').write(str(p.pid))"
            launcher=subprocess.Popen([sys.executable,'-c',code,str(marker)],start_new_session=True)
            tree=ProcessTree('fixture');tree.attach(launcher)
            try:
                launcher.wait(timeout=5)
                self.assertTrue(tree.members(),'descendant remains after launcher exits')
                tree.stop();proof=tree.proof()
                self.assertEqual(proof['remaining'],0);self.assertEqual(proof['observations'],2)
                self.assertIsNone(unrelated.poll())
            finally:
                tree.stop();unrelated.kill();unrelated.wait()

    def test_explicit_pty_session_anchor_is_also_stopped(self):
        with tempfile.TemporaryDirectory() as tmp:
            anchor=Path(tmp)/'anchor.json'
            child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)'],start_new_session=True)
            tree=ProcessTree('run',anchor);tree.attach(None)
            anchor.write_text(json.dumps({'runId':'run','supervisorPid':os.getpid(),'sessionId':child.pid}))
            try:
                self.assertIn(child.pid,tree.members());tree.stop();child.wait(timeout=3);self.assertEqual(tree.proof()['remaining'],0)
            finally:
                if child.poll() is None:child.kill();child.wait()

    def test_inspection_failure_or_invalid_anchor_never_proves_stop(self):
        tree=ProcessTree('run');tree.attach(None)
        with patch('process_tree.posix_members',side_effect=OSError('unknown')):
            with self.assertRaises(OSError):tree.proof()
        with tempfile.TemporaryDirectory() as tmp:
            anchor=Path(tmp)/'anchor.json';anchor.write_text(json.dumps({'runId':'other','supervisorPid':os.getpid(),'sessionId':99}))
            tree=ProcessTree('run',anchor);tree.attach(None)
            with self.assertRaises(BridgeError):tree.proof()
