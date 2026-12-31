// NOTAM: henting, lagring og oppslag. Oppsettet og nøklene er de samme som for målingen (src/notam.js).
//
// - Full henting (sync «full»): hele klassen INTERNATIONAL som én fil, lest bit for bit, så bare NOTAM for landene i
//   oppsettet (prefixes, f.eks. EN, ES, EF) lagres. Lagres som en ny generasjon som byttes inn når den er komplett, så
//   et oppslag aldri ser en halv henting. Én gang i døgnet, og alltid når siste endringshenting er over 23 timer gammel
//   (kilden ser bare 24 timer tilbake).
// - Endringer (sync «delta»): alt som er endret siden forrige henting, med ett minutts overlapp. Hvert 5. minutt.
//   Nye og endrede NOTAM legges inn, kansellerte fjernes. Utløpte NOTAM kommer ikke med i endringene: oppslaget tar
//   bare med NOTAM som fortsatt gjelder (sluttiden), og de fjernes ved neste fulle henting.
// - Oppslag (notams()): bare når «show» er true i oppsettet og miljøet er produksjon. NOTAM fra testmiljøet vises
//   aldri som ekte. Svaret sier alltid når NOTAM sist ble oppdatert, og om det er for gammelt.
import { getKv, putKv } from './store.js';
import { notamConfig, getToken, NotamError } from './notam.js';

export const FULL_AGE = 24 * 3600e3;
export const DELTA_MAX = 23 * 3600e3; // eldre enn dette: full henting i stedet
export const OVERLAP = 60e3;
export const STALE = 30 * 60e3;
// Kilden tillater én full henting per døgn, også når den feiler underveis. Forsøket lagres før fila hentes, så en
// feil gir ikke nye forsøk hvert 5. minutt. Byttes miljøet (use), kan det prøves igjen der.
export const FULL_TRY = 24 * 3600e3 + 5 * 60e3; // eldre enn dette: siden sier at NOTAM kan være utdatert
const MAX_NOTAMS = 20000;
const MIN_SHARE = 0.5;
// Ugyldige poster (ikke JSON, eller uten id) i en ellers hel fil: høyst 5 eller 0,1 % (det største), og aldri mer enn
// en tidel av postene, før fila regnes som feil
const tooBad = (bad, seen) => bad > Math.max(5, Math.floor((seen + bad) * 0.001)) || bad * 10 > seen + bad;
// Svaret fra kilden har en status; noe annet enn «Success» er en feil, også med HTTP 200
const okStatus = (j) => j?.status == null || /^success$/i.test(String(j.status));

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS notams (gen INTEGER NOT NULL, id TEXT NOT NULL, fir TEXT, loc TEXT, starts INTEGER, ends INTEGER, x0 REAL, y0 REAL, x1 REAL, y1 REAL, data TEXT NOT NULL, PRIMARY KEY (gen, id))',
  'CREATE INDEX IF NOT EXISTS notams_loc ON notams (gen, loc)',
  'CREATE INDEX IF NOT EXISTS notams_fir ON notams (gen, fir)',
];
// Bare at oppsettet er ferdig huskes, ikke selve løftet: et løfte som deles mellom forespørsler, kan henge etter en kald
// start og la alle senere kall i isolatet vente.
const done = new WeakSet();
export async function ensureNotamSchema(db) {
  if (done.has(db)) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  done.add(db);
}

const ms = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : null; };
const code = (v) => (typeof v === 'string' && /^[A-Z0-9]{3,4}$/.test(v) ? v : null);
const text = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, n) : null);

function coordsOf(g, out = []) {
  if (!g || typeof g !== 'object') return out;
  if (Array.isArray(g.geometries)) for (const x of g.geometries) coordsOf(x, out);
  const walk = (c) => { if (Array.isArray(c) && typeof c[0] === 'number') { if (Number.isFinite(c[0]) && Number.isFinite(c[1])) out.push(c); } else if (Array.isArray(c)) c.forEach(walk); };
  walk(g.coordinates);
  return out;
}

/**
 * Sirkelen i Q-linjen (ICAO: «…/000/999/6833N01635E005», sentrum og radius i NM), eller null. Radius 999 eller
 * mer enn 100 NM gjelder hele regionen og tegnes ikke på kartet.
 */
export function qCircle(icao) {
  const m = /Q\)[^\n]*\/(\d{2})(\d{2})([NS])(\d{3})(\d{2})([EW])(\d{3})\s*$/m.exec(icao || '');
  if (!m) return null;
  const lat = (+m[1] + +m[2] / 60) * (m[3] === 'S' ? -1 : 1), lon = (+m[4] + +m[5] / 60) * (m[6] === 'W' ? -1 : 1), nm = +m[7];
  if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) || nm > 100) return null;
  return { lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4, nm };
}

// Et område med hjørner i teksten (E), som «685116N 0181833E - 685119N 0182158E - …»: [[lon, lat], …], eller null.
// Det første løpet med minst tre punkter etter hverandre brukes. Sirkler og enkeltpunkter står i circle.
const COORD = /(\d{2})(\d{2})(\d{2}(?:\.\d+)?)?([NS])\s*(\d{3})(\d{2})(\d{2}(?:\.\d+)?)?([EW])/g;
export function textArea(text) {
  const t = String(text || ''), runs = [];
  let run = [], end = -1;
  for (const m of t.matchAll(COORD)) {
    const lat = (+m[1] + +m[2] / 60 + (+m[3] || 0) / 3600) * (m[4] === 'S' ? -1 : 1);
    const lon = (+m[5] + +m[6] / 60 + (+m[7] || 0) / 3600) * (m[8] === 'W' ? -1 : 1);
    const gap = t.slice(end, m.index);
    // Et nytt løp når det står noe annet enn bindestrek, komma, parentes eller mellomrom mellom punktene
    if (end >= 0 && !/^[\s\-–,()]*$/.test(gap)) { runs.push(run); run = []; }
    if (lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) run.push([Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5]);
    end = m.index + m[0].length;
  }
  runs.push(run);
  const r = runs.find((x) => x.length >= 3);
  if (!r) return null;
  const pts = r.slice(0, 200);
  // Siste punkt likt det første (lukket) tas bort
  const [a, z] = [pts[0], pts.at(-1)];
  if (pts.length > 3 && a[0] === z[0] && a[1] === z[1]) pts.pop();
  return pts;
}

/** En NOTAM fra kilden (en Feature i GeoJSON) til vårt format, eller null. */
export function fromFeature(f) {
  const core = f?.properties?.coreNOTAMData, n = core?.notam;
  if (!n || typeof n !== 'object') return null;
  const id = String(n.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
  if (!id) return null;
  const icao = (core.notamTranslation || []).find((t) => t?.type === 'ICAO')?.formattedText;
  const pts = coordsOf(f.geometry);
  const bb = pts.length ? pts.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [180, 90, -180, -90]) : null;
  return {
    id, series: text(n.series, 4), number: text(n.number, 12), type: text(n.type, 2),
    fir: code(n.affectedFir), loc: code(n.icaoLocation) || code(n.location),
    issued: ms(n.issued), updated: ms(n.lastUpdated), starts: ms(n.effectiveStart),
    ends: /^PERM/i.test(String(n.effectiveEnd || '')) ? null : ms(n.effectiveEnd), estimated: n.estimated === true || n.estimated === 'true',
    cancelled: ms(n.cancelationDate),
    schedule: text(n.schedule, 200), lower: text(n.lowerLimit, 12), upper: text(n.upperLimit, 12),
    qcode: text(n.selectionCode, 8), scope: text(n.scope, 4), purpose: text(n.purpose, 4), traffic: text(n.traffic, 4),
    text: text(n.text, 4000), icao: text(icao, 6000), bb,
  };
}

// Om NOTAM-en hører til landene i oppsettet (ICAO-prefiks på stedet eller regionen)
export const wanted = (x, prefixes) => prefixes.some((p) => (x.loc && x.loc.startsWith(p)) || (x.fir && x.fir.startsWith(p)));

/**
 * Leser objektene i en lang JSON-strøm som ligger rett i en liste (som features i GeoJSON), ett om gangen, uten å holde
 * hele fila i minnet. onObject får teksten til hvert objekt. Kaster når strømmen slutter før JSON-en er lukket
 * (avkortet fil), så en halv fil aldri blir en ny generasjon.
 */
export async function scanArrayObjects(stream, onObject) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  const stack = []; // '[' eller '{'
  let inStr = false, esc = false, cap = null, capDepth = -1, opened = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      if (!opened || stack.length || inStr || cap !== null) throw new NotamError('fila er avkortet');
      break;
    }
    let from = 0;
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{' || ch === '[') {
        if (ch === '{' && cap === null && stack[stack.length - 1] === '[') { cap = ''; from = i; capDepth = stack.length; }
        stack.push(ch);
        opened = true;
      } else if (ch === '}' || ch === ']') {
        stack.pop();
        if (ch === '}' && cap !== null && stack.length === capDepth) {
          const s = cap + value.slice(from, i + 1);
          cap = null; capDepth = -1;
          await onObject(s);
        }
      }
    }
    if (cap !== null) { cap += value.slice(from); from = 0; if (cap.length > 2e6) throw new NotamError('en NOTAM er for stor'); }
  }
}

// Strømmen fra en fil som kan være pakket med gzip
async function maybeGunzip(res) {
  const reader = res.body.getReader();
  const first = await reader.read();
  const head = first.value || new Uint8Array();
  const rest = new ReadableStream({
    start(c) { if (head.length) c.enqueue(head); },
    async pull(c) { const { value, done } = await reader.read(); if (done) c.close(); else c.enqueue(value); },
    cancel() { reader.cancel(); },
  });
  return head[0] === 0x1f && head[1] === 0x8b ? rest.pipeThrough(new DecompressionStream('gzip')) : rest;
}

async function api(cfg, token, params, { fetcher }) {
  const u = new URL(cfg.api.toString().replace(/\/$/, '') + '/v1/notams');
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  const r = await fetcher(u.toString(), { headers: { Authorization: `Bearer ${token}`, nmsResponseFormat: 'GEOJSON', Accept: 'application/json' }, signal: AbortSignal.timeout(60000) });
  if (r.status === 429) { await r.body?.cancel?.(); throw new NotamError('for mange kall (429)'); }
  if (!r.ok) { await r.body?.cancel?.(); throw new NotamError(`svarte ${r.status}`); }
  return r;
}

const insert = (db, gen, x) => db.prepare('INSERT INTO notams (gen, id, fir, loc, starts, ends, x0, y0, x1, y1, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (gen, id) DO UPDATE SET fir = excluded.fir, loc = excluded.loc, starts = excluded.starts, ends = excluded.ends, x0 = excluded.x0, y0 = excluded.y0, x1 = excluded.x1, y1 = excluded.y1, data = excluded.data')
  .bind(gen, x.id, x.fir, x.loc, x.starts, x.ends, x.bb?.[0] ?? null, x.bb?.[1] ?? null, x.bb?.[2] ?? null, x.bb?.[3] ?? null, JSON.stringify(x));

/** Full henting: hele klassen som én fil, bare landene i oppsettet, som ny generasjon. */
export async function fullSync(env, cfg, token, { now = Date.now(), fetcher = fetch } = {}) {
  const db = env.AIRSPACE_DB;
  const before = (await getKv(db, 'notam_state'))?.value || {};
  await putKv(db, 'notam_state', { ...before, fullTry: { at: now, use: cfg.use } }, now);
  // allowRedirect=false: svaret har adressen til fila (absolutt, eller relativ til API-et), gyldig i 5 minutter
  const r = await api(cfg, token, { classification: 'INTERNATIONAL', allowRedirect: false }, { fetcher });
  const j = await r.json().catch(() => null);
  if (!okStatus(j)) throw new NotamError('kilden svarte med feilstatus');
  const ref = typeof j?.data?.url === 'string' ? j.data.url : (typeof j?.data === 'string' ? j.data : '');
  if (!ref) throw new NotamError('fikk ingen adresse til fila');
  // Relativ adresse: «/nmsapi/v1/content/…» (fra roten) eller «/v1/content/…» (fra API-et)
  const base = cfg.api.toString().replace(/\/$/, '');
  const apiPath = cfg.api.pathname.replace(/\/$/, '');
  const url = new URL(!ref.startsWith('/') ? ref : apiPath && ref.startsWith(apiPath + '/') ? cfg.api.origin + ref : base + ref);
  if (url.protocol !== 'https:') throw new NotamError('adressen til fila er ikke https');
  const sameHost = url.host === cfg.api.host;
  const file = await fetcher(url.toString(), { headers: sameHost ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(120000) });
  if (!file.ok || !file.body) { await file.body?.cancel?.(); throw new NotamError(`fila svarte ${file.status} (${url.pathname.split('/').slice(0, -1).join('/')})`); }

  const state = (await getKv(db, 'notam_state'))?.value || {};
  const gen = (state.gen || 0) + 1;
  await db.prepare('DELETE FROM notams WHERE gen = ?').bind(gen).run();
  let seen = 0, kept = 0, bad = 0, dup = 0, batch = [], newest = 0;
  const flush = async () => { if (batch.length) { await db.batch(batch); batch = []; } };
  try {
    await scanArrayObjects(await maybeGunzip(file), async (s) => {
      // Ugyldige poster telles: noen få tåles og står i tilstanden (bad), mange gjør fila ugyldig
      let f; try { f = JSON.parse(s); } catch { bad++; return; }
      const x = fromFeature(f);
      if (!x) { bad++; return; }
      seen++;
      if (x.updated > newest) newest = x.updated;
      if (!wanted(x, cfg.prefixes) || x.cancelled) return;
      if (++kept > MAX_NOTAMS) throw new NotamError('for mange NOTAM');
      batch.push(insert(db, gen, x));
      if (batch.length >= 50) await flush();
    });
    await flush();
    if (!seen) throw new NotamError('fila hadde ingen NOTAM');
    if (tooBad(bad, seen)) throw new NotamError(`${bad} ugyldige NOTAM i fila`);
    // Kontrollen gjelder det som faktisk er lagret: samme id flere ganger blir én rad (ON CONFLICT), så antallet lest
    // fra fila kan være større enn generasjonen
    const got = await db.prepare('SELECT COUNT(*) AS n FROM notams WHERE gen = ?').bind(gen).first();
    dup = kept - (got?.n ?? 0);
    kept = got?.n ?? 0;
    if (!kept) throw new NotamError('ingen NOTAM ble lagret');
    // Mye færre NOTAM enn sist er trolig en feil hos kilden: den forrige generasjonen beholdes. Gir neste fulle henting
    // omtrent like få, er nedgangen ekte og tas i bruk, så tjenesten ikke blir stående fast.
    if (state.use === cfg.use && state.n >= 50 && kept < state.n * MIN_SHARE && !(state.few && kept >= state.few.kept * 0.8)) {
      await putKv(db, 'notam_state', { ...((await getKv(db, 'notam_state'))?.value || state), few: { at: now, kept } }, now);
      throw new NotamError(`bare ${kept} NOTAM (sist ${state.n})`);
    }
  } catch (e) {
    // Ingenting av en halv generasjon blir liggende
    await db.prepare('DELETE FROM notams WHERE gen = ?').bind(gen).run();
    throw e;
  }
  // Fila kan være laget en stund før den hentes: endringene tas fra den nyeste endringen i fila, ikke fra nå
  const from = newest && newest < now ? Math.max(newest, now - 23 * 3600e3) : now;
  const { few: _few, ...rest } = state;
  const next = { ...rest, gen, fullAt: now, deltaAt: from, syncAt: now, fileAt: newest || null, n: kept, seen, bad, dup, use: cfg.use };
  await putKv(db, 'notam_state', next, now);
  await db.prepare('DELETE FROM notams WHERE gen <> ?').bind(gen).run();
  return { kind: 'full', n: kept, seen, dup };
}

/** Endringer siden forrige henting, med overlapp. */
export async function deltaSync(env, cfg, token, { now = Date.now(), fetcher = fetch } = {}) {
  const db = env.AIRSPACE_DB;
  const state = (await getKv(db, 'notam_state'))?.value || {};
  const since = new Date(state.deltaAt - OVERLAP).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const r = await api(cfg, token, { lastUpdatedDate: since }, { fetcher });
  // Et svar som ikke er JSON, eller som mangler lista, er en feil og ikke «ingen endringer»: markøren blir stående, så
  // neste kall henter fra samme sted
  const j = await r.json().catch(() => null);
  if (!Array.isArray(j?.data?.geojson) || !okStatus(j)) throw new NotamError('endringene hadde ugyldig svar');
  const list = j.data.geojson;
  // En ugyldig post i endringene gjør hele svaret ugyldig: markøren blir stående, og det hentes på nytt om 5 minutter.
  // En tom liste er gyldig (ingen endringer).
  const parsed = list.map(fromFeature);
  if (parsed.some((x) => !x)) throw new NotamError(`${parsed.filter((x) => !x).length} ugyldige NOTAM i endringene`);
  let up = 0, gone = 0;
  const stmts = [];
  for (const x of parsed) {
    if (!wanted(x, cfg.prefixes)) continue;
    if (x.cancelled && x.cancelled <= now) { stmts.push(db.prepare('DELETE FROM notams WHERE gen = ? AND id = ?').bind(state.gen, x.id)); gone++; } else { stmts.push(insert(db, state.gen, x)); up++; }
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  const n = (await db.prepare('SELECT count(*) AS n FROM notams WHERE gen = ?').bind(state.gen).first())?.n ?? null;
  await putKv(db, 'notam_state', { ...state, deltaAt: now, syncAt: now, n }, now);
  return { kind: 'delta', changed: up, removed: gone, n };
}

/** Kjøres hvert 5. minutt: full henting når det trengs, ellers endringene. Kaster aldri. */
export async function sync(env, { now = Date.now(), fetcher = fetch } = {}) {
  const db = env.AIRSPACE_DB;
  const raw = (await getKv(db, 'notam'))?.value;
  if (!raw?.sync) return { skipped: 'av' };
  let out;
  try {
    const cfg = { ...notamConfig(raw, env), prefixes: (Array.isArray(raw.prefixes) ? raw.prefixes : ['EN', 'ES', 'EF']).filter((p) => /^[A-Z]{1,4}$/.test(p)) };
    await ensureNotamSchema(db);
    const state = (await getKv(db, 'notam_state'))?.value || {};
    const token = await getToken(cfg, { fetcher });
    const sameUse = state.use === cfg.use;
    const needFull = !state.gen || !sameUse || !state.fullAt || now - state.fullAt > FULL_AGE || !state.deltaAt || now - state.deltaAt > DELTA_MAX;
    const tried = state.fullTry && state.fullTry.use === cfg.use && now - state.fullTry.at < FULL_TRY;
    if (needFull && tried) {
      // Full henting er alt prøvd dette døgnet. Har vi data fra samme miljø, og endringene ser langt nok tilbake,
      // fortsetter vi med dem. Ellers venter vi.
      if (state.gen && sameUse && state.deltaAt && now - state.deltaAt <= 24 * 3600e3 - OVERLAP * 2) out = { ok: true, at: now, ...(await deltaSync(env, cfg, token, { now, fetcher })) };
      else out = { ok: false, at: now, error: 'venter på neste fulle henting', waitUntil: state.fullTry.at + FULL_TRY };
    } else {
      out = { ok: true, at: now, ...(needFull ? await fullSync(env, cfg, token, { now, fetcher }) : await deltaSync(env, cfg, token, { now, fetcher })) };
    }
  } catch (e) {
    out = { ok: false, at: now, error: e instanceof NotamError ? e.message : (e?.name || 'Error') };
  }
  await putKv(db, 'notam_last', out, now);
  return out;
}

const overlaps = (r, b) => r.x0 != null && r.x1 >= b[0] && r.x0 <= b[2] && r.y1 >= b[1] && r.y0 <= b[3];

/**
 * Oppslaget for sidene: NOTAM som gjelder nå eller senere, for steder (locations) eller et område (bbox), og alltid
 * for regionene i firs. Gir available: false med en grunn når NOTAM ikke kan vises (av, testmiljø, aldri hentet).
 */
export async function notams(db, { bbox, locations = [], firs = [], now = Date.now() } = {}) {
  const raw = (await getKv(db, 'notam'))?.value;
  const state = (await getKv(db, 'notam_state'))?.value;
  const last = (await getKv(db, 'notam_last'))?.value || null;
  // Når NOTAM sist ble oppdatert fra kilden (full henting eller endringer)
  const updatedAt = state?.syncAt ?? state?.deltaAt ?? null;
  // Krediteringen og merknaden står i oppsettet (app_kv «notam»: credit, notice), aldri i koden
  const credit = raw?.credit && typeof raw.credit.label === 'string' ? { label: raw.credit.label, href: /^https:\/\//.test(raw.credit.href || '') ? raw.credit.href : null } : null;
  const notice = typeof raw?.notice === 'string' ? raw.notice : 'NOTAM kan mangle eller være utdatert. Offisielle NOTAM gjelder alltid.';
  const base = { updatedAt, stale: !updatedAt || now - updatedAt > STALE, lastError: last && !last.ok ? last.error : null, credit, notice };
  if (!raw?.show) return { available: false, reason: 'NOTAM vises ikke ennå', ...base, notams: [] };
  if (state?.use !== 'prod') return { available: false, reason: 'bare testdata', ...base, notams: [] };
  if (!state?.gen) return { available: false, reason: 'NOTAM er ikke hentet ennå', ...base, notams: [] };
  await ensureNotamSchema(db);
  const locs = locations.filter((x) => code(x)).slice(0, 30), fs = firs.filter((x) => code(x)).slice(0, 6);
  const parts = [];
  if (locs.length) parts.push(`loc IN (${locs.map(() => '?').join(',')})`);
  if (fs.length) parts.push(`(fir IN (${fs.map(() => '?').join(',')}) AND loc IN (${fs.map(() => '?').join(',')}))`);
  if (bbox) parts.push('(x1 >= ? AND x0 <= ? AND y1 >= ? AND y0 <= ?)');
  if (!parts.length) return { available: true, ...base, notams: [] };
  const args = [...locs, ...fs, ...fs, ...(bbox ? [bbox[0], bbox[2], bbox[1], bbox[3]] : [])];
  const { results } = await db.prepare(`SELECT data FROM notams WHERE gen = ? AND (ends IS NULL OR ends > ?) AND (${parts.join(' OR ')}) ORDER BY starts LIMIT 501`)
    .bind(state.gen, now, ...args).all();
  // Sjekklister (Q-kode KKKK: oversikt over gjeldende NOTAM) er ikke nyttige på kartet
  const checklist = (x) => x.qcode === 'QKKKK' || /^\s*CHECKLIST\b/.test(x.text || '');
  // Kanselleringer (NOTAMC) er bare beskjeden om at en annen NOTAM er borte, og meldinger uten ICAO-tekst er ikke NOTAM
  // (for eksempel rapporter om rullebanen): ingen av dem vises
  const notNotam = (x) => x.type === 'C' || /\bNOTAMC\b/.test(x.icao || '') || !x.icao;
  // Sluttiden er anslått når C) ender på EST (feltet fra kilden er ikke alltid satt)
  const est = (x) => x.estimated === true || /C\)\s*\d{10}\s*EST\b/.test(x.icao || '');
  const list = results.slice(0, 500).map((r) => { const x = JSON.parse(r.data); return { ...x, estimated: est(x), circle: qCircle(x.icao), area: textArea(x.text) }; }).filter((x) => !checklist(x) && !notNotam(x) && (!bbox || !x.bb || overlaps({ x0: x.bb[0], y0: x.bb[1], x1: x.bb[2], y1: x.bb[3] }, bbox)));
  return { available: true, ...base, truncated: results.length > 500, notams: list };
}
