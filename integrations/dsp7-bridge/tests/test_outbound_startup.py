import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from delivery_execution import JiraStartError
from outbound import _run, flush_exit_receipts, record_startup_failure, run
from pilot import BridgeError


class OutboundStartupTest(unittest.TestCase):
    def packet(self):
        return {'runId': str(uuid.uuid4()), 'lease': str(uuid.uuid4())}

    def test_changed_harness_fails_before_model_start_and_reports_without_permit(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            packet = self.packet()
            folder = root/'outbound'/packet['runId']
            folder.mkdir(parents=True)
            bridge = SimpleNamespace(cfg={'database': str(root/'bridge.db'), 'agent_id': 'seat'})
            api = Mock()
            api.request.return_value = {'alive': True, 'sequence': 1}
            error = BridgeError('Harness 仓库、profile、文件或版本已变化，请空闲时重新登记')
            stdin = SimpleNamespace(buffer=SimpleNamespace(read=lambda _: json.dumps(packet).encode()))
            with patch('outbound.own_process_job'), patch('outbound.sys.stdin', stdin), \
                 patch('outbound.Bridge', return_value=bridge), \
                 patch('outbound._run', side_effect=error), \
                 patch('outbound.identity', return_value={'machine_id': 'machine'}), \
                 patch('outbound.seat_api', return_value=api), \
                 patch('outbound.subprocess.Popen') as spawn:
                with self.assertRaises(BridgeError):
                    run(root/'config.json')
                spawn.assert_not_called()
            body = api.request.call_args.args[2]
            self.assertFalse(body['result']['timedOut'])
            self.assertIn('重新登记', body['result']['errorMessage'])
            self.assertEqual(body['sequence'], 1)
            self.assertFalse((folder/'startup-failure.json').exists())

    def test_delivery_status_failure_reports_to_platform_before_claude_spawn(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            packet = {
                **self.packet(), 'taskId': str(uuid.uuid4()), 'agentId': 'seat',
                'companyId': 'company', 'executionKind': 'delivery', 'deliveryKind': 'development',
                'authToken': 'test', 'reason': 'delivery',
            }
            bridge = SimpleNamespace(root=root, cfg={
                'database': str(root/'bridge.db'), 'agent_id': 'seat',
                'company_id': 'company', 'paperclip_url': 'https://platform.example.test',
            })
            context = {'root': str(root), 'stage': {'jiraKey': 'TEST-1'}}
            api = Mock()
            api.request.return_value = {'alive': True}
            error = JiraStartError('Jira 开工校验失败：未回读到「处理中」')
            with patch('outbound.verify_runtime'), patch('seat_lifecycle.offline_requested', return_value=False), \
                 patch('delivery_execution.prepare', return_value=context), \
                 patch('harness_routing.resolve_route'), \
                 patch('outbound.identity', return_value={}), patch('outbound.seat_api', return_value=api), \
                 patch('outbound.signal.signal'), patch('outbound.subprocess.Popen') as spawn, \
                 patch('delivery_execution.start_jira_work', side_effect=error) as transition:
                with self.assertRaises(JiraStartError):
                    _run(bridge, packet, root/'config.json')
                transition.assert_called_once()
                spawn.assert_not_called()
            first, failure = [call.args[2] for call in api.request.call_args_list]
            self.assertEqual(first['sequence'], 1)
            self.assertEqual(failure['sequence'], 2)
            self.assertEqual(failure['result']['errorMessage'], str(error))

    def test_starts_in_routed_harness_without_injecting_legacy_packet_tools(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            harness = root/'local-harness'
            harness.mkdir()
            (harness/'.mcp.json').write_text('{"mcpServers":{"local":{"command":"local-tool"}}}')
            packet = {
                **self.packet(), 'taskId': str(uuid.uuid4()), 'agentId': 'seat', 'companyId': 'company',
                'executionKind': 'delivery', 'deliveryKind': 'development', 'authToken': 'test', 'reason': 'delivery',
                'skills': [{'path': 'bad/archive-entry', 'data': 'not decoded'}],
                'mcp': [{'url': 'https://platform.example.test/tools', 'token': 'not injected'}],
            }
            folder = root/'outbound'/packet['runId']
            folder.mkdir(parents=True)
            bridge = SimpleNamespace(root=root, cfg={
                'database': str(root/'bridge.db'), 'agent_id': 'seat', 'company_id': 'company',
                'paperclip_url': 'https://platform.example.test',
            })
            api = Mock()
            api.request.return_value = {'alive': True}
            context = {'root': str(harness), 'stage': {'jiraKey': 'TEST-1'}}
            with patch('outbound.verify_runtime'), patch('seat_lifecycle.offline_requested', return_value=False), \
                 patch('delivery_execution.prepare', return_value=context), patch('delivery_execution.start_jira_work'), \
                 patch('harness_routing.resolve_route'), patch('outbound.identity', return_value={}), \
                 patch('outbound.seat_api', return_value=api), patch('outbound.signal.signal'), \
                 patch('outbound.subprocess.Popen', side_effect=OSError('test stops at spawn')) as spawn:
                with self.assertRaisesRegex(OSError, 'test stops at spawn'):
                    _run(bridge, packet, root/'config.json')
            args = spawn.call_args.args[0]
            self.assertEqual(spawn.call_args.kwargs['cwd'], harness)
            self.assertNotIn('--add-dir', args)
            self.assertNotIn('--mcp-config', args)
            self.assertFalse((folder/'mcp.json').exists())
            self.assertFalse((root/'platform-skills').exists())
            self.assertIn('"local-tool"', (harness/'.mcp.json').read_text())

    def test_receipt_is_durable_and_does_not_upload_untrusted_error_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            packet = self.packet()
            packet['permit'] = {'protocolVersion': 1}
            folder = root/'outbound'/packet['runId']
            folder.mkdir(parents=True)
            record_startup_failure(packet, folder, BridgeError('API response with private input'))
            receipt = folder/'startup-failure.json'
            self.assertNotIn('private input', receipt.read_text())
            self.assertEqual(json.loads(receipt.read_text())['permitProtocol'], 1)
            bridge = SimpleNamespace(cfg={'database': str(root/'bridge.db'), 'agent_id': 'seat'})
            api = Mock()
            api.request.side_effect = [BridgeError('offline'), {'alive': False}, {'alive': True, 'sequence': 1}]
            with patch('outbound.identity', return_value={'machine_id': 'machine'}), \
                 patch('outbound.seat_api', return_value=api):
                flush_exit_receipts(bridge)
                self.assertTrue(receipt.exists())
                flush_exit_receipts(bridge)
                self.assertTrue(receipt.exists())
                flush_exit_receipts(bridge)
                self.assertFalse(receipt.exists())

    def test_no_start_claim_is_never_fabricated_after_spawn_or_uncertain_heartbeat(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            packet = self.packet()
            packet['_receipt_attempted'] = True
            record_startup_failure(packet, folder, BridgeError('failed'))
            self.assertFalse((folder/'startup-failure.json').exists())
            del packet['_receipt_attempted']
            (folder/'launch-attempt.json').write_text('{}')
            record_startup_failure(packet, folder, BridgeError('failed'))
            self.assertFalse((folder/'startup-failure.json').exists())


if __name__ == '__main__':
    unittest.main()
