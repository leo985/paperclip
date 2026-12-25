from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pilot import BridgeError
import seat_model
import deepseek_seat


@contextmanager
def provider():
    received = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            name = payload.get("model")
            received.append((self.path, name, self.headers.get('x-api-key'), self.headers.get('authorization')))
            if self.path.startswith('/redirect'):
                self.send_response(307)
                self.send_header('Location','/wrong')
                self.end_headers()
                return
            if self.headers.get('x-api-key') != 'fixture-'+str(name):
                self.send_error(401)
                return
            if self.path.startswith('/effort') and payload.get('output_config') != {'effort':'high'}:
                self.send_error(400)
                return
            chunks = [
                dict(type='message_start',message=dict(id='msg_local',type='message',role='assistant',
                     content=[],model=name,stop_reason=None,stop_sequence=None,usage=dict(input_tokens=10,output_tokens=0))),
                dict(type='content_block_start',index=0,content_block=dict(type='text',text='')),
                dict(type='content_block_delta',index=0,delta=dict(type='text_delta',text='OK')),
                dict(type='content_block_stop',index=0),
                dict(type='message_delta',delta=dict(stop_reason='end_turn',stop_sequence=None),usage=dict(output_tokens=1)),
                dict(type='message_stop'),
            ]
            if self.path.startswith('/partial'):
                chunks = chunks[:-1]
            if self.path.startswith('/error'):
                chunks = chunks[:1] + [dict(type='error')]
            if self.path.startswith('/empty'):
                chunks = chunks[:1] + chunks[-2:]
            self.send_response(200)
            self.send_header('Content-Type','text/event-stream')
            self.end_headers()
            for chunk in chunks:
                self.wfile.write(("event: "+chunk["type"]+"\ndata: "+json.dumps(chunk)+"\n\n").encode())

    with ThreadingHTTPServer(('127.0.0.1',0),Handler) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            yield 'http://127.0.0.1:'+str(server.server_port), received
        finally:
            server.shutdown()


def profile(url, name='example'):
    return dict(revision=3, runtime='claude', baseUrl=url, model=name, apiKey='fixture-'+name, effort='high')


class SeatModelTests(unittest.TestCase):
    def test_probe_does_not_follow_redirects_or_report_raw_errors(self):
        with provider() as (url, seen):
            model=profile(url)
            self.assertEqual(seat_model.probe(model),'valid')
            self.assertEqual(seat_model.probe(dict(model,baseUrl=url+'/redirect')),'rejected')
            self.assertEqual(len(seen),2)
            api=Mock()
            seat_model.report_check(api,'a',{'seat_id':'a'},'claude',dict(model,checkId='id',apiKey='fixture-invalid'))
            self.assertEqual(api.request.call_args.args[2],dict(seat_id='a',checkId='id',revision=3,status='authentication'))

    def test_requires_completed_text_and_checks_effort(self):
        with provider() as (url, seen):
            for path, expected in [('partial','protocol'),('error','rejected'),('empty','protocol'),('effort','valid')]:
                self.assertEqual(seat_model.probe(profile(url+'/'+path)), expected)

    def test_deepseek_output_masks_nested_content_before_persistence(self):
        from deepseek_terminal import SessionOutput
        with tempfile.TemporaryDirectory() as home:
            folder = Path(home)
            output = SessionOutput(folder, "model", "tiny123")
            output.record("assistant", [{"text":"diagnostic tiny123"}], "id")
            self.assertEqual(json.loads((folder/"deepseek-messages.jsonl").read_text())["message"]["content"][0]["text"],
                             "diagnostic [REDACTED]")

    def test_short_key_split_pty_and_interrupted_collection(self):
        import uuid
        from managed_sessions import register_local, Collector
        mask = seat_model.TerminalMask({'apiKey':'tiny123'})
        self.assertEqual(mask.feed(b'start tiny')+mask.feed(b'123 end'), b'start [REDACTED] end')
        with tempfile.TemporaryDirectory() as home:
            folder = Path(home)
            cfg = {'database':str(folder/'db')}
            run = str(uuid.uuid4())
            register_local(cfg,run,str(uuid.uuid4()),folder,folder/'state',folder,folder/'cfg',requires_model_redaction=True)
            with patch.dict(os.environ, DSP7_REDACT_RUN_ID=run, DSP7_REDACT_API_KEY='tiny123'):
                c = Collector(cfg,run)
                self.assertTrue(c.can_scan)
                self.assertNotIn('tiny123', c.redactor.text('plain tiny123')[0])
                c.db.close()
            (folder/'terminal.log').write_text('diagnostic tiny123\n')
            with patch.dict(os.environ, DSP7_REDACT_RUN_ID='other', DSP7_REDACT_API_KEY='otherkey'):
                c = Collector(cfg,run)
                self.assertFalse(c.can_scan)
                self.assertTrue(c.finish_scan())
                events = str([row[0] for row in c.db.execute('select event from outbox')])
                self.assertNotIn('tiny123',events)
                self.assertIn('运行密钥已释放',events)
                c.db.close()

    def test_platform_only_deepseek_has_no_local_fallback(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ,{'PAPERCLIP_DEEPSEEK_PYTHON':sys.executable,'DEEPSEEK_API_KEY':''}), \
                patch('getpass.getpass',return_value=''),patch('builtins.input',return_value='yes'):
            directory=Path(home)
            deepseek_seat.install(directory)
            self.assertEqual(deepseek_seat.local_settings(directory,allow_platform=True),{'source':'platform'})
            with self.assertRaises(BridgeError):
                deepseek_seat.local_settings(directory)

    def test_overrides_model_and_effort_only_and_keeps_secrets_out_of_settings(self):
        model=profile('https://api.example')
        args=seat_model.claude_args(['--permission-mode','plan','--model=old','--effort','low'],model)
        self.assertEqual(args,['--permission-mode','plan','--model','example','--effort','high'])
        settings={'env':{'ANTHROPIC_API_KEY':'private-old','LANG':'zh'},'hooks':{'Stop':[]}}
        seat_model.claude_settings(settings,model)
        self.assertEqual(settings['env']['LANG'],'zh')
        self.assertNotIn('private-old',json.dumps(settings))
        self.assertNotIn(model['apiKey'],json.dumps(settings))
        with self.assertRaises(BridgeError):
            seat_model.validate(model,'deepseek')

    @unittest.skipUnless(os.getenv('PC_RUN_CLAUDE_LOOPBACK') == '1' and shutil.which('claude'), 'optional real Claude Code')
    def test_concurrent_cli_overrides_user_endpoint_and_both_credentials(self):
        with provider() as (url,seen), tempfile.TemporaryDirectory() as home:
            root=Path(home)
            config=root/'.claude'
            config.mkdir()
            user=config/'settings.json'
            user.write_text(json.dumps({'env':{'ANTHROPIC_AUTH_TOKEN':'old','ANTHROPIC_API_KEY':'old',
                                                'ANTHROPIC_BASE_URL':url+'/wrong'}}))
            original=user.read_bytes()
            def run(name):
                model=profile(url+'/'+name,name)
                env=dict(HOME=home,CLAUDE_CONFIG_DIR=str(config),PATH=os.environ['PATH'],NO_PROXY='127.0.0.1',
                         CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',DISABLE_AUTOUPDATER='1',TERM='xterm')
                seat_model.apply_environment(env,model)
                settings={}
                seat_model.claude_settings(settings,model)
                path=root/(name+'.json')
                path.write_text(json.dumps(settings))
                command=seat_model.claude_args(['claude','-p','Reply OK','--settings',str(path)],model)
                result=subprocess.run(command,cwd=root,env=env,capture_output=True,timeout=40)
                self.assertEqual(result.returncode,0)
                self.assertIn(b'OK',result.stdout)
            names=['claude-sonnet-4-6','claude-opus-4-6']
            with ThreadPoolExecutor(2) as pool:
                list(pool.map(run,names))
            self.assertEqual(user.read_bytes(),original)
            for name in names:
                self.assertTrue(any(path.startswith('/'+name+'/v1/messages') and m==name for path,m,_,_ in seen))
            for path,_,key,auth in seen:
                target=path.split('/')[1]
                self.assertIn(target,names)
                self.assertEqual(key,'fixture-'+target)
                self.assertEqual(auth,'Bearer fixture-'+target)
