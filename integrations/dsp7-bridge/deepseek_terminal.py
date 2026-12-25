"""DeepSeek SDK terminal child owned by the seat wrapper and its execution permit."""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import threading
import uuid
from pathlib import Path

# The registered SDK interpreter runs with -I; only load bridge code next to this file.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from pilot import BridgeError, atomic_json, now, read_json
from deepseek_seat import local_settings
from managed_sessions import write_hook


def visible(value):
    return "".join(c for c in str(value) if c.isprintable() or c in "\n\t")


def question_answer(cancelled):
    """Release terminal input when the SDK withdraws its question."""
    print("请输入答复，直接回车取消：", end="", flush=True)
    if os.name == "nt":
        import msvcrt

        characters = []
        while not cancelled.wait(0.05):
            if not msvcrt.kbhit():
                continue
            char = msvcrt.getwch()
            if char in ("\r", "\n"):
                print(flush=True)
                return "".join(characters)
            if char in ("\x00", "\xe0"):
                msvcrt.getwch()
            elif char == "\b" and characters:
                characters.pop()
                print("\b \b", end="", flush=True)
            elif char.isprintable():
                characters.append(char)
                print(char, end="", flush=True)
    else:
        import select

        while not cancelled.is_set():
            if select.select([sys.stdin], [], [], 0.1)[0]:
                return sys.stdin.readline().rstrip("\r\n")
        if sys.stdin.isatty():
            import termios

            termios.tcflush(sys.stdin.fileno(), termios.TCIFLUSH)
    return ""


class SessionOutput:
    def __init__(self, folder, model, api_key=None):
        self.api_key = api_key
        self.folder = folder
        self.model = model
        self.seen = set()
        self.counts = dict(inputTokens=0, outputTokens=0, cacheReadInputTokens=0)
        self.complete = True

    def mask(self, value):
        if isinstance(value, str) and self.api_key:
            return value.replace(self.api_key, "[REDACTED]")
        if isinstance(value, list):
            return [self.mask(item) for item in value]
        if isinstance(value, dict):
            return {k:self.mask(v) for k,v in value.items()}
        return value

    def record(self, role, content, message_id, session_id=None):
        record = {
            "type": role,
            "timestamp": now(),
            "message": {"id": message_id, "content": content},
        }
        path = self.folder / "deepseek-messages.jsonl"
        if session_id and session_id != self.folder.name:
            # Collector reads subagent messages in separate streams. Session IDs are external input.
            child = hashlib.sha256(session_id.encode()).hexdigest()
            path = self.folder / self.folder.name / "subagents" / (child + ".jsonl")
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with os.fdopen(
            os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600),
            "a",
            encoding="utf-8",
        ) as stream:
            encoded = json.dumps(self.mask(record), ensure_ascii=False)
            stream.write(encoded + "\n")

    def observe(self, notification):
        if notification.method != "session.event":
            return
        event = notification.payload["event"]
        kind, data = event["type"], event["data"]
        key = (notification.payload["sessionId"], event["seq"])
        if kind not in ("assistant/message", "tool/result") or key in self.seen:
            return
        self.seen.add(key)
        message_id = f"{key[0]}:{key[1]}"
        if kind == "tool/result":
            for block in data.get("message", {}).get("content", []):
                if block.get("type") == "tool-result":
                    self.record(
                        "user",
                        [
                            {
                                "type": "tool_result",
                                "tool_use_id": block.get("callId")
                                or block.get("toolCallId"),
                                "content": block.get("content"),
                            }
                        ],
                        message_id,
                        key[0],
                    )
            return
        usage = data.get("usage") or {}
        counters = [
            usage.get("inputTokens"),
            usage.get("outputTokens"),
            usage.get("cacheReadTokens", 0),
            usage.get("cacheWriteTokens", 0),
        ]
        if any(type(v) is not int or v < 0 for v in counters) or not any(counters):
            self.complete = False
        else:
            self.counts["inputTokens"] += counters[0] + counters[3]
            self.counts["outputTokens"] += counters[1]
            self.counts["cacheReadInputTokens"] += counters[2]
        atomic_json(
            self.folder / "deepseek-usage.json",
            {
                "modelUsage": {self.model: self.counts},
                "source": "DeepSeek SDK",
                "complete": self.complete,
            },
        )
        blocks = []
        for block in data.get("message", {}).get("content", []):
            if block["type"] == "text":
                blocks.append(block)
                print(visible(block["text"]), flush=True)
            elif block["type"] == "tool-call":
                blocks.append(
                    {
                        "type": "tool_use",
                        "name": block.get("name"),
                        "id": block.get("toolCallId") or block.get("id"),
                        "input": block.get("input", block.get("arguments", {})),
                    }
                )
        self.record("assistant", blocks, message_id, key[0])


def read_usage(folder):
    path = folder / "deepseek-usage.json"
    if not path.is_file():
        return {}, "unknown"
    value = read_json(path)
    return value, "observed" if value.get("complete") else "unknown"


def decision_loop(client, folder, terminal_lock):
    try:
        while True:
            try:
                request = client.next_request()
            except Exception:
                return  # Runtime shutdown wakes the request queue.
            if request.method != "approval/request":
                client.respond_error(
                    request.id, code=-32601, message="Unsupported request"
                )
                continue
            data = request.payload
            with terminal_lock:
                write_hook(
                    folder,
                    "waiting",
                    "PermissionRequest",
                    wait_kind="permission",
                    tool_use_id=data.get("callId"),
                )
                print(
                    "DeepSeek 请求本次工具授权：",
                    visible(data.get("toolName")),
                    visible(data.get("reason") or ""),
                    flush=True,
                )
                answer = input("输入 allow-once 授权本次操作，回车拒绝：")
                client.respond(
                    request.id,
                    {
                        "outcome": "allowed-once"
                        if answer == "allow-once"
                        else "rejected"
                    },
                )
                write_hook(
                    folder, "executing", "PostToolUse", tool_use_id=data.get("callId")
                )
    except (EOFError, BrokenPipeError):
        client.close()
    except Exception:
        # SDK close wakes blocked readers. Close also rejects any outstanding request.
        client.close()


def stop_decision(run_id):
    kind = os.environ.get("DSP7_EXECUTION_KIND")
    if kind == "delivery":
        from delivery_execution import stop_hook

        return stop_hook()
    if kind == "analysis":
        from analysis_execution import stop_hook

        return stop_hook()
    proc = subprocess.run(
        [sys.executable, str(Path(__file__).with_name("interactive_wait.py"))],
        input=json.dumps({"hook_event_name": "Stop", "session_id": run_id}),
        text=True,
        stdout=subprocess.PIPE,
        check=True,
    )
    return json.loads(proc.stdout)


def run(run_id):
    from deepseek_harness import DeepSeekHarness

    folder = Path(os.environ["DSP7_MANAGED_FOLDER"])
    if folder.name != run_id or os.environ["PAPERCLIP_RUN_ID"] != run_id:
        raise BridgeError("DeepSeek 会话身份不匹配")
    seat_dir = Path(os.environ["DSP7_BRIDGE_CONFIG"]).parent
    override = os.environ.pop("DSP7_RUN_MODEL", None)
    if override:
        from seat_model import validate
        settings = validate(json.loads(override), "deepseek")
    else:
        settings = local_settings(seat_dir)
    output = SessionOutput(folder, settings["model"], settings["apiKey"])
    terminal_lock = threading.Lock()

    def ask(question, cancelled):
        if os.environ.get("DSP7_EXECUTION_KIND") == "delivery":
            from delivery_execution import context_from_env, create_native_question

            _, context, _ = context_from_env()
            create_native_question(
                Path(context["ticketDirectory"]) / "delivery-question.json",
                json.dumps(question.questions, ensure_ascii=False)[:4000],
            )
            return {"cancelled": True}
        if os.environ.get("DSP7_EXECUTION_KIND") == "analysis":
            # The analysis workflow accepts version-bound decisions through requirements.json.
            return {"cancelled": True}
        answers = []
        with terminal_lock:
            for item in question.questions:
                if cancelled.is_set():
                    return {"cancelled": True}
                print(visible(json.dumps(item, ensure_ascii=False)), flush=True)
                answer = question_answer(cancelled)
                if not answer or cancelled.is_set():
                    return {"cancelled": True}
                answers.append({"id": item["id"], "selected": [], "custom": answer})
        return {"answers": answers}

    patch = folder / "deepseek.patch.yml"
    harness = DeepSeekHarness(
        model=settings["model"],
        api_key=settings["apiKey"],
        base_url=settings.get("baseUrl"),
        **({"reasoning_effort": settings["effort"]} if settings.get("effort") else {}),
        cwd=os.getcwd(),
        dsh_home=str(folder / "sdk-home"),
        approval_requests=True,
        on_user_question=ask,
        patches=(str(patch),) if patch.is_file() else (),
        env={"DSH_PERMISSION_MODE": "workspace-write"},
    )
    try:
        harness.start()
        threading.Thread(
            target=decision_loop,
            args=(harness.client, folder, terminal_lock),
            daemon=True,
        ).start()
        session = harness.start_session(run_id)
        prompt = read_json(folder / "deepseek-prompt.json")["prompt"]
        while prompt and prompt.strip() != "/exit":
            output.record("user", prompt, str(uuid.uuid4()))
            result = session.run(prompt, on_notification=output.observe)
            if result.finish_reason != "completed":
                raise BridgeError("DeepSeek 会话未完成：" + str(result.finish_reason))
            decision = stop_decision(run_id)
            if decision.get("decision") == "block":
                prompt = decision["reason"]
            elif any(
                (folder / name).is_file()
                for name in ("delivery-completion.json", "analysis-completion.json")
            ):
                break
            else:
                with terminal_lock:
                    prompt = input("DeepSeek > ")
    finally:
        harness.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--session-id", type=uuid.UUID, required=True)
    try:
        run(str(parser.parse_args().session_id))
    except (Exception, KeyboardInterrupt) as error:
        print(
            "DeepSeek 运行终止（" + type(error).__name__ + "）", file=sys.stderr, flush=True
        )
        sys.exit(1)
