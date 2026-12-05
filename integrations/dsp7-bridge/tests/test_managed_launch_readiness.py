import base64
import datetime as dt
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from outbound import platform_skills
from pilot import BridgeError
from seat_launch_options import effective_receipt, resolve
from session_hook import StartupWatch, assert_project_mcp_approved, project_mcp_review


class ManagedLaunchReadinessTest(unittest.TestCase):
    def setUp(self):
        self.workspace = tempfile.TemporaryDirectory()
        self.addCleanup(self.workspace.cleanup)
        self.root = Path(self.workspace.name)

    def test_empty_assets_are_omitted_and_changed_snapshot_cannot_interrupt_reader(self):
        bridge = SimpleNamespace(cfg={'company_id': str(uuid4()), 'agent_id': str(uuid4()),
                                      'database': str(self.root/'bridge.db')})
        def package(text):
            return [{'path': 'example/SKILL.md', 'data': base64.b64encode(text.encode()).decode()}]
        with platform_skills(bridge, []) as path:
            self.assertIsNone(path)
            self.assertFalse((self.root/'platform-skills').exists())
        with platform_skills(bridge, package('version one')) as first:
            with platform_skills(bridge, package('version one')) as concurrent:
                self.assertEqual(first, concurrent)
            with self.assertRaisesRegex(BridgeError, '旧版平台技能'):
                with platform_skills(bridge, package('version two')):
                    pass
            self.assertEqual((first/'.claude/skills/example/SKILL.md').read_text(), 'version one')
        with platform_skills(bridge, package('version two')) as next_run:
            self.assertEqual(first, next_run)
            self.assertEqual((next_run/'.claude/skills/example/SKILL.md').read_text(), 'version two')

    def test_exact_project_mcp_review_does_not_grant_native_approval(self):
        with patch.dict('os.environ', {'CLAUDE_CONFIG_DIR': str(self.root/'isolated-home')}):
            mcp = self.root/'.mcp.json'
            mcp.write_text(json.dumps({'mcpServers': {'test': {'url': 'https://first.example'}}}))
            digest, _, pending = project_mcp_review(self.root)
            cfg = {'approved_project_mcp': {str(self.root.resolve()): digest}}
            self.assertEqual(pending, ['test'])
            with self.assertRaisesRegex(BridgeError, 'MCP 未批准'):
                assert_project_mcp_approved(self.root, cfg)
            settings = self.root/'.claude/settings.local.json'
            settings.parent.mkdir()
            settings.write_text(json.dumps({'enabledMcpjsonServers': ['test']}))
            assert_project_mcp_approved(self.root, cfg)
            mcp.write_text(json.dumps({'mcpServers': {'test': {'url': 'https://changed.example'}}}))
            with self.assertRaisesRegex(BridgeError, '配置已变化'):
                assert_project_mcp_approved(self.root, cfg)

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
