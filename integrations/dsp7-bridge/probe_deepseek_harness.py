"""Exercise the DeepSeek runtime independently of enrolled seats and task queues."""

import argparse
import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory


EXPECTED_REPLY = "PAPERCLIP_DSH_OK"
PROMPT = f"Reply with exactly {EXPECTED_REPLY}. Do not call any tools."
MAX_RECEIPT_COUNT = 2_147_483_647


def usage_from_notifications(notifications):
    """Count committed model steps, including events from SDK-tracked subagents."""
    input_tokens = output_tokens = cached_tokens = 0
    seen_events = set()
    for notification in notifications:
        if notification.method != "session.event":
            continue
        payload = notification.payload
        event = payload.get("event")
        if not isinstance(event, dict) or event.get("type") != "assistant/message":
            continue
        data = event.get("data")
        usage = data.get("usage") if isinstance(data, dict) else None
        if usage is None:
            return None
        if not isinstance(usage, dict):
            return None
        counts = [
            usage.get("inputTokens"), usage.get("outputTokens"),
            usage.get("cacheReadTokens", 0), usage.get("cacheWriteTokens", 0),
        ]
        if any(type(count) is not int or not 0 <= count <= MAX_RECEIPT_COUNT for count in counts):
            return None
        session_id, sequence = payload.get("sessionId"), event.get("seq")
        if isinstance(session_id, str) and type(sequence) is int:
            event_key = (session_id, sequence)
            if event_key in seen_events:
                continue
            seen_events.add(event_key)
        uncached, generated, cache_read, cache_write = counts
        input_tokens += uncached + cache_write
        output_tokens += generated
        cached_tokens += cache_read
    if not 0 < input_tokens + output_tokens + cached_tokens:
        return None
    if max(input_tokens, output_tokens, cached_tokens) > MAX_RECEIPT_COUNT:
        return None
    return {
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "cachedInputTokens": cached_tokens,
    }


def run_probe(harness_class, model):
    with TemporaryDirectory(prefix="paperclip-dsh-probe-") as directory:
        root = Path(directory)
        workspace = root / "workspace"
        workspace.mkdir()
        harness = harness_class(
            provider="deepseek-official",
            model=model,
            max_tokens=1024,
            cwd=str(workspace),
            dsh_home=str(root / "home"),
            request_timeout_seconds=30,
        )
        try:
            result = harness.run(PROMPT)
        finally:
            harness.close()
    return {
        "runtime": "deepseek-harness",
        "model": model,
        "finishReason": result.finish_reason,
        "expectedReply": result.final_response.strip() == EXPECTED_REPLY,
        "usage": usage_from_notifications(result.notifications),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default="deepseek-v4-flash")
    args = parser.parse_args()
    try:
        from deepseek_harness import DeepSeekHarness
    except ImportError:
        print("Probe requires deepseek-harness-sdk==0.2.3a3 in a separate Python environment.", file=sys.stderr)
        return 2
    if not os.environ.get("DEEPSEEK_API_KEY"):
        print("Set DEEPSEEK_API_KEY in the probe environment.", file=sys.stderr)
        return 2
    try:
        report = run_probe(DeepSeekHarness, args.model)
    except Exception as error:
        # Provider error details can include configured endpoints or credentials.
        print(f"DeepSeek Harness probe failed ({type(error).__name__}).", file=sys.stderr)
        return 1
    print(json.dumps(report))
    return 0 if report["finishReason"] == "completed" and report["expectedReply"] and report["usage"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
