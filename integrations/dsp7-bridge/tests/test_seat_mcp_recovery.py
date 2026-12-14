import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
import uuid
from unittest.mock import patch

BRIDGE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BRIDGE))
spec = importlib.util.spec_from_file_location('seat_mcp_worker', BRIDGE.parents[1]/'packages/mcp-server/seat/worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class SeatOperationTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.enter = patch.object(Path, 'home', return_value=self.home)
        self.enter.start()
        self.addCleanup(self.enter.stop)
        self.origin = 'https://seat.example'
        self.operation = str(uuid.uuid4())
        self.request = dict(origin=self.origin, action='enroll', code=self.operation+':'+'a'*64,
                            path='/repo', name='Desk', autoOnline=True)
        self.poll = dict(origin=self.origin, action='enrollment_status', operationId=self.operation)

    def test_client_reconnects_to_same_job_and_retries_interrupted_work(self):
        directory = worker.operations(self.origin)/self.operation
        started, finish = threading.Event(), threading.Event()
        def install(request):
            started.set()
            finish.wait(5)
            return {'seatId':'registered'}
        with patch.object(worker.subprocess, 'Popen') as spawn:
            self.assertEqual(worker.enrollment_operation(self.request)['state'], 'queued')
            # Simulate a process that died after marking itself running.
            file = directory/'state.json'
            record = json.loads(file.read_text())
            record['state'] = 'running'
            worker.durable_json(file, record)
            self.assertEqual(worker.enrollment_operation(self.poll)['state'], 'interrupted')
            self.assertEqual(worker.enrollment_operation({**self.poll,'retry':True})['state'], 'queued')
            with patch.object(worker, 'run', side_effect=install):
                thread = threading.Thread(target=worker.install_operation, args=(directory,))
                thread.start()
                try:
                    self.assertTrue(started.wait(2))
                    self.assertEqual(worker.enrollment_operation(self.request)['state'], 'running')
                    self.assertEqual(worker.enrollment_operation(self.poll)['state'], 'running')
                finally:
                    finish.set()
                    thread.join(5)
            view = worker.enrollment_operation(self.poll)
            self.assertEqual((view['state'],view['result']['seatId']), ('succeeded','registered'))
            self.assertNotIn(self.request['code'], file.read_text())
            self.assertEqual(spawn.call_count, 2)

    def test_corrupt_other_profile_is_reported_but_healthy_seat_remains_addressable(self):
        from seat_profiles import default_config, select_config
        path = default_config()
        path.parent.mkdir(parents=True)
        cfg = {'agent_id':'seat-a','company_id':str(uuid.uuid4()),'paperclip_url':self.origin}
        path.write_text(json.dumps(cfg))
        bad = path.parent/'organizations/other/broken/config.json'
        bad.parent.mkdir(parents=True)
        bad.write_text('{')
        report = worker.run({'origin':self.origin, 'action':'inspect'})
        self.assertEqual([s['seatId'] for s in report['seats']], ['seat-a'])
        self.assertEqual(report['unreadableConfigs'], [str(bad)])
        self.assertEqual(worker.run({'origin':self.origin,'action':'identity','seatId':'seat-a'})['companyId'],cfg['company_id'])
        self.assertEqual(select_config(self.origin,cfg['company_id']),path)
