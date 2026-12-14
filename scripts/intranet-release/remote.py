"""Runs as the deployment user on the Paperclip instance."""
import errno
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path, PurePosixPath
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack

STAGE = Path(__file__).resolve().parent
HOME = STAGE.parent.parent
ROOT = HOME / "runtime/node_modules"
UI = "@paperclipai/server/ui-dist/"
HEALTH = "http://127.0.0.1:3100"
ENV = dict(os.environ, XDG_RUNTIME_DIR=f"/run/user/{os.getuid()}")
REFERENCE = re.compile(r"(?<![\w.-])([\w.-]+\.(?:js|css|woff2?))(?![\w.-])")
BACKEND = re.compile(r"@paperclipai/(?:server/dist/(?:routes|services)/|server/dist/adapters/(?=registry\.js$)|server/dist/middleware/(?=http-log-(?:policy|redaction)\.js$)|server/dist/(?=(?:index|redaction)\.js$)|shared/dist/)[\w./-]+\.js")
PROTECTED = ("dsp7-install.py", "dsp7-install.ps1", "dsp7-bridge.zip", "dsp7-bridge-manifest.json")
RELEASE_LOCK_TIMEOUT = 1200
READINESS_TIMEOUT = 240


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write(name, value):
    target = STAGE / name
    pending = target.with_suffix(".tmp")
    pending.write_text(json.dumps(value, ensure_ascii=False, indent=2))
    os.replace(pending, target)


def read(name):
    return json.loads((STAGE / name).read_text())


def phase(name):
    try:
        job = read("job.json") if (STAGE / "job.json").exists() else {"status": "running"}
        job["phase"] = name
        job.setdefault("phaseStartedAt", {})[name] = time.time()
        write("job.json", job)
    except (OSError, ValueError) as error:
        print(f"Failed to record release phase: {error}", file=sys.stderr, flush=True)
    print(name, flush=True)


def safe_target(name, *, bridge=False):
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or path.as_posix() != name:
        raise ValueError("Unsafe release target: " + name)
    valid = BACKEND.fullmatch(name) or name in (UI + "index.html", UI + "sw.js", UI + "help.html", UI + "paperclip-seat-mcp.zip") or re.fullmatch(
        re.escape(UI) + r"assets/[\w.-]+", name,
    )
    if not valid and not (bridge and name in {UI + item for item in PROTECTED}):
        raise ValueError("Unsupported release target: " + name)
    destination = ROOT / name
    if not destination.resolve().is_relative_to(ROOT.resolve()):
        raise ValueError("Release target escapes the runtime: " + name)
    return destination


def asset_graph():
    index = (ROOT / UI / "index.html").read_text()
    assets = ROOT / UI / "assets"
    available = {entry.name for entry in assets.iterdir() if entry.is_file()}
    pending = set(REFERENCE.findall(index)) & available
    text, links = {}, {}
    while pending:
        name = pending.pop()
        if name in text or not name.endswith((".js", ".css")):
            continue
        text[name] = (assets / name).read_text()
        links[name] = set(REFERENCE.findall(text[name])) & available
        pending.update(links[name] - text.keys())
    return index, text, links


def scan():
    request = read("request.json")
    result = {"backend": {}}
    for name in request["backend"]:
        dest = safe_target(name)
        result["backend"][name] = sha(dest) if dest.is_file() else None
    result["publicFiles"] = {}
    for name in request.get("publicFiles", []):
        if name not in {"help.html", "paperclip-seat-mcp.zip"}:
            raise ValueError("Unsupported static file")
        path = safe_target(UI + name)
        result["publicFiles"][name] = sha(path) if path.is_file() else None
    if request.get("bridge"):
        result["bridge"] = {UI + name: sha(safe_target(UI + name, bridge=True)) for name in PROTECTED}
    if request["ui"]:
        _, assets, _ = asset_graph()
        chosen = []
        for markers in request["ui"]:
            matches = [name for name, value in assets.items() if name.endswith(".js") and all(m in value for m in markers)]
            if len(matches) != 1:
                raise ValueError(f"Expected one reachable asset for {markers}, found {sorted(matches)}")
            name = matches[0]
            chosen.append({"asset": name, "sha": sha(ROOT / UI / "assets" / name)})
        if len({item["asset"] for item in chosen}) != len(chosen):
            raise ValueError("Combine edits targeting the same UI asset")
        result.update(ui=chosen, index=sha(ROOT / UI / "index.html"), sw=sha(ROOT / UI / "sw.js"))
    write("baseline.json", result)
    print(json.dumps(result, ensure_ascii=False))


def rewrite_ui(baseline, inputs):
    if not baseline.get("ui"):
        return {}
    if sha(ROOT / UI / "index.html") != baseline["index"] or sha(ROOT / UI / "sw.js") != baseline["sw"]:
        raise ValueError("Online entry or service worker changed after reading the baseline")
    index, assets, links = asset_graph()
    changes = {}
    for position, item in enumerate(baseline["ui"]):
        name = item["asset"]
        if name not in assets or sha(ROOT / UI / "assets" / name) != item["sha"]:
            raise ValueError("Online asset changed: " + name)
        value = (inputs / f"ui-{position}.js").read_text()
        if value != assets[name]:
            changes[name] = value
    if not changes:
        return {}
    renamed = set(changes)
    while True:
        parents = {name for name, children in links.items() if children & renamed}
        if parents <= renamed:
            break
        renamed.update(parents)
    names = {
        name: f"release-{hashlib.sha256(name.encode()).hexdigest()[:12]}-{STAGE.name.split('-')[-1]}.{name.rsplit('.', 1)[-1]}"
        for name in renamed
    }

    def rewrite(value):
        return REFERENCE.sub(lambda match: names.get(match[1], match[1]), value)

    worker = (ROOT / UI / "sw.js").read_text()
    worker, count = re.subn(r'const BUILD_ID = "[^"]+";', f'const BUILD_ID = "{STAGE.name}";', worker)
    if count != 1:
        raise ValueError("Service worker build ID is absent or ambiguous")
    payload = {UI + "assets/" + names[name]: rewrite(changes.get(name, assets[name])).encode() for name in renamed}
    payload[UI + "index.html"] = rewrite(index).encode()
    payload[UI + "sw.js"] = rewrite(worker).encode()
    if payload[UI + "index.html"] == index.encode():
        raise ValueError("Updated UI asset has no entry point")
    return payload


def prepare():
    baseline = read("baseline.json")
    inputs = STAGE / "inputs"
    payload = rewrite_ui(baseline, inputs)
    for name, digest in baseline.get("publicFiles", {}).items():
        dest = safe_target(UI + name)
        if (sha(dest) if dest.is_file() else None) != digest:
            raise ValueError("Static file changed: " + name)
        value = (inputs / name).read_bytes()
        if hashlib.sha256(value).hexdigest() != digest:
            payload[UI + name] = value
    for position, (name, digest) in enumerate(baseline["backend"].items()):
        dest = safe_target(name)
        if (sha(dest) if dest.is_file() else None) != digest:
            raise ValueError("Online module changed: " + name)
        value = (inputs / f"backend-{position}.js").read_bytes()
        if digest != hashlib.sha256(value).hexdigest():
            payload[name] = value
    if baseline.get("bridge"):
        import io
        import zipfile
        files = {name: (inputs / name).read_bytes() for name in PROTECTED}
        manifest = json.loads(files["dsp7-bridge-manifest.json"])
        digest = hashlib.sha256(files["dsp7-bridge.zip"]).hexdigest()
        if manifest != {"format": 1, "sha256": digest, "autoUpgrade": {"enabled": False, "targetSha256": digest}}:
            raise ValueError("Invalid manual Bridge release manifest")
        with zipfile.ZipFile(io.BytesIO(files["dsp7-bridge.zip"])) as archive:
            if archive.read("quick_install.py") != files["dsp7-install.py"] or archive.read("install_windows.ps1") != files["dsp7-install.ps1"]:
                raise ValueError("Bridge installers differ from archive")
        for name, contents in files.items():
            key = UI + name
            if sha(safe_target(key, bridge=True)) != baseline["bridge"][key]:
                raise ValueError("Bridge baseline changed: " + name)
            if hashlib.sha256(contents).hexdigest() != baseline["bridge"][key]:
                payload[key] = contents
    installed, hashes, javascript = {}, {}, []
    for name, contents in payload.items():
        dest = safe_target(name, bridge=name in baseline.get("bridge", {}))
        installed[name] = sha(dest) if dest.is_file() else None
        if name.startswith(UI + "assets/") and installed[name] is not None:
            raise ValueError("UI release asset already exists: " + name)
        file = STAGE / "payload" / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(contents)
        hashes[name] = hashlib.sha256(contents).hexdigest()
        if name.endswith(".js"):
            javascript.append(str(file))
    if javascript:
        # Parse the modules without evaluating them in one Node process.
        script = """import { readFileSync } from "node:fs";
import { SourceTextModule } from "node:vm";
for (const identifier of process.argv.slice(1)) {
    try { new SourceTextModule(readFileSync(identifier, "utf8"), { identifier }); }
    catch (error) { console.error(identifier + ": " + error.message); process.exitCode = 1; break; }
}"""
        subprocess.run(["node", "--experimental-vm-modules", "--no-warnings", "--input-type=module",
                        "-e", script, "--", *javascript], check=True, timeout=75)
    write("manifest.json", {"installed": installed, "hashes": hashes})
    print(json.dumps({"release": STAGE.name, "uiFiles": sum(name.startswith(UI) for name in hashes),
                      "backendFiles": sum(not name.startswith(UI) for name in hashes)}, ensure_ascii=False))


def copy_probe_package(source, destination):
    destination.mkdir()
    for entry in source.iterdir():
        target = destination / entry.name
        if entry.name == "dist":
            shutil.copytree(entry, target, copy_function=os.link, symlinks=True)
        else:
            target.symlink_to(entry)


def mirror_probe_workspace(source, destination, packages):
    destination.mkdir()
    for entry in source.iterdir():
        target = destination / entry.name
        if entry in packages:
            copy_probe_package(entry, target)
        elif any(package.is_relative_to(entry) for package in packages):
            mirror_probe_workspace(entry, target, packages)
        else:
            target.symlink_to(entry)


def probe():
    backend = [name for name in read("manifest.json")["hashes"] if not name.startswith(UI)]
    if not backend:
        return
    sandbox = STAGE / "probe/node_modules"
    sandbox.mkdir(parents=True)
    workspace = (ROOT / ".paperclip-workspace").resolve()
    scope_root = ROOT / "@paperclipai"
    scoped_packages = {"shared", "server"}
    workspace_packages = {
        name: (scope_root / name).resolve()
        for name in scoped_packages
        if (scope_root / name).resolve().is_relative_to(workspace)
    }
    for source in ROOT.iterdir():
        if source.name == ".paperclip-workspace" and workspace_packages:
            # Workspace builds use relative imports into sibling source packages.
            mirror_probe_workspace(workspace, sandbox / source.name, set(workspace_packages.values()))
        elif source.name != "@paperclipai":
            (sandbox / source.name).symlink_to(source)
    scope = sandbox / "@paperclipai"
    scope.mkdir()
    for source in scope_root.iterdir():
        destination = scope / source.name
        if source.name in workspace_packages:
            destination.symlink_to(sandbox / ".paperclip-workspace" / workspace_packages[source.name].relative_to(workspace))
        elif source.name in scoped_packages:
            copy_probe_package(source, destination)
        else:
            destination.symlink_to(source)
    for name in backend:
        file = sandbox / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.unlink(missing_ok=True)
        shutil.copy2(STAGE / "payload" / name, file)
    urls = [(sandbox / name).as_uri() for name in backend]
    loader = ""
    if "server" in workspace_packages:
        package = (scope / "server/package.json").as_uri()
        loader = (
            'import { createRequire } from "node:module";'
            'import { pathToFileURL } from "node:url";'
            f'const require = createRequire(new URL({json.dumps(package)}));'
            'const { register } = await import(pathToFileURL(require.resolve("tsx/esm/api")).href);'
            'register();'
        )
    code = loader + "for (const url of " + json.dumps(urls) + ") await import(url); process.exit(0);"
    subprocess.run(["node", "--input-type=module", "-e", code], check=True, timeout=75)


def healthy():
    try:
        with urllib.request.urlopen(HEALTH + "/api/health", timeout=4) as response:
            return json.load(response).get("status") == "ok"
    except (OSError, ValueError):
        return False


def main_pid():
    return int(subprocess.check_output(["systemctl", "--user", "show", "paperclip.service", "-p", "MainPID", "--value"],
                                       env=ENV, text=True))


def restart():
    subprocess.run(["systemctl", "--user", "restart", "paperclip.service"], env=ENV, check=True, timeout=120)
    until = time.monotonic() + READINESS_TIMEOUT
    while time.monotonic() < until:
        if healthy():
            return
        time.sleep(1)
    raise RuntimeError(f"Backend failed its health check after {READINESS_TIMEOUT}s")


def replace(destination, source):
    temporary = destination.with_name("." + destination.name + "." + STAGE.name)
    destination.parent.mkdir(parents=True, exist_ok=True)
    try:
        shutil.copy2(source, temporary)
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


def verify_http(item):
    name, digest = item
    file = safe_target(name, bridge=True)
    if sha(file) != digest:
        raise ValueError("Installed hash mismatch: " + name)
    if not name.startswith(UI):
        return
    with urllib.request.urlopen(HEALTH + "/" + name.removeprefix(UI), timeout=15) as response:
        contents = response.read()
        mime = response.headers.get("Content-Type", "")
    if hashlib.sha256(contents).hexdigest() != digest or (name.endswith(".js") and "javascript" not in mime):
        raise ValueError("Invalid HTTP asset: " + name)


def deploy():
    manifest = read("manifest.json")
    hashes = manifest["hashes"]
    if not hashes and not read("baseline.json").get("bridge"):
        write("release.json", {"release": STAGE.name, "status": "unchanged"})
        return
    phase("waiting_for_lock")
    deadline = time.monotonic() + RELEASE_LOCK_TIMEOUT
    with ExitStack() as stack:
        for name in ("ui-static-release.lock", "delivery-backend-release.lock"):
            lock = stack.enter_context((STAGE.parent / name).open("a"))
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except OSError as error:
                    if error.errno not in (errno.EACCES, errno.EAGAIN):
                        raise
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise RuntimeError(f"等待发布锁 {name} 超时，已有发布仍在执行") from error
                    time.sleep(min(3, remaining))
        deploy_locked(hashes, manifest["installed"])


def deploy_locked(hashes, original):
    phase("checking_baseline")
    bridge = read("baseline.json").get("bridge", {})
    def target(name):
        return safe_target(name, bridge=name in bridge)
    # Installers, archive and manifest form one release, including unchanged files.
    for name, digest in bridge.items():
        if sha(target(name)) != digest:
            raise ValueError("Bridge baseline changed: " + name)
    if not hashes:
        write("release.json", {"release": STAGE.name, "status": "unchanged"})
        return
    for name in hashes:
        dest = target(name)
        if (sha(dest) if dest.is_file() else None) != original[name]:
            raise ValueError("Online baseline changed: " + name)
        if sha(STAGE / "payload" / name) != hashes[name]:
            raise ValueError("Release payload changed: " + name)
    if not healthy():
        raise RuntimeError("Current instance failed health check")
    protected = [HOME / "server.env", *[ROOT / UI / name for name in PROTECTED if UI + name not in hashes],
                 *Path.home().joinpath(".config/systemd/user/paperclip.service.d").glob("*.conf")]
    protected_hashes = {path: sha(path) for path in protected}
    pid = main_pid()
    backup = STAGE / "backup"
    backup.mkdir(mode=0o700)
    for name, digest in original.items():
        if digest is not None:
            saved = backup / name
            saved.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target(name), saved)
    backend = any(not name.startswith(UI) for name in hashes)
    database = None
    if backend:
        phase("backing_up_database")
        database = json.loads(subprocess.check_output(
            ["node", str(STAGE / "backup.cjs"), str(HOME), str(backup)], env=ENV, text=True, timeout=1200,
        ))
        archive = Path(database["backupFile"])
        if archive.parent != backup or not archive.is_file() or not archive.stat().st_size:
            raise RuntimeError("Database backup was not created")
        phase("verifying_backup")
        subprocess.run(["gzip", "-t", str(archive)], check=True, timeout=300)
    entry_names = {UI + "index.html", UI + "sw.js"}
    applied = []
    restart_attempted = False
    if backend:
        # A seat may start work while the database backup is being verified.
        idle_check = ["node", str(STAGE / "backup.cjs"), str(HOME), str(backup), "--check-idle"]
        subprocess.run(idle_check, env=ENV, check=True, timeout=30)
    try:
        phase("installing_files")
        for name in hashes:
            if name not in entry_names:
                replace(target(name), STAGE / "payload" / name)
                applied.append(name)
        if backend:
            subprocess.run(idle_check, env=ENV, check=True, timeout=30)
            restart_attempted = True
            phase("restarting_service")
            restart()
            if main_pid() == pid or not main_pid():
                raise RuntimeError("Backend PID did not change")
        for name in hashes:
            if name in entry_names:
                replace(target(name), STAGE / "payload" / name)
                applied.append(name)
        phase("verifying_release")
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(verify_http, (bridge | hashes).items()))
        if not healthy() or any(sha(path) != digest for path, digest in protected_hashes.items()):
            raise RuntimeError("Instance health or protected file verification failed")
    except Exception as error:
        try:
            phase("rolling_back")
            for name in reversed(applied):
                if original[name] is None:
                    target(name).unlink(missing_ok=True)
                else:
                    replace(target(name), backup / name)
            if restart_attempted:
                restart()
            for name, digest in original.items():
                if digest is None:
                    if target(name).exists():
                        raise RuntimeError("Added file remained after rollback: " + name)
                else:
                    verify_http((name, digest))
            write("rollback.json", {"restored": True, "reason": str(error)})
        except Exception as rollback_error:
            write("rollback.json", {"restored": False, "reason": str(error), "rollbackError": str(rollback_error)})
            raise RuntimeError("Rollback could not be verified; check " + str(STAGE / "rollback.json")) from rollback_error
        raise RuntimeError("Release failed; original version restored. " + str(error)) from error
    receipt = {"release": STAGE.name, "status": "deployed", "health": "ok", "beforePid": pid,
               "afterPid": main_pid(), "backup": str(backup), "databaseBackup": database,
               "installedFiles": len(hashes), "httpFiles": sum(name.startswith(UI) for name in (bridge | hashes)),
               "indexSha256": hashes.get(UI + "index.html")}
    write("release.json", receipt)
    print(json.dumps(receipt, ensure_ascii=False))


def launch():
    if (STAGE / "job.json").exists():
        raise RuntimeError("A deployment worker already exists for this release")
    write("job.json", {"status": "running"})
    try:
        with (STAGE / "deployment.log").open("a") as log:
            subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "worker"],
                             stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    except OSError as error:
        write("job.json", {"status": "failed", "error": str(error)})
        raise


def worker():
    try:
        deploy()
    except Exception as error:
        job = read("job.json") if (STAGE / "job.json").exists() else {}
        write("job.json", {**job, "status": "failed", "error": str(error)})
        raise
    job = read("job.json") if (STAGE / "job.json").exists() else {}
    write("job.json", {**job, "status": "done", "receipt": read("release.json")})


if __name__ == "__main__":
    {"scan": scan, "prepare": prepare, "probe": probe, "launch": launch, "worker": worker}[sys.argv[1]]()
