// Lesegrensesnitt over nettet med token, for sider utenfor Cloudflare-kontoen (for eksempel en klubbside). Svarer
// det samme som RPC-en (src/api.js). Er av til Workeren får en adresse (routes i wrangler.jsonc) og tokenene står i
// D1 (app_kv «tokens»: { navn: SHA-256 av tokenet i hex }). Bare GET, ingen informasjonskapsler og ingen CORS: tokenet
// skal brukes fra en server, aldri fra en nettleser. Loggen har bare navnet på tokenet og status.
import * as api from './api.js';
import { getKv } from './store.js';

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': status === 200 ? 'private, max-age=300' : 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// Sammenligner uten å avsløre hvor langt like de er
function same(a, b) {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
export async function who(req, db) {
  const m = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  const tokens = (await getKv(db, 'tokens'))?.value || {};
  const h = await sha256(m[1]);
  for (const [name, hash] of Object.entries(tokens)) if (typeof hash === 'string' && same(hash, h)) return name.slice(0, 40);
  return null;
}

export async function handle(req, env) {
  const url = new URL(req.url);
  if (!url.pathname.startsWith('/v1/')) return json({ ok: false, error: 'Ikke funnet' }, 404);
  if (req.method !== 'GET') return json({ ok: false, error: 'Bare GET' }, 405);
  const name = await who(req, env.AIRSPACE_DB);
  if (!name) return json({ ok: false, error: 'Mangler gyldig token' }, 401);
  const q = url.searchParams;
  let r;
  if (url.pathname === '/v1/zones') r = await api.zones(env.AIRSPACE_DB, { bbox: q.get('bbox'), maxLo: q.get('maxLo') });
  else if (url.pathname === '/v1/at') r = await api.at(env.AIRSPACE_DB, { lat: q.get('lat'), lon: q.get('lon') });
  else if (url.pathname === '/v1/contacts') r = await api.contacts(env.AIRSPACE_DB, { lat: q.get('lat'), lon: q.get('lon'), km: q.get('km') });
  else if (url.pathname === '/v1/units') r = await api.units(env.AIRSPACE_DB, { country: q.get('country') || 'NO' });
  else if (url.pathname === '/v1/info') r = await api.info(env.AIRSPACE_DB);
  else return json({ ok: false, error: 'Ikke funnet' }, 404);
  console.log(JSON.stringify({ msg: 'http', path: url.pathname, ok: r.ok }));
  return json(r, r.ok ? 200 : 400);
}
