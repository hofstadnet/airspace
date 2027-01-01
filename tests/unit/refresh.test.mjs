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

test('dekningen: ingenting hentet, full uten treff, utenfor alle land, gammel og avkortet', async () => {
  const env = await setup();
  const empty = await api.zones(env.AIRSPACE_DB, { bbox: [15.5, 67.5, 16.5, 68.5] });
  assert.deepEqual([empty.coverage, empty.zones.length], ['none', 0], 'før første henting');
  await refresh(env, { now: Date.now(), fetcher: fakeFetch(routes()) });
  const none = await api.zones(env.AIRSPACE_DB, { bbox: [16.3, 68.3, 16.35, 68.35], maxLo: -1 });
  assert.equal(none.zones.length, 0);
  assert.equal(none.coverage, 'full', 'inne i det hentede landet, uten soner');
  assert.equal((await api.zones(env.AIRSPACE_DB, { bbox: [100, 10, 101, 11] })).coverage, 'unknown');
  const cur = (await getKv(env.AIRSPACE_DB, 'current')).value;
  cur.NO.at = Date.now() - 90 * 864e5;
  await putKv(env.AIRSPACE_DB, 'current', cur);
  const old = await api.zones(env.AIRSPACE_DB, { bbox: [15.5, 67.5, 16.5, 68.5] });
  assert.deepEqual([old.coverage, old.old], ['partial', true]);
  const pt = await api.at(env.AIRSPACE_DB, { lat: 68.07, lon: 16.07 });
  assert.equal(pt.coverage, 'partial');
});

test('avkortet svar sies fra om, og bare gjeldende generasjon teller før grensen', async () => {
  const { zonesIn, replaceCountry } = await import('../../src/store.js');
  const env = await setup();
  const db = env.AIRSPACE_DB;
  const z = (id, lo) => ({ id, country: 'NO', lo, bb: [16, 68, 16.1, 68.1], poly: [[16, 68], [16.1, 68], [16.1, 68.1]] });
  await replaceCountry(db, 'NO', [z('a', 10), z('b', 20), z('c', 30)], 1);
  // En gammel generasjon med lavere grenser som ikke er slettet, skal ikke fortrenge den gjeldende
  await db.prepare("INSERT INTO zones (country, gen, id, x0, y0, x1, y1, lo, data) VALUES ('NO', 99, 'gammel', 16, 68, 16.1, 68.1, 0, '{}')").run();
  const two = await zonesIn(db, [15, 67, 17, 69], { limit: 2 });
  assert.deepEqual(two.map((x) => x.id), ['a', 'b']);
  assert.equal(two.truncated, true);
  const all = await zonesIn(db, [15, 67, 17, 69], { limit: 3 });
  assert.equal(all.truncated, false);
});

test('et land med flere sider enn det er igjen av budsjettet, hentes helt ved neste kjøring', async () => {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'source', { ...SOURCE, countries: ['NO', 'SE'], pagesPerRun: 2 });
  const env = { AIRSPACE_DB: db, SOURCE_KEY: 'k' };
  const f = fakeFetch({ 'https://source.example.invalid/api/zones': (u) => (u.searchParams.get('country') === 'SE' ? page(items.slice(Number(u.searchParams.get('page')) - 1, Number(u.searchParams.get('page'))), Number(u.searchParams.get('page')), 2) : page(items)) });
  const r = await refresh(env, { now: 1, fetcher: f });
  assert.equal(r.countries.NO.ok, true);
  assert.equal(r.countries.SE, undefined, 'Sverige er ikke hentet halvt');
  assert.equal(r.left, 1);
  assert.equal(f.calls.length, 2, 'én side for Norge og første side for Sverige');
  const r2 = await refresh(env, { now: 2, fetcher: f });
  assert.equal(r2.countries.SE.ok, true);
});

test('en tom side før den siste, eller et antall sider som endrer seg, gir ingen ny generasjon', async () => {
  for (const ctrl of [false, true]) {
    const env = await setup({ control: ctrl });
    await refresh(env, { now: 1000, fetcher: fakeFetch(routes()) });
    const later = 1000 + 21 * 3600e3;
    const pages = (list) => (u) => { const p = Number(u.searchParams.get('page')); return list[p - 1]; };
    const empty = await refresh(env, { now: later, fetcher: fakeFetch({ ...routes(), 'https://source.example.invalid/api/zones': pages([page(items.slice(0, 3), 1, 3), page([], 2, 3), page(items.slice(3), 3, 3)]) }) });
    assert.deepEqual(empty.countries.NO, { ok: false, error: 'side 2 av 3 er tom' }, ctrl ? 'med kontroll' : 'uten kontroll');
    const moved = await refresh(env, { now: later + 7 * 3600e3, fetcher: fakeFetch({ ...routes(), 'https://source.example.invalid/api/zones': pages([page(items.slice(0, 3), 1, 3), page(items.slice(3), 2, 2)]) }) });
    assert.deepEqual(moved.countries.NO, { ok: false, error: 'antall sider endret seg (3 → 2)' });
    assert.equal((await current(env.AIRSPACE_DB)).NO.gen, 1);
    assert.equal((await api.zones(env.AIRSPACE_DB, { bbox: [15.5, 67.5, 16.5, 68.5] })).zones.length, 3);
  }
});

test('svarer ikke kontrollkilden, beholdes forrige utgave med sonene bare den har, i opptil tre døgn', async () => {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'source', SOURCE);
  await putKv(db, 'control', { ...CONTROL, addMissing: true });
  const env = { AIRSPACE_DB: db, SOURCE_KEY: 'k' };
  await refresh(env, { now: 1000, fetcher: fakeFetch(routes()) });
  const n0 = (await current(db)).NO.n;
  const down = { ...routes(), 'https://control.example.invalid/zones.geojson': new Response('x', { status: 503 }) };
  const later = 1000 + 21 * 3600e3;
  const r = await refresh(env, { now: later, fetcher: fakeFetch(down) });
  assert.deepEqual(r.countries.NO, { ok: false, error: 'kontrollkilden svarte ikke, forrige utgave beholdes' });
  assert.equal((await current(db)).NO.n, n0);
  // Etter tre døgn hentes landet uten kontrollen
  const r2 = await refresh(env, { now: 1000 + 3.1 * 864e5, fetcher: fakeFetch({ ...down, 'https://control.example.invalid/zones.geojson': new Response('x', { status: 503 }) }) });
  assert.equal(r2.countries.NO.ok, true);
});

test('samme side flere ganger eller feil siderekkefølge gir ingen ny generasjon, med og uten kontroll', async () => {
  for (const ctrl of [false, true]) {
    const env = await setup({ control: ctrl });
    await refresh(env, { now: 1000, fetcher: fakeFetch(routes()) });
    const later = 1000 + 21 * 3600e3;
    // Kilden svarer med første side uansett hvilken side som er bedt om (med riktig sidetall i svaret)
    const same = await refresh(env, { now: later, fetcher: fakeFetch({ ...routes(), 'https://source.example.invalid/api/zones': () => ({ ...page(items.slice(0, 3), 1, 3), page: undefined }) }) });
    assert.deepEqual(same.countries.NO, { ok: false, error: 'samme sone på flere sider' }, ctrl ? 'med kontroll' : 'uten kontroll');
    // Kilden sier selv at den sendte side 1 da side 2 ble bedt om
    const wrong = await refresh(env, { now: later + 7 * 3600e3, fetcher: fakeFetch({ ...routes(), 'https://source.example.invalid/api/zones': () => page(items.slice(0, 3), 1, 3) }) });
    assert.deepEqual(wrong.countries.NO, { ok: false, error: 'fikk side 1 for side 2' });
    assert.equal((await current(env.AIRSPACE_DB)).NO.gen, 1);
  }
});

test('lagringen tar ikke i bruk en generasjon der like id-er ga færre rader enn skrevet', async () => {
  const { beginCountry } = await import('../../src/store.js');
  const db = fakeD1();
  await ensureSchema(db);
  const w = await beginCountry(db, 'NO');
  const z = { id: 'a', bb: [1, 1, 2, 2], lo: 0 };
  await w.add([z, z]);
  await assert.rejects(w.commit(1), /1 like soner/);
  assert.equal((await current(db)).NO, undefined);
});

test('et forsøk som stopper underveis, venter lenger og prøves med mindre sider', async () => {
  const env = await setup();
  const db = env.AIRSPACE_DB;
  // Kjøringen dør midt i hentingen (for lite minne): det som står i failed da, er det som blir stående
  let during = null;
  const dies = async () => { during = (await getKv(db, 'failed')).value; throw new Error('drept'); };
  await refresh(env, { now: 1000, fetcher: dies });
  await putKv(db, 'failed', during);
  assert.equal(during.NO.error, 'avbrutt');
  assert.equal(during.NO.tries, 1);
  assert.equal((await refresh(env, { now: 1000 + 3600e3, fetcher: fakeFetch(routes()) })).fresh, true, 'ikke med en gang');

  await refresh(env, { now: 1000 + 6.1 * 3600e3, fetcher: dies });
  await putKv(db, 'failed', during);
  assert.equal(during.NO.tries, 2);
  assert.equal((await refresh(env, { now: 1000 + 13 * 3600e3, fetcher: fakeFetch(routes()) })).fresh, true, 'andre gang venter den 12 timer');

  const f = fakeFetch(routes());
  const r = await refresh(env, { now: 1000 + 19 * 3600e3, fetcher: f });
  assert.equal(r.countries.NO.ok, true);
  const limit = Number(new URL(f.calls[0].url).searchParams.get('limit'));
  assert.ok(limit < 1000 && limit >= 50, `mindre sider (${limit})`);
  assert.deepEqual((await getKv(db, 'failed')).value, {});
  assert.equal((await getKv(db, 'page_size')).value.NO, limit, 'sidestørrelsen som virket, huskes');
});

test('en kjøring uten noe å hente, noteres som siste kjøring', async () => {
  const env = await setup();
  const f = fakeFetch(routes());
  await refresh(env, { now: 1000, fetcher: f });
  await refresh(env, { now: 5000, fetcher: f });
  const last = (await getKv(env.AIRSPACE_DB, 'last')).value;
  assert.equal(last.at, 5000);
  assert.equal(last.ok, true);
  assert.equal(last.fresh, true);
});
