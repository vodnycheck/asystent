'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const project = path.resolve(__dirname, '..');
const owner = process.env.USER || os.userInfo().username;
const installer = path.join(project, 'scripts/install-system-timer.py');
const safeEnv = { PATH: '/usr/bin:/bin', USER: owner };
let directory;
let service;
let timer;

function prepare(username, output) {
  // Avoid piped streams, which some desktop sandboxes prohibit. No project
  // script, credential file, system installer or network operation is executed.
  return spawnSync('/usr/bin/python3', [installer, '--user', username, '--prepare', output],
    { env: safeEnv, stdio: 'ignore', timeout: 10000 });
}

function directive(text, name) {
  const rows = text.split('\n').filter(line => line.startsWith(name + '='));
  assert.equal(rows.length, 1, 'Expected exactly one ' + name + ' directive');
  return rows[0].slice(name.length + 1);
}

function commandArguments(value) {
  return (value.match(/"(?:\\.|[^"])*"|[^\s]+/g) || []).map(argument =>
    argument.replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/%%/g, '%'));
}

test.before(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librus-systemd-regression-'));
  const result = prepare(owner, directory);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, 'Offline --prepare must work as the checkout owner');
  service = fs.readFileSync(path.join(directory, 'librus-watcher.service'), 'utf8');
  timer = fs.readFileSync(path.join(directory, 'librus-watcher.timer'), 'utf8');
});

test.after(() => {
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

test('systemd: offline renderer writes only the two reviewed units and keeps the checkout owner as service user', () => {
  assert.notEqual(owner, 'root');
  assert.deepEqual(fs.readdirSync(directory).sort(), ['librus-watcher.service','librus-watcher.timer']);
  assert.equal(directive(service, 'User'), owner);
  assert.equal(directive(service, 'WorkingDirectory'), project.replace(/%/g, '%%'));
  assert.equal(directive(service, 'UMask'), '0077');
  assert.doesNotMatch(service, /@RUN_USER@|@PROJECT_DIR@/);
});

test('systemd: only the inhibitor is elevated and runuser drops privilege before any project script starts', () => {
  const args = commandArguments(directive(service, 'ExecStart'));
  assert.equal(args[0], '+/usr/bin/systemd-inhibit');
  const drop = args.indexOf('/usr/sbin/runuser');
  assert.ok(drop > 0);
  assert.deepEqual(args.slice(drop), ['/usr/sbin/runuser','--user',owner,'--','/bin/bash',path.join(project, 'cron.sh'),'--force']);
  assert.ok(!args.slice(0, drop).some(argument => argument.includes('cron.sh') || argument.includes('run.sh') || argument === '/bin/bash'));
  assert.equal(args.filter(argument => argument === '--force').length, 1);
  assert.equal(args.filter(argument => argument.startsWith('+')).length, 1);
});

test('systemd: sleep and lid inhibitors, timeout and bounded retry policy remain intact', () => {
  const args = commandArguments(directive(service, 'ExecStart'));
  assert.ok(args.includes('--what=sleep:handle-lid-switch'));
  assert.ok(args.includes('--mode=block'));
  assert.ok(args.includes('--who=LibrusWatcher'));
  assert.ok(args.includes('--why=Finish scheduled school data collection'));
  assert.equal(directive(service, 'Type'), 'oneshot');
  assert.equal(directive(service, 'TimeoutStartSec'), '18min');
  assert.equal(directive(service, 'Restart'), 'on-failure');
  assert.equal(directive(service, 'RestartSec'), '2min');
  assert.equal(directive(service, 'StartLimitBurst'), '3');
  assert.equal(directive(service, 'StartLimitIntervalSec'), '30min');
});

test('systemd: weekday Warsaw schedule, wake support and missed-run recovery are unchanged', () => {
  assert.equal(timer, fs.readFileSync(path.join(project, 'systemd/librus-watcher.timer'), 'utf8'));
  assert.equal(directive(timer, 'OnCalendar'), 'Mon..Fri *-*-* 15:40:00 Europe/Warsaw');
  assert.equal(directive(timer, 'Persistent'), 'true');
  assert.equal(directive(timer, 'WakeSystem'), 'true');
  assert.equal(directive(timer, 'AccuracySec'), '1s');
  assert.equal(directive(timer, 'Unit'), 'librus-watcher.service');
  assert.equal(directive(timer, 'WantedBy'), 'timers.target');
});

test('systemd: privileged unit does not load credentials and project credential loading stays behind runuser', () => {
  assert.doesNotMatch(service, /^\s*(?:EnvironmentFile|LoadCredential|ExecStartPre|ExecStartPost)=/m);
  assert.doesNotMatch(directive(service, 'ExecStart'), /\.env|\bsource\b|\bbash\s+-c\b/);
  const cron = fs.readFileSync(path.join(project, 'cron.sh'), 'utf8');
  const run = fs.readFileSync(path.join(project, 'run.sh'), 'utf8');
  assert.doesNotMatch(cron, /^\s*(?:source|\.)\s+.*(?:ENV_FILE|\.env)/m);
  assert.match(cron, /bash "\$BASE_DIR\/run\.sh" "\$@"/);
  assert.match(run, /source "\$ENV_FILE"/);
  assert.doesNotMatch(cron + run, /^\s*(?:sudo|pkexec|runuser)\b/m);
});

test('systemd: renderer rejects root as the project execution user without writing units', () => {
  const output = path.join(directory, 'rejected-root');
  const result = prepare('root', output);
  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0);
  assert.equal(fs.existsSync(output), false);
});

test('systemd: scheduled shell scripts pass syntax checks without sourcing environment files', () => {
  for (const script of ['cron.sh','run.sh']) {
    const result = spawnSync('/bin/bash', ['-n', path.join(project, script)],
      { env: safeEnv, stdio: 'ignore', timeout: 10000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, script + ' syntax');
  }
});
