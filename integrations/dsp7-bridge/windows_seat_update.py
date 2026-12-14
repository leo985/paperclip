"""Windows task migration and cooperative shutdown for version-independent seat tasks."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from platform_support import powershell
from seat_profiles import service_suffix, windows_task_arguments, windows_task_root, windows_watch_arguments


def prepare_task(old_bridge, new_bridge, backup):
    from install_service import prepare_windows_launcher
    prepare_windows_launcher(new_bridge)
    env = dict(os.environ, TASK_SUFFIX=service_suffix(), OLD_ARGS=windows_watch_arguments(old_bridge),
               OLD_ROOT=str(old_bridge), NEW_ARGS=windows_task_arguments(), NEW_ROOT=str(windows_task_root()),
               TASK_PYTHON=str(Path(sys.executable).with_name('pythonw.exe')), TASK_BACKUP=str(backup / 'scheduled-task.xml'))
    script = """$ErrorActionPreference='Stop';
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
$name='Zhiyan-Seat-Bridge-'+$sid+$env:TASK_SUFFIX;
try{$t=Get-ScheduledTask -TaskName $name -ErrorAction Stop}catch{if($_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*'){'absent';return};throw}
$user=$t.Principal.UserId;
if($user -ne $sid){$user=([Security.Principal.NTAccount]::new($user)).Translate([Security.Principal.SecurityIdentifier]).Value}
function Is-SeatUser($value){if($value -eq $sid){return $true};try{return ([Security.Principal.NTAccount]::new([string]$value)).Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid}catch{return $false}}
$login=@($t.Triggers | Where-Object {$_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and $_.Enabled -ne $false -and (Is-SeatUser $_.UserId)}).Count;
if($user -ne $sid -or -not $login -or $t.Principal.RunLevel -ne 'Limited' -or $t.Principal.LogonType -ne 'Interactive' -or -not $t.Settings.Enabled -or @($t.Actions).Count -ne 1 -or $t.Actions.Execute -ne $env:TASK_PYTHON){throw 'Seat task identity mismatch'}
$a=$t.Actions[0]
if($a.Arguments -eq $env:NEW_ARGS -and $a.WorkingDirectory -eq $env:NEW_ROOT){'fixed';return}
if($a.Arguments -ne $env:OLD_ARGS -or $a.WorkingDirectory -ne $env:OLD_ROOT){throw 'Unexpected seat task action'}
if(-not (Test-Path -LiteralPath $env:TASK_BACKUP)){[IO.File]::WriteAllText($env:TASK_BACKUP,(Export-ScheduledTask -TaskName $name))}
$action=New-ScheduledTaskAction -Execute $env:TASK_PYTHON -Argument $env:NEW_ARGS -WorkingDirectory $env:NEW_ROOT
Set-ScheduledTask -TaskName $name -Action $action | Out-Null
'legacy'
"""
    try:
        state = powershell(script, env=env).stdout.strip()
    except subprocess.CalledProcessError as exc:
        from seat_upgrade import upgrade_subprocess_error
        raise upgrade_subprocess_error('一次性迁移 Windows 登录任务入口', exc) from None
    if state not in ('legacy', 'fixed', 'absent'):
        raise RuntimeError('Windows 登录任务状态未知')
    return state


def wait_for_exit(b, bridge):
    from seat_lifecycle import watcher_running
    from seat_upgrade import windows_service
    task_state = "Write-Output $task.State"
    state = windows_service(task_state, bridge).stdout.strip()
    if state == 'Running' and not (bridge / 'windows_seat_update.py').is_file():
        windows_service('Stop-ScheduledTask -TaskName $name', bridge)
    deadline = time.monotonic() + 120
    while state == 'Running' or watcher_running(b):
        if time.monotonic() >= deadline:
            raise RuntimeError('旧桥未确认空闲退出，已停止切换')
        time.sleep(1)
        state = windows_service(task_state, bridge).stdout.strip()


def confirm_candidate(b):
    """Hold dispatch until the installer has observed the actual candidate watcher."""
    from pilot import atomic_json
    from seat_upgrade import assert_idle  # Load the watch loop dependency before acknowledging readiness.
    runtime = Path(b.cfg['database']).parent
    marker = runtime / 'upgrade-in-progress.json'
    while marker.is_file():
        try:
            record = json.loads(marker.read_text(encoding='utf-8'))
        except FileNotFoundError:
            break
        if record.get('agentId') != b.cfg['agent_id'] or record.get('windowsPhase') != 'starting':
            break
        from seat_control import bridge_version
        if Path(record['newBridge']) != Path(__file__).resolve().parent:
            break
        atomic_json(runtime / 'windows-candidate-ready.json', {
            'nonce': record['nonce'], 'digest': bridge_version(), 'pid': os.getpid()
        })
        time.sleep(1)


def wait_for_candidate(runtime, nonce, digest):
    from platform_support import process_alive
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        try:
            info = json.loads((runtime / 'windows-candidate-ready.json').read_text(encoding='utf-8'))
            if info.get('nonce') == nonce and info.get('digest') == digest and process_alive(info['pid']):
                return
        except FileNotFoundError:
            pass
        time.sleep(0.5)
    raise RuntimeError('新版接入桥启动核验失败，未收到对应版本的本机确认')


def pause_requested(b):
    marker = Path(b.cfg['database']).parent / 'upgrade-in-progress.json'
    try:
        value = json.loads(marker.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return False
    return value.get('agentId') == b.cfg['agent_id'] and value.get('windowsPhase') == 'pause'


def restore_interrupted(config):
    from quick_install import install_cli
    from seat_profiles import activate
    from seat_upgrade import upgrade
    activate(config)
    cfg = json.loads(config.read_text(encoding='utf-8'))
    marker = Path(cfg['database']).parent / 'upgrade-in-progress.json'
    if not marker.is_file():
        return
    record = json.loads(marker.read_text(encoding='utf-8'))
    if not record.get('windowsTransaction') or record.get('agentId') != cfg['agent_id']:
        return
    upgrade(config, Path(cfg['harness_root']), Path(record['oldBridge']), Path(record['newBridge']),
            install_cli=install_cli, agent_id=cfg['agent_id'], recover_windows=True)


if __name__ == '__main__':
    restore_interrupted(Path(sys.argv[1]))
