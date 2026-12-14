"""Pack the same seat runtime distributed in the platform's portable ZIP."""
import argparse
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("archive", type=Path)
parser.add_argument("--output", type=Path, default=Path.cwd())
args = parser.parse_args()
with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(args.archive) as archive:
    stage = Path(tmp)
    (stage / "seat").mkdir()
    shutil.copy(Path(__file__).parent / "npm/package.json", stage)
    for member in archive.namelist():
        path = Path(member)
        if member != "paperclip-seat.mjs" and not (path.parent == Path("seat") and path.suffix == ".py"):
            raise ValueError(f"Unexpected portable archive member: {member}")
        (stage / path).write_bytes(archive.read(member))
    if not (stage / "seat/worker.py").is_file():
        raise ValueError("Missing seat worker")
    (stage / "paperclip-seat.mjs").chmod(0o755)
    subprocess.run(["npm", "pack", "--pack-destination", str(args.output.resolve())], cwd=stage, check=True)
