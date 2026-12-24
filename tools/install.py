#!/usr/bin/env python3
# Install this checkout into a local directory marketplace.
# Version: 6
# Last Changed: 2026-12-24 UTC

import argparse
import fcntl
import json
import math
import os
import re
import secrets
import shutil
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

LOCK_WAIT_S = 120
PLUGIN = "contextmon"
SEATS = ("prependPlugins", "appendPlugins")
SOURCE = Path(__file__).resolve().parents[1] / "plugin"


def validate_name(name):
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]*", name):
        raise ValueError(f"invalid name: {name!r}")


@contextmanager
def lock(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as handle:
        deadline = time.monotonic() + LOCK_WAIT_S
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"{path} is held by another installer") from None
                time.sleep(min(0.1, remaining))
        yield


@contextmanager
def staged(path, data, mode=0o600):
    temp = path.with_name(f".{path.name}.{secrets.token_hex(16)}")
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, mode)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        yield temp
    finally:
        temp.unlink(missing_ok=True)


def reject_number(value):
    raise ValueError(f"non-finite JSON number: {value}")


def finite_float(value):
    number = float(value)
    if not math.isfinite(number):
        reject_number(value)
    return number


def decoded(raw):
    return json.loads(raw, parse_constant=reject_number, parse_float=finite_float)


def encoded(data):
    return (json.dumps(data, indent=2, allow_nan=False) + "\n").encode()


def read(path):
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


@contextmanager
def marketplace_entry(dir: Path, name: str, plugin: str):
    validate_name(name)
    validate_name(plugin)
    if not dir.is_absolute():
        raise ValueError("marketplace dir must be absolute")
    path = dir / ".claude-plugin/marketplace.json"
    with lock(path.with_name(".lock")):
        raw = read(path)
        data = {"name": name, "owner": {"name": name}, "plugins": []} if raw is None else decoded(raw)
        if not isinstance(data, dict) or data.get("name") != name:
            raise ValueError(f"{path} does not name marketplace {name}")
        entries = data.get("plugins")
        if not isinstance(entries, list) or not all(isinstance(e, dict) and isinstance(e.get("name"), str) for e in entries):
            raise ValueError(f"invalid plugins in {path}")
        data["plugins"] = [e for e in entries if e["name"] != plugin] + [{"name": plugin, "source": f"./{plugin}"}]
        with staged(path, encoded(data), 0o644 if raw is None else 0o600) as temp:
            if raw is not None:
                shutil.copymode(path, temp)
            os.replace(temp, path)
        # Keep other marketplace writers out until registration commits or rolls back.
        try:
            yield
        except BaseException:
            if raw is None:
                path.unlink()
            else:
                with staged(path, raw) as temp:
                    shutil.copymode(path, temp)
                    os.replace(temp, path)
            raise


def upsert_entry(dir: Path, name: str, plugin: str) -> None:
    with marketplace_entry(dir, name, plugin):
        pass


def read_settings(path):
    raw = read(path)
    try:
        data = {} if raw is None else decoded(raw)
    except ValueError as error:
        raise ValueError(f"{path}: {error}") from error
    if not isinstance(data, dict) or not all(isinstance(data.get(k, []), list) for k in SEATS):
        raise ValueError(f"{path} must be a settings object with plugin lists")
    return raw, data


def append_plugin(settings: Path, plugin_id: str) -> None:
    backup = settings.with_name("settings.json.before-contextmon-install")
    path = settings.resolve()
    with lock(settings.with_name(".append-plugins.lock")):
        for _ in range(5):
            raw, data = read_settings(path)
            updated, seated = {}, False
            for tier in SEATS:
                updated[tier] = []
                for item in data.get(tier, []):
                    if not (isinstance(item, str) and item.startswith(PLUGIN + "@")):
                        updated[tier].append(item)
                    elif not seated:
                        updated[tier].append(plugin_id)
                        seated = True
            if not seated:
                updated["appendPlugins"].append(plugin_id)
            changed = {tier: items for tier, items in updated.items() if items != data.get(tier, [])}
            if not changed:
                return
            data.update(changed)
            with staged(path, encoded(data)) as temp:
                if raw is not None:
                    shutil.copymode(path, temp)
                    with staged(backup, raw) as copy:
                        os.replace(copy, backup)
                else:
                    temp.chmod(0o600)
                # A session editing settings does not take the installer's lock.
                if read(path) != raw:
                    continue
                os.replace(temp, path)
                return
        raise ValueError(f"{path} changed during each of 5 tries")


def claude(*args, capture=False):
    return subprocess.run(["claude", "plugin", *args], check=True, timeout=120,
                          stdout=subprocess.PIPE if capture else None, text=True).stdout


def listing(*args):
    rows = json.loads(claude(*args, "list", "--json", capture=True))
    key = "name" if args else "id"
    if not isinstance(rows, list) or not all(isinstance(r, dict) and isinstance(r.get(key), str) for r in rows):
        raise ValueError("unexpected claude plugin list output")
    return rows


def has_managed_settings():
    override = os.environ.get("CONTEXTMON_MANAGED_DIR")
    dirs = [Path(override)] if override else [Path("/etc/claude-code"), Path("/Library/Application Support/ClaudeCode")]
    return any((d / "managed-settings.json").is_file() or any(p.is_file() for p in (d / "managed-settings.d").glob("*.json"))
               for d in dirs)


def register(root, name, known):
    """Register and install through the CLI; return whether the user settings need the seat."""
    key = f"{PLUGIN}@{name}"
    plugins = listing()
    others = [p for p in plugins if p["id"].startswith(PLUGIN + "@") and p["id"] != key]
    other = next((p for p in others if p.get("scope") == "managed"), next(iter(others), None))
    managed = has_managed_settings()
    if managed or (other and other.get("scope") == "managed"):
        print(f'"extraKnownMarketplaces": {{ "{name}": {{ "source": {{ "source": "directory", "path": {json.dumps(str(root))} }} }} }},')
        print(f'"enabledPlugins": {{ "{key}": true }},')
        print(f'"appendPlugins": ["{key}"]')
    if other:
        old = other["id"]
        if other.get("scope") == "managed":
            print(f"contextmon: the managed settings still enable {old}; change them to the lines above, then start a new session")
        else:
            print(f"contextmon: {old} is installed; run: claude plugin uninstall {old}, then run this installer again")
        return False
    if not known:
        try:
            claude("marketplace", "add", str(root))
        except subprocess.CalledProcessError:
            known = checked_markets(root, name)
            if not known:
                raise
    if known:
        claude("marketplace", "update", name)
    user_installed = any(p["id"] == key and p.get("scope") == "user" for p in plugins)
    claude("update" if user_installed else "install", key)
    return not managed


def check_target(target):
    if target.is_symlink() or (target.exists() and not (target / ".installed-copy").is_file()):
        raise ValueError(f"refusing to replace unowned target {target}")


def checked_markets(root, name):
    markets = [m for m in listing("marketplace") if m["name"] == name]
    for market in markets:
        bound = market.get("path")
        if not isinstance(bound, str) or not bound.strip() or Path(bound).resolve() != root:
            raise ValueError(f"{name} is bound to {bound}, not {root}")
    return markets


def install(root, name):
    validate_name(name)
    root = root.resolve()
    if root.is_relative_to(SOURCE):
        raise ValueError("marketplace dir cannot be inside the plugin source")
    target = root / PLUGIN
    check_target(target)
    settings = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude") / "settings.json"
    read_settings(settings)
    checked_markets(root, name)
    new = root / f"contextmon.new-{os.getpid()}"
    old = root / f"contextmon.old-{os.getpid()}"
    with lock(root / ".contextmon-install.lock"):
        markets = checked_markets(root, name)
        check_target(target)
        if os.path.lexists(old):
            raise ValueError(f"previous backup exists: {old}")
        new.mkdir()
        try:
            def ignored(folder, names):
                skip = {"tests", "__pycache__"}
                if Path(folder) == SOURCE / ".claude-plugin":
                    skip.add("types")
                return skip.intersection(names)

            shutil.copytree(SOURCE, new, dirs_exist_ok=True, ignore=ignored)
            (new / ".installed-copy").touch()
            if target.exists():
                target.rename(old)
            try:
                new.rename(target)
                with marketplace_entry(root, name, PLUGIN):
                    seat = register(root, name, markets)
            except BaseException:
                if target.exists():
                    target.rename(new)
                if old.exists():
                    old.rename(target)
                raise
        finally:
            if new.exists():
                shutil.rmtree(new)
        # The CLI has registered the files: a failed settings write must not roll them back.
        failed = False
        if seat:
            key = f"{PLUGIN}@{name}"
            try:
                append_plugin(settings, key)
            except (ValueError, OSError) as error:
                failed = True
                print(f'contextmon: installed, but the settings write failed: {error}\n'
                      f'In {settings}, add "{key}" to "appendPlugins" and remove any other {PLUGIN}@ entry.', file=sys.stderr)
        # An installer killed before this point leaves its backup behind.
        for path in root.glob("contextmon.old-*"):
            if (re.fullmatch(r"contextmon\.old-\d+", path.name) and not path.is_symlink()
                    and path.is_dir() and (path / ".installed-copy").is_file()):
                shutil.rmtree(path)
        return failed


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False, description="Install contextmon into a local directory marketplace.")
    parser.add_argument("--marketplace-dir", type=Path)
    parser.add_argument("--marketplace-name")
    args = parser.parse_args()
    if (args.marketplace_dir is None) != (args.marketplace_name is None):
        parser.error("supply both marketplace flags or neither")
    default = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "claude-plugins"
    root = args.marketplace_dir or default
    if not root.is_absolute():
        parser.error("marketplace dir must be absolute")
    try:
        return install(root, "claude-plugins" if args.marketplace_name is None else args.marketplace_name)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"contextmon: {error}")


if __name__ == "__main__":
    sys.exit(main())
