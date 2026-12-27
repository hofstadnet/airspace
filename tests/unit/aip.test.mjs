// Kontrollen mot den offisielle publikasjonen (AIP), med oppdiktede områder, sider og adresser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeD1 } from '../support/d1.mjs';
import { items, page, SOURCE, fakeFetch } from '../support/data.mjs';
import { ensureSchema, putKv, getKv } from '../../src/store.js';
import { refresh } from '../../src/refresh.js';
import * as api from '../../src/api.js';
import { deg, sdLimit, parseSd, parseRows, desig, words, farthest, applyAip } from '../../src/aip.js';
import { findEdition, menuLinks, aipStep, aipAreas, aipStatus, AIP_STALE } from '../../src/aipfetch.js';
import { snapshot } from '../../src/status.js';
import { fixMojibake } from '../../src/zones.js';

// Én verdi i formatet «sd-spans»
const sd = (tab, field, val) => `<span class="SD">${val}</span><span class="sdParams">${tab};${field};1</span>`;
const dms = (v, pos, neg, w) => {
  const a = Math.abs(v), d = Math.floor(a), m = Math.round((a - d) * 60);
  return `${String(d).padStart(w, '0')}${String(m).padStart(2, '0')}00${v < 0 ? neg : pos}`;
};
const vertex = ([lon, lat]) => sd('TAIRSPACE_VERTEX', 'GEO_LAT', dms(lat, 'N', 'S', 2)) + sd('TAIRSPACE_VERTEX', 'GEO_LONG', dms(lon, 'E', 'W', 3));
const vol = (lo, loU, loC, hi, hiU, hiC) => sd('TAIRSPACE_VOLUME', 'VAL_DIST_VER_LOWER', lo) + sd('TAIRSPACE_VOLUME', 'UOM_DIST_VER_LOWER', loU) + sd('TAIRSPACE_VOLUME', 'CODE_DIST_VER_LOWER', loC)
  + sd('TAIRSPACE_VOLUME', 'VAL_DIST_VER_UPPER', hi) + sd('TAIRSPACE_VOLUME', 'UOM_DIST_VER_UPPER', hiU) + sd('TAIRSPACE_VOLUME', 'CODE_DIST_VER_UPPER', hiC);
const sq = (x, y, d) => [[x, y], [x + d, y], [x + d, y + d], [x, y + d]];
const codeArea = (code, name, pts, v) => `<tr><td>${sd('TAIRSPACE', 'CODE_ID', code)}${sd('TAIRSPACE', 'CUSTOM_ATT24', name)}</td><td>${pts.map(vertex).join('')}</td><td>${v}</td></tr>`;
const nameArea = (name, type, parts) => `<p>${sd('TAIRSPACE', 'CUSTOM_ATT24', name)}${sd('TAIRSPACE', 'TXT_LOCAL_TYPE', type)}</p>${parts.map(([pts, v, cls]) => `<p>${pts.map(vertex).join('')}${v}${cls ? sd('TAIRSPACE_LAYER_CLASS', 'CODE_CLASS', cls) : ''}</p>`).join('')}`;

test('leser grader, høyder og betegnelser', () => {
  assert.equal(deg('683000N'), 68.5);
  assert.equal(deg('0163000E'), 16.5);
  assert.equal(deg('0163000W'), -16.5);
  assert.equal(deg('tull'), null);
  assert.deepEqual(sdLimit('GND', '', ''), { value: 0, unit: 'FT', ref: 'GND' });
  assert.deepEqual(sdLimit('95', 'FL', 'STD'), { value: 95, unit: 'FL', ref: 'STD' });
  assert.deepEqual(sdLimit('3500', 'FT', 'ALT'), { value: 3500, unit: 'FT', ref: 'MSL' });
  assert.deepEqual(sdLimit('1000', 'FT', 'HEI'), { value: 1000, unit: 'FT', ref: 'GND' });
  assert.equal(sdLimit('Se merknad', '', ''), null);
  assert.equal(desig('EN-D999 Oppdiktet'), 'END999');
  assert.equal(desig('EXD099A Noe'), 'EXD99A');
  assert.equal(desig('EXTRA X01'), 'EXTRAX1');
  assert.equal(desig('Ekstra'), null);
  assert.equal(desig('EX TRA X01 Noe'), 'EXTRAX1');
  assert.equal(desig('Testby TMA'), null);
  assert.equal(words('TESTBY TMA 3'), words('Tma Testby'));
  assert.ok(farthest(sq(16, 68, 0.1), sq(16, 68, 0.1)) < 0.01);
  assert.ok(farthest(sq(16, 68, 0.2), sq(16, 68, 0.1)) > 5);
});

test('formatet sd-spans gir områder med kode, og områder med navn og flere deler', () => {
  const html = codeArea('EXD101', 'PRØVEFELT', sq(16, 68, 0.1), vol('GND', '', '', '95', 'FL', 'STD'))
    + nameArea('PRØVEBY', 'TMA', [[sq(16, 68, 0.3), vol('1500', 'FT', 'ALT', '95', 'FL', 'STD'), 'D'], [sq(16.3, 68, 0.3), vol('2500', 'FT', 'ALT', '95', 'FL', 'STD'), 'C']])
    + `<p>${sd('TAIRSPACE', 'CODE_ID', 'EXD102')}${sd('TAIRSPACE', 'CUSTOM_ATT24', 'SIRKEL')}${sd('TAIRSPACE_VERTEX', 'GEO_LAT_ARC', '680000N')}${sd('TAIRSPACE_VERTEX', 'GEO_LONG_ARC', '0160000E')}${vol('GND', '', '', '5000', 'FT', 'ALT')}</p>`;
  const a = parseSd(html);
  assert.equal(a.length, 3);
  assert.deepEqual([a[0].code, a[0].name, a[0].kind, a[0].parts.length, a[0].parts[0].pts.length, a[0].parts[0].curved], ['EXD101', 'PRØVEFELT', 'code', 1, 4, false]);
  assert.deepEqual(a[0].parts[0].upper, { value: 95, unit: 'FL', ref: 'STD' });
  assert.deepEqual([a[1].name, a[1].type, a[1].parts.length, a[1].parts[1].cls], ['PRØVEBY', 'TMA', 2, 'C']);
  assert.equal(a[2].parts[0].curved, true);
});

test('formatet rows gir omrisset fra radene', () => {
  const html = '<table><tr><td>EXR5 PRØVE</td><td>680000N 0160000E - 680000N 0161000E - 681000N 0161000E - 680000N 0160000E</td></tr><tr><td>Annen tekst</td></tr></table>';
  const a = parseRows(html, 'EX[RDP]\\s?\\d+[A-Z]?');
  assert.equal(a.length, 1);
  assert.equal(a[0].code, 'EXR5');
  assert.equal(a[0].parts[0].pts.length, 3);
  assert.equal(a[0].parts[0].lower, null);
});

// Soner som hos kilden, før kontrollen
const zone = (id, name, type, poly, lower, upper, extra = {}) => ({ id, country: 'XX', name, type, typeLabel: type, cls: extra.cls ?? null, lower, upper, lo: 0, hi: 3000, loGnd: lower.ref === 'GND', hiGnd: false, byNotam: false, onRequest: false, onDemand: false, activity: null, poly, bb: [0, 0, 0, 0], ...extra });
const FT = (v, ref = 'MSL') => ({ value: v, unit: 'FT', ref });
const FL = (v) => ({ value: v, unit: 'FL', ref: 'STD' });

test('applyAip retter omriss og høyder, legger til det som mangler, og merker det som ikke kan rettes', () => {
  const zones = [
    zone('z1', 'EX-D101 PRØVEFELT', 'D', sq(16, 68, 0.12), FT(0, 'GND'), FL(75)), // feil omriss og øvre grense
    zone('z2', 'EXD103 RIKTIG', 'D', sq(17, 68, 0.1), FT(0, 'GND'), FL(95)),
    zone('z3', 'EXD104 BUE', 'D', sq(18, 68, 0.1), FT(0, 'GND'), FL(95)), // AIP har bue og et annet omriss
    zone('z4', 'EXD105 GAMMEL', 'D', sq(19, 68, 0.1), FT(0, 'GND'), FL(95)), // finnes ikke i AIP
    zone('z5', 'PRØVEBY TMA 1', 'TMA', sq(16, 68, 0.3), FT(1500), FL(95), { cls: 'C' }),
    zone('z6', 'PRØVEBY TMA 2', 'TMA', sq(16.3, 68, 0.35), FT(2500), FL(95), { cls: 'C' }),
  ];
  const areas = parseSd(
    codeArea('EXD101', 'PRØVEFELT', sq(16, 68, 0.1), vol('GND', '', '', '95', 'FL', 'STD'))
    + codeArea('EXD103', 'RIKTIG', sq(17, 68, 0.1), vol('GND', '', '', '95', 'FL', 'STD'))
    + `<p>${sd('TAIRSPACE', 'CODE_ID', 'EXD104')}${sd('TAIRSPACE', 'CUSTOM_ATT24', 'BUE')}${sq(18, 68, 0.2).map(vertex).join('')}${sd('TAIRSPACE_VERTEX', 'GEO_LAT_ARC', '680000N')}${sd('TAIRSPACE_VERTEX', 'GEO_LONG_ARC', '0180000E')}${vol('GND', '', '', '95', 'FL', 'STD')}</p>`
    + codeArea('EXD106', 'NY', sq(20, 68, 0.1), vol('GND', '', '', '45', 'FL', 'STD'))
    + nameArea('PRØVEBY', 'TMA', [[sq(16, 68, 0.3), vol('1500', 'FT', 'ALT', '95', 'FL', 'STD'), 'D'], [sq(16.3, 68, 0.3), vol('2500', 'FT', 'ALT', '95', 'FL', 'STD'), 'D']]),
  );
  const { zones: out, sum } = applyAip(zones, areas, { country: 'XX', edition: 'utgave-1', codes: ['EXD'] });
  const by = (n) => out.find((z) => z.name.startsWith(n));
  // Rettet: omriss og øvre grense
  assert.deepEqual(by('EX-D101').aip.changed, ['omriss', 'øvre grense']);
  assert.deepEqual(by('EX-D101').upper, FL(95));
  assert.ok(farthest(by('EX-D101').poly, sq(16, 68, 0.1)) < 0.1);
  // Stemte
  assert.deepEqual(by('EXD103').aip, { edition: 'utgave-1', changed: [] });
  // Bue: merket, ikke rettet
  assert.equal(by('EXD104').check.about, 'aip');
  assert.equal(by('EXD104').check.other, 'omriss');
  assert.ok(by('EXD104').check.was > 5);
  // Finnes ikke i AIP
  assert.deepEqual([by('EXD105').check.about, by('EXD105').check.other], ['aip', 'mangler']);
  // Lagt til
  const ny = out.find((z) => z.id === 'aip-exd106');
  assert.ok(ny, 'EXD106 er lagt til');
  assert.equal(ny.type, 'D');
  assert.deepEqual(ny.upper, FL(45));
  // TMA-en: rene omriss i AIP, så hele området byttes med delene derfra, med klassen fra AIP
  const tma = out.filter((z) => z.type === 'TMA');
  assert.equal(tma.length, 2);
  assert.ok(tma.every((z) => z.cls === 'D' && z.aip && z.id.startsWith('aip-')));
  assert.equal(sum.added.length, 1);
  assert.ok(sum.fixed.some((s) => s.includes('PRØVEBY')));
});

test('applyAip lar soner som stemmer være, og fjerner gamle merker', () => {
  const zones = [zone('z2', 'EXD103 RIKTIG', 'D', sq(17, 68, 0.1), FT(0, 'GND'), FL(95), { check: { about: 'aip', other: 'omriss', was: 3 } })];
  const areas = parseSd(codeArea('EXD103', 'RIKTIG', sq(17, 68, 0.1), vol('GND', '', '', '95', 'FL', 'STD')));
  const { zones: out, sum } = applyAip(zones, areas, { country: 'XX', edition: 'e', codes: ['EXD'] });
  assert.equal(out[0].check, undefined);
  assert.deepEqual(out[0].aip, { edition: 'e', changed: [] });
  assert.equal(sum.agree, 1);
});

test('tekst lest feil hos kilden rettes', () => {
  assert.equal(fixMojibake('EXR7 PRÃ\u0096VE'), 'EXR7 PRÖVE');
  assert.equal(fixMojibake('EXR8 TESTÃ'), 'EXR8 TESTÅ');
  assert.equal(fixMojibake('Ã¥sen'), 'åsen');
  assert.equal(fixMojibake('Ørland'), 'Ørland');
});

test('finner gjeldende utgave og lenkene i menyen', () => {
  const idx = '<h2>Gamle</h2><a href="old/index.html">x</a><h2>Currently Effective Issue</h2><table><a href="AMDT 1-2027_2027_01_01\\index.html">1 Jan</a></table>';
  const ed = findEdition(idx, 'https://aip.example.invalid/eaip/history.html', 'Currently Effective');
  assert.equal(ed.base, 'https://aip.example.invalid/eaip/AMDT%201-2027_2027_01_01/');
  assert.throws(() => findEdition('<p>ingenting</p>', 'https://aip.example.invalid/', 'Currently Effective'));
  const menu = '<a href="XX-AD-2.XXAA-en.html#x">A</a><a href="XX-AD-2.XXBB-en.html">B</a><a href="XX-GEN-1.html">G</a><a href="XX-AD-2.XXAA-en.html">A igjen</a>';
  assert.deepEqual(menuLinks(menu, 'https://aip.example.invalid/e/eAIP/menu.html', 'XX-AD-2\\.[A-Z]{4}'), ['https://aip.example.invalid/e/eAIP/XX-AD-2.XXAA-en.html', 'https://aip.example.invalid/e/eAIP/XX-AD-2.XXBB-en.html']);
});

// Oppdiktet AIP for landet i testdataene: EN-D999 har et annet omriss og en annen øvre grense
const BASE = 'https://aip.example.invalid/eaip/';
const html = (s) => new Response(s, { status: 200, headers: { 'Content-Type': 'text/html' } });
const AIP_CFG = {
  pagesPerRun: 2,
  countries: { NO: { index: `${BASE}history.html`, current: 'Currently Effective', codes: ['END'], pages: [{ path: 'eAIP/enr51.html', format: 'sd' }], menu: { path: 'eAIP/menu.html', match: 'AD-2\\.', format: 'sd' } } },
};
const aipRoutes = (edition = 'E1') => ({
  [`${BASE}history.html`]: html(`<h2>Currently Effective Issue</h2><a href="${edition}/index.html">x</a>`),
  [`${BASE}${edition}/eAIP/menu.html`]: html('<a href="AD-2.XXAA.html">A</a>'),
  [`${BASE}${edition}/eAIP/enr51.html`]: html(codeArea('END999', 'OPPDIKTET', sq(16.05, 68.05, 0.04), vol('GND', '', '', '200', 'FL', 'STD'))),
  [`${BASE}${edition}/eAIP/AD-2.XXAA.html`]: html(nameArea('TESTBY', 'CTR', [[sq(16, 68, 0.2), vol('GND', '', '', '2500', 'FT', 'ALT'), 'D']])),
});

test('aipStep henter sidene over flere kjøringer, og den nye utgaven tas i bruk først når den er komplett', async () => {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'aip', AIP_CFG);
  const f = fakeFetch(aipRoutes());
  let r = await aipStep({ AIRSPACE_DB: db }, { now: 1, fetcher: f });
  assert.deepEqual([r.NO.ok, r.NO.edition, r.NO.next, r.NO.left], [true, null, 'E1/index.html', 2]); // indeks og meny, ingen sider ennå
  assert.equal(await aipAreas(db, 'NO', 1), null);
  r = await aipStep({ AIRSPACE_DB: db }, { now: 2, fetcher: f });
  assert.deepEqual([r.NO.edition, r.NO.fetched, r.NO.left], ['E1/index.html', 2, 0]);
  const a = await aipAreas(db, 'NO', 2);
  assert.equal(a.areas.length, 2);
  // Samme utgave: ingenting hentes før indeksen skal sjekkes igjen
  const n = f.calls.length;
  await aipStep({ AIRSPACE_DB: db }, { now: 3, fetcher: f });
  assert.equal(f.calls.length, n);
});

test('feil hos AIP stopper ikke noe, og gir en kort feil', async () => {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'aip', AIP_CFG);
  const r = await aipStep({ AIRSPACE_DB: db }, { now: 1, fetcher: fakeFetch({}) });
  assert.deepEqual(r.NO, { ok: false, error: 'svar 404' });
  const empty = fakeD1();
  await ensureSchema(empty);
  assert.deepEqual(await aipStep({ AIRSPACE_DB: empty }, {}), { skipped: true });
});

test('henting med komplett AIP retter sonene, og en ny utgave gjør at landet hentes på nytt', async () => {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'source', SOURCE);
  await putKv(db, 'aip', AIP_CFG);
  const f = fakeFetch({ 'https://source.example.invalid/api/zones': page(items), ...aipRoutes() });
  await aipStep({ AIRSPACE_DB: db }, { now: 1, fetcher: f });
  await aipStep({ AIRSPACE_DB: db }, { now: 2, fetcher: f });
  await refresh({ AIRSPACE_DB: db, SOURCE_KEY: 'k' }, { now: 5, fetcher: f });
  const r = await api.zones(db, { bbox: [15, 67, 17, 69] });
  const d = r.zones.find((z) => z.name.includes('D999'));
  assert.deepEqual(d.upper, { value: 200, unit: 'FL', ref: 'STD' });
  assert.ok(d.aip.changed.includes('omriss'));
  const ctr = r.zones.find((z) => z.type === 'CTR');
  assert.equal(ctr.cls, 'D');
  const check = (await getKv(db, 'check')).value.NO.aip;
  assert.equal(check.edition, 'E1/index.html');
  assert.ok(check.fixed >= 1);
  // Fersk, og samme utgave: ingenting hentes
  assert.equal((await refresh({ AIRSPACE_DB: db, SOURCE_KEY: 'k' }, { now: 6, fetcher: f })).fresh, true);
  // Ny utgave hos AIP: landet hentes på nytt når den er komplett, selv om sonene er ferske
  const f2 = fakeFetch({ 'https://source.example.invalid/api/zones': page(items), ...aipRoutes('E2') });
  const later = 1 + 7 * 3600 * 1000;
  await aipStep({ AIRSPACE_DB: db }, { now: later, fetcher: f2 });
  assert.equal((await refresh({ AIRSPACE_DB: db, SOURCE_KEY: 'k' }, { now: later, fetcher: f2 })).fresh, true); // ikke komplett ennå
  await aipStep({ AIRSPACE_DB: db }, { now: later + 1, fetcher: f2 });
  const again = await refresh({ AIRSPACE_DB: db, SOURCE_KEY: 'k' }, { now: later + 2, fetcher: f2 });
  assert.equal(again.countries.NO.ok, true);
  assert.equal((await getKv(db, 'check')).value.NO.aip.edition, 'E2/index.html');
});

test('en utgave som ikke er bekreftet på lenge, brukes ikke, og statussiden får vite det', async () => {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'aip', AIP_CFG);
  const f = fakeFetch(aipRoutes());
  await aipStep({ AIRSPACE_DB: db }, { now: 1, fetcher: f });
  await aipStep({ AIRSPACE_DB: db }, { now: 2, fetcher: f });
  assert.equal((await aipStatus(db, 3)).job, 'ok');
  // Indeksen svarer ikke lenger
  const late = 3 * 864e5;
  const r = await aipStep({ AIRSPACE_DB: db }, { now: late, fetcher: fakeFetch({}) });
  assert.equal(r.NO.ok, false);
  const s = await aipStatus(db, late);
  assert.equal(s.job, 'late');
  assert.equal(s.detail.error, '1 land feilet');
  assert.equal((await aipAreas(db, 'NO', late)).areas.length, 2);
  const old = 1 + AIP_STALE + 1;
  assert.deepEqual(await aipAreas(db, 'NO', old), { edition: 'E1/index.html', stale: true, areas: [] });
  assert.equal((await aipStatus(db, old)).detail.error, '1 land med utgått utgave');
  const snap = await snapshot({ AIRSPACE_DB: db }, old);
  assert.equal(snap.jobs.aip, 'late');
  assert.ok(snap.detail.jobs.some((j) => j.id === 'aip'));
});
