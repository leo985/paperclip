"""Run only durable administrator upgrade requests; never upgrade on publication."""
import contextlib
import datetime as dt
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def save_json(path, value):
    temporary = path.with_suffix('.tmp')
    with temporary.open('w', encoding='utf-8') as stream:
        temporary.chmod(0o600)
        json.dump(value, stream, ensure_ascii=False, indent=2)
    os.replace(temporary, path)


@contextlib.contextmanager
def exclusive(path):
    with path.open('a+b') as stream:
        if sys.platform == 'win32':
            import msvcrt
            stream.seek(0)
            try: msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                yield False
                return
            try: yield True
            finally:
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            try: fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                yield False
                return
            try: yield True
            finally: fcntl.flock(stream, fcntl.LOCK_UN)


def api(config, action, body=None):
    cfg = read_json(config)
    server = cfg['paperclip_url'].rstrip('/')
    origin = urllib.parse.urlsplit(server)
    if origin.scheme not in ('http', 'https') or not origin.hostname or origin.username or origin.password or origin.query or origin.fragment:
        raise ValueError('Invalid registered server')
    credentials = read_json(cfg['seat_credential_file'])
    if credentials.get('agentId') != cfg['agent_id'] or credentials.get('companyId') != cfg['company_id']:
        raise ValueError('Seat credential mismatch')
    seat = cfg['seat']
    identity = {'seat_id': cfg['agent_id'], 'machine_id': seat['machine_id'], 'machine_fingerprint': seat['machine_fingerprint']}
    request = urllib.request.Request(server + '/api/agents/' + cfg['agent_id'] + '/dsp7-seat-upgrade/' + action,
        data=json.dumps({**identity, **(body or {})}).encode(), method='POST',
        headers={'Authorization': 'Bearer ' + credentials['token'], 'Content-Type': 'application/json'})
    # Never forward bearer credentials through an HTTP redirect.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl): return None
    with urllib.request.build_opener(NoRedirect).open(request, timeout=15) as response:
        raw = response.read(32769)
        if len(raw) > 32768: raise ValueError('Upgrade response too large')
        return json.loads(raw)


DIAGNOSTIC_PATTERNS = {
    'target_changed': '自动升级目标已变化',
    'package_checksum': '摘要不一致|安装包摘要无效',
    'package_contents': '安装包内容无效|下载文件超过大小限制',
    'package_directory': '安装目录权限核验失败|安装目录不能是链接|已有版本目录内容不完整',
    'http_error': r'网站请求失败（HTTP [45][0-9]{2}）',
    'dns_error': '地址解析失败',
    'connection_refused': '连接被拒绝',
    'connection_timeout': '连接或读取超时',
    'certificate_error': 'HTTPS 证书校验失败',
    'connection_reset': '连接被重置',
    'network_error': '网络连接失败',
    'file_missing': '缺少文件：|Harness 工程目录不存在',
    'permission_denied': '拒绝访问|访问被拒绝|无法读取或写入本机文件|Windows 接入桥安装目录权限核验失败',
    'config_invalid': '配置不是有效 JSON|缺少完整登记信息|缺少 harness_root|自定义配置升级请追加',
    'dependency_missing': '依赖模块缺失|安装 pywinpty 终端依赖',
    'task_conflict': '计划任务指向其他客户端目录',
    'task_check': '升级失败阶段：核验计划任务路径',
    'task_backup': '升级失败阶段：备份旧计划任务',
    'task_remove': '升级失败阶段：停止并移除计划任务',
    'task_stop': '升级失败阶段：停止计划任务',
    'task_start': '升级失败阶段：启动计划任务',
    'idle_check': '升级失败阶段：核验本机空闲状态',
    'service_stop': '升级失败阶段：停止旧后台服务',
    'service_install': '后台服务安装或启动失败|后台服务启动核验失败|Windows 后台服务操作失败|Windows 计划任务访问被拒绝',
    'launcher_update': '升级失败阶段：更新本机命令入口|Windows 命令入口安装或验证失败',
    'recovery_required': '发现未结束的升级记录|迁移结果暂时无法确认|服务端有未完成迁移',
    'rollback_failed': '后台服务恢复失败|新版接入服务停止失败',
}


def failed(event):
    return {'status': 'failed', 'diagnostic': {'events': [event]}}


def current_digest(config):
    version = read_json(config.parent / 'bridge-version.json')
    if not isinstance(version, dict):
        raise ValueError('Invalid bridge version receipt')
    return version.get('sha256')


def failure_diagnostic(output, exit_code, receipt_error):
    # Upload only classified installer events and bounded error codes. Raw command
    # output may include paths, proxy settings, or credentials.
    matches = [(match.start(), event) for event, pattern in DIAGNOSTIC_PATTERNS.items()
               if (match := re.search(pattern, output))]
    events = [event for _, event in sorted(matches)][:11]
    if receipt_error:
        events.append(receipt_error)
    diagnostic = {'events': events or ['unknown_error'], 'exitCode': exit_code}
    if match := re.search(r'网站请求失败（HTTP ([45][0-9]{2})）', output):
        diagnostic['httpStatus'] = int(match.group(1))
    if match := re.search(r'(?:错误码 |拒绝(?:访问)?（)(0x[0-9a-fA-F]{8})', output):
        diagnostic['windowsError'] = match.group(1).lower()
    return {'status': 'failed', 'diagnostic': diagnostic}


def run_upgrade(settings, config, cfg, digest):
    bridge = (cfg.get('quick_setup') or {}).get('bridge')
    if not bridge or not (entry := Path(bridge) / 'harness_entry.py').is_file():
        return failed('entry_missing')
    try:
        result = subprocess.run([settings['python'], str(entry), 'upgrade'],
            env=dict(os.environ, DSP7_BRIDGE_CONFIG=str(config), PAPERCLIP_UPGRADE_TARGET_SHA256=digest,
                     PAPERCLIP_UPGRADE_SCOPE='seat', PYTHONIOENCODING='utf-8'),
            stdin=subprocess.DEVNULL, capture_output=True,
            **({'creationflags': subprocess.CREATE_NO_WINDOW} if sys.platform == 'win32' else {}))
    except (OSError, subprocess.SubprocessError):
        return failed('launch_failed')
    output = (result.stdout + result.stderr).decode('utf-8', errors='replace')
    if result.returncode != 0 and any(phrase in output for phrase in (
        '席位有执行中', '本机仍有', '席位正在启动', '本机刚收到启动请求',
        '服务端仍标记席位正在运行', '席位仍在执行', '仍有手工启动的接入桥',
    )):
        return {'status': 'deferred'}
    receipt_error = None
    try:
        installed = current_digest(config)
    except (OSError, ValueError):
        receipt_error = 'receipt_unreadable'
    else:
        if result.returncode == 0:
            if installed == digest:
                return {'status': 'installed'}
            receipt_error = 'version_mismatch'
    return failure_diagnostic(output, result.returncode, receipt_error)


def check(directory, now=None, *, allow_start=True):
    directory = Path(directory); now = time.time() if now is None else now
    with exclusive(directory / 'remote-upgrade.lock') as acquired:
        if not acquired: return {'condition': 'check_running'}
        settings = read_json(directory / 'settings.json'); config = Path(settings['config']); cfg = read_json(config)
        runtime = Path(cfg['database']).parent
        result = {'condition': 'no_request'}
        state_path = directory / 'remote-upgrade.json'
        try: previous = read_json(state_path)
        except (OSError, ValueError): previous = {}
        if 'pending_result' in previous:
            result['pending_result'] = previous['pending_result']

        def report(payload, outcome):
            receipt = {**payload, **outcome}
            result['pending_result'] = receipt
            save_json(state_path, result)
            api(config, 'result', receipt)
            result.pop('pending_result')
            result['condition'] = outcome['status']

        suspended = None
        if (runtime / 'seat-offline.json').exists(): suspended = 'manual_offline'
        elif (runtime / 'upgrade-in-progress.json').exists(): suspended = 'upgrading'
        elif not allow_start: suspended = 'waiting_for_heartbeat'
        if not allow_start and 'pending_result' not in result:
            return {'condition': suspended}
        polled = False
        if suspended and not result.get('pending_result'): result['condition'] = suspended
        else:
            try:
                request = api(config, 'poll').get('request')
                polled = True
                saved = result.get('pending_result')
                if saved and (not request or request.get('status') not in ('claimed', 'verifying')
                              or request.get('requestId') != saved['requestId']
                              or request.get('targetSha256') != saved['targetSha256']):
                    result.pop('pending_result')
                    saved = None
                if suspended and not saved:
                    result['condition'] = suspended
                elif request and request.get('status') in ('queued', 'claimed', 'verifying'):
                    digest = request.get('targetSha256'); request_id = request.get('requestId')
                    if not isinstance(digest, str) or not re.fullmatch(r'[a-f0-9]{64}', digest): raise ValueError('Invalid target digest')
                    import uuid
                    if str(uuid.UUID(request_id)) != request_id: raise ValueError('Invalid upgrade request')
                    payload = {'requestId': request_id, 'targetSha256': digest}
                    result.update(request_id=request_id, target_sha256=digest)
                    try:
                        current = current_digest(config)
                    except (OSError, ValueError):
                        current = None
                    if saved:
                        report(payload, saved)
                    elif current == digest:
                        if request['status'] != 'queued': api(config, 'result', {**payload, 'status': 'installed'})
                        result['condition'] = 'installed'
                    elif request['status'] != 'queued':
                        # A crashed/unknown attempt must not be blindly replayed.
                        result['condition'] = 'awaiting_previous_attempt'
                        if previous.get('request_id') == request_id and now - previous.get('attempt_epoch', now) >= 600:
                            report(payload, failed('attempt_interrupted'))
                    else:
                        api(config, 'claim', payload)
                        result.update(condition='claimed', attempt_epoch=now)
                        save_json(state_path, result)
                        if (runtime / 'seat-offline.json').exists(): outcome = {'status': 'deferred'}
                        else: outcome = run_upgrade(settings, config, cfg, digest)
                        report(payload, outcome)
                elif request:
                    result['condition'] = request.get('status', 'no_request')
            except urllib.error.HTTPError as error:
                result.update(condition='deferred' if error.code == 409 else 'request_failed', http_status=error.code)
            except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
                result.update(condition='check_failed', error_type=type(error).__name__)
        if not polled and 'attempt_epoch' in previous and 'request_id' in previous:
            result.update(request_id=previous['request_id'], target_sha256=previous.get('target_sha256'))
        if previous.get('request_id') == result.get('request_id') and 'attempt_epoch' in previous:
            result.setdefault('attempt_epoch', previous['attempt_epoch'])
        result['checked_at'] = dt.datetime.fromtimestamp(now, dt.timezone.utc).isoformat()
        save_json(state_path, result)
        return result


def retry_pending(directory):
    return check(directory, allow_start=False)
