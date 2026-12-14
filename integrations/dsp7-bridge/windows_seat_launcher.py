"""Stable per-seat scheduled task entry. Only launch an installed version as the seat user."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys


def selected_bridge(config):
    cfg = json.loads(config.read_text(encoding='utf-8'))
    bridge = Path(cfg['quick_setup']['bridge'])
    library = Path.home() / '.local/share/paperclip/bridge'
    if bridge.parent != library or not re.fullmatch(r'[0-9a-f]{16}|[0-9a-f]{64}', bridge.name):
        raise ValueError('Unexpected seat package path')
    entry = bridge / 'watch_windows.py'
    if entry.resolve(strict=True) != entry or library.resolve(strict=True) != library:
        raise ValueError('Unexpected link in seat package path')
    digest = (bridge / '.bundle-sha256').read_text(encoding='ascii').strip()
    if not re.fullmatch('[0-9a-f]{64}', digest) or not digest.startswith(bridge.name):
        raise ValueError('Seat package digest mismatch')
    return entry


def main():
    config = Path(__file__).resolve().parent.parent / 'config.json'
    entry = selected_bridge(config)
    return subprocess.call([sys.executable, '-E', str(entry), '--config', str(config)],
                           env=dict(os.environ, DSP7_BRIDGE_CONFIG=str(config)),
                           cwd=entry.parent)


if __name__ == '__main__':
    sys.exit(main())
