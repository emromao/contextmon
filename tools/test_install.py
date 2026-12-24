# Version: 6
# Last Changed: 2026-12-24 UTC

import fcntl
import json
import multiprocessing
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import chdir
from pathlib import Path

from install import upsert_entry

NAME = "mods-test"
KEY = "contextmon@mods-test"
OLD = "contextmon@contextmon"
SCRIPT = Path(__file__).with_name("install.py")


def repeat_entry(root, plugin):
    for _ in range(20):
        upsert_entry(root, NAME, plugin)


class InstallTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        self.market = root / "market"
        self.cfg = root / "config"
        self.cfg.mkdir()
        self.settings = self.cfg / "settings.json"
        self.managed = root / "managed"
        self.log = root / "calls"
        self.log.touch()
        self.env = dict(os.environ, HOME=tmp.name, XDG_DATA_HOME=str(root / "data"),
                        PATH=f"{root}:{os.environ['PATH']}", CLAUDE_CONFIG_DIR=str(self.cfg),
                        CONTEXTMON_MANAGED_DIR=str(self.managed), CALLS=str(self.log),
                        MARKETS="[]", PLUGINS="[]", FAIL="")
        stub = root / "claude"
        stub.write_text('''#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["CALLS"], "a") as f:
    print(json.dumps(args), file=f)
if args == ["plugin", "marketplace", "list", "--json"]:
    markets = os.environ["MARKETS"]
    if "LOCKED_MARKETS" in os.environ:
        import fcntl
        try:
            with open(os.environ["INSTALL_LOCK"]) as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except FileNotFoundError:
            pass
        except BlockingIOError:
            markets = os.environ["LOCKED_MARKETS"]
    if os.path.exists(os.environ["CALLS"] + ".added"):
        markets = os.environ["AFTER_ADD_MARKETS"]
    print(markets)
elif args == ["plugin", "list", "--json"]:
    print(os.environ["PLUGINS"])
elif args[1:3] == ["marketplace", "add"] and "AFTER_ADD_MARKETS" in os.environ:
    open(os.environ["CALLS"] + ".added", "a").close()
    sys.exit(1)
elif args[1] == os.environ["FAIL"]:
    sys.exit(1)
''', encoding="utf-8")
        stub.chmod(0o755)

    def cli(self, *args, code=0):
        result = subprocess.run([sys.executable, SCRIPT, *args], env=self.env, check=False,
                                capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, code, result.stderr)
        return result.stdout + result.stderr

    def install(self, code=0):
        return self.cli("--marketplace-dir", self.market, "--marketplace-name", NAME, code=code)

    @property
    def manifest(self):
        return self.market / ".claude-plugin/marketplace.json"

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_flags_install(self):
        self.install()
        target = self.market / "contextmon"
        self.assertTrue((target / ".installed-copy").is_file())
        self.assertTrue((target / ".claude-plugin/plugin.json").is_file())
        for path in ("tests", ".claude-plugin/types"):
            self.assertFalse((target / path).exists())
        self.assertEqual(json.loads(self.manifest.read_bytes()), {"name": NAME, "owner": {"name": NAME},
                         "plugins": [{"name": "contextmon", "source": "./contextmon"}]})
        self.assertIn(["plugin", "marketplace", "add", str(self.market)], self.calls())
        self.assertIn(["plugin", "install", KEY], self.calls())

    def test_defaults(self):
        self.cli()
        self.assertTrue((Path(self.env['XDG_DATA_HOME']) / "claude-plugins/contextmon/.installed-copy").exists())
        self.assertIn(["plugin", "install", "contextmon@claude-plugins"], self.calls())

    def test_one_flag_exit_2(self):
        self.cli("--marketplace-dir", self.market, code=2)
        self.cli("--marketplace-name", NAME, code=2)
        self.assertFalse(self.market.exists())
        self.assertFalse(self.calls())

    def other_copy(self, scope):
        self.env['PLUGINS'] = json.dumps([{"id": OLD, "scope": scope}])
        text = self.install()
        self.assertTrue(self.manifest.exists())
        self.assertTrue((self.market / "contextmon/.installed-copy").exists())
        self.assertFalse(self.settings.exists())
        self.assertTrue(all('list' in args for args in self.calls()))
        return text

    def test_other_copy_user_scope(self):
        self.assertIn(f"claude plugin uninstall {OLD}", self.other_copy("user"))

    def test_other_copy_managed_scope(self):
        text = self.other_copy("managed")
        self.assertIn(f'"enabledPlugins": {{ "{KEY}": true }}', text)
        self.assertIn(f"the managed settings still enable {OLD}", text)

    def test_managed_no_other_copy(self):
        dropins = self.managed / "managed-settings.d"
        dropins.mkdir(parents=True)
        (dropins / "policy.json").touch()
        self.assertIn(f'"appendPlugins": ["{KEY}"]', self.install())
        self.assertIn(["plugin", "install", KEY], self.calls())
        self.assertFalse(self.settings.exists())

    def test_managed_only_key_installs_at_user_scope(self):
        self.env['PLUGINS'] = json.dumps([{"id": KEY, "scope": "managed"}])
        self.install()
        self.assertIn(["plugin", "install", KEY], self.calls())

    def test_registration_uses_locked_listing(self):
        self.env.update(LOCKED_MARKETS=json.dumps([{"name": NAME, "path": str(self.market)}]),
                        INSTALL_LOCK=str(self.market / ".contextmon-install.lock"))
        self.install()
        self.assertIn(["plugin", "marketplace", "update", NAME], self.calls())
        self.assertNotIn(["plugin", "marketplace", "add", str(self.market)], self.calls())

    def test_concurrent_marketplace_add_recovers_as_update(self):
        self.env['AFTER_ADD_MARKETS'] = json.dumps([{"name": NAME, "path": str(self.market)}])
        self.install()
        self.assertEqual(self.calls()[-4:], [["plugin", "marketplace", "add", str(self.market)],
                         ["plugin", "marketplace", "list", "--json"], ["plugin", "marketplace", "update", NAME],
                         ["plugin", "install", KEY]])
        self.assertTrue(self.manifest.exists())

    def test_held_install_lock_times_out_without_changes(self):
        self.market.mkdir()
        path = self.market / ".contextmon-install.lock"
        with path.open("a") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            result = subprocess.run([sys.executable, "-c", "import install; install.LOCK_WAIT_S = 1; install.main()",
                                     "--marketplace-dir", self.market, "--marketplace-name", NAME],
                                    cwd=SCRIPT.parent, env=self.env, check=False, capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"{path} is held by another installer", result.stderr)
        self.assertEqual(list(self.market.iterdir()), [path])
        self.assertFalse(self.settings.exists())
        self.assertEqual(self.calls(), [["plugin", "marketplace", "list", "--json"]])

    def test_rerun_one_entry(self):
        self.install()
        self.env.update(MARKETS=json.dumps([{"name": NAME, "path": str(self.market)}]),
                        PLUGINS=json.dumps([{"id": KEY, "scope": 'user'}]))
        self.install()
        self.assertEqual(len(json.loads(self.manifest.read_bytes())['plugins']), 1)
        self.assertEqual(json.loads(self.settings.read_bytes())['appendPlugins'], [KEY])
        self.assertIn(["plugin", "marketplace", "update", NAME], self.calls())
        self.assertIn(["plugin", "update", KEY], self.calls())

    def test_dir_with_space(self):
        self.market = self.market.with_name("with space")
        self.install()
        self.assertIn(["plugin", "marketplace", "add", str(self.market)], self.calls())

    def test_append_tier_no_managed(self):
        raw = b'{"appendPlugins":["other@x","contextmon@contextmon"],"model":"opus"}'
        self.settings.write_bytes(raw)
        self.install()
        self.assertEqual(json.loads(self.settings.read_bytes()), {"appendPlugins": ["other@x", KEY], "model": "opus"})
        self.assertEqual(self.settings.with_suffix(".json.before-contextmon-install").read_bytes(), raw)

    def test_old_id_in_prepend_replaced(self):
        self.settings.write_text(json.dumps({"prependPlugins": ["a@x", OLD, "b@x"], "appendPlugins": ["c@x"]}))
        self.install()
        self.assertEqual(json.loads(self.settings.read_bytes()), {"prependPlugins": ["a@x", KEY, "b@x"], "appendPlugins": ["c@x"]})

    def test_existing_prepend_seat_removes_old_append_id(self):
        self.settings.write_text(json.dumps({"prependPlugins": [KEY], "appendPlugins": [OLD, "a@x"]}))
        self.install()
        self.assertEqual(json.loads(self.settings.read_bytes()), {"prependPlugins": [KEY], "appendPlugins": ["a@x"]})

    def test_other_ids_replaced_in_place(self):
        for before, after in (
            ({"appendPlugins": ["a@x", "contextmon@one", "b@x", OLD, KEY]}, {"appendPlugins": ["a@x", KEY, "b@x"]}),
            ({"prependPlugins": ["contextmon@one", "a@x"], "appendPlugins": ["b@x", OLD, "contextmon-x@one"]},
             {"prependPlugins": [KEY, "a@x"], "appendPlugins": ["b@x", "contextmon-x@one"]}),
        ):
            with self.subTest(before=before):
                self.settings.write_text(json.dumps(before))
                self.install()
                self.assertEqual(json.loads(self.settings.read_bytes()), after)

    def test_bad_settings_refused_before_any_cli_call(self):
        for raw in (b'{bad', b'[]', b'{"appendPlugins":"a@x"}', b'{"prependPlugins":null}'):
            with self.subTest(raw=raw):
                self.settings.write_bytes(raw)
                self.assertIn("settings.json", self.install(code=1))
                self.assertEqual(self.settings.read_bytes(), raw)
                self.assertEqual(self.calls(), [])
                self.assertFalse(self.market.exists())

    def test_failed_settings_write_keeps_the_install(self):
        # A directory in the lock's place makes only the settings step fail.
        (self.cfg / ".append-plugins.lock").mkdir()
        text = self.install(code=1)
        self.assertIn(f'add "{KEY}" to "appendPlugins"', text)
        self.assertIn(str(self.settings), text)
        self.assertIn(["plugin", "install", KEY], self.calls())
        self.assertTrue((self.market / "contextmon/.installed-copy").is_file())
        self.assertTrue(self.manifest.exists())
        self.assertFalse(self.settings.exists())

    def test_stale_backups_removed_after_success_only(self):
        self.market.mkdir()
        elsewhere = self.market.with_name("elsewhere")
        names = ("contextmon.old-1", "contextmon.old-2", "contextmon.old-x")
        for path in (elsewhere, *(self.market / n for n in names)):
            path.mkdir()
            (path / ".installed-copy").touch()
        (self.market / "contextmon.old-2/.installed-copy").unlink()
        (self.market / "contextmon.old-3").symlink_to(elsewhere)
        self.env['FAIL'] = 'install'
        self.install(code=1)
        self.assertTrue((self.market / "contextmon.old-1").exists())
        self.env['FAIL'] = ''
        self.install()
        self.assertEqual({p.name for p in self.market.glob("contextmon.old-*")},
                         {"contextmon.old-2", "contextmon.old-3", "contextmon.old-x"})
        self.assertTrue((elsewhere / ".installed-copy").exists())

    def test_failed_first_install_leaves_no_manifest(self):
        self.env['FAIL'] = 'install'
        self.install(code=1)
        self.assertFalse(self.manifest.exists())

    def test_failed_install_restores_old_copy(self):
        raw = b'{"name":"mods-test","plugins":[{"name":"other","source":"./other"}]}'
        self.manifest.parent.mkdir(parents=True)
        self.manifest.write_bytes(raw)
        target = self.market / "contextmon"
        target.mkdir(parents=True)
        (target / ".installed-copy").touch()
        (target / "previous").touch()
        self.env['FAIL'] = 'install'
        self.install(code=1)
        self.assertIn(["plugin", "install", KEY], self.calls())
        self.assertEqual(self.manifest.read_bytes(), raw)
        self.assertEqual({p.name for p in target.iterdir()}, {".installed-copy", "previous"})
        self.assertFalse(self.settings.exists())

    def test_unowned_target_refused(self):
        target = self.market / "contextmon"
        target.mkdir(parents=True)
        (target / "previous").touch()
        self.assertIn(str(target), self.install(code=1))
        self.assertTrue((target / "previous").exists())
        self.assertFalse(self.manifest.exists())

    def test_name_bound_elsewhere_refused(self):
        other = str(self.market.with_name('elsewhere'))
        self.env['MARKETS'] = json.dumps([{"name": NAME, "path": other}])
        text = self.install(code=1)
        for path in (str(self.market), other):
            self.assertIn(path, text)
        self.assertFalse(self.market.exists())

    def test_empty_binding_refused_when_market_is_cwd(self):
        self.market.mkdir()
        self.env['MARKETS'] = json.dumps([{"name": NAME, "path": ""}])
        with chdir(self.market):
            self.install(code=1)
        self.assertEqual(list(self.market.iterdir()), [])
        self.assertEqual(list(self.cfg.iterdir()), [])
        self.assertEqual(self.calls(), [["plugin", "marketplace", "list", "--json"]])

    def assert_refused(self, raw):
        self.manifest.parent.mkdir(parents=True)
        self.manifest.write_bytes(raw)
        with self.assertRaises(ValueError):
            upsert_entry(self.market, NAME, 'contextmon')
        self.assertEqual(self.manifest.read_bytes(), raw)

    def test_other_name_refused(self):
        self.assert_refused(b'{"name":"other","plugins":[]}')

    def test_corrupt_file_refused(self):
        self.assert_refused(b'{')

    def test_nonfinite_numbers_refused(self):
        self.manifest.parent.mkdir(parents=True)
        for path, prefix in ((self.settings, b'{'), (self.manifest, b'{"name":"mods-test","plugins":[],')):
            for number in (b'NaN', b'Infinity', b'-Infinity', b'1e400'):
                with self.subTest(path=path.name, number=number):
                    raw = prefix + b'"extra":' + number + b'}'
                    path.write_bytes(raw)
                    self.install(code=1)
                    self.assertEqual(path.read_bytes(), raw)
            path.unlink()

    def test_new_file_modes(self):
        for mask in (0o022, 0o077):
            with self.subTest(mask=mask):
                previous = os.umask(mask)
                try:
                    self.install()
                finally:
                    os.umask(previous)
                self.assertEqual(self.settings.stat().st_mode & 0o777, 0o600)
                self.assertEqual(self.manifest.stat().st_mode & 0o777, 0o644 & ~mask)
                self.settings.unlink()
                self.manifest.unlink()

    def test_existing_file_modes_preserved(self):
        self.manifest.parent.mkdir(parents=True)
        self.manifest.write_bytes(b'{"name":"mods-test","plugins":[]}')
        self.settings.write_bytes(b'{}')
        self.manifest.chmod(0o640)
        self.settings.chmod(0o640)
        self.install()
        for path in (self.settings, self.manifest):
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)

    def test_concurrent_upserts_keep_both(self):
        workers = [multiprocessing.Process(target=repeat_entry, args=(self.market, name)) for name in ('a', 'b')]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(10)
            self.assertEqual(worker.exitcode, 0)
        self.assertCountEqual([p['name'] for p in json.loads(self.manifest.read_bytes())['plugins']], ['a', 'b'])
