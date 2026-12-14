import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import diagnostic_sources as sources


class DiagnosticSourcesTest(unittest.TestCase):
    def test_new_producer_discovered_without_registration(self):
        with tempfile.TemporaryDirectory() as path:
            root = Path(path).resolve()
            folder = root / 'diagnostic-sources'
            folder.mkdir()
            query = dict(kind='feed', name='new-app', start='2026-11-26T02:53:00Z', end='2026-11-26T02:55:00Z')
            self.assertEqual(sources.query_source(root, query)['outcome'], 'unavailable')
            (folder/'new-app.jsonl').write_text('\n'.join(json.dumps({'at':query['start'], 'code':str(i), 'extra':'private'}) for i in range(25)))
            self.assertEqual(sources.query_source(root, {'kind':'catalog'})['feeds'], ['new-app'])
            out = sources.query_source(root, query)
            self.assertEqual(len(out['events']), 24)
            self.assertTrue(out['limited'])
            self.assertNotIn('private', str(out))
            self.assertEqual(sources.query_source(root, {**query,'name':'../x'})['outcome'], 'unavailable')

    def test_dynamic_channel_uses_data_parameters(self):
        with tempfile.TemporaryDirectory() as root, patch.object(sources.sys,'platform','win32'), patch.object(sources,'powershell',return_value=SimpleNamespace(stdout='[]')) as reader:
            name = 'Microsoft-Windows-TaskScheduler/Operational'
            q = dict(kind='windows',name=name,start='2026-11-26T02:53:00Z',end='2026-11-26T02:55:00Z',ids=[101])
            self.assertEqual(sources.query_source(Path(root),q)['events'], [])
            args = reader.call_args
            self.assertEqual(json.loads(args.kwargs['env']['DSP7_EVENT_QUERY'])['channel'],name)
            self.assertNotIn(name,args.args[0])

    def test_mac_report_time_offset_and_exception_metadata(self):
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root)
            (folder/'incident.ips').write_text(json.dumps({'app_name':'Terminal','timestamp':'2026-11-26 10:53:56.00 +0800'})+'\n'+json.dumps({'exception':{'type':'EXC_CRASH'},'private':'omit'}))
            result = sources.mac_reports('Terminal', sources.instant('2026-11-26T02:53:00Z'), sources.instant('2026-11-26T02:54:00Z'), [folder])
            self.assertEqual(result['events'], [{'at':'2026-11-26T10:53:56+08:00','application':'Terminal','code':'EXC_CRASH'}])
            self.assertFalse(result['limited'])
            self.assertEqual(sources.mac_reports('Other', sources.instant('2026-11-26T02:53:00Z'), sources.instant('2026-11-26T02:54:00Z'), [folder])['events'], [])
