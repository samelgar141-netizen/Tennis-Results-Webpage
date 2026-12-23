// Runs apps-script/Code.gs in Node with in-memory stand-ins for the Google
// services it uses (SpreadsheetApp, MailApp, CacheService, ...). The stand-ins
// copy the Google behaviour that matters for security, e.g. the Sheet turns
// "=..." into a formula and "6-4" into a date unless the value starts with '.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createHash, createHmac, randomUUID } from 'node:crypto';

const CODE = readFileSync(new URL('../../apps-script/Code.gs', import.meta.url), 'utf8');
const signed = (buf) => Array.from(buf, (b) => (b > 127 ? b - 256 : b));
const unsigned = (arr) => Buffer.from(arr.map((b) => b & 0xff));
const bytesOf = (v) => (typeof v === 'string' ? Buffer.from(v, 'utf8') : unsigned(v));

class Formula { constructor(f) { this.formula = f; } toString() { return '#FORMULA'; } }

// What Google Sheets does to a value written with setValue/appendRow.
function sheetsConvert(v) {
  if (typeof v !== 'string') return v;
  if (v.startsWith("'")) return v.slice(1);
  if (v.startsWith('=')) return new Formula(v);
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (/^\d{1,2}-\d{1,2}$/.test(v) || /^\d{4}-\d{2}-\d{2}$/.test(v)) return new Date(`2026-${v}`); // becomes a date
  return v;
}

function makeSheet(name) {
  const rows = [];
  const width = () => Math.max(0, ...rows.map((r) => r.length));
  const pad = () => rows.forEach((r) => { while (r.length < width()) r.push(''); });
  const range = (r, c, nr = 1, nc = 1) => ({
    getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => rows[r - 1 + i]?.[c - 1 + j] ?? '')),
    setValues(vals) {
      vals.forEach((row, i) => row.forEach((v, j) => {
        while (rows.length < r + i) rows.push([]);
        rows[r - 1 + i][c - 1 + j] = sheetsConvert(v);
      }));
      pad();
      return this;
    },
    setValue(v) { return this.setValues([[v]]); },
    setFontWeight() { return this; },
    setNumberFormat() { return this; },
    setDataValidation() { return this; }
  });
  return {
    name, rows,
    getName: () => name,
    getDataRange: () => range(1, 1, Math.max(rows.length, 1), Math.max(width(), 1)),
    getLastRow: () => rows.length,
    getLastColumn: () => width(),
    getMaxRows: () => Math.max(rows.length, 1000),
    getRange(a, b, c, d) {
      if (typeof a === 'string') return range(2, 1, 1, 1); // only used for formatting
      return range(a, b, c, d);
    },
    appendRow(vals) { rows.push(vals.map(sheetsConvert)); pad(); },
    deleteRow(r) { rows.splice(r - 1, 1); },
    setFrozenRows() {},
    // Test helper: rows as objects keyed by header.
    objects() { const [h, ...rest] = rows; return rest.map((r) => Object.fromEntries(h.map((k, i) => [k, r[i]]))); }
  };
}

export function createGas({ now = () => Date.now() } = {}) {
  const sheets = [makeSheet('Sheet1')];
  const spreadsheet = {
    getSheetByName: (n) => sheets.find((s) => s.name === n) || null,
    insertSheet: (n) => { const s = makeSheet(n); sheets.push(s); return s; },
    getSheets: () => sheets,
    deleteSheet: (s) => sheets.splice(sheets.indexOf(s), 1)
  };
  const cache = new Map();
  const props = new Map();
  const sent = [];
  const state = { quota: 100, lockFree: true, locks: 0, triggers: [] };
  const builder = () => new Proxy({}, { get: (t, k) => (k === 'build' ? () => ({}) : () => builder()) });

  const globals = {
    console: { log() {}, error() {}, warn() {} },
    Date: class extends Date {
      constructor(...a) { super(...(a.length ? a : [now()])); }
      static now() { return now(); }
    },
    SpreadsheetApp: { getActive: () => spreadsheet, flush() {}, newDataValidation: builder },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => { const e = cache.get(k); return e && e.until > now() ? e.v : null; },
        put: (k, v, ttl = 600) => { cache.set(k, { v: String(v), until: now() + ttl * 1000 }); },
        remove: (k) => { cache.delete(k); }
      })
    },
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, String(v)), deleteProperty: (k) => props.delete(k) })
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => { if (!state.lockFree) return false; state.locks++; return true; },
        releaseLock: () => {}
      })
    },
    MailApp: {
      getRemainingDailyQuota: () => state.quota,
      sendEmail: (o) => { if (state.mailBroken) throw new Error('Service invoked too many times'); state.quota -= o.to.split(',').length; sent.push(o); }
    },
    ScriptApp: {
      getProjectTriggers: () => state.triggers.map((t) => ({ getHandlerFunction: () => t.fn, _t: t })),
      deleteTrigger: (t) => { state.triggers = state.triggers.filter((x) => x !== t._t); },
      newTrigger: (fn) => {
        const t = { fn };
        const b = { timeBased: () => b, everyDays: (n) => { t.everyDays = n; return b; }, atHour: (h) => { t.atHour = h; return b; }, create: () => { state.triggers.push(t); return t; } };
        return b;
      }
    },
    Session: { getScriptTimeZone: () => 'Europe/London', getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (content) => ({ content, setMimeType() { return this; } })
    },
    Utilities: {
      Charset: { UTF_8: 'UTF-8' },
      DigestAlgorithm: { SHA_256: 'sha256' },
      getUuid: () => randomUUID(),
      computeDigest: (alg, v) => signed(createHash('sha256').update(bytesOf(v)).digest()),
      computeHmacSha256Signature: (v, key) => signed(createHmac('sha256', bytesOf(key)).update(bytesOf(v)).digest()),
      base64EncodeWebSafe: (v) => bytesOf(v).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
      base64DecodeWebSafe: (s) => signed(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
      newBlob: (bytes) => ({ getDataAsString: () => unsigned(bytes).toString('utf8') }),
      formatDate(d, tz, pattern) {
        const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
          timeZone: tz === 'UTC' ? 'UTC' : tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long'
        }).formatToParts(d).map((p) => [p.type, p.value]));
        if (pattern === 'yyyy-MM-dd') return `${parts.year}-${parts.month}-${parts.day}`;
        const month = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'long' }).format(d);
        return `${parts.weekday} ${Number(parts.day)} ${month} ${parts.year}`;
      }
    }
  };
  const context = vm.createContext(globals);
  vm.runInContext(CODE, context, { filename: 'Code.gs' });

  const call = (action, params = {}) =>
    JSON.parse(context.doPost({ postData: { contents: JSON.stringify({ action, ...params }) } }).content);
  const raw = (contents) => JSON.parse(context.doPost({ postData: { contents } }).content);

  return { context, call, raw, sheets: spreadsheet, sheet: (n) => spreadsheet.getSheetByName(n), sent, cache, props, state, Formula };
}

// Fill a freshly set-up spreadsheet with a small league.
export function seedLeague(gas) {
  gas.context.setup();
  const set = (tab, rows) => rows.forEach((r) => gas.sheet(tab).appendRow(r));
  const settings = gas.sheet('Settings');
  settings.rows.length = 1;
  set('Settings', [
    ['League name', 'Sutton & District Tennis League'],
    ['Current season', "'2026"],
    ['Site link', 'https://example.github.io/league/'],
    ['League emails', 'league-secretary@example.com, results@example.com'],
    ['Reply-to email', '']
  ]);
  set('Teams', [
    ['sutton', 'Sutton Tennis Club', 'Division 1', true],
    ['oakfield', 'Oakfield LTC', 'Division 1', true],
    ['hillview', 'Hillview Racquets', 'Division 1', 'TRUE'],
    ['old', 'Old Club', 'Division 1', false],
    ['riverside', 'Riverside LTC', 'Division 2', true]
  ]);
  set('Members', [
    ['Captain.Sutton@Example.com ', 'Sam Sutton', 'captain', 'sutton'],
    ['captain.oakfield@example.com', 'Olly Oak', 'captain', 'oakfield'],
    ['vice.oakfield@example.com', 'Vic Oak', 'admin', 'oakfield'],
    ['captain.hillview@example.com', 'Hal Hill', 'captain', 'hillview'],
    ['captain.riverside@example.com', 'Rita River', 'captain', 'riverside'],
    ['viewer@example.com', 'Vera Viewer', 'viewer', '']
  ]);
}

export function codeFrom(mail) { return /(\d{6}) is your/.exec(mail.subject)[1]; }

export function signIn(gas, email) {
  const r = gas.call('sendCode', { email });
  if (!r.ok) throw new Error(r.error);
  const code = codeFrom(gas.sent.at(-1));
  const v = gas.call('verifyCode', { email, code });
  if (!v.ok) throw new Error(v.error);
  return v.data.token;
}
