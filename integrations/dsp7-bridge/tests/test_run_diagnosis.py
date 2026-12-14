import json
from pathlib import Path
import tempfile
import unittest
import sys
import uuid
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import run_diagnosis as diag


class RunDiagnosisTest(unittest.TestCase):
    def test_only_selected_run_and_allowlisted_fields_leave_device(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run = str(uuid.uuid4())
            folder = root / 'interactive' / 'runs' / run
            folder.mkdir(parents=True)
            (folder/'session.json').write_text(json.dumps({'run_id': run, 'pid': 45, 'exit_code': 1,
                'status': 'exited', 'error': 'lost connection to agent PRIVATE', 'prompt': 'PRIVATE'}))
            (folder/'summary.json').write_text(json.dumps({'run_id': str(uuid.uuid4()), 'pid': 99}))
            (folder/'terminal.log').write_text('PRIVATE')
            evidence = diag.collect(root, run, '2026-11-26T02:54:03Z')
            self.assertEqual(evidence['session'], {'pid': 45, 'exitCode': 1, 'status': 'exited'})
            self.assertIsNone(evidence['summary'])
            self.assertEqual(evidence['signals'], ['terminal_agent_lost'])
            self.assertNotIn('PRIVATE', str(evidence))
            with self.assertRaises(ValueError):
                diag.collect(root, '../../another-run', '')

    def test_windows_event_projection_and_time_window(self):
        at = '2026-11-26T02:53:59Z'
        output = json.dumps([dict(at=at, eventId=1000, application='conhost.exe', module='conhost.exe',
            exception='c0000409', pid='0x450c', message='PRIVATE', reportId='')])
        with patch('platform_support.powershell', return_value=Mock(stdout=output)) as query:
            event, = diag.windows_crashes(at)
        self.assertEqual(event['pid'], 0x450c)
        self.assertEqual(event['exception'], 'c0000409')
        self.assertNotIn('PRIVATE', str(event))
        self.assertEqual(query.call_args.kwargs['env']['DSP7_DIAG_TIME'], at)
        self.assertIn('AddMinutes(-2)', query.call_args.args[0])

    def test_missing_files_and_event_log_failure_keep_platform_diagnosis_available(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(diag.sys, 'platform', 'win32'), \
             patch.object(diag, 'windows_crashes', side_effect=OSError()):
            e = diag.collect(Path(tmp), str(uuid.uuid4()), '2026-11-26T02:54:03Z')
        self.assertEqual(e['windowsEvents'], 'unavailable')
        self.assertIsNone(e['session'])
