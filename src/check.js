// Automatisk kontroll mot en annen kilde (app_kv «control», se docs/oppsett.md). Kontrollkilden vises aldri: den
// brukes bare til å merke soner der kildene er uenige om klasse eller nedre grense, og til å finne soner som bare
// finnes i kontrollkilden. Appene ser fortsatt én tjeneste og én kilde.
import { bboxOf, interiorPoint, inside, CONTROLLED } from './zones.js';

const COMPARE = new Set([...CONTROLLED, 'R', 'P', 'D', 'TIZ', 'TIA', 'MTA', 'TSA', 'TRA']);
const LO_TOLERANCE = 50; // meter
const RELEVANT = 6000; // soner som starter over dette, angår ikke oss

// Navn uten skilletegn, aksenter og nummer på slutten: «EN-D404 Setermoen» og «END404 Setermoen» blir like, og
// delene «Evenes TMA 2» og «Evenes TMA» får samme stamme
// Navnenøkkelen for å finne samme sone i begge kildene. Områder med kode (EN-D451, END451, ENR112) matches på koden.
// Ellers ordene uten tall og uten «NOTAM», i alfabetisk rekkefølge, så «KIRKENES TMA WEST» og «Kirkenes West TMA» og
// delene av samme område («POLARIS CTA 14», «… 15») får samme nøkkel. Æ, ø og å skrives som a, o og a.
export function stem(s) {
  const t = String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/ø/g, 'o').replace(/æ/g, 'a').replace(/å/g, 'a').replace(/aa/g, 'a');
  const code = t.match(/\ben-?([dpr])\s?-?(\d{2,4}[a-z]?)\b/);
  if (code) return `en${code[1]}${code[2]}`;
  return t.split(/[^a-z0-9]+/).filter((w) => w && !/^\d+$/.test(w) && w !== 'notam').sort().join(' ');
}

// Kontrollkilden i formatet «props-m»: GeoJSON med navn, klasse og grenser i meter over havet i egenskapene
function fromPropsM(geo) {
  const out = [];
  for (const f of geo?.features || []) {
    const p = f?.properties || {}, g = f?.geometry || {};
    if (g.type !== 'Polygon' || !Array.isArray(g.coordinates?.[0])) continue;
    const poly = g.coordinates[0].filter((c) => Array.isArray(c) && Number.isFinite(+c[0]) && Number.isFinite(+c[1])).map(([x, y]) => [+x, +y]);
    const lo = Number(p['from (m amsl)']);
    if (poly.length < 3 || !Number.isFinite(lo) || typeof p.name !== 'string') continue;
    out.push({ name: p.name, stem: stem(p.name), cls: /^[A-G]$/.test(p.class) ? p.class : null, lo: Math.round(lo), poly, bb: bboxOf(poly) });
  }
  return out;
}
const FORMATS = { 'props-m': fromPropsM };

export async function fetchControl(cfg, { fetcher = fetch } = {}) {
  if (!cfg?.url || !FORMATS[cfg.format]) return null;
  const u = new URL(cfg.url);
  if (u.protocol !== 'https:') return null;
  const r = await fetcher(u.toString(), { headers: { Accept: 'application/json', 'User-Agent': 'hofstadnet-airspace' }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) { await r.body?.cancel?.(); throw new Error(`kontrollkilden svarte ${r.status}`); }
  const text = await r.text();
  if (text.length > 20 * 1024 * 1024) throw new Error('kontrollkilden er for stor');
  return FORMATS[cfg.format](JSON.parse(text));
}

// Sammenligner sonene i ett land med kontrollkilden. Merker sonene (z.check) og gir et sammendrag.
export function compare(zones, control) {
  const sum = { compared: 0, agree: 0, differs: [], unmatched: 0, onlyControl: [] };
  const stems = new Set();
  for (const z of zones) {
    delete z.check;
    stems.add(stem(z.name));
    if (!COMPARE.has(z.type) || z.lo > RELEVANT) continue;
    const p = interiorPoint(z.poly), s = stem(z.name);
    const cands = p ? control.filter((c) => c.stem === s && p.lon >= c.bb[0] && p.lon <= c.bb[2] && p.lat >= c.bb[1] && p.lat <= c.bb[3] && inside(c.poly, p.lat, p.lon)) : [];
    if (!cands.length) { sum.unmatched++; continue; }
    sum.compared++;
    // Over bakken: kontrollkilden skriver 0 for bakken, så bare «fra bakken» kan sammenlignes
    const ours = z.loGnd ? (z.lo === 0 ? 0 : null) : z.lo;
    const loHit = ours == null ? cands : cands.filter((c) => Math.abs(c.lo - ours) <= LO_TOLERANCE);
    if (!loHit.length) {
      z.check = { about: 'lo', other: cands[0].lo };
      sum.differs.push({ name: z.name, about: 'lo', ours: z.lo, other: cands[0].lo });
      continue;
    }
    if (CONTROLLED.has(z.type) && z.cls && !loHit.some((c) => !c.cls || c.cls === z.cls)) {
      z.check = { about: 'cls', other: loHit[0].cls };
      sum.differs.push({ name: z.name, about: 'cls', ours: z.cls, other: loHit[0].cls });
      continue;
    }
    sum.agree++;
  }
  const only = new Set();
  for (const c of control) if (c.lo <= RELEVANT && !stems.has(c.stem)) only.add(c.name);
  sum.onlyControl = [...only].sort().slice(0, 200);
  sum.differs = sum.differs.slice(0, 200);
  return sum;
}
