import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import seat_control as control
from heartbeat_health import failure, success


class AiDoctorTest(unittest.TestCase):
    def test_heartbeat_error_survives_first_success(self):
        with tempfile.TemporaryDirectory() as directory:
            b = SimpleNamespace(cfg={'database': str(Path(directory) / 'db')}, _seat_heartbeat_stage='collection')
            (Path(directory) / 'seat-control').mkdir()
            failure(b, ValueError('private'))
            success(b)
            result = control.diagnostic_action(b, 'inspect_heartbeat')
            self.assertEqual(result['stage'], 'collection')
            self.assertNotIn('private', str(result))

    def test_duplicate_delivery_replays_receipt_and_unknown_action_never_executes(self):
        b = SimpleNamespace(cfg={'agent_id': 'seat'})
        order = {'id': str(uuid.uuid4()), 'action': 'repair_helpers'}
        api = Mock()
        api.request.side_effect = [control.BridgeError('offline'), {}]
        with tempfile.TemporaryDirectory() as directory, patch.object(control, 'seat_api', return_value=api), \
                patch.object(control, 'identity', return_value={}), \
                patch.object(control, 'diagnostic_action', return_value={'outcome': 'repaired'}) as action:
            for request in [order, order, {**order, 'action': 'shell'}]:
                control.handle_diagnostic_order(b, request, Path(directory))
            action.assert_called_once()
            self.assertEqual(api.request.call_count, 2)
            self.assertEqual(api.request.call_args_list[0], api.request.call_args_list[1])
