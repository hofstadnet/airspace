import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromEnumList, zonesAt, ceilingAt, interiorPoint, meters } from '../../src/zones.js';
import { items } from '../support/data.mjs';

test('sonene gjøres om til vårt format, og det vi ikke trenger, hoppes over', () => {
  const zs = items.map(fromEnumList);
  assert.equal(zs.filter(Boolean).length, 3);
  assert.equal(zs[3], null, 'FIR lagres ikke');
  assert.equal(zs[4], null, 'sone uten grenser');
  const [ctr, tma, d] = zs;
  assert.deepEqual([ctr.type, ctr.cls, ctr.lo, ctr.loGnd, ctr.hi], ['CTR', 'D', 0, true, 762]);
  assert.deepEqual(tma.upper, { value: 105, unit: 'FL', ref: 'STD' });
  assert.equal(tma.lo, 1372);
  assert.equal(d.cls, null);
  assert.equal(d.byNotam, true);
  assert.equal(d.typeLabel, 'Fareområde');
  assert.equal(ctr.poly.length, 4, 'siste punkt som gjentar det første, tas bort');
});

test('navn renses for tegn som kan bli HTML', () => {
  const z = fromEnumList({ ...items[0], name: '<b>Test</b>  CTR' });
  assert.equal(z.name, 'bTest/b CTR');
});

test('soner og tak over et punkt', () => {
  const zs = items.map(fromEnumList).filter(Boolean);
  const at = zonesAt(zs, 68.07, 16.07);
  assert.deepEqual(at.map((z) => z.id), ['a1', 'a3', 'a2']);
  assert.deepEqual(ceilingAt(zs, 68.07, 16.07), { m: 0, gnd: true, name: 'Testby CTR', type: 'CTR', cls: 'D', id: 'a1', unconfirmed: false });
  assert.equal(ceilingAt(zs, 68.3, 16.3).name, 'Testby TMA');
  assert.equal(ceilingAt(zs, 60, 10), null);
});

test('punkt inne i en sone med innhakk', () => {
  const u = [[0, 0], [3, 0], [3, 3], [2, 3], [2, 1], [1, 1], [1, 3], [0, 3]];
  const p = interiorPoint(u);
  assert.ok(p.lon < 1 || p.lon > 2);
});

test('flygenivå regnes i meter', () => {
  assert.equal(meters({ value: 95, unit: 'FL' }), 2896);
  assert.equal(meters({ value: 300, unit: 'M' }), 300);
});

test('navnenøkkelen finner samme sone med ulik skrivemåte', async () => {
  const { stem } = await import('../../src/check.js');
  assert.equal(stem('EN-D451 ANDFJORDEN NOTAM'), stem('END451 Andfjorden'));
  assert.equal(stem('EN-R112 OSLO 2 NOTAM'), stem('ENR112 Oslo 2'));
  assert.equal(stem('KIRKENES TMA WEST'), stem('Kirkenes West TMA'));
  assert.equal(stem('POLARIS CTA 14'), stem('POLARIS CTA 15'));
  assert.equal(stem('EN-D162 RONDANE NOTAM'), stem('END162 Rondane'));
  assert.equal(stem('ØRLAND TMA'), stem('Orland TMA'));
  assert.notEqual(stem('EN-D451 ANDFJORDEN'), stem('EN-D460 ANDFJORDEN/GROTAER'));
});

test('uenighet om nedre grense gir den laveste, og typen for soner fra kontrollkilden', async () => {
  const { compare, typeOf } = await import('../../src/check.js');
  const poly = [[16, 68], [16.2, 68], [16.2, 68.2], [16, 68.2]];
  const bb = [16, 68, 16.2, 68.2];
  const ours = [{ name: 'Testby TMA', type: 'TMA', cls: 'D', lo: 1500, loGnd: false, lower: { value: 4921, unit: 'FT', ref: 'MSL' }, poly, bb }];
  const ctl = [{ name: 'Testby TMA', stem: 'testby tma', cls: 'D', lo: 1000, poly, bb }];
  compare(ours, ctl);
  assert.equal(ours[0].lo, 1000);
  assert.deepEqual(ours[0].check, { about: 'lo', other: 1000, was: 1500 });
  assert.equal(ours[0].lower.ref, 'MSL');
  const gnd = [{ name: 'Testby TMA', type: 'TMA', cls: 'D', lo: 0, loGnd: true, poly, bb }];
  compare(gnd, [{ ...ctl[0], lo: 4000 }]);
  assert.equal(gnd[0].lo, 0, 'fra bakken er alt lavest');
  assert.equal(typeOf({ name: 'END999 Oppdiktet', kind: 'Q' }), 'D');
  assert.equal(typeOf({ name: 'Oppdiktet TMA', kind: 'C' }), 'TMA');
  assert.equal(typeOf({ name: 'Oppdiktet', kind: 'Luftsport' }), 'ASRA');
});

test('klasse som er sjekket i AIP (verified), gir ingen advarsel når vår klasse stemmer', async () => {
  const { compare } = await import('../../src/check.js');
  const poly = [[16, 68], [16.2, 68], [16.2, 68.2], [16, 68.2]], bb = [16, 68, 16.2, 68.2];
  const zone = () => [{ name: 'Testby TMA', type: 'TMA', cls: 'D', lo: 1500, loGnd: false, poly, bb }];
  const ctl = [{ name: 'Testby TMA', stem: 'testby tma', cls: 'C', lo: 1500, poly, bb }];
  const a = zone(); compare(a, ctl);
  assert.deepEqual(a[0].check, { about: 'cls', other: 'C' });
  const b = zone(); const sum = compare(b, ctl, { verified: [{ name: 'Testby TMA', cls: 'D' }] });
  assert.equal(b[0].check, undefined);
  assert.equal(sum.agree, 1);
  const c = zone(); compare(c, ctl, { verified: [{ name: 'Testby TMA', cls: 'E' }] });
  assert.equal(c[0].check.about, 'cls', 'sjekket klasse som ikke stemmer med vår, varsles fortsatt');
});
