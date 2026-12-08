#!/usr/bin/env python3
# Check cache break classes against a temporary transcript.
# Version: 1
# Last Changed: 2026-12-08 UTC

import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path


class BreaksTest(unittest.TestCase):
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
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "projects" / "project" / "session.jsonl"
            path.parent.mkdir(parents=True)
            path.write_text("\n".join(map(json.dumps, rows)))
            result = subprocess.check_output([sys.executable, Path(__file__).with_name("breaks.py")],
                                             env=dict(os.environ, CLAUDE_CONFIG_DIR=tmp), timeout=10)
        self.assertEqual(json.loads(result)["main"], {c: [1, 19600] for c in
                                                     ("contextmon cut", "no end mark", "same messages")})
