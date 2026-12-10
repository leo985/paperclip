"""Website dispatch authorizes execution; Jira assignees are informational."""
from platform_support import fcntl
import json
import subprocess
import time
import urllib.parse
from pathlib import Path
from pilot import BridgeError, TransientApiError, TYPE_WORKFLOW, atomic_json, read_json, now, ACTIVE, stop_run_locally
from seats import identity,seat_api


def rule_for(b):
    rule=seat_api(b).request('POST','/agents/'+b.cfg['agent_id']+'/dsp7-jira-dispatch',identity(b)).get('rule')
    revision=(rule or {}).get('revision')
    if getattr(b,'_jira_rule_revision',None)!=revision:
        b.__dict__.pop('_jira_credentials',None)
        b._jira_rule_revision=revision
    configured=bool(rule and rule.get('jiraPatConfigured'))
    if bool(b.cfg.get('jira_dispatch_credentials'))!=configured:
        with (Path(b.cfg['database']).parent/'config.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            latest=read_json(b.config_path);latest['jira_dispatch_credentials']=configured;atomic_json(b.config_path,latest)
            b.cfg['jira_dispatch_credentials']=configured
    return rule


def authorized(b,p,rule):
    return bool(rule and rule.get('enabled') and p['details'].get('platform_dispatch') and p['task_id'] in b.cfg.get('_platform_dispatches',{}) and p['details'].get('project_id')==rule['projectId'])


def verify(b,task_id,start=False):
    return seat_api(b).request('POST','/agents/'+b.cfg['agent_id']+'/dsp7-jira-dispatch/verify',{**identity(b),'taskId':task_id,'start':start})['rule']


def tick(b):
    # Jira assignment is data only. Durable website authorization is the queue.
    rule_for(b)
    response=seat_api(b).request('POST','/agents/'+b.cfg['agent_id']+'/dsp7-platform-dispatches',identity(b))
    queue={x['taskId']:x['authorizationId'] for x in response.get('tasks',[])}
    b.cfg['_platform_dispatches']=queue
    for row in b.db.execute('SELECT jira_key,task_id,config FROM pilots').fetchall():
        if row['task_id'] not in queue:continue
        details=json.loads(row['config']);authorization=queue[row['task_id']]
        if details.get('platform_authorization_id')==authorization:continue
        details.update(platform_dispatch=True,jira_dispatch=True,platform_authorization_id=authorization)
        with b.db:b.db.execute("UPDATE pilots SET config=?,status=CASE WHEN status='dispatch_block_pending' THEN 'blocked' ELSE status END,last_error=NULL WHERE jira_key=?",(json.dumps(details,ensure_ascii=False),row['jira_key']))


def monitor(b,p):
    """Stop when platform authorization or Jira requirements no longer match."""
    if not p['details'].get('jira_dispatch'):return
    if p.get('status')=='dispatch_block_pending':
        report_block(b,p,p['last_error'])
        return True
    completion=Path(p['details']['state_path']).parent/'paperclip-completion.json'
    if completion.is_file() and b.state(p,required=False).get('状态')=='completed':
        task=b.pc.request('GET','/issues/'+p['task_id'])
        if task.get('status')=='done':
            runs=b.runs_for(p)
            if not any(r['status'] in ACTIVE for r in runs):
                b.lease_clear(p,runs);b.update(p['jira_key'],enabled=0,status='done')
            return True
    try:
        verify(b,p['task_id'])
        b.validate_jira(p)
        return
    except TransientApiError:
        raise
    except BridgeError as error:
        # Connectivity failures are not evidence of a business change.
        if '网络异常' in str(error) or 'HTTP 5' in str(error) or 'HTTP 429' in str(error):raise
        message=str(error)
    runs=b.runs_for(p)
    failures=[]
    for run in runs:
        if run['status'] not in ACTIVE:
            continue
        run_id=run['id']
        try:
            if b.cfg.get('execution_transport')=='outbound':
                seat_api(b).request('POST','/agents/'+b.cfg['agent_id']+'/dsp7-seat-stop',
                                    {**identity(b),'runId':run_id,'taskId':p['task_id'],'source':'dispatch_invalid'})
            else:
                b.pc.request('POST','/heartbeat-runs/'+run_id+'/cancel',{})
        except BridgeError as error:
            failures.append(run_id+' 平台停止待核验：'+str(error)[:180])
        try:
            stop_run_locally(run_id)
        except (BridgeError,OSError,subprocess.SubprocessError):
            failures.append(run_id+' 本机进程停止待核验')
    if failures:
        message+='；'+'；'.join(failures)
    # Disable before publishing: retries of the block report must never
    # repeat cancellation, release the lease, or schedule another executor.
    b.update(p['jira_key'],enabled=0,status='dispatch_block_pending',last_error=message)
    report_block(b,p,message)
    return True


def report_block(b,p,message):
    action='核对平台派单授权、Jira 变更及执行进程后处理：'+message[:1000]
    try:
        task=b.pc.request('GET','/issues/'+p['task_id'])
        if task.get('status') not in ('done','cancelled') and (
            task.get('status')!='blocked' or (task.get('unblockDescriptor') or {}).get('action')!=action
        ):
            b.pc.request('PATCH','/issues/'+p['task_id'],{'status':'blocked','unblockDescriptor':{'owner':'board','action':action}})
            b.pc.request('POST','/issues/'+p['task_id']+'/comments',{'body':'派单已暂停，执行停止状态请单独核验。'+action})
    except BridgeError as error:
        if getattr(error.__cause__,'code',None) not in (401,403,404):
            raise
        message+='；阻塞回执未获平台确认，请负责人核对。'
    b.update(p['jira_key'],enabled=0,last_error=message,status='blocked')
    b.event(p['jira_key'],'jira_dispatch_stopped',{'reason':message,'at':now()})
    from seat_control import once_notice,dingtalk_notice
    saved=Path(b.cfg['database']).parent/'seat-control/state.json'
    policy=(read_json(saved) if saved.is_file() else {}).get('policy') or {}
    notice='dispatch-stopped:'+p['task_id']+':'+str(p['updated_at'])
    once_notice(b,notice,'Paperclip：派单已阻塞',p['jira_key']+' '+message)
    dingtalk_notice(b,policy,p['jira_key'],notice,p['jira_key']+' 派单已阻塞：'+message,p['task_id'],dispatch_authorized=True)


def check_other_executor(b,key):
    """Read-only check for another local Claude already carrying this ticket."""
    import re,shlex,subprocess
    executable=(b.cfg.get('seat_runtime') or {}).get('claudeCommand')
    if __import__('sys').platform=='win32':
        from platform_support import process_table,matches_claude
        for pid,p in process_table().items():
            if executable and matches_claude(p['command'],executable,p.get('image')) and re.search(r'(?<![A-Z0-9_-])'+re.escape(key)+r'(?![A-Z0-9_-])',p['command']):
                raise BridgeError('发现本机另一个 Claude 已涉及此工单（PID '+str(pid)+'），请核对；不会停止无关会话')
        return
    result=subprocess.run(['/bin/ps','-axo','pid=,command='],capture_output=True,text=True,check=True)
    for line in result.stdout.splitlines():
        parts=line.strip().split(None,1)
        if len(parts)!=2 or not re.search(r'(?<![A-Z0-9_-])'+re.escape(key)+r'(?![A-Z0-9_-])',parts[1]):continue
        prefix=parts[1].split(' --session-id ',1)[0]
        try:argv=shlex.split(prefix)
        except ValueError:argv=prefix.split(None,1)
        if argv and argv[0]==executable:raise BridgeError('发现本机另一个 Claude 已涉及此工单（PID '+parts[0]+'），暂停自动启动，请核对该进程；不会停止无关会话')
