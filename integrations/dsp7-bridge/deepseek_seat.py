"""Local setup and verification for seats explicitly enrolled with DeepSeek Harness."""
import getpass
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

from pilot import BridgeError, atomic_json
from platform_support import credential_private, private_directory

SDK_VERSION = "0.2.3a3"


def local_settings(directory, *, allow_platform=False):
    path = Path(directory) / "deepseek-settings.json"
    if not credential_private(path):
        raise BridgeError("DeepSeek 本机配置缺失或权限无效")
    value = json.loads(path.read_text(encoding="utf-8"))
    if value == {"source":"platform"}:
        if allow_platform:
            return value
        raise BridgeError("此席位未设置本机密钥，请先在设备与诊断中保存执行模型")
    if not isinstance(value, dict) or not all(
        isinstance(value.get(k), str) and value[k].strip() for k in ("apiKey", "model")
    ):
        raise BridgeError("请配置 DeepSeek 模型和 API Key")
    if len(value["model"]) > 100:
        raise BridgeError("DeepSeek 模型名称过长")
    return value


def install(directory):
    private_directory(directory)
    python = os.environ.get("PAPERCLIP_DEEPSEEK_PYTHON")
    if not python:
        if sys.version_info < (3, 10):
            raise BridgeError("DeepSeek SDK 需要 Python 3.10+")
        venv = directory / "deepseek-venv"
        python = str(venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python"))
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
        subprocess.run(
            [python, "-m", "pip", "install", "deepseek-harness-sdk==" + SDK_VERSION],
            check=True,
        )
    if not Path(python).is_absolute():
        raise BridgeError("DeepSeek SDK Python 需要绝对路径")
    settings = directory / "deepseek-settings.json"
    if not settings.exists():
        key = os.environ.get("DEEPSEEK_API_KEY") or getpass.getpass(
            "DeepSeek API Key（仅保存到本机，直接回车可改用网页配置）："
        )
        if not key.strip():
            if input("由网页配置执行模型？输入 yes 确认，保存前无法执行任务：").strip().lower() != "yes":
                raise BridgeError("缺少 DeepSeek API Key")
            atomic_json(settings, {"source":"platform"})
            return python
        atomic_json(
            settings,
            {
                "apiKey": key,
                "model": os.environ.get("DSH_MODEL") or "deepseek-v4-flash",
                "baseUrl": os.environ.get("DEEPSEEK_BASE_URL") or None,
            },
        )
    return python


def profile(root, directory, python, environment):
    if not (Path(root) / "harness/bin/harness").is_file():
        raise BridgeError("Harness 根目录无效")
    # -I prevents the checked-out task from shadowing the SDK during verification.
    script = (
        "from importlib.metadata import version; from deepseek_harness import DeepSeekHarness; "
        "from deepseek_harness_runtime import resolve_bundled_launch_args; "
        'resolve_bundled_launch_args(); print(version("deepseek-harness-sdk"))'
    )
    proc = subprocess.run(
        [python, "-I", "-c", script], capture_output=True, text=True, timeout=20
    )
    if proc.returncode or proc.stdout.strip() != SDK_VERSION:
        raise BridgeError("DeepSeek SDK 或运行包不可用，需要版本 " + SDK_VERSION)
    local_settings(directory, allow_platform=True)
    return {
        "runtimeKind": "deepseek",
        "environmentId": environment,
        "sdkPython": python,
        "sdkVersion": SDK_VERSION,
        "harnessRoot": str(Path(root).resolve(strict=True)),
        "configurationSource": "local-settings-file",
        "settingsDigest": hashlib.sha256(
            (Path(directory) / "deepseek-settings.json").read_bytes()
        ).hexdigest(),
    }


def prepare_terminal(folder, python, args, prompt):
    """Mount this run's organization skills and HTTP MCP connections in the SDK profile."""
    patches = []
    skill_dirs = []
    for i, arg in enumerate(args[:-1]):
        if arg == "--add-dir":
            skills = Path(args[i + 1]) / ".claude" / "skills"
            if skills.is_dir():
                skill_dirs.append(str(skills))
        if arg == "--mcp-config":
            mcp = json.loads(Path(args[i + 1]).read_text(encoding="utf-8"))[
                "mcpServers"
            ]
            rows = [
                {
                    "id": "mcp-" + name,
                    "name": "@deepseek-ai/dsh-mcp-client",
                    "config": {
                        "serverName": name,
                        "transport": "streamable-http",
                        "url": server["url"],
                        "headers": server["headers"],
                        "failOnStartupError": True,
                    },
                }
                for name, server in mcp.items()
            ]
            patches.append({"insert": rows})
    if skill_dirs:
        patches.append(
            {"id": "skill-filesystem", "config": {"customSkillDirs": skill_dirs}}
        )
    if patches:
        atomic_json(folder / "deepseek.patch.yml", patches)
    atomic_json(folder / "deepseek-prompt.json", {"prompt": prompt})
    return [
        python,
        "-I",
        str(Path(__file__).with_name("deepseek_terminal.py")),
        "--session-id",
        folder.name,
    ]
