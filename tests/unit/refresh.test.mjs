import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeD1 } from '../support/d1.mjs';
import { items, page, control, SOURCE, CONTROL, fakeFetch } from '../support/data.mjs';
import { ensureSchema, putKv, getKv, current } from '../../src/store.js';
import { refresh } from '../../src/refresh.js';
import * as api from '../../src/api.js';

async function setup(extra = {}) {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'source', SOURCE);
  if (extra.control) await putKv(db, 'control', CONTROL);
  return { AIRSPACE_DB: db, SOURCE_KEY: 'hemmelig' };
}
const routes = (list = items) => ({ 'https://source.example.invalid/api/zones': page(list), 'https://control.example.invalid/zones.geojson': control });

test('henter, lagrer og svarer på oppslag', async () => {
  const env = await setup();
  const f = fakeFetch(routes());
  const r = await refresh(env, { now: 1000, fetcher: f });
  assert.equal(r.ok, true);
  assert.deepEqual(r.countries.NO, { ok: true, n: 3, skipped: 2 });
  assert.equal(f.calls[0].headers['x-key'], 'hemmelig', 'nøkkelen i headeren fra oppsettet');
  assert.ok(!f.calls[0].url.includes('hemmelig'));
  assert.match(f.calls[0].url, /country=NO/);

  const z = await api.zones(env.AIRSPACE_DB, { bbox: [15.5, 67.5, 16.5, 68.5] });
  assert.equal(z.ok, true);
  assert.equal(z.zones.length, 3);
  assert.equal(z.at, 1000);
  assert.equal(z.credit.label, 'Kilden');
  assert.match(z.notice, /AIP og NOTAM/);

  const low = await api.zones(env.AIRSPACE_DB, { bbox: [15.5, 67.5, 16.5, 68.5], maxLo: 1000 });
  assert.equal(low.zones.length, 2, 'TMA-en starter over 1000 m');

  const a = await api.at(env.AIRSPACE_DB, { lat: 68.3, lon: 16.3 });
  assert.equal(a.ceiling.name, 'Testby TMA');
  assert.equal(a.zones[0].poly, undefined, 'punktoppslaget har ikke omriss');
});

test('ugyldig område gir feil uten å kaste', async () => {
  const env = await setup();
  assert.deepEqual(await api.zones(env.AIRSPACE_DB, { bbox: [0, 0, 20, 1] }), { ok: false, error: 'bbox kan være høyst 8 grader hver vei' });
  assert.equal((await api.zones(env.AIRSPACE_DB, { bbox: 'x' })).ok, false);
  assert.equal((await api.at(env.AIRSPACE_DB, { lat: 'a', lon: 1 })).ok, false);
});

test('fersk henting hentes ikke på nytt, gammel gjør', async () => {
  const env = await setup();
  const f = fakeFetch(routes());
  await refresh(env, { now: 1000, fetcher: f });
  assert.equal((await refresh(env, { now: 2000, fetcher: f })).fresh, true);
  const r = await refresh(env, { now: 1000 + 21 * 3600e3, fetcher: f });
  assert.equal(r.countries.NO.ok, true);
  assert.equal((await current(env.AIRSPACE_DB)).NO.gen, 2);
  const { results } = await env.AIRSPACE_DB.prepare('SELECT DISTINCT gen FROM zones').all();
  assert.deepEqual(results.map((x) => x.gen), [2], 'den gamle generasjonen er slettet');
});

test('feil hos kilden eller mye færre soner rører ikke det som er lagret', async () => {
  const env = await setup();
  await refresh(env, { now: 1000, fetcher: fakeFetch(routes()) });
  const later = 1000 + 21 * 3600e3;
  const bad = await refresh(env, { now: later, fetcher: fakeFetch({ 'https://source.example.invalid/api/zones': new Response('x', { status: 503 }) }) });
  assert.deepEqual(bad.countries.NO, { ok: false, error: 'kilden svarte 503' });
  assert.equal((await refresh(env, { now: later + 3600e3, fetcher: fakeFetch(routes()) })).fresh, true, 'landet prøves ikke igjen med en gang');
  const few = await refresh(env, { now: later + 7 * 3600e3, fetcher: fakeFetch(routes(items.slice(0, 1))) });
  assert.equal(few.countries.NO.ok, false);
  assert.equal((await current(env.AIRSPACE_DB)).NO.n, 3);
  assert.equal((await api.zones(env.AIRSPACE_DB, { bbox: [15.5, 67.5, 16.5, 68.5] })).zones.length, 3);
});

test('uten nøkkel eller oppsett hentes ingenting', async () => {
  const env = await setup();
  assert.equal((await refresh({ ...env, SOURCE_KEY: '' }, { fetcher: fakeFetch(routes()) })).error, 'nøkkelen mangler');
  const db = (await setup()).AIRSPACE_DB;
  await db.prepare("DELETE FROM app_kv WHERE k = 'source'").run();
  assert.equal((await refresh({ AIRSPACE_DB: db, SOURCE_KEY: 'x' }, { fetcher: fakeFetch(routes()) })).error, 'kilden er ikke satt opp');
});

test('flere sider hentes', async () => {
  const env = await setup();
  const f = fakeFetch({ 'https://source.example.invalid/api/zones': (u) => (u.searchParams.get('page') === '1' ? page(items.slice(0, 2), 1, 2) : page(items.slice(2), 2, 2)) });
  const r = await refresh(env, { now: 1, fetcher: f });
  assert.equal(r.countries.NO.n, 3);
  assert.equal(f.calls.length, 2);
});

test('kontrollen merker soner der kildene er uenige, og finner soner som mangler', async () => {
  const env = await setup({ control: true });
  await refresh(env, { now: 1, fetcher: fakeFetch(routes()) });
  const check = (await getKv(env.AIRSPACE_DB, 'check')).value.NO;
  assert.equal(check.compared, 3);
  assert.equal(check.agree, 2);
  assert.deepEqual(check.differs, [{ name: 'Testby TMA', about: 'cls', ours: 'D', other: 'C' }]);
  assert.deepEqual(check.onlyControl, ['Bare her TIZ']);
  const z = (await api.zones(env.AIRSPACE_DB, { bbox: [15.5, 67.5, 16.5, 68.5] })).zones.find((x) => x.id === 'a2');
  assert.deepEqual(z.check, { about: 'cls', other: 'C' });
  const info = await api.info(env.AIRSPACE_DB);
  assert.equal(info.countries.NO.n, 3);
  assert.equal(info.last.ok, true);
});

test('feil i kontrollkilden stopper ikke hentingen', async () => {
  const env = await setup({ control: true });
  const r = await refresh(env, { now: 1, fetcher: fakeFetch({ 'https://source.example.invalid/api/zones': page(items) }) });
  assert.equal(r.countries.NO.ok, true);
  assert.equal(r.control.ok, false);
});

test('flere land: de første oftest, resten sjeldnere, og aldri flere sider enn grensen per kjøring', async () => {
  const env = await setup();
  await putKv(env.AIRSPACE_DB, 'source', { ...SOURCE, more: ['SE', 'FI', 'DK'], pagesPerRun: 2 });
  const f = fakeFetch(routes());
  const r1 = await refresh(env, { now: 1000, fetcher: f });
  assert.deepEqual(Object.keys(r1.countries), ['NO', 'SE']);
  assert.equal(r1.left, 2);
  const r2 = await refresh(env, { now: 2000, fetcher: f });
  assert.deepEqual(Object.keys(r2.countries).sort(), ['DK', 'FI']);
  assert.equal((await refresh(env, { now: 3000, fetcher: f })).fresh, true);
  const day = 1000 + 21 * 3600e3;
  assert.deepEqual(Object.keys((await refresh(env, { now: day, fetcher: f })).countries), ['NO'], 'bare det første landet etter et døgn');
  const z = await api.zones(env.AIRSPACE_DB, { bbox: [15.5, 67.5, 16.5, 68.5] });
  assert.equal(z.zones.length, 12, 'testkilden gir de samme 3 sonene i hvert av de 4 landene, og bare generasjonen som gjelder');
});

test('"*" er alle land, og land uten soner lagres som tomme', async () => {
  const env = await setup();
  await putKv(env.AIRSPACE_DB, 'source', { ...SOURCE, more: '*', pagesPerRun: 3 });
  const r = await refresh(env, { now: 1000, fetcher: fakeFetch({ 'https://source.example.invalid/api/zones': page([]) }) });
  assert.equal(Object.keys(r.countries).length, 3);
  assert.ok(r.left > 200);
  assert.equal((await current(env.AIRSPACE_DB)).NO.n, 0);
});

test('med addMissing tas soner som bare finnes i kontrollkilden med som ubekreftede, med krediteringen', async () => {
  const env = await setup();
  await putKv(env.AIRSPACE_DB, 'control', { ...CONTROL, addMissing: true, credit: { label: 'Kontrollen', href: 'https://control.example.invalid/' } });
  await refresh(env, { now: 1, fetcher: fakeFetch(routes()) });
  assert.equal((await getKv(env.AIRSPACE_DB, 'check')).value.NO.added, 1);
  const r = await api.zones(env.AIRSPACE_DB, { bbox: [17.5, 68.5, 18.5, 69.5] });
  assert.equal(r.zones.length, 1);
  const z = r.zones[0];
  assert.equal(z.name, 'Bare her TIZ');
  assert.equal(z.type, 'TIZ');
  assert.equal(z.unconfirmed, true);
  assert.deepEqual(z.check, { about: 'only' });
  assert.match(z.id, /^x-/);
  assert.equal(r.controlCredit.label, 'Kontrollen');
  const plain = await api.zones(env.AIRSPACE_DB, { bbox: [15.5, 67.5, 16.5, 68.5] });
  assert.equal(plain.controlCredit, null, 'ingen kreditering for kontrollen uten soner derfra');
});

test('uten addMissing tas ingen soner fra kontrollkilden med', async () => {
  const env = await setup({ control: true });
  await refresh(env, { now: 1, fetcher: fakeFetch(routes()) });
  assert.equal((await api.zones(env.AIRSPACE_DB, { bbox: [17.5, 68.5, 18.5, 69.5] })).zones.length, 0);
});
