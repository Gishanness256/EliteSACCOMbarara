/**
 * Elite SACCO Mbarara — server-side access rules.
 *
 * The browser app saves the whole record set as one document. To make the Access Levels real, the
 * server compares every save with what is stored and rejects any change the signed-in user is not
 * allowed to make. Nothing here trusts the browser: attribution (initials, "requested by", "decided
 * by") is overwritten with the signed-in user, counters are recomputed, and amounts are re-validated.
 *
 * Rules in one place
 *   - Creating things needs the matching permission (Access Levels page):
 *       member accounts .................. "Create/remove member accounts"
 *       savings deposits / withdrawals ... "Acknowledge savings/deposits"
 *       loan repayments .................. "Acknowledge loan repayments"
 *       a loan request at a non-standard rate .. "Set interest rates"
 *       approving / rejecting / holding .. "Approve loans" (never your own request, unless Admin)
 *       loan requests and non-members .... Admin, Credit Supervisor, Credit Officer
 *   - Correcting wrongful entries — editing or deleting ANY existing member, non-member, loan request,
 *     loan (amount, rate, term, date...), repayment, savings deposit or withdrawal — is System Admin only.
 *   - Loans can only come into existence by approving a loan request (Admin may also import old loans).
 *   - Access Levels and system users: System Admin only. Regulatory settings and inputs: Admin, Treasurer.
 *   - The activity log can only grow; new entries are stamped with the signed-in user.
 */
'use strict';

const ROLES = ['Admin', 'Treasurer', 'Credit Supervisor', 'Credit Officer'];
const P = { APPROVE: 0, SAVINGS: 1, REPAY: 2, RATES: 3, USERS: 4, MEMBERS: 5, WEEKLY: 6, MONTHLY: 7, ANNUAL: 8 };
const NPERMS = 9;

const defaultRoles = () => {
  const pick = (idx) => Array.from({ length: NPERMS }, (_, j) => idx.includes(j));
  return {
    Admin: pick([0, 1, 2, 3, 4, 5, 6, 7, 8]),
    Treasurer: pick([1, 2, 6, 7, 8]),
    'Credit Supervisor': pick([2, 3, 6, 7]),
    'Credit Officer': pick([1, 2]),
  };
};

// Who may do what apart from the Access Levels matrix
const LREQ_ROLES = ['Admin', 'Credit Officer', 'Credit Supervisor'];     // file loan requests, add non-member borrowers
const AUDIT_READ = ['Admin', 'Treasurer'];                                // see the activity log
const REG_READ = ['Admin', 'Treasurer', 'Credit Supervisor'];             // see regulatory settings / inputs
const REG_WRITE = ['Admin', 'Treasurer'];                                 // change them

const CATS = { 'Normal Loan': 3, 'Special Loan': 2.5, 'Secured Business Loan': 2.5, 'Agricultural Loan': 2, 'School Fees Loan': 2 };
const NONMEM_EXTRA = 1;
const termAdj = (t) => (t <= 6 ? 0 : t <= 12 ? 0.25 : 0.5);
const calcRate = (cat, term, member) => +((CATS[cat] ?? 3) + termAdj(+term || 0) + (member ? 0 : NONMEM_EXTRA)).toFixed(2);

const REPAY_TYPES = ['Installment', 'Lump sum', 'Full settlement'];
const REQ_STATUS = ['Pending', 'On Hold', 'Approved', 'Rejected'];
const AUDIT_MAX = 5000;
const HANDLED = ['members', 'non', 'reqs', 'loans', 'savings', 'roles', 'audit', 'seq', 'lseq', 'sseq', 'rcfg', 'regin'];

/* ---------- small helpers ---------- */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const arr = (v) => (Array.isArray(v) ? v : []);
const clone = (v) => JSON.parse(JSON.stringify(v));
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const canon = (v) => JSON.stringify(sortKeys(v));
const same = (a, b) => canon(a) === canon(b);
const str = (v, max, min = 0) => typeof v === 'string' && v.length <= max && v.trim().length >= min;
const optStr = (v, max) => v === undefined || (typeof v === 'string' && v.length <= max);
const money = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 1e12;
const pad = (n, w) => String(n).padStart(w, '0');
const fmt = (n) => 'UGX ' + Math.round(n).toLocaleString('en-US');
const clip = (s, n) => String(s == null ? '' : s).slice(0, n);
const extraKeys = (o, allowed) => Object.keys(o).filter((k) => !allowed.includes(k));
const changedKeys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !same(a[k], b[k]));

const DATE10 = /^\d{4}-\d\d-\d\d$/;
const validDate10 = (s) => typeof s === 'string' && DATE10.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const validStamp = (s) => typeof s === 'string' && /^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?)?$/.test(s) && !Number.isNaN(Date.parse(s));

const userIni = (u) => (u.initials && String(u.initials).trim()) || String(u.name || '').split(/\s+/).map((w) => w[0] || '').join('').toUpperCase().slice(0, 3);

function normalizeRoles(r) {
  const d = defaultRoles();
  const out = {};
  for (const role of ROLES) {
    const a = isObj(r) && Array.isArray(r[role]) ? r[role] : d[role];
    out[role] = Array.from({ length: NPERMS }, (_, j) => a[j] === true);
    if (role === 'Admin') out[role] = out[role].map(() => true);
    else out[role][P.USERS] = false; // creating/removing system users is reserved to the Admin
  }
  return out;
}

/** What a role is allowed to READ (the state the server sends). */
function visibleState(state, role) {
  const o = { ...state };
  if (!AUDIT_READ.includes(role)) delete o.audit;
  if (!REG_READ.includes(role)) { delete o.rcfg; delete o.regin; }
  return o;
}

/* ---------- record validators (return an error text or null) ---------- */
const MEMBER_KEYS = ['acc', 'first', 'last', 'dob', 'addr', 'nin', 'tel', 'email', 'photo'];
function checkMember(m) {
  if (!isObj(m)) return 'Invalid member record.';
  if (extraKeys(m, MEMBER_KEYS).length) return 'Member record has unexpected fields.';
  if (!str(m.acc, 12) || !/^ES-[FM] \d{6}$/.test(m.acc)) return 'Invalid member account number.';
  if (!str(m.first, 80, 1) || !str(m.last, 80, 1)) return 'Member first and last names are required.';
  if (!validDate10(m.dob)) return 'Member date of birth is invalid.';
  if (!str(m.addr, 200, 1) || !str(m.nin, 20, 1) || !str(m.tel, 30, 1)) return 'Member address, NIN and telephone are required.';
  if (!optStr(m.email, 120)) return 'Member email is too long.';
  if (m.photo !== undefined && m.photo !== '' && !(typeof m.photo === 'string' && m.photo.length <= 3000000 && /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(m.photo))) return 'Member photo is not a valid image.';
  return null;
}

const NON_KEYS = ['id', 'name', 'tel', 'nin'];
function checkNon(n) {
  if (!isObj(n) || extraKeys(n, NON_KEYS).length) return 'Invalid non-member record.';
  if (!str(n.id, 40, 3) || !/^[a-z0-9]+$/.test(n.id)) return 'Invalid non-member id.';
  if (!str(n.name, 120, 1) || !optStr(n.tel, 30) || !optStr(n.nin, 20)) return 'Non-member name is required (telephone/NIN too long?).';
  return null;
}

const REQ_KEYS = ['id', 'date', 'type', 'acc', 'nid', 'name', 'tel', 'email', 'addr', 'cat', 'term', 'amt', 'rate', 'status', 'by', 'byIni', 'remark', 'decBy', 'decOn'];
const REQ_EDITABLE = ['date', 'type', 'acc', 'nid', 'name', 'tel', 'email', 'addr', 'cat', 'term', 'amt', 'rate'];
function checkReq(q, memberSet, nonSet, maxDate) {
  if (!isObj(q)) return 'Invalid loan request.';
  if (extraKeys(q, REQ_KEYS).length) return 'Loan request has unexpected fields.';
  if (!str(q.id, 20) || !/^LR-\d{4,}$/.test(q.id)) return 'Invalid loan request reference.';
  if (!validDate10(q.date) || Date.parse(q.date + 'T00:00:00Z') > maxDate) return 'The loan request date is invalid or in the future.';
  if (q.type === 'm') {
    if (!memberSet.has(q.acc)) return 'The loan request names a member account that does not exist.';
    if (q.nid !== undefined) return 'A member request cannot carry a non-member id.';
  } else if (q.type === 'n') {
    if (q.acc !== '' && q.acc !== undefined) return 'A non-member request cannot carry a member account.';
    if (!nonSet.has(q.nid)) return 'The loan request names a non-member that does not exist.';
  } else return 'Loan request type must be member or non-member.';
  if (!str(q.name, 120, 1) || !str(q.tel, 30, 1)) return 'Applicant name and telephone are required.';
  if (!optStr(q.email, 120) || !optStr(q.addr, 200)) return 'Applicant email or address is too long.';
  if (!Object.prototype.hasOwnProperty.call(CATS, q.cat)) return 'Unknown loan category.';
  if (!Number.isInteger(q.term) || q.term < 1 || q.term > 60) return 'Loan term must be 1–60 months.';
  if (!money(q.amt)) return 'Loan amount must be a positive number.';
  if (typeof q.rate !== 'number' || !(q.rate >= 0.01 && q.rate <= 30) || Math.abs(q.rate * 100 - Math.round(q.rate * 100)) > 1e-6) return 'Interest rate must be between 0.01 and 30 % per month (two decimals).';
  if (!REQ_STATUS.includes(q.status)) return 'Invalid request status.';
  return null;
}

const SAV_KEYS = ['acc', 'amt', 'date', 'w', 'ini', 'ref', 'ch', 'slip', 'rm'];
function checkSaving(s, memberSet, maxDate) {
  if (!isObj(s) || extraKeys(s, SAV_KEYS).length) return 'Invalid savings record.';
  if (!memberSet.has(s.acc)) return 'The savings record names a member account that does not exist.';
  if (!money(s.amt)) return 'Savings amount must be a positive number.';
  if (!validStamp(s.date) || Date.parse(s.date) > maxDate) return 'The savings date is invalid or in the future.';
  if (typeof s.w !== 'boolean') return 'Savings type must be deposit or withdrawal.';
  if (s.ref !== undefined && !(str(s.ref, 12) && /^SV-\d{6}$/.test(s.ref))) return 'Invalid savings reference.';
  if (!optStr(s.ch, 60) || !optStr(s.slip, 80) || !optStr(s.rm, 400) || !optStr(s.ini, 8)) return 'A savings text field is too long.';
  return null;
}

const REP_KEYS = ['date', 'amt', 'type', 'ini'];
function checkRep(r, maxDate) {
  if (!isObj(r) || extraKeys(r, REP_KEYS).length) return 'Invalid repayment record.';
  if (!validDate10(r.date) || Date.parse(r.date + 'T00:00:00Z') > maxDate) return 'The repayment date is invalid or in the future.';
  if (!money(r.amt)) return 'Repayment amount must be a positive number.';
  if (!str(r.type, 40, 1) || !optStr(r.ini, 8)) return 'Repayment type is required.';
  return null;
}

const LOAN_KEYS = ['ref', 'req', 'acc', 'nid', 'amt', 'rate', 'date', 'cat', 'term', 'tel', 'reps', 'ini', 'imported'];
function checkLoan(l, memberSet, nonSet, maxDate) {
  if (!isObj(l) || extraKeys(l, LOAN_KEYS).length) return 'Invalid loan record.';
  if (!str(l.ref, 20) || !/^LN-\d{4,}$/.test(l.ref)) return 'Invalid loan reference.';
  if (l.req !== undefined && !(str(l.req, 20) && /^LR-\d{4,}$/.test(l.req))) return 'Invalid loan request link.';
  if (l.acc) { if (!memberSet.has(l.acc)) return 'The loan names a member account that does not exist.'; }
  else if (!nonSet.has(l.nid)) return 'The loan must belong to a member or a registered non-member.';
  if (!money(l.amt)) return 'Loan amount must be a positive number.';
  if (typeof l.rate !== 'number' || !(l.rate > 0 && l.rate <= 100)) return 'Loan interest rate is invalid.';
  if (!validDate10(l.date) || Date.parse(l.date + 'T00:00:00Z') > maxDate) return 'The loan date is invalid or in the future.';
  if (!str(l.cat, 60) || !Number.isInteger(l.term) || l.term < 0 || l.term > 120) return 'Loan category or term is invalid.';
  if (!optStr(l.tel, 30) || !optStr(l.ini, 8)) return 'A loan text field is too long.';
  if (l.reps !== undefined && !Array.isArray(l.reps)) return 'Loan repayments must be a list.';
  for (const r of arr(l.reps)) {
    const e = checkRep(r, maxDate);
    if (e) return e;
    if (r.date < l.date) return 'A repayment is dated before the loan was disbursed.';
  }
  return null;
}

/* Same arithmetic as the app: principal plus one month of interest up front, interest compounding
   monthly on what is left, repayments reducing the balance. UTC dates, so the server time zone is irrelevant. */
function loanBalance(l, reps, to) {
  const r = l.rate / 100;
  const d = new Date(l.date);
  const rp = reps.map((x) => [new Date(x.date), x.amt]);
  let b = l.amt * (1 + r);
  let k = 0;
  let prev = new Date(+d - 1);
  for (; k < 2400;) {
    const nx = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k + 1, d.getUTCDate()));
    if (nx > to) break;
    const p = rp.filter((x) => x[0] > prev && x[0] <= nx).reduce((a, x) => a + x[1], 0);
    b = Math.max(0, b - p) * (1 + r);
    prev = nx;
    k++;
  }
  b -= rp.filter((x) => x[0] > prev && x[0] <= to).reduce((a, x) => a + x[1], 0);
  return Math.max(0, b);
}

/* ---------- multiset difference of two record lists ---------- */
function diffLists(oldList, newList) {
  const m0 = new Map();
  const m1 = new Map();
  const seen = new Map();
  const add = (m, x) => { const k = canon(x); seen.set(k, x); m.set(k, (m.get(k) || 0) + 1); };
  oldList.forEach((x) => add(m0, x));
  newList.forEach((x) => add(m1, x));
  const removed = [];
  const added = [];
  for (const [k, n] of m0) for (let i = 0; i < n - (m1.get(k) || 0); i++) removed.push(seen.get(k));
  for (const [k, n] of m1) for (let i = 0; i < n - (m0.get(k) || 0); i++) added.push(seen.get(k));
  return { removed, added };
}

const auditKey = (e) => [e.t, e.user, e.act, e.part].join('\u0001');

/**
 * Decide whether `user` may turn the `stored` state into `incoming`.
 * Returns { violations: [...], state, corrections: [...] }. `state` is what should be stored when there are no violations.
 */
function authorize({ user, stored, incoming, now = Date.now() }) {
  const viol = [];
  const corr = [];
  const V = (m) => { if (!viol.includes(m)) viol.push(m); };
  const isAdmin = user.role === 'Admin';
  const roles = normalizeRoles(stored.roles);
  const can = (j) => isAdmin || (roles[user.role] && roles[user.role][j] === true);
  const uini = userIni(user);
  const maxDate = now + 36 * 3600 * 1000;
  const today = new Date(now).toISOString().slice(0, 10);
  const out = clone(stored);
  delete out.users;
  const get = (k) => (incoming[k] === undefined ? stored[k] : incoming[k]);
  const list = (k) => { const v = get(k); if (v !== undefined && !Array.isArray(v)) { V('The saved data is malformed (' + k + ').'); return []; } return clone(arr(v)); };
  const ADMIN_ONLY = (what) => 'Only the System Admin can edit or delete existing ' + what + '. Ask the Admin to correct it.';

  /* ---- access levels ---- */
  const newRoles = normalizeRoles(get('roles'));
  if (!same(newRoles, roles)) {
    if (!isAdmin) V('Only the System Admin can change Access Levels.');
    else corr.push('Access Levels changed.');
  }
  out.roles = isAdmin ? newRoles : roles;

  /* ---- members ---- */
  const M0 = arr(stored.members);
  const M1 = list('members');
  const m0 = new Map(M0.map((m) => [m.acc, m]));
  const m1 = new Map();
  for (const m of M1) {
    if (!isObj(m) || typeof m.acc !== 'string') { V('Invalid member record.'); continue; }
    if (m1.has(m.acc)) V('Duplicate member account ' + m.acc + '.');
    m1.set(m.acc, m);
  }
  for (const [acc] of m0) {
    if (m1.has(acc)) continue;
    if (!isAdmin) V(ADMIN_ONLY('member accounts'));
    else if (arr(stored.savings).some((s) => s.acc === acc) || arr(stored.loans).some((l) => l.acc === acc) || arr(stored.reqs).some((q) => q.acc === acc)) V('Member ' + acc + ' has savings, loans or requests and cannot be removed.');
    else corr.push('Member ' + acc + ' removed.');
  }
  let seq = Number(stored.seq) || 0;
  let newMembers = 0;
  for (const m of M1) {
    if (!isObj(m)) continue;
    const old = m0.get(m.acc);
    if (old) {
      if (same(old, m)) continue;
      if (!isAdmin) { V(ADMIN_ONLY('member details')); continue; }
      const e = checkMember(m);
      if (e) V(e); else corr.push('Member ' + m.acc + ' edited (' + changedKeys(old, m).filter((k) => k !== 'photo').join(', ') + (changedKeys(old, m).includes('photo') ? ', photo' : '') + ').');
    } else {
      if (!can(P.MEMBERS)) { V('You do not have permission to create member accounts.'); continue; }
      const e = checkMember(m);
      if (e) { V(e); continue; }
      newMembers++;
      if (Number(m.acc.slice(-6)) !== seq + newMembers) V('Member account numbers must be issued in sequence. Refresh and try again.');
    }
  }
  out.members = M1;
  out.seq = seq + newMembers;
  const memberSet = new Set(M1.map((m) => m && m.acc));

  /* ---- non-members ---- */
  const N0 = arr(stored.non);
  const N1 = list('non');
  const n0 = new Map(N0.map((n) => [n.id, n]));
  const n1 = new Map();
  for (const n of N1) { if (isObj(n)) { if (n1.has(n.id)) V('Duplicate non-member.'); n1.set(n.id, n); } else V('Invalid non-member record.'); }
  for (const [id, n] of n0) {
    if (n1.has(id)) continue;
    if (!isAdmin) V(ADMIN_ONLY('non-member borrowers'));
    else if (arr(stored.loans).some((l) => l.nid === id) || arr(stored.reqs).some((q) => q.nid === id)) V('Non-member ' + n.name + ' has loans or requests and cannot be removed.');
    else corr.push('Non-member ' + n.name + ' removed.');
  }
  for (const n of N1) {
    if (!isObj(n)) continue;
    const old = n0.get(n.id);
    if (old) {
      if (same(old, n)) continue;
      if (!isAdmin) V(ADMIN_ONLY('non-member borrowers')); else { const e = checkNon(n); if (e) V(e); else corr.push('Non-member ' + old.name + ' edited.'); }
    } else {
      if (!LREQ_ROLES.includes(user.role)) { V('You do not have permission to add non-member borrowers.'); continue; }
      const e = checkNon(n);
      if (e) V(e);
    }
  }
  out.non = N1;
  const nonSet = new Set(N1.map((n) => n && n.id));

  /* ---- loan requests (and approval decisions) ---- */
  const Q0 = arr(stored.reqs);
  const Q1 = list('reqs');
  const q0 = new Map(Q0.map((q) => [q.id, q]));
  const q1 = new Map();
  for (const q of Q1) { if (isObj(q)) { if (q1.has(q.id)) V('Duplicate loan request ' + q.id + '.'); q1.set(q.id, q); } else V('Invalid loan request.'); }
  let lseq = Number(stored.lseq) || 0;
  let newReqs = 0;
  const approvals = new Map(); // request id -> request, decided "Approved" in this save
  for (const [id, q] of q0) {
    if (q1.has(id)) continue;
    if (!isAdmin) V(ADMIN_ONLY('loan requests'));
    else if (q.status === 'Approved') V('Approved request ' + id + ' cannot be deleted (it has a loan). Edit or delete the loan instead.');
    else corr.push('Loan request ' + id + ' deleted (' + q.name + ', ' + fmt(q.amt) + ').');
  }
  for (const q of Q1) {
    if (!isObj(q)) continue;
    const old = q0.get(q.id);
    if (!old) {
      if (!LREQ_ROLES.includes(user.role)) { V('You do not have permission to file loan requests.'); continue; }
      const e = checkReq(q, memberSet, nonSet, maxDate);
      if (e) { V(e); continue; }
      if (q.status !== 'Pending' || q.remark !== undefined || q.decBy !== undefined || q.decOn !== undefined) V('A new loan request must start as Pending.');
      newReqs++;
      if (Number(q.id.slice(3)) !== lseq + newReqs) V('Loan request numbers must be issued in sequence. Refresh and try again.');
      if (!can(P.RATES) && q.rate !== calcRate(q.cat, q.term, q.type === 'm')) V('You do not have permission to set interest rates. The standard rate for this loan is ' + calcRate(q.cat, q.term, q.type === 'm') + '% per month.');
      q.by = user.name;
      q.byIni = uini;
      continue;
    }
    if (same(old, q)) continue;
    const ch = changedKeys(old, q);
    const decisionOnly = ch.every((k) => ['status', 'remark', 'decBy', 'decOn'].includes(k));
    if (decisionOnly && ['Pending', 'On Hold'].includes(old.status) && ['Approved', 'Rejected', 'On Hold'].includes(q.status)) {
      if (!can(P.APPROVE)) { V('You do not have permission to approve, reject or hold loan requests.'); continue; }
      if (!isAdmin && old.by === user.name) { V('You cannot decide a loan request you filed yourself. Another approver must decide it.'); continue; }
      if (q.status !== 'Approved' && !str(q.remark, 300, 1)) { V('A remark is required to reject or hold ' + q.id + '.'); continue; }
      if (!optStr(q.remark, 300)) { V('Remark is too long.'); continue; }
      q.decBy = user.name;
      q.decOn = validDate10(q.decOn) && Math.abs(Date.parse(q.decOn + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) <= 36 * 3600e3 ? q.decOn : today;
      if (q.status === 'Approved') {
        if (arr(stored.loans).some((l) => l.req === q.id)) V('Request ' + q.id + ' already has a loan.');
        approvals.set(q.id, q);
      }
      continue;
    }
    // anything else is a correction
    if (!isAdmin) { V(ADMIN_ONLY('loan requests (amount, term, rate, applicant)')); continue; }
    if (ch.some((k) => !REQ_EDITABLE.includes(k))) { V('Request status can only be changed on the Loan Approval screen.'); continue; }
    const e = checkReq(q, memberSet, nonSet, maxDate);
    if (e) { V(e); continue; }
    corr.push('Loan request ' + q.id + ' corrected: ' + ch.map((k) => k + ' ' + JSON.stringify(old[k]) + ' → ' + JSON.stringify(q[k])).join('; ') + '.');
  }
  out.reqs = Q1;
  out.lseq = lseq + newReqs;

  /* ---- loans and repayments ---- */
  const L0 = arr(stored.loans);
  const L1 = list('loans');
  const l0 = new Map(L0.map((l) => [l.ref, l]));
  const l1 = new Map();
  for (const l of L1) { if (isObj(l)) { if (l1.has(l.ref)) V('Duplicate loan reference ' + l.ref + '.'); l1.set(l.ref, l); } else V('Invalid loan record.'); }
  for (const [ref, l] of l0) {
    if (l1.has(ref)) continue;
    if (!isAdmin) V(ADMIN_ONLY('loans'));
    else corr.push('Loan ' + ref + ' deleted (' + fmt(l.amt) + ', ' + clip(l.cat, 40) + ', ' + arr(l.reps).length + ' repayment(s)).');
  }
  const usedApprovals = new Set();
  for (const l of L1) {
    if (!isObj(l)) continue;
    const old = l0.get(l.ref);
    if (!old) { // a new loan
      const q = l.req ? approvals.get(l.req) : null;
      if (q) {
        const e = checkLoan(l, memberSet, nonSet, maxDate);
        if (e) { V(e); continue; }
        const ok = l.acc === (q.acc || '') && (q.type === 'n' ? l.nid === q.nid : l.nid === undefined) && l.amt === q.amt && l.rate === q.rate && l.cat === q.cat && l.term === q.term && (l.tel || '') === (q.tel || '') && arr(l.reps).length === 0 && !l.imported && Math.abs(Date.parse(l.date + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) <= 36 * 3600e3;
        if (!ok) { V('The loan created for ' + q.id + ' does not match the approved request.'); continue; }
        if (usedApprovals.has(q.id)) { V('Request ' + q.id + ' cannot create two loans.'); continue; }
        usedApprovals.add(q.id);
        l.ini = uini;
      } else if (isAdmin && l.imported === true) {
        const e = checkLoan(l, memberSet, nonSet, maxDate);
        if (e) { V(e); continue; }
        l.ini = uini;
        for (const r of arr(l.reps)) r.ini = uini;
        corr.push('Loan ' + l.ref + ' imported (' + fmt(l.amt) + ', ' + arr(l.reps).length + ' repayment(s)).');
      } else {
        V('Loans can only be created by approving a loan request' + (isAdmin ? ' (or imported by the Admin).' : '.'));
      }
      continue;
    }
    if (same(old, l)) continue;
    const a = { ...old }; const b = { ...l };
    delete a.reps; delete b.reps;
    const ra = arr(old.reps); const rb = arr(l.reps);
    const appended = rb.length > ra.length && same(ra, rb.slice(0, ra.length));
    if (same(a, b) && appended) {
      if (!can(P.REPAY)) { V('You do not have permission to record loan repayments.'); continue; }
      let sofar = ra.slice();
      for (const r of rb.slice(ra.length)) {
        const e = checkRep(r, maxDate);
        if (e) { V(e); break; }
        if (!REPAY_TYPES.includes(r.type)) { V('Repayment type must be Installment, Lump sum or Full settlement.'); break; }
        if (r.date < l.date) { V('A repayment cannot be dated before the loan was disbursed.'); break; }
        const last = sofar.reduce((m, x) => (x.date > m ? x.date : m), '');
        if (last && r.date < last) { V('A repayment cannot be dated earlier than the last recorded payment (' + last + ').'); break; }
        const due = Math.ceil(loanBalance(l, sofar, new Date(r.date)));
        if (r.amt > due + 1) { V('Repayment of ' + fmt(r.amt) + ' on loan ' + l.ref + ' exceeds the balance due (' + fmt(due) + ').'); break; }
        if (r.type === 'Full settlement' && Math.abs(r.amt - due) > 1) { V('A full settlement must equal the balance due (' + fmt(due) + ').'); break; }
        r.ini = uini;
        sofar = sofar.concat([r]);
      }
      continue;
    }
    // any other change to an existing loan or its repayments is a correction
    if (!isAdmin) { V(ADMIN_ONLY('loans or repayments (amount, rate, term, dates)')); continue; }
    const e = checkLoan(l, memberSet, nonSet, maxDate);
    if (e) { V(e); continue; }
    const pool = new Set(ra.map((r) => r.ini));
    for (const r of rb) if (!ra.some((x) => same(x, r)) && !pool.has(r.ini)) r.ini = uini;
    const hc = changedKeys(a, b);
    const parts = hc.map((k) => k + ' ' + JSON.stringify(old[k]) + ' → ' + JSON.stringify(l[k]));
    if (!same(ra, rb)) {
      const d = diffLists(ra, rb);
      d.removed.forEach((r) => parts.push('repayment removed/replaced: ' + r.date + ' ' + fmt(r.amt) + ' ' + r.type));
      d.added.forEach((r) => parts.push('repayment added/changed: ' + r.date + ' ' + fmt(r.amt) + ' ' + r.type));
    }
    corr.push('Loan ' + l.ref + ' corrected: ' + parts.join('; ') + '.');
  }
  for (const id of approvals.keys()) if (!usedApprovals.has(id)) V('Request ' + id + ' was approved but no loan was created.');
  out.loans = L1;

  /* ---- savings (deposits and withdrawals) ---- */
  const S0 = arr(stored.savings);
  const S1 = list('savings');
  const { removed, added } = diffLists(S0, S1);
  if (removed.length && !isAdmin) V(ADMIN_ONLY('savings deposits and withdrawals'));
  if (added.length && !can(P.SAVINGS)) V('You do not have permission to record savings deposits or withdrawals.');
  const sseq = Number(stored.sseq) || 0;
  const oldRefs = new Set(S0.map((s) => s.ref).filter(Boolean));
  const removedIni = new Set(removed.map((s) => s.ini));
  const touched = new Set(removed.map((s) => s.acc));
  const pending = new Map();
  added.forEach((s) => { const k = canon(s); pending.set(k, (pending.get(k) || 0) + 1); });
  const newRefNums = [];
  for (const s of S1) {                      // validate and stamp the NEW records themselves (not copies)
    const k = canon(s);
    if (!(pending.get(k) > 0)) continue;
    pending.set(k, pending.get(k) - 1);
    const e = checkSaving(s, memberSet, maxDate);
    if (e) { V(e); continue; }
    touched.add(s.acc);
    if (!removedIni.has(s.ini)) s.ini = uini; // attribution cannot be forged
    if (s.ref && !oldRefs.has(s.ref)) newRefNums.push(Number(s.ref.slice(3)));
  }
  newRefNums.sort((x, y) => x - y).forEach((n, i) => { if (n !== sseq + 1 + i) V('Savings reference numbers must be issued in sequence. Refresh and try again.'); });
  const balOf = (a, acc) => a.reduce((t, s) => (s.acc === acc ? t + (s.w ? -s.amt : s.amt) : t), 0);
  for (const acc of touched) {
    const nb = balOf(S1, acc);
    const sb = balOf(S0, acc);
    if (nb < -0.5 && nb < sb - 0.5) V('This would make the savings balance of ' + acc + ' negative (' + fmt(nb) + ').');
  }
  if (isAdmin && removed.length) {
    const desc = (s) => (s.ref || 'no-ref') + ' ' + (s.w ? 'withdrawal' : 'deposit') + ' ' + fmt(s.amt) + ' ' + s.acc + ' ' + clip(s.date, 16) + (s.ch ? ' via ' + s.ch : '') + (s.slip ? ' slip ' + s.slip : '');
    const addedByRef = new Map(added.filter((s) => s.ref).map((s) => [s.ref, s]));
    const paired = new Set();
    for (const r of removed) {
      const n = r.ref && addedByRef.get(r.ref);
      if (n) { paired.add(r.ref); corr.push('Savings record corrected: ' + desc(r) + ' → ' + desc(n) + '.'); }
      else corr.push('Savings record deleted: ' + desc(r) + '.');
    }
    added.forEach((s) => { if (!(s.ref && paired.has(s.ref))) corr.push('Savings record added during a correction: ' + desc(s) + '.'); });
  }
  out.savings = S1;
  out.sseq = sseq + newRefNums.length;

  /* ---- regulatory settings: Admin / Treasurer may change; others' copies are ignored ---- */
  if (REG_WRITE.includes(user.role)) {
    const rc = get('rcfg');
    if (rc !== undefined) {
      const okNum = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100;
      if (!isObj(rc) || !str(rc.reg, 160, 1) || !optStr(rc.lic, 120) || !['minLiq', 'minCore', 'minInst', 'maxP30', 'maxP90'].every((k) => okNum(rc[k])) || !Array.isArray(rc.pr) || rc.pr.length !== 5 || !rc.pr.every(okNum)) V('Regulatory settings are invalid.');
      else out.rcfg = { reg: rc.reg, lic: rc.lic || '', minLiq: rc.minLiq, minCore: rc.minCore, minInst: rc.minInst, maxP30: rc.maxP30, maxP90: rc.maxP90, pr: rc.pr };
    }
    const ri = get('regin');
    if (ri !== undefined) {
      let ok = isObj(ri) && Object.keys(ri).length <= 600;
      if (ok) for (const [mk, o] of Object.entries(ri)) { if (!/^\d{4}-\d\d$/.test(mk) || !isObj(o) || Object.keys(o).length > 60 || !Object.entries(o).every(([k, v]) => /^[A-Za-z0-9_]{1,30}$/.test(k) && typeof v === 'number' && Number.isFinite(v))) { ok = false; break; } }
      if (!ok) V('Regulatory inputs are invalid.'); else out.regin = ri;
    }
  }

  /* ---- activity log: only grows ---- */
  const A0 = arr(stored.audit);
  const known = new Set(A0.filter(isObj).map(auditKey));
  const nowIso = new Date(now).toISOString();
  const fresh = arr(incoming.audit).filter((e) => isObj(e) && !known.has(auditKey(e))).slice(0, 500).map((e) => ({
    t: validStamp(e.t) && Date.parse(e.t) <= maxDate ? e.t : nowIso,
    ini: uini, user: user.name, role: user.role, act: clip(e.act, 120), part: clip(e.part, 700),
  }));
  const serverNotes = corr.slice(0, 200).map((c) => ({ t: nowIso, ini: uini, user: user.name, role: user.role, act: 'Correction by Admin (recorded by server)', part: clip(c, 900), srv: true }));
  let A = A0.filter(isObj).concat(fresh, serverNotes);
  A.sort((x, y) => (String(x.t) < String(y.t) ? -1 : String(x.t) > String(y.t) ? 1 : 0));
  if (A.length > AUDIT_MAX) A = A.slice(A.length - AUDIT_MAX);
  out.audit = A;

  return { violations: viol, state: out, corrections: corr };
}

module.exports = { authorize, visibleState, normalizeRoles, defaultRoles, calcRate, loanBalance, ROLES, P, LREQ_ROLES, AUDIT_READ, REG_READ, REG_WRITE };
