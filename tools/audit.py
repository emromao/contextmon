#!/usr/bin/env python3
# Audit local contextmon runs for pruning, recovery, cost and failures.
# Version: 1
# Last Changed: 2026-12-04 UTC

import argparse
import itertools
import json
import os
import re
import sys
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from datetime import UTC, datetime, timedelta
from pathlib import Path
from statistics import median
from time import monotonic

LOSS = re.compile(
    r"(been|was|were|got) pruned|pruned from (my|the) context|left (my|the) context|(context|exploration|read|findings) (is|are|has been|have been|got|was|were) (pruned|gone|lost)|lost (a lot of )?(the )?context",
    re.IGNORECASE,
)
COMPLAINT = re.compile(
    r"you (seem|are) lost|you forgot|lost (the )?context|went out of context|already (told|said)",
    re.IGNORECASE,
)
SKIP = ("<system-reminder>", "<command-", "<local-command", "<task-notification>")
EVAL = re.compile(r'<event\b[^>]*\bkind="repl-eval"[^>]*\beval="(\d+)"[^>]*>(.*?)</event>', re.DOTALL)
BASH_READ = re.compile(r"(?:cd (\S+) && )?(?:cat|head(?: -n \d+)?|tail(?: -n \d+)?|sed -n \S+) (\S+)")


def redact(text):
    home = str(Path.home())
    return text.replace(home, "~").replace(home.replace("/", "-"), "~")


def timestamp(text):
    return datetime.fromisoformat(
        text.removesuffix("Z") + ("+00:00" if text.endswith("Z") else "")
    ).timestamp()


def iso(ts):
    return datetime.fromtimestamp(ts, UTC).isoformat()


def records(path, since, stats):
    if not path.exists() or path.stat().st_mtime < since:
        return
    with path.open("rb") as stream:
        for line in stream:
            try:
                record = json.loads(line)
                if not isinstance(record, dict):
                    stats["parse_errors"] += 1
                    continue
                text = record.get("timestamp") or record.get("ts")
                if isinstance(text, str):
                    yield timestamp(text), record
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
        first = ts if first is None else min(ts, first)
        if ts >= since and isinstance(e.get("session"), str):
            events.append(dict(e, time=ts, agent=e.get("agent") or "main"))
    stats.update(
        first_event=iso(first) if first is not None else None,
        coverage="none" if first is None else "partial" if first > since else "full",
    )
    return events


def read_path(name, args):
    if name == "Read":
        path = args.get("file_path")
        return path if isinstance(path, str) else None
    if name == "Bash":
        m = BASH_READ.fullmatch(str(args.get("command", "")).replace("'", "").replace('"', ""))
        if m:
            return os.path.join(m[1] or "", m[2])


def parse_run(path, session, agent, kind, since, events, stats, saved_dir):
    requests, api, calls, quotes = {}, {}, {}, {}
    turns, complaints, api_jumps = [], [], []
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
            keep = rec.get("keep", 0)
            base = api.get(rec.get("base"))
            if base and base[1] == generation and keep < base[0]:
                api_jumps.append(ts)
            api[rec["id"]] = (keep + len(rec.get("tail", [])), generation)
        if role == "system" and rec.get("subtype") == "compact_boundary":
            generation += 1
        if role not in ("user", "assistant"):
            continue
        msg = rec.get("message") or {}
        content = msg.get("content", [])
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content or []
        blocks = [b for b in blocks if isinstance(b, dict)]
        if role == "user" and not (
            rec.get("isMeta") or rec.get("isCompactSummary") or "toolUseResult" in rec
        ):
            texts = [b["text"] for b in blocks if b.get("type") == "text" and not b["text"].startswith(SKIP)]
            if texts:
                turns.append(ts)
                text = "\n".join(texts)
                if len(text) <= 300 and COMPLAINT.search(text):
                    complaints.append((ts, text))
        mid = msg.get("id") or rec.get("uuid") or ts
        synthetic = msg.get("model") == "<synthetic>"
        usage = msg.get("usage")
        if role == "assistant" and not synthetic and isinstance(usage, dict):
            cache = usage.get("cache_creation_input_tokens", 0)
            requests[mid] = (
                requests.get(mid, (ts,))[0],
                usage.get("input_tokens", 0) + usage.get("cache_read_input_tokens", 0) + cache,
                cache,
                (usage.get("cache_creation") or {}).get("ephemeral_1h_input_tokens", 0),
                generation,
            )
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
                prune = f"/contextmon/prune/{session}/" in raw
                shorten = f"/contextmon/shorten/{session}/" in raw
                ident = b.get("id", "")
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
                if 'kind="repl-eval"' in output:
                    for match in EVAL.finditer(output):
                        sizes[match[1]] += match.end(2) - match.start(2)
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
    }


def load(cfg, since):
    stats = {"parse_errors": 0}
    root = cfg / "contextmon"
    config = parse_config(root / "config.json", stats)
    stats["config"] = {k: v for k, v in config.items() if k.startswith(("prune", "shorten"))}
    events = parse_events(root / "events.jsonl", since, stats)
    grouped = defaultdict(list)
    for e in events:
        grouped[e["session"], e["agent"]].append(e)
    runs = []

    def add(path, session, agent):
        if path.stat().st_mtime >= since:
            kind = (
                "main"
                if agent == "main"
                else parse_config(path.with_suffix(".meta.json"), stats).get("agentType", "unknown")
            )
            runs.append(
                parse_run(
                    path,
                    session,
                    agent,
                    kind,
                    since,
                    grouped[session, agent],
                    stats,
                    root / "shorten" / session,
                )
            )

    projects = cfg / "projects"
    for path in projects.glob("*/*.jsonl"):
        add(path, path.stem, "main")
    for sub in projects.glob("*/*/subagents"):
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


def c1(runs, events):
    rows = []
    for r in runs:
        jumps = r["jumps"]
        if not jumps:
            continue
        turn_jumps = Counter(bisect_right(r["turns"], j) for j in jumps)
        seen, repeats = {}, []
        for call in sorted(r["calls"], key=lambda c: c["ts"]):
            if not call["path"]:
                continue
            ts = call["ts"]
            key = (bisect_right(r["turns"], ts) if r["agent"] == "main" else 0, call["path"])
            count = bisect_right(jumps, ts)
            if key in seen and count > seen[key]:
                repeats.append(call)
            seen[key] = count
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
        reads = [c for c in r["calls"] if c["prune"]]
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
        times = [q[0] for q in reqs]
        indices = [bisect_left(times, j) for j in r["jumps"]]
        mapped = set(indices)
        baseline = median([q[2] for i, q in enumerate(reqs) if i not in mapped] or [0])
        saved = cost = 0
        for i, end in zip(indices, indices[1:] + [len(reqs)]):
            if 0 < i < len(reqs):
                q = reqs[i]
                saved += max(0, reqs[i - 1][1] - q[1]) * (end - i) * 0.1
                cost += max(0, q[2] - baseline) * (2.0 if q[3] > 0 else 1.25)
        if saved < cost:
            rows.append(
                row(
                    "C5",
                    r,
                    r["jumps"][0],
                    "input-token units",
                    jumps=len(indices),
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


CHECKS = (c1, c2, c3, c4, c5, c6, c7, c8)
HITS = ("re_reads", "hits", "read_backs", "jumps", "jumps", "recoveries", "count", "hits")


class Parser(argparse.ArgumentParser):
    def _print_message(self, message, file=None):
        if message:
            super()._print_message(redact(message), file)


def main():
    start = monotonic()
    p = Parser(description="Audit local contextmon runs.")
    now = datetime.now().astimezone()
    p.add_argument("--since", type=timestamp, default=(now - timedelta(days=7)).timestamp())
    p.add_argument("--session", default="")
    p.add_argument("--check", choices=[f"C{i}" for i in range(1, 9)])
    p.add_argument("--top", type=int, default=10)
    p.add_argument("--json", action="store_true")
    args = p.parse_args()
    if args.top < 1:
        p.error("--top must be positive")
    runs, events, header = load(Path(os.getenv("CLAUDE_CONFIG_DIR") or Path.home() / ".claude"), args.since)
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
    )
    selected = [r for r in runs if r["session"].startswith(args.session)]
    selected_paths = {r["path"] for r in selected}
    selected_events = [e for e in events if e["session"].startswith(args.session)]
    rows, summary = {}, []
    for check, metric in zip(CHECKS, HITS):
        name = check.__name__.upper()
        result = (
            [row for row in c4(runs, events) if row["path"] in selected_paths]
            if check == c4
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
    header["seconds"] = round(monotonic() - start, 2)
    if header["parse_errors"]:
        print(redact(f"parse errors: {header['parse_errors']}"), file=sys.stderr)
    if args.json:
        print(redact(json.dumps({"header": header, "summary": summary, "rows": rows}, ensure_ascii=False)))
    else:
        print(redact(json.dumps(header, ensure_ascii=False)))
        if args.check:
            for r in rows[args.check][: args.top]:
                print(redact(json.dumps(r, ensure_ascii=False)))
        else:
            print(redact("check  runs  hits  tokens  worst run"))
            for r in summary:
                print(redact("{check:5} {runs:5} {hits:5} {tokens:10}  {worst}".format(**r)))


if __name__ == "__main__":
    main()
