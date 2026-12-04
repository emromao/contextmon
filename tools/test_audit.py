#!/usr/bin/env python3
# Check the local run audit against temporary transcripts.
# Version: 1
# Last Changed: 2026-12-04 UTC

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import audit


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
        self.assertLess(audit.c5(self.runs, self.ev)[0]["net"], 0)
        self.lines.pop()
        self.req("after")
        self.load()
        self.assertFalse(audit.c5(self.runs, self.ev))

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

    def test_constant(self):
        self.assertIn(
            "chars / 2.6", (Path(audit.__file__).resolve().parents[1] / "plugin/hooks/body.ts").read_text()
        )

    def test_cli(self):
        self.loop()
        self.api("c", "b")
        self.read("x")
        self.load()

        def cli(*args):
            return subprocess.run(
                [sys.executable, audit.__file__, "--since", "2025-12-31", *args],
                timeout=10,
                check=False,
                capture_output=True,
                text=True,
                env=dict(os.environ, CLAUDE_CONFIG_DIR=str(self.cfg)),
            )

        default = cli()
        self.assertEqual(default.returncode, 0, default.stderr)
        self.assertLessEqual(len(default.stdout.splitlines()), 40)
        self.assertIn("re_reads", cli("--check", "C1").stdout)
        self.assertEqual(cli("--since", "bad").returncode, 2)
