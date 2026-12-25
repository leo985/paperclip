import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import uuid
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from probe_deepseek_harness import EXPECTED_REPLY, run_probe, usage_from_notifications


def message(session, seq, usage):
    return SimpleNamespace(
        method="session.event",
        payload={
            "sessionId": session,
            "event": {
                "type": "assistant/message",
                "seq": seq,
                "data": {"usage": usage},
            },
        },
    )


class DeepSeekProbeTest(unittest.TestCase):
    def test_usage_counts_descendants_and_deduplicates_replayed_events(self):
        root = message(
            "root",
            8,
            {
                "inputTokens": 12,
                "outputTokens": 5,
                "cacheReadTokens": 7,
                "cacheWriteTokens": 2,
            },
        )
        child = message("child", 8, {"inputTokens": 3, "outputTokens": 4})
        self.assertEqual(
            usage_from_notifications([root, child, root]),
            {
                "inputTokens": 17,
                "outputTokens": 9,
                "cachedInputTokens": 7,
            },
        )

    def test_child_notifications_use_separate_transcripts_and_count_once(self):
        from deepseek_terminal import SessionOutput, read_usage

        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / str(uuid.uuid4())
            folder.mkdir()
            output = SessionOutput(folder, "test")
            for session in (folder.name, "../untrusted/child", "../untrusted/child"):
                item = message(session, 1, {"inputTokens": 2, "outputTokens": 1})
                item.payload["event"]["data"]["message"] = {
                    "content": [{"type": "text", "text": session}]
                }
                output.observe(item)
            main = (folder / "deepseek-messages.jsonl").read_text()
            self.assertNotIn("untrusted", main)
            children = list((folder / folder.name / "subagents").glob("*.jsonl"))
            self.assertEqual(len(children), 1)
            self.assertEqual(len(children[0].read_text().splitlines()), 1)
            usage, status = read_usage(folder)
            self.assertEqual(status, "observed")
            self.assertEqual(usage["modelUsage"]["test"]["inputTokens"], 4)

    def test_missing_and_malformed_usage_are_unknown(self):
        valid = message("root", 8, {"inputTokens": 12, "outputTokens": 5})
        for usage in (
            None,
            {},
            {"inputTokens": True, "outputTokens": 2},
            {"inputTokens": 2_147_483_647, "outputTokens": 2},
        ):
            with self.subTest(usage=usage):
                self.assertIsNone(
                    usage_from_notifications([valid, message("root", 9, usage)])
                )
        self.assertIsNone(usage_from_notifications([]))

    def test_probe_closes_runtime_and_removes_temporary_workspace_on_failure(self):
        calls = []

        class Harness:
            def __init__(self, **config):
                calls.append(Path(config["cwd"]))
                self.workspace = calls[0]

            def run(self, prompt):
                self_test.assertIn(EXPECTED_REPLY, prompt)
                self_test.assertTrue(self.workspace.is_dir())
                raise RuntimeError("test failure")

            def close(self):
                calls.append("closed")

        self_test = self
        with self.assertRaisesRegex(RuntimeError, "test failure"):
            run_probe(Harness, "test-model")
        self.assertEqual(calls[1:], ["closed"])
        self.assertFalse(calls[0].exists())

    @unittest.skipUnless(
        os.name == "posix" and importlib.util.find_spec("deepseek_harness"),
        "requires the released SDK and POSIX process supervision",
    )
    def test_real_sdk_and_terminal_stop_together_when_a_permit_is_revoked(self):
        from deepseek_seat import prepare_terminal
        from execution_permit import ExecutionPermit
        from pilot import atomic_json
        from process_tree import ProcessTree

        requested = threading.Event()
        done = threading.Event()

        class WaitingProvider(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                requested.set()
                done.wait(20)

            def log_message(self, *_):
                pass

        with ThreadingHTTPServer(
            ("127.0.0.1", 0), WaitingProvider
        ) as server, tempfile.TemporaryDirectory() as tmp:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            root = Path(tmp)
            run_id = str(uuid.uuid4())
            folder = root / run_id
            folder.mkdir(mode=0o700)
            atomic_json(
                root / "deepseek-settings.json",
                {
                    "model": "test",
                    "apiKey": "fixture-key",
                    "baseUrl": f"http://127.0.0.1:{server.server_port}",
                },
            )
            cmd = prepare_terminal(folder, sys.executable, [], "Readiness check")
            env = {
                **os.environ,
                "DSP7_MANAGED_FOLDER": str(folder),
                "DSP7_BRIDGE_CONFIG": str(root / "config.json"),
                "PAPERCLIP_RUN_ID": run_id,
                "NO_PROXY": "127.0.0.1",
            }
            tree = ProcessTree(run_id)
            child = subprocess.Popen(
                cmd,
                env=env,
                cwd=root,
                start_new_session=True,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            tree.attach(child)
            guard = ExecutionPermit(terminate=tree.stop)
            try:
                self.assertTrue(requested.wait(15))
                self.assertGreaterEqual(len(tree.members()), 2)
                guard.attach(child)
                guard.start()
                guard.invalidate()
                child.wait(timeout=10)
                self.assertNotEqual(child.returncode, 0)
                self.assertEqual(tree.proof()["remaining"], 0)
            finally:
                done.set()
                tree.stop()
                guard.close()
                server.shutdown()
                thread.join()

    @unittest.skipUnless(
        importlib.util.find_spec("deepseek_harness"), "DeepSeek Harness SDK is optional"
    )
    def test_installed_runtime_returns_reply_and_usage_from_loopback_provider(self):
        requests = []

        class Provider(BaseHTTPRequestHandler):
            def do_POST(self):
                request = json.loads(
                    self.rfile.read(int(self.headers["Content-Length"]))
                )
                if self.path == "/mcp":
                    if request["method"] == "notifications/initialized":
                        self.send_response(202)
                        self.end_headers()
                        return
                    response = (
                        {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {"tools": {}},
                            "serverInfo": {"name": "fixture", "version": "1"},
                        }
                        if request["method"] == "initialize"
                        else {
                            "tools": [
                                {
                                    "name": "seat_ping",
                                    "description": "Loopback",
                                    "inputSchema": {"type": "object"},
                                }
                            ]
                        }
                    )
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(
                        json.dumps(
                            {"jsonrpc": "2.0", "id": request["id"], "result": response}
                        ).encode()
                    )
                    return
                if requests and self.headers.get("x-api-key") != "seat-run-key":
                    self.send_error(403)
                    return
                requests.append(
                    (
                        self.path,
                        request.get("model"),
                        request.get("stream"),
                        request.get("tools", []),
                    )
                )
                chunks = [
                    {
                        "type": "message_start",
                        "message": {
                            "id": "msg_loopback",
                            "type": "message",
                            "role": "assistant",
                            "content": [],
                            "model": request["model"],
                            "stop_reason": None,
                            "stop_sequence": None,
                            "usage": {
                                "input_tokens": 13,
                                "output_tokens": 0,
                                "cache_read_input_tokens": 7,
                            },
                        },
                    },
                    {
                        "type": "content_block_start",
                        "index": 0,
                        "content_block": {"type": "text", "text": ""},
                    },
                    {
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "text_delta", "text": EXPECTED_REPLY},
                    },
                    {"type": "content_block_stop", "index": 0},
                    {
                        "type": "message_delta",
                        "delta": {"stop_reason": "end_turn", "stop_sequence": None},
                        "usage": {"output_tokens": 5},
                    },
                    {"type": "message_stop"},
                ]
                body = "".join(
                    f"event: {chunk['type']}\ndata: {json.dumps(chunk)}\n\n"
                    for chunk in chunks
                )
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(body.encode())

            def log_message(self, *_):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                result = subprocess.run(
                    [
                        sys.executable,
                        str(
                            Path(__file__).resolve().parents[1]
                            / "probe_deepseek_harness.py"
                        ),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=45,
                    env={
                        **os.environ,
                        "DEEPSEEK_BASE_URL": f"http://127.0.0.1:{server.server_port}",
                        "DEEPSEEK_API_KEY": "loopback-test",
                        "NO_PROXY": "127.0.0.1",
                        "no_proxy": "127.0.0.1",
                    },
                )
                # Exercise the executable launched by the seat wrapper in an isolated task.
                from deepseek_seat import prepare_terminal
                from deepseek_terminal import read_usage
                from pilot import atomic_json

                with tempfile.TemporaryDirectory() as temp:
                    root = Path(temp)
                    folder = root / str(uuid.uuid4())
                    folder.mkdir()
                    (root / ".claude/skills").mkdir(parents=True)
                    endpoint = f"http://127.0.0.1:{server.server_port}"
                    atomic_json(
                        root / "deepseek-settings.json",
                        {
                            "model": "deepseek-v4-flash",
                            "apiKey": "loopback-test",
                            "baseUrl": endpoint,
                        },
                    )
                    atomic_json(
                        root / "mcp.json",
                        {
                            "mcpServers": {
                                "paperclip-0": {
                                    "url": endpoint + "/mcp",
                                    "headers": {"Authorization": "Bearer loopback-mcp"},
                                }
                            }
                        },
                    )
                    command = prepare_terminal(
                        folder,
                        sys.executable,
                        [
                            "--add-dir",
                            str(root),
                            "--mcp-config",
                            str(root / "mcp.json"),
                        ],
                        "Reply OK",
                    )
                    env = {
                        **os.environ,
                        "DSP7_MANAGED_FOLDER": str(folder),
                        "DSP7_BRIDGE_CONFIG": str(root / "seat.json"),
                        "PAPERCLIP_RUN_ID": folder.name,
                        "DSP7_SAME_SESSION_RESUME": "0",
                        "DSP7_EXECUTION_KIND": "development",
                    }
                    from seat_model import apply_environment
                    apply_environment(env,dict(runtime="deepseek",revision=2,model="deepseek-v4-flash",
                                               apiKey="seat-run-key",baseUrl=endpoint,effort="high"))
                    terminal = subprocess.run(
                        command,
                        cwd=root,
                        env=env,
                        input="/exit\n",
                        capture_output=True,
                        text=True,
                        timeout=45,
                    )
                    self.assertEqual(
                        terminal.returncode, 0, terminal.stderr + terminal.stdout
                    )
                    self.assertIn(EXPECTED_REPLY, terminal.stdout)
                    usage, status = read_usage(folder)
                    self.assertEqual(status, "observed")
                    self.assertEqual(
                        usage["modelUsage"]["deepseek-v4-flash"],
                        {
                            "inputTokens": 13,
                            "outputTokens": 5,
                            "cacheReadInputTokens": 7,
                        },
                    )
                    self.assertIn(
                        EXPECTED_REPLY, (folder / "deepseek-messages.jsonl").read_text()
                    )
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            [r[:3] for r in requests], [("/v1/messages", "deepseek-v4-flash", True)] * 2
        )
        self.assertTrue(any("seat_ping" in tool["name"] for tool in requests[-1][3]))
        self.assertEqual(
            json.loads(result.stdout)["usage"],
            {
                "inputTokens": 13,
                "outputTokens": 5,
                "cachedInputTokens": 7,
            },
        )
