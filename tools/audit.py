#!/usr/bin/env python3
# Audit local contextmon runs for pruning, recovery, cost and failures.
# Version: 7
# Last Changed: 2026-12-24 UTC

from __future__ import annotations

import argparse
import getpass
import itertools
import json
import os
import re
import sys
import tempfile
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from statistics import median
from time import monotonic

from breaks import WEIGHTS

LOSS = re.compile(
    r"(been|was|were|got) pruned|pruned from (my|the) context|left (my|the) context|(context|exploration|read|findings) (is|are|has been|have been|got|was|were) (pruned|gone|lost)|lost (a lot of )?(the )?context",
    re.IGNORECASE,
)
COMPLAINT = re.compile(
    r"you (seem|are) lost|you forgot|lost (the )?context|went out of context|already (told|said)",
    re.IGNORECASE,
)
SKIP = ("<system-reminder>", "<command-", "<local-command", "<task-notification>")
NONCES = re.compile(r"event nonces for this delivery: ([^\n—]*)")
NONCE_TAG = re.compile(r'<event nonce="([^"]+)"[^>]*>')
ANY_TAG = re.compile(r"<event\b[^>]*>")
EVAL_ID = re.compile(r'\beval="(\d+)"')
DISPATCHED = re.compile(r"^\(dispatched #(\d+)\)")
PRUNE_REF = re.compile(r"contextmon/prune/([\w-]+)|/s\d+/([0-9a-f]{8})p/")
LINE_PREFIX = re.compile(r"^\s*(?:\S*\.md[:-])?\d+[\t→:-]")
CLASSES = ("after_compaction", "after_prune", "unmatched", "in_context")
COUNTS = (
    *(c + "_chars" for c in CLASSES),
    "new_chars",
    "own_calls",
    "repeats",
    "foreign_calls",
    "no_output_calls",
    "mostly_dup_calls",
    *("mostly_dup_" + c for c in CLASSES),
)
BASH_READ = re.compile(r"(?:cd (\S+) && )?(?:cat|head(?: -n \d+)?|tail(?: -n \d+)?|sed -n \S+) (\S+)")


def redact(text):
    home = str(Path.home())
    text = text.replace(home, "~").replace(home.replace("/", "-"), "~")
    try:
        user = getpass.getuser()
    except (KeyError, OSError):  # a uid with no passwd row and no name in the environment
        return text
    return re.sub(rf"\b{re.escape(user)}\b", "<user>", text)


def timestamp(text):
    return datetime.fromisoformat(
        text.removesuffix("Z") + ("+00:00" if text.endswith("Z") else "")
    ).timestamp()


def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat()


def records(path, since, stats):
    if not path.exists() or path.stat().st_mtime < since:
        return
    last = None
    with path.open("rb") as stream:
        for line in stream:
            try:
                record = json.loads(line)
                if not isinstance(record, dict):
                    stats["parse_errors"] += 1
                    continue
                text = record.get("timestamp") or record.get("ts")
                if isinstance(text, str):
                    last = timestamp(text)
                elif last is None:
                    stats["no_ts_skipped"] += 1
                    continue
                else:
                    stats["ts_fallback"] += 1
                yield last, record
            except (ValueError, OverflowError):
                stats["parse_errors"] += 1


def parse_config(path, stats):
    if not path.exists():
        return {}
    try:
        obj = json.loads(path.read_bytes())
        if isinstance(obj, dict):
            return obj
    except ValueError:
        pass
    stats["parse_errors"] += 1
    return {}


def parse_events(path, since, stats):
    events = []
    first = None
    for ts, e in records(path, since, stats):
        if "event" not in e:
            continue
        first = ts if first is None else min(ts, first)
        if ts >= since and isinstance(e.get("session"), str):
            events.append(dict(e, time=ts, agent=e.get("agent") or "main"))
    stats.update(
        first_event=iso(first) if first is not None else None,
        coverage="none" if first is None else "partial" if first > since else "full",
    )
    return events


def repl_events(text):
    """Yield (eval id, body) of each accepted repl-eval event; a body runs to the next accepted tag."""
    nonces = NONCES.search(text)
    if nonces:
        good = set(re.findall(r"[\w-]+", nonces[1]))
        tags = [m for m in NONCE_TAG.finditer(text) if m[1] in good]
    else:
        tags = list(ANY_TAG.finditer(text))
    for m, after in itertools.zip_longest(tags, tags[1:]):
        ident = EVAL_ID.search(m[0])
        if 'kind="repl-eval"' in m[0] and ident:
            body = text[m.end() : after.start() if after else len(text)]
            end = body.rfind("</event>")
            yield ident[1], body[:end] if end >= 0 else body


def norm(text):
    return re.sub(r"[\\\"'\s]", "", text)


def line_key(line):
    line = LINE_PREFIX.sub("", LINE_PREFIX.sub("", line)).strip()
    return line[:160] if len(line) >= 30 else None


def parse_archive(folder):
    """Return (input -> write times, line keys, write times) of a session's prune files."""
    inputs, keys, written = defaultdict(list), set(), []
    for path in folder.glob("p*.md") if folder.is_dir() else ():
        if not re.fullmatch(r"p\d+\.md", path.name):
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        first = text.split("\n", 1)[0]
        try:
            at = timestamp(first.rsplit(" · ", 1)[1].strip()) if " · " in first else None
        except ValueError:
            at = None
        if at is not None:
            written.append(at)
        for line in text.split("\n"):
            if at is not None and line.startswith("input: "):
                inputs[norm(line[7:])].append(at)
            key = line_key(line)
            if key:
                keys.add(key)
    return inputs, keys, written


def readback_stats(readbacks, compacts, archive):
    inputs, keys, written = archive
    counts, by_day, seen, first = Counter(), Counter(), {}, None
    for rb in sorted(readbacks, key=lambda c: c["ts"]):
        if not rb["own"]:
            counts["foreign_calls"] += 1
            continue
        counts["own_calls"] += 1
        if rb["out"] is None:
            counts["no_output_calls"] += 1
            continue
        found = [k for k in map(line_key, rb["out"].split("\n")) if k in keys]
        dup = Counter()
        for k in found:
            r1 = seen.get(k)
            if r1 is None:
                counts["new_chars"] += len(k)
                continue
            a, b = r1["ts"], rb["ts"]
            if any(a < x <= b for x in compacts):
                cls = "after_compaction"
            elif any(a < x <= b for x in inputs.get(r1["input"], ())):
                cls = "after_prune"
            elif r1["input"] not in inputs and any(a < x <= b for x in written):
                cls = "unmatched"
            else:
                cls = "in_context"
                by_day[datetime.fromtimestamp(b).date().isoformat()] += len(k)
            dup[cls] += len(k)
            first = first or (b, k)
        for k in found:
            seen[k] = rb
        counts.update({c + "_chars": n for c, n in dup.items()})
        if dup:
            counts["repeats"] += 1
            if sum(dup.values()) >= sum(map(len, found)) / 2:
                counts["mostly_dup_calls"] += 1
                counts["mostly_dup_" + dup.most_common(1)[0][0]] += 1
    return {"counts": counts, "by_day": by_day, "first": first}


def read_path(name, args):
    if name == "Read":
        path = args.get("file_path")
        return path if isinstance(path, str) else None
    if name == "Bash":
        m = BASH_READ.fullmatch(str(args.get("command", "")).replace("'", "").replace('"', ""))
        if m:
            return os.path.join(m[1] or "", m[2])


def usage_counts(usage):
    """Return (input tokens, cache write tokens, write weight name); ValueError for a bad count."""
    creation = usage.get("cache_creation") or {}
    if not isinstance(creation, dict):
        raise ValueError("cache_creation is no object")
    counts = [usage.get(k, 0) for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")]
    ttls = [creation.get(f"ephemeral_{t}_input_tokens", 0) for t in ("5m", "1h")]
    if any(type(n) not in (int, float) for n in counts + ttls):
        raise ValueError("usage count is no number")
    return sum(counts), counts[2], "write5m" if ttls[0] > 0 and not ttls[1] else "write1h"


def parse_run(path, session, agent, kind, since, events, stats, saved_dir, archive):
    requests, api, calls, quotes, by_id, pending = {}, {}, {}, {}, {}, {}
    turns, complaints, api_jumps, compacts, readbacks = [], [], [], [], []
    sizes = Counter()
    generation = 0
    latest_eval = None
    script_cuts = set()
    first = None
    for ts, rec in records(path, since, stats):
        if ts < since:
            continue
        first = ts if first is None else min(first, ts)
        role = rec.get("type")
        if role == "api-request":
            if not isinstance(rec.get("id"), (str, int)):
                stats["parse_errors"] += 1
                continue
            keep = rec.get("keep", 0)
            base = api.get(rec.get("base"))
            if base and base[1] == generation and keep < base[0]:
                api_jumps.append(ts)
            api[rec["id"]] = (keep + len(rec.get("tail", [])), generation)
        if role == "system" and rec.get("subtype") == "compact_boundary":
            generation += 1
            compacts.append(ts)
        if role not in ("user", "assistant"):
            continue
        msg = rec.get("message", {})
        if not isinstance(msg, dict):
            stats["parse_errors"] += 1
            continue
        synthetic = msg.get("model") == "<synthetic>"
        usage = msg.get("usage")
        counts = None
        if role == "assistant" and not synthetic and isinstance(usage, dict):
            try:
                counts = usage_counts(usage)
            except ValueError:
                stats["parse_errors"] += 1
                continue
        content = msg.get("content", [])
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content or []
        blocks = [b for b in blocks if isinstance(b, dict)]
        if role == "user" and not (
            rec.get("isMeta") or rec.get("isCompactSummary") or "toolUseResult" in rec
        ):
            texts = [
                t
                for b in blocks
                if b.get("type") == "text" and isinstance(t := b.get("text"), str) and not t.startswith(SKIP)
            ]
            if texts:
                turns.append(ts)
                text = "\n".join(texts)
                if len(text) <= 300 and COMPLAINT.search(text):
                    complaints.append((ts, text))
        mid = msg.get("id") or rec.get("uuid") or ts
        if counts:
            requests[mid] = (requests.get(mid, (ts,))[0], *counts, generation)
        for b in blocks:
            typ = b.get("type")
            if role == "assistant" and typ in ("thinking", "text"):
                text = b.get(typ, "")
                match = LOSS.search(text)
                if match and mid not in quotes:
                    quotes[mid] = (
                        ts,
                        text[max(0, match.start() - 32) : match.end() + 80],
                        bool(re.search("skill|brief", text, re.IGNORECASE)),
                    )
            if role == "assistant" and typ == "tool_use":
                args = b.get("input") or {}
                if not isinstance(args, dict):
                    continue
                raw = json.dumps(args, ensure_ascii=False)
                path_read = read_path(b.get("name"), args)
                refs = PRUNE_REF.findall(raw)
                matches = [full == session if full else session.startswith(prefix) for full, prefix in refs]
                prune = any(matches)
                shorten = f"/contextmon/shorten/{session}/" in raw
                ident = b.get("id", "")
                visible = not (synthetic and rec.get("isVirtual"))
                if visible and matches:
                    own = all(matches)
                    by_id[ident] = {"ts": ts, "name": b.get("name"), "input": norm(raw), "own": own, "out": None}
                    readbacks.append(by_id[ident])
                if (
                    ident.startswith("repl_")
                    and re.fullmatch(r"[\w-]{1,128}", ident)
                    and (saved_dir / (ident + ".txt")).is_file()
                ):
                    script_cuts.add(ident)
                if path_read or prune or shorten:
                    # shortcut: overlapping scripts can mis-assign an inner call; key on the parent chain if that shows in results.
                    ev = latest_eval if synthetic and rec.get("isVirtual") else None
                    calls[ident] = {
                        "ts": ts,
                        "path": path_read,
                        "prune": prune,
                        "shorten": shorten,
                        "eval": ev,
                        "chars": 0,
                        "visible": visible,
                    }
            if role == "user" and typ == "tool_result":
                meta = rec.get("toolUseResult") or {}
                meta = meta if isinstance(meta, dict) else {}
                call = calls.get(b.get("tool_use_id"))
                output = b.get("content", "")
                if isinstance(output, list):
                    output = "\n".join(x.get("text", "") for x in output if isinstance(x, dict))
                if not isinstance(output, str):
                    output = ""
                if meta.get("asyncDispatched") and "evalId" in meta:
                    latest_eval = str(meta["evalId"])
                    if call:
                        call["eval"] = latest_eval
                elif call:
                    call["chars"] = max(len(output), meta.get("persistedOutputSize") or 0)
                rb = by_id.get(b.get("tool_use_id"))
                if rb:
                    receipt = DISPATCHED.match(output.strip()) if rb["name"] == "REPL" else None
                    if receipt:
                        pending[receipt[1]] = rb
                    else:
                        rb["out"] = output
                if 'kind="repl-eval"' in output:
                    for ident, body in repl_events(output):
                        sizes[ident] += len(body)
                        if ident in pending:
                            pending.pop(ident)["out"] = body
    reqs = sorted(requests.values())
    event_jumps = [e["time"] for e in events if e["event"] == "prune"]
    if api:
        source, jumps = "api-request", api_jumps
    elif event_jumps:
        source, jumps = "event", event_jumps
    else:
        source = "drop"
        jumps = [b[0] for a, b in itertools.pairwise(reqs) if a[1] - b[1] > 3000 and a[4] == b[4]]
    return {
        "path": str(path),
        "session": session,
        "agent": agent,
        "agentType": kind,
        "first": first,
        "requests": reqs,
        "jumps": sorted(jumps),
        "source": source,
        "calls": list(calls.values()),
        "sizes": sizes,
        "quotes": list(quotes.values()),
        "turns": sorted(turns),
        "complaints": complaints,
        "script_cuts": len(script_cuts),
        "readbacks": readback_stats(readbacks, compacts, archive),
    }


def load(cfg, since, session=""):
    """Parse the transcripts and events of the sessions whose ID starts with session."""
    stats = {"parse_errors": 0, "no_ts_skipped": 0, "ts_fallback": 0}
    root = cfg / "contextmon"
    config = parse_config(root / "config.json", stats)
    stats["config"] = {k: v for k, v in config.items() if k.startswith(("prune", "shorten"))}
    stats["weights"] = "list" if config.get("priceWeights") == "list" else "plan"
    events = [e for e in parse_events(root / "events.jsonl", since, stats) if e["session"].startswith(session)]
    grouped = defaultdict(list)
    for e in events:
        grouped[e["session"], e["agent"]].append(e)
    runs, archives = [], {}

    def add(path, session, agent):
        if path.stat().st_mtime >= since:
            if session not in archives:
                archives[session] = parse_archive(root / "prune" / session)
            kind = (
                "main"
                if agent == "main"
                else parse_config(path.with_suffix(".meta.json"), stats).get("agentType", "unknown")
            )
            run = parse_run(
                path,
                session,
                agent,
                kind,
                since,
                grouped[session, agent],
                stats,
                root / "shorten" / session,
                archives[session],
            )
            runs.append(dict(run, weights=stats["weights"]))

    projects = cfg / "projects"
    for path in projects.glob("*/*.jsonl"):
        if path.stem.startswith(session):
            add(path, path.stem, "main")
    for sub in projects.glob("*/*/subagents"):
        if sub.parent.name.startswith(session):
            for path in sub.rglob("agent-*.jsonl"):
                add(path, sub.parent.name, path.stem[6:])
    return runs, events, stats


def row(check, r, ts, evidence, **numbers):
    return dict(
        check=check,
        first=iso(ts),
        session=r["session"][:8],
        agent=r["agent"][:8],
        agentType=r["agentType"],
        path=r["path"],
        evidence=" ".join(redact(evidence).split())[:120],
        **numbers,
    )


def tokens(r, calls):
    chars = sum(c["chars"] for c in calls if c["eval"] is None)
    return round(
        (chars + sum(r["sizes"][e] for e in {c["eval"] for c in calls if c["eval"] is not None})) / 2.6, 1
    )


def file_reads(r):
    """Return (file reads, re-reads) of a run; with no jump, every repeat of a key is a re-read."""
    jumps, seen, reads, repeats = r["jumps"], {}, 0, []
    for call in sorted(r["calls"], key=lambda c: c["ts"]):
        if not call["path"]:
            continue
        reads += 1
        ts = call["ts"]
        key = (bisect_right(r["turns"], ts) if r["agent"] == "main" else 0, call["path"])
        count = bisect_right(jumps, ts)
        if key in seen and (count > seen[key] or not jumps):
            repeats.append(call)
        seen[key] = count
    return reads, repeats


def c1_baseline(runs):
    """Median re-read share of 0-jump runs per agentType, else per kind; returns {agentType: (base, runs)}."""
    shares = defaultdict(list)
    for r in runs:
        reads, repeats = file_reads(r) if not r["jumps"] else (0, [])
        if reads:
            shares[r["agentType"], reads >= 10].append(len(repeats) / reads)
            shares[r["agent"] == "main"].append(len(repeats) / reads)
    base = {}
    for r in runs:
        pool = shares[r["agentType"], True]
        pool = pool if len(pool) >= 5 else shares[r["agent"] == "main"]
        base[r["agentType"]] = (round(median(pool), 2) if pool else None, len(pool))
    return base


def c1(runs, events):
    rows = []
    base = c1_baseline(runs)
    for r in runs:
        jumps = r["jumps"]
        if not jumps:
            continue
        turn_jumps = Counter(bisect_right(r["turns"], j) for j in jumps)
        reads, repeats = file_reads(r)
        if len(repeats) >= 5 or (len(repeats) >= 3 and max(turn_jumps.values()) >= 2):
            paths = Counter(c["path"] for c in repeats)
            name, n = paths.most_common(1)[0]
            rows.append(
                row(
                    "C1",
                    r,
                    repeats[0]["ts"],
                    f"{n} × {name}",
                    jumps=len(jumps),
                    re_reads=len(repeats),
                    files=len(paths),
                    loss_quotes=len(r["quotes"]),
                    requests=len(r["requests"]),
                    tokens=tokens(r, repeats),
                    share=round(len(repeats) / reads, 2),
                    base=base[r["agentType"]][0],
                    base_runs=base[r["agentType"]][1],
                )
            )
    return rows


def c2(runs, events):
    return [
        row(
            "C2",
            r,
            r["quotes"][0][0],
            r["quotes"][0][1],
            hits=len(r["quotes"]),
            tag="skill/brief" if any(q[2] for q in r["quotes"]) else "",
        )
        for r in runs
        if r["jumps"] and r["quotes"]
    ]


def c3(runs, events):
    rows = []
    for r in runs:
        reads = [c for c in r["calls"] if c["prune"] and c["visible"]]
        if reads:
            rows.append(
                row(
                    "C3",
                    r,
                    reads[0]["ts"],
                    reads[0]["path"] or "prune path in input",
                    read_backs=len(reads),
                    tokens=tokens(r, reads),
                )
            )
    return rows


def c4(runs, events):
    rows = []
    for r in runs:
        n = len(r["requests"])
        if n < 100 or not r["jumps"]:
            continue
        peers = [
            len(p["requests"]) for p in runs if p is not r and p["agentType"] == r["agentType"] and p["jumps"]
        ]
        if len(peers) >= 3 and n >= 5 * median(peers):
            rows.append(
                row(
                    "C4",
                    r,
                    r["first"],
                    "association",
                    requests=n,
                    peer_median=median(peers),
                    jumps=len(r["jumps"]),
                )
            )
    return rows


def c5(runs, events):
    rows = []
    for r in runs:
        reqs = r["requests"]
        weights = WEIGHTS[r["weights"]]
        times = [q[0] for q in reqs]
        mapped = {bisect_left(times, j) for j in r["jumps"]}
        indices = sorted(mapped)
        baseline = median([q[2] for i, q in enumerate(reqs) if i not in mapped] or [0])
        saved = cost = 0
        for i, end in zip(indices, indices[1:] + [len(reqs)]):
            if 0 < i < len(reqs):
                q = reqs[i]
                saved += max(0, reqs[i - 1][1] - q[1]) * (end - i) * weights["read"]
                cost += max(0, q[2] - baseline) * weights[q[3]]
        if saved < cost:
            rows.append(
                row(
                    "C5",
                    r,
                    r["jumps"][0],
                    "input-token units",
                    jumps=len(r["jumps"]),
                    saved=round(saved, 2),
                    cost=round(cost, 2),
                    net=round(saved - cost, 2),
                )
            )
    return rows


def c6(runs, events):
    groups = defaultdict(list)
    for e in events:
        if e["event"] in ("shorten", "shorten-read"):
            groups[e["session"], e["agent"]].append(e)
    rows = []
    for r in runs:
        group = groups[r["session"], r["agent"]]
        cuts = [e for e in group if e["event"] == "shorten"]
        recoveries = [e for e in group if e["event"] == "shorten-read"]
        reads = [c for c in r["calls"] if c["shorten"]]
        if reads or recoveries:
            first = min([c["ts"] for c in reads] + [e["time"] for e in recoveries])
            script = sum(bool(re.search(r"(?:^|/)repl_[\w-]+", e.get("reason", ""))) for e in cuts)
            rows.append(
                row(
                    "C6",
                    r,
                    first,
                    "shorten recovery",
                    cuts=len(cuts),
                    saved=sum(e["tokens"] for e in cuts),
                    recoveries=max(len(reads), len(recoveries)),
                    tokens=tokens(r, reads),
                    script_cuts=max(script, r["script_cuts"]),
                )
            )
    return rows


def c7(runs, events):
    groups = defaultdict(list)
    for e in events:
        name, why = e["event"], e.get("reason", "")
        if (
            name in ("prune-off", "prune-release", "prune-status", "compact-failed", "dropped", "cache-alarm")
            or name == "prune-skip"
            and why in ("write", "shape", "error")
            or name == "refused"
            and why in ("off", "shape")
        ):
            groups[name, why].append(e)
    by_id = {(r["session"], r["agent"]): r for r in runs}
    rows = []
    for (name, why), group in groups.items():
        e = min(group, key=lambda e: e["time"])
        key = e["session"], e["agent"]
        r = by_id.get(
            key,
            {
                "session": key[0],
                "agent": key[1],
                "agentType": "main" if key[1] == "main" else "unknown",
                "path": "",
            },
        )
        affected = Counter((e["session"][:8], e["agent"][:8]) for e in group)
        rows.append(
            row(
                "C7",
                r,
                e["time"],
                f"{name} {why}",
                event=name,
                reason=why,
                count=len(group),
                last=iso(max(e["time"] for e in group)),
                sessions=sorted({s for s, a in affected}),
                runs={"/".join(k): v for k, v in affected.items()},
            )
        )
    return rows


def c8(runs, events):
    rows = []
    for r in runs:
        if r["agent"] != "main":
            continue
        jumped = {bisect_right(r["turns"], j) for j in r["jumps"]}
        for ts, text in r["complaints"]:
            turn = bisect_right(r["turns"], ts)
            if any(t in jumped for t in range(turn - 3, turn)):
                rows.append(row("C8", r, ts, text, hits=1))
    return rows


def c9(runs, events):
    rows = []
    for r in runs:
        stats = r["readbacks"]
        n = stats["counts"]
        if stats["first"]:
            chars = {c + "_chars": n[c + "_chars"] for c in CLASSES}
            rows.append(
                row(
                    "C9",
                    r,
                    stats["first"][0],
                    stats["first"][1][:70],
                    repeats=n["repeats"],
                    **chars,
                    new_chars=n["new_chars"],
                    foreign_calls=n["foreign_calls"],
                    no_output_calls=n["no_output_calls"],
                    mostly_dup_calls=n["mostly_dup_calls"],
                    tokens=round(sum(chars.values()) / 2.6, 1),
                )
            )
    return rows


def readback_totals(runs):
    totals = {}
    for kind in ("main", "subagent"):
        counts, days = Counter(dict.fromkeys(COUNTS, 0)), Counter()
        for r in runs:
            if (r["agent"] == "main") == (kind == "main"):
                counts.update(r["readbacks"]["counts"])
                days.update(r["readbacks"]["by_day"])
        totals[kind] = dict(counts, in_context_by_day=dict(sorted(days.items())))
    return totals


def save(path, entry, summary):
    """Print the change against the last good line, then append entry to path crash-safe."""
    old = path.read_bytes() if path.exists() else b""
    last = same = None
    for line in old.splitlines():
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if isinstance(obj, dict) and isinstance(obj.get("summary"), list):
            last = obj
            if obj.get("weights") == entry["weights"]:
                same = obj
    if last is None:
        print("first saved run")
    else:
        for s in summary:
            # C5 is a cost: only a run saved with the same weights compares.
            source = same if s["check"] == "C5" else last
            b = next((o for o in source["summary"] if isinstance(o, dict) and o.get("check") == s["check"]), {}) if source else {}
            changes = (f"{k} {b.get(k, '-')} -> {s[k]}" for k in ("runs", "hits", "tokens"))
            print(redact(f"{s['check']} " + ", ".join(changes)))
    if old and not old.endswith(b"\n"):
        old += b"\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=path.name + ".")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(old + (json.dumps(entry, ensure_ascii=False) + "\n").encode())
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


# These compare a run with the runs of other sessions.
ALL_SESSIONS = (c1, c4)
CHECKS = (c1, c2, c3, c4, c5, c6, c7, c8, c9)
HITS = ("re_reads", "hits", "read_backs", "jumps", "jumps", "recoveries", "count", "hits", "repeats")


class Parser(argparse.ArgumentParser):
    def _print_message(self, message, file=None):
        if message:
            super()._print_message(redact(message), file)


def main():
    if sys.version_info < (3, 11):
        print("Python 3.11+ is required", file=sys.stderr)
        return 2
    start = monotonic()
    p = Parser(description="Audit local contextmon runs.")
    now = datetime.now().astimezone()
    p.add_argument("--since", type=timestamp, default=(now - timedelta(days=7)).timestamp())
    p.add_argument("--session", default="")
    p.add_argument("--check", choices=[f"C{i}" for i in range(1, 10)])
    p.add_argument("--top", type=int, default=10)
    p.add_argument("--json", action="store_true")
    p.add_argument("--save", action="store_true", help="append the summary to contextmon/audit-history.jsonl")
    args = p.parse_args()
    if args.top < 1:
        p.error("--top must be positive")
    if args.save and args.session:
        p.error("--save stores all sessions: it does not go with --session")
    cfg = Path(os.getenv("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    if not cfg.is_dir():
        print(redact(f"config directory not found: {cfg}"), file=sys.stderr)
        return 1
    checks = [(c, m) for c, m in zip(CHECKS, HITS) if c.__name__.upper() == args.check and c not in ALL_SESSIONS]
    narrow = bool(args.session and checks)
    if not narrow:
        checks = list(zip(CHECKS, HITS))
    runs, events, header = load(cfg, args.since, args.session if narrow else "")
    if narrow:
        n = len({r["session"] for r in runs} | {e["session"] for e in events})
        header["scope"] = f"totals cover {n} session{'' if n == 1 else 's'}"
    header.update(
        since=iso(args.since),
        now=now.isoformat(),
        main=sum(r["agent"] == "main" for r in runs),
        subagent=sum(r["agent"] != "main" for r in runs),
        jumps={
            s: sum(len(r["jumps"]) for r in runs if r["source"] == s)
            for s in ("api-request", "event", "drop")
        },
        reasons=Counter(e.get("reason", "") for e in events if e["event"] == "prune"),
        sub_limit=sum(e["event"] == "prune-skip" and e.get("reason") == "sub-limit" for e in events),
        readbacks=readback_totals(runs),
    )
    selected = [r for r in runs if r["session"].startswith(args.session)]
    selected_paths = {r["path"] for r in selected}
    selected_events = [e for e in events if e["session"].startswith(args.session)]
    rows, summary = {}, []
    for check, metric in checks:
        name = check.__name__.upper()
        result = (
            [row for row in check(runs, events) if row["path"] in selected_paths]
            if check in ALL_SESSIONS
            else check(selected, selected_events)
        )
        rows[name] = sorted(result, key=lambda r: (-r[metric], r["first"]))
        counts = Counter()
        for r in result:
            counts.update(r["runs"] if check == c7 else {r["session"] + "/" + r["agent"]: r[metric]})
        summary.append(
            {
                "check": name,
                "runs": len(counts),
                "hits": sum(counts.values()),
                "tokens": round(sum(r.get("tokens", -r.get("net", 0)) for r in result), 1),
                "worst": counts.most_common(1)[0][0] if counts else "-",
            }
        )
    if args.check:
        rows = {args.check: rows[args.check]}
    header["seconds"] = round(monotonic() - start, 2)
    if header["parse_errors"]:
        print(redact(f"parse errors: {header['parse_errors']}"), file=sys.stderr)
    if args.json:
        print(redact(json.dumps({"header": header, "summary": summary, "rows": rows}, ensure_ascii=False)))
    else:
        readbacks = header.pop("readbacks")
        print(redact(json.dumps(header, ensure_ascii=False)))
        if args.check == "C9":
            main_days, sub_days = (readbacks[k].pop("in_context_by_day") for k in ("main", "subagent"))
            print(redact(json.dumps(readbacks, ensure_ascii=False)))
            print(f"in_context chars by day: {'day':10} {'main':>10} {'subagent':>10}")
            for d in sorted({*main_days, *sub_days}):
                print(f"{'':25}{d:10} {main_days.get(d, 0):10} {sub_days.get(d, 0):10}")
        if args.check:
            for r in rows[args.check][: args.top]:
                print(redact(json.dumps(r, ensure_ascii=False)))
        else:
            print(redact("check  runs  hits  tokens  worst run"))
            for r in summary:
                print(redact("{check:5} {runs:5} {hits:5} {tokens:10}  {worst}".format(**r)))
    if args.save:
        totals = readback_totals(runs)
        for t in totals.values():
            del t["in_context_by_day"]
        entry = {"at": datetime.now(timezone.utc).isoformat(), "since": iso(args.since), "summary": summary}
        entry.update(weights=header["weights"], readbacks=totals)
        save(cfg / "contextmon" / "audit-history.jsonl", entry, summary)


if __name__ == "__main__":
    sys.exit(main())
