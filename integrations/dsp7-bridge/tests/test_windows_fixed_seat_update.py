"""The stable task must select only the installed bundle belonging to this seat."""
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from windows_seat_launcher import selected_bridge
from windows_seat_update import pause_requested


class FixedSeatUpdateTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve()
        self.config = self.home / 'config.json'
        self.library = self.home / '.local/share/paperclip/bridge'

    def select(self, folder):
        self.config.write_text(json.dumps({'quick_setup': {'bridge': str(folder)}}))
        with patch.object(Path, 'home', return_value=self.home):
            return selected_bridge(self.config)

    def test_stable_action_selects_two_versions_and_rejects_invalid_receipt(self):
        for character in ('a', 'b'):
            folder = self.library / (character * 16)
            folder.mkdir(parents=True)
            (folder / '.bundle-sha256').write_text(character * 64)
            entry = folder / 'watch_windows.py'
            entry.touch()
            self.assertEqual(self.select(folder), entry)
        (folder / '.bundle-sha256').write_text('c' * 64)
        with self.assertRaises(ValueError):
            self.select(folder)
        with self.assertRaises(ValueError):
            self.select(self.home / folder.name)

    def test_only_the_pausing_transaction_for_this_seat_blocks_dispatch(self):
        b = SimpleNamespace(cfg={'database': str(self.home / 'db.sqlite'), 'agent_id': 'this'})
        marker = self.home / 'upgrade-in-progress.json'
        self.assertFalse(pause_requested(b))
        for agent, phase, expected in [('other', 'pause', False), ('this', 'pause', True),
                                       ('this', 'starting', False), ('this', 'restored', False)]:
            marker.write_text(json.dumps({'agentId': agent, 'windowsPhase': phase}))
            self.assertEqual(pause_requested(b), expected)
