// Oppslagene bak RPC-en (AirspaceApi i src/index.js), uten Cloudflare-importer, så de kan testes i Node.
// Alle gir { ok: true, … } eller { ok: false, error } uten å kaste.
import { ensureSchema, getKv, current, zonesIn } from './store.js';
import { zonesAt, ceilingAt, overlaps } from './zones.js';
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
export const zones = (db, { bbox, maxLo } = {}) => run(db, async () => {
  const b = box(bbox);
  const lim = maxLo == null || maxLo === '' ? undefined : Number(maxLo);
  return { zones: (await zonesIn(db, b, { maxLo: Number.isFinite(lim) ? lim : undefined })).filter((z) => overlaps(z.bb, b)) };
});

// Sonene over et punkt (uten omriss) og laveste tak i kontrollert luftrom der
export const at = (db, { lat, lon } = {}) => run(db, async () => {
  const p = point(lat, lon);
  const near = await zonesIn(db, [p.lon, p.lat, p.lon, p.lat]);
  return { zones: zonesAt(near, p.lat, p.lon).map(strip), ceiling: ceilingAt(near, p.lat, p.lon) };
});

// Hvor ferske dataene er per land, siste henting og sammendraget fra kontrollen (for status og feilsøking)
export const info = (db) => run(db, async (cur) => {
  const [check, last, failed] = await Promise.all([getKv(db, 'check'), getKv(db, 'last'), getKv(db, 'failed')]);
  return { countries: cur, failed: failed?.value || {}, check: check?.value || {}, last: last?.value || null };
});
