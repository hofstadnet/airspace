// Telefonlista: enhetene fra AIP koblet til sonene, med oppdiktede enheter, numre, sider og adresser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeD1 } from '../support/d1.mjs';
import { items, page, SOURCE, fakeFetch } from '../support/data.mjs';
import { ensureSchema, putKv, getKv } from '../../src/store.js';
import { refresh } from '../../src/refresh.js';
import * as api from '../../src/api.js';
import { aipStep } from '../../src/aipfetch.js';
import { parseSd } from '../../src/aip.js';
import { phone, parseUnits, icaoOfPage, buildContacts, unitFor, contactsNear } from '../../src/contacts.js';

const sd = (tab, field, val) => `<span class="SD">${val}</span><span class="sdParams" style="display: none;">${tab};${field};1</span>`;
const unitRow = (name, type, phones, afs) => `<tr><td><p>${sd('TUNIT', 'CUSTOM_ATT24', name)} ${sd('TUNIT', 'CODE_TYPE', type)}</p></td><td>${sd('TPOSTAL_ADDR', 'CUSTOM_ATT12', 'Postboks 1, 0000 Ingensted')}</td><td>${phones.map((p) => `<p>${sd('TTEL_CONTACT', 'TXT_PHONE', p)}</p>`).join('')}</td><td>NIL</td><td>${sd('TONLINE_CONTACT', 'TXT_EMAIL', 'twr@example.invalid')}</td><td>${sd('TONLINE_CONTACT', 'TXT_URL', afs)}</td></tr>`;
const UNITS = `<table><tr><td>ATS unit</td><td>TEL</td></tr>${unitRow('Testby', 'TWR', ['+47 00 00 00 01', '+47 00 00 00 02'], 'XXTAZTZX')}${unitRow('Annenby', 'AFIS', ['(+47) 00 00 00 03'], 'XXANZTZX')}${unitRow('Uten sted', 'TWR', ['+47 00 00 00 04'], 'NIL')}</table>`;
const sq = (x, y, d) => [[x, y], [x + d, y], [x + d, y + d], [x, y + d]];
const dms = (v, w) => { const d = Math.floor(v), m = Math.round((v - d) * 60); return `${String(d).padStart(w, '0')}${String(m).padStart(2, '0')}00`; };
const vertex = ([lon, lat]) => sd('TAIRSPACE_VERTEX', 'GEO_LAT', `${dms(lat, 2)}N`) + sd('TAIRSPACE_VERTEX', 'GEO_LONG', `${dms(lon, 3)}E`);
// Flyplassens side: enheten rett foran sonen (AD 2.17), og en værenhet tidligere på siden
const AD = `<p>${sd('TUNIT', 'CUSTOM_ATT24', 'Værkontoret')}</p><p>${sd('TUNIT', 'CUSTOM_ATT24', 'Testby TWR')}</p><p>${sd('TAIRSPACE', 'CUSTOM_ATT24', 'Testby')}${sd('TAIRSPACE', 'TXT_LOCAL_TYPE', 'CTR')}</p><p>${sq(16, 68, 0.2).map(vertex).join('')}</p>`;

test('leser numrene og tabellen over enhetene', () => {
  assert.deepEqual(phone('(+47) 00 00 00 03'), { text: '+47 00 00 00 03', tel: '+4700000003' });
  assert.deepEqual(phone('+47 00 00 00 01'), { text: '+47 00 00 00 01', tel: '+4700000001' });
  assert.equal(phone('NIL'), null);
  assert.equal(phone('123'), null);
  const u = parseUnits(UNITS);
  assert.deepEqual(u.map((x) => [x.name, x.type, x.icao, x.phones.map((p) => p.tel)]), [
    ['Testby', 'TWR', 'XXTA', ['+4700000001', '+4700000002']],
    ['Annenby', 'AFIS', 'XXAN', ['+4700000003']],
  ]); // uten AFS-adresse vet vi ikke stedet, og raden tas ikke med
  assert.equal(icaoOfPage('https://aip.example.invalid/e/eAIP/XX-AD-2.XXTA-en-GB.html'), 'XXTA');
  assert.equal(icaoOfPage('https://aip.example.invalid/e/eAIP/XX-GEN-3.3-en-GB.html'), null);
  const ad = parseSd(AD);
  assert.deepEqual([ad[0].name, ad[0].type, ad[0].unit], ['Testby', 'CTR', 'Testby TWR']);
});

test('sonene kobles til enheten fra flyplassens side, ellers med navnet, og ellers mangler nummeret', () => {
  const c = buildContacts([...parseUnits(UNITS), { kind: 'name', name: 'Testby', type: 'CTR', unit: 'Testby TWR', icao: 'XXTA', parts: [] }], 'E1');
  assert.deepEqual(c.links, { 'ctr testby': 'XXTA' });
  assert.equal(unitFor({ name: 'TESTBY CTR', type: 'CTR' }, c).via, 'aip');
  const a = unitFor({ name: 'ANNENBY TIZ', type: 'TIZ' }, c);
  assert.deepEqual([a.icao, a.type, a.via], ['XXAN', 'AFIS', 'navn']);
  assert.equal(unitFor({ name: 'UKJENT TIZ', type: 'TIZ' }, c), null);
  assert.equal(unitFor({ name: 'TESTBY TMA', type: 'TMA' }, c), null); // bare soner der man ringer tårnet
  assert.equal(unitFor({ name: 'TESTBY CTR', type: 'CTR' }, null), null);
  const near = contactsNear([{ id: 'z', name: 'TESTBY CTR', type: 'CTR', poly: sq(16, 68, 0.2), lo: 0, hi: 762 }], c, { lat: 68.1, lon: 16.1, km: 10 });
  assert.deepEqual([near.length, near[0].inside, near[0].km, near[0].unit.name], [1, true, 0, 'Testby']);
  const out = contactsNear([{ id: 'z', name: 'TESTBY CTR', type: 'CTR', poly: sq(16, 68, 0.2) }], c, { lat: 68.1, lon: 16.5, km: 20 });
  assert.equal(out[0].inside, false);
  assert.ok(out[0].km > 5 && out[0].km < 20);
  assert.equal(contactsNear([{ id: 'z', name: 'TESTBY CTR', type: 'CTR', poly: sq(16, 68, 0.2) }], c, { lat: 68.1, lon: 17.5, km: 5 }).length, 0);
});

const BASE = 'https://aip.example.invalid/eaip/';
// Funksjoner, så hver side kan hentes flere ganger
const html = (s) => () => new Response(s, { status: 200, headers: { 'Content-Type': 'text/html' } });
const CFG = (pages) => ({ pagesPerRun: 10, countries: { NO: { index: `${BASE}history.html`, current: 'Currently Effective', codes: [], pages, menu: { path: 'eAIP/menu.html', match: 'AD-2\\.', format: 'sd' } } } });
const routes = {
  [`${BASE}history.html`]: html('<h2>Currently Effective Issue</h2><a href="E1/index.html">x</a>'),
  [`${BASE}E1/eAIP/menu.html`]: html('<a href="XX-AD-2.XXTA-en-GB.html">A</a>'),
  [`${BASE}E1/eAIP/XX-AD-2.XXTA-en-GB.html`]: html(AD),
  [`${BASE}E1/eAIP/gen33.html`]: html(UNITS),
};

test('telefonlista lagres med utgaven, og nye sider i oppsettet hentes uten å vente på neste utgave', async () => {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'source', SOURCE);
  await putKv(db, 'aip', CFG([]));
  const f = fakeFetch({ 'https://source.example.invalid/api/zones': page(items), ...routes });
  await aipStep({ AIRSPACE_DB: db }, { now: 1, fetcher: f });
  assert.deepEqual((await getKv(db, 'contacts:NO')).value.units, {}); // uten tabellen: ingen numre
  // Tabellen legges til i oppsettet: hele utgaven hentes på nytt med en gang
  await putKv(db, 'aip', CFG([{ path: 'eAIP/gen33.html', format: 'units' }]));
  await aipStep({ AIRSPACE_DB: db }, { now: 2, fetcher: f });
  const c = (await getKv(db, 'contacts:NO')).value;
  assert.equal(c.edition, 'E1/index.html');
  assert.deepEqual(Object.keys(c.units).sort(), ['XXAN', 'XXTA']);
  // Samme oppsett: ingenting hentes på nytt
  const n = f.calls.length;
  await aipStep({ AIRSPACE_DB: db }, { now: 3, fetcher: f });
  assert.equal(f.calls.length, n);

  await refresh({ AIRSPACE_DB: db, SOURCE_KEY: 'k' }, { now: 5, fetcher: f });
  const r = await api.contacts(db, { lat: 68.1, lon: 16.1 });
  assert.equal(r.ok, true);
  const ctr = r.contacts.find((x) => x.zone.type === 'CTR');
  assert.deepEqual([ctr.inside, ctr.unit.name, ctr.unit.type, ctr.unit.phones[0].tel, ctr.country], [true, 'Testby', 'TWR', '+4700000001', 'NO']);
  assert.equal(r.contacts.some((x) => x.zone.type === 'TMA'), false);
  assert.equal(r.sources.NO.edition, 'E1/index.html');
  assert.ok(r.contactNotice && r.notice && r.credit);
  // Langt unna: ingen soner, men dekningen sier om vi vet det
  const far = await api.contacts(db, { lat: 68.1, lon: 19, km: 5 });
  assert.deepEqual(far.contacts, []);
  assert.equal((await api.contacts(db, { lat: 'x', lon: 1 })).ok, false);

  const u = await api.units(db, { country: 'NO' });
  const t = u.units.find((x) => x.icao === 'XXTA');
  assert.deepEqual(t.zones.map((z) => z.name), ['Testby CTR']);
  assert.ok(u.units.some((x) => x.icao === 'XXAN' && !x.zones.length)); // enheter uten sone hos kilden er med
  assert.equal((await api.units(db, { country: 'nei' })).ok, false);
  // Et nummer klubben har fått oppgitt, i tillegg til AIP-numrene (aldri i stedet), og ikke to ganger
  await putKv(db, 'contacts_extra', { NO: { XXTA: [{ text: '+47 00 00 00 09', label: 'Oppgitt til klubben' }, { text: '+47 00 00 00 01', label: 'Samme' }, { text: 'tull' }] } });
  const e = (await api.contacts(db, { lat: 68.1, lon: 16.1 })).contacts.find((x) => x.zone.type === 'CTR').unit;
  assert.deepEqual(e.phones.map((p) => p.tel), ['+4700000001', '+4700000002']);
  assert.deepEqual(e.extra, [{ text: '+47 00 00 00 09', tel: '+4700000009', label: 'Oppgitt til klubben' }]);
  assert.equal((await api.units(db, {})).units.find((x) => x.icao === 'XXTA').extra[0].label, 'Oppgitt til klubben');
});

test('uten telefonliste sier svaret at nummeret mangler', async () => {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'source', SOURCE);
  await refresh({ AIRSPACE_DB: db, SOURCE_KEY: 'k' }, { now: 5, fetcher: fakeFetch({ 'https://source.example.invalid/api/zones': page(items) }) });
  const r = await api.contacts(db, { lat: 68.1, lon: 16.1 });
  const ctr = r.contacts.find((x) => x.zone.type === 'CTR');
  assert.equal(ctr.unit, null);
  assert.deepEqual(r.sources, {});
  const u = await api.units(db, {});
  assert.deepEqual([u.units.length, u.missing.map((z) => z.type)], [0, ['CTR']]);
});
