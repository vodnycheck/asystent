# Docker deployment

## Layout and data boundaries

Docker Compose runs two services from one local image:

- `bot` is the continuous Telegram command/original-document listener.
- `collector` is a job that signs in, stores changes, processes announcements and delivers updates. It exits when the check finishes.

The host retains `librus-watcher.timer`: Monday through Friday at **15:40 Europe/Warsaw**, with `WakeSystem=true` and `Persistent=true`. The host systemd service holds the existing sleep/lid inhibitor and starts the collector container. Docker does not provide laptop wake support itself. The bot starts at boot, restarts after failure and remains unavailable while the laptop is asleep or offline.

The image contains Node.js, Chromium, production packages, source code and public prompts/policy. `.dockerignore` denies every path except an explicit source allowlist; `Dockerfile` also copies only named files. No credentials, Git history, database, backups, logs, screenshots or private previews enter the build context or image. Do not replace these rules with `COPY . .`.

Both services run as the checkout owner's numeric UID/GID, with a read-only root filesystem, no Linux capabilities, `no-new-privileges` and a temporary `/tmp`. Chromium retains the existing no-sandbox flags; the container restrictions do not re-enable Chromium's sandbox. There are no published ports and no Docker socket mounted into the application.

| Host path | Container path | Purpose |
| --- | --- | --- |
| `.env.school`, otherwise `.env` | `/run/secrets/credentials`, read-only | Trusted private shell-format configuration, loaded at runtime |
| `docker-data/` | `/data`, writable | Shared SQLite database, WAL/SHM, locks, private logs, previews and backups |
| `.docker.env` | Not mounted | Generated paths and UID/GID for Compose; no application credentials |

The credentials file and `.docker.env` must be mode `600`; `docker-data` is mode `700`. All are ignored by Git. Compose secrets on a local Docker Engine use a read-only file mount, not an encrypted vault. Docker administrators can access secrets and application data. Application secrets are not placed in image layers, Docker build arguments or container environment configuration; the entrypoint reads the secret after starting as the non-root user.

Always use `bash docker-compose.sh ...`. It supplies the generated metadata file explicitly, so Compose does not automatically interpret the private application `.env` as its interpolation configuration. Do not run `docker compose config` against the application environment or print the contents of either environment file.

## Build and switch an existing installation

Requirements: Linux, Docker Engine with Compose, Python 3, systemd and permission to use Docker as the non-root checkout owner. The service owner must have Docker access at boot, usually through the `docker` group. Membership gives broad host privileges; the application containers themselves do not receive the socket.

Keep the configured bot dedicated to this project. Finish any active manual collection before switching. Prepare and build without changing the running installation:

```sh
python3 scripts/prepare-docker.py
bash docker-compose.sh config --quiet
bash docker-compose.sh build
python3 scripts/install-docker.py --user "$USER" --prepare /tmp/librus-docker-units
systemd-analyze verify /tmp/librus-docker-units/librus-watcher.service /tmp/librus-docker-units/librus-telegram.service /tmp/librus-docker-units/librus-watcher.timer
```

Then install the prepared deployment:

```sh
sudo python3 scripts/install-docker.py --user "$USER" --install --check
```

The installer checks Docker access, the prebuilt image and rendered units before stopping the old listener, collector and timer. It backs up existing units once with a `.before-docker` suffix. After stopping native processes, the unprivileged owner uses SQLite's backup API to create both a private pre-migration backup and `docker-data/librus.db`. Integrity checks and fingerprints of every row in every table must match before proceeding. This includes original announcements, settings, polling offsets, notification checkpoints and uncertain sends. It never resets delivery flags or queues historical records.

The credentials file gets a host `LIBRUS_DB_PATH` pointing to the migrated database, so native maintenance tools and a rollback use the same live state. The container entrypoint overrides that path with `/data/librus.db` and uses `/data/reviews` for private LLM previews. The original top-level `librus.db` remains a pre-migration copy and must not be used as live state afterward.

Only after migration does the installer replace this project's two service definitions and re-enable its existing timer and bot. It does not stop or change other Docker projects. The native Telegram receiver is stopped before the Docker receiver starts. Shared SQLite receiver and sender leases provide an additional guard against concurrent polling or sending.

`--check` then runs a real collection through the installed host service and reports its exit status. It can notify the configured owner about new records, using the existing delivery queue. Omit that option if the first collector should wait for the next timer.

The bot unit waits for a readiness check: the listener creates a temporary marker only after validating the private chat, checking the webhook and registering its command menu. The marker is removed on a normal stop. This confirms successful startup; it does not promise that Telegram stays reachable during a later network outage. Inspect actual application startup after installation:

```sh
bash docker-compose.sh ps
bash docker-compose.sh logs --tail 20 bot
systemctl status librus-telegram.service librus-watcher.timer
systemctl list-timers librus-watcher.timer
```

The bot should log `Telegram command and original-document listener started`, with no restart loop. Never run a native listener or a second container receiver alongside it. Do not use the older native installers after switching unless deliberately rolling back.

## Daily operation

```sh
# Collect now through the same host sleep inhibitor as the timer.
sudo systemctl start librus-watcher.service
systemctl status librus-watcher.service

# Check counts without printing school message bodies.
bash docker-compose.sh run --rm --no-deps collector telegram status
bash docker-compose.sh run --rm --no-deps collector query stats

# Inspect/operate the existing delivery queue; these retain manual-review rules.
bash docker-compose.sh run --rm --no-deps collector telegram preview
bash docker-compose.sh run --rm --no-deps collector telegram deliver

# Local LLM operations keep saved settings and existing backend precedence.
bash docker-compose.sh run --rm --no-deps collector llm status
bash docker-compose.sh run --rm --no-deps collector llm preview --limit 3

# Rebuild after pulling source changes; restart recreates the bot if needed.
bash docker-compose.sh build
sudo systemctl restart librus-telegram.service
```

Manual Compose `run ... collector collect` also works while the laptop stays awake, but it does not hold a host sleep inhibitor. The scheduled job uses the single named `collector` container, a host collection lock and a `/data` collection/delivery lock. The bot's separate lock does not block collection; renewable SQLite sender leases serialize actual deliveries.

The collector's JSON stdout can contain private school records. It goes to `docker-data/collection-output.log`, and detailed operational output goes to `docker-data/run.log`, both private. Each rotates to one `.1` file after exceeding 10 MiB before a run. Docker receives only generic collection start/completion/failure output. Bot logs use the existing sanitized API errors. Docker's local log driver keeps at most two 5 MiB log files per container. Treat all application logs as private even when they appear operational.

After changing credentials, model configuration or feature flags, restart `librus-telegram.service`; a new collector reads the current secret on every run. Do not recreate the database or clear outbox/offset tables to apply configuration changes. `/help`, `/model`, `/originals` and dated exports continue to use their existing SQLite state.

Ollama remains an external service. The existing `OLLAMA_URL` is preserved; `host.docker.internal` resolves to the Linux host gateway if needed. The endpoint must be reachable from Docker's bridge network. A host service listening only on `127.0.0.1` is not reachable through that gateway; configure a suitable local listening address/firewall or use an intentionally reviewed networking change. Explicit local mode still never calls OpenRouter. No inference service or other project's containers are managed by this Compose file.

## Backups and recovery

The initial verified backup is in `docker-data/backups/before-docker-*.sqlite3`. Keep it private. Later backups must also use SQLite's backup API, or stop both services before copying the database and any WAL files. A plain copy of only a live `.db` can omit committed WAL changes. Never use `docker compose down --volumes` as a data-maintenance command. The bind-mounted data survives container recreation and image rebuilds; do not delete `docker-data`.

If migration fails, the installer stops before automatically starting another receiver. Read the failure and inspect service/container state before retrying. It refuses to overwrite an existing target database. If the private environment already points to `docker-data/librus.db`, retrying validates that same database without replacing it. If migration stopped before updating the path, compare and preserve both copies; resolve the state deliberately rather than deleting the target blindly.

For rollback, stop the Docker listener first, then restore the saved native service definitions. Keep the new database and host `LIBRUS_DB_PATH` so delivery checkpoints and settings acquired after migration are retained:

```sh
sudo systemctl stop librus-watcher.timer librus-watcher.service librus-telegram.service
bash docker-compose.sh stop bot collector
sudo cp /etc/systemd/system/librus-telegram.service.before-docker /etc/systemd/system/librus-telegram.service
sudo cp /etc/systemd/system/librus-watcher.service.before-docker /etc/systemd/system/librus-watcher.service
sudo systemctl daemon-reload
sudo systemctl enable --now librus-telegram.service librus-watcher.timer
```

Do not roll back to the old top-level database: that can replay updates, lose preferences and make delivered exports appear pending. For a completely new installation rather than migration, create the private data directory and let a first manual collector create its baseline before starting the bot; `install-docker.py` intentionally requires an existing database so an accidental missing state cannot silently become a new baseline.

Official references: [Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets/), [multi-stage builds](https://docs.docker.com/build/building/multi-stage/), and [Puppeteer browser configuration](https://pptr.dev/guides/configuration).

## Verified workstation deployment

The current installation switched on **2026-12-17**. The private live database is `docker-data/librus.db`; its initial backup is under `docker-data/backups/`. All 20 table fingerprints matched during migration, and existing source records, immutable original snapshots, owner preferences and confirmed delivery checkpoints were retained.

The Docker-backed host service completed a real Librus collection successfully, the bot became healthy without restarts, and both containers ran as UID/GID 1000 with read-only root filesystems. The host inhibitor was verified during collection and released afterward. The same weekday Warsaw wake timer remained active. Six announcements and one changed grade snapshot were saved; the grade alert and originals card were confirmed delivered, leaving zero pending or uncertain notifications. All six announcements were held by existing evidence/audience checks with no provider errors and an unchanged processing recipe. Docker deployment does not change filtering decisions or enable the planned attendance/calendar notifications.

The full offline suite passed **126 tests**; **112 portable application tests** also passed inside the exact deployed image with no network or private data. Isolated checks covered Chromium startup, SQLite WAL/integrity, read-only/non-root execution and independent bot/collector lifecycle. These checks do not prove that the laptop firmware will wake correctly from actual suspend; keep the existing wake-observation task open in [the plan](PLAN.md).
