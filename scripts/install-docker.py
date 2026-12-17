#!/usr/bin/env python3
"""Switch only Librus services to a prebuilt Docker image, retaining the wake timer."""

import argparse
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import tempfile

PROJECT = Path(__file__).resolve().parents[1]


def units(username):
    account = pwd.getpwnam(username)
    if account.pw_uid == 0 or PROJECT.stat().st_uid != account.pw_uid:
        raise SystemExit("The service user must be the non-root owner of this checkout.")
    if not re.fullmatch(r"[a-z_][a-z0-9_-]*\$?", username):
        raise SystemExit("Unsupported username.")
    project = str(PROJECT)
    if any(c in project for c in "\r\n"):
        raise SystemExit("The checkout path cannot contain newlines.")
    escaped = project.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
    result = {}
    for name in ("watcher", "telegram"):
        template = (PROJECT / f"systemd/librus-docker-{name}.service.in").read_text()
        result[f"librus-{name}.service"] = template.replace("@RUN_USER@", username).replace("@PROJECT_DIR@", escaped)
    result["librus-watcher.timer"] = (PROJECT / "systemd/librus-watcher.timer").read_text()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--user", required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--prepare", type=Path)
    mode.add_argument("--install", action="store_true")
    parser.add_argument("--check", action="store_true", help="After installation, run a real collection through the host service")
    args = parser.parse_args()
    if args.check and not args.install:
        parser.error("--check requires --install")
    rendered = units(args.user)
    if args.prepare:
        args.prepare.mkdir(parents=True, exist_ok=True)
        for name, content in rendered.items():
            (args.prepare / name).write_text(content)
        print("Docker system units prepared without changing services.")
        return
    if os.geteuid() != 0:
        raise SystemExit("Installation requires root. Use sudo or pkexec with --install.")
    # pkexec defaults to /root. runuser changes identity without changing cwd;
    # Compose's schema loader still stats cwd even with --project-directory.
    os.chdir(PROJECT)
    run_as_owner = ["/usr/sbin/runuser", "--user", args.user, "--"]
    compose = ["/bin/bash", str(PROJECT / "docker-compose.sh")]
    # Fail before touching native services if the prepared configuration/image
    # or Docker group membership is unavailable. Quiet config never prints env.
    subprocess.run(run_as_owner + compose + ["config", "--quiet"], check=True)
    subprocess.run(run_as_owner + ["docker", "image", "inspect", "librus-watcher:local", "--format", "{{.Id}}"], check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory(prefix="librus-docker-units-") as temporary:
        for name, content in rendered.items():
            (Path(temporary) / name).write_text(content)
        subprocess.run(["systemd-analyze", "verify", *[str(Path(temporary) / name) for name in rendered]], check=True)
        unit_dir = Path("/etc/systemd/system")
        for name in rendered:
            target = unit_dir / name
            backup = unit_dir / (name + ".before-docker")
            if target.exists() and not backup.exists():
                shutil.copy2(target, backup)
        # Stop getUpdates and collection before copying SQLite or starting a
        # container. Never run two Telegram receivers during cutover.
        subprocess.run(["systemctl", "stop", "librus-watcher.timer", "librus-watcher.service", "librus-telegram.service"], check=True)
        try:
            subprocess.run(run_as_owner + ["python3", str(PROJECT / "scripts/prepare-docker.py"), "--migrate"], check=True)
            for name in rendered:
                target = unit_dir / name
                shutil.copyfile(Path(temporary) / name, target)
                target.chmod(0o644)
            subprocess.run(["systemctl", "daemon-reload"], check=True)
            subprocess.run(["systemctl", "enable", "--now", "librus-telegram.service", "librus-watcher.timer"], check=True)
            subprocess.run(["systemctl", "is-active", "--quiet", "librus-telegram.service", "librus-watcher.timer"], check=True)
        except Exception:
            print("Docker cutover did not complete. Services remain available for explicit recovery; see docs/DOCKER.md.")
            raise
    print("Librus Docker services installed; weekday 15:40 Warsaw wake timer retained.")
    if args.check:
        subprocess.run(["systemctl", "start", "librus-watcher.service"], check=True)
        subprocess.run(["systemctl", "show", "librus-watcher.service", "--property=Result,ExecMainStatus"], check=True)


if __name__ == "__main__":
    main()
