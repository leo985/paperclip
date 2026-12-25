"""Exercise real per-seat persistence and retry without a model or a remote API."""
from contextlib import ExitStack
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import quick_install
import seat_profiles


class IndependentSeatsTest(unittest.TestCase):
    def test_lost_second_claim_and_batch_replay_keep_first_seat(self):
        with ExitStack() as stack:
            home = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
            harness = home / 'analysis'
            for file, content in {
                'harness/seat.json': '{"version":1,"kind":"analysis"}',
                'harness/bin/harness': '',
                'harness/scripts/harness_cli.py': 'def cmd_paperclip_terminal(argv): pass',
            }.items():
                file = harness / file
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(content)
            stack.enter_context(patch.object(Path, 'home', return_value=home))
            stack.enter_context(patch.dict(os.environ))
            stack.enter_context(patch.object(sys, 'path', sys.path[:]))
            stack.enter_context(patch.object(sys, 'platform', 'linux'))
            stack.enter_context(patch('quick_install.install_bundle', return_value=home))
            stack.enter_context(patch('quick_install.shutil.which', return_value=sys.executable))
            stack.enter_context(patch('builtins.input', return_value='yes'))
            stack.enter_context(patch('harness_capabilities.inspect'))
            stack.enter_context(patch('seats.runtime_profile'))
            stack.enter_context(patch('seats.fingerprint', return_value='a' * 64))
            stack.enter_context(patch('seat_control.tick'))
            finish = stack.enter_context(patch('quick_install.finish_setup'))
            stack.enter_context(patch('quick_install.existing_bridge', return_value=home))
            company = str(uuid.uuid4())
            invites = {str(uuid.uuid4()): name for name in ('分析', '评审')}
            ids = list(invites)
            agents = {key: str(uuid.uuid4()) for key in invites}

            def inspect(server, key, token, **options):
                return dict(companyId=company, companyName='DSP', independent=True, seatName=invites[key],
                            reusableSeatId=agents[key])

            def claim(method, endpoint, body):
                key = body['invitationId']
                self.assertTrue(body['independent'])
                if key == ids[1] and api.call_count == 2:
                    raise TimeoutError('reply lost')
                return dict(companyId=company, agentId=agents[key], token='credential-' + key,
                            environmentId='environment', name=invites[key], intakeUserIds=[])

            def install(key):
                return quick_install.main(['--server', 'https://seat.test', '--code', key + ':' + 'c'*64,
                                           '--harness', str(harness), '--no-service', '--headless'])

            def registered(bridge, *args):
                stack.callback(bridge.db.close)
                bridge.cfg['seat_runtime'] = {'revision': 1}
                quick_install.durable_json(bridge.config_path, bridge.cfg)

            finish.side_effect = registered
            stack.enter_context(patch('quick_install.inspect_invite', side_effect=inspect))
            api = stack.enter_context(patch('pilot.Api.request', side_effect=claim))
            first = install(ids[0])
            original = first.read_bytes()
            with patch('sys.stderr', new_callable=io.StringIO) as stderr, self.assertRaises(TimeoutError):
                install(ids[1])
            self.assertIn('独立工作树',stderr.getvalue())
            self.assertEqual(install(ids[0]), first)
            second = install(ids[1])
            self.assertEqual(install(ids[1]), second)
            self.assertEqual(api.call_count, 3)
            self.assertEqual(api.call_args_list[1], api.call_args_list[2])
            self.assertEqual(first.read_bytes(), original)
            self.assertEqual(seat_profiles.configurations(), [first, second])
            a, b = (json.loads(path.read_text()) for path in [first, second])
            for field in ['agent_id', 'database', 'credential_file', 'intake_worktree_root']:
                self.assertNotEqual(a[field], b[field])
            self.assertNotEqual(a['seat']['machine_id'], b['seat']['machine_id'])
            self.assertTrue(a['headless'] and b['headless'])
            self.assertNotEqual(Path(a['credential_file']).read_bytes(), Path(b['credential_file']).read_bytes())

    @unittest.skipIf(os.name != 'posix', 'requires a POSIX PTY')
    def test_managed_job_starts_on_real_pty_without_desktop_and_still_requires_receipt(self):
        import interactive
        with ExitStack() as stack:
            root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
            run = str(uuid.uuid4())
            env = dict(PAPERCLIP_RUN_ID=run, PAPERCLIP_TASK_ID='task', PAPERCLIP_AGENT_ID='seat',
                       PAPERCLIP_API_URL='http://test/api', PAPERCLIP_API_KEY='fixture',
                       DSP7_EXECUTION_KIND='delivery', DSP7_OUTBOUND_WORKER_PID=str(os.getppid()),
                       DSP7_PROCESS_TREE_ANCHOR=str(root/'anchor.json'))
            cfg = {'database':str(root/'bridge.sqlite3'), 'headless':True}
            config = root/'config.json'
            config.write_text(json.dumps(cfg))
            bridge = Mock(cfg=cfg, env=env, root=root)
            context = {'stage':{'jiraKey':'DSP-1','taskId':'task'}, 'root':str(root),
                       'statePath':str(root/'state.json')}
            stack.enter_context(patch.dict(os.environ, env))
            stack.enter_context(patch.object(sys, 'platform', 'linux'))
            os.environ['DSP7_MODEL_HEADER']='1'
            model = dict(runtime='claude', revision=5, model='unit-model', baseUrl='https://seat.invalid', apiKey='unit-private-key', effort='high')
            stack.enter_context(patch.object(sys, 'stdin', io.StringIO(json.dumps(model)+'\ntest')))
            stack.enter_context(patch.object(interactive, 'DEFAULT_CONFIG', config))
            stack.enter_context(patch.object(interactive, 'Bridge', return_value=bridge))
            stack.enter_context(patch.object(interactive, 'git_snapshot', return_value={}))
            stack.enter_context(patch.object(interactive, 'socket_path', return_value=Path('/tmp')/run))
            stack.enter_context(patch.object(interactive.signal, 'signal'))
            stack.enter_context(patch('delivery_execution.context_from_env', return_value=(None,context,None)))
            stack.enter_context(patch('delivery_execution.prompt', return_value='test'))
            stack.enter_context(patch('analysis_execution.open_terminal', side_effect=AssertionError('desktop launched')))
            stack.enter_context(patch('seat_launch_options.resolve', return_value=([],False,{})))
            stack.enter_context(patch('seat_launch_options.effective_receipt', return_value={}))
            stack.enter_context(patch('managed_sessions.launch'))
            stack.enter_context(patch('managed_sessions.Collector'))
            stack.enter_context(patch('pilot.processes_for_run', return_value=[]))
            command = [sys.executable, '-c',
                       "import os, pathlib; assert os.isatty(0); assert os.getenv('DSP7_SEAT_MODEL_API_KEY') == 'unit-private-key'; pathlib.Path('pty-size').write_text(str(os.get_terminal_size().columns))"]
            argv=stack.enter_context(patch.object(interactive, 'claude_argv', return_value=command))
            with self.assertRaisesRegex(interactive.BridgeError, '原生交付未核验'):
                interactive.wrapper(['--print'])
            folder = root/'interactive/runs'/run
            self.assertIn('unit-model',argv.call_args.args[1])
            self.assertNotIn('unit-private-key',str(argv.call_args))
            self.assertEqual(json.loads((folder/'session-settings.json').read_text())['env']['ANTHROPIC_BASE_URL'],model['baseUrl'])
            for file in folder.glob('*.json'):
                self.assertNotIn('unit-private-key',file.read_text())
            self.assertEqual((root/'pty-size').read_text(), '132')
            self.assertTrue(json.loads((folder/'summary.json').read_text())['headless'])
            self.assertEqual(json.loads((root/'anchor.json').read_text())['runId'], run)
