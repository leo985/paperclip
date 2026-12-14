import errno
import hashlib
import io
import json
import subprocess
import zipfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import remote as deployment


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        home = Path(directory.name)
        self.stage = home / "private" / "test-001"
        self.stage.mkdir(parents=True)
        self.root = home / "runtime" / "node_modules"
        self.ui = self.root / deployment.UI
        assets = self.ui / "assets"
        assets.mkdir(parents=True)
        (home / "server.env").write_text("test")
        for name in deployment.PROTECTED:
            (self.ui / name).write_text("preserved")
        (self.ui / "index.html").write_text('<script type="module" src="/assets/main.js"></script>')
        (self.ui / "sw.js").write_text('const BUILD_ID = "before";')
        (assets / "main.js").write_text('import "./component.js";')
        (assets / "component.js").write_text('export const marker = "before";')
        for name, value in {"STAGE": self.stage, "HOME": home, "ROOT": self.root}.items():
            mock = patch.object(deployment, name, value)
            mock.start()
            self.addCleanup(mock.stop)

    def prepare(self):
        deployment.write("request.json", {"backend": [], "ui": [["export const marker"]]})
        deployment.scan()
        inputs = self.stage / "inputs"
        inputs.mkdir()
        (inputs / "ui-0.js").write_text('export const marker = "after";')
        deployment.prepare()
        return deployment.read("manifest.json")

    def test_rewrites_transitive_imports_and_preserves_previous_files(self):
        manifest = self.prepare()
        self.assertEqual(len(manifest["hashes"]), 4)
        index = (self.stage / "payload" / deployment.UI / "index.html").read_text()
        root_import = deployment.REFERENCE.findall(index)[0]
        main = (self.stage / "payload" / deployment.UI / "assets" / root_import).read_text()
        child_import = deployment.REFERENCE.findall(main)[0]
        child = (self.stage / "payload" / deployment.UI / "assets" / child_import).read_text()
        self.assertIn('"after"', child)
        self.assertEqual((self.ui / "assets/component.js").read_text(), 'export const marker = "before";')

    def test_explicit_bridge_release_checks_digest_and_keeps_auto_upgrade_off(self):
        deployment.write("request.json", {"backend": [], "ui": [], "bridge": True})
        deployment.scan()
        inputs = self.stage / "inputs"
        inputs.mkdir()
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("quick_install.py", b"installer")
            bundle.writestr("install_windows.ps1", b"powershell")
        (inputs / "dsp7-bridge.zip").write_bytes(archive.getvalue())
        (inputs / "dsp7-install.py").write_bytes(b"installer")
        (inputs / "dsp7-install.ps1").write_bytes(b"powershell")
        digest = hashlib.sha256(archive.getvalue()).hexdigest()
        manifest = {"format":1, "sha256":digest, "autoUpgrade":{"enabled":True,"targetSha256":digest}}
        path = inputs / "dsp7-bridge-manifest.json"
        path.write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "manual Bridge"):
            deployment.prepare()
        manifest["autoUpgrade"]["enabled"] = False
        path.write_text(json.dumps(manifest))
        deployment.prepare()
        self.assertEqual(set(deployment.read("manifest.json")["hashes"]),
                         {deployment.UI + name for name in deployment.PROTECTED})
        with self.assertRaisesRegex(ValueError, "Unsupported"):
            deployment.safe_target(deployment.UI + "dsp7-bridge.zip")

    def test_rechecks_unchanged_bridge_installer_after_lock(self):
        deployment.write("request.json", {"backend": [], "ui": [], "bridge": True})
        deployment.scan()
        installer = self.ui / "dsp7-install.py"
        installer.write_text("other release")
        with self.assertRaisesRegex(ValueError, "Bridge baseline changed"):
            deployment.deploy_locked({deployment.UI + "dsp7-bridge.zip": "new"}, {})
        self.assertFalse((self.stage / "backup").exists())

    def test_verifies_all_bridge_files_even_for_partial_update(self):
        deployment.write("request.json", {"backend": [], "ui": [], "bridge": True})
        deployment.scan()
        baseline = deployment.read("baseline.json")["bridge"]
        key = deployment.UI + "dsp7-bridge-manifest.json"
        candidate = self.stage / "payload" / key
        candidate.parent.mkdir(parents=True)
        candidate.write_text("new manifest")
        hashes = {key: deployment.sha(candidate)}
        with patch.object(deployment, "healthy", return_value=True), \
                patch.object(deployment, "main_pid", return_value=42), \
                patch.object(deployment, "verify_http") as verify:
            deployment.deploy_locked(hashes, {key: baseline[key]})
        self.assertCountEqual([call.args[0] for call in verify.call_args_list], (baseline | hashes).items())

    def test_rejects_changed_online_baseline(self):
        manifest = self.prepare()
        (self.ui / "index.html").write_text("newer version")
        with self.assertRaisesRegex(ValueError, "Online baseline changed"):
            deployment.deploy_locked(manifest["hashes"], manifest["installed"])
        self.assertFalse((self.stage / "backup").exists())

    def test_invalid_javascript_fails_before_publishing_the_manifest(self):
        deployment.write("request.json", {"backend": [], "ui": [["export const marker"]]})
        deployment.scan()
        inputs = self.stage / "inputs"
        inputs.mkdir()
        (inputs / "ui-0.js").write_text("export const broken = ;")
        with self.assertRaises(subprocess.CalledProcessError):
            deployment.prepare()
        self.assertFalse((self.stage / "manifest.json").exists())

    def test_waits_to_check_the_baseline_until_both_release_locks_are_held(self):
        manifest = self.prepare()
        busy = BlockingIOError(errno.EAGAIN, "another release")
        with patch.object(deployment.fcntl, "flock", side_effect=[busy, None, None]) as lock, \
                patch.object(deployment.time, "sleep") as sleep, \
                patch.object(deployment, "deploy_locked") as install:
            deployment.deploy()
        sleep.assert_called_once()
        self.assertEqual(lock.call_count, 3)
        install.assert_called_once_with(manifest["hashes"], manifest["installed"])

    def test_lock_timeout_leaves_the_online_files_alone(self):
        self.prepare()
        busy = BlockingIOError(errno.EAGAIN, "another release")
        with patch.object(deployment, "RELEASE_LOCK_TIMEOUT", 0), \
                patch.object(deployment.fcntl, "flock", side_effect=busy), \
                patch.object(deployment, "deploy_locked") as install:
            with self.assertRaisesRegex(RuntimeError, "等待发布锁 ui-static-release.lock 超时"):
                deployment.deploy()
        install.assert_not_called()

    def test_restart_allows_a_healthy_service_after_the_old_timeout(self):
        with patch.object(deployment.subprocess, "run") as restart, \
                patch.object(deployment.time, "monotonic", side_effect=[0, 120]), \
                patch.object(deployment, "healthy", return_value=True):
            deployment.restart()
        restart.assert_called_once()

    def test_failed_verification_restores_entry_and_removes_new_assets(self):
        manifest = self.prepare()
        index = self.ui / "index.html"
        old_index = index.read_bytes()
        old_worker = (self.ui / "sw.js").read_bytes()

        def verify(item):
            name, expected = item
            if expected == manifest["hashes"].get(name):
                raise RuntimeError("Injected HTTP mismatch")
            self.assertEqual(hashlib.sha256((self.root / name).read_bytes()).hexdigest(), expected)

        with patch.object(deployment, "healthy", return_value=True), patch.object(deployment, "main_pid", return_value=123), patch.object(deployment, "verify_http", side_effect=verify):
            with self.assertRaisesRegex(RuntimeError, "original version restored"):
                deployment.deploy_locked(manifest["hashes"], manifest["installed"])
        self.assertEqual(index.read_bytes(), old_index)
        self.assertEqual((self.ui / "sw.js").read_bytes(), old_worker)
        self.assertTrue(deployment.read("rollback.json")["restored"])
        self.assertEqual(len(list((self.ui / "assets").iterdir())), 2)


    def test_no_changes_records_receipt_without_touching_service(self):
        deployment.write("baseline.json", {})
        deployment.write("manifest.json", {"hashes": {}, "installed": {}})
        with patch.object(deployment, "restart") as restart:
            deployment.worker()
        restart.assert_not_called()
        self.assertEqual(deployment.read("job.json")["receipt"]["status"], "unchanged")


if __name__ == "__main__":
    unittest.main()
