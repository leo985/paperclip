import json
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import tracker_recovery as tr


class Recovery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        self.b = Mock(root=root,cfg={'company_id':'co','agent_id':'a'})
        self.b.state.return_value={'状态':'completed','工单号':'ABC-1','类型':'design-doc','流程路由':'medium',
            'Phase状态':{'P4_complete':{'状态':'completed','完成时间':'2026-12-19 12:00'}}}
        self.posted=[]
        api=Mock()
        api.request.side_effect=lambda method,url,body: self.posted.append(body) or {'ok':True}
        for mock in [patch('seats.identity',return_value={}),patch('seats.seat_api',return_value=api)]:
            mock.start()
            self.addCleanup(mock.stop)
        def request(method,url,body=None):
            if method=='POST':
                self.posted.append(body)
            elif 'comments' in url:
                return []
            else:
                return dict(id='task',status='done',companyId='co',assigneeAgentId='a')
        self.b.pc.request.side_effect=request
        self.p=dict(jira_key='ABC-1',task_id='task',details=dict(state_path=str(root/'state.json')))
        receipt=dict(run_id='run',tracker=dict(status='allowed_degradation',record_file='record'))
        self.event=dict(run_id='run',data=json.dumps(receipt))
        (root/'paperclip-completion.json').write_text(self.event['data'])
        (root/'record').touch()
        self.auto=Mock()
        self.auto.Client.return_value.projects.return_value=[dict(id=2)]
        self.auto.bridge.scope.return_value=('tracker:2','ABC-1')
        self.auto.bridge.metadata_path.return_value=root/'meta'
        self.auto.bridge.source.return_value=None
        self.auto.FINAL_PHASES={'design-doc':['P4']}
        self.row=dict(ticket_no='ABC-1',id=9,project_id=2,business_unit_id=7,business_unit_code='UNASSIGNED')
        self.auto.remote_ticket.side_effect=[None,self.row]
        self.auto.Client.return_value.call.return_value=self.row
    def check(self):
        return tr.reconcile(self.b,self.p,self.event,self.auto,lambda stage:stage or 'failed')
    def test_unrouted(self):
        self.assertEqual(self.check(),1800)
        data=self.auto.Client.return_value.call.call_args.args[2]
        self.assertIsNone(data['business_unit_id'])
        self.assertNotIn('harness_duration_minutes',data)
        self.assertEqual((data['complexity'],data['completed_date']),('中','2026-12-19'))
        self.assertTrue(self.posted[0]['pendingUnit'])
        self.assertTrue(self.posted[0]['pendingTiming'])
        self.assertEqual(self.posted[0]['ticketId'],9)
    def test_simulation(self):
        self.p['details']['mode']='replay'
        self.check()
        self.auto.Client.assert_not_called()
    def test_other_project(self):
        self.auto.Client.return_value.projects.return_value=[dict(id=5)]
        with self.assertRaises(ValueError):self.check()
        self.auto.Client.return_value.call.assert_not_called()
    def test_wrong_receipt(self):
        self.event['run_id']='earlier'
        self.check()
        self.auto.Client.assert_not_called()
    def test_stale_generation(self):
        self.auto.remote_ticket.side_effect=[dict(self.row,metrics_generation=1)]
        with self.assertRaises(ValueError):self.check()
        self.auto.Client.return_value.call.assert_not_called()
    def test_readback_required(self):
        self.auto.remote_ticket.side_effect=[None,None]
        with self.assertRaises(ValueError):self.check()
        self.assertFalse(self.posted)
    def test_existing_is_not_reset(self):
        self.auto.remote_ticket.side_effect=[self.row,self.row]
        self.check()
        self.auto.Client.return_value.call.assert_not_called()

    def test_older_identity_check(self):
        checks=[]
        def authorize(path, ticket=None, mutate_state=True):
            checks.append((ticket,mutate_state))
        self.auto.issue_guard.authorize_work=authorize
        self.check()
        self.assertEqual(checks,[('ABC-1',False)])

    def test_estimate_only_uses_current_ticket(self):
        self.b.jira.return_value.request.return_value={'key':'ABC-1','names':{'f1':'评估工作量（小时）','f2':'预计总工作量（小时）'},'fields':{'f1':'2','f2':55}}
        self.assertEqual(tr.jira_estimate(self.b,'ABC-1'),120)
        self.assertIsNone(tr.jira_estimate(self.b,'ABC-2'))

    def test_timing_diagnostic_only_exposes_scoped_counts(self):
        import sqlite3
        path=self.b.root/'metrics.sqlite3'
        with sqlite3.connect(path) as db:
            db.execute('CREATE TABLE wi_bindings(project TEXT,ticket TEXT,end REAL)')
            db.executemany('INSERT INTO wi_bindings VALUES(?,?,?)',[('tracker:2','ABC-1',1),('tracker:3','ABC-1',None)])
        self.auto.bridge.zhiyan_db_path.return_value=path
        msg=tr.timing_diagnostic(self.auto.bridge,2,'ABC-1',ValueError('timeout with private text'))
        self.assertEqual(msg,'快照不可用，本单绑定 1，未暂停 0')

    def test_verified_assessment(self):
        (self.b.root/'complexity-assessment.json').write_text(json.dumps({'工单号':'ABC-1','复杂度等级':'高'}))
        self.b.state.return_value.pop('流程路由')
        self.check()
        self.assertEqual(self.auto.Client.return_value.call.call_args.args[2]['complexity'],'高')

    def test_pause_exact_exit(self):
        import sqlite3
        sid='11111111-2222-3333-4444-555555555555'
        self.b.cfg['database']=str(self.b.root/'pilot.db')
        folder=self.b.root/'interactive'/'runs'/sid
        folder.mkdir(parents=True)
        info=dict(task_id='task',jira_key='ABC-1',run_id=sid,status='exited',
                  started_at='1970-01-01T00:00:01Z',finished_at='1970-01-01T00:00:05Z')
        tr.atomic_json(folder/'session.json',info)
        dbfile=self.b.root/'time.db'
        self.auto.bridge.zhiyan_db_path.return_value=dbfile
        self.auto.bridge.plugin_root.return_value=self.b.root
        with sqlite3.connect(dbfile) as db:
            db.execute('CREATE TABLE wi_bindings(id TEXT,project TEXT,ticket TEXT,session TEXT,agent TEXT,start REAL,end REAL)')
            db.executemany("INSERT INTO wi_bindings VALUES('ea955a22b87e4653852167ff92c32e0c','tracker:2','ABC-1',?,'main',?,NULL)",[(sid,2),(sid,6),('../other',2)])
        with patch('pilot.processes_for_run',return_value=[]),patch('subprocess.run',return_value=Mock(returncode=0,stdout='1')) as pause:
            result=tr.recover_exits(self.b,self.p,self.auto.bridge,2,'ABC-1')
            self.assertIn('已暂停1',result)
            pause.assert_called_once()
            self.assertEqual(json.loads(pause.call_args.kwargs['input'])[3:],[sid,'main',5])
            tr.atomic_json(folder/'session.json',dict(info,task_id='other'))
            tr.recover_exits(self.b,self.p,self.auto.bridge,2,'ABC-1')
            pause.assert_called_once()

    def test_partial_snapshot(self):
        self.auto.bridge.source.return_value='zhiyan'
        self.auto.issue_guard.report_payload.return_value=dict(execution_details=dict(model_usage=[],total_tokens=123))
        self.auto.bridge.report_batches.side_effect=lambda data:[data]
        self.auto.remote_ticket.side_effect=[self.row]*3
        self.check()
        update=self.auto.Client.return_value.call.call_args.args[2]
        self.assertEqual(update['execution_details'],dict(total_tokens=123))
        self.auto.bridge.acknowledge.assert_called_once()

    def test_phase_gap_scoped(self):
        path=self.b.root/'state.json'
        tr.atomic_json(path.with_name('zhiyan-snapshot.json'),dict(project='tracker:2',ticket_no='ABC-1',
            diagnostics=dict(phase_evidence_missing=['P1','private text']),payload=dict(harness_duration_minutes=3)))
        self.assertEqual(tr.phase_gap(path,2,'ABC-1'),'缺阶段证据，待裁决 实测下限 3 分钟 缺 P1 明细 0')
        self.assertEqual(tr.phase_gap(path,3,'ABC-1'),'缺阶段证据，待裁决')
