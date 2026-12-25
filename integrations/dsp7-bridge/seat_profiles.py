"""Local identities for one computer enrolled with multiple independent seats."""
from pathlib import Path
import hashlib
import json
import os
import uuid


def default_config():
    return Path.home()/'.config/paperclip-dsp7-bridge/config.json'


def config_path():
    return Path(os.environ.get('DSP7_BRIDGE_CONFIG') or default_config()).expanduser().resolve()


def organization_config(server, company_id):
    company_id = str(uuid.UUID(company_id))
    host = hashlib.sha256(server.rstrip('/').encode()).hexdigest()[:16]
    return default_config().parent/'organizations'/host/company_id/'config.json'


def configurations():
    base = default_config().parent
    paths = [default_config(), *sorted(base.glob('organizations/*/*/config.json')),
             *sorted(base.glob('organizations/*/*/deepseek/config.json')),
             *sorted(base.glob('organizations/*/*/seats/*/config.json'))]
    return [path for path in paths if path.is_file()]


def readable_profiles(paths=None, errors=None):
    for path in configurations() if paths is None else paths:
        try:
            cfg = json.loads(path.read_text(encoding='utf-8'))
            if not isinstance(cfg, dict) or not all(isinstance(cfg.get(k), str) and cfg[k]
                    for k in ('agent_id', 'company_id', 'paperclip_url')):
                raise ValueError('missing seat identity')
        except (OSError, ValueError):
            if errors is not None:
                errors.append(str(path))
            continue
        yield path, cfg


def independent_config(server, company_id, invitation_id, runtime_kind):
    # The invite id survives a lost POST response and is never a credential.
    for path, cfg in readable_profiles():
        if (cfg['paperclip_url'].rstrip('/') == server.rstrip('/') and cfg['company_id'] == company_id
                and cfg.get('enrollment_id') == invitation_id):
            return path
    if (runtime_kind == 'claude' and not default_config().exists() and
            not any((default_config().parent/'enrollments').glob('*/*.json'))):
        return default_config()
    base = organization_config(server, company_id).parent
    return base / 'seats' / str(uuid.UUID(invitation_id)) / 'config.json'


def select_config(server, company_id, explicit=None, runtime_kind='claude', seat_name=None):
    if runtime_kind not in ('claude', 'deepseek'):
        raise ValueError('未知的席位运行器')
    errors = []
    paths = [Path(explicit)] if explicit and Path(explicit).exists() else ([] if explicit else None)
    matches = []
    for path, cfg in readable_profiles(paths, errors):
        if cfg['paperclip_url'].rstrip('/') == server.rstrip('/') and cfg['company_id'] == company_id:
            if cfg.get('runtime_kind', 'claude') == runtime_kind:
                matches.append((path, cfg))
                continue
            if explicit:
                raise RuntimeError('指定配置属于其他运行器，不能覆盖')
        elif explicit:
            raise RuntimeError('指定配置属于其他组织或网站，不能覆盖；请取消 --config 后重试')
    if explicit and errors:
        raise RuntimeError('指定的席位配置损坏：' + errors[0])
    if len(matches) > 1:
        matches = [(path, cfg) for path, cfg in matches if cfg.get('seat', {}).get('name') == seat_name and seat_name]
        if len(matches) != 1:
            raise RuntimeError('同组织有多个席位，请填写要复用的准确席位名称，或选择新增独立席位')
    if matches:
        return matches[0][0]
    if runtime_kind == 'deepseek' and not explicit:
        return organization_config(server, company_id).parent / 'deepseek' / 'config.json'
    return Path(explicit) if explicit else (default_config() if not default_config().exists() else organization_config(server, company_id))


def service_suffix():
    path = config_path()
    return '' if path == default_config().resolve() else '-'+hashlib.sha256(str(path).encode()).hexdigest()[:16]


def service_label():
    return 'com.leo.paperclip-dsp7-bridge'+service_suffix()


def cli_name():
    return 'harness'+service_suffix()


def windows_watch_arguments(bridge):
    # Preserve the original default task's arguments for in-place compatibility.
    arguments='"'+str(Path(bridge)/'watch_windows.py')+'"'
    if service_suffix():arguments+=' --config "'+str(config_path())+'"'
    return arguments


def windows_task_root():
    return config_path().parent / 'windows-login'


def windows_task_arguments():
    return '-I "' + str(windows_task_root() / 'launcher.py') + '"'


def activate(path):
    os.environ['DSP7_BRIDGE_CONFIG'] = str(Path(path).expanduser().resolve())


def route_cli(argv):
    """Select before importing pilot, whose defaults are resolved at import time."""
    selector = None
    if argv[:1] == ['--seat']:
        if len(argv) < 3:
            raise RuntimeError('用法：harness --seat <席位名称或 UUID> <命令>')
        matches = [(path, cfg) for path, cfg in readable_profiles()
                   if argv[1] in (cfg['agent_id'], cfg.get('seat', {}).get('name'))]
        if len(matches) != 1:
            raise RuntimeError('未找到唯一的本机席位，请使用席位 UUID')
        path, cfg = matches[0]
        argv = argv[2:]
        for flag in ('--seat-id', '--agent-id'):
            if flag in argv and argv[argv.index(flag)+1:argv.index(flag)+2] != [cfg['agent_id']]:
                raise RuntimeError('命令中的席位编号不一致')
        activate(path)
        if argv[0] == 'upgrade' and '--this-seat' not in argv:
            argv.append('--this-seat')
        return argv
    if argv[:1] == ['--company']:
        if len(argv) < 3: raise RuntimeError('用法：harness --company <组织名称或 UUID> <命令>')
        selector = ('company', argv[1]); argv = argv[2:]
    else:
        for flag in ('--seat-id', '--agent-id'):
            if flag in argv:
                index = argv.index(flag)
                if index+1 < len(argv): selector = ('agent', argv[index+1])
    if selector:
        matches = []
        for path, cfg in readable_profiles():
            values = (cfg.get('company_id'), cfg.get('company_name')) if selector[0] == 'company' else (cfg.get('agent_id'),)
            if selector[1] in values: matches.append((path, cfg))
        if selector[0] == 'company' and len(matches) > 1:
            matches = [(path, cfg) for path, cfg in matches if cfg.get('runtime_kind', 'claude') == 'claude']
        if len(matches) != 1: raise RuntimeError('未找到唯一的本机组织席位，请核对组织名称或席位编号')
        activate(matches[0][0])
    return argv
