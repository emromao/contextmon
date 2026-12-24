#!/usr/bin/env python3
# Check that the README documents each setting.
# Version: 1
# Last Changed: 2026-12-24 UTC

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class ReadmeTest(unittest.TestCase):
    def test_each_setting_has_a_table_row_and_is_in_the_key_list(self):
        source = (ROOT / "plugin/hooks/config.ts").read_text(encoding="utf-8")
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        defaults = re.search(r"DEFAULTS: Config = \{\n(.*?)\n\}", source, re.S).group(1)
        keys = re.findall(r"(\w+): ", defaults)
        self.assertGreater(len(keys), 30)
        listed = re.search(r"^- Config keys: (.*)$", readme, re.M).group(1)
        self.assertEqual([k for k in keys if f"\n| `{k}` |" not in readme], [])
        self.assertEqual([k for k in keys if f"`{k}`" not in listed], [])


if __name__ == "__main__":
    unittest.main()
