// Oppslagene bak RPC-en (AirspaceApi i src/index.js), uten Cloudflare-importer, så de kan testes i Node.
// Alle gir { ok: true, … } eller { ok: false, error } uten å kaste.
import { ensureSchema, getKv, current, zonesIn } from './store.js';
import { zonesAt, ceilingAt, overlaps } from './zones.js';
import { MAX_AGE, MORE_AGE } from './refresh.js';
import { box, point, NOTICE, MAX_BOX } from './contract.js';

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
export { notams } from './notams.js';
