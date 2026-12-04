/**
 * Elite SACCO Mbarara — password hashing and password policy.
 * Shared by server.js and reset-admin.js. No third-party dependencies (Node's built-in scrypt).
 *
 * Stored format:  scrypt$N$r$p$<salt base64>$<hash base64>
 * The cost parameters are stored with every hash, so they can be raised later without
 * locking anybody out (needsRehash() tells the server to upgrade a hash on the next login).
 */
'use strict';

const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);

const N = 16384; // 16 MB of memory per hash; fine for shared hosting
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;

const MIN_LEN = 10;
const MAX_LEN = 128; // bounds the work an attacker can force per request

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(pw), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return ['scrypt', N, R, P, salt.toString('base64'), key.toString('base64')].join('$');
}

function parse(stored) {
  if (typeof stored !== 'string') return null;
  const a = stored.split('$');
  if (a.length !== 6 || a[0] !== 'scrypt') return null;
  const n = Number(a[1]), r = Number(a[2]), p = Number(a[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (n < 1024 || n > 1 << 20 || r < 1 || r > 32 || p < 1 || p > 16) return null;
  const salt = Buffer.from(a[4], 'base64');
  const key = Buffer.from(a[5], 'base64');
  if (!salt.length || !key.length) return null;
  return { n, r, p, salt, key };
}

async function verifyPassword(pw, stored) {
  const h = parse(stored);
  if (!h || typeof pw !== 'string' || pw.length > 1024) return false;
  let key;
  try {
    key = await scrypt(pw, h.salt, h.key.length, { N: h.n, r: h.r, p: h.p, maxmem: Math.max(MAXMEM, 160 * h.n * h.r) });
  } catch (e) {
    return false;
  }
  return key.length === h.key.length && crypto.timingSafeEqual(key, h.key);
}

function needsRehash(stored) {
  const h = parse(stored);
  return !h || h.n < N || h.r < R || h.p < P;
}

// A real hash of a random value: verified against when the login handle does not exist,
// so "unknown user" and "wrong password" take the same time.
let dummy;
async function dummyHash() {
  if (!dummy) dummy = await hashPassword(crypto.randomBytes(12).toString('hex'));
  return dummy;
}

const COMMON = new Set([
  'password', 'password1', 'password123', '1234567890', '12345678910', '0123456789', 'qwertyuiop',
  'qwerty12345', 'iloveyou12', 'welcome123', 'letmein123', 'admin12345', 'administrator', 'elitesacco',
  'elitesacco1', 'elitesacco123', 'mbarara123', 'uganda12345', 'abcdefghij', 'changeme123',
]);

/**
 * Returns an error message, or null when the password is acceptable.
 * ctx.handle: the login handle (a password may not contain it).
 */
function checkPassword(pw, ctx = {}) {
  if (typeof pw !== 'string') return 'Password is required.';
  if (pw.length < MIN_LEN) return 'Password must be at least ' + MIN_LEN + ' characters.';
  if (pw.length > MAX_LEN) return 'Password must be at most ' + MAX_LEN + ' characters.';
  if (/^(.)\1+$/.test(pw)) return 'Password cannot be a single repeated character.';
  const low = pw.toLowerCase();
  if (COMMON.has(low)) return 'That password is too common. Choose something less guessable.';
  const local = String(ctx.handle || '').toLowerCase().split('@')[0];
  if (local.length >= 3 && low.includes(local)) return 'Password cannot contain the login handle.';
  if (!/[a-z]/i.test(pw) || !/[^a-z]/i.test(pw)) return 'Use a mix of letters and numbers (or symbols).';
  return null;
}

module.exports = { hashPassword, verifyPassword, needsRehash, dummyHash, checkPassword, MIN_LEN, MAX_LEN };
