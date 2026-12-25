"""Managed personal CLI; domain commands continue to use the enrolled Harness."""
import os
import subprocess
import sys
from pathlib import Path
# Installer probe checks the real cmd -> Python -> bridge path without loading
# credentials, contacting the server, or requiring first enrollment to finish.
if sys.argv[1:] == ['--verify-seat-launcher']:
    print('PAPERCLIP_SEAT_LAUNCHER_OK')
    raise SystemExit(0)
from seat_profiles import activate, config_path, default_config, readable_profiles, route_cli
try:
    selected = sys.argv[1:2] in (['--seat'], ['--company']) or any(
        flag in sys.argv[1:] for flag in ('--agent-id', '--seat-id'))
    sys.argv = [sys.argv[0], *route_cli(sys.argv[1:])]
    if not selected and not os.environ.get('DSP7_BRIDGE_CONFIG') and not default_config().exists():
        profiles = list(readable_profiles())
        if len(profiles) > 1:
            raise RuntimeError('请使用 harness --seat <席位名称或 UUID> <命令> 选择席位')
        if profiles:
            activate(profiles[0][0])
            selected = True
    if selected:
        import json
        if any(arg == '--config' or arg.startswith('--config=') for arg in sys.argv[1:]):
            raise RuntimeError('选择席位后不能再指定 --config')
        cfg = json.loads(config_path().read_text(encoding='utf-8'))
        bridge = (cfg.get('quick_setup') or {}).get('bridge')
        if bridge:
            entry = (Path(bridge) / 'harness_entry.py').resolve()
            if not entry.is_file():
                raise RuntimeError('目标席位的接入桥不存在，请修复或升级该席位')
            if entry != Path(__file__).resolve():
                # Import pilot and lifecycle only in the selected version.
                command = [sys.executable, str(entry), *sys.argv[1:]]
                if os.name == 'nt':
                    raise SystemExit(subprocess.call(command))
                os.execv(sys.executable, command)
except (RuntimeError,OSError,ValueError) as e:
    print(str(e),file=sys.stderr);sys.exit(2)
from pilot import DEFAULT_CONFIG,read_json,BridgeError
if sys.argv[1:2] and (sys.argv[1] in {'online','offline','upgrade','service'} or sys.argv[1]=='doctor' and not any(x in sys.argv[2:] for x in ('--environment','--repo','-C','--clean-lastupdated'))):
    from seat_lifecycle import main
    main(sys.argv[1:])
elif sys.argv[1:2] == ['recover-delivery-stop']:
    from delivery_execution import recover_stop
    try:recover_stop(sys.argv[2:])
    except (BridgeError,OSError,ValueError) as e:
        print('停止回执补验失败：'+str(e),file=sys.stderr);sys.exit(2)
elif sys.argv[1:2]==['capability']:
    from harness_capabilities import main
    try:main(sys.argv[2:])
    except (BridgeError,OSError,ValueError) as e:
        print('Harness 能力登记失败：'+str(e),file=sys.stderr);sys.exit(2)
elif sys.argv[1:2]==['phase']:
    sys.argv=[sys.argv[0],*sys.argv[2:]]
    if sys.argv[1:2]==['check']:sys.argv.pop(1)
    from phase_gate import main
    raise SystemExit(main())
elif sys.argv[1:2] and sys.argv[1] in {'start','attach','attach-run','stop','status','knowledge','seat','repo'}:
    from interactive import main
    try:main()
    except (BridgeError,OSError,ValueError) as e:
        print('交互接入失败：'+str(e),file=sys.stderr);sys.exit(2)
else:
    if not sys.argv[1:] or sys.argv[1:] in (['--help'],['-h']):print('席位命令：harness online 上线 / harness offline 安全下线 / harness doctor 诊断 / harness upgrade 更新 / harness service install 补装登录后自动上线服务',flush=True)
    root=Path(read_json(DEFAULT_CONFIG)['harness_root'])
    if sys.argv[1:3]==['doctor','--environment']:
        sys.path.insert(0,str(root/'harness/scripts'))
        from harness_cli import cmd_doctor
        raise SystemExit(cmd_doctor(sys.argv[3:]))
    raise SystemExit(subprocess.call([sys.executable,str(root/'harness/scripts/harness_cli.py'),*sys.argv[1:]]))
