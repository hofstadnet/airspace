// Sammendraget til den felles statussiden: feltene i kontrakten, tilstandene og at det aldri stopper hentingen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fakeD1 } from '../support/d1.mjs';
import { items, page, SOURCE, fakeFetch } from '../support/data.mjs';
import { ensureSchema, putKv } from '../../src/store.js';
import { refresh } from '../../src/refresh.js';
import { snapshot, report, nextRun } from '../../src/status.js';

const schema = JSON.parse(readFileSync(new URL('../../contracts/status/v1.json', import.meta.url)));
const H = 3600e3;

async function env() {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'source', { ...SOURCE, more: ['SE'] });
  return { AIRSPACE_DB: db, SOURCE_KEY: 'k' };
}
const ok = fakeFetch({ 'https://source.example.invalid/api/zones': page(items) });

test('aldri kjørt, så ok, så gammel', async () => {
  const e = await env();
  assert.equal((await snapshot(e, 1000)).jobs.airspace, 'never');
  await refresh(e, { now: 1000, fetcher: ok });
  const s = await snapshot(e, 2000);
  for (const k of schema.required) assert.ok(k in s, k);
  assert.equal(s.service, 'airspace');
  assert.equal(s.state, 'ok');
  assert.deepEqual(s.sources, { total: 2, fresh: 2 });
  assert.equal(s.size.rows, 6);
  const d = s.detail.jobs[0];
  assert.equal(d.id, 'airspace');
  assert.equal(d.n, 2);
  assert.equal(d.error, null);
  assert.equal(d.last_at, new Date(1000).toISOString());
  const old = await snapshot(e, 1000 + 30 * H);
  assert.equal(old.jobs.airspace, 'late');
  assert.equal(old.state, 'degraded');
});

test('feil hos kilden gir failed med antall, aldri hvilket land', async () => {
  const e = await env();
  await refresh(e, { now: 1000, fetcher: ok });
  await refresh(e, { now: 1000 + 21 * H, fetcher: fakeFetch({}) });
  const s = await snapshot(e, 1000 + 21 * H);
  assert.equal(s.jobs.airspace, 'failed');
  assert.equal(s.detail.jobs[0].error, '1 land feilet');
  assert.ok(!JSON.stringify(s).includes('"NO"'));
});

test('neste kjøring er neste :40', () => {
  assert.equal(nextRun(Date.UTC(2026, 11, 26, 15, 10)), '2026-12-26T15:40:00.000Z');
  assert.equal(nextRun(Date.UTC(2026, 11, 26, 15, 40)), '2026-12-26T16:40:00.000Z');
});

test('report sender over bindingen og kaster aldri', async () => {
  const e = await env();
  assert.deepEqual(await report(e), { skipped: 'ingen binding' });
  let got;
  assert.equal((await report({ ...e, STATUS: { report: async (s) => { got = s; return { ok: true }; } } })).ok, true);
  assert.deepEqual(await report({ ...e, STATUS: { report: async () => ({ ok: false, error: 'kontrakt' }) } }), { ok: false, error: 'avvist: kontrakt' });
  assert.deepEqual(await report({ ...e, STATUS: { report: async () => undefined } }), { ok: false, error: 'ingen kvittering' });
  assert.equal(got.schema, 'hofstadnet-status/1');
  assert.equal((await report({ ...e, STATUS: { report: async () => { throw new Error('nede'); } } })).ok, false);
});

test('samlet tilstand: NOTAM som vises og AIP teller med (Codex F04)', async () => {
  const { overall } = await import('../../src/status.js');
  assert.equal(overall({ job: 'ok', zones: true }), 'ok');
  assert.equal(overall({ job: 'late', zones: true }), 'degraded');
  assert.equal(overall({ job: 'never', zones: false }), 'down');
  assert.equal(overall({ job: 'ok', zones: true, notam: 'late', notamShown: true }), 'degraded');
  assert.equal(overall({ job: 'ok', zones: true, notam: 'failed', notamShown: true }), 'degraded');
  assert.equal(overall({ job: 'ok', zones: true, notam: 'never', notamShown: true }), 'degraded');
  // Hentes, men vises ikke for sidene: teller ikke
  assert.equal(overall({ job: 'ok', zones: true, notam: 'late', notamShown: false }), 'ok');
  assert.equal(overall({ job: 'ok', zones: true, notam: 'ok', notamShown: true, aip: 'late' }), 'degraded');
  assert.equal(overall({ job: 'ok', zones: true, notam: 'ok', notamShown: true, aip: 'ok' }), 'ok');
});

test('gammelt NOTAM gjør samlet tilstand degraded i rapporten', async () => {
  const e = await env();
  await refresh(e, { now: 1000, fetcher: ok });
  await putKv(e.AIRSPACE_DB, 'notam', { sync: true, show: true });
  await putKv(e.AIRSPACE_DB, 'notam_state', { syncAt: 1000, deltaAt: 1000, use: 'prod' });
  await putKv(e.AIRSPACE_DB, 'notam_last', { ok: true, at: 1000 });
  const fresh = await snapshot(e, 1000 + 10 * 60e3);
  assert.equal(fresh.jobs.notam, 'ok');
  assert.equal(fresh.state, 'ok');
  const old = await snapshot(e, 1000 + 45 * 60e3);
  assert.equal(old.jobs.airspace, 'ok');
  assert.equal(old.jobs.notam, 'late');
  assert.equal(old.state, 'degraded');
  assert.equal(old.ok, false);
  // Bare prøve (vises ikke): sonene avgjør
  await putKv(e.AIRSPACE_DB, 'notam', { sync: true, show: false });
  assert.equal((await snapshot(e, 1000 + 45 * 60e3)).state, 'ok');
});
