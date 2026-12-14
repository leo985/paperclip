import sys,unittest,select
from pathlib import Path
from unittest.mock import Mock, patch
from types import SimpleNamespace
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import json
import subprocess
import tempfile
from interactive import supervise_terminal
from windows_terminal import ConPtyMaster, ConPtyChild, ConPtyDisconnected
class ConPtyTransport(unittest.TestCase):
    def test_selects_native_backend_even_with_winpty_environment_override(self):
        spawn = Mock()
        modules = {'winpty': SimpleNamespace(PtyProcess=SimpleNamespace(spawn=spawn)),
                   'winpty.enums': SimpleNamespace(Backend=SimpleNamespace(ConPTY=0, WinPTY=1))}
        with patch.dict(sys.modules, modules), patch.dict('os.environ', PYWINPTY_BACKEND='1'), \
             patch('platform_support.windows_git_bash', return_value='bash.exe'):
            ConPtyChild(['claude.exe'], '.', {})
        self.assertEqual(spawn.call_args.kwargs['backend'], '0')

    def test_output_is_selectable_and_eof_is_preserved(self):
        child=Mock();child.pty.read.side_effect=['中文\n',EOFError()]
        master=ConPtyMaster(child)
        try:
            self.assertEqual(select.select([master],[],[],2)[0],[master])
            self.assertEqual(master.read(1024),'中文\n'.encode())
            self.assertEqual(select.select([master],[],[],2)[0],[master])
            self.assertEqual(master.read(1024),b'')
            master.write('同意'.encode());child.pty.write.assert_called_once_with('同意')
        finally:master.close()

    def test_reader_failure_supervises_live_child_through_wait_timeouts(self):
        child = Mock()
        child.pty.read.side_effect = OSError('broken pipe')
        child.poll.side_effect = [None, None, None, 17]
        child.wait.side_effect = [subprocess.TimeoutExpired('Claude', 1), 17]
        master = ConPtyMaster(child)
        info = {'pid': 45}
        notify, request_exit = Mock(), Mock()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                with supervise_terminal(child, info, Path(tmp), notify, request_exit):
                    self.assertTrue(select.select([master], [], [], 2)[0])
                    master.read_running(1024)
                recorded = json.loads((Path(tmp)/'session.json').read_text())
                self.assertEqual(recorded['terminal_io_end'], {
                    'child_alive': True, 'exit_code': None, 'operation': 'read', 'cause': 'OSError'})
                self.assertFalse(recorded['terminal_connected'])
                self.assertEqual(recorded['pid'], 45)
                self.assertTrue(recorded['terminal_disconnected_at'])
                notify.assert_called_once()
                request_exit.assert_called_once()
                child.kill.assert_not_called()
                child.pty.close.assert_not_called()
                self.assertEqual(child.wait.call_count, 2)
        finally:
            master.close()

    def test_eof_after_child_exit_preserves_exit_code_without_waiting(self):
        child = Mock()
        child.poll.return_value = 1
        info = {}
        notify = Mock()
        with tempfile.TemporaryDirectory() as tmp:
            with supervise_terminal(child, info, Path(tmp), notify, Mock()):
                raise ConPtyDisconnected('read', 'EOFError')
        self.assertEqual(info['terminal_io_end']['exit_code'], 1)
        self.assertFalse(info['terminal_io_end']['child_alive'])
        child.wait.assert_not_called()
        notify.assert_not_called()

    def test_operator_stop_still_interrupts_supervision(self):
        child = Mock()
        child.poll.return_value = None
        child.wait.side_effect = KeyboardInterrupt
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(KeyboardInterrupt):
            with supervise_terminal(child, {}, Path(tmp), Mock(), Mock()):
                raise ConPtyDisconnected('resize', 'OSError')
if __name__=='__main__':unittest.main()
