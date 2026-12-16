#!/usr/bin/env python3
"""Prepare private Docker paths, or migrate stopped native SQLite state safely."""

import argparse
from datetime import datetime, timezone
import hashlib
import os
from pathlib import Path
import sqlite3
import subprocess

PROJECT = Path(__file__).resolve().parents[1]
DATA = PROJECT / "docker-data"


def credentials():
    candidate = PROJECT / ".env.school"
    if not candidate.is_file():
        candidate = PROJECT / ".env"
    if not candidate.is_file():
        raise SystemExit("Create the private .env or .env.school file first.")
    if candidate.stat().st_uid != os.getuid() or candidate.stat().st_mode & 0o077:
        raise SystemExit("The credentials file must be owned by the current user with mode 600.")
    return candidate


def prepare():
    if os.getuid() == 0 or PROJECT.stat().st_uid != os.getuid():
        raise SystemExit("Run this command as the non-root owner of the checkout.")
    secret = credentials()
    DATA.mkdir(mode=0o700, exist_ok=True)
    DATA.chmod(0o700)
    values = {"LIBRUS_UID": str(os.getuid()), "LIBRUS_GID": str(os.getgid()),
              "LIBRUS_ENV_FILE": str(secret), "LIBRUS_DATA_DIR": str(DATA)}
    if any(any(c in value for c in "\r\n'$") for value in values.values()):
        raise SystemExit("Docker paths cannot contain quotes, dollar signs or newlines.")
    config = PROJECT / ".docker.env"
    config.write_text("# Generated paths and UID only; no application credentials.\n" +
                      "".join(f"{key}='{value}'\n" for key, value in values.items()))
    config.chmod(0o600)
    return secret


def fingerprint(db):
    """Hash every row in every table, not just counts; print no school content."""
    result = {}
    tables = db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()
    for (table,) in tables:
        quoted = '"' + table.replace('"', '""') + '"'
        rows = db.execute(f"SELECT * FROM {quoted}").fetchall()
        digest = hashlib.sha256()
        for row in sorted(repr(row) for row in rows):
            digest.update(row.encode("utf-8"))
            digest.update(b"\0")
        result[table] = (len(rows), digest.hexdigest())
    return result


def migrate(secret):
    # Source only as the unprivileged owner, using the native runner's format.
    result = subprocess.run(["/bin/bash", "-c",
        'set -e; source "$1" 2>/dev/null; printf "%s" "${LIBRUS_DB_PATH:-}"',
        "librus-config", str(secret)], capture_output=True, text=True)
    if result.returncode:
        raise SystemExit("Cannot read the private shell-format configuration.")
    source_path = Path(result.stdout) if result.stdout else PROJECT / "librus.db"
    if not source_path.is_absolute():
        source_path = PROJECT / source_path
    target_path = DATA / "librus.db"
    if not source_path.is_file():
        raise SystemExit("Existing native database is missing; migration will not create an empty baseline.")
    with sqlite3.connect(source_path.resolve().as_uri() + "?mode=ro", uri=True) as source:
        if source.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise SystemExit("Source database integrity check failed.")
        expected = fingerprint(source)
        if source_path.resolve() != target_path.resolve():
            if target_path.exists():
                raise SystemExit("Docker database already exists. Refusing to overwrite it.")
            backups = DATA / "backups"
            backups.mkdir(mode=0o700, exist_ok=True)
            name = datetime.now(timezone.utc).strftime("before-docker-%Y%m%dT%H%M%SZ.sqlite3")
            with sqlite3.connect(backups / name) as backup:
                source.backup(backup)
                if backup.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or fingerprint(backup) != expected:
                    raise SystemExit("Backup verification failed.")
            (backups / name).chmod(0o600)
            with sqlite3.connect(target_path) as target:
                source.backup(target)
            target_path.chmod(0o600)
        with sqlite3.connect(target_path) as target:
            if target.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or fingerprint(target) != expected:
                raise SystemExit("Migrated database differs from its source.")
    # Keep native inspection/rollback tools on the same live database. The
    # container entrypoint deliberately replaces this host path with /data/....
    if source_path.resolve() != target_path.resolve():
        escaped = str(target_path).replace("'", "'\\''")
        with secret.open("a") as stream:
            stream.write("\n# Docker state: native tools must use the same persistent database.\n")
            stream.write(f"export LIBRUS_DB_PATH='{escaped}'\n")
        secret.chmod(0o600)
    print(f"SQLite integrity and all {len(expected)} table fingerprints verified; private backup retained.")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--migrate", action="store_true", help="Only after stopping native listener and collector")
    args = parser.parse_args()
    secret = prepare()
    if args.migrate:
        migrate(secret)
    else:
        print("Private Docker configuration prepared; database and services unchanged.")


if __name__ == "__main__":
    main()
