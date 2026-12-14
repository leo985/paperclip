import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import quick_install
from pilot import BridgeError


class AnalysisSeatInstallTest(unittest.TestCase):
    def test_selects_analysis_root_without_jira_and_persists_seat_kind(self):
        self.check_analysis_enrollment(interactive=True)

    def test_mcp_enrollment_uses_private_code_and_needs_no_terminal_input(self):
        self.check_analysis_enrollment(interactive=False)

    def test_resumes_from_private_journal_when_server_commits_but_reply_is_lost(self):
        self.check_analysis_enrollment(interactive=False, lose_response=True)

    def check_analysis_enrollment(self, interactive, lose_response=False):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            root = home / '分析 Harness'
            config = home / 'seat/config.json'
            for name, content in {
                'harness/seat.json': '{"version":1,"kind":"analysis"}',
                'harness/bin/harness': '',
                'harness/scripts/harness_cli.py': 'def cmd_paperclip_terminal(argv): pass',
            }.items():
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding='utf-8')
            response = {
                'companyId': 'company', 'agentId': 'seat', 'token': 'fixture',
                'name': 'seat', 'intakeUserIds': [], 'environmentId': 'env',
            }
            argv = ['quick_install.py', '--server', 'https://seat.test',
                    '--code', '11111111-1111-4111-8111-111111111111:' + 'c' * 64,
                    '--harness', str(root), '--no-service']
            target = {'companyId': 'company', 'companyName': 'DSP'}
            with patch.object(sys, 'argv', argv), patch.object(sys, 'path', sys.path[:]), \
                 patch.dict(os.environ), patch('pathlib.Path.home', return_value=home), \
                 patch('quick_install.install_bundle', return_value=home), patch('quick_install.scan', return_value=[]), \
                 patch('quick_install.urllib.request.urlopen', side_effect=lambda *args, **kwargs: io.BytesIO(json.dumps(target).encode())), \
                 patch('seat_profiles.select_config', return_value=config), \
                 patch('quick_install.shutil.which', return_value=sys.executable), \
                 patch('builtins.input', side_effect=['seat', 'yes']), \
                 patch('harness_capabilities.inspect', return_value={'profile': 'dsp'}) as inspect, \
                 patch('quick_install.jira_credentials') as jira, patch('seats.runtime_profile'), \
                 patch('pilot.Api.request', return_value=response) as request, \
                 patch('quick_install.finish_setup') as finish, patch('seat_control.tick'):
                inspect.side_effect = BridgeError('invalid profile')
                with self.assertRaisesRegex(BridgeError, 'invalid profile'):
                    quick_install.main()
                request.assert_not_called()
                self.assertFalse(config.exists())

                inspect.side_effect = None
                if interactive:
                    quick_install.main()
                else:
                    with patch('builtins.input', side_effect=AssertionError('unexpected prompt')):
                        if lose_response:
                            request.side_effect = [TimeoutError('response lost'), response]
                            with self.assertRaises(TimeoutError):
                                quick_install.main(argv[1:], seat_name='seat')
                            self.assertFalse(config.exists())
                            # The invite inspection may now reject expiry. Replay only the committed request.
                            quick_install.urllib.request.urlopen.side_effect = AssertionError('unexpected inspection')
                        self.assertEqual(quick_install.main(
                            ['--server', 'https://seat.test', '--harness', str(root), '--no-service'],
                            enrollment_code=argv[4], seat_name='seat'), config)
                inspect.assert_called_with(root, 'analysis')
                jira.assert_not_called()
                if lose_response:
                    self.assertEqual(request.call_count, 2)
                    self.assertEqual(request.call_args_list[0], request.call_args_list[1])
                    self.assertEqual(len(request.call_args.args[2]['recoverySecret']), 64)
                    self.assertFalse(list((home/'.config/paperclip-dsp7-bridge/enrollments').rglob('*.json')))
                else:
                    request.assert_called_once()
                self.assertEqual(request.call_args.args[2]['profile']['harnessRoot'], str(root))
                bridge = finish.call_args.args[0]
                self.addCleanup(bridge.db.close)
                self.assertEqual(bridge.seat_kind, 'analysis')
                self.assertFalse(bridge.cfg['web_jira_intake_enabled'])
                self.assertIsNone(bridge.cfg['jira_credential_file'])
                with self.assertRaisesRegex(BridgeError, '需求分析评审流程'):
                    _ = bridge.jc
