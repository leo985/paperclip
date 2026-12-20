"""Reconcile completed, enrolled work against its original Tracker project."""
from __future__ import annotations
import datetime as dt
import json
import inspect
import re
import subprocess
import sys
import time
from pathlib import Path

from pilot import Bridge, BridgeError, atomic_json, read_json

_worker = None
_next_scan = 0


def schedule(b):
    global _worker, _next_scan
    if b.seat_kind != 'development' or time.monotonic() < _next_scan:
        return
    if _worker is not None:
        if _worker.poll() is None:
            if time.monotonic() >= _worker.deadline:
                _worker.terminate()
            return
        _worker = None
    _next_scan = time.monotonic() + 60
    if not b.db.execute("SELECT 1 FROM events WHERE kind='completed' LIMIT 1").fetchone():
        return
    _worker = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), str(b.config_path.resolve())],
                               cwd=b.root, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    _worker.deadline = time.monotonic() + 150


def jira_estimate(b, key):
    # Only this ticket's explicit estimate. Never inherit parent effort or actual time.
    from decimal import Decimal
    try:
        issue = b.jira().request('GET','/rest/api/2/issue/'+key+'?expand=names')
    except BridgeError:
        return None
    if not isinstance(issue,dict) or issue.get('key')!=key:
        return None
    names = [k for k,v in (issue.get('names') or {}).items() if v=='评估工作量（小时）']
    if len(names)==1:
        value = str((issue.get('fields') or {}).get(names[0])).strip()
        if re.fullmatch(r'[0-9]{1,6}(?:[.][0-9]{1,6})?', value):
            minutes = Decimal(value)*60
            if minutes>0 and minutes==int(minutes):
                return int(minutes)
    return None


def payload(auto, client, path, state, project, completion):
    key = state['工单号']
    report = state.get('Harness上报') or {}
    code = state.get('业务单元编号')
    uid = state.get('业务单元ID') or report.get('业务单元ID')
    unit = None
    if uid or code:
        units = client.call(f'/projects/{project}/units')
        chosen = auto.resolve_unit(units, state)
        if (code and code!=chosen['code']) or (uid and uid!=chosen['id']):
            raise ValueError()
        unit = chosen['id']
    final = next(v for k, v in state['Phase状态'].items()
                 if k.split('_')[0] in auto.FINAL_PHASES[state['类型']] and isinstance(v, dict) and v.get('状态') == 'completed')
    completed = state.get('完成日期') or (state.get('知言自动上报') or {}).get('完成日期') or final.get('完成时间')
    if not completed:
        stamp = dt.datetime.fromisoformat(completion['completed_at'].replace('Z', '+00:00'))
        completed = stamp.astimezone(dt.timezone(dt.timedelta(hours=8))).date().isoformat()
    level = state.get('复杂度等级') or {'micro':'低','lite':'低','medium':'中','full':'高'}.get(state.get('流程路由'))
    assessment = path.with_name('complexity-assessment.json')
    if not level and assessment.is_file() and not assessment.is_symlink():
        try:
            verified = read_json(assessment)
            if verified.get('工单号')==key and verified.get('复杂度等级') in ('低','中','高'):
                level = verified['复杂度等级']
        except BridgeError:
            pass
    data = dict(project_id=project, ticket_no=key, business_unit_id=unit,
                type=auto.defect_type(path, state) if state['类型']=='bugfix' else '功能',
                complexity=level or '待评估', completed_date=dt.date.fromisoformat(str(completed)[:10]).isoformat())
    estimate = state.get('预估工时分钟') or report.get('estimate_minutes')
    if type(estimate) in (float,int) and estimate > 0:
        data['estimate_minutes'] = estimate
    return data


def timing_diagnostic(bridge, project, key, exc):
    # Only fixed categories and counts cross the seat boundary.
    import sqlite3
    labels = (
        ('no binding for this project/ticket','未找到本工单绑定'),
        ('no zhiyan work-item database','本地度量库不存在'),
        ('pause all bound','仍有未暂停的计时绑定'),
        ('must keep one stable name','阶段名称冲突'),
        ('活动名冲突','阶段名称冲突'),
        ('timed out','快照超时'),
        ('database is locked','本地度量库忙'),
        ('native collector mode','采集模式不匹配'),
        ('no such column','度量库字段不兼容'),
        ('no such table','度量库表不兼容'),
        ('permission denied','无权读取本地度量库'),
        ('incomplete','采集不完整'),
        ('缺少','阶段证据缺失'),
        ('coverage','覆盖证据不足'),
    )
    reason = next((v for k,v in labels if k in str(exc).lower()),'快照不可用')
    try:
        db = Path(bridge.zhiyan_db_path())
        if not db.is_file():
            return reason+'，本机无度量库'
        with sqlite3.connect(db.resolve().as_uri()+'?mode=ro',uri=True,timeout=2) as conn:
            total,active=conn.execute('SELECT count(*),count(*) FILTER (WHERE end IS NULL) FROM wi_bindings WHERE project=? AND ticket=?',
                                       ('tracker:'+str(project),key)).fetchone()
        return f'{reason}，本单绑定 {total}，未暂停 {active}'
    except (OSError,AttributeError,sqlite3.Error,TypeError):
        return reason


def recover_exits(b, p, bridge, project, key):
    """Use the original terminal boundary, never the time of recovery."""
    import sqlite3
    from pilot import processes_for_run, digest
    scope = 'tracker:'+str(project)
    db = Path(bridge.zhiyan_db_path()).resolve()
    with sqlite3.connect(db.as_uri()+'?mode=ro',uri=True,timeout=2) as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute('SELECT * FROM wi_bindings WHERE project=? AND ticket=? AND end IS NULL',
                            (scope,key)).fetchall()
    root = Path(b.cfg['database']).parent/'interactive'/'runs'
    counts = {}
    def skip(label):
        counts[label] = counts.get(label,0)+1
    for row in rows:
        sid = row['session']
        if not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',sid):
            skip('非平台标识')
            continue
        folder = root/sid
        if folder.is_symlink() or not (folder/'session.json').is_file():
            skip('无本机会话')
            continue
        info = read_json(folder/'session.json')
        if (info.get('task_id'),info.get('run_id'),info.get('jira_key'))!=(p['task_id'],sid,key):
            skip('会话归属不符')
            continue
        if info.get('status')!='exited' or not info.get('finished_at'):
            skip('无退出记录')
            continue
        start,end = [dt.datetime.fromisoformat(info[k].replace('Z','+00:00')) for k in ('started_at','finished_at')]
        if not (start.tzinfo and end.tzinfo and start.timestamp()<=row['start']<=end.timestamp()<=time.time()):
            skip('时间不符')
            continue
        if processes_for_run(sid):
            skip('仍在运行')
            continue
        proof = folder/('tracker-binding-'+digest(row['id'])+'.json')
        atomic_json(proof,dict(binding=dict(row),finished_at=info['finished_at'],task_id=p['task_id']))
        scripts = Path(bridge.plugin_root())/'scripts'
        program = """import sys,json
sys.path.insert(0,sys.argv[1])
import workitems
db,scope,key,sid,agent,end=json.load(sys.stdin)
print(workitems.pause(db,scope,key,sid,agent,at=end,reason='interrupted'))
"""
        result = subprocess.run([sys.executable,'-I','-c',program,str(scripts)],
            input=json.dumps([str(db),scope,key,sid,row['agent'],end.timestamp()]),
            capture_output=True,text=True,timeout=15)
        skip('已暂停' if not result.returncode and result.stdout.strip()=='1' else '插件暂停未确认')
    return ' '.join(k+str(v) for k,v in counts.items())


def phase_gap(path,project,key):
    reason = '缺阶段证据，待裁决'
    try:
        snapshot = read_json(path.with_name('zhiyan-snapshot.json'))
        if snapshot.get('project')!='tracker:'+str(project) or snapshot.get('ticket_no')!=key:
            return reason
        missing = snapshot['diagnostics']['phase_evidence_missing']
        labels = [k for k in missing if re.fullmatch(r'[A-Z][0-9]{1,2}[A-Z]?',k)]
        metrics = snapshot['payload']
        minutes = metrics.get('harness_duration_minutes')
        if type(minutes) in (int,float) and minutes>=0:
            reason += ' 实测下限 '+str(minutes)+' 分钟'
        reason += ' 缺 '+(','.join(labels[:16]) if labels else str(len(missing))+' 阶段')
        reason += ' 明细 '+str(len(metrics.get('harness_stage_timings') or []))
    except (BridgeError,TypeError,KeyError,AttributeError):
        pass
    return reason


def measure(b,p,auto,project,key,path,data):
    recovery = ''
    for attempt in range(2):
        try:
            return auto.issue_guard.report_payload(path,data.copy()),''
        except (ValueError,OSError,RuntimeError,subprocess.SubprocessError) as exc:
            if not attempt and 'pause all bound' in str(exc).lower():
                try:
                    recovery = recover_exits(b,p,auto.bridge,project,key)
                except Exception as error:
                    import traceback
                    frame = traceback.extract_tb(error.__traceback__)[-1]
                    recovery = '退出核验异常 '+type(error).__name__+' '+frame.name+' '+str(frame.lineno)
                continue
            if 'completed phases lack zhiyan timing evidence' in str(exc).lower():
                return None,phase_gap(path,project,key)
            return None,'知言核对 '+timing_diagnostic(auto.bridge,project,key,exc)+' '+recovery


def reconcile(b, p, event, auto, mark):
    mark('登记目录')
    key = p['jira_key']
    path = Path(p['details']['state_path']).resolve()
    if not path.is_relative_to(b.root) or p['details'].get('mode') == 'replay':
        return
    mark('本地完成文件')
    state = b.state(p)
    receipt = read_json(path.parent/'paperclip-completion.json')
    tracker = receipt.get('tracker') or {}
    mark('原运行回执')
    if (receipt.get('run_id') != event['run_id'] or tracker.get('status') != 'allowed_degradation'
            or tracker != json.loads(event['data']).get('tracker') or state.get('状态') != 'completed'):
        return
    mark('降级凭证')
    record = (path.parent/tracker['record_file']).resolve()
    if not record.is_relative_to(path.parent) or not record.is_file():
        return
    url = '/issues/'+p['task_id']
    def closed():
        issue = b.pc.request('GET',url)
        return (issue.get('status')=='done' and issue.get('companyId')==b.cfg['company_id']
                and issue.get('assigneeAgentId')==b.cfg['agent_id'] and issue.get('id')==p['task_id'])
    mark('平台身份与状态')
    if not closed():
        return
    mark('领域状态与身份')
    if not auto.eligible(state):
        raise ValueError()
    authorize = auto.issue_guard.authorize_work
    supported = inspect.signature(authorize).parameters
    options = {name:False for name in ('mutate_state','bind_session') if name in supported}
    authorize(path, ticket=key, **options)
    mark('项目配置')
    client = auto.Client()
    projects = client.projects()
    mark('项目映射')
    project = int(auto.bridge.scope(path)[0].split(':')[1])
    if [x['id'] for x in projects] != [project] or project <= 0:
        raise ValueError()
    mark('统计代次')
    meta_path = auto.bridge.metadata_path(path)
    meta = read_json(meta_path) if meta_path.exists() else {}
    if any(meta.get(x) for x in ('reset_pending','reset_requires_start','reset_requires_sync','waiting')):
        raise ValueError()
    if meta.get('project','tracker:'+str(project)) != 'tracker:'+str(project) or meta.get('ticket_no',key)!=key:
        raise ValueError()
    generation = meta.get('metrics_generation',0)
    mark('工单归属与字段')
    data = payload(auto,client,path,state,project,receipt)
    mark('读取原记录')
    old = auto.remote_ticket(client,project,key)
    if old and old.get('metrics_generation',0)!=generation:
        raise ValueError()
    if old and (old.get('ticket_no')!=key or old.get('project_id')!=project or not old.get('id')):
        raise ValueError()
    if not old or (old.get('estimate_minutes') is None and old.get('estimate_hours') is None):
        if not data.get('estimate_minutes'):
            minutes = jira_estimate(b,key)
            if minutes:
                data['estimate_minutes'] = minutes
    else:
        data.pop('estimate_minutes',None)
    mark('度量快照')
    snapshot = False
    source = auto.bridge.source(path)
    timing_reason = '计时账本缺失或不完整'
    if source=='execution_time' and (not old or old.get('harness_duration_minutes') is None):
        import execution_time
        data.update(execution_time.snapshot(path,ticket=key))
    if source=='zhiyan' and (not old or old.get('harness_duration_minutes') is None):
        measured,timing_reason = measure(b,p,auto,project,key,path,data)
        if measured:
            if measured.get('metrics_generation',0)!=generation:
                raise ValueError()
            data = measured
            snapshot = True
    data['metrics_generation'] = generation
    mark('原始凭证复核')
    if not closed() or b.state(p).get('状态')!='completed' or read_json(path.parent/'paperclip-completion.json')!=receipt:
        raise ValueError()
    mark('写入或归属冲突')
    if not old:
        mark('上报人')
        data['reporter_name'] = auto.reporter()
    mark('写入或归属冲突')
    if not old or (data.get('business_unit_id') and old['business_unit_id']!=data['business_unit_id']) or (
            old.get('complexity')=='待评估' and data['complexity']!='待评估'):
        first = auto.bridge.report_batches(data)[0] if snapshot else data
        created = client.call('/tickets','POST',dict(first,reconcile_degraded=True))
        if not created.get('id'):
            raise ValueError()
    else:
        created = old
    mark('回读记录')
    remote = auto.remote_ticket(client,project,key)
    if not remote or remote.get('project_id')!=project or remote.get('ticket_no')!=key or not remote.get('id') or remote.get('metrics_generation',0)!=generation:
        raise ValueError()
    if remote['id']!=created['id'] or (old and remote['id']!=old['id']):
        raise ValueError()
    if data.get('business_unit_id') and data['business_unit_id']!=remote['business_unit_id']:
        raise ValueError()
    if (snapshot or 'harness_duration_minutes' in data) and remote.get('harness_duration_minutes') is None:
        mark('补齐度量')
        for batch in (auto.bridge.report_batches(data) if snapshot else [data]):
            updates = {k:v for k,v in batch.items() if v is not None and v!=[] and k not in (
                'business_unit_id','project_id','ticket_no','type','complexity','completed_date','reporter_name','estimate_minutes')
                and (k in ('metrics_generation','execution_details') or remote.get(k) is None)}
            if 'execution_details' in updates:
                updates['execution_details'] = {k:v for k,v in updates['execution_details'].items() if v is not None and v!=[]}
            if set(updates)-{'metrics_generation'}:
                client.call('/tickets/'+str(remote['id']),'PUT',updates)
        remote = auto.remote_ticket(client,project,key)
        if (not remote or remote.get('id')!=created['id'] or remote.get('metrics_generation',0)!=generation
                or ('harness_duration_minutes' in data and remote.get('harness_duration_minutes') is None)):
            raise ValueError()
    if data.get('estimate_minutes') and remote.get('estimate_minutes') is None and remote.get('estimate_hours') is None:
        mark('Jira 预估工时')
        client.call('/tickets/'+str(remote['id']),'PUT',{'estimate_minutes':data['estimate_minutes'],'metrics_generation':generation})
        remote = auto.remote_ticket(client,project,key)
        if not remote or remote.get('id')!=created['id'] or remote.get('estimate_minutes')!=data['estimate_minutes']:
            raise ValueError()
    if snapshot or (meta.get('pending_payload') and remote.get('harness_duration_minutes') is not None):
        mark('度量回读')
        auto.bridge.acknowledge(path,remote)
    pending = remote.get('business_unit_code')=='UNASSIGNED'
    if not remote.get('business_unit_code'):
        raise ValueError()
    info = dict(run_id=event['run_id'],project_id=project,ticket_id=remote['id'],business_unit_id=remote['business_unit_id'],
                pending_assignment=pending,metrics_generation=generation,checked_at=time.time())
    atomic_json(path.parent/'tracker-recovery.json',info)
    mark('平台补报回执')
    missing = remote.get('harness_duration_minutes') is None
    ungraded = remote.get('complexity')=='待评估'
    from seats import identity, seat_api
    result = seat_api(b).request('POST','/agents/'+b.cfg['agent_id']+'/managed-tracker-receipt',{
        **identity(b),'taskId':p['task_id'],'runId':event['run_id'],'jiraKey':key,
        'ticketId':remote['id'],'projectId':project,'pendingUnit':pending,
        'pendingComplexity':ungraded,'pendingTiming':missing})
    if result.get('ok') is not True:
        raise ValueError()
    mark('已入库，耗时待核验 '+timing_reason if missing else 'checked')
    return 1800 if pending or ungraded or missing else 86400


def scan(b):
    with b.db:
        b.db.execute('CREATE TABLE IF NOT EXISTS tracker_checks(event_id INTEGER PRIMARY KEY, due REAL, stage TEXT)')
        # Once per upgrade, recheck formerly opaque collector failures.
        b.db.execute("UPDATE tracker_checks SET due=0,stage='待核验' WHERE stage LIKE '已入库，耗时待核验 知言核对 采集不完整%已暂停%' OR stage LIKE '已入库，耗时待核验 知言 %' OR stage LIKE '%退出核验异常 ValueError'")
        # An older delivery must not overwrite the most recent completion.
        event = b.db.execute("""SELECT e.* FROM events e JOIN pilots p ON p.jira_key=e.jira_key
          LEFT JOIN tracker_checks c ON c.event_id=e.id
          WHERE e.kind='completed' AND p.task_id IS NOT NULL AND COALESCE(c.due,0)<=?
          AND e.id=(SELECT MAX(x.id) FROM events x WHERE x.jira_key=e.jira_key AND x.kind='completed')
          AND e.data LIKE '%allowed_degradation%' ORDER BY COALESCE(c.due,0),e.id LIMIT 1""",(time.time(),)).fetchone()
        if not event:
            return
        b.db.execute("INSERT OR REPLACE INTO tracker_checks VALUES(?,?,'queued')",(event['id'],time.time()+300))
    stage = '运行环境'
    def mark(value):
        nonlocal stage
        if value:
            stage = value
        return stage
    try:
        p = b.pilot(event['jira_key'])
        sys.path.insert(0,str(b.root/'harness/scripts'))
        import zhiyan_auto
        delay = reconcile(b,p,event,zhiyan_auto,mark)
        if not delay:
            delay = 600
    except Exception as exc:
        import traceback
        frame = traceback.extract_tb(exc.__traceback__)[-1]
        status = re.search(r'HTTP (\d{3})',str(exc))
        stage += ':'+type(exc).__name__+' '+frame.name+' '+str(frame.lineno)
        if status:
            stage += ' HTTP '+status.group(1)
        delay = 120
    with b.db:
        b.db.execute('UPDATE tracker_checks SET due=?,stage=? WHERE event_id=?',(time.time()+delay,stage,event['id']))


def diagnostic(b):
    import sqlite3
    try:
        records = b.db.execute('SELECT stage,count(*) FROM tracker_checks GROUP BY stage ORDER BY stage LIMIT 4').fetchall()
        if not records:
            return {'id':'tracker_recovery','label':'Tracker 历史补报','status':'pass','message':'当前没有匹配的降级回执'}
        return {'id':'tracker_recovery','label':'Tracker 历史补报',
                'status':'pass' if all(x[0]=='checked' for x in records) else 'warn',
                'message':'；'.join(('已核验' if s=='checked' else '核验阶段 '+s)+' × '+str(n) for s,n in records)[:460]}
    except sqlite3.Error:
        return None
    except (AttributeError,TypeError):
        return None


if __name__=='__main__':
    scan(Bridge(Path(sys.argv[1])))
