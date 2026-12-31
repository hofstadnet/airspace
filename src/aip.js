// Kontroll mot AIP: luftrommet fra kilden sammenlignes med AIP for landene i oppsettet (app_kv «aip», se
// docs/oppsett.md), og AIP gjelder. Der AIP gir et rent omriss (bare hjørner, ingen buer eller grenser langs riksgrensen
// eller kysten), og høydene kan leses, rettes sonen etter AIP, og z.aip sier hva som er rettet. Der omrisset ikke kan
// gjenskapes, merkes sonen z.check = { about: 'aip' }, og appene sier «Avviker fra AIP, sjekk AIP». Områder i AIP som
// mangler hos kilden, legges til når de har et rent omriss og kjente høyder.
//
// Formatene heter etter formen:
//   sd-spans  sider der hvert felt står i et merket felt (verdien og navnet på feltet ved siden av), med høyder og klasse
//   rows      vanlige tabellrader: betegnelsen først i raden og hjørnene i teksten, uten høyder
// Uten nettverk og uten database, så det kan testes alene. Hentingen står i src/aipfetch.js.
import { bboxOf, meters, TYPE_LABEL, CONTROLLED } from './zones.js';

const KM_OK = 0.5; // avvik i km som ikke regnes
const MAX_PTS = 400;

// ---------- Lesing ----------

// Tekst fra siden: taggene fjernes, entitetene leses i én omgang (så &amp;lt; blir &lt; og ikke <), og < og > tas bort
const ENT = { nbsp: ' ', amp: '&', lt: '', gt: '', quot: '"', apos: "'" };
const unesc = (s) => String(s).replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '')
  .replace(/&(#\d+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCharCode(+e.slice(1)).replace(/[<>]/g, '') : ENT[e.toLowerCase()] ?? m))
  .replace(/\s+/g, ' ').trim();

/** Grader fra «685200N» eller «0181655E» (også med sekunder i desimal), eller null. */
export function deg(v) {
  const m = /^(\d{2,3}?)(\d{2})(\d{2}(?:[.,]\d+)?)?([NSEW])$/.exec(String(v).trim());
  if (!m) return null;
  const d = +m[1] + +m[2] / 60 + (m[3] ? +m[3].replace(',', '.') : 0) / 3600;
  return Math.round((m[4] === 'S' || m[4] === 'W' ? -d : d) * 1e5) / 1e5;
}
const latlon = (lat, lon) => {
  const a = deg(lat), b = deg(lon);
  return a == null || b == null || Math.abs(a) > 90 || Math.abs(b) > 180 ? null : [b, a];
};

// Ord i merknadene som betyr at omrisset ikke bare er rette linjer mellom hjørnene
const CURVED = /\b(circle|sirkel|arc|bue|radius|sector|sektor|border|grense|along|langs|coast|kyst)\b/i;

/** Én høyde fra feltene VAL/UOM/CODE, i vårt format, eller null når den ikke kan leses. */
export function sdLimit(val, uom, code) {
  const v = String(val || '').trim().toUpperCase(), u = String(uom || '').trim().toUpperCase(), c = String(code || '').trim().toUpperCase();
  if (v === 'GND' || v === 'SFC') return { value: 0, unit: 'FT', ref: 'GND' };
  if (v === 'MSL') return { value: 0, unit: 'FT', ref: 'MSL' };
  if (v === 'UNL') return { value: 999, unit: 'FL', ref: 'STD' };
  if (!/^\d+$/.test(v)) return null;
  if (u === 'FL') return { value: +v, unit: 'FL', ref: 'STD' };
  if (u !== 'FT' && u !== 'M') return null;
  return { value: +v, unit: u, ref: c === 'AGL' || c === 'GND' || c === 'SFC' || c === 'HEI' ? 'GND' : 'MSL' };
}

/**
 * Formatet «sd-spans». Gir områdene på siden: { name, code, kind, parts: [{ pts, curved, lower, upper, cls }] }.
 * Et område med kode (CODE_ID) er ett område med én del. Et område med bare navn (ENR 2.1 og flyplassene) kan ha flere
 * deler, hver med egne hjørner, høyder og klasse.
 */
export function parseSd(html) {
  const re = /<span class="SD"[^>]*?(?:\/>|>([\s\S]*?)<\/span>)<span class="sdParams"[^>]*>([^<]*)<\/span>/g;
  const out = [];
  let area = null, part = null, lat = null, vol = {}, unit = null;
  const close = () => {
    if (part && Object.keys(vol).length) {
      part.lower = sdLimit(vol.VAL_DIST_VER_LOWER, vol.UOM_DIST_VER_LOWER, vol.CODE_DIST_VER_LOWER);
      part.upper = sdLimit(vol.VAL_DIST_VER_UPPER, vol.UOM_DIST_VER_UPPER, vol.CODE_DIST_VER_UPPER);
    }
    vol = {};
  };
  const newPart = () => { close(); part = { pts: [], curved: false, lower: null, upper: null, cls: null }; area.parts.push(part); };
  for (const m of html.matchAll(re)) {
    const val = unesc(m[1] || '').replace(/[A-Z_]+;[A-Z_0-9]+;\d+/g, '').trim();
    const [tab, field] = m[2].split(';');
    // Enheten som står foran en sone på flyplassens side (AD 2.17), for telefonlista (src/contacts.js)
    if (tab === 'TUNIT' && field === 'CUSTOM_ATT24') { unit = val.slice(0, 60) || null; continue; }
    if (tab === 'TAIRSPACE' && (field === 'CODE_ID' || field === 'CUSTOM_ATT24')) {
      if (field === 'CUSTOM_ATT24' && area?.kind === 'code' && !area.name) { area.name = val; continue; }
      close();
      area = field === 'CODE_ID' ? { code: val, name: '', kind: 'code', parts: [] } : { code: null, name: val, kind: 'name', parts: [] };
      if (area.kind === 'name' && unit) area.unit = unit;
      unit = null;
      part = null;
      out.push(area);
      continue;
    }
    if (!area) continue;
    if (tab === 'TAIRSPACE' && field === 'TXT_LOCAL_TYPE') { area.type = val.toUpperCase(); continue; }
    if (tab === 'TAIRSPACE_VERTEX') {
      if (!part || part.done) newPart();
      if (field.startsWith('GEO_LAT')) { lat = val; if (field !== 'GEO_LAT') part.curved = true; }
      else if (field.startsWith('GEO_LONG') && lat) {
        const p = latlon(lat, val);
        lat = null;
        if (field !== 'GEO_LONG') part.curved = true;
        else if (p && part.pts.length < MAX_PTS) part.pts.push(p);
      } else if (CURVED.test(val)) part.curved = true;
      continue;
    }
    if (tab === 'TGEO_BORDER' && part) { part.curved = true; continue; }
    if (tab === 'TAIRSPACE_VOLUME') {
      if (!part) newPart();
      if (CURVED.test(val)) part.curved = true;
      if (!(field in vol)) vol[field] = val;
      part.done = true;
      continue;
    }
    if (tab === 'TAIRSPACE_LAYER_CLASS' && part && /^[A-G]$/.test(val)) part.cls = val;
  }
  close();
  for (const a of out) {
    for (const p of a.parts) {
      delete p.done;
      const f = p.pts[0], l = p.pts[p.pts.length - 1];
      if (p.pts.length > 3 && f[0] === l[0] && f[1] === l[1]) p.pts.pop();
    }
    a.parts = a.parts.filter((p) => p.pts.length || p.curved || p.lower || p.upper);
    // Uten hjørner på siden (sektorer og sirkler beskrevet i tekst): omrisset kan ikke sammenlignes
    if (!a.parts.length) a.parts.push({ pts: [], curved: true, lower: null, upper: null, cls: null });
  }
  return out;
}

/** Formatet «rows»: tabellrader som starter med betegnelsen (desig er et regulært uttrykk), uten høyder. */
export function parseRows(html, desig) {
  const start = new RegExp(`^(${desig})\\b`);
  const coord = /(\d{4}(?:\d{2}(?:[.,]\d+)?)?)\s?([NS])\s*(\d{5}(?:\d{2}(?:[.,]\d+)?)?)\s?([EW])/g;
  const out = [], seen = new Set();
  for (const tr of html.match(/<tr\b[\s\S]*?<\/tr>/g) || []) {
    const tx = unesc(tr);
    const m = start.exec(tx);
    if (!m || seen.has(m[1])) continue;
    const pts = [];
    for (const c of tx.matchAll(coord)) { const p = latlon(c[1] + c[2], c[3] + c[4]); if (p && pts.length < MAX_PTS) pts.push(p); }
    if (!pts.length) continue;
    seen.add(m[1]);
    const f = pts[0], l = pts[pts.length - 1];
    if (pts.length > 3 && f[0] === l[0] && f[1] === l[1]) pts.pop();
    out.push({ code: m[1], name: tx.slice(m[1].length, m[1].length + 60).replace(/\d{4,}.*$/, '').trim(), kind: 'code', parts: [{ pts, curved: CURVED.test(tx), lower: null, upper: null, cls: null }] });
  }
  return out;
}

// ---------- Nøkler ----------

/** Betegnelsen («EN-D404 …», «END404 …», «ESR1A …», «EFTRAA03 …») uten skilletegn og nuller foran tallet, eller null. */
export function desig(name) {
  const m = /^(E[A-Z])[- ]?(TSA|TRA|[DRPT])[- ]?([A-Z]?)0*(\d{1,4})([A-Z]?)\b/.exec(String(name || '').toUpperCase().trim());
  return m ? `${m[1]}${m[2]}${m[3]}${m[4]}${m[5]}` : null;
}
// Navnet uten aksenter, tall og skilletegn, ordene sortert: «Kirkenes West TMA» og «KIRKENES TMA WEST» blir like
export function words(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/å/g, 'a')
    .split(/[^a-z0-9]+/).filter((w) => w && !/^\d+$/.test(w) && w !== 'notam').sort().join(' ');
}

// ---------- Avstand ----------

const KX = (lat) => 111.32 * Math.cos((lat * Math.PI) / 180), KY = 110.57;
function segKm(p, a, b) {
  const kx = KX(p[1]);
  const px = p[0] * kx, py = p[1] * KY, ax = a[0] * kx, ay = a[1] * KY, bx = b[0] * kx, by = b[1] * KY;
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
const toEdge = (p, poly) => { let m = Infinity; for (let i = 0; i < poly.length; i++) m = Math.min(m, segKm(p, poly[i], poly[(i + 1) % poly.length])); return m; };
/** Lengste avstand i km fra et punkt i pts til kanten av poly. */
export const farthest = (pts, poly) => pts.reduce((m, p) => Math.max(m, toEdge(p, poly)), 0);
const round1 = (x) => Math.round(x * 10) / 10;

// ---------- Sammenligning ----------

const sameLimit = (a, b) => {
  if (!a || !b) return true; // kan ikke leses: ikke noe å si
  if (a.ref === 'GND' && b.ref === 'GND' && a.value === 0 && b.value === 0) return true;
  if (a.value === 0 && b.value === 0 && a.ref !== 'STD' && b.ref !== 'STD') return true; // bakken og havet
  if (a.unit === 'FL' && b.unit === 'FL') return a.value === b.value || (a.value >= 660 && b.value >= 660);
  return a.ref === b.ref && Math.abs(meters(a) - meters(b)) <= 5;
};
const pure = (p) => !p.curved && p.pts.length >= 3;
const label = (type) => TYPE_LABEL[type] || TYPE_LABEL.OTHER;

function withLimits(z, lower, upper) {
  if (lower) { z.lower = lower; z.lo = meters(lower); z.loGnd = lower.ref === 'GND'; }
  if (upper) { z.upper = upper; z.hi = meters(upper); z.hiGnd = upper.ref === 'GND'; }
}
function fix(z, part, { edition, name }) {
  const changed = [];
  if (pure(part) && (farthest(part.pts, z.poly) > KM_OK || farthest(z.poly, part.pts) > KM_OK)) { z.poly = part.pts.slice(); z.bb = bboxOf(z.poly); changed.push('omriss'); }
  if (part.lower && !sameLimit(part.lower, z.lower)) { withLimits(z, part.lower, null); changed.push('nedre grense'); }
  if (part.upper && !sameLimit(part.upper, z.upper)) { withLimits(z, null, part.upper); changed.push('øvre grense'); }
  if (part.cls && CONTROLLED.has(z.type) && part.cls !== z.cls) { z.cls = part.cls; changed.push('klasse'); }
  if (name && name !== z.name) { z.name = name; changed.push('navn'); }
  if (changed.length) { z.aip = { edition, changed }; delete z.check; delete z.unconfirmed; }
  else if (!z.check || z.check.about === 'only') { z.aip = { edition, changed: [] }; if (z.unconfirmed) { delete z.unconfirmed; delete z.check; } }
  return changed;
}

/**
 * Sammenligner sonene i ett land med områdene i AIP (fra parseSd/parseRows, hver med .type fra oppsettet når den er
 * kjent) og retter dem. Gir { zones, sum }. sum teller hva som stemte, ble rettet, ble lagt til og ble merket.
 */
export function applyAip(zones, areas, { country, edition, codes = [] } = {}) {
  const sum = { edition, compared: 0, agree: 0, fixed: [], added: [], flagged: [], notInAip: [] };
  const byDesig = new Map(), byWords = new Map();
  for (const z of zones) {
    if (z.aip) delete z.aip;
    if (z.check?.about === 'aip') delete z.check;
    const d = desig(z.name);
    if (d) (byDesig.get(d) || byDesig.set(d, []).get(d)).push(z);
    else (byWords.get(words(z.name)) || byWords.set(words(z.name), []).get(words(z.name))).push(z);
  }
  const removed = new Set(), extra = [], seenDesig = new Set();
  const flag = (z, other, km) => { z.check = { about: 'aip', other, was: km == null ? null : round1(km) }; sum.flagged.push(`${z.name}: ${other}${km == null ? '' : ` ${round1(km)} km`}`); };

  for (const a of areas) {
    if (a.kind === 'unit') continue; // enhetene (telefonlista), ikke luftrom
    if (a.kind === 'code') {
      const d = desig(a.code);
      if (!d) continue;
      seenDesig.add(d);
      const part = a.parts[0];
      const cands = byDesig.get(d) || [];
      const fullName = `${a.code.replace(/^(E[A-Z])([DRPT])/, '$1$2')} ${a.name}`.trim().toUpperCase().slice(0, 80);
      if (!cands.length) {
        if (pure(part) && part.lower && part.upper) {
          const type = a.type || (d[2] === 'T' ? 'MTA' : d[2]);
          const z = { id: `aip-${d.toLowerCase()}`, country, name: fullName, type, typeLabel: label(type), cls: null, byNotam: false, onRequest: false, onDemand: false, activity: null, poly: part.pts.slice(), bb: bboxOf(part.pts), aip: { edition, changed: ['lagt til'] } };
          withLimits(z, part.lower, part.upper);
          extra.push(z); sum.added.push(fullName);
        }
        continue;
      }
      sum.compared++;
      // Flere soner med samme betegnelse: den som ligner mest
      const score = (z) => (part.pts.length >= 3 ? farthest(part.pts, z.poly) : 0);
      const z = cands.slice().sort((x, y) => score(x) - score(y))[0];
      if (pure(part)) {
        // Navnet fra AIP når kilden har et annet område med samme betegnelse (et gammelt navn)
        const first = words(a.name.split(/\s+/)[0] || '');
        const nameDiffers = !!(part.lower && first && !words(z.name).split(' ').includes(first));
        const changed = fix(z, part, { edition, name: nameDiffers ? fullName : null });
        if (changed.length) sum.fixed.push(`${z.name}: ${changed.join(', ')}`); else sum.agree++;
      } else if (part.pts.length >= 3 && score(z) > KM_OK) flag(z, 'omriss', score(z));
      else {
        const changed = fix(z, { ...part, pts: [], curved: true }, { edition });
        if (changed.length) sum.fixed.push(`${z.name}: ${changed.join(', ')}`); else sum.agree++;
      }
      continue;
    }
    // Område med navn: én eller flere deler (TMA, CTA, CTR, TIZ)
    if (/\b(FIR|UIR|OCEANIC)\b/i.test(a.name)) continue;
    const types = a.type ? [a.type] : ['TMA', 'CTA'];
    let group = [], gtype = null;
    for (const t of types) {
      const g = (byWords.get(words(`${a.name} ${t}`)) || []).filter((z) => !removed.has(z) && (z.type === t || (t === 'CTA' && z.type === 'OTHER')));
      if (g.length) { group = g; gtype = t; break; }
    }
    if (!group.length) continue;
    // Et område som ligger over hele gruppen (samme navn, men et annet luftrom over), er ikke det samme
    const lows = a.parts.map((p) => (p.lower ? meters(p.lower) : 0));
    if (lows.length && Math.min(...lows) >= Math.max(...group.map((z) => z.hi)) - 5) continue;
    sum.compared++;
    const parts = a.parts.filter((p) => p.pts.length >= 3);
    if (!parts.length) continue;
    const allPure = parts.length === a.parts.length && parts.every((p) => pure(p) && p.lower && p.upper);
    // Hver del i AIP mot den sonen som ligner mest. En del som ligger langt fra alle (over 20 km), mangler hos kilden.
    const best = parts.map((p) => group.reduce((b, z) => { const k = farthest(p.pts, z.poly); return !b || k < b.k ? { z, k, p } : b; }, null));
    const near = best.filter((b) => b.k <= KM_OK), off = best.filter((b) => b.k > KM_OK && b.k <= 20), far = best.filter((b) => b.k > 20);
    // Ved rene omriss må også hver sone hos kilden passe med en del i AIP (ellers har kilden noe AIP ikke har)
    const extraZone = allPure && group.some((z) => !parts.some((p) => farthest(z.poly, p.pts) <= KM_OK));
    const limOk = near.every((b) => sameLimit(b.p.lower, b.z.lower) && sameLimit(b.p.upper, b.z.upper) && (!b.p.cls || b.p.cls === b.z.cls));
    if (!off.length && !far.length && !extraZone && limOk) { for (const z of group) z.aip = { edition, changed: [] }; sum.agree++; continue; }
    if (allPure) {
      // Hele området byttes med delene fra AIP
      const name = group[0].name.replace(/\s+\d+$/, '');
      for (const z of group) removed.add(z);
      parts.forEach((p, i) => {
        const z = { id: `aip-${words(a.name).replace(/\s+/g, '-')}-${gtype.toLowerCase()}-${i + 1}`.slice(0, 60), country, name, type: gtype, typeLabel: label(gtype), cls: p.cls || group[0].cls || null, byNotam: false, onRequest: false, onDemand: false, activity: null, poly: p.pts.slice(), bb: bboxOf(p.pts), aip: { edition, changed: ['omriss', 'høyder'] } };
        withLimits(z, p.lower, p.upper);
        extra.push(z);
      });
      sum.fixed.push(`${name}: byttet med ${parts.length} deler fra AIP`);
      continue;
    }
    // Ikke rene omriss: høyder og klasse rettes på delene som passer, avvik i omrisset merkes
    for (const b of near) {
      const changed = fix(b.z, { ...b.p, pts: [], curved: true }, { edition });
      if (changed.length) sum.fixed.push(`${b.z.name}: ${changed.join(', ')}`);
    }
    for (const b of off) if (b.z.check?.about !== 'aip') flag(b.z, 'omriss', b.k);
    if (far.length) sum.flagged.push(`${group[0].name.replace(/\s+\d+$/, '')}: ${far.length} del(er) i AIP mangler hos kilden`);
    if (!off.length && !far.length) sum.agree++;
  }
  // Soner med betegnelse i klassene AIP dekker, som ikke finnes i AIP
  const covered = new Set(codes);
  for (const [d, list] of byDesig) {
    if (seenDesig.has(d) || !covered.has(d.slice(0, 3)) && !covered.has(d.slice(0, 5))) continue;
    for (const z of list) { if (!z.unconfirmed) { flag(z, 'mangler', null); sum.notInAip.push(z.name); } }
  }
  const out = zones.filter((z) => !removed.has(z)).concat(extra);
  for (const k of ['fixed', 'added', 'flagged', 'notInAip']) sum[k] = sum[k].slice(0, 300);
  return { zones: out, sum };
}
