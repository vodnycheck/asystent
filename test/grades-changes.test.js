'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { gradeChanges, PARSER_VERSION } = require('../grades');
test('grade parser upgrade distinguishes restored history from subsequent grade changes', () => {
  const snapshots = [{ id: 'existing', fingerprint: 'complete' }, { id: 'same', fingerprint: 'same' },
    { id: 'new-subject', fingerprint: 'new' }];
  const previous = id => ({ existing: { fingerprint: 'incomplete' }, same: { fingerprint: 'same' } })[id];
  const first = gradeChanges(snapshots, previous, undefined);
  assert.deepEqual(first, [{ ...snapshots[0], parserRepair: true }, snapshots[2]]);
  assert.deepEqual(gradeChanges(snapshots, previous, PARSER_VERSION), [snapshots[0], snapshots[2]]);
  assert.deepEqual(gradeChanges(snapshots, previous, undefined, true), [snapshots[0], snapshots[2]]);
  assert.deepEqual(gradeChanges(snapshots, id => snapshots.find(item => item.id === id), PARSER_VERSION), []);
});
test('parser marker, restored snapshots and outbox are saved within one collector transaction', () => {
  const worker = fs.readFileSync(require.resolve('../browser_worker.js'), 'utf8');
  const transaction = worker.slice(worker.indexOf('const insertAll = db.transaction'), worker.indexOf('    insertAll();'));
  assert.match(transaction, /stmts\.gradeUpsert\.run/);
  assert.match(transaction, /telegram\.enqueue\(db/);
  assert.match(transaction, /grades_parser_version[\s\S]*run\(PARSER_VERSION\)/);
});
