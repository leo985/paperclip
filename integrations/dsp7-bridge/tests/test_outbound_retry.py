import io
from pathlib import Path
import socket
import sys
import unittest
import urllib.error
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from execution_permit import ExecutionPermit
from outbound import send_run_receipt
from pilot import Api, BridgeError, TransientApiError


class OutboundRetryTest(unittest.TestCase):
    def setUp(self):
        self.now = 100.
        self.stop = Mock()
        self.permit = dict(protocolVersion=1, permitId='original', validForMs=60000, mode='observed_cost')
        self.guard = ExecutionPermit(terminate=self.stop, clock=lambda: self.now)
        self.guard.renew(self.permit, self.now)
        self.guard.attach(object())
        self.body = dict(sequence=7, stream='stdout', chunk='original output')
        self.api = Mock()
        self.enter_patch('outbound.time.monotonic', side_effect=lambda: self.now)
        self.enter_patch('outbound.time.sleep', side_effect=self.advance)

    def enter_patch(self, name, **kwargs):
        p = patch(name, **kwargs)
        self.addCleanup(p.stop)
        return p.start()

    def advance(self, seconds):
        self.now += seconds

    def send(self):
        send_run_receipt(self.api, '/run', self.body, self.guard, 100.)

    def test_lost_response_replays_same_payload_after_thirty_seconds(self):
        self.advance(32)
        self.api.request.side_effect = [TransientApiError('timeout'), dict(alive=True, permit=self.permit)]
        self.send()
        first, second = self.api.request.call_args_list
        self.assertEqual(first.args, second.args)
        self.assertEqual(second.args[2], self.body)
        self.assertEqual(self.guard.deadline, 193.)
        self.stop.assert_not_called()

    def test_outage_ends_at_original_deadline(self):
        self.advance(58)
        self.api.request.side_effect = TransientApiError('timeout')
        with self.assertRaises(BridgeError):
            self.send()
        self.assertEqual(self.guard.deadline, self.now)
        self.stop.assert_called_once()
        self.assertEqual([c.kwargs['timeout'] for c in self.api.request.call_args_list], [2., 1.])

    def test_explicit_stop_is_not_retried(self):
        self.api.request.return_value = dict(alive=False)
        with self.assertRaisesRegex(BridgeError, '租约已结束'):
            self.send()
        self.api.request.assert_called_once()

    def test_transport_timeout_is_retryable_without_exposing_request_body(self):
        with patch('urllib.request.urlopen', side_effect=urllib.error.URLError(socket.timeout())), self.assertRaises(TransientApiError) as caught:
            Api('https://example.test', None).request('POST', '/run', {'lease': 'secret'})
        self.assertIn(type(socket.timeout()).__name__, str(caught.exception))
        self.assertNotIn('secret', str(caught.exception))

    def test_only_transient_http_errors_are_retried(self):
        for status, transient in [(503, True), (403, False), (409, False)]:
            error = urllib.error.HTTPError('https://example.test', status, '', {}, io.BytesIO(b'{}'))
            with patch('urllib.request.urlopen', side_effect=error), self.assertRaises(BridgeError) as caught:
                Api('https://example.test', None).request('POST', '/run', {})
            self.assertEqual(isinstance(caught.exception, TransientApiError), transient)
