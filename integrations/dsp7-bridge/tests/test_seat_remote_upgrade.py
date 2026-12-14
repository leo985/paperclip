import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import seat_remote_upgrade as remote

DIGEST = 'b' * 64
REQUEST = {'requestId': 'd4c88894-3d80-4f96-8d94-b222f7ef6131', 'targetSha256': DIGEST, 'status': 'queued'}

class RemoteUpgradeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name); self.runtime = self.root / 'runtime'; self.runtime.mkdir()
        self.config = self.root / 'config.json'
        self.config.write_text(json.dumps({'database': str(self.runtime / 'db.sqlite')}))
        (self.root / 'settings.json').write_text(json.dumps({'config': str(self.config), 'python': sys.executable}))
        (self.root / 'bridge-version.json').write_text(json.dumps({'sha256': 'a' * 64}))

    def check(self, request=REQUEST, outcome='installed'):
        with patch.object(remote, 'api', side_effect=lambda config, action, body=None: {'request': request} if action == 'poll' else {}) as api, patch.object(remote, 'run_upgrade', return_value={'status': outcome}) as run:
            result = remote.check(self.root, now=1000)
        return result, api, run

    def test_publication_without_request_does_nothing(self):
        result, api, run = self.check(None)
        self.assertEqual(result['condition'], 'no_request'); run.assert_not_called()
        self.assertEqual([call.args[1] for call in api.call_args_list], ['poll'])

    def test_explicit_request_claims_and_reports_exact_target(self):
        result, api, run = self.check()
        self.assertEqual(result['condition'], 'installed')
        self.assertEqual([call.args[1] for call in api.call_args_list], ['poll', 'claim', 'result'])
        self.assertEqual(run.call_args.args[-1], DIGEST)
        self.assertEqual(api.call_args.args[2]['status'], 'installed')

    def test_manual_offline_never_polls(self):
        (self.runtime / 'seat-offline.json').touch()
        result, api, run = self.check()
        self.assertEqual(result['condition'], 'manual_offline'); api.assert_not_called(); run.assert_not_called()

    def test_terminal_requests_never_run(self):
        for status in ('cancelled', 'expired', 'failed', 'succeeded'):
            result, api, run = self.check({**REQUEST, 'status': status})
            self.assertEqual(result['condition'], status); run.assert_not_called()

    def test_claimed_attempt_is_not_replayed(self):
        result, api, run = self.check({**REQUEST, 'status': 'claimed'})
        self.assertEqual(result['condition'], 'awaiting_previous_attempt'); run.assert_not_called()

    def test_crashed_known_attempt_fails_after_timeout(self):
        (self.root / 'remote-upgrade.json').write_text(json.dumps({'request_id': REQUEST['requestId'], 'attempt_epoch': 1}))
        result, api, run = self.check({**REQUEST, 'status': 'claimed'})
        self.assertEqual(result['condition'], 'failed'); run.assert_not_called()
        self.assertEqual(api.call_args.args[2]['status'], 'failed')
        self.assertEqual(api.call_args.args[2]['diagnostic']['events'], ['attempt_interrupted'])

    def test_failed_output_is_classified_without_uploading_raw_text(self):
        entry = self.root / 'harness_entry.py'
        entry.touch()
        error = '升级失败阶段：核验本机空闲状态。Windows 拒绝访问（0x80070005）\nBearer private-token /private/path'
        child = subprocess.CompletedProcess([], 2, b'', error.encode())
        with patch.object(remote.subprocess, 'run', return_value=child) as run:
            outcome = remote.run_upgrade({'python': sys.executable}, self.config,
                                         {'quick_setup': {'bridge': str(self.root)}}, DIGEST)
        self.assertEqual(run.call_args.kwargs['env']['PYTHONIOENCODING'], 'utf-8')
        self.assertEqual(outcome, {'status': 'failed', 'diagnostic': {
            'events': ['idle_check', 'permission_denied'], 'exitCode': 2, 'windowsError': '0x80070005',
        }})

    def test_pending_failure_is_retried_without_replaying_upgrade(self):
        outcome = remote.failed('launcher_update')
        request = dict(REQUEST)

        def api(config, action, body=None):
            if action == 'poll':
                return {'request': request}
            if action == 'claim':
                request['status'] = 'claimed'
                return {}
            raise OSError('disconnected')

        with patch.object(remote, 'api', side_effect=api), patch.object(remote, 'run_upgrade', return_value=outcome) as run:
            self.assertEqual(remote.check(self.root, now=1000)['condition'], 'check_failed')
            run.assert_called_once()
        (self.runtime / 'upgrade-in-progress.json').touch()
        with patch.object(remote, 'api', side_effect=lambda config, action, body=None: {'request': request} if action == 'poll' else {}) as api, patch.object(remote, 'run_upgrade') as run:
            result = remote.retry_pending(self.root)
        self.assertEqual(result['condition'], 'failed')
        self.assertNotIn('pending_result', result)
        self.assertEqual(api.call_args.args[2], {
            'requestId': REQUEST['requestId'], 'targetSha256': DIGEST, **outcome,
        })
        run.assert_not_called()

    def test_retry_only_mode_does_not_claim_an_upgrade(self):
        with patch.object(remote, 'api') as api, patch.object(remote, 'run_upgrade') as run:
            self.assertEqual(remote.retry_pending(self.root)['condition'], 'waiting_for_heartbeat')
        api.assert_not_called()
        run.assert_not_called()

    def test_busy_result_defers_existing_request(self):
        result, api, run = self.check(outcome='deferred')
        self.assertEqual(result['condition'], 'deferred')
        self.assertEqual(api.call_args.args[2]['status'], 'deferred')

    def test_invalid_target_never_claims(self):
        result, api, run = self.check({**REQUEST, 'targetSha256': 'latest'})
        self.assertEqual(result['condition'], 'check_failed'); run.assert_not_called()
        self.assertEqual(len(api.call_args_list), 1)

    def test_install_receipt_recovers_without_rerunning(self):
        (self.root / 'bridge-version.json').write_text(json.dumps({'sha256': DIGEST}))
        result, api, run = self.check({**REQUEST, 'status': 'claimed'})
        self.assertEqual(result['condition'], 'installed'); run.assert_not_called()
        self.assertEqual(api.call_args.args[2]['status'], 'installed')
