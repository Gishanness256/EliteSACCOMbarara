#!/usr/bin/env node
/**
 * Emergency credential reset (use if the only Admin forgot the password).
 * Run in the app folder (cPanel: Setup Node.js App -> "Enter to the virtual environment" terminal, or SSH):
 *
 *     node reset-admin.js                       resets the first Admin account
 *     node reset-admin.js jane@elitesacco.co.ug resets that user
 *
 * You will be asked for the new password (it is not shown). The user must change it at next sign-in,
 * is signed out everywhere, and any sign-in lockout is cleared when the server restarts.
 */
'use strict';
const path = require('path');
const readline = require('readline');
const Database = require('better-sqlite3');
const auth = require('./auth');

const DB_FILE = path.resolve(process.env.DB_FILE || path.join(__dirname, 'app.db'));
const db = new Database(DB_FILE);
db.pragma('busy_timeout = 5000');

const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!cols.includes('must_change')) db.exec('ALTER TABLE users ADD COLUMN must_change INTEGER NOT NULL DEFAULT 0');

const arg = process.argv[2];
const user = arg
  ? db.prepare('SELECT id, email, role FROM users WHERE email = ?').get(arg.toLowerCase().includes('@') ? arg.toLowerCase() : arg.toLowerCase() + '@elitesacco.co.ug')
  : db.prepare("SELECT id, email, role FROM users WHERE role = 'Admin' ORDER BY id LIMIT 1").get();
if (!user) {
  console.error('User not found.');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
const muted = { on: false };
const origWrite = rl._writeToOutput;
rl._writeToOutput = function (s) { if (!muted.on) origWrite.call(rl, s); };
const ask = (q, hide) => new Promise((res) => { process.stdout.write(q); muted.on = !!hide; rl.question('', (a) => { muted.on = false; if (hide) process.stdout.write('\n'); res(a); }); });

(async () => {
  console.log('Resetting ' + user.email + ' (' + user.role + ')');
  const p1 = await ask('New password: ', true);
  const p2 = await ask('Repeat password: ', true);
  rl.close();
  if (p1 !== p2) { console.error('Passwords do not match.'); process.exit(1); }
  const bad = auth.checkPassword(p1, { handle: user.email });
  if (bad) { console.error(bad); process.exit(1); }
  db.prepare('UPDATE users SET password = ?, must_change = 1 WHERE id = ?').run(await auth.hashPassword(p1), user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  console.log('Done. Sign in with the new password; you will be asked to choose another one.');
})().catch((e) => { console.error(e.message); process.exit(1); });
