import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { fakeD1 } from '../support/d1.mjs';
import { ensureSchema, putKv, getKv } from '../../src/store.js';
import { sync, notams, scanArrayObjects, fromFeature, wanted, textArea } from '../../src/notams.js';

const API = 'https://notam.example.invalid/api';
const CFG = { use: 'prod', sync: true, show: true, credit: { label: 'Prøvekilden', href: 'https://kilde.example.invalid/' }, notice: 'Prøvemerknad.', prod: { token: 'https://notam.example.invalid/auth/token', api: API }, test: { token: 'https://notam.example.invalid/auth/token', api: API }, prefixes: ['XX'] };
const H = 3600e3, NOW = Date.UTC(2026, 11, 26, 12);
const iso = (t) => new Date(t).toISOString();
const feat = (id, loc, extra = {}, fir = loc.slice(0, 2) + 'AA') => ({ type: 'Feature', properties: { coreNOTAMData: { notam: { id, number: '01/001', affectedFir: fir, icaoLocation: loc, effectiveStart: iso(NOW - H), effectiveEnd: iso(NOW + 24 * H), lastUpdated: iso(NOW - H), text: 'OPPDIKTET {} "[x]"', ...extra }, notamTranslation: [{ type: 'ICAO', formattedText: 'A) ' + loc }] } }, geometry: { type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [10, 60] }] } });
const FILE = { type: 'FeatureCollection', features: [feat('n1', 'XXAA'), feat('n2', 'XXBB'), feat('n3', 'YYCC'), feat('n4', 'XXDD', { effectiveEnd: iso(NOW - 2 * H) }), feat('n7', 'XXAA', { text: 'CHECKLIST\nYEAR=2026 0001', selectionCode: 'QKKKK' })] };

function fetcher({ gz = true, delta = [], rel = false, file = FILE } = {}) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith('/auth/token')) return Response.json({ access_token: 't' });
    if (u.pathname.endsWith('/v1/notams') && u.searchParams.get('classification')) {
      assert.equal(u.searchParams.get('allowRedirect'), 'false');
      return Response.json({ status: 'Success', data: { url: rel === 'root' ? '/api/v1/content/abc' : rel ? '/v1/content/abc' : 'https://files.example.invalid/il.gz' } });
    }
    if (u.pathname === '/api/v1/content/abc') { assert.equal(init.headers.Authorization, 'Bearer t'); return new Response(gzipSync(JSON.stringify(FILE))); }
    if (u.host === 'files.example.invalid') return new Response(gz ? gzipSync(JSON.stringify(file)) : JSON.stringify(file));
    if (u.searchParams.get('lastUpdatedDate')) return Response.json({ status: 'Success', data: { geojson: delta } });
    return new Response('nei', { status: 404 });
  };
  f.calls = calls;
  return f;
}
async function setup(cfg = CFG) {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'notam', cfg);
  return { AIRSPACE_DB: db, NOTAM_KEY_PROD: 'id:s', NOTAM_KEY_TEST: 'id:s' };
}

test('lesingen finner objektene i lista, også med klammer og anførselstegn i tekst og over flere biter', async () => {
  const s = JSON.stringify(FILE);
  const chunks = [s.slice(0, 37), s.slice(37, 300), s.slice(300)].map((x) => new TextEncoder().encode(x));
  const stream = new ReadableStream({ start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); } });
  const got = [];
  await scanArrayObjects(stream, (o) => got.push(JSON.parse(o).properties.coreNOTAMData.notam.id));
  assert.deepEqual(got, ['n1', 'n2', 'n3', 'n4', 'n7']);
});

test('en NOTAM gjøres om, og bare landene i oppsettet tas med', () => {
  const x = fromFeature(feat('n1', 'XXAA'));
  assert.equal(x.loc, 'XXAA');
  assert.deepEqual(x.bb, [10, 60, 10, 60]);
  assert.equal(x.icao, 'A) XXAA');
  assert.equal(wanted(x, ['XX']), true);
  assert.equal(wanted(fromFeature(feat('n3', 'YYCC')), ['XX']), false);
  assert.equal(fromFeature(feat('p', 'XXAA', { effectiveEnd: 'PERM' })).ends, null);
});

test('full henting fra en pakket fil, så endringer med overlapp, og utløpte og kansellerte tas ikke med', async () => {
  const env = await setup();
  const f = fetcher();
  const r = await sync(env, { now: NOW, fetcher: f });
  assert.deepEqual([r.ok, r.kind, r.n, r.seen], [true, 'full', 4, 5]);
  let q = await notams(env.AIRSPACE_DB, { locations: ['XXAA', 'XXBB', 'XXDD'], now: NOW });
  assert.equal(q.available, true);
  assert.deepEqual(q.notams.map((x) => x.id).sort(), ['n1', 'n2'], 'n4 er utløpt, og sjekklista n7 vises ikke');
  assert.equal(q.stale, false);
  assert.deepEqual([q.credit, q.notice], [{ label: 'Prøvekilden', href: 'https://kilde.example.invalid/' }, 'Prøvemerknad.']);

  const g = fetcher({ delta: [feat('n5', 'XXEE'), feat('n2', 'XXBB', { cancelationDate: iso(NOW) }), feat('n6', 'YYZZ')] });
  const d = await sync(env, { now: NOW + 5 * 60e3, fetcher: g });
  assert.deepEqual([d.kind, d.changed, d.removed], ['delta', 1, 1]);
  const since = new URL(g.calls.find((u) => u.includes('lastUpdatedDate'))).searchParams.get('lastUpdatedDate');
  assert.equal(since, iso(NOW - H - 60e3).replace('.000Z', 'Z'), 'fra den nyeste endringen i fila, med ett minutts overlapp');
  q = await notams(env.AIRSPACE_DB, { locations: ['XXAA', 'XXBB', 'XXEE'], now: NOW + 5 * 60e3 });
  assert.deepEqual(q.notams.map((x) => x.id).sort(), ['n1', 'n5']);
  const box = await notams(env.AIRSPACE_DB, { bbox: [9, 59, 11, 61], now: NOW + 5 * 60e3 });
  assert.equal(box.notams.length, 2);
});

test('etter et døgn hentes alt på nytt', async () => {
  const env = await setup();
  await sync(env, { now: NOW, fetcher: fetcher({ gz: false }) });
  const f = fetcher({ rel: 'root' });
  const r = await sync(env, { now: NOW + 24.5 * H, fetcher: f });
  assert.equal(r.kind, 'full');
  assert.equal((await getKv(env.AIRSPACE_DB, 'notam_state')).value.gen, 2);
  const { results } = await env.AIRSPACE_DB.prepare('SELECT DISTINCT gen FROM notams').all();
  assert.deepEqual(results.map((x) => x.gen), [2]);
});

test('testdata, av og aldri hentet vises ikke, og gamle NOTAM sies fra om', async () => {
  const test = await setup({ ...CFG, use: 'test' });
  await sync(test, { now: NOW, fetcher: fetcher() });
  const t = await notams(test.AIRSPACE_DB, { locations: ['XXAA'], now: NOW });
  assert.deepEqual([t.available, t.reason, t.notams.length], [false, 'bare testdata', 0]);
  const off = await setup({ ...CFG, show: false });
  await sync(off, { now: NOW, fetcher: fetcher() });
  assert.equal((await notams(off.AIRSPACE_DB, { locations: ['XXAA'], now: NOW })).available, false);
  const never = await setup();
  const n = await notams(never.AIRSPACE_DB, { locations: ['XXAA'], now: NOW });
  assert.deepEqual([n.available, n.stale], [false, true]);
  const env = await setup();
  await sync(env, { now: NOW, fetcher: fetcher() });
  assert.equal((await notams(env.AIRSPACE_DB, { locations: ['XXAA'], now: NOW + 40 * 60e3 })).stale, true);
});

test('feil hos kilden lagres uten å kaste, og uten sync er hentingen av', async () => {
  const env = await setup();
  const r = await sync(env, { now: NOW, fetcher: async () => new Response('nei', { status: 401 }) });
  assert.deepEqual([r.ok, r.error], [false, 'tilgangen svarte 401']);
  assert.equal((await getKv(env.AIRSPACE_DB, 'notam_last')).value.ok, false);
  const off = await setup({ ...CFG, sync: false });
  assert.equal((await sync(off, { now: NOW, fetcher: fetcher() })).skipped, 'av');
});

test('en full henting som feiler, prøves ikke igjen før det har gått et døgn', async () => {
  const env = await setup();
  let calls = 0;
  const bad = async (url) => { const u = new URL(url); if (u.pathname.endsWith('/auth/token')) return Response.json({ access_token: 't' }); calls++; return new Response('nei', { status: 429 }); };
  assert.equal((await sync(env, { now: NOW, fetcher: bad })).ok, false);
  assert.equal(calls, 1);
  const r = await sync(env, { now: NOW + 5 * 60e3, fetcher: bad });
  assert.deepEqual([r.ok, r.error, calls], [false, 'venter på neste fulle henting', 1]);
  const ok = await sync(env, { now: NOW + 24.2 * H, fetcher: fetcher({ rel: true }) });
  assert.deepEqual([ok.ok, ok.kind], [true, 'full']);
});

// Codex F06: 100 kopier av samme id ble telt som 100 NOTAM, men lagret som én rad, og kunne erstatte en full generasjon
test('kontrollen av antallet gjelder unike lagrede NOTAM, ikke kopier i fila', async () => {
  const env = await setup();
  const many = { type: 'FeatureCollection', features: Array.from({ length: 100 }, (_, i) => feat(`u${i}`, 'XXAA')) };
  const first = await sync(env, { now: NOW, fetcher: fetcher({ file: many }) });
  assert.deepEqual([first.ok, first.n, first.dup], [true, 100, 0]);
  const copies = { type: 'FeatureCollection', features: Array.from({ length: 100 }, () => feat('u1', 'XXAA')) };
  const r = await sync(env, { now: NOW + 24.5 * H, fetcher: fetcher({ file: copies }) });
  assert.equal(r.ok, false);
  assert.match(r.error, /bare 1 NOTAM \(sist 100\)/);
  const st = (await getKv(env.AIRSPACE_DB, 'notam_state')).value;
  assert.deepEqual([st.gen, st.n], [1, 100], 'den forrige generasjonen gjelder fortsatt');
  const { results } = await env.AIRSPACE_DB.prepare('SELECT COUNT(*) AS n FROM notams WHERE gen = 1').all();
  assert.equal(results[0].n, 100);
});

test('qCircle leser sentrum og radius fra Q-linjen, og hopper over hele regionen', async () => {
  const { qCircle } = await import('../../src/notams.js');
  assert.deepEqual(qCircle('A1/26 NOTAMN\nQ) XXXX/QRDCA/IV/BO /W /000/120/6833N01635E005\nA) XXXX'), { lat: 68.55, lon: 16.5833, nm: 5 });
  assert.deepEqual(qCircle('Q) XXXX/QWULW/IV/BO /W /000/049/3330S07015W004'), { lat: -33.5, lon: -70.25, nm: 4 });
  assert.equal(qCircle('Q) XXXX/QKKKK/K/K/K/000/999/6000N01000E999'), null);
  assert.equal(qCircle('ingen Q-linje'), null);
});

test('textArea leser hjørnene i teksten, og bare et løp med minst tre punkter', () => {
  const t = 'CHANGE XXD901 PROVE LATERAL LIMITS TO READ 685116N 0181833E -\n685119N 0182158E - 684725N 0183122E - 684026N 0183208E - 684140N\n0180818E - 684916N 0181112E - (685116N 0181833E) AND UPPER LIMIT';
  const a = textArea(t);
  assert.equal(a.length, 6);
  assert.deepEqual(a[0], [18.30917, 68.85444]);
  assert.equal(textArea('CIRCLE RADIUS 2NM CENTRE 6845N01822E'), null);
  assert.equal(textArea('PSN 6845N01822E AND 6846N01823E'), null);
  assert.equal(textArea(''), null);
});

test('kanselleringer og meldinger uten ICAO-tekst vises ikke, og EST i C) gir anslått slutt', async () => {
  const env = await setup();
  const file = { type: 'FeatureCollection', features: [
    feat('m1', 'XXAA', {}),
    feat('m2', 'XXAA', { type: 'C' }),
    { ...feat('m3', 'XXAA'), properties: { coreNOTAMData: { notam: { id: 'm3', icaoLocation: 'XXAA', affectedFir: 'XXAA', effectiveStart: iso(NOW - H), effectiveEnd: iso(NOW + H), lastUpdated: iso(NOW - H), text: 'RAPPORT OM RULLEBANEN' }, notamTranslation: [] } } },
    { ...feat('m4', 'XXAA'), properties: { coreNOTAMData: { notam: { id: 'm4', icaoLocation: 'XXAA', affectedFir: 'XXAA', effectiveStart: iso(NOW - H), effectiveEnd: iso(NOW + H), lastUpdated: iso(NOW - H), text: 'OPPDIKTET' }, notamTranslation: [{ type: 'ICAO', formattedText: 'A0001/26 NOTAMN\nA) XXAA B) 2612261100 C) 2612261300EST\nE) OPPDIKTET' }] } } },
  ] };
  const f = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/auth/token')) return Response.json({ access_token: 't' });
    if (u.searchParams.get('classification')) return Response.json({ status: 'Success', data: { url: 'https://files.example.invalid/il.gz' } });
    if (u.host === 'files.example.invalid') return new Response(gzipSync(JSON.stringify(file)));
    return new Response('nei', { status: 404 });
  };
  await sync(env, { now: NOW, fetcher: f });
  const q = await notams(env.AIRSPACE_DB, { locations: ['XXAA'], now: NOW });
  assert.deepEqual(q.notams.map((x) => x.id).sort(), ['m1', 'm4']);
  assert.equal(q.notams.find((x) => x.id === 'm4').estimated, true);
  assert.equal(q.notams.find((x) => x.id === 'm1').estimated, false);
});

test('et ugyldig svar på endringene flytter ikke markøren, og neste kall henter fra samme sted', async () => {
  const env = await setup();
  await sync(env, { now: NOW, fetcher: fetcher() });
  const before = (await getKv(env.AIRSPACE_DB, 'notam_state')).value;
  for (const bad of [new Response('<html>oi</html>', { status: 200 }), Response.json({ status: 'Success', data: {} })]) {
    const f = async (url) => (new URL(url).pathname.endsWith('/auth/token') ? Response.json({ access_token: 't' }) : bad.clone());
    const r = await sync(env, { now: NOW + 5 * 60e3, fetcher: f });
    assert.deepEqual([r.ok, r.error], [false, 'endringene hadde ugyldig svar']);
    const st = (await getKv(env.AIRSPACE_DB, 'notam_state')).value;
    assert.deepEqual([st.deltaAt, st.syncAt], [before.deltaAt, before.syncAt]);
  }
  const g = fetcher();
  await sync(env, { now: NOW + 10 * 60e3, fetcher: g });
  const since = new URL(g.calls.find((u) => u.includes('lastUpdatedDate'))).searchParams.get('lastUpdatedDate');
  assert.equal(since, iso(before.deltaAt - 60e3).replace('.000Z', 'Z'));
});

test('en avkortet fil ved full henting beholder hele forrige generasjon', async () => {
  const env = await setup();
  await sync(env, { now: NOW, fetcher: fetcher() });
  const s = JSON.stringify(FILE);
  const cut = s.slice(0, s.indexOf('"n2"') + 20);
  const f = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/auth/token')) return Response.json({ access_token: 't' });
    if (u.searchParams.get('classification')) return Response.json({ data: { url: 'https://files.example.invalid/il.gz' } });
    return new Response(gzipSync(cut));
  };
  const r = await sync(env, { now: NOW + 24.5 * H, fetcher: f });
  assert.deepEqual([r.ok, r.error], [false, 'fila er avkortet']);
  const st = (await getKv(env.AIRSPACE_DB, 'notam_state')).value;
  assert.deepEqual([st.gen, st.n], [1, 4]);
  const { results } = await env.AIRSPACE_DB.prepare('SELECT gen, count(*) AS n FROM notams GROUP BY gen').all();
  assert.deepEqual(results.map((x) => [x.gen, x.n]), [[1, 4]], 'ingen rester av den halve generasjonen');
  await assert.rejects(scanArrayObjects(new Response('').body, () => {}), /avkortet/);
});

test('mye færre NOTAM enn sist tas først i bruk når neste fulle henting gir det samme', async () => {
  const env = await setup();
  const many = { type: 'FeatureCollection', features: Array.from({ length: 60 }, (_, i) => feat(`m${i}`, 'XXAA')) };
  const few = { type: 'FeatureCollection', features: many.features.slice(0, 10) };
  const file = (body) => async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/auth/token')) return Response.json({ access_token: 't' });
    if (u.searchParams.get('classification')) return Response.json({ data: { url: 'https://files.example.invalid/il.gz' } });
    return new Response(gzipSync(JSON.stringify(body)));
  };
  assert.equal((await sync(env, { now: NOW, fetcher: file(many) })).n, 60);
  const r = await sync(env, { now: NOW + 24.5 * H, fetcher: file(few) });
  assert.deepEqual([r.ok, r.error], [false, 'bare 10 NOTAM (sist 60)']);
  assert.equal((await getKv(env.AIRSPACE_DB, 'notam_state')).value.gen, 1);
  const r2 = await sync(env, { now: NOW + 49 * H, fetcher: file(few) });
  assert.deepEqual([r2.ok, r2.n], [true, 10]);
  assert.equal((await getKv(env.AIRSPACE_DB, 'notam_state')).value.few, undefined);
});

test('ugyldige poster: mange i fila eller én i endringene gir feil, og markøren og generasjonen blir stående', async () => {
  const env = await setup();
  await sync(env, { now: NOW, fetcher: fetcher() });
  const before = (await getKv(env.AIRSPACE_DB, 'notam_state')).value;
  // Fila: to poster, der den ene ikke kan leses
  const raw = `{"type":"FeatureCollection","features":[${JSON.stringify(feat('n1', 'XXAA'))},{"type":"Feature","properties":{"coreNOTAMData":{"notam":{"text":"uten id"}}}}]}`;
  const file = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/auth/token')) return Response.json({ access_token: 't' });
    if (u.searchParams.get('classification')) return Response.json({ status: 'Success', data: { url: 'https://files.example.invalid/il.gz' } });
    return new Response(gzipSync(raw));
  };
  const r = await sync(env, { now: NOW + 24.5 * H, fetcher: file });
  assert.deepEqual([r.ok, r.error], [false, '1 ugyldige NOTAM i fila']);
  assert.equal((await getKv(env.AIRSPACE_DB, 'notam_state')).value.gen, before.gen);
  // Endringene: én ugyldig post, eller en feilstatus, flytter ikke markøren. En tom liste gjør det.
  const env2 = await setup();
  await sync(env2, { now: NOW, fetcher: fetcher() });
  const st0 = (await getKv(env2.AIRSPACE_DB, 'notam_state')).value;
  for (const body of [{ status: 'Success', data: { geojson: [feat('n9', 'XXAA'), { type: 'Feature', properties: {} }] } }, { status: 'Error', data: { geojson: [] } }]) {
    const f = async (url) => (new URL(url).pathname.endsWith('/auth/token') ? Response.json({ access_token: 't' }) : Response.json(body));
    const d = await sync(env2, { now: NOW + 5 * 60e3, fetcher: f });
    assert.equal(d.ok, false);
    assert.deepEqual([(await getKv(env2.AIRSPACE_DB, 'notam_state')).value.deltaAt], [st0.deltaAt]);
  }
  const ok = await sync(env2, { now: NOW + 10 * 60e3, fetcher: fetcher({ delta: [] }) });
  assert.deepEqual([ok.ok, ok.kind, ok.changed], [true, 'delta', 0]);
  assert.equal((await getKv(env2.AIRSPACE_DB, 'notam_state')).value.syncAt, NOW + 10 * 60e3);
});
