#!/usr/bin/env python3
"""Content-free runtime boundaries for a managed Claude session. Never grants tools."""
import json
import os
import datetime as dt
import hashlib
import re
from pathlib import Path
import sys

STARTUP_REASONS = {
    'directory_trust': '等待 Claude 确认目录信任',
    'mcp_confirmation': '等待 Claude 确认项目 MCP 服务',
    'tool_permission': '等待 Claude 工具权限确认',
    'auto_mode_unavailable': '当前模型链路无法执行 auto 权限检查，请核对权限模式',
    'startup_timeout': '启动后 90 秒未收到有效工作事件，请检查席位终端',
}
MCP_REVIEW_REQUIRED = '项目 MCP 未批准或配置已变化，请在席位电脑运行 harness seat project-mcp 核对后重新派单'


def project_mcp_review(root):
    """Read Claude's native approval and fingerprint the exact project MCP definitions."""
    root = Path(root)
    config = root/'.mcp.json'
    if not config.is_file():
        return '', [], []
    entries = json.loads(config.read_text(encoding='utf-8')).get('mcpServers', {})
    digest = hashlib.sha256(json.dumps(entries, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    approved, disabled = set(), set()
    allow_all = False
    claude_config = Path(os.environ['CLAUDE_CONFIG_DIR'])/'.claude.json' if os.environ.get('CLAUDE_CONFIG_DIR') else Path.home()/'.claude.json'
    settings_stack = []
    if claude_config.is_file():
        config_json = json.loads(claude_config.read_text(encoding='utf-8'))
        settings_stack.append(config_json.get('projects', {}).get(str(root.resolve()), {}))
    for filename in ('settings.json', 'settings.local.json'):
        path = root/'.claude'/filename
        if path.is_file():
            settings_stack.append(json.loads(path.read_text(encoding='utf-8')))
    for settings in settings_stack:
        if type(settings.get('enableAllProjectMcpServers')) is bool:
            allow_all = settings['enableAllProjectMcpServers']
        for key, target in (('enabledMcpjsonServers', approved), ('disabledMcpjsonServers', disabled)):
            values = settings.get(key)
            if isinstance(values, list):
                target.update(name for name in values if isinstance(name, str))
    enabled = set(entries) - disabled
    return digest, sorted(enabled), sorted(enabled - approved) if not allow_all else []


def pending_project_mcp(root):
    return bool(project_mcp_review(root)[2])


def assert_project_mcp_approved(root, cfg):
    from pilot import BridgeError
    digest, enabled, pending = project_mcp_review(root)
    approved = (cfg.get('approved_project_mcp') or {}).get(str(Path(root).resolve()))
    if pending or (enabled and digest != approved):
        raise BridgeError(MCP_REVIEW_REQUIRED)


class StartupWatch:
    def __init__(self, folder, monotonic):
        self.folder = Path(folder)
        self.deadline = monotonic + 90
        self.buffer = ''
        self.reason = None
        self.changed_at = None
        self.progress_at = None

    def set_reason(self, reason):
        if self.reason == reason:
            return
        from pilot import atomic_json, now
        self.reason = reason
        self.changed_at = now()
        atomic_json(self.folder/'startup-observation.json', {'reason': reason, 'at': self.changed_at})

    def feed(self, data):
        # VT positioning replaces much of the whitespace in Claude's renderer.
        clean = re.sub(rb'\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~])', b'', data)
        self.buffer = (self.buffer + re.sub(r'[\s\x00-\x1f]', '', clean.decode('utf-8', errors='replace').lower()))[-1600:]
        if 'addinganewdirectory:' in self.buffer and ('youtrust?' in self.buffer or 'yes,addit' in self.buffer):
            reason = 'directory_trust'
        elif 'newmcpserverfound' in self.buffer or 'newmcpserversfound' in self.buffer:
            reason = 'mcp_confirmation'
        elif 'doyouwanttoproceed?' in self.buffer and ('1.yes' in self.buffer or '2.no' in self.buffer or 'entertoconfirm' in self.buffer):
            reason = 'tool_permission'
        elif "automodecan'tcheckactions" in self.buffer and "doesn'tpassitthrough" in self.buffer:
            reason = 'auto_mode_unavailable'
        else:
            return
        self.buffer = ''
        self.set_reason(reason)

    def tick(self, monotonic):
        try:
            progress = json.loads((self.folder/'work-progress.json').read_text(encoding='utf-8'))
        except (OSError, ValueError):
            progress = {}
        at = progress.get('at')
        if isinstance(at, str) and at != self.progress_at:
            try:
                observed_at = dt.datetime.fromisoformat(at)
                if not observed_at.tzinfo:
                    return
            except ValueError:
                return
            self.progress_at = at
            confirmed = progress.get('kind') != 'tool_call' and self.changed_at and observed_at >= dt.datetime.fromisoformat(self.changed_at)
            if self.reason and (self.reason == 'startup_timeout' or confirmed):
                self.buffer = ''
                self.set_reason(None)
        if not self.reason and not self.progress_at and monotonic >= self.deadline:
            self.set_reason('startup_timeout')


def startup_wait(folder, run, task_id):
    if folder.name != run['id'] or run.get('status') != 'running':
        return None
    try:
        info = json.loads((folder/'session.json').read_text())
        state = json.loads((folder/'startup-observation.json').read_text())
        if info.get('task_id') != task_id or info.get('run_id') != run['id'] or info.get('status') not in ('running','waiting_for_terminal') or state.get('reason') not in STARTUP_REASONS:
            return None
        at = dt.datetime.fromisoformat(state['at'])
        elapsed = max(0, (dt.datetime.now(dt.timezone.utc)-at).total_seconds()/60)
        token = hashlib.sha256((state['at']+state['reason']).encode()).hexdigest()[:24]
        return {'id':run['id']+':native:'+token,'kind':state['reason'],'elapsedMinutes':round(elapsed,1)}
    except (OSError, ValueError, KeyError, TypeError):
        return None

def boundary(value):
    """Allowlisted metadata only: never retain tool arguments, prompts or replies."""
    event=value.get('hook_event_name')
    tool=value.get('tool_name')
    state={'UserPromptSubmit':'executing','PreToolUse':'executing','PostToolUse':'executing','PostToolUseFailure':'executing','PermissionRequest':'waiting','Stop':'unknown','SessionEnd':'unknown'}.get(event)
    if event=='PreToolUse' and tool=='AskUserQuestion':state='waiting'
    if not state:return None
    result={'state':state,'hook':event}
    if event in ('PreToolUse','PostToolUse','PostToolUseFailure','PermissionRequest'):
        result['wait_kind']='question' if tool=='AskUserQuestion' else 'permission'
        tool_id=value.get('tool_use_id')
        if isinstance(tool_id,str) and 0<len(tool_id)<=200:result['tool_use_id']=tool_id
    return result

def native_wait(folder,run,task_id,clock=None):
    """Replay explicit boundaries of this live run; silence is never a wait signal."""
    folder=Path(folder);run_id=run['id']
    if folder.name!=run_id or run.get('status')!='running':return None
    try:
        info=json.loads((folder/'session.json').read_text())
        if info.get('run_id')!=run_id or info.get('task_id')!=task_id or info.get('status')!='running':return None
        def epoch(value):return dt.datetime.fromisoformat(value.replace('Z','+00:00')).timestamp()
        started=epoch(info['started_at']);stamp=(clock or dt.datetime.now(dt.timezone.utc)).timestamp()
        pending={}
        # Bounded read, complete JSONL records only. A partial append is ignored.
        with (folder/'collector-hooks.jsonl').open('rb') as stream:
            stream.seek(0,2);size=stream.tell();stream.seek(max(0,size-2*1024*1024))
            if size>2*1024*1024:stream.readline()
            for line in stream:
                if not line.endswith(b'\n') or len(line)>4096:continue
                try:
                    event=json.loads(line);at=epoch(event['at'])
                    if not started<=at<=stamp+5 or event.get('run_id',run_id)!=run_id:continue
                    hook=event.get('hook');key=event.get('tool_use_id') or 'legacy'
                    if hook in ('UserPromptSubmit','Stop','SessionEnd'):pending.clear()
                    elif event.get('state')=='waiting':
                        pending.setdefault(key,{'at':event['at'],'epoch':at,'kind':event.get('wait_kind','permission'),'key':key})
                    elif hook in ('PostToolUse','PostToolUseFailure'):
                        pending.pop(key,None);pending.pop('legacy',None)
                    elif hook=='PreToolUse':pending.pop('legacy',None)
                except (ValueError,TypeError,KeyError,AttributeError):continue
        if not pending:return None
        wait=min(pending.values(),key=lambda w:w['epoch'])
        token=hashlib.sha256((run_id+':'+wait['key']+':'+wait['at']).encode()).hexdigest()[:24]
        return {'id':run_id+':native:'+token,'kind':wait['kind'],'elapsedMinutes':round(max(0,(stamp-wait['epoch'])/60),1)}
    except (OSError,ValueError,TypeError,KeyError,AttributeError):return None

def main():
    value=json.loads(sys.stdin.read(2*1024*1024))
    run=os.environ.get('PAPERCLIP_RUN_ID');folder=os.environ.get('DSP7_MANAGED_FOLDER')
    if not run or not folder or Path(folder).name!=run:return
    result=boundary(value)
    if result:
        from managed_sessions import write_hook
        write_hook(folder,result.pop('state'),result.pop('hook'),**result)
if __name__=='__main__':
    try:main()
    except Exception:pass
    print('{}')
