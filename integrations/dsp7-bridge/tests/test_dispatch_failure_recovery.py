"""Regression checks for dispatch stops, enrolment drift and admission-independent receipts."""
import hashlib
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import jira_dispatch
import outbound
import seats
from pilot import BridgeError, JiraIntakeDeferred, TransientApiError


class DispatchFailureTest(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.folder = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.b = Mock()
        self.b.cfg = {'execution_transport': 'outbound', 'agent_id': 'seat', 'database': str(self.folder/'db')}
        self.p = {'jira_key': 'TEST-1', 'task_id': 'task', 'updated_at': 'initial', 'enabled': 1,
                  'status': 'running', 'details': {'jira_dispatch': True, 'state_path': str(self.folder/'state')}}
        self.b.update.side_effect = lambda key, **fields: self.p.update(fields)
        self.b.runs_for.return_value = [{'id': 'run', 'status': 'running'}, {'id': 'old', 'status': 'failed'}]
        self.verify = stack.enter_context(patch('jira_dispatch.verify', side_effect=BridgeError('dispatch revoked')))
        self.api = Mock()
        stack.enter_context(patch('jira_dispatch.seat_api', return_value=self.api))
        stack.enter_context(patch('jira_dispatch.identity', return_value={'seat_id': 'seat'}))
        self.stop = stack.enter_context(patch('jira_dispatch.stop_run_locally'))
        stack.enter_context(patch('seat_control.once_notice'))
        stack.enter_context(patch('seat_control.dingtalk_notice'))

    def test_denial_disables_pilot_and_report_retry_does_not_cancel_again(self):
        self.api.request.side_effect = BridgeError('HTTP 403')
        self.b.pc.request.side_effect = TransientApiError('offline')
        with self.assertRaises(TransientApiError):
            jira_dispatch.monitor(self.b, self.p)
        self.assertEqual((self.p['enabled'], self.p['status']), (0, 'dispatch_block_pending'))
        self.assertIn('平台停止待核验', self.p['last_error'])
        self.b.pc.request.side_effect = None
        self.b.pc.request.return_value = {'status': 'in_progress'}
        jira_dispatch.monitor(self.b, self.p)
        self.assertEqual(self.p['status'], 'blocked')
        self.api.request.assert_called_once_with('POST','/agents/seat/dsp7-seat-stop',
            {'runId': 'run', 'taskId': 'task', 'seat_id': 'seat', 'source': 'dispatch_invalid'})
        self.stop.assert_called_once_with('run')
        self.verify.assert_called_once()
        self.b.lease_clear.assert_not_called()

    def test_temporary_validation_failure_leaves_run_alone(self):
        self.verify.side_effect = TransientApiError('API HTTP 408')
        with self.assertRaises(TransientApiError):
            jira_dispatch.monitor(self.b, self.p)
        self.stop.assert_not_called()
        self.b.update.assert_not_called()

    def test_exit_receipts_flush_before_failed_admission(self):
        with patch('outbound.flush_exit_receipts') as flush, patch('outbound.verify_runtime', side_effect=BridgeError('drift')), patch('outbound.seat_api') as api:
            with self.assertRaises(BridgeError):
                outbound.poll(self.b)
        flush.assert_called_once_with(self.b)
        api.assert_not_called()


class IntakeDriftTest(unittest.TestCase):
    def test_busy_defers_and_eligible_refresh_requires_reverification(self):
        def reload_config(bridge):
            bridge.cfg = {}

        b = Mock(cfg={'_platform_dispatches': {'task': 'authorization'}})
        with patch('seats.verify_runtime', side_effect=[seats.RefreshableRuntimeDrift('drift'), 'verified']), patch('seats.auto_refresh_runtime', side_effect=reload_config) as refresh:
            self.assertEqual(seats.verify_intake_runtime(b), 'verified')
            refresh.assert_called_once_with(b)
            self.assertEqual(b.cfg['_platform_dispatches'], {'task': 'authorization'})
        with patch('seats.verify_runtime', side_effect=seats.RefreshableRuntimeDrift('drift')), patch('seats.auto_refresh_runtime', side_effect=seats.RuntimeRefreshDeferred('busy')):
            with self.assertRaises(JiraIntakeDeferred):
                seats.verify_intake_runtime(b)
        with patch('seats.verify_runtime', side_effect=BridgeError('path changed')), patch('seats.auto_refresh_runtime') as refresh:
            with self.assertRaises(BridgeError):
                seats.verify_intake_runtime(b)
            refresh.assert_not_called()

    def test_digest_preserves_legacy_enrolment_and_ignores_new_json_formatting(self):
        with tempfile.TemporaryDirectory() as tmp, patch('seats.WINDOWS', False), patch('seats.subprocess.run', return_value=Mock(stdout='version')):
            root = Path(tmp)
            binary = root/'harness/bin/harness'
            binary.parent.mkdir(parents=True)
            binary.touch()
            settings = root/'settings.json'
            settings.write_text('{ "hooks": ["hook-a"], "env": {} }')
            legacy = hashlib.sha256(settings.read_bytes()).hexdigest()
            b = Mock(cfg={'harness_root': tmp, 'seat_runtime': {'settingsDigest': legacy}})
            def digest(**options):
                return seats.runtime_profile(b, sys.executable, str(settings), 'env', **options)['settingsDigest']
            self.assertEqual(digest(), legacy)
            enrolled = digest(registering=True)
            b.cfg['seat_runtime']['settingsDigest'] = enrolled
            settings.write_text('{\n "env": {}, "hooks":["hook-a"]\n}')
            self.assertEqual(digest(), enrolled)
            settings.write_text('{"env":{}, "hooks":["hook-b"]}')
            self.assertEqual(digest(), enrolled)
            settings.write_text('{"enabledPlugins":{"dev@harness-v2-local-0123456789abcdef":true},"env":{"LANG":"zh"}}')
            active=digest(registering=True)
            self.assertNotEqual(active, enrolled)
            settings.write_text('{"env":{"LANG":"zh"},"enabledPlugins":{"dev@harness-v2-local-fedcba9876543210-0123456789abcdef":true,"old":false}}')
            self.assertEqual(digest(), active)
            for old,new in [('zh','en'),('dev@','review@'),('true','false')]:
                with self.subTest(change=new):
                    text=settings.read_text()
                    settings.write_text(text.replace(old,new))
                    self.assertNotEqual(digest(),active)
                    settings.write_text(text)
