#!/usr/bin/env node
'use strict';

const path = require('path');
const Database = require('better-sqlite3');
const loadTime = require('./load-time');

const DB_PATH = process.env.LIBRUS_DB_PATH || path.join(__dirname, 'librus.db');
const db = new Database(DB_PATH);
loadTime.initialize(db);

// Ensure delivered column exists (migration also in browser_worker.js)
try { db.exec('ALTER TABLE messages ADD COLUMN delivered INTEGER DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE announcements ADD COLUMN delivered INTEGER DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE grades ADD COLUMN delivered INTEGER DEFAULT 0'); } catch { /* exists */ }
try { db.exec('UPDATE messages SET delivered = sent WHERE delivered = 0 AND sent = 1'); } catch { /* no sent col */ }
try { db.exec('UPDATE announcements SET delivered = sent WHERE delivered = 0 AND sent = 1'); } catch { /* no sent col */ }

const command = process.argv[2];
const args = process.argv.slice(3);

function usage() {
  console.log(`Usage: node query.js <command> [args]

Commands:
  messages [N]              Last N messages (default 5)
  messages-from <name> [N]  Last N messages from sender matching <name>
  message <id>              Full message by ID (e.g. msg-11029537)
  announcements [N]         Last N announcements (default 5)
  announcements-search <q>  Search announcements by title/content
  announcement <id>         Full announcement by ID
  grades [N]                Latest grade snapshots (default 20)
  stats                     DB statistics
`);
}

switch (command) {
  case 'messages': {
    const limit = parseInt(args[0]) || 5;
    const rows = db.prepare(
      'SELECT id, date, sender, subject, body, loaded_at FROM messages ORDER BY date DESC LIMIT ?'
    ).all(limit);
    console.log(JSON.stringify(rows, null, 2));
    break;
  }

  case 'messages-from': {
    const name = args[0];
    if (!name) { console.error('Missing sender name'); process.exit(1); }
    const limit = parseInt(args[1]) || 5;
    const rows = db.prepare(
      'SELECT id, date, sender, subject, body, loaded_at FROM messages WHERE sender LIKE ? ORDER BY date DESC LIMIT ?'
    ).all(`%${name}%`, limit);
    console.log(JSON.stringify(rows, null, 2));
    break;
  }

  case 'message': {
    const id = args[0];
    if (!id) { console.error('Missing message ID'); process.exit(1); }
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    console.log(JSON.stringify(row, null, 2));
    break;
  }

  case 'announcements': {
    const limit = parseInt(args[0]) || 5;
    const rows = db.prepare(
      'SELECT id, date, author, title, loaded_at, substr(content, 1, 200) as content_preview FROM announcements ORDER BY date DESC LIMIT ?'
    ).all(limit);
    console.log(JSON.stringify(rows, null, 2));
    break;
  }

  case 'announcements-search': {
    const q = args[0];
    if (!q) { console.error('Missing search query'); process.exit(1); }
    const limit = parseInt(args[1]) || 10;
    const rows = db.prepare(
      'SELECT id, date, author, title, loaded_at, substr(content, 1, 200) as content_preview FROM announcements WHERE title LIKE ? OR content LIKE ? ORDER BY date DESC LIMIT ?'
    ).all(`%${q}%`, `%${q}%`, limit);
    console.log(JSON.stringify(rows, null, 2));
    break;
  }

  case 'announcement': {
    const id = args[0];
    if (!id) { console.error('Missing announcement ID'); process.exit(1); }
    const row = db.prepare('SELECT * FROM announcements WHERE id = ?').get(id);
    console.log(JSON.stringify(row, null, 2));
    break;
  }

  case 'grades': {
    const limit = parseInt(args[0]) || 20;
    const rows = db.prepare(
      'SELECT id, subject, values_json, observed_at, loaded_at FROM grades ORDER BY observed_at DESC, subject LIMIT ?'
    ).all(limit).map(({ values_json, ...row }) => ({ ...row, values: JSON.parse(values_json) }));
    console.log(JSON.stringify(rows, null, 2));
    break;
  }

  case 'mark-sent':
  case 'mark-delivered': {
    const r1 = db.prepare('UPDATE messages SET delivered = 1 WHERE delivered = 0').run();
    const r2 = db.prepare('UPDATE announcements SET delivered = 1 WHERE delivered = 0').run();
    const r3 = db.prepare('UPDATE grades SET delivered = 1 WHERE delivered = 0').run();
    console.log(`Marked ${r1.changes} messages, ${r2.changes} announcements, and ${r3.changes} grade snapshots as delivered`);
    break;
  }

  case 'stats': {
    const msgs = db.prepare('SELECT count(*) as count, max(date) as latest FROM messages').get();
    const anns = db.prepare('SELECT count(*) as count, max(date) as latest FROM announcements').get();
    const grades = db.prepare('SELECT count(*) as count, max(observed_at) as latest FROM grades').get();
    const undelivered = db.prepare('SELECT (SELECT count(*) FROM messages WHERE delivered = 0) as messages, (SELECT count(*) FROM announcements WHERE delivered = 0) as announcements, (SELECT count(*) FROM grades WHERE delivered = 0) as grades').get();
    console.log(JSON.stringify({ messages: msgs, announcements: anns, grades, undelivered }, null, 2));
    break;
  }

  default:
    usage();
    process.exit(1);
}

db.close();
