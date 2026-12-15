#!/usr/bin/env python3
"""Prepare or install a system timer while running the scraper as its owner."""

import argparse
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import tempfile


PROJECT_DIR = Path(__file__).resolve().parents[1]


def unit_files(username):
    account = pwd.getpwnam(username)
    if account.pw_uid == 0 or PROJECT_DIR.stat().st_uid != account.pw_uid:
        raise SystemExit("The service user must be the non-root owner of this checkout.")
    if not re.fullmatch(r"[a-z_][a-z0-9_-]*\$?", username):
        raise SystemExit("Unsupported service username.")
    project = str(PROJECT_DIR)
    if any(character in project for character in "\n\r"):
        raise SystemExit("The checkout path cannot contain newlines.")
    escaped = project.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
    template = (PROJECT_DIR / "systemd/librus-watcher.service.in").read_text()
    return {
        "librus-watcher.service": template.replace("@RUN_USER@", username).replace("@PROJECT_DIR@", escaped),
        "librus-watcher.timer": (PROJECT_DIR / "systemd/librus-watcher.timer").read_text(),
    }


def remove_old_cron(username):
    result = subprocess.run(["crontab", "-u", username, "-l"], text=True, capture_output=True)
    if result.returncode and "no crontab for" not in result.stderr:
        raise SystemExit(result.stderr)
    if result.returncode:
        return
    entry = f"40 15 * * 1-5 /bin/bash {PROJECT_DIR}/cron.sh"
    marker = "# librus-watcher: weekdays at 15:40 Europe/Warsaw"
    old = result.stdout.splitlines()
    new = [line for line in old if line not in (entry, marker)]
    if old != new:
        backup_dir = Path("/var/backups/librus-watcher")
        backup_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        backup = backup_dir / f"{username}.crontab.before-systemd"
        if not backup.exists():
            backup.write_text(result.stdout)
            backup.chmod(0o600)
        subprocess.run(["crontab", "-u", username, "-"], input="\n".join(new) + "\n", text=True, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--user", required=True, help="Non-root owner of this checkout")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--prepare", type=Path, help="Write rendered units for review without installing")
    mode.add_argument("--install", action="store_true", help="Install, enable, and replace this project's cron entry")
    args = parser.parse_args()
    files = unit_files(args.user)
    if args.prepare:
        args.prepare.mkdir(parents=True, exist_ok=True)
        for name, content in files.items():
            (args.prepare / name).write_text(content)
        print(f"Prepared units in {args.prepare}")
        return
    if os.geteuid() != 0:
        raise SystemExit("Installation requires root. Use sudo or pkexec with --install.")
    for executable in ["/usr/bin/systemd-inhibit", "/usr/sbin/runuser"]:
        if not os.access(executable, os.X_OK):
            raise SystemExit(f"Required system executable is unavailable: {executable}")
    with tempfile.TemporaryDirectory(prefix="librus-systemd-") as temporary:
        for name, content in files.items():
            candidate = Path(temporary) / name
            candidate.write_text(content)
            candidate.chmod(0o644)
        subprocess.run(["systemd-analyze", "verify", *[str(Path(temporary) / name) for name in files]], check=True)
        for name in files:
            target = Path("/etc/systemd/system") / name
            if target.exists() and not target.with_suffix(target.suffix + ".previous").exists():
                shutil.copy2(target, target.with_suffix(target.suffix + ".previous"))
            shutil.copyfile(Path(temporary) / name, target)
            target.chmod(0o644)
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "enable", "--now", "librus-watcher.timer"], check=True)
    subprocess.run(["systemctl", "is-active", "--quiet", "librus-watcher.timer"], check=True)
    # Keep cron until the replacement is confirmed active.
    remove_old_cron(args.user)
    subprocess.run(["systemctl", "list-timers", "librus-watcher.timer", "--no-pager"], check=True)


if __name__ == "__main__":
    main()
