// Oppslagene bak RPC-en (AirspaceApi i src/index.js), uten Cloudflare-importer, så de kan testes i Node.
// Alle gir { ok: true, … } eller { ok: false, error } uten å kaste.
import { ensureSchema, getKv, current, zonesIn } from './store.js';
import { zonesAt, ceilingAt, overlaps } from './zones.js';
import { MAX_AGE, MORE_AGE } from './refresh.js';
import { box, point, NOTICE, MAX_BOX } from './contract.js';
import { contactsNear, unitFor, boxAround, CONTACT_TYPES, phone } from './contacts.js';

const s = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const url = (v) => { try { const u = new URL(v); return u.protocol === 'https:' ? u.toString() : null; } catch { return null; } };
const creditOf = (c = {}) => ({ label: s(c.label, 60), href: url(c.href), license: s(c.license, 40), licenseHref: url(c.licenseHref) });
const credit = async (db) => creditOf((await getKv(db, 'source'))?.value?.credit || {});
// Krediteringen for kontrollkilden, bare når svaret har ubekreftede soner derfra
async function controlCredit(db, zones) {
  if (!Array.isArray(zones) || !zones.some((z) => z.unconfirmed)) return null;
  const c = (await getKv(db, 'control'))?.value?.credit;
  return c ? creditOf(c) : null;
}
// Tidspunktet for den eldste hentingen, så appene kan si hvor ferske sonene er
// (bare landene i svaret når det har soner, ellers alle)
const oldest = (cur, zones) => {
  const only = Array.isArray(zones) && zones.length ? new Set(zones.map((z) => z.country)) : null;
  return Object.entries(cur).reduce((a, [c, v]) => ((!only || only.has(c)) && v?.at && (!a || v.at < a) ? v.at : a), null);
};
const strip = ({ poly, bb, ...z }) => z;

// Hvor godt et område er dekket, så appene aldri sier «ingen soner» når de ikke vet:
//   none     ingenting er hentet ennå
//   unknown  ingen hentede land dekker området (et land som ikke er hentet, eller hav langt fra land)
//   partial  svaret er avkortet, eller et land i området er gammelt eller feilet sist
//   full     ellers
// old: et land i området er mer enn dobbelt så gammelt som det skal være.
export function coverage({ cur, failed = {}, priority = [], box, zones = [], truncated = false, now = Date.now() }) {
  if (!Object.keys(cur).length) return { coverage: 'none', truncated, old: false };
  const over = new Set(zones.map((z) => z.country));
  for (const [c, v] of Object.entries(cur)) if (Array.isArray(v?.box) && overlaps(v.box, box)) over.add(c);
  if (!over.size) return { coverage: 'unknown', truncated, old: false };
  const old = [...over].some((c) => !cur[c]?.at || now - cur[c].at > 2 * (priority.includes(c) ? MAX_AGE : MORE_AGE));
  const bad = [...over].some((c) => failed[c] && (!cur[c]?.at || failed[c].at > cur[c].at));
  return { coverage: truncated || old || bad ? 'partial' : 'full', truncated, old };
}
async function coverageFor(db, cur, box, zones) {
  const [failed, source] = await Promise.all([getKv(db, 'failed'), getKv(db, 'source')]);
  const priority = Array.isArray(source?.value?.countries) ? source.value.countries : [];
  return coverage({ cur, failed: failed?.value || {}, priority, box, zones, truncated: !!zones.truncated });
}

async function run(db, fn) {
  try {
    await ensureSchema(db);
    const cur = await current(db);
    const body = await fn(cur);
    return { ok: true, at: oldest(cur, body.zones), credit: await credit(db), controlCredit: await controlCredit(db, body.zones), notice: NOTICE, maxBox: MAX_BOX, ...body };
  } catch (e) {
    if (e?.contract) return { ok: false, error: e.message };
    console.log(JSON.stringify({ msg: 'oppslag', ok: false, error: e?.name || 'Error' }));
    return { ok: false, error: 'feil i tjenesten' };
  }
}

// Sonene som overlapper et område. bbox: [vest, sør, øst, nord] i grader, høyst MAX_BOX hver vei.
export const zones = (db, { bbox, maxLo } = {}) => run(db, async (cur) => {
  const b = box(bbox);
  const lim = maxLo == null || maxLo === '' ? undefined : Number(maxLo);
  const found = await zonesIn(db, b, { maxLo: Number.isFinite(lim) ? lim : undefined });
  const zones = found.filter((z) => overlaps(z.bb, b));
  zones.truncated = found.truncated;
  return { zones, ...(await coverageFor(db, cur, b, zones)) };
});

// Sonene over et punkt (uten omriss) og laveste tak i kontrollert luftrom der
export const at = (db, { lat, lon } = {}) => run(db, async (cur) => {
  const p = point(lat, lon), b = [p.lon, p.lat, p.lon, p.lat];
  const near = await zonesIn(db, b);
  return { zones: zonesAt(near, p.lat, p.lon).map(strip), ceiling: ceilingAt(near, p.lat, p.lon), ...(await coverageFor(db, cur, b, near)) };
});

// Hvor ferske dataene er per land, siste henting og sammendraget fra kontrollen (for status og feilsøking)
export const info = (db) => run(db, async (cur) => {
  const [check, last, failed] = await Promise.all([getKv(db, 'check'), getKv(db, 'last'), getKv(db, 'failed')]);
  return { countries: cur, failed: failed?.value || {}, check: check?.value || {}, last: last?.value || null };
});
// ---------- Hvem man ringer (telefonlista fra AIP, src/contacts.js) ----------

export const CONTACT_NOTICE = 'Numrene er fra AIP. Sjekk AIP, NOTAM og lokale avtaler før du flyr. Mangler et nummer, finnes det ikke i AIP-utgaven vi har lest.';
const MAX_KM = 50;
// Telefonlista per land: { edition, at, units, links } fra app_kv «contacts:XX», eller null
// Numre som ikke står i AIP (for eksempel et nummer klubben har fått oppgitt), fra app_kv «contacts_extra»:
// { NO: { ENEV: [{ text, label, type? }] } }. De vises ved siden av AIP-numrene, merket med label, og aldri i stedet.
async function extraOf(db) {
  const v = (await getKv(db, 'contacts_extra'))?.value;
  return v && typeof v === 'object' ? v : {};
}
const extraPhones = (list, type) => (Array.isArray(list) ? list : []).filter((x) => !x?.type || x.type === type)
  .map((x) => { const p = phone(x?.text); return p ? { ...p, label: s(x.label, 40) || 'Annet nummer' } : null; }).filter(Boolean).slice(0, 4);
async function contactsOf(db, countries) {
  const out = {}, extra = await extraOf(db);
  for (const c of countries) {
    const r = await getKv(db, `contacts:${c}`);
    if (!r?.value) continue;
    const units = {};
    for (const [icao, list] of Object.entries(r.value.units || {})) {
      units[icao] = list.map((u) => {
        const ex = extraPhones(extra[c]?.[icao], u.type).filter((p) => !u.phones.some((x) => x.tel === p.tel));
        return ex.length ? { ...u, extra: ex } : u;
      });
    }
    out[c] = { ...r.value, units, at: r.at };
  }
  return out;
}
const sourceOf = (lists) => Object.fromEntries(Object.entries(lists).map(([c, v]) => [c, { edition: v.edition, at: v.at, units: Object.keys(v.units || {}).length }]));

// Kontrollsonene og TIZ nær et punkt, med enheten man ringer (eller null når nummeret mangler)
export const contacts = (db, { lat, lon, km } = {}) => run(db, async (cur) => {
  const p = point(lat, lon);
  const r = Math.min(MAX_KM, Math.max(0, Number.isFinite(Number(km)) && km !== null && km !== '' ? Number(km) : 10));
  const b = boxAround(p.lat, p.lon, r);
  const near = (await zonesIn(db, b)).filter((z) => CONTACT_TYPES.has(z.type) && overlaps(z.bb, b));
  const lists = await contactsOf(db, [...new Set(near.map((z) => z.country))]);
  const found = [];
  for (const z of near) { const c = contactsNear([z], lists[z.country], { ...p, km: r }); if (c.length) found.push({ ...c[0], country: z.country }); }
  const seen = new Set();
  const list = found.sort((a, b2) => a.km - b2.km).filter((c) => { const k = `${c.country} ${c.zone.type} ${c.zone.name.replace(/\s+\d+$/, '')}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return { km: r, contacts: list, sources: sourceOf(lists), contactNotice: CONTACT_NOTICE, ...(await coverageFor(db, cur, b, near)) };
});

// Alle enhetene i et land med sonene de har ansvaret for, og sonene uten nummer (for siden med telefonlista)
export const units = (db, { country = 'NO' } = {}) => run(db, async (cur) => {
  const c = String(country || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) throw Object.assign(new Error('ugyldig land'), { contract: true });
  const lists = await contactsOf(db, [c]);
  const list = lists[c] || null;
  const gen = cur[c]?.gen;
  const rows = gen ? (await db.prepare(`SELECT data FROM zones WHERE country = ? AND gen = ? AND json_extract(data, '$.type') IN (${[...CONTACT_TYPES].map(() => '?').join(', ')})`).bind(c, gen, ...CONTACT_TYPES).all()).results || [] : [];
  const byIcao = new Map(), missing = [], seen = new Set();
  for (const r of rows) {
    let z; try { z = JSON.parse(r.data); } catch { continue; }
    if (!CONTACT_TYPES.has(z.type)) continue;
    const base = z.name.replace(/\s+\d+$/, '');
    const key = `${z.type} ${base}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const zone = { name: base, type: z.type, typeLabel: z.typeLabel, cls: z.cls ?? null, lo: z.lo, hi: z.hi, loGnd: !!z.loGnd, hiGnd: !!z.hiGnd, bb: z.bb, poly: z.poly };
    const u = unitFor(z, list);
    if (!u) { missing.push(zone); continue; }
    const k = `${u.icao} ${u.type}`;
    if (!byIcao.has(k)) byIcao.set(k, { icao: u.icao, name: u.name, type: u.type, phones: u.phones, ...(u.extra ? { extra: u.extra } : {}), via: u.via, zones: [] });
    byIcao.get(k).zones.push(zone);
  }
  // Enheter uten sone hos kilden tas med, så lista er hel
  for (const [icao, us] of Object.entries(list?.units || {})) for (const u of us) {
    const k = `${icao} ${u.type}`;
    if (!byIcao.has(k)) byIcao.set(k, { icao, name: u.name, type: u.type, phones: u.phones, ...(u.extra ? { extra: u.extra } : {}), via: 'aip', zones: [] });
  }
  const sort = (a, b2) => a.name.localeCompare(b2.name, 'nb');
  return { country: c, units: [...byIcao.values()].sort(sort), missing: missing.sort(sort), sources: sourceOf(lists), contactNotice: CONTACT_NOTICE };
});

export { notams } from './notams.js';
