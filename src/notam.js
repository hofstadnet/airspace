// NOTAM (under arbeid). Første steg er en måling: dekker kilden flygeinformasjonsregionene vi bryr oss om, og hvor
// ferske er dataene? Ingenting her vises i Flylogg eller Været ennå, og NOTAM fra et testmiljø skal aldri vises som
// ekte.
//
// Oppsettet står i D1 (app_kv «notam», docs/oppsett.md), aldri i repoet:
//   { "use": "test" | "prod",
//     "test": { "token": "https://…/token", "api": "https://…/api" }, "prod": { … },
//     "firs": ["ENOR", …], "locations": ["ENEV", …], "points": [{ "lat": 68.8, "lon": 16.5, "nm": 50 }],
//     "probeNow": true }
// Nøklene er hemmelighetene NOTAM_KEY_TEST og NOTAM_KEY_PROD på formen KEY:SECRET (scripts/notam-keys.ps1), så test og
// produksjon byttes med «use» uten kodeendring. Målingen lagres i app_kv «notam_probe». Logger har bare antall og
// status.
import { getKv, putKv } from './store.js';

export const PROBE_AGE = 24 * 3600e3;
const GAP = 1100; // testmiljøet tar ett kall i sekundet
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const https = (v) => { try { const u = new URL(v); return u.protocol === 'https:' ? u : null; } catch { return null; } };
const code = (v) => (typeof v === 'string' && /^[A-Z]{4}$/.test(v) ? v : null);

export class NotamError extends Error {}

/** Oppsettet fra D1, sjekket. Kaster NotamError med en tekst som kan lagres. */
export function notamConfig(raw, env) {
  if (!raw || typeof raw !== 'object') throw new NotamError('NOTAM er ikke satt opp');
  const use = raw.use === 'prod' ? 'prod' : 'test';
  const t = raw[use] || {};
  const token = https(t.token), api = https(t.api);
  if (!token || !api) throw new NotamError(`adressene for ${use} mangler`);
  const key = String(env[use === 'prod' ? 'NOTAM_KEY_PROD' : 'NOTAM_KEY_TEST'] || '');
  const i = key.indexOf(':');
  if (i < 1 || i === key.length - 1) throw new NotamError(`nøkkelen for ${use} mangler`);
  const firs = (Array.isArray(raw.firs) ? raw.firs : []).map(code).filter(Boolean).slice(0, 6);
  const locations = (Array.isArray(raw.locations) ? raw.locations : []).map(code).filter(Boolean).slice(0, 10);
  const points = (Array.isArray(raw.points) ? raw.points : []).filter((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon))
    .map((p) => ({ lat: p.lat, lon: p.lon, nm: Math.min(100, Math.max(1, Number(p.nm) || 50)) })).slice(0, 5);
  return { use, token, api, id: key.slice(0, i), secret: key.slice(i + 1), firs, locations, points };
}

/** Tilgangstoken med klientnøklene (OAuth2 client credentials). */
export async function getToken(cfg, { fetcher = fetch } = {}) {
  const basic = btoa(`${cfg.id}:${cfg.secret}`);
  const r = await fetcher(cfg.token.toString(), {
    method: 'POST', body: 'grant_type=client_credentials',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) { await r.body?.cancel?.(); throw new NotamError(`tilgangen svarte ${r.status}`); }
  const j = await r.json().catch(() => null);
  if (!j?.access_token) throw new NotamError('tilgangen ga ikke noe token');
  return String(j.access_token);
}

// NOTAM-ene i et svar i GeoJSON: features[].properties.coreNOTAMData.notam
export function notamsOf(j) {
  const fs = j?.data?.geojson ?? j?.data?.features ?? j?.features ?? (Array.isArray(j?.data) ? j.data : []);
  const list = Array.isArray(fs) ? fs : Array.isArray(fs?.features) ? fs.features : [];
  return list.map((f) => f?.properties?.coreNOTAMData?.notam).filter((n) => n && typeof n === 'object');
}

// Sammendraget av ett svar: antall, regionene, og når den nyeste ble utstedt eller endret
export function summarize(list) {
  const firs = {}, locs = new Set();
  let newest = null, oldest = null, test = 0;
  for (const n of list) {
    const fir = code(n.affectedFir) || String(n.affectedFir || '?').slice(0, 4);
    firs[fir] = (firs[fir] || 0) + 1;
    if (code(n.icaoLocation)) locs.add(n.icaoLocation);
    const t = Date.parse(n.lastUpdated || n.issued || '');
    if (Number.isFinite(t)) { if (!newest || t > newest) newest = t; if (!oldest || t < oldest) oldest = t; }
    if (/\bTEST\b/i.test(String(n.text || ''))) test++;
  }
  return { n: list.length, firs, locations: locs.size, newest, oldest, test };
}

async function ask(cfg, token, params, { fetcher = fetch } = {}) {
  const u = new URL(cfg.api.toString().replace(/\/$/, '') + '/v1/notams');
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  const r = await fetcher(u.toString(), { headers: { Authorization: `Bearer ${token}`, nmsResponseFormat: 'GEOJSON', Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) { await r.body?.cancel?.(); throw new NotamError(`svarte ${r.status}`); }
  const text = await r.text();
  if (text.length > 30 * 1024 * 1024) throw new NotamError('svaret er for stort');
  return notamsOf(JSON.parse(text));
}

/** Målingen: ett spørsmål per region, sted og punkt, med pause mellom. */
export async function probe(env, { now = Date.now(), fetcher = fetch, wait = GAP } = {}) {
  const db = env.AIRSPACE_DB;
  const raw = (await getKv(db, 'notam'))?.value;
  let cfg;
  try { cfg = notamConfig(raw, env); } catch (e) { return { ok: false, error: e.message }; }
  const out = { ok: true, at: now, use: cfg.use, asks: [] };
  try {
    const token = await getToken(cfg, { fetcher });
    const asks = [
      ...cfg.firs.map((x) => ({ what: x, params: { location: x } })),
      ...cfg.locations.map((x) => ({ what: x, params: { location: x } })),
      ...cfg.points.map((p) => ({ what: `${p.lat},${p.lon} ${p.nm} NM`, params: { latitude: p.lat, longitude: p.lon, radius: p.nm } })),
    ];
    for (const [i, a] of asks.entries()) {
      if (i) await sleep(wait);
      try {
        out.asks.push({ what: a.what, ok: true, ...summarize(await ask(cfg, token, a.params, { fetcher })) });
      } catch (e) {
        out.asks.push({ what: a.what, ok: false, error: e instanceof NotamError ? e.message : (e?.name || 'Error') });
      }
    }
  } catch (e) {
    out.ok = false;
    out.error = e instanceof NotamError ? e.message : (e?.name || 'Error');
  }
  await putKv(db, 'notam_probe', out, now);
  if (raw?.probeNow) await putKv(db, 'notam', { ...raw, probeNow: false }, now);
  return out;
}

/** Om målingen skal kjøres nå: når det er bedt om det, eller den er over et døgn gammel. */
export async function probeDue(db, now = Date.now()) {
  const raw = (await getKv(db, 'notam'))?.value;
  if (!raw) return false;
  if (raw.probeNow) return true;
  // I produksjon er kallene begrenset (ett hvert 3. minutt): målingen kjøres der bare når probeNow er satt
  if (raw.use === 'prod') return false;
  const last = await getKv(db, 'notam_probe');
  return !last || now - last.at > PROBE_AGE;
}
