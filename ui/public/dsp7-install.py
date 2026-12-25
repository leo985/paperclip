#!/usr/bin/env python3
"""Single-command personal seat installer. Standard library; no model/Jira keys uploaded."""
from __future__ import annotations
import argparse
import base64
from contextlib import contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import urllib.request
import urllib.error
import urllib.parse
import uuid
import zipfile

FILES={'seat_model.py','tracker_recovery.py','deepseek_seat.py','deepseek_terminal.py','windows_seat_update.py','windows_seat_launcher.py','diagnostic_sources.py','run_diagnosis.py','analysis_qingzhou.py','heartbeat_health.py','harness_auto_registration.py','device_upgrade.py','seat_remote_upgrade.py','seat_watchdog.py','install_watchdog.py','seat_launch_options.py','seat_profiles.py','harness_repositories.py','delivery_execution.py','harness_routing.py','process_tree.py','harness_launch.py','service_status.py','mac_notifications.py','command_receiver.py','terminal_display.py','seat_lifecycle.py','seat_upgrade.py','jira_workload.py','phase_gate.py','quality_collection.py','managed_sessions.py','session_hook.py','jira_dispatch.py','pilot.py','seats.py','seat_control.py','onboard.py','interactive.py','interactive_wait.py','jira_intake.py','claude-interactive-wrapper','install_launchagent.py','config.example.json','README.md','outbound.py','quick_install.py','install_service.py','platform_support.py','windows_terminal.py','watch_windows.py','harness_entry.py','harness_capabilities.py','analysis_runtime.py','analysis_execution.py','execution_permit.py','install_windows.ps1'}


@contextmanager
def setup_step(label):
    print(label+'…',flush=True)
    try:
        yield
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(label+'超时（'+str(error.timeout)+' 秒）；已有配置和席位保留，请重新运行原接入命令继续，勿重复创建席位') from None
    except (urllib.error.URLError,TimeoutError) as error:
        raise RuntimeError(label+'失败：'+installation_error(error)) from None

def choose(label,candidates,validator):
    candidates=list(dict.fromkeys(str(x) for x in candidates if validator(Path(x))))
    if len(candidates)==1:
        value=candidates[0];print(label+'：'+value)
        return Path(value)
    if candidates:
        print(label+'候选：')
        for i,value in enumerate(candidates,1):print(str(i)+'. '+value)
        raw=input('输入序号，或填写绝对路径：').strip()
        if raw.isdigit() and 1<=int(raw)<=len(candidates):return Path(candidates[int(raw)-1])
    else:raw=input('请输入'+label+'的绝对路径：').strip()
    path=Path(raw).expanduser()
    if not path.is_absolute() or not validator(path):raise RuntimeError(label+'无效，请准备后重新执行')
    return path.resolve()

def scan(roots,max_depth=3):
    found=[];seen=set()
    for root in roots:
        if not root.is_dir():continue
        root=root.resolve()
        for current,dirs,_ in os.walk(root):
            path=Path(current)
            if path in seen:dirs[:]=[];continue
            seen.add(path);found.append(path)
            dirs[:]=[d for d in dirs if not d.startswith('.') and d not in ('node_modules','build','dist','target')]
            if len(path.relative_to(root).parts)>=max_depth:dirs[:]=[]
            if len(found)>=3000:return found
    return found

def download(url,limit):
    with setup_step('下载 '+urllib.parse.urlsplit(url).path):
        with urllib.request.urlopen(url,timeout=30) as r:data=r.read(limit+1)
    if len(data)>limit:raise RuntimeError('下载文件超过大小限制')
    return data

def secure_bundle_directory(path):
    """Bootstrap ACLs before importing an installed package, including on reuse.

    Python 3.13+ creates mode-0700 Windows temp directories with owner-only
    ACLs. An elevated install may have Administrators as owner, which excludes
    the same user's unelevated logon task. chmod does not fix that DACL.
    This bootstrap cannot depend on platform_support in the unreadable bundle.
    """
    path=Path(path)
    if path.is_symlink() or (sys.platform=='win32' and getattr(path.lstat(),'st_file_attributes',0)&0x400):
        raise RuntimeError('接入桥安装目录不能是链接或目录联接')
    if sys.platform!='win32':return
    script="""[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$ErrorActionPreference='Stop';
$p=$env:PAPERCLIP_ACL_PATH;$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User;
$directory=[IO.DirectoryInfo]::new($p);
$owner=$directory.GetAccessControl([Security.AccessControl.AccessControlSections]::Owner).GetOwner([Security.Principal.SecurityIdentifier]).Value;
if($owner -notin @($sid.Value,'S-1-5-18','S-1-5-32-544')){throw 'Seat package directory has another owner'};
$acl=$directory.GetAccessControl([Security.AccessControl.AccessControlSections]::Access);
$acl.SetAccessRuleProtection($true,$false);
foreach($rule in @($acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]))){$acl.RemoveAccessRuleSpecific($rule)};
foreach($who in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))){
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($who,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))};
$directory.SetAccessControl($acl)"""
    try:
        subprocess.run(['powershell.exe','-NoProfile','-NonInteractive','-Command',script],
                       env=dict(os.environ,PAPERCLIP_ACL_PATH=str(path.resolve())),
                       stdin=subprocess.DEVNULL,capture_output=True,encoding='utf-8',errors='replace',
                       check=True,timeout=30,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    except subprocess.CalledProcessError:
        raise RuntimeError('Windows 接入桥安装目录权限核验失败；请核对目录所有者，未允许其他用户访问：'+str(path)) from None

def install_bundle(server,install_root):
    manifest=json.loads(download(server+'/dsp7-bridge-manifest.json',4096))
    digest=manifest['sha256']
    if len(digest)!=64 or any(x not in '0123456789abcdef' for x in digest):raise RuntimeError('安装包摘要无效')
    expected=os.environ.get('PAPERCLIP_UPGRADE_TARGET_SHA256') or os.environ.get('PAPERCLIP_AUTO_UPGRADE_SHA256')
    if expected and digest!=expected:raise RuntimeError('自动升级目标已变化，本次延后；保留当前版本')
    archive=download(server+'/dsp7-bridge.zip',10*1024*1024)
    if hashlib.sha256(archive).hexdigest()!=digest:raise RuntimeError('安装包版本正在更新或摘要不一致，请稍后重试')
    # Version directories are immutable: never overwrite a running client.
    import io
    install_root.mkdir(parents=True,exist_ok=True,mode=0o700)
    secure_bundle_directory(install_root)
    dest=install_root/digest[:16]
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        if set(z.namelist())!=FILES or len(z.namelist())!=len(FILES) or sum(x.file_size for x in z.infolist())>20*1024*1024:raise RuntimeError('安装包内容无效')
        if dest.exists():
            secure_bundle_directory(dest)
            if dest.is_symlink() or any((dest/name).is_symlink() or not (dest/name).is_file() or (dest/name).read_bytes()!=z.read(name) for name in FILES):raise RuntimeError('已有版本目录内容不完整或已修改，请先保留该目录并联系管理员核对')
            # Older installers did not write a version receipt; code files stay untouched.
            (dest/'.bundle-sha256').write_text(digest,encoding='utf-8')
            return dest
        staging=Path(tempfile.mkdtemp(prefix='.download-',dir=install_root))
        try:
            secure_bundle_directory(staging)
            for item in z.infolist():
                path=staging/item.filename
                path.write_bytes(z.read(item));path.chmod(0o700 if item.filename=='claude-interactive-wrapper' else 0o600)
            (staging/'.bundle-sha256').write_text(digest,encoding='utf-8')
            staging.rename(dest)
        finally:
            if staging.exists():shutil.rmtree(staging)
    return dest

def jira_credentials(root,config_root,explicit=None,interactive=True):
    if explicit:
        path=Path(explicit).expanduser().resolve(strict=True)
        from platform_support import credential_private
        if not credential_private(path):raise RuntimeError('Jira 凭证文件必须仅当前用户可读（Windows 请检查文件安全权限）')
        value=json.loads(path.read_text(encoding='utf-8'))
        if not value.get('base_url') or not value.get('token'):raise RuntimeError('Jira 凭证文件格式无效')
        return path
    from pilot import load_module
    module=load_module('quick_jira',root/'harness/scripts/jira_confirmation.py')
    try:base,token=module.resolve_jira_config()
    except Exception:
        print('没有发现现有 Jira 凭证。可填写权限 0600 的 JSON 文件路径，或直接回车跳过，接入后在网页“Jira 自动执行规则”配置地址和 PAT。')
        if not interactive:return None
        selected=input('Jira 凭证文件路径（可回车跳过）：').strip()
        return jira_credentials(root,config_root,selected) if selected else None
    from pilot import atomic_json
    path=config_root/'jira-credential.json';atomic_json(path,{'base_url':base,'token':token});path.chmod(0o600)
    print('已使用本机现有 Jira 配置，凭证不会上传。');return path

def existing_bridge(root,previous):
    local_file=root/'.harness-local.json'
    local=json.loads(local_file.read_text(encoding='utf-8')) if local_file.is_file() else {}
    explicit=os.environ.get('HARNESS_PAPERCLIP_BRIDGE') or (previous.get('quick_setup') or {}).get('bridge') or local.get('paperclipBridgeRoot')
    candidates=[Path(explicit).expanduser()] if explicit else [root.parent/'paperclip-dsp7-integration']
    if sys.platform=='win32':
        for candidate in candidates:
            if candidate.is_dir():secure_bundle_directory(candidate)
    valid=[p.resolve() for p in candidates if (p/'pilot.py').is_file() and (p/'seats.py').is_file()]
    if not valid:
        print('已发现旧席位配置，但没有找到接入桥。请选择这台电脑原有的接入桥目录。')
        return choose('Paperclip 接入桥',[],lambda p:(p/'pilot.py').is_file() and (p/'seats.py').is_file())
    return valid[0]

def installation_error(error):
    # Report local causes without dumping configs, HTTP response bodies or keys.
    import re
    if isinstance(error,KeyboardInterrupt):return '接入已取消，已有配置保留。'
    # HTTPError is a URLError too: a rejected request is not a connection failure.
    if isinstance(error,urllib.error.HTTPError):
        if urllib.parse.urlsplit(error.filename or '').path == '/api/dsp7-quick-enroll/inspect' and error.code == 409:
            return '已有席位与邀请的负责人或运行器不匹配（HTTP 409），请管理员核对原席位。'
        if (urllib.parse.urlsplit(error.filename or '').path == '/api/dsp7-quick-enroll/inspect'
                and error.code in (403,410)):
            return '接入码无效或已过期（HTTP '+str(error.code)+'）。请在网站“席位 → 接入我的电脑”重新生成接入命令，并在 15 分钟内执行；已有配置和席位保留。'
        return '网站请求失败（HTTP '+str(error.code)+'）。请核对服务端、代理及接入码有效期；已有配置保留。'
    if isinstance(error,(urllib.error.URLError,TimeoutError)):
        reason=error.reason if isinstance(error,urllib.error.URLError) else error
        if isinstance(reason,socket.gaierror):detail='地址解析失败'
        elif isinstance(reason,ConnectionRefusedError):detail='连接被拒绝，请检查服务和端口'
        elif isinstance(reason,TimeoutError):detail='连接或读取超时，请检查网络、端口和防火墙'
        elif isinstance(reason,ssl.SSLCertVerificationError):detail='HTTPS 证书校验失败，请检查证书信任链'
        elif isinstance(reason,ConnectionResetError):detail='连接被重置，请检查服务、代理和防火墙'
        else:detail='网络连接失败'
        code=getattr(reason,'winerror',None) or getattr(reason,'errno',None)
        if isinstance(code,int):detail+='（系统错误码 '+str(code)+'）'
        # Never print raw exception reasons, proxy URLs, response bodies or codes.
        proxy_hint=''
        if any(key in urllib.request.getproxies() for key in ('http','https','all')):
            proxy_hint='检测到 Python 代理配置；PowerShell 下载成功不代表 Python 能连接，请核对该内网地址的代理绕过规则。'
        return detail+'。'+proxy_hint+'已有配置保留。'
    if isinstance(error,FileNotFoundError):return '缺少文件：'+str(error.filename or '未指定路径')+'。请核对已有席位配置中的目录。'
    if isinstance(error,PermissionError):return '无法读取或写入本机文件，请核对当前用户的文件权限。'
    if isinstance(error,json.JSONDecodeError):return '本机配置不是有效 JSON，请检查最近提示的配置文件。'
    if isinstance(error,ModuleNotFoundError):return '接入桥或 Harness 依赖模块缺失：'+str(error.name)+'。请核对接入桥目录和 Python 环境。'
    if isinstance(error,subprocess.CalledProcessError):
        command=error.cmd if isinstance(error.cmd,(list,tuple)) else []
        if any(Path(str(part)).name in ('install_service.py','install_launchagent.py') for part in command):
            diagnostic=error.stderr or ''
            if isinstance(diagnostic,bytes):diagnostic=diagnostic.decode('utf-8',errors='replace')
            for line in str(diagnostic).splitlines():
                if line.startswith('PAPERCLIP_SERVICE_ERROR: '):
                    try:
                        message=str(json.loads(line.split(': ',1)[1])['message'])[:600]
                        return re.sub(r'pcp_[A-Za-z0-9_-]+|Bearer\s+\S+|[a-fA-F0-9]{64}', '[已隐藏]',message)
                    except (ValueError,KeyError,TypeError):pass
            return '后台服务安装或启动失败（退出码 '+str(error.returncode)+'）。请核对当前用户的计划任务权限与启动日志；已有席位配置保留。'
        return '接入准备步骤执行失败（退出码 '+str(error.returncode)+'）；请核对前面的具体错误，不能据此判断后台服务安装失败。'
    if type(error).__name__=='BridgeError' or isinstance(error,RuntimeError):
        message=str(error)[:600]
        http=re.search(r'HTTP (\d{3})',message)
        if http and type(error).__name__=='BridgeError':return '网站请求失败（HTTP '+http.group(1)+'）。请检查登录授权、接入码有效期和已有席位登记；现有配置保留。'
        message=re.sub(r'pcp_[A-Za-z0-9_-]+|Bearer\s+\S+|[a-fA-F0-9]{64}', '[已隐藏]',message)
        return message
    return '接入未完成（'+type(error).__name__+'）。请核对本机配置，已有席位配置保留。'

WINDOWS_INSTALL_CLI = r"""
$ErrorActionPreference='Stop';
$stage='FILES';
try {
$entry=$env:PAPERCLIP_SEAT_ENTRY;
$bytes=[Convert]::FromBase64String($env:PAPERCLIP_SEAT_LAUNCHER);
$old=[Convert]::FromBase64String($env:PAPERCLIP_SEAT_PREVIOUS);
if(-not (Test-Path -LiteralPath $env:PAPERCLIP_SEAT_PYTHON -PathType Leaf) -or
   -not (Test-Path -LiteralPath $env:PAPERCLIP_SEAT_SCRIPT -PathType Leaf)){
    throw 'Seat Python or harness_entry.py is missing'
};
$stage='OWNERSHIP';
if(Test-Path -LiteralPath $entry){
    $existing=[Convert]::ToBase64String([IO.File]::ReadAllBytes($entry));
    if($existing -ne [Convert]::ToBase64String($bytes) -and $existing -ne [Convert]::ToBase64String($old)){
        throw 'Refusing to overwrite an unmanaged seat command'
    }
};
$stage='WRITE';
[IO.Directory]::CreateDirectory($env:PAPERCLIP_SEAT_BIN) | Out-Null;
[IO.File]::WriteAllBytes($entry,$bytes);
if([Convert]::ToBase64String([IO.File]::ReadAllBytes($entry)) -ne $env:PAPERCLIP_SEAT_LAUNCHER){
    throw 'Seat command readback mismatch'
};
# Environment.SetEnvironmentVariable(..., 'User') synchronously broadcasts to
# every desktop window and can exceed 30 seconds. Commit the raw registry value
# without broadcasting; preserve expandable references and the existing type.
$stage='PATH';
$key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment');
try {
    $p=[string]$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);
    if($env:PAPERCLIP_SEAT_BIN -notin ($p -split ';')){
        $kind=[Microsoft.Win32.RegistryValueKind]::ExpandString;
        if($key.GetValueNames() -contains 'Path'){$kind=$key.GetValueKind('Path')};
        $key.SetValue('Path',($p.TrimEnd(';')+';'+$env:PAPERCLIP_SEAT_BIN).TrimStart(';'),$kind)
    };
    $saved=[string]$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);
    if($env:PAPERCLIP_SEAT_BIN -notin ($saved -split ';')){throw 'User PATH verification failed'}
} finally {$key.Dispose()};
# This child cannot update the parent terminal. Verify discovery locally and
# print the absolute invocation for that still-open terminal.
$env:Path=$env:PAPERCLIP_SEAT_BIN+';'+$env:Path;
$stage='DISCOVERY';
$resolved=@(Get-Command ([IO.Path]::GetFileName($entry)) -CommandType Application -ErrorAction Stop)[0];
if($resolved.Path -ne $entry){throw 'Seat command resolves to another path'};
$stage='EXECUTION';
# PowerShell's implicit .cmd launch runs cmd.exe AutoRun, which may print a
# code-page banner (or change the environment) before the probe. /d suppresses
# AutoRun while still executing the real launcher. Expand the entry only inside
# cmd's quoted argument so Unicode, spaces, percent and ampersands stay literal.
$probe=@(& ([IO.Path]::Combine($env:SystemRoot,'System32\cmd.exe')) /d /s /c '""%PAPERCLIP_SEAT_ENTRY%" --verify-seat-launcher"');
if($LASTEXITCODE -ne 0 -or $probe.Count -ne 1 -or $probe[0] -ne 'PAPERCLIP_SEAT_LAUNCHER_OK'){
    throw 'Seat command execution verification failed'
};
} catch {
    [Console]::Error.WriteLine('PAPERCLIP_SEAT_CLI_ERROR:'+$stage);
    exit 1
}
"""


# Broadcast is advisory: old parent terminals cannot be changed by the installer.
# Keep this in a separate, bounded child so unresponsive windows never invalidate
# an already-written and verified launcher or block enrollment.
WINDOWS_NOTIFY_PATH = r"""
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SeatEnvironmentNotification {
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern IntPtr SendMessageTimeout(IntPtr window, uint message,
        UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
}
'@;
[UIntPtr]$result=[UIntPtr]::Zero;
[void][SeatEnvironmentNotification]::SendMessageTimeout([IntPtr]0xffff,0x1a,[UIntPtr]::Zero,'Environment',2,100,[ref]$result);
"""


def install_cli(root,bridge,previous_bridge=None):
    from seat_profiles import default_config, service_suffix
    # Keep the named command and also provide a selector when no default
    # profile exists. Never take ownership of a pre-existing user command.
    default = default_config()
    marker = default.parent / 'cli-router.json'
    named = bool(service_suffix())
    windows = sys.platform == 'win32'
    generic = (Path(os.environ.get('LOCALAPPDATA',str(Path.home())))/'ZhiyanSeat/bin/harness.cmd'
               if windows else Path.home()/'.local/bin/harness')
    previous_router = None
    if not named and marker.is_file() and not marker.is_symlink():
        previous_router = Path(json.loads(marker.read_text(encoding='utf-8'))['bridge'])
    if not named:
        _install_launcher(root, bridge, previous_bridge or previous_router, False)
        marker.unlink(missing_ok=True)
        return
    _install_launcher(root, bridge, previous_bridge, True)
    if default.exists() or generic.is_symlink() or generic.exists():
        return
    default.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    _install_launcher(root, bridge, previous_router, False)
    durable_json(marker, {'bridge':str(bridge)})


def _install_launcher(root,bridge,previous_bridge,named):
    if sys.platform=='darwin':
        try:
            result=subprocess.run([sys.executable,str(bridge/'mac_notifications.py'),'--install'],capture_output=True,timeout=65)
            if result.returncode:print('提示：通知工具安装未完成。可安装 terminal-notifier 后启用点击定位；提醒仍会发送。')
        except subprocess.SubprocessError:
            print('提示：通知工具安装超时，提醒保留；安装 terminal-notifier 后启用点击定位。')
    if sys.platform=='win32':
        from platform_support import private_directory,powershell
        from seat_profiles import cli_name,config_path
        # Store Python may virtualize LocalAppData writes. The command must be
        # created and verified in the native shell's filesystem view.
        bin_root=Path(os.environ.get('LOCALAPPDATA',str(Path.home())))/'ZhiyanSeat'/'bin'
        entry=bin_root/((cli_name() if named else 'harness')+'.cmd')
        def cmd_path(value):return str(value).replace('%','%%')
        environment=('set "DSP7_BRIDGE_CONFIG='+cmd_path(config_path())+'"\r\n') if named else ''
        launcher='@echo off\r\nsetlocal DisableDelayedExpansion\r\nchcp 65001 >nul\r\n'+environment+'"'+cmd_path(sys.executable)+'" "'+cmd_path(bridge/'harness_entry.py')+'" %*\r\n'
        old_launcher=launcher.replace(cmd_path(bridge/'harness_entry.py'),cmd_path(previous_bridge/'harness_entry.py')) if previous_bridge else launcher
        encode=lambda text:base64.b64encode(text.encode('utf-8')).decode('ascii')
        env=dict(os.environ,PAPERCLIP_SEAT_BIN=str(bin_root),PAPERCLIP_SEAT_ENTRY=str(entry),
                 PAPERCLIP_SEAT_LAUNCHER=encode(launcher),PAPERCLIP_SEAT_PREVIOUS=encode(old_launcher),
                 PAPERCLIP_SEAT_PYTHON=sys.executable,PAPERCLIP_SEAT_SCRIPT=str(bridge/'harness_entry.py'))
        try:
            powershell(WINDOWS_INSTALL_CLI,env=env)
        except subprocess.CalledProcessError as error:
            # Only expose our fixed stage codes, never arbitrary child output.
            stages={'FILES':'Python 或接入桥文件不可访问','OWNERSHIP':'已有入口与本次或已登记旧版内容不一致，未覆盖',
                    'WRITE':'入口文件写入或回读失败','PATH':'用户 PATH 保存或回读失败',
                    'DISCOVERY':'命令搜索结果与安装路径不一致','EXECUTION':'入口启动或探针输出校验失败'}
            diagnostic=error.stderr or ''
            if isinstance(diagnostic,bytes):diagnostic=diagnostic.decode('utf-8',errors='replace')
            stage=next((code for code in stages if 'PAPERCLIP_SEAT_CLI_ERROR:'+code in diagnostic),None)
            detail=('（'+stage+'）：'+stages[stage]) if stage else ''
            raise RuntimeError('Windows 命令入口安装或验证失败'+detail+'。已有席位保留，不能视为安装完成。') from None
        try:
            powershell(WINDOWS_NOTIFY_PATH,timeout=3)
        except (subprocess.TimeoutExpired,subprocess.CalledProcessError,OSError):
            print('提示：用户 PATH 已保存；桌面环境刷新未完成，不影响安装。若新终端仍找不到命令，请注销并重新登录，或使用下面的完整路径。')
        print('已通过原生 PowerShell 安装并验证 '+entry.name+'，用户 PATH 已配置。')
        print('当前终端可能尚未刷新 PATH。请完全退出终端后重新打开，或立即执行：')
        print('& "'+str(entry)+'" doctor')

    else:
        import shlex
        from seat_profiles import cli_name,config_path
        bin_root=Path.home()/'.local/bin';bin_root.mkdir(parents=True,exist_ok=True);entry=bin_root/(cli_name() if named else 'harness')
        def launcher_for(target):
            environment=('env DSP7_BRIDGE_CONFIG='+shlex.quote(str(config_path()))+' ') if named else ''
            return '#!/bin/sh\n# Zhiyan personal seat command; managed by quick_install.py\nexec '+environment+shlex.quote(sys.executable)+' '+shlex.quote(str(target/'harness_entry.py'))+' "$@"\n'
        launcher=launcher_for(bridge)
        if entry.is_symlink():
            if entry.resolve()!=(root/'harness/bin/harness').resolve():raise RuntimeError('harness 链接指向其他工程，不覆盖未知命令')
        elif entry.exists() and entry.read_text(encoding='utf-8') not in (launcher,launcher_for(previous_bridge) if previous_bridge else launcher):
            raise RuntimeError('harness 命令不是已登记的入口，不覆盖未知命令')
        temporary=entry.with_name(entry.name+'.install-tmp');temporary.write_text(launcher,encoding='utf-8');temporary.chmod(0o700);os.replace(temporary,entry)

def finish_setup(b,bridge,no_service):
    with setup_step('安装本机 harness 命令'):
        install_cli(b.root,bridge)
    from seats import command
    pending=b.cfg.get('quick_setup') or {}
    if not b.cfg.get('seat_runtime'):
        if not pending:raise RuntimeError('本机缺少完整登记信息，请管理员核对现有席位')
        cli=['seat','register','--environment',pending['environment']]
        if b.cfg.get('runtime_kind')!='deepseek':
            cli+=['--claude',pending['claude']]
            cli+=['--settings',pending['settings']] if pending.get('settings') else ['--use-default-settings']
        with setup_step('登记本机运行配置'):
            command(b,cli)
    with setup_step('核验席位连接及运行配置'):
        command(b,['seat','check'])
    from harness_auto_registration import refresh
    try:
        with setup_step('登记默认 Harness 能力'):
            refresh(b)
    except (RuntimeError, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        print('默认 Harness 能力尚未登记：请核对所选目录中的原生技能文件与客户端版本；上线空闲后会自动重试，手动登记时，在「设备与诊断 → 本机 Harness 能力」找到对应用途，点击「登记」或「更新登记」，再点击「生成选目录命令」，复制到该席位电脑执行。')
    if not no_service:
        if sys.platform == 'linux' and b.cfg.get('headless'):
            print('请确认席位用户已启用 systemd linger，以便退出登录和重启后继续运行。')
        with setup_step('安装并核验后台自动上线服务'):
            subprocess.run([sys.executable,str(bridge/'install_service.py')],check=True)
    else:print("未启用登录后自动上线（已选择手动运行）；不会停用已有后台服务。")


def main(argv=None, *, enrollment_code=None, seat_name=None, receipt=None):
    parser=argparse.ArgumentParser();parser.add_argument('--server',required=True);parser.add_argument('--code');parser.add_argument('--config',type=Path);parser.add_argument('--harness',type=Path);parser.add_argument('--jira-credential-file');parser.add_argument('--no-service',action='store_true');parser.add_argument('--upgrade',action='store_true');parser.add_argument('--all-seats',action='store_true');parser.add_argument('--this-seat',action='store_true');parser.add_argument('--agent-id')
    parser.add_argument('--headless', action='store_true', help='在 Linux 上用后台伪终端执行分析及交付链任务')
    args=parser.parse_args(argv)
    if args.headless and sys.platform != 'linux':
        raise RuntimeError('无桌面运行仅支持 Linux 服务器')
    if enrollment_code is not None:args.code=enrollment_code
    if sys.version_info<(3,9):raise RuntimeError('需要 Python 3.9 或更新版本')
    server=args.server.rstrip('/');parsed=urllib.parse.urlsplit(server)
    if parsed.scheme not in ('http','https') or not parsed.hostname or parsed.username or parsed.password or parsed.path not in ('','/') or parsed.query or parsed.fragment:raise RuntimeError('网站地址无效')
    if sys.platform not in ('darwin','linux','win32'):raise RuntimeError('当前安装器支持 macOS、Linux 和 Windows')
    if sys.platform=='win32':
        if sys.version_info<(3,10) or sys.getwindowsversion().build<17763:raise RuntimeError('Windows 需要 Python 3.10+ 与 Windows 10 1809+／Windows 11')
        try:import winpty
        except ImportError:raise RuntimeError('请从网页选择 Windows 并使用 PowerShell 安装命令，以安装 pywinpty 终端依赖') from None
    # Inspect the invitation before reusing any local identity. A different
    # company gets its own private directory and login service.
    bootstrap=install_bundle(server,Path.home()/'.local/share/paperclip/bridge')
    sys.path.insert(0,str(bootstrap))
    if args.code:
        from platform_support import private_directory, fcntl
        invite_id, token = args.code.split(':', 1)
        uuid.UUID(invite_id)
        if len(token) != 64 or any(c not in '0123456789abcdef' for c in token):
            raise RuntimeError('邀请格式无效')
        journal = enrollment_journal(server, invite_id)
        directory = journal.parent
        private_directory(directory)
        with (directory.parent / 'install.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if journal.exists():
                if receipt is not None: receipt['enrollmentOutcome'] = 'recovered'
                return complete_claim(journal, server, args, receipt)
            return install_seat(args, server, bootstrap, seat_name, journal, receipt)
    return install_seat(args, server, bootstrap, seat_name, None, receipt)


def inspect_invite(server, invite_id, token, **options):
    request = urllib.request.Request(server+'/api/dsp7-quick-enroll/inspect',
        data=json.dumps({'invitationId':invite_id,'token':token,**options}).encode(),
        headers={'Content-Type':'application/json'})
    with setup_step('检查接入码 /api/dsp7-quick-enroll/inspect'):
        with urllib.request.urlopen(request,timeout=20) as response:
            return json.load(response)


def install_seat(args, server, bootstrap, seat_name, journal, receipt):
    from seat_profiles import select_config,activate,readable_profiles,default_config
    target=None
    if args.code:
        invite_id,token=args.code.split(':',1);uuid.UUID(invite_id)
        if len(token)!=64 or any(x not in '0123456789abcdef' for x in token):raise RuntimeError('邀请格式无效')
        target=inspect_invite(server,invite_id,token)
        runtime_kind = target.get('runtimeKind', 'claude')
        if target.get('independent'):
            from seat_profiles import independent_config
            if args.config:
                raise RuntimeError('独立席位由安装器分配配置目录，请移除 --config')
            config = independent_config(server, target['companyId'], invite_id, runtime_kind)
            print('独立席位：' + target['seatName'])
        else:
            config = select_config(server, target['companyId'], args.config, runtime_kind, target.get('seatName'))
        if not config.exists():
            for other in journal.parent.parent.glob('*/*.json'):
                record = json.loads(other.read_text(encoding='utf-8'))
                if record.get('config') == str(config):
                    raise RuntimeError('此目录有未完成的接入，请先用原命令恢复登记')
        print('目标组织：' + target['companyName'])
    elif args.agent_id:
        matches=[p for p,cfg in readable_profiles() if cfg['agent_id']==args.agent_id and cfg['paperclip_url'].rstrip('/')==server]
        if len(matches)!=1:raise RuntimeError('本机没有唯一匹配的席位配置，请核对席位编号')
        config=matches[0]
    else:config=args.config or Path(os.environ.get('DSP7_BRIDGE_CONFIG') or default_config())
    from device_upgrade import seat_scoped_environment
    if args.all_seats:
        if not args.upgrade or args.code or args.agent_id or args.config or args.this_seat or seat_scoped_environment():
            raise RuntimeError('--all-seats 仅用于当前用户同一网站的统一升级，不能与席位选择或接入码混用')
        if os.environ.get('HARNESS_PAPERCLIP_BRIDGE'):
            raise RuntimeError('请先取消 HARNESS_PAPERCLIP_BRIDGE 环境变量，避免升级后仍使用旧桥')
        from device_upgrade import upgrade_all
        upgrade_all(server, bootstrap, no_service=args.no_service)
        return
    activate(config)
    if config.exists():
        print('发现已有席位配置，正在检查并复用：'+str(config))
        previous=json.loads(config.read_text(encoding='utf-8'))
        if args.headless and not previous.get('headless'):
            raise RuntimeError('已有席位使用桌面终端，请选择新增独立席位或复用原终端模式')
        if target and target.get('runtimeKind','claude') != previous.get('runtime_kind','claude'):
            raise RuntimeError('这台电脑已有其他运行器的席位，请在新席位电脑执行邀请')
        if not previous.get('harness_root'):raise RuntimeError('已有席位配置缺少 harness_root，请核对配置文件')
        if previous.get('paperclip_url','').rstrip('/')!=server:raise RuntimeError('已有席位连接的是其他网站，请使用原网站或单独配置，不覆盖现有席位')
        root=Path(previous['harness_root']).expanduser()
        if target:
            verified = inspect_invite(server, invite_id, token, existingSeatId=previous['agent_id'])
            if verified.get('reusableSeatId') != previous['agent_id']:
                raise RuntimeError('平台未确认已有席位与邀请负责人匹配，请更新平台后重试')
            if args.harness and root.resolve() != args.harness.expanduser().resolve():
                raise RuntimeError('已有席位的 Harness 目录与请求不同，请核对原席位或单独登记能力')
        if not root.is_dir():raise RuntimeError('已有席位的 Harness 工程目录不存在：'+str(root))
        bridge=existing_bridge(root,previous)
        pending_setup=bool(not previous.get('seat_runtime') and previous.get('quick_setup') and previous.get('execution_transport')=='outbound')
        from device_upgrade import seat_scoped_environment
        if args.upgrade and not pending_setup and not args.this_seat and not seat_scoped_environment():
            if os.environ.get('HARNESS_PAPERCLIP_BRIDGE'):
                raise RuntimeError('请先取消 HARNESS_PAPERCLIP_BRIDGE 环境变量，避免升级后仍使用旧桥')
            from device_upgrade import upgrade_all
            upgrade_all(server, bootstrap, no_service=args.no_service)
            return
        if args.upgrade or pending_setup:
            if os.environ.get('HARNESS_PAPERCLIP_BRIDGE'):raise RuntimeError('请先取消 HARNESS_PAPERCLIP_BRIDGE 环境变量，避免升级后仍使用旧桥')
            new_bridge=bootstrap
            sys.path.insert(0,str(new_bridge))
            from seat_upgrade import upgrade
            if pending_setup:print('发现未完成的首次接入：保留原席位，先更新接入桥，再继续运行配置登记和服务安装。')
            # An incomplete first setup has no registered runtime yet. Switch
            # the bridge using the guarded upgrade path, then finish enrollment
            # before installing/starting its service.
            with setup_step('更新接入桥并保留原席位身份'):
                upgrade(config,root,bridge,new_bridge,install_cli=install_cli,no_service=True if pending_setup else args.no_service,agent_id=args.agent_id)
            if not pending_setup:return
            bridge=new_bridge
        print('使用已有接入桥：'+str(bridge));sys.path.insert(0,str(bridge))
        if sys.platform=='win32':
            from platform_support import private_directory
            private_directory(config.parent)
        from pilot import Bridge
        from seats import command
        with setup_step('校验本机席位凭据权限'):
            b=Bridge(config)
        if b.cfg.get('execution_transport')=='outbound':finish_setup(b,bridge,args.no_service)
        else:command(b,['seat','check'])
        if receipt is not None: receipt['enrollmentOutcome'] = 'reused'
        print('这台电脑已接入，复用原席位。')
        return config
    if args.upgrade:raise RuntimeError('当前操作系统用户尚未注册席位，请从网页复制首次接入命令。')
    if not args.code:raise RuntimeError('请从网页“接入我的电脑”复制安装命令')
    invite_id,token=args.code.split(':',1);uuid.UUID(invite_id)
    if len(token)!=64 or any(x not in '0123456789abcdef' for x in token):raise RuntimeError('邀请格式无效')
    candidates=[] if args.harness else scan([Path.cwd(),Path.home()/'work',Path.home()/'projects'])
    root=choose('Harness 工程',([args.harness] if args.harness else [Path.cwd(),*candidates]),
                lambda p:(p/'harness/bin/harness').is_file() and
                ((p/'harness/seat.json').is_file() or (p/'harness/scripts/jira_confirmation.py').is_file()))
    if target.get('independent'):
        for other_path, other in readable_profiles():
            if other_path.resolve() == config.resolve() or not other.get('harness_root'):
                continue
            if Path(other['harness_root']).expanduser().resolve() == root.resolve():
                print('注意：此 Harness 目录已由席位 ' + str(other['agent_id']) +
                      ' 使用。若任务会写入该目录，请使用独立工作树，避免并发覆盖。', file=sys.stderr)
    from pilot import harness_seat_kind
    seat_kind=harness_seat_kind(root)
    # QA checkouts share the development CLI but publish their own native roles.
    if seat_kind == 'development' and target.get('independent'):
        from harness_capabilities import ROLE_SKILLS, inspect
        def has_skills(kind):
            return any((root/'.claude/skills'/skill/'SKILL.md').is_file() for skill in ROLE_SKILLS[kind].values())
        if has_skills('qa') and not has_skills('development'):
            inspect(root, 'qa')
            seat_kind = 'qa'
            print('已核验测试 Harness，将登记 QA 能力。')
    entry=root/'harness/scripts/harness_cli.py'
    if not entry.is_file() or 'cmd_paperclip_terminal' not in entry.read_text(encoding='utf-8'):raise RuntimeError('此 Harness 版本尚不支持 Paperclip 终端入口，请先更新 Harness')
    if seat_kind=='analysis':
        from harness_capabilities import inspect
        with setup_step('校验分析 Harness 能力'):
            inspect(root, 'analysis')
    elif sys.platform=='linux' and 'execution_transport' not in entry.read_text(encoding='utf-8'):raise RuntimeError('此 Harness 版本尚不支持 Linux 主动连接，请先更新 Harness')
    deepseek=target.get('runtimeKind','claude')=='deepseek'
    if not deepseek:
        executable=shutil.which('claude')
        claude=choose('Claude 可执行文件',([Path(executable)] if executable else []),lambda p:p.is_file() and os.access(p,os.X_OK))
        settings=root/'.claude/settings.local.json';settings=settings if settings.is_file() else None
    name=seat_name or (target.get('seatName') if target.get('independent') else None) or input('电脑席位名称（回车使用 '+Path.home().name+' 的电脑）：').strip() or Path.home().name+' 的电脑'
    if seat_name is None and input('确认使用以上本机路径和现有模型配置，连接 '+server+'？输入 yes：').strip().lower()!='yes':
        if target.get('independent'):
            raise RuntimeError('已取消当前席位接入，后续席位尚未执行。')
        print('已取消接入。')
        return
    bridge=install_bundle(server,Path.home()/'.local/share/paperclip/bridge');sys.path.insert(0,str(bridge))
    if sys.platform=='win32':
        from platform_support import private_directory
        private_directory(bridge.parent);private_directory(bridge);private_directory(config.parent)
    from seats import fingerprint,runtime_profile,command
    config.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    jira=jira_credentials(root,config.parent,args.jira_credential_file,interactive=seat_name is None) if seat_kind=='development' or args.jira_credential_file else None
    class Local:cfg={'harness_root':str(root)}
    profile={'harnessRoot':str(root),'bridgeRoot':str(bridge),'name':name}
    if deepseek:
        import deepseek_seat
        with setup_step('安装并校验本机 DeepSeek Harness'):
            python=deepseek_seat.install(config.parent)
            deepseek_seat.profile(root,config.parent,python,'pending')
        profile.update(runtimeKind='deepseek',sdkPython=python)
    else:
        with setup_step('校验本机 Claude 运行环境'):
            runtime_profile(Local(),str(claude),str(settings) if settings else None,'pending')
        profile.update(claudeCommand=str(claude),settingsFile=str(settings) if settings else None)
    from secrets import token_hex
    # Persist the identity and exact request before the server can consume the invite.
    durable_json(journal, {
        'config': str(config), 'companyId': target['companyId'], 'companyName': target['companyName'],
        'seatKind': seat_kind, 'headless': args.headless, 'jira': str(jira) if jira else None,
        'request': {'invitationId': invite_id, **({'independent': True} if target.get('independent') else {}),
                    'machine_id': str(uuid.uuid4()),
                    'machine_fingerprint': fingerprint(), 'profile': profile, 'recoverySecret': token_hex(32)},
    })
    if receipt is not None: receipt['enrollmentOutcome'] = 'created'
    return complete_claim(journal, server, args, receipt)


def durable_json(path, value):
    """A committed server claim must always have a recoverable local record."""
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=path.name+'.')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as output:
            json.dump(value, output, ensure_ascii=False)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        if os.name == 'posix':
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        Path(temporary).unlink(missing_ok=True)


def enrollment_journal(server, invite_id):
    from seat_profiles import default_config
    return default_config().parent / 'enrollments' / hashlib.sha256(server.encode()).hexdigest() / (str(uuid.UUID(invite_id))+'.json')


def complete_claim(journal, server, args, receipt):
    from seat_profiles import activate, select_config
    pending = json.loads(journal.read_text(encoding='utf-8'))
    request = pending['request']
    profile = request['profile']
    config = Path(pending['config'])
    if args.config and args.config.resolve() != config.resolve():
        raise RuntimeError('待恢复接入记录绑定了其他配置路径')
    if not request.get('independent') and not args.config and not config.exists():
        config = select_config(server, pending['companyId'], runtime_kind=profile.get('runtimeKind','claude'))
    activate(config)
    from pilot import Api, Bridge, atomic_json
    from seats import fingerprint
    root, bridge = Path(profile['harnessRoot']), Path(profile['bridgeRoot'])
    if request['machine_fingerprint'] != fingerprint() or (args.harness and args.harness.expanduser().resolve() != root.resolve()):
        raise RuntimeError('待恢复接入记录的电脑或 Harness 目录不匹配')
    existing = json.loads(config.read_text(encoding='utf-8')) if config.exists() else None
    if existing is not None and (existing.get('seat', {}).get('machine_id') != request['machine_id'] or
            existing.get('paperclip_url') != server or existing.get('company_id') != pending['companyId']):
        raise RuntimeError('本地已有其他席位身份，不能覆盖')
    response = Api(server+'/api','').request('POST','/dsp7-quick-enroll',
        {**request, 'token':args.code.split(':',1)[1]})
    if response['companyId'] != pending['companyId'] or (existing and response['agentId'] != existing['agent_id']):
        raise RuntimeError('服务端返回了不同的席位身份')
    from platform_support import private_directory
    private_directory(config.parent)
    credential=config.parent/'seat-credential.json'
    durable_json(credential,response)
    if existing is None:
        cfg = {
            'paperclip_url': server, 'company_id': response['companyId'], 'agent_id': response['agentId'],
            'credential_file': str(credential), 'seat_credential_file': str(credential),
            'database': str(config.parent/'bridge.sqlite3'), 'harness_root': str(root),
            'execution_transport': 'outbound', 'poll_seconds': 20, 'notifications': 'local',
            'auto_resume': False, 'same_session_resume': True, 'confirmation_wait_seconds': 3600,
            'web_jira_intake_enabled': True, 'paperclip_intake_user_ids': response['intakeUserIds'],
            'paperclip_replay_approver_user_ids': response['intakeUserIds'], 'jira_credential_file': pending['jira'],
            'intake_repository_roots': [str(root.parent)], 'intake_worktree_root': str(config.parent/'worktrees'),
            'project_repositories': {},
            'seat': {'agent_id': response['agentId'], 'machine_id': request['machine_id'],
                     'machine_fingerprint': request['machine_fingerprint'], 'name': response['name']},
        }
        if pending['seatKind'] in ('analysis', 'qa'):
            cfg.update(harness_seat_kind=pending['seatKind'], web_jira_intake_enabled=False)
        if pending.get('headless'):
            cfg['headless'] = True
        if request.get('independent'):
            cfg['enrollment_id'] = request['invitationId']
        cfg['company_name']=pending['companyName']
        cfg['quick_setup']={'bridge':str(bridge),'environment':response['environmentId']}
        if profile.get('runtimeKind')=='deepseek':
            cfg.update(runtime_kind='deepseek',sdk_python=profile['sdkPython'])
        else:
            cfg['quick_setup'].update(claude=profile['claudeCommand'],settings=profile['settingsFile'])
        durable_json(config,cfg)
    from seat_profiles import service_suffix
    if not service_suffix():
        local_file=root/'.harness-local.json';local=json.loads(local_file.read_text(encoding='utf-8')) if local_file.is_file() else {};local['paperclipBridgeRoot']=str(bridge);atomic_json(local_file,local)
    atomic_json(config.parent/'interactive-enabled.json',{'enabled':True})
    with setup_step('校验本机席位凭据权限'):
        b=Bridge(config)
    finish_setup(b,bridge,args.no_service)
    import seat_control
    seat_control.tick(b)
    print('接入完成！回到 '+server+' 的“席位”页面查看电脑在线状态。模型密钥保留本机，无需 SSH。')
    from seat_profiles import cli_name
    entry=cli_name()
    print('当前组织命令：'+entry+' online 上线 / '+entry+' offline 安全下线 / '+entry+' doctor 诊断 / '+entry+' upgrade 更新。')
    if args.no_service:print('尚未安装后台服务；稍后启用登录后自动上线请运行：'+entry+' service install。临时手动运行：'+sys.executable+' '+str(bridge/'pilot.py')+' --config '+str(config)+' watch')

    if receipt is None:
        journal.unlink()
    return config

if __name__=='__main__':
    try:main()
    except (Exception,KeyboardInterrupt) as error:
        print(installation_error(error),file=sys.stderr);sys.exit(2)
