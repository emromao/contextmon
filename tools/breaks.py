#!/usr/bin/env python3
# Classify cache breaks from consecutive request records.
# Version: 4
# Last Changed: 2026-12-24 UTC

import argparse
import json
import os
import sys
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from time import time

# Prices as multiples of 1 uncached input token: the sets of priceWeights in plugin/hooks/saved.ts.
WEIGHTS = {
    "plan": {"in": 1, "read": 0.04, "write5m": 2, "write1h": 2},
    "list": {"in": 1, "read": 0.1, "write5m": 1.25, "write1h": 2},
}
PLAN = WEIGHTS["plan"]


def content(message):
    value = message.get("content", "")
    if isinstance(value, str):
        return value
    return "\n".join(str(b.get("text", b.get("thinking", b.get("content", b.get("input", "")))))
                     for b in value or [] if isinstance(b, dict))


def classify(before, after, blobs):
    if before is None or after is None:
        return "no request record", None
    a, shape, marks = before
    b, next_shape, _ = after
    # Appending new messages leaves the previous prefix unchanged.
    k = next((i for i, h in enumerate(a) if i >= len(b) or b[i] != h), None)
    if shape != next_shape:
        return "system or tools changed", k
    if k is None:
        return ("no end mark" if a and len(a) - 1 not in marks else "same messages"), k
    old = blobs.get(a[k], {})
    old_text = content(old)
    new_text = content(blobs.get(b[k], {})) if k < len(b) else ""
    delta = new_text.count("[contextmon prune:") - old_text.count("[contextmon prune:")
    if delta:
        return ("contextmon cut" if delta > 0 else "contextmon cut undone"), k
    # One row left and the rest of the old prefix moved up by one.
    if b[k:len(a) - 1] == a[k + 1:]:
        return "row removed", k
    return "other change", k


def breaks(path, since):
    requests, blobs, seen = {}, {}, set()
    malformed = 0
    previous = latest = None
    with path.open("rb") as stream:
        for line in stream:
            try:
                row = json.loads(line)
                if not isinstance(row, dict):
                    raise ValueError("expected an object")
                kind = row.get("type")
                if kind == "api-request-blob":
                    if not isinstance(row["message"], dict) or not isinstance(row["hash"], str):
                        raise ValueError("invalid blob")
                    blobs[row["hash"]] = row["message"]
                elif kind == "api-request":
                    keep = row.get("keep") or 0
                    base = requests.get(row.get("base"))
                    request_id = row["id"]
                    hash(request_id)
                    record = None
                    if not keep or base is not None:
                        hashes = (base[0][:keep] if keep else []) + (row.get("tail") or [])
                        marks = {p[1] for c in row.get("cacheControl") or []
                                 if len(p := c.get("path", [])) >= 2 and p[0] == "messages"}
                        record = hashes, row.get("shapeHash"), marks
                    requests[request_id] = latest = record
                elif kind == "system" and row.get("subtype") == "compact_boundary":
                    previous = latest = None
                elif kind == "assistant":
                    msg = row.get("message") or {}
                    rid = row.get("requestId") or msg.get("id")
                    usage = msg.get("usage") or {}
                    read, write, inp = (usage.get(key) or 0 for key in
                                        ("cache_read_input_tokens", "cache_creation_input_tokens", "input_tokens"))
                    if rid in seen or not read + write + inp or not row.get("timestamp"):
                        continue
                    ts = datetime.fromisoformat(row["timestamp"]).timestamp()
                    hour = (usage.get("cache_creation") or {}).get("ephemeral_1h_input_tokens") or 0
                    if previous and ts >= since:
                        cached, total, then, model, before = previous
                        lost = total - read
                        if (cached and model == msg.get("model") and lost > 5000
                                and 0 <= ts - then <= (3600 if hour else 300)):
                            cause, k = classify(before, latest, blobs)
                            # Lost tokens cost the write weight when rewritten, the input weight when the reply reports no write.
                            extra = (min(lost, write) * (PLAN["write1h"] - PLAN["read"])
                                     + min(max(lost - write, 0), inp) * (PLAN["in"] - PLAN["read"]))
                            yield cause, extra, dict(file=path.stem[:8], time=row["timestamp"], k=k)
                    previous = read + write, read + write + inp, ts, msg.get("model"), latest
                    seen.add(rid)
                    latest = None
            except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
                malformed += 1
    if malformed:
        print(f"{path.name}: {malformed} malformed rows", file=sys.stderr)


def main():
    if sys.version_info < (3, 11):
        print("Python 3.11+ is required", file=sys.stderr)
        return 2
    parser = argparse.ArgumentParser(description="Classify cache breaks from local request records.")
    parser.add_argument("--days", type=int, default=3)
    days = parser.parse_args().days
    if days < 1:
        parser.error("--days must be positive")
    since = time() - days * 86400
    cfg = Path(os.getenv("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    if not cfg.is_dir():
        print(f"config directory not found: {cfg}", file=sys.stderr)
        return 1
    root = cfg / "projects"
    totals = {scope: defaultdict(lambda: [0, 0]) for scope in ("main", "sub")}
    samples = {scope: defaultdict(list) for scope in totals}
    for path in sorted(root.rglob("*.jsonl")):
        if path.stat().st_mtime < since:
            continue
        scope = "sub" if "subagents" in path.relative_to(root).parts[:-1] else "main"
        for cause, tokens, sample in breaks(path, since):
            pair = totals[scope][cause]
            pair[0] += 1
            pair[1] += tokens
            if len(samples[scope][cause]) < 3:
                samples[scope][cause].append(sample)
    for classes in totals.values():
        for pair in classes.values():
            pair[1] = round(pair[1], 2)
    print(json.dumps(dict(**totals, samples=samples), indent=2))


if __name__ == "__main__":
    sys.exit(main())
