'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const project = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(project, file), 'utf8');
const safeEnv = { PATH: '/usr/bin:/bin', USER: os.userInfo().username };

test('Docker: image build only copies reviewed source, uses Chromium and a non-root identity', () => {
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /FROM node:22-bookworm-slim AS dependencies/);
  assert.match(dockerfile, /npm ci --omit=dev/);
  assert.match(dockerfile, /PUPPETEER_SKIP_DOWNLOAD=true/);
  assert.match(dockerfile, /PUPPETEER_EXECUTABLE_PATH=\/usr\/bin\/chromium/);
  assert.match(dockerfile, /\nUSER node\n/);
  assert.doesNotMatch(dockerfile, /COPY\s+\.\s|COPY.*(?:\.env|\.db|reviews|\.git)\b/);
  const ignore = read('.dockerignore').split('\n').filter(line => line && !line.startsWith('#'));
  assert.equal(ignore[0], '**');
  // Re-including a directory also re-includes its descendants in Docker.
  // Deny descendants again before admitting individual reviewed files.
  for (const directory of ['config', 'prompts', 'docker']) {
    const allowDirectory = ignore.indexOf('!' + directory + '/');
    const denyDescendants = ignore.indexOf(directory + '/**');
    assert.ok(allowDirectory > 0 && denyDescendants === allowDirectory + 1,
      directory + ' must not recursively admit future private files');
    const allowedFiles = ignore.filter(line => line.startsWith('!' + directory + '/') && line !== '!' + directory + '/');
    assert.ok(allowedFiles.length > 0);
    for (const file of allowedFiles) {
      assert.ok(ignore.indexOf(file) > denyDescendants);
      assert.doesNotMatch(file, /[*?]/, 'Source includes must use exact file names');
    }
  }
  assert.ok(!ignore.some(line => /!.*(?:\.env|\.db|reviews|logs|node_modules|\.git)(?:$|\/)/.test(line)));
  assert.ok(ignore.includes('!package-lock.json'));
  assert.ok(ignore.includes('!docker/entrypoint.sh'));
  assert.doesNotMatch(dockerfile, /^COPY (?:config|prompts)\/\s/m,
    'COPY must also use explicit source files instead of entire directories');
});

test('Docker: services share private data and read-only secrets with restricted runtime privileges', () => {
  const compose = read('compose.yaml');
  assert.match(compose, /read_only: true/);
  assert.match(compose, /cap_drop: \[ALL\]/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /user: "\$\{LIBRUS_UID:-1000\}:\$\{LIBRUS_GID:-1000\}"/);
  assert.match(compose, /target: \/data/);
  assert.match(compose, /create_host_path: false/);
  assert.match(compose, /file: \$\{LIBRUS_ENV_FILE:-\.\/\.env\}/);
  assert.doesNotMatch(compose, /privileged:|docker\.sock|\benv_file:|\bports:/);
  assert.match(compose, /host\.docker\.internal:host-gateway/);
  assert.equal((compose.match(/<<: \*runtime/g) || []).length, 2);
  assert.match(read('docker-compose.sh'), /--env-file "\$BASE_DIR\/\.docker\.env"/);
  assert.match(read('docker-compose.sh'), /cd "\$BASE_DIR"/);
  assert.ok(read('docker-compose.sh').indexOf('cd "$BASE_DIR"') < read('docker-compose.sh').indexOf('exec docker compose'));
  assert.match(read('scripts/install-docker.py'), /os\.chdir\(PROJECT\)/);
});

test('Docker: entrypoint locks shared state, loads credentials privately and keeps school output out of Docker logs', () => {
  const entrypoint = read('docker/entrypoint.sh');
  assert.match(entrypoint, /source \/run\/secrets\/credentials 2>\/dev\/null/);
  assert.match(entrypoint, /export LIBRUS_DB_PATH=\/data\/librus\.db/);
  assert.match(entrypoint, /export LIBRUS_REVIEW_DIR=\/data\/reviews/);
  assert.match(entrypoint, /exec 7>\/data\/\.telegram-listener\.lock/);
  assert.match(entrypoint, /exec 8>\/data\/\.run\.lock/);
  assert.match(entrypoint, /node \/app\/browser_worker\.js >>\/data\/collection-output\.log 2>>\/data\/run\.log/);
  assert.match(entrypoint, /timeout --kill-after=30s 15m/);
  assert.doesNotMatch(entrypoint, /npm|npx|curl|wget|\bsudo\b/);
});

test('Docker: shell wrappers pass syntax checks without executing project scripts or loading secrets', () => {
  for (const script of ['docker/entrypoint.sh', 'docker-compose.sh', 'docker-collect.sh']) {
    const result = spawnSync('/bin/bash', ['-n', path.join(project, script)],
      { env: safeEnv, stdio: 'ignore', timeout: 10000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, script);
  }
});

test('Docker: migration preserves complete synthetic WAL data and fingerprints, refuses overwrites and uses private modes', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librus-docker-synthetic-'));
  try {
    // Load only the migration definitions. PROJECT/DATA point to a synthetic
    // checkout, so no production credentials, school data or services are read.
    const program = `
import importlib.util, pathlib, sqlite3, os, stat
module_path, root_path = __import__('sys').argv[1:]
spec = importlib.util.spec_from_file_location('docker_prepare', module_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
root = pathlib.Path(root_path)
module.PROJECT = root
module.DATA = root / 'docker-data'
os.umask(0o077)
secret = root / '.env'
secret.write_text('export LIBRUS_DB_PATH="' + str(root / 'synthetic.db') + '"\\n')
secret.chmod(0o600)
source = sqlite3.connect(root / 'synthetic.db')
source.execute('PRAGMA journal_mode=WAL')
source.execute('CREATE TABLE sample(id INTEGER PRIMARY KEY, text TEXT, value BLOB)')
source.execute('INSERT INTO sample(text,value) VALUES (?,?)', ('synthetic Polish: Zażółć gęślą, Русский', bytes([0,1,255])))
source.execute('CREATE TABLE empty_table(id INTEGER)')
source.commit()
expected = module.fingerprint(source)
assert len(expected) == 2
module.prepare()
assert stat.S_IMODE((root / '.docker.env').stat().st_mode) == 0o600
assert stat.S_IMODE(module.DATA.stat().st_mode) == 0o700
assert 'synthetic.db' not in (root / '.docker.env').read_text()
module.migrate(secret)
target = sqlite3.connect(module.DATA / 'librus.db')
assert module.fingerprint(target) == expected
assert target.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
assert stat.S_IMODE((module.DATA / 'librus.db').stat().st_mode) == 0o600
backups = list((module.DATA / 'backups').glob('*.sqlite3'))
assert len(backups) == 1
backup = sqlite3.connect(backups[0])
assert module.fingerprint(backup) == expected
backup.close()
assert stat.S_IMODE(backups[0].stat().st_mode) == 0o600
assert 'export LIBRUS_DB_PATH=' in secret.read_text()
assert str(module.DATA / 'librus.db') in secret.read_text()
# A successful migration is idempotent and keeps the original backup.
module.migrate(secret)
assert len(list((module.DATA / 'backups').glob('*.sqlite3'))) == 1
# Returning the secret to the old source must refuse an existing destination.
secret.write_text('LIBRUS_DB_PATH="' + str(root / 'synthetic.db') + '"\\n')
try:
    module.migrate(secret)
    raise AssertionError('Expected overwrite refusal')
except SystemExit as error:
    assert 'Refusing to overwrite' in str(error)
# Fingerprints detect a changed cell even when row counts stay the same.
target.execute('UPDATE sample SET text=?', ('changed synthetic text',))
target.commit()
assert module.fingerprint(target)['sample'][0] == expected['sample'][0]
assert module.fingerprint(target) != expected
target.close()
source.close()
`;
    const result = spawnSync('/usr/bin/python3', ['-c', program,
      path.join(project, 'scripts/prepare-docker.py'), directory],
      { env: safeEnv, stdio: 'ignore', timeout: 10000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, 'Synthetic WAL migration, private backup, retry, overwrite and fingerprint checks');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('Docker: host service keeps sleep inhibitor outside unprivileged project code and retains the Warsaw timer', () => {
  const service = read('systemd/librus-docker-watcher.service.in');
  assert.match(service, /ExecStart=\+\/usr\/bin\/systemd-inhibit .*\/usr\/sbin\/runuser --user @RUN_USER@ -- \/bin\/bash "@PROJECT_DIR@\/docker-collect\.sh"/);
  assert.match(service, /--what=sleep:handle-lid-switch/);
  assert.match(service, /TimeoutStartSec=18min/);
  assert.doesNotMatch(service, /EnvironmentFile=|source .*\.env/);
  const timer = read('systemd/librus-watcher.timer');
  assert.match(timer, /OnCalendar=Mon\.\.Fri \*-\*-\* 15:40:00 Europe\/Warsaw/);
  assert.match(timer, /WakeSystem=true/);
  assert.match(timer, /Persistent=true/);
  const installer = read('scripts/install-docker.py');
  assert.ok(installer.indexOf('"stop", "librus-watcher.timer"') < installer.indexOf('"--migrate"'));
  assert.match(installer, /\.before-docker/);
});

test('Docker: service waits for readiness after owner verification and command registration, and stale readiness is removed', () => {
  const runtime = read('bot-runtime.js');
  const reset = runtime.indexOf('if (readyFile) fs.rmSync(readyFile, { force: true });');
  const config = runtime.indexOf('const config = telegram.configFromEnv(env)');
  const ownerCheck = runtime.indexOf("throw new Error('Telegram owner chat verification failed')");
  const commands = runtime.indexOf("await api('setMyCommands'");
  const write = runtime.indexOf("if (readyFile) fs.writeFileSync(readyFile, 'ready\\n', { mode: 0o600 });");
  const poll = runtime.indexOf('while (!stopping)');
  const cleanup = runtime.indexOf('if (readyFile) fs.rmSync(readyFile, { force: true });', reset + 1);
  assert.ok(reset >= 0 && reset < config, 'A stale readiness file is removed even when configuration disables the bot');
  assert.ok(ownerCheck > config && commands > ownerCheck && write > commands && poll > write,
    'Ready means owner chat verified and menu registration completed');
  assert.ok(cleanup > poll && cleanup > runtime.indexOf('} finally {', poll), 'Normal exit removes readiness');
  assert.match(read('docker/entrypoint.sh'), /export LIBRUS_READY_FILE=\/tmp\/librus\/listener\.ready/);
  const compose = read('compose.yaml');
  assert.match(compose, /healthcheck:[\s\S]*accessSync\('\/tmp\/librus\/listener\.ready'\)/);
  assert.match(compose, /interval: 10s/);
  const service = read('systemd/librus-docker-telegram.service.in');
  assert.match(service, /up --detach --wait --wait-timeout 120 --no-build bot/);
  assert.match(service, /TimeoutStartSec=150s/);
});
