#!/usr/bin/env python3
# Check the local run audit against temporary transcripts.
# Version: 7
# Last Changed: 2026-12-24 UTC

import getpass
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

import audit
from breaks import WEIGHTS


class AuditTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cfg = Path(tmp.name)
        self.path = self.cfg / "projects" / "project" / "session.jsonl"
        self.path.parent.mkdir(parents=True)
        self.events = []
        self.lines = []

    def add(self, kind, **fields):
        ts = f"2026-01-01T00:{len(self.lines) // 60:02}:{len(self.lines) % 60:02}Z"
        self.lines.append(dict(type=kind, timestamp=ts, **fields))
        return ts

    def msg(self, role, content, **fields):
        self.add(role, message=dict(content=content, **fields))

    def req(self, id, size=100, cache=0):
        self.msg("assistant", [], id=id, usage={"input_tokens": size, "cache_creation_input_tokens": cache})

    def api(self, id, base=None):
        self.add("api-request", id=id, base=base, keep=0, tail=["a"])

    def read(self, path, inner=False):
        id = str(len(self.lines))
        block = {"type": "tool_use", "name": "Read", "id": id, "input": {"file_path": str(self.cfg / path)}}
        self.add(
            "assistant",
            isVirtual=inner,
            message={"model": "<synthetic>" if inner else "model", "content": [block]},
        )
        return id

    def repl(self, id, script):
        block = {"type": "tool_use", "name": "REPL", "id": id, "input": {"code": script}}
        self.add("assistant", message={"model": "model", "content": [block]})

    def archive(self, n, at, inputs=(), lines=()):
        path = self.cfg / "contextmon" / "prune" / "session" / f"p{n}.md"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("\n".join([f"# contextmon prune p{n} · {at}", *("input: " + i for i in inputs), *lines]))

    def readback(self, lines, path="contextmon/prune/session/p1.md"):
        id = self.read(path)
        self.result(id, "\n".join(lines))
        return json.dumps({"file_path": str(self.cfg / path)})

    def c9(self):
        self.load()
        rows = audit.c9(self.runs, self.ev)
        return rows[0] if rows else None

    def cli(self, *args):
        return subprocess.run(
            [sys.executable, audit.__file__, "--since", "2025-12-31", *args],
            timeout=10,
            check=False,
            capture_output=True,
            text=True,
            env=dict(os.environ, CLAUDE_CONFIG_DIR=str(self.cfg)),
        )

    def result(self, id, text, **meta):
        self.add(
            "user",
            message={"content": [{"type": "tool_result", "tool_use_id": id, "content": text}]},
            toolUseResult=meta,
        )

    def event(self, event, **fields):
        self.events.append(
            dict(ts="2026-01-01T00:00:01Z", session="session", event=event, tokens=0, **fields)
        )

    def load(self):
        self.path.write_text("".join(json.dumps(r) + "\n" for r in self.lines))
        log = self.cfg / "contextmon" / "events.jsonl"
        log.parent.mkdir(exist_ok=True)
        log.write_text("".join(json.dumps(r) + "\n" for r in self.events))
        self.runs, self.ev, self.info = audit.load(self.cfg, 0)
        return self.runs[0]

    def loop(self):
        self.msg("user", "start")
        self.api("a")
        for p in "xy":
            self.read(p)
        self.api("b", "a")
        for p in "xyy":
            self.read(p)

    def test_model(self):
        for _ in range(4):
            self.req("same")
        self.repl("outer", "read(cfg + '/contextmon/prune/session/key')")
        self.result("outer", "(dispatched #2)", evalId=2, asyncDispatched=True)
        for _ in range(2):
            self.read("contextmon/prune/session/key", True)
        self.result("poll", '<event kind="repl-eval" eval="2">' + "a" * 26 + "</event>")
        self.assertEqual(len(self.load()["requests"]), 1)
        self.assertEqual(audit.c3(self.runs, self.ev)[0]["tokens"], 10)

    def test_jumps(self):
        self.api("a")
        self.api("b", "a")
        self.assertEqual(len(self.load()["jumps"]), 1)
        self.add("system", subtype="compact_boundary")
        self.api("c", "b")
        self.assertEqual(len(self.load()["jumps"]), 1)
        self.lines.clear()
        self.req("x")
        self.event("prune")
        self.assertEqual(self.load()["source"], "event")

    def test_event_without_kind(self):
        self.req("x")
        self.event("prune")
        del self.events[0]["event"]
        self.load()
        self.assertEqual(self.ev, [])

    def test_loop(self):
        self.loop()
        self.load()
        self.assertFalse(audit.c1(self.runs, self.ev))
        self.api("c", "b")
        self.read("x")
        self.load()
        self.assertEqual(audit.c1(self.runs, self.ev)[0]["re_reads"], 3)

    def test_loss(self):
        self.msg("assistant", [{"type": "thinking", "thinking": "The brief was pruned"}], id="q")
        self.load()
        self.assertFalse(audit.c2(self.runs, self.ev))
        self.event("prune")
        self.load()
        self.assertEqual(audit.c2(self.runs, self.ev)[0]["tag"], "skill/brief")

    def test_paths(self):
        self.read("contextmon/prune/other/key")
        self.load()
        self.assertFalse(audit.c3(self.runs, self.ev))
        self.read("contextmon/prune/session/key")
        self.load()
        self.assertEqual(audit.c3(self.runs, self.ev)[0]["read_backs"], 1)

    def test_prune_alias_paths(self):
        self.path = self.path.with_name('abcdef12-session.jsonl')
        self.read('/tmp/s123/abcdef12p/p1.md')
        self.read('/tmp/s123/abcdef13p/p1.md')
        counts = self.load()['readbacks']['counts']
        self.assertEqual((counts['own_calls'], counts['foreign_calls']), (1, 1))
        self.assertEqual(audit.c3(self.runs, self.ev)[0]['read_backs'], 1)

    def test_peers(self):
        self.event("prune")
        self.req("x")
        r = self.load()
        peers = [dict(r, session=str(i)) for i in range(3)]
        long = dict(r, requests=r["requests"] * 100)
        self.assertTrue(audit.c4([long, *peers], self.ev))
        self.assertFalse(audit.c4([long, *peers[:2]], self.ev))

    def test_cost(self):
        self.req("before", 1000)
        self.api("a")
        self.api("b", "a")
        self.req("after", 100, 500)
        self.load()
        first = audit.c5(self.runs, self.ev)[0]
        self.assertLess(first["net"], 0)
        self.runs[0]["jumps"] *= 2
        twice = audit.c5(self.runs, self.ev)[0]
        self.assertEqual(twice["jumps"], 2)
        self.assertEqual(twice["cost"], first["cost"])
        self.lines.pop()
        self.req("after")
        self.load()
        self.assertFalse(audit.c5(self.runs, self.ev))

    def test_cost_weights(self):
        config = self.cfg / "contextmon" / "config.json"
        config.parent.mkdir()
        self.req("before", 1000)
        self.api("a")
        self.api("b", "a")
        for raw, ttl, saved, cost in (
            ({}, "5m", 16, 1000),
            ({"priceWeights": "other"}, "1h", 16, 1000),
            ({"priceWeights": "list"}, "1h", 40, 1000),
            ({"priceWeights": "list"}, "5m", 40, 625),
            ({"priceWeights": "list"}, None, 40, 1000),
        ):
            with self.subTest(raw=raw, ttl=ttl):
                config.write_text(json.dumps(raw))
                creation = {f"ephemeral_{ttl}_input_tokens": 500} if ttl else {}
                usage = {"input_tokens": 100, "cache_creation_input_tokens": 500, "cache_creation": creation}
                self.msg("assistant", [], id="after", usage=usage)
                self.load()
                self.lines.pop()
                row = audit.c5(self.runs, self.ev)[0]
                self.assertEqual((row["saved"], row["cost"]), (saved, cost))

    def test_weights_match_the_mod(self):
        text = (Path(audit.__file__).resolve().parents[1] / "plugin/hooks/saved.ts").read_text()
        plan, listed = WEIGHTS["plan"], WEIGHTS["list"]
        self.assertIn("const plan = { " + ", ".join(f"{k}: {v}" for k, v in plan.items()) + ",", text)
        changed = {k: v for k, v in listed.items() if v != plan[k]}
        self.assertIn("const list = { ...plan, " + ", ".join(f"{k}: {v}" for k, v in changed.items()) + " }", text)

    def test_recovery(self):
        self.read("ordinary")
        self.load()
        self.assertFalse(audit.c6(self.runs, self.ev))
        self.event("shorten-read")
        self.load()
        self.assertEqual(audit.c6(self.runs, self.ev)[0]["recoveries"], 1)
        self.read("contextmon/shorten/session/key")
        self.load()
        self.assertEqual(audit.c6(self.runs, self.ev)[0]["recoveries"], 1)

    def test_failures(self):
        self.event("prune-off")
        self.event("refused", reason="gate")
        self.load()
        self.assertEqual([r["event"] for r in audit.c7(self.runs, self.ev)], ["prune-off"])

    def test_complaint(self):
        self.msg("user", "you forgot")
        self.api("a")
        self.api("b", "a")
        self.add("user", message={"content": "you forgot"}, isCompactSummary=True)
        self.load()
        self.assertFalse(audit.c8(self.runs, self.ev))
        self.msg("user", "you seem lost")
        self.load()
        self.assertEqual(audit.c8(self.runs, self.ev)[0]["evidence"], "you seem lost")

    def test_coverage(self):
        self.event("prune")
        self.load()
        self.assertEqual(self.info["coverage"], "partial")

    def test_redact(self):
        home = str(Path.home())
        self.assertEqual(audit.redact(home + " " + home.replace("/", "-")), "~ ~")
        self.assertEqual(audit.redact(f"-rw------- 1 {getpass.getuser()} x p1.md"), "-rw------- 1 <user> x p1.md")

    def test_no_login_name(self):
        for error in (KeyError, OSError):
            with mock.patch("getpass.getuser", side_effect=error):
                self.assertEqual(audit.redact("a b"), "a b")

    def test_malformed_rows(self):
        self.api("a")
        self.add("api-request", base="a", keep=0, tail=["a"])
        self.msg("user", [{"type": "text"}, {"type": "text", "text": "start"}])
        run = self.load()
        self.assertEqual((len(run["turns"]), run["jumps"]), (1, []))
        self.assertEqual(self.info["parse_errors"], 1)

    def test_bad_usage_and_message(self):
        self.req("good")
        for usage in (
            {"input_tokens": None},
            {"cache_read_input_tokens": "5"},
            {"cache_creation_input_tokens": True},
            {"cache_creation": {"ephemeral_1h_input_tokens": None}},
            {"cache_creation": "bad"},
        ):
            self.msg("assistant", [], id="bad", usage=usage)
        for message in ("text", None, []):
            self.add("user", message=message)
        self.assertEqual(len(self.load()["requests"]), 1)
        self.assertEqual(self.info["parse_errors"], 8)

    def test_session_parses_only_its_files(self):
        self.read("contextmon/prune/session/key")
        self.event("prune-off")
        self.events.append(dict(self.events[0], session="other", event="prune"))
        self.load()
        self.path.with_name("other.jsonl").write_text("{bad\n")
        sub = self.path.parent / "session" / "subagents" / "agent-a.jsonl"
        sub.parent.mkdir(parents=True)
        sub.write_text(self.path.read_text())

        def header(*args):
            return json.loads(self.cli("--json", "--session", "session", *args).stdout)

        narrow = header("--check", "C3")
        self.assertEqual([s["check"] for s in narrow["summary"]], ["C3"])
        self.assertEqual(len(narrow["rows"]["C3"]), 2)
        head = narrow["header"]
        self.assertEqual(head["scope"], "totals cover 1 session")
        self.assertEqual((head["main"], head["subagent"], head["parse_errors"], head["reasons"]), (1, 1, 0, {}))
        for args in ((), ("--check", "C1"), ("--check", "C4")):
            full = header(*args)
            self.assertNotIn("scope", full["header"])
            self.assertEqual((full["header"]["main"], full["header"]["parse_errors"]), (2, 1))
            self.assertEqual(len(full["summary"]), 9)
            self.assertEqual(list(full["rows"]), [args[1]] if args else [f"C{i}" for i in range(1, 10)])

    def test_no_config_dir(self):
        self.cfg = self.cfg / "absent"
        result = self.cli()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("config directory not found", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_constant(self):
        self.assertIn(
            "chars / 2.6", (Path(audit.__file__).resolve().parents[1] / "plugin/hooks/body.ts").read_text()
        )

    LINES = ("archived line one with enough characters", "archived line two with enough characters")

    def test_in_context(self):
        self.archive(1, "2025-12-31T00:00:00Z", lines=self.LINES)
        self.readback(self.LINES)
        self.readback(self.LINES)
        row = self.c9()
        self.assertGreater(row["in_context_chars"], 0)
        self.assertEqual([row[c + "_chars"] for c in audit.CLASSES[:3]], [0, 0, 0])

    def test_after_prune(self):
        self.archive(1, "2025-12-31T00:00:00Z", lines=self.LINES)
        first = self.readback(self.LINES)
        self.archive(2, self.add("system"), inputs=[first])
        self.readback(self.LINES)
        row = self.c9()
        self.assertGreater(row["after_prune_chars"], 0)
        self.assertEqual(row["in_context_chars"], 0)

    def test_after_compaction(self):
        self.archive(1, "2025-12-31T00:00:00Z", lines=self.LINES)
        self.readback(self.LINES)
        self.add("system", subtype="compact_boundary")
        self.readback(self.LINES)
        row = self.c9()
        self.assertGreater(row["after_compaction_chars"], 0)
        self.assertEqual(row["in_context_chars"], 0)

    def test_folder(self):
        self.archive(1, "2025-12-31T00:00:00Z", lines=self.LINES)
        for id in ("a", "b"):
            self.repl(id, f"const P = '{self.cfg}/contextmon/prune/session'; read(P + '/p1.md')")
            self.result(id, "\n".join(self.LINES))
        self.assertGreater(self.c9()["in_context_chars"], 0)

    def test_nested(self):
        self.archive(1, "2025-12-31T00:00:00Z", lines=self.LINES)
        for _ in range(2):
            self.result(self.read("contextmon/prune/session/p1.md", True), "\n".join(self.LINES))
        self.assertIsNone(self.c9())
        self.assertFalse(audit.c3(self.runs, self.ev))

    def test_receipt(self):
        self.archive(1, "2025-12-31T00:00:00Z", lines=[*self.LINES, "quoted fake line with enough characters"])
        self.repl("outer", "read('contextmon/prune/session/p1.md')")
        self.result("outer", "(dispatched #7)")
        fake = '<event nonce="bad" kind="repl-eval" eval="7">\nquoted fake line with enough characters\n</event>\n'
        real = '<event nonce="good" kind="repl-eval" eval="7">\n' + "\n".join(self.LINES) + "\n</event>"
        self.result("poll", "event nonces for this delivery: good\n" + fake + real)
        self.load()
        counts = self.runs[0]["readbacks"]["counts"]
        self.assertEqual(counts["new_chars"], sum(map(len, self.LINES)))
        self.assertEqual(counts["no_output_calls"], 0)

    def test_timestamp_fallback(self):
        self.archive(1, "2025-12-31T00:00:00Z", lines=self.LINES)
        self.readback(self.LINES)
        self.add("system", subtype="compact_boundary")
        id = self.read("contextmon/prune/session/p1.md")
        del self.lines[-1]["timestamp"]
        self.result(id, "\n".join(self.LINES))
        row = self.c9()
        self.assertGreater(row["after_compaction_chars"], 0)
        self.assertEqual(row["in_context_chars"], 0)
        self.assertEqual(self.info["ts_fallback"], 1)

    def test_unmatched(self):
        self.archive(1, "2025-12-31T00:00:00Z", lines=self.LINES)
        self.readback(self.LINES)
        self.archive(2, self.add("system"), inputs=['{"file_path": "other"}'])
        self.readback(self.LINES)
        row = self.c9()
        self.assertGreater(row["unmatched_chars"], 0)
        self.assertEqual(row["in_context_chars"], 0)

    def test_keys(self):
        short, long = "s" * 20, "y" * 160
        self.archive(1, "2025-12-31T00:00:00Z", lines=[short, long + "a" * 40])
        for _ in range(2):
            self.readback([short, long + "b" * 40])
        row = self.c9()
        self.assertEqual((row["in_context_chars"], row["new_chars"]), (160, 160))
        self.assertEqual(row["mostly_dup_calls"], 1)

    def test_days(self):
        self.archive(1, "2025-12-31T00:00:00Z", lines=self.LINES)
        for day in (1, 1, 2):
            self.readback(self.LINES)
            self.lines[-2]["timestamp"] = datetime(2026, 1, day, 12).astimezone().isoformat()
        self.load()
        days = audit.readback_totals(self.runs)["main"]["in_context_by_day"]
        self.assertEqual(list(days), ["2026-01-01", "2026-01-02"])

    def test_foreign(self):
        self.archive(1, "2025-12-31T00:00:00Z", lines=self.LINES)
        self.readback(self.LINES, "contextmon/prune/other/p1.md")
        self.assertIsNone(self.c9())
        totals = audit.readback_totals(self.runs)["main"]
        self.assertEqual(totals["foreign_calls"], 1)
        self.assertEqual(sum(totals[c + "_chars"] for c in audit.CLASSES), 0)

    def test_baseline(self):
        self.loop()
        self.api("c", "b")
        self.read("x")
        r = self.load()
        quiet = []
        for k in range(5):
            paths = ["p0"] * (k + 1) + [f"q{i}" for i in range(9 - k)]
            calls = [{"ts": i, "path": p, "eval": None, "chars": 0} for i, p in enumerate(paths)]
            quiet.append(dict(r, session=str(k), jumps=[], calls=calls))
        row = audit.c1([r, *quiet], self.ev)[0]
        self.assertEqual((row["share"], row["base"], row["base_runs"]), (0.5, 0.2, 5))

    def test_save(self):
        self.loop()
        self.load()
        history = self.cfg / "contextmon" / "audit-history.jsonl"
        first = self.cli("--save")
        self.assertIn("first saved run", first.stdout)
        second = self.cli("--save")
        self.assertIn("C1 runs 0 -> 0", second.stdout)
        self.assertEqual(len(history.read_text().splitlines()), 2)
        with history.open("a") as stream:
            stream.write('{"torn')
        third = self.cli("--save")
        self.assertEqual(third.returncode, 0, third.stderr)
        self.assertIn(" -> ", third.stdout)
        lines = history.read_text().splitlines()
        self.assertEqual((len(lines), lines[2]), (4, '{"torn'))
        self.assertIn("summary", json.loads(lines[3]))

    def test_save_compares_c5_by_weights(self):
        self.load()
        history = self.cfg / "contextmon" / "audit-history.jsonl"

        def saved(hits, **fields):
            return json.dumps(dict(summary=[dict(check=c, runs=0, hits=hits, tokens=0) for c in ("C1", "C5")], **fields))

        history.write_text("\n".join([saved(7, weights="plan"), saved(8, weights="list"), saved(9)]) + "\n")
        text = self.cli("--save").stdout
        self.assertIn("C1 runs 0 -> 0, hits 9 -> 0", text)
        self.assertIn("C5 runs 0 -> 0, hits 7 -> 0", text)
        self.assertEqual(json.loads(history.read_text().splitlines()[-1])["weights"], "plan")
        history.write_text(saved(9) + "\n")
        self.assertIn("C5 runs - -> 0, hits - -> 0", self.cli("--save").stdout)

    def test_save_refuses_session(self):
        self.load()
        result = self.cli("--save", "--session", "session")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertFalse((self.cfg / "contextmon" / "audit-history.jsonl").exists())

    def test_cli(self):
        self.loop()
        self.api("c", "b")
        self.read("x")
        self.load()
        default = self.cli()
        self.assertEqual(default.returncode, 0, default.stderr)
        self.assertLessEqual(len(default.stdout.splitlines()), 40)
        self.assertIn("re_reads", self.cli("--check", "C1").stdout)
        self.assertEqual(self.cli("--since", "bad").returncode, 2)
