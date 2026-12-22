from contextlib import nullcontext
import hashlib,json,os,sqlite3,sys,tempfile,unittest
from datetime import datetime, timedelta, timezone
from urllib.error import URLError
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from uuid import uuid4
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import delivery_execution as delivery
from pilot import atomic_json,BridgeError
class DeliveryExecutionTest(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.root=Path(self.tmp.name);self.ticket=self.root/'tickets/design-TEST-1';self.ticket.mkdir(parents=True)
  self.stage={'taskId':'task','stage':'design','jiraKey':'TEST-1','inputDigest':'a'*64}
  self.c={'root':str(self.root),'ticketDirectory':str(self.ticket),'statePath':str(self.ticket/'state.json'),'stage':self.stage,'runId':'run'}
  self.state={'工单号':'TEST-1','状态':'completed','Phase状态':{'P1':{'状态':'completed'}}}
  atomic_json(self.ticket/'state.json',self.state);(self.ticket/'design.md').write_text('real artifact')
 def test_requirements_review_prepares_in_registered_analysis_harness(self):
  import harness_routing
  stage={**self.stage,'requirementsReview':True,'intent':'design-review','parentKey':'TEST-2','dispatchId':str(uuid4())}
  state=self.root/'工单'/'requirements-review-TEST-1'/stage['dispatchId']/'state.json'
  guard=SimpleNamespace(resolve=lambda key,role:{'status':'ready','target':{'父工单号':'TEST-2'}},state_path=lambda _:state)
  bridge=SimpleNamespace(cfg={'company_id':'company'},config_path=self.root/'config.json')
  packet={'runId':'run','lease':'lease','executionRoute':{}}
  with patch.object(delivery,'api_call',return_value={'stage':stage}),patch.object(harness_routing,'resolve_route',return_value={'root':str(self.root),'roles':['requirements-analysis','requirements-review']}) as route,patch.object(delivery,'load_module',return_value=guard) as load:
   prepared=delivery.prepare(bridge,packet,self.root/'outbound')
  self.assertEqual(route.call_args.args[-1],'analysis')
  self.assertEqual(load.call_args.args[-1],self.root/'.claude/skills/requirements-review/review.py')
  self.assertEqual(prepared['statePath'],str(state))
  self.assertIn('requirements-review/SKILL.md',delivery.prompt(prepared))

 def test_requirements_review_checks_every_approved_criterion_and_both_versions(self):
  raw=json.dumps({'items':[{'id':'R1','acceptance':['can resubmit']}]})
  self.c['requirementsBaseline']={'inputDigest':'b'*64,'documents':[{'path':'requirements.json','content':raw,'sha256':hashlib.sha256(raw.encode()).hexdigest()}]}
  self.stage['reviewWorkKeys']=['D-1']
  row={'requirementId':'R1','criterion':'can resubmit','designKey':'D-1','locator':'section 2','status':'已覆盖'}
  report={'analysisDigest':'b'*64,'designDigest':self.stage['inputDigest'],'workKeys':['D-1'],'rows':[row]}
  def validate(decision):
   atomic_json(self.ticket/'requirements-coverage.json',report)
   return delivery.validate_coverage(self.c,self.ticket,delivery.artifact_index(self.ticket),decision)
  self.assertRegex(validate('passed'),r'^[a-f0-9]{64}$')
  row.update(status='缺失',action='补充退回后重新提交步骤')
  with self.assertRaises(BridgeError):validate('passed')
  self.assertRegex(validate('rejected'),r'^[a-f0-9]{64}$')
  report['rows']=[]
  with self.assertRaises(BridgeError):validate('rejected')
  report.update(rows=[row],analysisDigest='stale')
  with self.assertRaises(BridgeError):validate('rejected')
 def test_native_readiness_points_to_authenticated_read_without_acknowledging(self):
  path=self.ticket/'delivery-question.json';atomic_json(path,{'text':'H1/H2 如何处理？'})
  digest=hashlib.sha256(path.read_bytes()).hexdigest()
  ctx=(Mock(),self.c,self.ticket)
  for start in (True,False):
   event={'session_id':'run','hook_event_name':'SessionStart' if start else 'PreToolUse','tool_name':'AskUserQuestion'}
   with patch.object(delivery,'api_call',return_value={'answer':'example-approval'}) as api:
    result=delivery.delivery_question_hook(event,start,ctx)['hookSpecificOutput']
    message=result.get('additionalContext') or result['permissionDecisionReason']
    self.assertIn('--read-answer',message)
    self.assertNotIn('example-approval',message)
    self.assertEqual([c.kwargs for c in api.call_args_list],[{'text':'H1/H2 如何处理？','digest':digest,'awaitReceipt':True}])
    self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(),digest)

 def test_native_new_question_is_registered_before_stop_but_readiness_is_not_a_decision(self):
  ctx=(Mock(),self.c,self.ticket)
  event={'session_id':'run','hook_event_name':'PreToolUse','tool_name':'AskUserQuestion',
         'tool_input':{'questions':[{'question':'准备好开始处理下一条确认问题了吗？','options':[{'label':'开始处理'},{'label':'暂不处理'}]}]}}
  with patch.object(delivery,'api_call',return_value={'answer':None}) as api:
   self.assertEqual(delivery.delivery_question_hook(event,context=ctx)['hookSpecificOutput']['permissionDecision'],'deny')
   api.assert_not_called()
   event['tool_input']['questions'][0]={'question':'请选择真实交付路径','options':[{'label':'A','description':'记录风险'},{'label':'B','description':'退回'}]}
   self.assertIn('已上报',delivery.delivery_question_hook(event,context=ctx)['hookSpecificOutput']['permissionDecisionReason'])
   api.assert_called_once();self.assertIn('B：退回',api.call_args.kwargs['text'])
   self.assertNotIn('received',api.call_args.kwargs)
   self.assertEqual(delivery.delivery_question_hook({**event,'tool_name':'Bash'},context=ctx),{})
   api.reset_mock();delivery.delivery_question_hook({**event,'session_id':'foreign'},context=ctx);api.assert_not_called()
 def jira_start_fixture(self, statuses, transitions=None, post_error=None, parent='TEST-0'):
  self.stage['parentKey']='TEST-0'
  answers=iter(statuses)
  opener=Mock()
  calls=[]
  def respond(request, timeout):
   method=request.get_method()
   if request.full_url.endswith('/transitions'):
    calls.append((method, json.loads(request.data) if request.data else None))
    if method=='POST' and post_error:
     raise post_error
    payload={'transitions':transitions if transitions is not None else [
     {'id':'22','name':'开始处理','to':{'name':'处理中'}},
     {'id':'23','name':'作废','to':{'name':'已作废'}},
    ]}
   else:
    calls.append(('status',None))
    payload={'key':'TEST-1','fields':{'parent':{'key':parent},'status':{'name':next(answers)}}}
   response=Mock()
   response.read.return_value=json.dumps(payload).encode()
   return nullcontext(response)
  opener.open.side_effect=respond
  native=SimpleNamespace(credentials=lambda: ('https://jira.example.test','test-token'))
  for replacement in (
   patch.object(delivery,'load_module',return_value=native),
   patch.object(delivery.urllib.request,'build_opener',return_value=opener),
  ):
   replacement.start()
   self.addCleanup(replacement.stop)
  return calls

 def test_jira_start_reads_back_the_matching_work_transition(self):
  calls=self.jira_start_fixture(['待受理','待受理','处理中'])
  delivery.start_jira_work(self.c,lambda: calls.append(('renew',None)))
  self.assertEqual(calls,[('status',None),('GET',None),('status',None),('renew',None),
                          ('POST',{'transition':{'id':'22'}}),('status',None)])

 def test_jira_start_does_not_retransition_or_touch_a_different_parent(self):
  calls=self.jira_start_fixture(['处理中'])
  delivery.start_jira_work(self.c,Mock(side_effect=AssertionError('unexpected renewal')))
  self.assertEqual(calls,[('status',None)])
  with self.subTest('foreign parent'):
   calls=self.jira_start_fixture(['待受理'],parent='OTHER-1')
   with self.assertRaisesRegex(delivery.JiraStartError,'父工单'):
    delivery.start_jira_work(self.c,Mock())
   self.assertEqual(calls,[('status',None)])

 def test_jira_start_never_writes_without_a_matching_transition_or_live_run(self):
  calls=self.jira_start_fixture(['待受理','待受理'],transitions=[{'id':'9','name':'开始处理','to':{'name':'已完成'}}])
  with self.assertRaisesRegex(delivery.JiraStartError,'未找到唯一'):
   delivery.start_jira_work(self.c,Mock())
  self.assertNotIn('POST',[method for method,_ in calls])
  calls=self.jira_start_fixture(['待受理','待受理'])
  with self.assertRaisesRegex(BridgeError,'许可已失效'):
   delivery.start_jira_work(self.c,Mock(side_effect=BridgeError('许可已失效')))
  self.assertNotIn('POST',[method for method,_ in calls])

 def test_jira_start_reconciles_a_lost_post_response_without_repeating_it(self):
  calls=self.jira_start_fixture(['待受理','待受理','处理中'],post_error=URLError('lost reply'))
  delivery.start_jira_work(self.c,Mock())
  self.assertEqual([method for method,_ in calls].count('POST'),1)

 def test_jira_start_requires_readback_to_confirm_in_progress(self):
  self.jira_start_fixture(['待受理','待受理','待受理'])
  with self.assertRaisesRegex(delivery.JiraStartError,'未回读到'):
   delivery.start_jira_work(self.c,Mock())

 def test_stop_recovery_uses_the_matching_local_run_lease_and_windows_boot_time(self):
  run_id,lease=str(uuid4()),str(uuid4())
  folder=self.root/'outbound'/run_id
  folder.mkdir(parents=True)
  atomic_json(folder/'tree-stop-pending.json',{'runId':run_id,'reason':'managed_tree_not_verified'})
  old=1_700_000_000
  os.utime(folder/'tree-stop-pending.json',(old,old))
  atomic_json(folder/'delivery-context.json',{'runId':str(uuid4()),'lease':lease})
  bridge=SimpleNamespace(cfg={'database':self.root/'bridge.sqlite3','agent_id':'original-seat'},db=Mock())
  api=Mock()
  api.request.return_value={'executionStopVerified':True}
  with patch('platform_support.WINDOWS',True), patch('platform_support.powershell',return_value=SimpleNamespace(stdout='2026-11-20 13:00:00.000')), patch.object(delivery,'Bridge',return_value=bridge), patch.object(delivery,'identity',return_value={'seat_id':'original-seat'}), patch.object(delivery,'seat_api',return_value=api), patch('builtins.print'):
   with self.assertRaisesRegex(BridgeError,'停止待核验记录'):
    delivery.recover_stop([run_id])
   api.request.assert_not_called()
   atomic_json(folder/'delivery-context.json',{'runId':run_id,'lease':lease})
   delivery.recover_stop([run_id])
  method,path,body=api.request.call_args.args
  self.assertEqual((method,path),('POST',f'/agents/original-seat/dsp7-outbound-runs/{run_id}/stopped'))
  self.assertEqual(body['lease'],lease)
  self.assertEqual(body['treeProof']['bootedAt'],'2026-11-20T13:00:00+00:00')
 def test_watcher_submits_only_pending_stops_from_before_the_current_boot(self):
  run_ids=[str(uuid4()),str(uuid4())]
  booted=datetime.now(timezone.utc)-timedelta(minutes=1)
  markers=[]
  for run_id in run_ids:
   folder=self.root/'outbound'/run_id
   folder.mkdir(parents=True)
   marker=folder/'tree-stop-pending.json'
   atomic_json(marker,{'runId':run_id,'reason':'managed_tree_not_verified'})
   atomic_json(folder/'delivery-context.json',{'runId':run_id,'lease':str(uuid4())})
   markers.append(marker)
  before_boot=booted.timestamp()-10
  os.utime(markers[0],(before_boot,before_boot))
  bridge=SimpleNamespace(cfg={'database':self.root/'bridge.sqlite3','agent_id':'original-seat'})
  api=Mock()
  api.request.return_value={'executionStopVerified':True}
  with patch('platform_support.WINDOWS',True), patch.object(delivery,'windows_boot_time',return_value=booted), patch.object(delivery,'identity',return_value={'seat_id':'original-seat'}), patch.object(delivery,'seat_api',return_value=api):
   delivery.recover_pending_windows_stops(bridge)
   delivery.recover_pending_windows_stops(bridge)
  self.assertEqual(api.request.call_count,1)
  self.assertEqual(api.request.call_args.args[2]['treeProof']['runId'],run_ids[0])
  self.assertEqual(json.loads(markers[0].read_text())['state'],'verified')
  self.assertNotIn('state',json.loads(markers[1].read_text()))
 def test_watcher_can_verify_the_original_windows_supervisor_without_rebooting(self):
  run_id,lease,task_id=str(uuid4()),str(uuid4()),str(uuid4())
  folder=self.root/'outbound'/run_id
  folder.mkdir(parents=True)
  marker=folder/'tree-stop-pending.json'
  atomic_json(marker,{'runId':run_id,'reason':'managed_tree_not_verified'})
  atomic_json(folder/'delivery-context.json',{'runId':run_id,'lease':lease,'stage':{'taskId':task_id}})
  atomic_json(folder/'launch-attempt.json',{'runId':run_id,'state':'spawn_attempted'})
  session=self.root/'interactive'/'runs'/run_id/'session.json'
  session.parent.mkdir(parents=True)
  atomic_json(session,{'run_id':run_id,'task_id':task_id,'execution_kind':'delivery','supervisor_pid':1234,'wrapper_pid':1235,'pid':1236})
  db=sqlite3.connect(':memory:')
  self.addCleanup(db.close)
  db.execute('CREATE TABLE events (jira_key TEXT, kind TEXT, data TEXT, created_at TEXT)')
  started=datetime.now(timezone.utc)-timedelta(minutes=1)
  db.execute('INSERT INTO events VALUES (?, ?, ?, ?)',('_seat','outbound_worker_started',json.dumps({'run_id':run_id,'pid':1234}),started.isoformat()))
  db.execute('INSERT INTO events VALUES (?, ?, ?, ?)',('_seat','outbound_worker_started',json.dumps({'run_id':str(uuid4()),'pid':5678}),started.isoformat()))
  bridge=SimpleNamespace(cfg={'database':self.root/'bridge.sqlite3','agent_id':'original-seat'},db=db)
  api=Mock()
  api.request.return_value={'executionStopVerified':True}
  with patch('platform_support.WINDOWS',True), patch.object(delivery,'windows_boot_time',return_value=started), patch.object(delivery,'identity',return_value={'seat_id':'original-seat'}), patch.object(delivery,'seat_api',return_value=api), patch('process_tree.windows_process_exited',side_effect=[True]*5+[False]+[True]*6) as exited:
   delivery.recover_pending_windows_stops(bridge)
   api.request.assert_not_called()
   bridge._restart_stop_attempts.clear()
   delivery.recover_pending_windows_stops(bridge)
  self.assertEqual([c.args[0] for c in exited.call_args_list],[1234,1235,1236]*4)
  api.request.assert_called_once()
  self.assertEqual(api.request.call_args.args[2]['lease'],lease)
  proof=api.request.call_args.args[2]['treeProof']
  self.assertEqual((proof['isolation'],proof['runId'],proof['supervisorPid'],proof['wrapperPid'],proof['claudePid']),
                   ('windows-job-supervisor-exit',run_id,1234,1235,1236))
  self.assertEqual(json.loads(marker.read_text())['state'],'verified')
 def test_separate_review_delegation_does_not_claim_the_review_ticket_in_the_coding_run(self):
  c={**self.c,'role':'coding','workflow':'feature','environmentReference':'','upstream':[],'delegatedReviewKeys':['REV-2']}
  text=delivery.prompt(c)
  self.assertIn('REV-2',text);self.assertIn('不得初始化、流转、上传、计时或上报这些独立评审单',text)
  self.assertIn('保留当前工作单自身技术质量检查',text)
 def test_auto_repair_observes_only_the_pinned_environment_without_jira_credentials(self):
  build={'version':'build-2','environmentReference':'https://env.example/build','observationUrl':'https://env.example/version'}
  policy={'buildObservationUrl':build['observationUrl']}
  class Response:
   def __enter__(self):return self
   def __exit__(self,*args):pass
   def read(self,*args):return json.dumps({'version':'build-2','environmentReference':build['environmentReference']}).encode()
  opener=SimpleNamespace(open=lambda req,**kwargs:Response())
  with patch.object(delivery.urllib.request,'build_opener',return_value=opener):
   delivery.verify_build_observation(build,policy,build['environmentReference'])
   with self.assertRaisesRegex(BridgeError,'不一致'):delivery.verify_build_observation({**build,'version':'old'},policy,build['environmentReference'])
  with self.assertRaisesRegex(BridgeError,'授权不一致'):delivery.verify_build_observation({**build,'observationUrl':'https://evil.example'},policy,build['environmentReference'])
 def test_auto_repair_requires_uploaded_failure_records_and_exact_failed_case_identity(self):
  (self.ticket/'execution-records.md').write_text('| 用例ID | 结果 |\n|---|---|\n| C1 | Failed |\n| C2 | Passed |\n')
  atomic_json(self.ticket/'delivery-failures.json',{'defects':[{'caseId':'C1','module':'payments','kind':'product'}]})
  artifacts=[{'path':'delivery-failures.json','sha256':hashlib.sha256((self.ticket/'delivery-failures.json').read_bytes()).hexdigest(),'downloadUrl':'https://jira.example/secure/attachment/1/failures.json'}]
  c={**self.c,'automaticRepairPolicy':{'buildObservationUrl':'https://env.example/version'}}
  result=delivery.automatic_evidence(c,self.state,self.ticket,artifacts,{'failed':1})
  self.assertEqual(result['failureReport']['defects'][0]['caseId'],'C1')
  with self.assertRaisesRegex(BridgeError,'正式附件'):delivery.automatic_evidence(c,self.state,self.ticket,[],{'failed':1})
  atomic_json(self.ticket/'delivery-failures.json',{'defects':[{'caseId':'WRONG'}]})
  artifacts[0]['sha256']=hashlib.sha256((self.ticket/'delivery-failures.json').read_bytes()).hexdigest()
  with self.assertRaisesRegex(BridgeError,'逐条对应'):delivery.automatic_evidence(c,self.state,self.ticket,artifacts,{'failed':1})
 def test_auto_repair_requires_a_new_observed_build_and_matching_retest_version(self):
  build={'version':'build-2','environmentReference':'https://env.example/build','observationUrl':'https://env.example/version'}
  atomic_json(self.ticket/'delivery-build.json',build)
  artifacts=[{'path':'delivery-build.json','sha256':hashlib.sha256((self.ticket/'delivery-build.json').read_bytes()).hexdigest(),'downloadUrl':'https://jira.example/secure/attachment/2/build.json'}]
  c={**self.c,'stage':{**self.stage,'intent':'bugfix','automaticRepairGenerated':True,'repairFailure':{'receipt':{'testResults':{'testedVersion':'build-1'}}}},'automaticRepairPolicy':{'buildObservationUrl':build['observationUrl']},'environmentReference':build['environmentReference']}
  with patch.object(delivery,'verify_build_observation') as observe:
   result=delivery.automatic_evidence(c,self.state,self.ticket,artifacts,None)
   self.assertEqual(result['build']['version'],'build-2');observe.assert_called_once()
   c['stage']['intent']='retest';c['stage']['expectedBuild']=build
   with self.assertRaisesRegex(BridgeError,'实际修复构建'):delivery.automatic_evidence(c,self.state,self.ticket,[],{'failed':0,'testedVersion':'build-1'})
   delivery.automatic_evidence(c,self.state,self.ticket,[],{'failed':0,'testedVersion':'build-2'})
 def test_reused_coding_task_collects_build_without_switching_to_bugfix_identity(self):
  build={'version':'build-2','environmentReference':'https://env.example/build','observationUrl':'https://env.example/version'}
  atomic_json(self.ticket/'delivery-build.json',build)
  artifacts=[{'path':'delivery-build.json','sha256':hashlib.sha256((self.ticket/'delivery-build.json').read_bytes()).hexdigest(),'downloadUrl':'https://jira.example/secure/attachment/2/build.json'}]
  stage={**self.stage,'stage':'coding','repairReused':True,'repairFailure':{'receipt':{'testResults':{'testedVersion':'build-1'}}}}
  c={**self.c,'stage':stage,'automaticRepairPolicy':{'buildObservationUrl':build['observationUrl']},'environmentReference':build['environmentReference']}
  with patch.object(delivery,'verify_build_observation'):
   result=delivery.automatic_evidence(c,self.state,self.ticket,artifacts,None)
  self.assertEqual(result['build']['version'],'build-2');self.assertNotIn('intent',stage)
 def test_reused_work_keeps_its_native_workflow_and_ticket_binding(self):
  import harness_routing
  bridge=SimpleNamespace(cfg={'company_id':'company'},config_path=self.root/'config.json')
  guard=SimpleNamespace(resolve=lambda *a:{'status':'ready','target':{'父工单号':None}})
  packet={'runId':'run','lease':'lease','executionRoute':{}}
  for kind,workflow in [('coding','feature'),('functional-test','execution')]:
   stage={**self.stage,'stage':kind,'taskId':kind,'repairReused':True}
   with patch.object(delivery,'api_call',return_value={'stage':stage}),patch.object(harness_routing,'resolve_route',return_value={'root':str(self.root)}),patch.object(delivery,'load_module',return_value=guard):
    prepared=delivery.prepare(bridge,packet,self.root/'outbound')
   self.assertEqual(prepared['workflow'],workflow);self.assertNotIn('intent',prepared['stage'])
 def test_human_review_node_is_never_executed_by_a_device(self):
  bridge=SimpleNamespace(cfg={'company_id':'company'},config_path=self.root/'config.json')
  with patch.object(delivery,'api_call',return_value={'stage':{**self.stage,'executionMode':'human'}}):
   with self.assertRaisesRegex(BridgeError,'不能由席位执行通道代办'):
    delivery.prepare(bridge,{'runId':'run','lease':'lease','executionRoute':{}},self.root)
 def test_design_rework_hook_accepts_only_the_current_run_and_pinned_design(self):
  path=self.ticket/'delivery-design-rework.json'
  self.c['designReworkTargets']=[{'designTaskId':'design','designDigest':'d'*64}]
  data={'runId':'old','designTaskId':'design','designDigest':'d'*64,'note':'补齐异常回滚'}
  atomic_json(path,data)
  with patch.object(delivery,'api_call') as api:
   self.assertFalse(delivery.submit_design_rework(None,self.c))
   api.assert_not_called()
  atomic_json(path,{**data,'runId':'run','designDigest':'e'*64})
  self.assertEqual(delivery.stop_hook(context=(None,self.c,self.ticket))['decision'],'block')
  atomic_json(path,{**data,'runId':'run'})
  with patch.object(delivery,'api_call',return_value={'received':True}) as api, patch.object(delivery,'collect_receipt') as collect:
   self.assertEqual(delivery.stop_hook(context=(None,self.c,self.ticket)),{})
   collect.assert_not_called()
   api.assert_called_once_with(None,self.c,'design-rework',request={
    'designTaskId':'design','designDigest':'d'*64,'inputDigest':'a'*64,'note':'补齐异常回滚',
   })
  self.assertNotIn('delivery-design-rework.json',[row['path'] for row in delivery.artifact_index(self.ticket)])

 def test_rework_prompt_contains_human_feedback_and_forbids_reusing_completed_evidence(self):
  c={**self.c,'role':'design','workflow':'design-doc','environmentReference':'','upstream':[],'stage':{**self.stage,'reworkHistory':[{'round':1,'rejection':{'note':'补充异常处理设计'}}]}}
  text=delivery.prompt(c)
  self.assertIn('补充异常处理设计',text);self.assertIn('原生恢复／重开流程',text);self.assertIn('不得直接复用 completed',text)
 def test_rework_cannot_relabel_old_completed_native_state(self):
  self.c['stage']['reworkHistory']=[{'previous':{'receipt':{'stateDigest':hashlib.sha256((self.ticket/'state.json').read_bytes()).hexdigest()}}}]
  with patch.object(delivery.subprocess,'run') as run:
   self.assertIsNone(delivery.collect_receipt(None,self.c));run.assert_not_called()
 def test_rework_state_change_alone_does_not_prove_material_changes(self):
  self.c['stage']['reworkHistory']=[{'previous':{'receipt':{'stateDigest':'0'*64,'artifacts':delivery.artifact_index(self.ticket)}}}]
  atomic_json(self.ticket/'metrics-source.json',{'source':'zhiyan','acknowledged_snapshot_id':'new'})
  with patch.object(delivery.subprocess,'run',return_value=SimpleNamespace(returncode=0)),patch.object(delivery,'tracker_receipt',return_value='42'):
   self.assertIsNone(delivery.collect_receipt(None,self.c))
 def test_adapter_exit_or_partial_state_is_not_delivery(self):
  self.state['状态']='in-progress';atomic_json(self.ticket/'state.json',self.state)
  self.assertIsNone(delivery.collect_receipt(None,self.c))
 def test_foreign_task_or_pending_confirmation_is_rejected_before_external_reads(self):
  for change in ({'工单号':'TEST-2'},{'Jira确认':{'当前':{'状态':'pending'}}}):
   atomic_json(self.ticket/'state.json',{**self.state,**change})
   with self.assertRaises(BridgeError):delivery.collect_receipt(None,self.c)
 def test_coding_completion_is_scoped_and_rejects_approval_fields(self):
  current={'状态':'已完成','完成评论':'comment 123（完成）','流转':'完成','核验时间':'2026-12-02','产物附件':'report.zip'}
  state={'类型':'feature','Jira确认':{'当前':current}}
  self.assertEqual(delivery.coding_completion_comment({'stage':'coding'},state),'123')
  self.assertIsNone(delivery.coding_completion_comment({'stage':'coding','intent':'code-review'},state))
  current['确认编号']='REQ-123'
  self.assertIsNone(delivery.coding_completion_comment({'stage':'coding'},state))
 def test_completion_archive_requires_nonempty_delivery_evidence_without_fixed_filename(self):
  import io,zipfile
  for files,expected in [({},False),({'state.json':b'{}'},False),({'review-report.md':b''},False),
                         ({'review-report.md':b'passed','state.lock':b''},True)]:
   with self.subTest(files=files):
    buffer=io.BytesIO()
    with zipfile.ZipFile(buffer,'w') as archive:
     for name,value in files.items():
      (self.ticket/name).write_bytes(value)
      archive.writestr(self.ticket.name+'/'+name,value)
    for artifacts in (None,delivery.artifact_index(self.ticket)):
     self.assertEqual(delivery.matches_completion_archive(buffer.getvalue(),self.ticket,artifacts),expected)
    self.assertFalse(delivery.matches_completion_archive(buffer.getvalue(),self.ticket,[]))
 def test_completion_archive_matches_report_and_rejects_stale_or_foreign_members(self):
  import io,zipfile
  (self.ticket/'completion-report.md').write_bytes(b'report')
  artifacts=delivery.artifact_index(self.ticket)
  for name,value,expected in [('completion-report.md',b'report',True),('completion-report.md',b'stale',False),('../outside.md',b'report',False)]:
   buffer=io.BytesIO()
   with zipfile.ZipFile(buffer,'w') as archive:archive.writestr(self.ticket.name+'/'+name,value)
   self.assertEqual(delivery.matches_completion_archive(buffer.getvalue(),self.ticket,artifacts),expected)
 def test_technical_failure_reports_observation_without_creating_human_question(self):
  error='仍有待确认的正式 Jira 门禁'
  with patch.object(delivery,'collect_receipt',side_effect=BridgeError(error)),patch.object(delivery,'api_call') as api:
   result=delivery.stop_hook(timeout=1,context=(None,self.c,self.root))
  self.assertEqual(result['decision'],'block')
  self.assertEqual(api.call_args.kwargs['observation'],{'waiting':False,'message':error})
  self.assertFalse((self.ticket/'delivery-question.json').exists())
 def test_failed_native_identity_is_never_reported_as_completed(self):
  with patch.object(delivery.subprocess,'run',return_value=SimpleNamespace(returncode=1)),self.assertRaises(BridgeError):delivery.collect_receipt(None,self.c)
 def test_only_matching_jira_attachment_freezes_the_receipt(self):
  content=(self.ticket/'design.md').read_bytes()
  class Response:
   def __init__(self,data):self.data=data
   def __enter__(self):return self
   def __exit__(self,*args):pass
   def read(self,*args):return self.data
  guard=SimpleNamespace(credentials=lambda:('https://jira.example','secret'),NoRedirect=object)
  for match in (False,True):
   data=json.dumps({'fields':{'attachment':[{'content':'https://jira.example/secure/attachment/1/design.md','size':len(content)}]}}).encode()
   opener=SimpleNamespace(open=lambda req,**kw:Response(data if '/rest/api' in req.full_url else content if match else b'other artifact'))
   with patch.object(delivery.subprocess,'run',return_value=SimpleNamespace(returncode=0)),patch.object(delivery,'tracker_receipt',return_value='receipt-42'),patch.object(delivery,'load_module',return_value=guard),patch.object(delivery.urllib.request,'build_opener',return_value=opener):
    if match:
     r=delivery.collect_receipt(None,self.c);self.assertEqual(r['runId'],'run');self.assertEqual(r['trackerReceiptId'],'receipt-42');self.assertEqual(next(a for a in r['artifacts'] if a['path']=='design.md')['downloadUrl'],'https://jira.example/secure/attachment/1/design.md');self.assertTrue(any(a['sha256']==hashlib.sha256(content).hexdigest() for a in r['artifacts']))
    else:
     with self.assertRaises(BridgeError):delivery.collect_receipt(None,self.c)
 def test_symlinks_are_not_delivery_artifacts(self):
  outside=self.root/'secret.md';outside.write_text('secret');(self.ticket/'leak.md').symlink_to(outside)
  self.assertNotIn('leak.md',[a['path'] for a in delivery.artifact_index(self.ticket)])
 def test_retry_uses_registered_native_reporter_only_for_matching_pending_ticket(self):
  script=self.root/'harness/scripts/zhiyan_auto.py'
  script.parent.mkdir(parents=True);script.touch()
  self.state['知言自动上报']={'状态':'pending'}
  atomic_json(self.ticket/'state.json',self.state)
  with patch.object(delivery.subprocess,'run') as run:
   atomic_json(self.ticket/'delivery-question.json',{'text':'Scope?'})
   delivery.retry_pending_native_report(self.c);run.assert_not_called()
   atomic_json(self.ticket/'delivery-question.json',{'text':delivery.RECEIPT_CHECK_QUESTION})
   delivery.retry_pending_native_report(self.c)
   self.assertEqual(run.call_args.args[0][-3:],['report','--state',self.c['statePath']])
   self.assertEqual(run.call_args.kwargs['env']['HARNESS_SESSION_ID'],'run')
   self.state['知言自动上报']={'状态':'acknowledged'}
   atomic_json(self.ticket/'state.json',self.state)
   delivery.retry_pending_native_report(self.c)
   self.assertEqual(run.call_count,1)

 def test_delivery_without_frozen_server_ack_never_exits(self):
  with patch.object(delivery,'context_from_env',return_value=(None,self.c,self.root)),patch.object(delivery,'collect_receipt',return_value={'runId':'run'}),patch.object(delivery,'api_call',side_effect=BridgeError('network')):
   with self.assertRaises(BridgeError):delivery.stop_hook(timeout=1)
  self.assertFalse((self.root/'delivery-completion.json').exists())
 def test_questions_are_version_bound_and_reply_does_not_write_a_native_approval(self):
  atomic_json(self.ticket/'delivery-question.json',{'text':'Scope?'})
  with patch.object(delivery,'context_from_env',return_value=(None,self.c,self.root)),patch.object(delivery,'collect_receipt',return_value=None),patch.object(delivery,'api_call',return_value={'answer':'Use design A'}) as api:
   result=delivery.stop_hook(timeout=1);self.assertIn('Use design A',result['reason']);self.assertEqual(api.call_args.kwargs['digest'],hashlib.sha256((self.ticket/'delivery-question.json').read_bytes()).hexdigest())
  self.assertNotIn('Jira确认',json.loads((self.ticket/'state.json').read_text()))
 def test_synchronous_stop_does_not_redeliver_a_received_answer(self):
  atomic_json(self.ticket/'delivery-question.json',{'text':'Scope?'})
  with patch.object(delivery,'context_from_env',return_value=(None,self.c,self.root)),patch.object(delivery,'collect_receipt',return_value=None),patch.object(delivery,'api_call',return_value={'answer':'A'}) as api:
   self.assertIn('真实人工答复：A',delivery.stop_hook(timeout=1)['reason'])
   self.assertEqual(delivery.stop_hook(timeout=1),{})
   self.assertEqual(api.call_count,2)
   self.assertTrue(api.call_args_list[0].kwargs['awaitReceipt'])
   self.assertTrue(api.call_args_list[1].kwargs['received'])
 def test_late_answer_wakes_and_only_the_authenticated_read_acknowledges(self):
  from interactive import with_wait_hook
  question=self.ticket/'delivery-question.json'
  atomic_json(question,{'text':'选 A 或 B？'})
  context=(None,self.c,self.root)
  with patch.dict(os.environ,{'DSP7_EXECUTION_KIND':'delivery'}):
   with_wait_hook([],self.root,30)
  hooks=json.loads((self.root/'session-settings.json').read_text())['hooks']
  self.assertTrue(any(h.get('asyncRewake') for entry in hooks['Stop'] for h in entry['hooks']))
  self.assertTrue(any(e.get('matcher')=='AskUserQuestion' and e['hooks'][0]['command'].endswith('--route-question') for e in hooks['PreToolUse']))
  self.assertTrue(any(e['hooks'][0]['command'].endswith('--resume-question') for e in hooks['SessionStart']))
  self.assertEqual(hooks['Notification'][-1]['matcher'],'idle_prompt')
  with patch.object(delivery,'collect_receipt',return_value=None):
   self.assertEqual(delivery.stop_hook(context=context),{})
  marker=self.root/'wait.json'
  wait=json.loads(marker.read_text());wait['waitingSince']-=7200;atomic_json(marker,wait)
  with patch.object(delivery,'context_from_env',return_value=context),patch.object(delivery.time,'sleep'),patch.object(delivery,'api_call',side_effect=[BridgeError('offline'),{}, {'answer':'选择 A'}, {'answer':'选择 A'}, {'answer':'选择 A'}, {'answer':'选择 A'}]) as api:
   notice=delivery.native_rewake(False)['reason']
   self.assertIn('--read-answer',notice)
   self.assertNotIn('选择 A',notice)
   self.assertEqual(json.loads(marker.read_text())['status'],'waiting_confirmation')
   self.assertEqual(delivery.native_rewake(False),{})
   self.assertIn('--read-answer',delivery.native_rewake(True)['reason'])
   self.assertEqual(delivery.native_rewake(True),{})
   self.assertTrue(all(c.kwargs.get('awaitReceipt') for c in api.call_args_list))
   self.assertEqual(delivery.read_delivery_answer()['answer'],'选择 A')
   self.assertEqual(delivery.native_rewake(True),{})
   self.assertEqual(api.call_count,6)
   self.assertTrue(api.call_args.kwargs['received'])
  self.assertEqual(json.loads(marker.read_text())['status'],'resuming')

 def test_authenticated_read_does_not_acknowledge_a_replaced_question(self):
  question=self.ticket/'delivery-question.json'
  atomic_json(question,{'text':'original'})
  def changed(*args,**kwargs):
   atomic_json(question,{'text':'new question'})
   return {'answer':'obsolete'}
  with patch.object(delivery,'api_call',side_effect=changed) as api:
   with self.assertRaisesRegex(BridgeError,'question changed'):
    delivery.read_delivery_answer((None,self.c,self.root))
   api.assert_called_once()
   self.assertTrue(api.call_args.kwargs['awaitReceipt'])
 def test_rewake_drops_answer_after_question_file_changes(self):
  question=self.ticket/'delivery-question.json'
  atomic_json(question,{'text':'original'})
  context=(None,self.c,self.root)
  with patch.object(delivery,'collect_receipt',return_value=None):
   delivery.stop_hook(context=context)
  def changed(*args,**kwargs):
   atomic_json(question,{'text':'new question'})
   return {'answer':'obsolete'}
  with patch.object(delivery,'context_from_env',return_value=context),patch.object(delivery,'api_call',side_effect=changed) as api:
   self.assertEqual(delivery.native_rewake(True),{})
   self.assertEqual(delivery.native_rewake(True),{})
   self.assertEqual(api.call_count,1)

 def test_qa_prepare_needs_harness_and_environment_but_no_business_repository(self):
  import harness_routing
  bridge=SimpleNamespace(cfg={'company_id':'company'},config_path=self.root/'config.json')
  packet={'runId':'run','lease':'lease','executionRoute':{}}
  guard=SimpleNamespace(resolve=lambda *a:{'status':'ready','target':{'父工单号':'TEST-100'}})
  for stage in ('test-cases','functional-test'):
   task={**self.stage,'stage':stage,'parentKey':'TEST-100','taskId':stage}
   with patch.object(delivery,'api_call',return_value={'stage':task,'environmentReference':'https://test.example/build-42','upstream':[]}),patch.object(harness_routing,'resolve_route',return_value={'root':str(self.root)}),patch.object(delivery,'load_module',return_value=guard):
    result=delivery.prepare(bridge,packet,self.root/'outbound')
    self.assertEqual(result['root'],str(self.root))
    self.assertIn('https://test.example/build-42',delivery.prompt(result))
    self.assertNotIn('project_repositories',bridge.cfg)

 def test_prepare_binds_native_history_and_rejects_a_different_parent(self):
  import harness_routing
  self.stage['parentKey']='TEST-100'
  bridge=SimpleNamespace(cfg={'company_id':'company'},config_path=self.root/'config.json')
  packet={'runId':'run','lease':'lease','executionRoute':{}}
  guard=SimpleNamespace(resolve=lambda *a:{'status':'ready','target':{'父工单号':'TEST-100'}})
  def prepare():return delivery.prepare(bridge,packet,self.root/'outbound')
  with patch.object(delivery,'api_call',return_value={'stage':self.stage}),patch.object(harness_routing,'resolve_route',return_value={'root':str(self.root)}),patch.object(delivery,'load_module',return_value=guard):
   with self.assertRaises(BridgeError):prepare() # unowned historical completed state
   atomic_json(self.ticket/'state.json',{**self.state,'状态':'in-progress'})
   prepare()
   atomic_json(self.ticket/'state.json',self.state)
   self.assertEqual(prepare()['stage']['taskId'],'task') # same-task recovery after ACK loss
   guard.resolve=lambda *a:{'status':'ready','target':{'父工单号':'OTHER-1'}}
   with self.assertRaises(BridgeError):prepare()
 def test_preflight_reads_project_jira_env_without_leaking_or_overwriting_other_settings(self):
  import os
  settings=self.root/'.claude/settings.local.json';atomic_json(settings,{'env':{'JIRA_BASE_URL':'https://jira.example','JIRA_PAT_TOKEN':'private','ANTHROPIC_API_KEY':'not-for-preflight'}})
  with patch.dict(os.environ,{'JIRA_PAT_TOKEN':'prior'},clear=True):
   with delivery.domain_jira_environment(self.root):
    self.assertEqual(os.environ['JIRA_PAT_TOKEN'],'private');self.assertNotIn('ANTHROPIC_API_KEY',os.environ)
   self.assertEqual(os.environ['JIRA_PAT_TOKEN'],'prior');self.assertNotIn('JIRA_BASE_URL',os.environ)
 def test_formal_confirmation_is_read_back_without_mutating_native_files(self):
  reply={'评论ID':'42','原文':'批准 #REQ-1','评论时间':'2026-10-30T00:00:00+00:00','评论人':{'账号':'reviewer'}}
  state={**self.state,'Jira确认':{'当前':{'状态':'approved','回复':reply}}}
  before=json.dumps(state,sort_keys=True)
  class Response:
   def __init__(self,payload):self.payload=payload
   def __enter__(self):return self
   def __exit__(self,*args):pass
   def read(self,*args):return json.dumps(self.payload).encode()
  def resolve(path,probe,comments):
   self.assertNotEqual(path,self.ticket/'state.json')
   self.assertEqual(probe['Jira确认']['当前']['状态'],'pending')
   path.write_text('temporary native state write')
   return comments[0]['decision'],{'回复':comments[0]['reply']}
  native=SimpleNamespace(resolve_confirmation=resolve)
  for change in ({}, {'原文':'批准 #REQ-1 修改后'}, {'评论ID':'43'}, {'评论人':{'账号':'other'}}):
   payload={'startAt':0,'total':1,'comments':[{'decision':'approved','reply':{**reply,**change}}]}
   opener=SimpleNamespace(open=lambda *a,**k:Response(payload))
   with patch.object(delivery,'load_module',return_value=native):
    if change:
     with self.assertRaises(BridgeError):delivery.verify_jira_confirmation(self.root,'TEST-1',state,'https://jira.example','private',opener)
    else:delivery.verify_jira_confirmation(self.root,'TEST-1',state,'https://jira.example','private',opener)
   self.assertEqual(json.dumps(state,sort_keys=True),before)
   self.assertEqual(json.loads((self.ticket/'state.json').read_text()),self.state)
 def test_formal_confirmation_rejects_incomplete_or_deleted_replies(self):
  reply={'评论ID':'42','原文':'批准','评论时间':'now','评论人':{'账号':'reviewer'}}
  state={'Jira确认':{'当前':{'状态':'approved','回复':reply}}}
  class Response:
   def __init__(self,payload):self.payload=payload
   def __enter__(self):return self
   def __exit__(self,*args):pass
   def read(self,*args):return json.dumps(self.payload).encode()
  native=SimpleNamespace(resolve_confirmation=lambda *a:('pending',None))
  for payload in ({'startAt':0,'total':1,'comments':[]},{'startAt':0,'total':0,'comments':[]},{'startAt':0,'total':1001,'comments':[]}):
   with patch.object(delivery,'load_module',return_value=native),self.assertRaises(BridgeError):
    delivery.verify_jira_confirmation(self.root,'TEST-1',state,'https://jira.example','private',SimpleNamespace(open=lambda *a,**k:Response(payload)))
 def test_dependent_run_rechecks_pinned_formal_material_and_rejects_changes(self):
  from unittest.mock import Mock
  data=b'approved design'
  artifact={'path':'design.md','sha256':hashlib.sha256(data).hexdigest(),'downloadUrl':'https://jira.example/secure/attachment/1/design.md'}
  receipt={'jiraReference':'https://jira.example/browse/TEST-1','jiraKey':'TEST-1','artifacts':[artifact]}
  class Response:
   def __init__(self,content):self.content=content
   def __enter__(self):return self
   def __exit__(self,*args):pass
   def read(self,*args):return self.content
  guard=SimpleNamespace(credentials=lambda:('https://jira.example','private'),NoRedirect=object)
  for content in (data,b'changed',b''):
   opener=SimpleNamespace(open=Mock(return_value=Response(content)))
   with patch.object(delivery.urllib.request,'build_opener',return_value=opener):
    if content==data:delivery.verify_upstream_artifacts([{'receipt':receipt}],guard)
    else:
     with self.assertRaises(BridgeError):delivery.verify_upstream_artifacts([{'receipt':receipt}],guard)
   self.assertEqual(opener.open.call_args.args[0].full_url,artifact['downloadUrl'])
  for change in ({'downloadUrl':'https://foreign.example/secure/attachment/1/design.md'},{'downloadUrl':'https://jira.example/secure/attachment/1/design.md?token=private'},{'downloadUrl':None}):
   opener=SimpleNamespace(open=Mock())
   invalid={**receipt,'artifacts':[{**artifact,**change}]}
   with patch.object(delivery.urllib.request,'build_opener',return_value=opener),self.assertRaises(BridgeError):
    delivery.verify_upstream_artifacts([{'receipt':invalid}],guard)
   opener.open.assert_not_called()
 def test_downloads_prior_jira_attachments_to_generated_local_paths(self):
  from unittest.mock import Mock
  data=b'historical deliverable'
  artifact={'path':'../../escape.zip','sha256':hashlib.sha256(data).hexdigest(),'downloadUrl':'https://jira.example/secure/attachment/1/result.zip'}
  source={'jiraKey':'TEST-1','priorCompletion':{'source':'jira','reviewReference':'https://jira.example/browse/TEST-1','jiraEvidence':{'artifacts':[artifact],'comments':[]}}}
  class Response:
   def __enter__(self):return self
   def __exit__(self,*args):pass
   def read(self,*args):return data
  guard=SimpleNamespace(credentials=lambda:('https://jira.example','private'),NoRedirect=object)
  with patch.object(delivery.urllib.request,'build_opener',return_value=SimpleNamespace(open=Mock(return_value=Response()))):
   delivery.verify_upstream_artifacts([source],guard,self.root)
  local=Path(artifact['localPath'])
  self.assertTrue(local.is_relative_to((self.root/'jira-upstream/TEST-1').resolve()))
  self.assertEqual(local.read_bytes(),data)
  artifact['sha256']='0'*64
  with patch.object(delivery.urllib.request,'build_opener',return_value=SimpleNamespace(open=Mock(return_value=Response()))),self.assertRaises(BridgeError):
   delivery.verify_upstream_artifacts([source],guard,self.root)
 def test_test_summary_requires_native_counts_version_and_matching_case_records(self):
  records=self.ticket/'execution-records.md'
  records.write_text('| 用例ID | 结果 |\n|---|---|\n| TC-1 | Passed |\n| TC-2 | Failed |\n')
  state={'证据':{'用例总数':2,'通过数':1,'失败数':1,'阻塞数':0,'跳过数':0},'环境信息':{'被测版本':'build-123'}}
  artifacts=delivery.artifact_index(self.ticket)
  result=delivery.collect_test_results(state,self.ticket,artifacts)
  self.assertEqual(result['failed'],1);self.assertEqual(result['testedVersion'],'build-123')
  for change in ({'证据':{**state['证据'],'通过数':2,'失败数':0}},{'环境信息':{'被测版本':''}},{'证据':{**state['证据'],'失败数':None}}):
   with self.assertRaises(BridgeError):delivery.collect_test_results({**state,**change},self.ticket,artifacts)
  records.write_text('| 用例ID | 结果 |\n|---|---|\n| TC-1 | Passed |\n| TC-1 | Failed |\n')
  with self.assertRaises(BridgeError):delivery.collect_test_results(state,self.ticket,delivery.artifact_index(self.ticket))
  with self.assertRaises(BridgeError):delivery.collect_test_results(state,self.ticket,artifacts)
 def test_repair_launch_uses_native_bugfix_and_independent_review_identities(self):
  import harness_routing
  bridge=SimpleNamespace(cfg={'company_id':'company'},config_path=self.root/'config.json')
  guard=SimpleNamespace(resolve=lambda *a:{'status':'ready','target':{'父工单号':None}})
  packet={'runId':'run','lease':'lease','executionRoute':{}}
  for intent,role,prefix in (('bugfix','coding','bugfix'),('code-review','code-review','review'),('design-review','design-review','design-review'),('test-case-review','test-case-review','testcase-review')):
   stage={**self.stage,'stage':'coding','intent':intent,'taskId':intent}
   with patch.object(delivery,'api_call',return_value={'stage':stage}),patch.object(harness_routing,'resolve_route',return_value={'root':str(self.root)}),patch.object(delivery,'load_module',return_value=guard):
    prepared=delivery.prepare(bridge,packet,self.root/'outbound')
   self.assertEqual(prepared['role'],role)
   self.assertEqual(Path(prepared['ticketDirectory']).name,prefix+'-TEST-1')
   self.assertEqual(json.loads((self.root/'tickets/.platform-delivery-bindings'/(intent+'.json')).read_text())['intent'],intent)
 def test_independent_review_requires_native_passed_version_and_formal_completion(self):
  self.c['stage']={**self.stage,'stage':'coding','intent':'code-review'}
  content=(self.ticket/'design.md').read_bytes()
  class Response:
   def __init__(self,data):self.data=data
   def __enter__(self):return self
   def __exit__(self,*args):pass
   def read(self,*args):return self.data
  data=json.dumps({'fields':{'attachment':[{'content':'https://jira.example/secure/attachment/1/design.md','size':len(content)}]}}).encode()
  opener=SimpleNamespace(open=lambda req,**kw:Response(data if '/rest/api' in req.full_url else content))
  guard=SimpleNamespace(credentials=lambda:('https://jira.example','secret'),NoRedirect=object)
  good={**self.state,'评审结果':'passed','交付状态':'completed','完成状态已核验':True,'被审版本':{'sha':'a'*40},'报告路径':'design.md'}
  with patch.object(delivery.subprocess,'run',return_value=SimpleNamespace(returncode=0)),patch.object(delivery,'tracker_receipt',return_value='42'),patch.object(delivery,'load_module',return_value=guard),patch.object(delivery.urllib.request,'build_opener',return_value=opener):
   for change in ({'评审结果':'failed'},{'完成状态已核验':False},{'被审版本':{}},{'报告路径':'missing.md'}):
    atomic_json(self.ticket/'state.json',{**good,**change})
    with self.assertRaises(BridgeError):delivery.collect_receipt(None,self.c)
   atomic_json(self.ticket/'state.json',good)
   result=delivery.collect_receipt(None,self.c)
   self.assertEqual(result['codeReview']['decision'],'passed')
   self.assertEqual(result['codeReview']['sourceSha256'],hashlib.sha256(content).hexdigest())
   for intent,stage in (('design-review','design'),('test-case-review','test-cases')):
    self.c['stage']={**self.stage,'stage':stage,'intent':intent}
    atomic_json(self.ticket/'state.json',{**good,'被审版本':{'inputDigest':self.stage['inputDigest'],'workKeys':self.stage.get('reviewWorkKeys')}})
    result=delivery.collect_receipt(None,self.c)
    self.assertNotIn('codeReview',result);self.assertEqual(result['domainReview']['decision'],'passed')
 def test_zhiyan_receipt_requires_current_ack_scope_generation_and_metrics(self):
  state={**self.state,'类型':'design-review','_paperclip_state_path':str(self.ticket/'state.json')}
  remote={'project_id':7,'metrics_generation':2,'harness_duration_minutes':12}
  meta={'source':'zhiyan','project':'tracker:7','ticket_no':'TEST-1','metrics_generation':2,'acknowledged_snapshot_id':'current'}
  snapshot={**meta,'snapshot_id':'current','payload':{'harness_duration_minutes':12}}
  atomic_json(self.ticket/'metrics-source.json',meta);atomic_json(self.ticket/'zhiyan-snapshot.json',snapshot)
  delivery.verify_zhiyan_readback(self.root,state,remote)
  for change in ({'metrics_generation':3},{'project_id':8},{'harness_duration_minutes':11}):
   with self.assertRaises(BridgeError):delivery.verify_zhiyan_readback(self.root,state,{**remote,**change})
  for change in ({'acknowledged_snapshot_id':'old'},{'pending_snapshot_id':'next'},{'reset_pending':True}):
   atomic_json(self.ticket/'metrics-source.json',{**meta,**change})
   with self.assertRaises(BridgeError):delivery.verify_zhiyan_readback(self.root,state,remote)
  atomic_json(self.ticket/'metrics-source.json',meta)
  (self.ticket/'zhiyan-snapshot.json').unlink()
  with self.assertRaisesRegex(BridgeError,'缺少知言统计快照'):delivery.verify_zhiyan_readback(self.root,state,remote)
 def test_native_layout_and_existing_legacy_binding_are_respected(self):
  import harness_routing
  self.stage['parentKey']='TEST-100'
  state=self.root/'工单/design-TEST-1/state.json'
  atomic_json(state,self.state)
  expected={'companyId':'company','taskId':'task','stage':'design','jiraKey':'TEST-1','parentKey':'TEST-100'}
  atomic_json(self.root/'tickets/.platform-delivery-bindings/task.json',expected)
  guard=SimpleNamespace(resolve=lambda *a:{'status':'ready','target':{'父工单号':'TEST-100'}},execution_state_path=lambda *a:state)
  bridge=SimpleNamespace(cfg={'company_id':'company'},config_path=self.root/'config.json')
  with patch.object(delivery,'api_call',return_value={'stage':self.stage}),patch.object(harness_routing,'resolve_route',return_value={'root':str(self.root)}),patch.object(delivery,'load_module',return_value=guard):
   result=delivery.prepare(bridge,{'runId':'run','lease':'lease','executionRoute':{}},self.root/'outbound')
   self.assertEqual(result['statePath'],str(state))
   self.assertEqual(json.loads((self.root/'工单/.platform-delivery-bindings/task.json').read_text()),expected)
 def test_identity_refresh_tolerates_legacy_timestamp_only_and_rejects_business_edits(self):
  for change in ({'工单身份':{'校验时间':'now'}},{'状态':'in-progress'}):
   atomic_json(self.ticket/'state.json',self.state)
   def verify(*a,**k):
    atomic_json(self.ticket/'state.json',{**self.state,**change});return SimpleNamespace(returncode=0)
   with patch.object(delivery.subprocess,'run',side_effect=verify),patch.object(delivery,'tracker_receipt',side_effect=BridgeError('reached external read')):
    with self.assertRaisesRegex(BridgeError,'reached external read' if '工单身份' in change else '业务状态变化'):delivery.collect_receipt(None,self.c)
if __name__=='__main__':unittest.main()
