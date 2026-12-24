#!/usr/bin/env python3
# Check cache break classes against a temporary transcript.
# Version: 4
# Last Changed: 2026-12-24 UTC

import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path


class BreaksTest(unittest.TestCase):
    def test_malformed_rows(self):
        rows = [dict(type="api-request-blob"), dict(type="api-request"), None]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "projects" / "session.jsonl"
            path.parent.mkdir()
            path.write_text("\n".join(map(json.dumps, rows)) + "\n{")
            result = subprocess.run([sys.executable, Path(__file__).with_name("breaks.py")],
                                    env=dict(os.environ, CLAUDE_CONFIG_DIR=tmp), capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("4 malformed rows", result.stderr)
            self.assertEqual(json.loads(result.stdout)["main"], {})

    def test_no_config_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = cli(Path(tmp) / "absent")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("config directory not found", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_days_must_be_positive(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = cli(tmp, "--days", "0")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("--days must be positive", result.stderr)

    def test_python_requirement(self):
        for tool in ("audit.py", "breaks.py"):
            result = subprocess.run([sys.executable, "-c", "import runpy, sys; sys.version_info = (3, 10); "
                                     "runpy.run_path(sys.argv.pop(), run_name='__main__')",
                                     str(Path(__file__).with_name(tool))], cwd=Path(__file__).parent,
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("Python 3.11+", result.stderr)

    def test_classes(self):
        now = datetime.now(UTC).isoformat()
        rows = [dict(type="api-request-blob", hash=h, message=dict(role="user", content=text))
                for h, text in [("a", "before"), ("b", "[contextmon prune: note]")]]
        for i in range(4):
            rows.append(dict(type="api-request", id=i, base=i-1, keep=int(i >= 2),
                             tail=[["a"], ["b"], [], []][i], shapeHash="shape",
                             cacheControl=[] if i == 1 else [dict(path=["messages", 0, "content", 0])]))
            rows.append(dict(type="assistant", timestamp=now, requestId=str(i), message=dict(
                model="model", usage=dict(cache_creation_input_tokens=10000))))
        self.assertEqual(run(rows)["main"], {c: [1, 19600] for c in
                                             ("contextmon cut", "no end mark", "same messages")})

    def test_malformed_assistant_does_not_consume_id(self):
        now = datetime.now(UTC).isoformat()
        rows = [dict(type="assistant", timestamp=now, requestId=rid, message=dict(
            model="model", usage=dict(cache_creation_input_tokens=10000, cache_creation=creation)))
                for rid, creation in [("first", {}), ("second", "invalid"), ("second", {})]]
        self.assertEqual(run(rows)["main"], {"no request record": [1, 19600]})

    def test_miss_without_cache_write(self):
        # A provider that reports no cache writes bills a miss as uncached input.
        now = datetime.now(UTC).isoformat()
        rows = [dict(type="assistant", timestamp=now, requestId=str(i), message=dict(model="model", usage=u))
                for i, u in enumerate([dict(cache_read_input_tokens=20000, input_tokens=100),
                                       dict(input_tokens=20100)])]
        self.assertEqual(run(rows)["main"], {"no request record": [1, 19296]})


def cli(cfg, *args):
    return subprocess.run([sys.executable, Path(__file__).with_name("breaks.py"), *args], timeout=10,
                          env=dict(os.environ, CLAUDE_CONFIG_DIR=str(cfg)), capture_output=True, text=True)


def run(rows):
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "projects" / "project" / "session.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text("\n".join(map(json.dumps, rows)))
        return json.loads(subprocess.check_output([sys.executable, Path(__file__).with_name("breaks.py")],
                                                  env=dict(os.environ, CLAUDE_CONFIG_DIR=tmp), timeout=10))
