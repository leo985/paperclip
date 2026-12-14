import json
from pathlib import Path
import sys
import tempfile
import unittest
import uuid
from unittest.mock import Mock, patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from managed_sessions import Collector, register_local


class TerminalBacklogTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        cfg={'database':str(root/'bridge.sqlite3'),'agent_id':'seat'}
        run=str(uuid.uuid4())
        register_local(cfg,run,'task',root,root/'state',root,root/'config')
        self.c=Collector(cfg,run)
        self.addCleanup(self.c.db.close)
        self.log=root/'terminal.log'

    def parts(self):
        events=self.c.db.execute("SELECT event FROM outbox WHERE stream_id='terminal' ORDER BY sequence")
        return [e['payload']['data'] for (raw,) in events if (e:=json.loads(raw))['eventType']=='content.part']

    def test_redraw_blocks_resume_and_preserve_boundaries(self):
        output='进度 123\n'*4000
        self.log.write_bytes(output.encode()+b'password=priv')
        self.c.scan()
        self.assertEqual(''.join(self.parts()),output)
        self.assertLess(len(self.parts()),5)
        with self.log.open('ab') as f:
            f.write(b'ate-value\n.env\nvisible\n\xff\nlast')
        self.c.finish_scan()
        self.c.finish_scan()
        self.assertEqual(''.join(self.parts()),output+'password=[REDACTED]\nvisible\nlast')
        self.assertEqual(self.c.db.execute("SELECT offset FROM cursors WHERE path=?",(str(self.log.resolve()),)).fetchone()[0],self.log.stat().st_size)

    def test_upgrade_resumes_from_old_per_line_cursor(self):
        self.log.write_bytes(b'old line\n'*5)
        with patch.object(self.c,'terminal_block',side_effect=lambda source,line:line):
            self.c.scan()
        prior=self.c.db.execute("SELECT event FROM outbox WHERE stream_id='terminal' ORDER BY sequence").fetchall()
        self.assertEqual(len(prior),10)
        with self.log.open('ab') as log:
            log.write(b'new line\n'*100)
        upgraded=Collector(self.c.cfg,self.c.run_id)
        self.addCleanup(upgraded.db.close)
        upgraded.scan()
        rows=upgraded.db.execute("SELECT event FROM outbox WHERE stream_id='terminal' ORDER BY sequence").fetchall()
        self.assertEqual(rows[:10],prior)
        self.assertEqual(len(rows),12)
        self.assertEqual(json.loads(rows[10][0])['sourceOffset'],45)
        self.assertEqual(''.join(self.parts()).encode(),self.log.read_bytes())

    def test_queue_capacity_rolls_back_whole_block(self):
        self.log.write_text('log\n'*2000)
        self.c.quota=1000
        self.c.scan()
        self.assertEqual(self.parts(),[])
        self.c.quota=2**20
        self.c.scan()
        self.assertEqual(''.join(self.parts()),self.log.read_text())

    def test_backlog_priorities_retry_and_upload_lock(self):
        c=self.c
        with c.db:
            for stream in ['terminal']*300+['gates']+['main']*110:
                c.event(stream,'execution',{'state':'waiting','source':'test'})
            c.db.execute('UPDATE sessions SET server_id=? WHERE run_id=?',('session',c.run_id))
        batches=[]
        ack={}
        def request(method,path,body):
            if path.endswith('/receipts'):
                return {'streams':[{'streamId':s,'ackSequence':n} for s,n in ack.items()],
                        'uploadPaused':False,'collectionPaused':False}
            events=body['events']
            batches.append(events)
            if len(batches)==1:
                # A second uploader must leave the in-flight request alone.
                c.upload(1)
            for event in events:
                stream=event['streamId']
                self.assertEqual(event['sequence'],ack.get(stream,0)+1)
                ack[stream]=event['sequence']
            if len(batches)==1:
                raise TimeoutError('lost response')
            return {'streams':[{'streamId':s,'ackSequence':n} for s,n in ack.items()]}
        with patch('pilot.Bridge'), patch('seats.identity',return_value={}), patch('seats.seat_api',return_value=Mock(request=request)):
            with self.assertRaises(TimeoutError):
                c.upload(1)
            c.status('同步失败')
            detail=json.loads((c.folder/'collection-status.json').read_text())['uploadFailure']
            self.assertEqual((detail['endpoint'],detail['errorType'],detail['batchSize']),('events','TimeoutError',100))
            self.assertEqual(sum(e['streamId']=='terminal' for e in batches[0]),20)
            self.assertEqual(batches[0][0]['streamId'],'gates')
            c.upload(10)
        self.assertEqual(ack,{'terminal':300,'main':110,'gates':1})
        self.assertFalse(c.pending_batch())
