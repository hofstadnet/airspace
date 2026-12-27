import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fakeD1 } from '../support/d1.mjs';
import { items, page, SOURCE, fakeFetch } from '../support/data.mjs';
import { ensureSchema, putKv } from '../../src/store.js';
import { refresh } from '../../src/refresh.js';
import * as api from '../../src/api.js';

const spec = JSON.parse(readFileSync(new URL('../../contracts/rpc/AirspaceApi.json', import.meta.url), 'utf8'));

test('metodene i kontrakten finnes, og sonene har feltene den lover', async () => {
  for (const m of Object.keys(spec.methods)) assert.equal(typeof api[m], 'function', m);
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'source', SOURCE);
  await refresh({ AIRSPACE_DB: db, SOURCE_KEY: 'k' }, { now: 5, fetcher: fakeFetch({ 'https://source.example.invalid/api/zones': page(items) }) });
  const r = await api.zones(db, { bbox: [15, 67, 17, 69] });
  for (const k of Object.keys(spec.common)) assert.ok(k in r, k);
  const optional = new Set(['check', 'unconfirmed', 'aip']);
  for (const z of r.zones) {
    for (const k of Object.keys(spec.zone)) if (!optional.has(k)) assert.ok(k in z, k);
    for (const k of Object.keys(z)) assert.ok(k in spec.zone, `${k} står ikke i kontrakten`);
  }
});
