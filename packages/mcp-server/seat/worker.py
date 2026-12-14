"""One JSON request per process. Each bridge import sees one seat identity."""
import json
import os
from pathlib import Path
import sys
import time
import hashlib
import subprocess
import uuid
from contextlib import contextmanager
from types import SimpleNamespace

from seat_profiles import activate, readable_profiles, default_config
from platform_support import fcntl, private_directory
from quick_install import durable_json, enrollment_journal, installation_error


def profiles(origin, errors=None):
    for path, cfg in readable_profiles(errors=errors):
        if cfg['paperclip_url'].rstrip('/') == origin:
            yield path, cfg


def operations(origin):
    return default_config().parent / 'mcp-operations' / hashlib.sha256(origin.encode()).hexdigest()


@contextmanager
def locked(path, blocking=True):
    with path.open('a') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        yield


def public_operation(record, directory):
    view = {k: record[k] for k in ('operationId', 'state', 'result', 'error') if k in record}
    if view['state'] in ('queued', 'running'):
        try:
            with locked(directory / 'run.lock', blocking=False):
                if view['state'] == 'running' or time.time() - record['queuedAt'] > 15:
                    view['state'] = 'interrupted'
        except BlockingIOError:
            pass
    return view


def enrollment_operation(request):
    origin = request['origin']
    starting = request['action'] == 'enroll'
    op_id = (request.get('seatId') or request.get('code', '').split(':')[0]) if starting else request['operationId']
    directory = operations(origin) / str(uuid.UUID(op_id))
    file = directory / 'state.json'
    if not starting and not file.exists():
        raise RuntimeError('本机没有此接入操作，请用 seat_inspect 查看记录')
    private_directory(directory)
    with locked(directory / 'state.lock'):
        record = json.loads(file.read_text(encoding='utf-8')) if file.exists() else None
        if record:
            view = public_operation(record, directory)
            if starting and record['options'] != {k:request.get(k) for k in ('path','name','autoOnline','seatId')}:
                retryable = view['state'] in ('failed','interrupted')
                can_change = ((retryable or view['state'] == 'succeeded') if request.get('seatId')
                              else retryable and not enrollment_journal(origin, op_id).exists())
                if not can_change:
                    raise RuntimeError('原接入操作参数不同，请按原操作编号查询')
            if view['state'] in ('queued','running') or not (starting or request.get('retry')):
                return view
            if view['state'] == 'succeeded' and not (starting and request.get('seatId')):
                return view
        if starting:
            record = {'operationId':op_id, 'request':request,
                      'options':{k:request.get(k) for k in ('path','name','autoOnline','seatId')}}
        record.update(state='queued', queuedAt=time.time())
        record.pop('error', None)
        durable_json(file, record)
        # The installer outlives a stdio client disconnect; its durable ID is the receipt.
        try:
            subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '--install', str(directory)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=os.name != 'nt',
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        except OSError:
            record.update(state='failed', error='无法启动席位安装进程')
            durable_json(file, record)
        return public_operation(record, directory)


def install_operation(directory):
    file = directory / 'state.json'
    with locked(directory / 'run.lock', blocking=False):
        with locked(directory / 'state.lock'):
            record = json.loads(file.read_text(encoding='utf-8'))
            if record['state'] != 'queued':
                return
            record['state'] = 'running'
            durable_json(file, record)
        claim = record['request']
        try:
            record['result'] = run({**record['request'], 'action':'install'})
            record['state'] = 'succeeded'
            del record['request']
        except Exception as error:
            record.update(state='failed', error=installation_error(error))
        with locked(directory / 'state.lock'):
            durable_json(file, record)
            if record['state'] == 'succeeded' and claim.get('code'):
                enrollment_journal(claim['origin'], record['operationId']).unlink(missing_ok=True)


def summary(cfg):
    return {"seatId": cfg["agent_id"], "companyId": cfg["company_id"],
            "companyName": cfg.get("company_name"), "harnessRoot": cfg.get("harness_root"),
            "runtimeKind": cfg.get("runtime_kind", "claude")}


def enrolled_status(cfg, wait=False):
    from seats import identity, seat_api
    seat = SimpleNamespace(cfg=cfg)
    api = seat_api(seat)
    base = "/agents/" + cfg["agent_id"]
    deadline = time.monotonic() + (20 if wait else 0)
    while True:
        presence = api.request("POST", base + "/dsp7-seat-status", identity(seat))
        if presence["online"] or time.monotonic() >= deadline:
            break
        time.sleep(2)
    return {**summary(cfg), **presence,
            "harness": api.request("GET", base + "/dsp7-harness-capabilities")}


def run(request):
    action, origin = request["action"], request["origin"]
    if action in ('enroll', 'enrollment_status'):
        return enrollment_operation(request)
    if action == "inspect":
        from service_status import status
        seats = []
        errors = []
        for path, cfg in profiles(origin, errors):
            activate(path)
            seat = summary(cfg)
            setup = cfg.get('quick_setup') or {}
            bridge = setup.get('bridge') if isinstance(setup, dict) else None
            if not isinstance(setup, dict) or (bridge is not None and not isinstance(bridge, str)):
                errors.append(str(path))
            elif bridge:
                seat['service'] = status(bridge)
            seats.append(seat)
        jobs = []
        for file in operations(origin).glob('*/state.json'):
            try:
                view = public_operation(json.loads(file.read_text(encoding='utf-8')), file.parent)
                jobs.append({'operationId':view['operationId'], 'state':view['state']})
            except (OSError, ValueError, KeyError):
                errors.append(str(file))
        result = {"seats": seats, "unreadableConfigs":errors, "enrollments":jobs}
        if request.get("path"):
            from harness_capabilities import inspect
            result["capability"] = inspect(request["path"], request["kind"], request["profile"])
        return result
    if action == "install":
        from quick_install import main
        args = ["--server", origin, "--harness", request["path"]]
        if not request["autoOnline"]:
            args.append("--no-service")
        if request.get("seatId"):
            args.extend(["--agent-id", request["seatId"]])
        root = default_config().parent
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        private_directory(root)
        with (root / "mcp-enrollment.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            receipt = {}
            path = main(args, enrollment_code=request.get("code"), seat_name=request["name"], receipt=receipt)
        cfg = json.loads(path.read_text(encoding="utf-8"))
        try:
            return {**receipt, **enrolled_status(cfg, wait=request["autoOnline"])}
        except Exception as error:
            return {**receipt, **summary(cfg), "online": None, "verificationError": installation_error(error)}
    matches = [(path, cfg) for path, cfg in profiles(origin) if cfg["agent_id"] == request["seatId"]]
    if len(matches) != 1:
        raise RuntimeError("未找到此网站对应的本机席位，请先调用 seat_inspect")
    path, cfg = matches[0]
    activate(path)
    if action == "identity":
        return summary(cfg)
    if action == "status":
        return enrolled_status(cfg)
    if action == "register":
        from harness_capabilities import inspect, register
        capability = inspect(request["path"], request["kind"], request["profile"])
        with (Path(cfg["database"]).parent / "config.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            current = json.loads(path.read_text(encoding="utf-8"))
            if any(current.get(k) != cfg.get(k) for k in ("paperclip_url", "company_id", "agent_id", "seat")):
                raise RuntimeError("席位身份已变化，请重新检查")
            return register(SimpleNamespace(cfg=current, config_path=path), capability)
    raise ValueError("未知席位工具")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == '--install':
        install_operation(Path(sys.argv[2]))
        sys.exit(0)
    # Some installer subprocesses inherit OS file descriptors directly.
    with os.fdopen(os.dup(1), "w", encoding="utf-8") as reply, open(os.devnull, "w") as silent:
        os.dup2(silent.fileno(), 1)
        os.dup2(silent.fileno(), 2)
        try:
            value = {"result": run(json.load(sys.stdin))}
        except BlockingIOError:
            value = {"error": "已有席位配置操作正在运行，请稍后重试"}
        except EOFError:
            value = {"error": "安装器需要本机输入，请核对 Harness 目录、Claude 可执行文件及已有接入桥路径"}
        except Exception as error:
            value = {"error": installation_error(error)}
        json.dump(value, reply, ensure_ascii=False)
