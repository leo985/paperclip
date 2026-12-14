import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from execution_permit import ExecutionPermit
from outbound import PermitHeartbeat
from pilot import BridgeError


class HeartbeatTests(unittest.TestCase):
    def test_blocked_collector_does_not_starve_renewal_or_reorder_final_receipt(self):
        lock = threading.Lock()
        renewed = threading.Event()
        calls = []
        guard = ExecutionPermit()

        def write(result=None):
            self.assertTrue(lock.acquire(blocking=False), "overlapping receipt writers")
            try:
                calls.append(result or "pulse")
                if calls.count("pulse") >= 3:
                    renewed.set()
            finally:
                lock.release()

        beat = PermitHeartbeat(write, guard, interval=.02)
        beat.start()
        try:
            # The execution thread is unavailable to send anything until renewal succeeds.
            self.assertTrue(renewed.wait(3))
            beat.send(result="final")
            beat.join()
            self.assertEqual(calls[-1], "final")
        finally:
            beat.stop()
            beat.join()

    def test_refused_heartbeat_stops_guard_and_preserves_failure(self):
        stopped = threading.Event()
        guard = ExecutionPermit(terminate=lambda child: stopped.set())
        guard.attach(object())
        guard.start()
        calls = []
        def reject():
            calls.append(True)
            raise BridgeError("permit revoked")
        beat = PermitHeartbeat(reject, guard, interval=.02)
        beat.start()
        try:
            self.assertTrue(stopped.wait(3))
            with self.assertRaisesRegex(BridgeError, "permit revoked"):
                beat.send(result="final")
            self.assertEqual(calls, [True])
        finally:
            beat.stop()
            beat.join()
            guard.close()
