"""One OS account must never reuse another organization's seat identity."""
import json
import os
import plistlib
import runpy
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch, Mock
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import seat_profiles as profiles
import quick_install
import platform_support

class ProfilesTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.home=Path(self.tmp.name).resolve()
        self.hp=patch.object(Path,'home',return_value=self.home);self.hp.start();self.addCleanup(self.hp.stop)
        self.env=patch.dict(os.environ);self.env.start();self.addCleanup(self.env.stop)
        os.environ.pop('DSP7_BRIDGE_CONFIG',None)
        self.a='11111111-1111-4111-8111-111111111111';self.b='22222222-2222-4222-8222-222222222222'
    def write(self,path,company,agent,name):
        path.parent.mkdir(parents=True,exist_ok=True);path.write_text(json.dumps({'company_id':company,'agent_id':agent,'company_name':name,'paperclip_url':'http://test'}))
    def test_independent_seats_share_runtime_but_route_commands_and_services_separately(self):
        from device_upgrade import targets
        import install_service
        server = 'http://test'
        first = profiles.independent_config(server, self.a, self.a, 'claude')
        self.assertEqual(first, profiles.default_config())
        self.write(first, self.a, 'dev', 'DSP7')
        first.write_text(json.dumps({**json.loads(first.read_text()), 'enrollment_id':self.a, 'seat':{'name':'研发'}}))
        before = first.read_bytes()
        second = profiles.independent_config(server, self.a, self.b, 'claude')
        self.write(second, self.a, 'review', 'DSP7')
        second.write_text(json.dumps({**json.loads(second.read_text()), 'enrollment_id':self.b, 'seat':{'name':'评审'}}))
        self.assertEqual(profiles.independent_config(server, self.a, self.a, 'claude'), first)
        self.assertEqual(profiles.independent_config(server, self.a, self.b, 'claude'), second)
        self.assertEqual(len(targets(server)), 2)
        with self.assertRaisesRegex(RuntimeError, '多个席位'):
            profiles.select_config(server, self.a)
        self.assertEqual(profiles.select_config(server, self.a, seat_name='评审'), second)
        with self.assertRaises(RuntimeError):
            profiles.route_cli(['--company', self.a, 'offline'])
        self.assertEqual(profiles.route_cli(['--seat', '评审', 'upgrade']), ['upgrade','--this-seat'])
        self.assertEqual(profiles.config_path(), second)
        with self.assertRaisesRegex(RuntimeError, '不一致'):
            profiles.route_cli(['--seat', 'dev', 'capability', 'list', '--seat-id', 'review'])
        with patch.object(sys, 'platform', 'linux'), patch('subprocess.run'), \
             patch('service_status.verify_installation'), patch('install_watchdog.install'):
            for name, path in [('dev',first), ('review',second)]:
                self.assertEqual(profiles.route_cli(['--seat',name,'online']), ['online'])
                install_service.main()
                unit = self.home/'.config/systemd/user'/('paperclip-dsp7-bridge'+profiles.service_suffix()+'.service')
                self.assertIn('DSP7_BRIDGE_CONFIG='+str(path), unit.read_text())
                install_service.main()
            unit.write_text(unit.read_text().replace(str(second), str(first)))
            with self.assertRaisesRegex(SystemExit, '配置不匹配'):
                install_service.main()
        self.assertEqual(len(list((self.home/'.config/systemd/user').glob('*.service'))), 2)
        self.assertEqual(first.read_bytes(), before)

    def test_headless_is_opt_in_and_limited_to_supervised_linux_workflows(self):
        from interactive import use_background_pty
        with patch.object(sys, 'platform', 'linux'):
            self.assertTrue(use_background_pty({'headless':True}, True, '123'))
            self.assertFalse(use_background_pty({}, True, '123'))
            self.assertFalse(use_background_pty({'headless':True}, False, '123'))
            self.assertFalse(use_background_pty({'headless':True}, True, None))
        with patch.object(sys, 'platform', 'darwin'):
            self.assertFalse(use_background_pty({'headless':True}, True, '123'))

    def test_second_organization_gets_separate_config_and_service(self):
        first=profiles.default_config();self.write(first,self.a,'seat-a','DSP7')
        original=first.read_bytes();second=profiles.select_config('http://test',self.b)
        self.assertNotEqual(first,second);self.write(second,self.b,'seat-b','基础平台')
        default_label=profiles.service_label();profiles.activate(second)
        self.assertNotEqual(default_label,profiles.service_label());self.assertEqual(first.read_bytes(),original)
        self.assertEqual(profiles.select_config('http://test',self.a),first)
        self.assertEqual(profiles.select_config('http://test',self.b),second)
    def test_deepseek_on_same_machine_has_its_own_service_and_cli(self):
        original = profiles.default_config()
        self.write(original, self.a, 'claude-agent', '基础平台')
        before = original.read_bytes()
        other = profiles.select_config('http://test', self.a, runtime_kind='deepseek')
        self.write(other, self.a, 'dsh-agent', '基础平台')
        other.write_text(json.dumps({**json.loads(other.read_text()), 'runtime_kind':'deepseek'}))
        profiles.activate(other)
        self.assertNotEqual(profiles.cli_name(), 'harness')
        self.assertNotEqual(profiles.service_label(), 'com.leo.paperclip-dsp7-bridge')
        self.assertEqual(profiles.select_config('http://test', self.a, runtime_kind='deepseek'), other)
        profiles.route_cli(['--company','基础平台','doctor'])
        self.assertEqual(profiles.config_path(), original)
        profiles.route_cli(['capability','register','--seat-id','dsh-agent'])
        self.assertEqual(profiles.config_path(), other)
        self.assertEqual(original.read_bytes(), before)
    def test_explicit_other_company_is_rejected_without_writing(self):
        path=profiles.default_config();self.write(path,self.a,'seat-a','DSP7');before=path.read_bytes()
        with self.assertRaisesRegex(RuntimeError,'其他组织'):profiles.select_config('http://test',self.b,path)
        self.assertEqual(path.read_bytes(),before)
    def test_server_is_part_of_identity(self):
        self.assertNotEqual(profiles.organization_config('http://one',self.b),profiles.organization_config('http://two',self.b))
        with self.assertRaises(ValueError):profiles.organization_config('http://test','../other')
    def test_command_routes_to_named_company_and_browser_seat(self):
        self.write(profiles.default_config(),self.a,'seat-a','DSP7')
        second=profiles.organization_config('http://test',self.b);self.write(second,self.b,'seat-b','基础平台')
        self.assertEqual(profiles.route_cli(['--company','基础平台','doctor']),['doctor']);self.assertEqual(profiles.config_path(),second)
        self.assertEqual(profiles.route_cli(['capability','register','--seat-id','seat-a']),['capability','register','--seat-id','seat-a'])
        self.assertEqual(profiles.config_path(),profiles.default_config())
        with self.assertRaisesRegex(RuntimeError,'唯一'):profiles.route_cli(['--company','missing','online'])
    @unittest.skipIf(os.name != 'posix', 'requires executable shell launchers')
    def test_deepseek_only_router_uses_selected_version_even_after_upgrade(self):
        import shutil
        import subprocess
        bridge = self.home/'bridge v1'
        bridge.mkdir()
        for name in ('harness_entry.py','seat_profiles.py'):
            shutil.copy(Path(quick_install.__file__).with_name(name), bridge/name)
        paths = []
        for agent, name in [('agent-a','研发'),('agent-b','评审')]:
            path = profiles.organization_config('http://test',self.a).parent/'seats'/agent/'config.json'
            self.write(path,self.a,agent,'DSP7')
            path.write_text(json.dumps({**json.loads(path.read_text()), 'runtime_kind':'deepseek',
                'seat':{'name':name}, 'quick_setup':{'bridge':str(bridge)}}))
            profiles.activate(path)
            with patch.object(sys,'platform','linux'):
                quick_install.install_cli(self.home,bridge)
            paths.append(path)
        entry = self.home/'.local/bin/harness'
        env = dict(os.environ, HOME=str(self.home))
        env.pop('DSP7_BRIDGE_CONFIG',None)
        def invoke(*argv):
            return subprocess.run([str(entry),*argv],env=env,capture_output=True,text=True)
        self.assertIn('--seat',invoke('doctor').stderr)
        upgraded = self.home/'bridge v2'
        upgraded.mkdir()
        target = upgraded/'harness_entry.py'
        target.write_text("import json,os,sys;print(json.dumps([os.environ['DSP7_BRIDGE_CONFIG'],sys.argv[1:]]))")
        cfg = json.loads(paths[1].read_text())
        cfg['quick_setup']['bridge'] = str(upgraded)
        paths[1].write_text(json.dumps(cfg))
        for command in ('online','doctor','upgrade','offline'):
            result = invoke('--seat','评审',command)
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(json.loads(result.stdout),[str(paths[1]),[command]+(['--this-seat'] if command=='upgrade' else [])])
        self.assertNotEqual(invoke('--seat','agent-b','offline','--config',str(paths[0])).returncode,0)
        target.unlink()
        self.assertIn('接入桥不存在',invoke('--seat','agent-b','online').stderr)
        # Adding the first default seat later may replace only the managed router.
        profiles.activate(profiles.default_config())
        self.write(profiles.default_config(),self.a,'agent-c','DSP7')
        with patch.object(sys,'platform','linux'):
            quick_install.install_cli(self.home,upgraded)
        self.assertIn(str(upgraded),entry.read_text())

    def test_windows_non_default_also_registers_unbound_router(self):
        import base64
        profiles.activate(profiles.organization_config('http://test',self.a))
        os.environ['LOCALAPPDATA']=str(self.home/'AppData')
        with patch.object(sys,'platform','win32'),patch('platform_support.powershell') as shell:
            quick_install.install_cli(self.home,self.home/'bridge')
        entries=[call.kwargs['env'] for call in shell.call_args_list if 'env' in call.kwargs]
        self.assertEqual(len(entries),2)
        self.assertEqual(Path(entries[1]['PAPERCLIP_SEAT_ENTRY']).name,'harness.cmd')
        self.assertNotIn(b'DSP7_BRIDGE_CONFIG',base64.b64decode(entries[1]['PAPERCLIP_SEAT_LAUNCHER']))

    def test_profile_launcher_does_not_replace_default(self):
        first=profiles.default_config();self.write(first,self.a,'seat-a','DSP7')
        second=profiles.organization_config('http://test',self.b);self.write(second,self.b,'seat-b','基础平台');profiles.activate(second)
        binroot=self.home/'.local/bin';binroot.mkdir(parents=True);default=binroot/'harness';default.write_text('preserve existing default')
        with patch.object(sys,'platform','linux'):quick_install.install_cli(self.home,self.home/'bridge')
        self.assertEqual(default.read_text(),'preserve existing default')
        script=(binroot/profiles.cli_name()).read_text();self.assertIn('env DSP7_BRIDGE_CONFIG=',script);self.assertIn(str(second),script)
    def test_named_login_service_preserves_default_and_passes_config(self):
        first=profiles.default_config();self.write(first,self.a,'seat-a','DSP7')
        second=profiles.organization_config('http://test',self.b);self.write(second,self.b,'seat-b','基础平台');profiles.activate(second)
        directory=self.home/'Library/LaunchAgents';directory.mkdir(parents=True)
        default=directory/'com.leo.paperclip-dsp7-bridge.plist';default.write_bytes(b'original service')
        runner=Mock(return_value=Mock(returncode=1))
        with patch('subprocess.run',runner),patch.object(os,'getuid',return_value=1000,create=True):
            runpy.run_path(str(Path(quick_install.__file__).parent/'install_launchagent.py'))
        self.assertEqual(default.read_bytes(),b'original service')
        value=plistlib.loads((directory/(profiles.service_label()+'.plist')).read_bytes())
        self.assertEqual(value['EnvironmentVariables']['DSP7_BRIDGE_CONFIG'],str(second))
        self.assertEqual(value['StandardOutPath'],str(second.parent/'watch.log'))
        self.assertTrue(all('com.leo.paperclip-dsp7-bridge' not in str(call.args[0]) or profiles.service_label() in str(call.args[0]) for call in runner.call_args_list))
    def test_upgrade_targets_selected_service_only(self):
        import seat_upgrade
        second=profiles.organization_config('http://test',self.b);profiles.activate(second)
        with patch.object(sys,'platform','darwin'):
            self.assertEqual(seat_upgrade.service_file().name,profiles.service_label()+'.plist')
        with patch.object(sys,'platform','linux'):
            self.assertEqual(seat_upgrade.service_file().name,'paperclip-dsp7-bridge'+profiles.service_suffix()+'.service')

    def test_windows_profile_launcher_preserves_default_and_binds_config(self):
        second=profiles.organization_config('http://test',self.b);profiles.activate(second)
        os.environ['LOCALAPPDATA']=str(self.home/'AppData')
        binroot=self.home/'AppData/ZhiyanSeat/bin';binroot.mkdir(parents=True)
        default=binroot/'harness.cmd';default.write_bytes(b'original Windows command')
        with patch.object(sys,'platform','win32'),patch('platform_support.powershell') as shell:
            quick_install.install_cli(self.home,self.home/'bridge')
        launcher=binroot/(profiles.cli_name()+'.cmd')
        self.assertEqual(default.read_bytes(),b'original Windows command')
        import base64
        env=shell.call_args_list[0].kwargs['env'];content=base64.b64decode(env['PAPERCLIP_SEAT_LAUNCHER']).decode()
        self.assertEqual(env['PAPERCLIP_SEAT_ENTRY'],str(launcher))
        self.assertIn('set "DSP7_BRIDGE_CONFIG='+str(second)+'"',content)
        self.assertIn(str(self.home/'bridge/harness_entry.py'),content)
        self.assertIn('[IO.File]::WriteAllBytes',shell.call_args_list[0].args[0])
        self.assertIn('Get-Command',shell.call_args_list[0].args[0])

    def test_launcher_probe_runs_without_seat_configuration(self):
        import subprocess
        result=subprocess.run([sys.executable,str(Path(quick_install.__file__).with_name('harness_entry.py')),'--verify-seat-launcher'],capture_output=True,text=True,env={**os.environ,'DSP7_BRIDGE_CONFIG':str(self.home/'missing.json')})
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(result.stdout.strip(),'PAPERCLIP_SEAT_LAUNCHER_OK')

    def test_windows_launcher_failure_never_reports_installation_complete(self):
        import subprocess
        import contextlib
        import io
        output=io.StringIO()
        failure=subprocess.CalledProcessError(1,['powershell.exe'])
        with patch.object(sys,'platform','win32'),patch('platform_support.powershell',side_effect=failure),contextlib.redirect_stdout(output):
            with self.assertRaisesRegex(RuntimeError,'不能视为安装完成'):
                quick_install.install_cli(self.home,self.home/'bridge')
        self.assertNotIn('已通过原生 PowerShell',output.getvalue())

    def test_windows_launcher_failure_reports_only_known_stage(self):
        import subprocess
        for code in ('FILES','OWNERSHIP','WRITE','PATH','DISCOVERY','EXECUTION'):
            with self.subTest(code=code):
                failure=subprocess.CalledProcessError(1,['powershell.exe'],stderr='secret-token\nPAPERCLIP_SEAT_CLI_ERROR:'+code)
                with patch.object(sys,'platform','win32'),patch('platform_support.powershell',side_effect=failure):
                    with self.assertRaisesRegex(RuntimeError,code) as raised:
                        quick_install.install_cli(self.home,self.home/'bridge')
                self.assertNotIn('secret-token',str(raised.exception))

    def test_windows_desktop_notification_timeout_does_not_fail_installation(self):
        import contextlib
        import io
        import subprocess
        output=io.StringIO()
        with patch.object(sys,'platform','win32'),patch('platform_support.powershell',side_effect=[Mock(stdout=''),subprocess.TimeoutExpired(['powershell.exe'],3)]) as shell,contextlib.redirect_stdout(output):
            quick_install.install_cli(self.home,self.home/'bridge')
        self.assertEqual(shell.call_args.kwargs['timeout'],3)
        self.assertIn('不影响安装',output.getvalue())
        self.assertIn('已通过原生 PowerShell',output.getvalue())

    def test_windows_launcher_prints_immediate_absolute_command(self):
        import contextlib
        import io
        output=io.StringIO()
        with patch.object(sys,'platform','win32'),patch('platform_support.powershell'),contextlib.redirect_stdout(output):
            quick_install.install_cli(self.home,self.home/'bridge')
        self.assertIn('完全退出终端后重新打开',output.getvalue())
        self.assertIn('harness.cmd" doctor',output.getvalue())

    def test_windows_task_names_and_arguments_isolate_profile(self):
        import install_service
        root=self.home/'bridge';root.mkdir();(root/'pythonw.exe').touch()
        default_args=profiles.windows_watch_arguments(root)
        calls=[]
        def execute(script,**kwargs):
            calls.append((script,kwargs['env']))
            return Mock(stdout=json.dumps(dict(exists=False,matches=False,enabled=False,running=False)))
        second=profiles.organization_config('http://test',self.b);profiles.activate(second)
        install_service.install_windows_service(root,root/'python.exe',execute)
        for script,env in calls:
            self.assertEqual(env['PAPERCLIP_TASK_SUFFIX'],profiles.service_suffix())
            self.assertIn('$user+$env:PAPERCLIP_TASK_SUFFIX',script)
            self.assertEqual(env['PAPERCLIP_WATCH_ARGUMENTS'],'-I "'+str(second.parent/'windows-login/launcher.py')+'"')
        profiles.activate(profiles.default_config())
        self.assertEqual(profiles.service_suffix(),'')
        self.assertEqual(profiles.windows_watch_arguments(root),default_args)

    def test_windows_upgrade_looks_up_only_selected_task_and_config(self):
        import seat_upgrade
        second=profiles.organization_config('http://test',self.b);profiles.activate(second)
        with patch('platform_support.powershell') as run:
            seat_upgrade.windows_service('Write-Output exists',self.home/'old',self.home/'new')
        script=run.call_args.args[0];env=run.call_args.kwargs['env']
        self.assertIn('+$env:PAPERCLIP_TASK_SUFFIX',script)
        self.assertEqual(env['PAPERCLIP_TASK_SUFFIX'],profiles.service_suffix())
        self.assertIn('--config "'+str(second)+'"',env['PAPERCLIP_OLD_ARGUMENTS'])
        self.assertIn(str(self.home/'new/watch_windows.py'),env['PAPERCLIP_ALT_ARGUMENTS'])

    def test_profile_bridge_receipt_takes_priority_over_shared_harness_default(self):
        root=self.home/'harness';root.mkdir()
        (root/'.harness-local.json').write_text(json.dumps({'paperclipBridgeRoot':str(self.home/'default-bridge')}))
        bridge=self.home/'profile-bridge';bridge.mkdir()
        for name in ('pilot.py','seats.py'):(bridge/name).touch()
        self.assertEqual(quick_install.existing_bridge(root,{'quick_setup':{'bridge':str(bridge)}}),bridge)

if __name__=='__main__':unittest.main()
