import datetime as dt
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from seat_launch_options import effective_receipt, resolve
from session_hook import StartupWatch


class ManagedLaunchReadinessTest(unittest.TestCase):
    def setUp(self):
        self.workspace = tempfile.TemporaryDirectory()
        self.addCleanup(self.workspace.cleanup)
        self.root = Path(self.workspace.name)

    def test_prompt_and_timeout_are_not_cleared_by_heartbeats_or_approval_attempts(self):
        watch = StartupWatch(self.root, 100)
        watch.tick(189)
        self.assertIsNone(watch.reason)
        watch.tick(190)
        self.assertEqual(watch.reason, 'startup_timeout')
        watch.feed(b'Adding\x1b[4Ganew')
        watch.feed(b'directory: Something. Is this a directory you trust?')
        self.assertEqual(watch.reason, 'directory_trust')
        later = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=1)).isoformat()
        progress = self.root/'work-progress.json'
        progress.write_text(json.dumps({'kind': 'tool_call', 'at': later}))
        watch.tick(191)
        self.assertEqual(watch.reason, 'directory_trust')
        later = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=2)).isoformat()
        progress.write_text(json.dumps({'kind': 'tool_result', 'at': later}))
        watch.tick(192)
        self.assertIsNone(watch.reason)
        watch.feed(b'New MCP server found in this project: sample')
        self.assertEqual(watch.reason, 'mcp_confirmation')
        watch.feed(b'Do you want to proceed? 1. Yes 2. No')
        self.assertEqual(watch.reason, 'tool_permission')
        watch.feed(b"Auto mode can't check actions in this session. The gateway doesn't pass it through.")
        self.assertEqual(watch.reason, 'auto_mode_unavailable')

    def test_unattended_default_and_launch_receipt_preserve_explicit_seat_settings(self):
        bridge = SimpleNamespace(cfg={'agent_id': 'seat'})
        api = Mock()
        api.request.return_value = {'configured': False}
        with patch('seat_launch_options.identity', return_value={}), patch('seat_launch_options.seat_api', return_value=api):
            args, skip, options = resolve(bridge, [], unattended=True)
            self.assertFalse(skip)
            self.assertEqual(effective_receipt(options, args), {
                'source': 'unattended_default', 'revision': 0, 'extraArgs': ['--permission-mode', 'acceptEdits']})
            api.request.return_value = {'configured': True, 'revision': 3, 'extraArgs': ['--permission-mode', 'plan']}
            args, _, options = resolve(bridge, ['--permission-mode=auto'], unattended=True)
            self.assertEqual(effective_receipt(options, args+['--session-id', 'internal']), {
                'source': 'seat', 'revision': 3, 'extraArgs': ['--permission-mode', 'plan']})
