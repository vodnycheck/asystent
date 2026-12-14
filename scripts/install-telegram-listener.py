#!/usr/bin/env python3
"""Prepare or install the Telegram listener as the checkout's non-root owner."""

import argparse
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import tempfile

PROJECT_DIR = Path(__file__).resolve().parents[1]


def unit_file(username):
    account = pwd.getpwnam(username)
    if account.pw_uid == 0 or PROJECT_DIR.stat().st_uid != account.pw_uid:
        raise SystemExit("The service user must be the non-root owner of this checkout.")
    if not re.fullmatch(r"[a-z_][a-z0-9_-]*\$?", username):
        raise SystemExit("Unsupported service username.")
    project = str(PROJECT_DIR)
    if any(character in project for character in "\n\r"):
        raise SystemExit("The checkout path cannot contain newlines.")
    escaped = project.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
    return (PROJECT_DIR / "systemd/librus-telegram.service.in").read_text().replace("@RUN_USER@", username).replace("@PROJECT_DIR@", escaped)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--user", required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--prepare", type=Path)
    mode.add_argument("--install", action="store_true")
    args = parser.parse_args()
    content = unit_file(args.user)
    if args.prepare:
        args.prepare.mkdir(parents=True, exist_ok=True)
        (args.prepare / "librus-telegram.service").write_text(content)
        print("Prepared Telegram listener service")
        return
    if os.geteuid() != 0:
        raise SystemExit("Installation requires root. Use sudo or pkexec with --install.")
    with tempfile.TemporaryDirectory(prefix="librus-telegram-") as temporary:
        candidate = Path(temporary) / "librus-telegram.service"
        candidate.write_text(content)
        subprocess.run(["systemd-analyze", "verify", str(candidate)], check=True)
        target = Path("/etc/systemd/system/librus-telegram.service")
        previous = target.with_suffix(".service.previous")
        if target.exists() and not previous.exists():
            shutil.copy2(target, previous)
        shutil.copyfile(candidate, target)
        target.chmod(0o644)
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "enable", "--now", "librus-telegram.service"], check=True)
    subprocess.run(["systemctl", "is-active", "--quiet", "librus-telegram.service"], check=True)
    print("Telegram listener installed and active")


if __name__ == "__main__":
    main()
