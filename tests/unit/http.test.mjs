import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fakeD1 } from '../support/d1.mjs';
import { items, page, SOURCE, fakeFetch } from '../support/data.mjs';
import { ensureSchema, putKv } from '../../src/store.js';
import { refresh } from '../../src/refresh.js';
import { handle } from '../../src/http.js';

const TOKEN = 'a'.repeat(40);
async function env() {
  const db = fakeD1();
  await ensureSchema(db);
  await putKv(db, 'source', SOURCE);
  await putKv(db, 'tokens', { klubb: createHash('sha256').update(TOKEN).digest('hex') });
  await refresh({ AIRSPACE_DB: db, SOURCE_KEY: 'k' }, { now: 5, fetcher: fakeFetch({ 'https://source.example.invalid/api/zones': page(items) }) });
  return { AIRSPACE_DB: db };
}
const req = (path, token = TOKEN, method = 'GET') => new Request('https://airspace.example.invalid' + path, { method, headers: token ? { Authorization: 'Bearer ' + token } : {} });

test('uten gyldig token: 401, og aldri data', async () => {
  const e = await env();
  assert.equal((await handle(req('/v1/zones?bbox=15,67,17,69', null), e)).status, 401);
  assert.equal((await handle(req('/v1/zones?bbox=15,67,17,69', 'b'.repeat(40)), e)).status, 401);
});

test('med token: soner, punkt og feil i spørringen', async () => {
  const e = await env();
  const z = await (await handle(req('/v1/zones?bbox=15,67,17,69'), e)).json();
  assert.equal(z.zones.length, 3);
  const a = await (await handle(req('/v1/at?lat=68.3&lon=16.3'), e)).json();
  assert.equal(a.ceiling.name, 'Testby TMA');
  assert.equal((await handle(req('/v1/zones?bbox=1,2'), e)).status, 400);
  assert.equal((await handle(req('/v1/zones', TOKEN, 'POST'), e)).status, 405);
  assert.equal((await handle(req('/annet'), e)).status, 404);
});
