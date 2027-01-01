import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeD1 } from '../support/d1.mjs';
import { ensureSchema, putKv } from '../../src/store.js';
import { runBackup, backup, TABLES } from '../../src/backup.js';
import { buildRestore } from '../../scripts/restore.mjs';

// En liten R2-bøtte i minnet: put/head/get/list/delete
function fakeR2() {
  const m = new Map();
  return {
    m,
    put: async (k, v) => { m.set(k, Buffer.from(typeof v === 'string' ? v : new Uint8Array(v))); },
    head: async (k) => (m.has(k) ? { key: k } : null),
    get: async (k) => (m.has(k) ? { text: async () => m.get(k).toString('utf8') } : null),
    list: async ({ prefix = '' } = {}) => ({ objects: [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key })), truncated: false }),
    delete: async (keys) => { for (const k of [].concat(keys)) m.delete(k); },
  };
}
const DAY = 864e5, T0 = Date.UTC(2027, 0, 4, 2, 40); // mandag kl. 02:40 UTC

async function seeded() {
  const db = fakeD1();
  await ensureSchema(db);
  db.raw.exec('CREATE TABLE IF NOT EXISTS notams (gen INTEGER NOT NULL, id TEXT NOT NULL, fir TEXT, loc TEXT, starts INTEGER, ends INTEGER, x0 REAL, y0 REAL, x1 REAL, y1 REAL, data TEXT NOT NULL, PRIMARY KEY (gen, id))');
  await putKv(db, 'source', { format: 'enum-list', url: 'https://kilde.example.invalid/' }, 1);
  await putKv(db, 'control', { addMissing: true, note: "med 'fnutt'" }, 2);
  const ins = db.raw.prepare('INSERT INTO zones VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < 1200; i++) ins.run(i % 3 ? 'NO' : 'SE', 1, 'z' + i, i, 60, i + 1, 61, 0, JSON.stringify({ name: 'Sone ' + i, x: 'x'.repeat(50) }));
  db.raw.prepare('INSERT INTO notams VALUES (1, ?, ?, NULL, 1, 2, 1, 2, 3, 4, ?)').run('A1/27', 'ENOR', '{"q":"QRTCA"}');
  return db;
}
const rowsOf = (db, t) => db.raw.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((r) => JSON.stringify(r));
const restoreTo = async (bucket, date, opts) => {
  const man = bucket.m.get(`backup/${date}/manifest.json`).toString('utf8');
  const { sql, rows } = buildRestore(man, (k) => bucket.m.get(k) ?? null, opts);
  const db = fakeD1();
  db.raw.exec(sql);
  return { db, rows, man: JSON.parse(man) };
};

test('kopien: alle tabellene leses inn i en tom database og er like, rad for rad', async () => {
  const db = await seeded(), BACKUP = fakeR2();
  const r = await runBackup({ AIRSPACE_DB: db, BACKUP }, T0);
  assert.equal(r.ok, true);
  const { db: copy, rows, man } = await restoreTo(BACKUP, '2027-01-04');
  assert.deepEqual(man.tables, ['app_kv', 'notams', 'zones']);
  assert.equal(rows.zones, 1200);
  for (const t of ['notams', 'zones']) assert.deepEqual(rowsOf(copy, t), rowsOf(db, t), t);
  // app_kv har også tilstanden til kopien (skrevet etter manifestet): de andre radene er like
  assert.deepEqual(rowsOf(copy, 'app_kv'), rowsOf(db, 'app_kv').filter((x) => !x.includes('"k":"backup"')));
  assert.ok(man.indexes.some((i) => /zones_area/.test(i)), 'indeksene er med');
  // Hver del har størrelse og sjekksum, som kopien utenfor Cloudflare kontrollerer mot
  for (const p of man.parts) assert.ok(Number.isInteger(p.bytes) && /^[0-9a-f]{64}$/.test(p.sha256) && BACKUP.m.has(p.key));
});

test('kopien: én gang i døgnet, sonene bare en gang i uka, og ikke før kl. 02 UTC', async () => {
  const db = await seeded(), BACKUP = fakeR2(), env = { AIRSPACE_DB: db, BACKUP };
  assert.equal((await runBackup(env, T0 - 2 * 3600e3)).skipped, 'for tidlig');
  await runBackup(env, T0);
  assert.equal((await runBackup(env, T0 + 3600e3)).skipped, 'tatt i dag');
  await runBackup(env, T0 + DAY);
  const tue = JSON.parse(BACKUP.m.get('backup/2027-01-05/manifest.json').toString());
  assert.deepEqual(tue.tables, ['app_kv', 'notams'], 'sonene er tatt mandag');
  await runBackup(env, T0 + 7 * DAY);
  assert.deepEqual(JSON.parse(BACKUP.m.get('backup/2027-01-11/manifest.json').toString()).tables, ['app_kv', 'notams', 'zones']);
  // Uten bøtte skjer ingenting
  assert.equal((await runBackup({ AIRSPACE_DB: db }, T0)).skipped, 'ingen bøtte');
});

test('kopien: gamle kopier slettes, men den nyeste av sonene blir stående', async () => {
  const db = await seeded(), BACKUP = fakeR2();
  let st = null;
  const state = { get: async () => st, set: async (v) => { st = v; } };
  await backup({ db, bucket: BACKUP, tables: TABLES, state, now: T0 });
  // Bare de daglige tabellene etterpå (som om sonene ikke er tatt på nytt)
  for (let d = 1; d <= 40; d++) await backup({ db, bucket: BACKUP, tables: TABLES.filter((t) => t.every === 'daily'), state, now: T0 + d * DAY });
  const days = new Set([...BACKUP.m.keys()].map((k) => k.split('/')[1]));
  assert.ok(days.has('2027-01-04'), 'den eneste kopien av sonene');
  assert.ok(!days.has('2027-01-05') && days.has('2027-01-10'));
});

test('gjenopprettingen stopper når en del er endret, mangler eller har feil antall rader', async () => {
  const db = await seeded(), BACKUP = fakeR2();
  await runBackup({ AIRSPACE_DB: db, BACKUP }, T0);
  const man = JSON.parse(BACKUP.m.get('backup/2027-01-04/manifest.json').toString());
  const read = (k) => BACKUP.m.get(k) ?? null;
  const part = man.parts.find((p) => p.table === 'zones').key;
  assert.throws(() => buildRestore(man, (k) => (k === part ? Buffer.from('feil') : read(k))), /feil størrelse|stemmer ikke/);
  assert.throws(() => buildRestore(man, (k) => (k === part ? null : read(k))), /mangler/);
  assert.throws(() => buildRestore({ ...man, rows: { ...man.rows, zones: 5 } }, read), /manifestet sier/);
  assert.throws(() => buildRestore({ ...man, tables: ['x; DROP'] }, read), /ugyldig tabellnavn/);
  // Uten sonene: bare oppsettet og NOTAM
  assert.deepEqual(Object.keys(buildRestore(man, read, { skip: ['zones'] }).rows), ['app_kv', 'notams']);
});

test('kopien tas i kjøringen kl. :20, ikke i hentingen', async () => {
  const { backupDue } = await import('../../src/backup.js');
  assert.equal(backupDue(Date.parse('2027-01-01T02:20:00Z')), true);
  assert.equal(backupDue(Date.parse('2027-01-01T02:40:00Z')), false);
});
