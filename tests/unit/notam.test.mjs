import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeD1 } from '../support/d1.mjs';
import { ensureSchema, putKv, getKv } from '../../src/store.js';
import { notamConfig, probe, probeDue, summarize, notamsOf } from '../../src/notam.js';

const CFG = {
  use: 'test',
  test: { token: 'https://notam.example.invalid/auth/token', api: 'https://notam.example.invalid/api' },
  prod: { token: 'https://notam-prod.example.invalid/auth/token', api: 'https://notam-prod.example.invalid/api' },
  firs: ['XXAA', 'XXBB'], locations: ['XXCC'], points: [{ lat: 60, lon: 10, nm: 30 }],
};
const notam = (fir, loc, at, text = 'OPPDIKTET') => ({ type: 'Feature', properties: { coreNOTAMData: { notam: { affectedFir: fir, icaoLocation: loc, lastUpdated: at, text } } } });

function fetcher() {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url, init });
    const u = new URL(url);
    if (u.pathname.endsWith('/auth/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
    const loc = u.searchParams.get('location');
    if (loc === 'XXBB') return new Response('nei', { status: 500 });
    const data = loc === 'XXAA' ? [notam('XXAA', 'XXAA', '2026-12-26T10:00:00Z'), notam('XXAA', 'XXCC', '2026-12-26T12:00:00Z', 'TEST NOTAM')] : [notam('XXAA', 'XXCC', '2026-12-25T10:00:00Z')];
    return new Response(JSON.stringify({ status: 'Success', data: { geojson: data } }), { status: 200 });
  };
  f.calls = calls;
  return f;
}

test('oppsettet krever adresser og nøkkel for miljøet som brukes, og bytter miljø uten kode', () => {
  assert.throws(() => notamConfig(null, {}), /ikke satt opp/);
  assert.throws(() => notamConfig(CFG, {}), /nøkkelen for test mangler/);
  const t = notamConfig(CFG, { NOTAM_KEY_TEST: 'id:hemmelig' });
  assert.equal(t.api.host, 'notam.example.invalid');
  assert.equal(t.id, 'id');
  const p = notamConfig({ ...CFG, use: 'prod' }, { NOTAM_KEY_PROD: 'a:b', NOTAM_KEY_TEST: 'id:hemmelig' });
  assert.equal(p.api.host, 'notam-prod.example.invalid');
  assert.equal(p.secret, 'b');
});

test('målingen spør per region, sted og punkt, lagrer antall og hvor ferske de er, og tåler feil', async () => {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'notam', { ...CFG, probeNow: true });
  assert.equal(await probeDue(db, 1), true);
  const f = fetcher();
  const r = await probe({ AIRSPACE_DB: db, NOTAM_KEY_TEST: 'id:hemmelig' }, { now: 5, fetcher: f, wait: 0 });
  assert.equal(r.ok, true);
  assert.equal(f.calls[0].init.headers.Authorization, `Basic ${btoa('id:hemmelig')}`);
  assert.equal(f.calls[1].init.headers.Authorization, 'Bearer tok');
  assert.equal(f.calls[1].init.headers.nmsResponseFormat, 'GEOJSON');
  assert.ok(f.calls.every((c) => !c.url.includes('hemmelig')), 'nøkkelen står aldri i adressen');
  assert.deepEqual(r.asks.map((a) => [a.what, a.ok, a.n ?? null]), [['XXAA', true, 2], ['XXBB', false, null], ['XXCC', true, 1], ['60,10 30 NM', true, 1]]);
  assert.equal(r.asks[0].newest, Date.parse('2026-12-26T12:00:00Z'));
  assert.equal(r.asks[0].test, 1);
  assert.equal((await getKv(db, 'notam_probe')).value.asks.length, 4);
  assert.equal((await getKv(db, 'notam')).value.probeNow, false);
  assert.equal(await probeDue(db, 10), false, 'ikke igjen samme døgn');
});

test('feil nøkkel gir en lagret feil uten å kaste', async () => {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'notam', CFG);
  const r = await probe({ AIRSPACE_DB: db, NOTAM_KEY_TEST: 'id:feil' }, { fetcher: async () => new Response('nei', { status: 401 }), wait: 0 });
  assert.deepEqual([r.ok, r.error], [false, 'tilgangen svarte 401']);
});

test('sammendraget teller regioner og steder', () => {
  const s = summarize(notamsOf({ data: { geojson: [notam('XXAA', 'XXCC', '2026-01-01T00:00:00Z'), notam('XXBB', 'XXDD', 'x')] } }));
  assert.deepEqual(s.firs, { XXAA: 1, XXBB: 1 });
  assert.equal(s.locations, 2);
});
