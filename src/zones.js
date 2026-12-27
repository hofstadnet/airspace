// Sonene i luftrommet: fra formatet til kilden til vårt eget, og oppslag i dem. Uten nettverk og uten database, så
// det kan testes alene og brukes likt av hentingen (src/fetch.js) og oppslagene (src/index.js).
//
// En sone er:
//   { id, country, name, type, typeLabel, cls, lower, upper, lo, hi, loGnd, hiGnd, byNotam, onRequest, onDemand,
//     activity, poly: [[lon, lat], …], bb: [vest, sør, øst, nord] }
// lower og upper er grensene slik AIP skriver dem: { value, unit: 'FT' | 'M' | 'FL', ref: 'GND' | 'MSL' | 'STD' }.
// lo og hi er de samme grensene i hele meter. Over bakken (GND) er det meter over bakken, og loGnd/hiGnd sier det.

export const FT = 0.3048;

// Typene i formatet «enum-list» (en side med soner og typene som tall). Teksten er det vi viser.
const TYPES = [
  ['OTHER', 'Annet luftrom'], ['R', 'Restriksjonsområde'], ['D', 'Fareområde'], ['P', 'Forbudt område'],
  ['CTR', 'Kontrollsone'], ['TMZ', 'Transpondersone'], ['RMZ', 'Radiosone'], ['TMA', 'Terminalområde'],
  ['TRA', 'Midlertidig reservert område'], ['TSA', 'Midlertidig avsperret område'], ['FIR', 'Flygeinformasjonsregion'],
  ['UIR', 'Øvre flygeinformasjonsregion'], ['ADIZ', 'Identifikasjonssone'], ['ATZ', 'Flyplassens trafikksone'],
  ['MATZ', 'Militær trafikksone'], ['AWY', 'Luftvei'], ['MTR', 'Militær treningsrute'], ['ALERT', 'Varslingsområde'],
  ['WARNING', 'Advarselsområde'], ['PROTECTED', 'Beskyttet område'], ['HTZ', 'Helikoptersone'],
  ['GLIDING', 'Seilflysektor'], ['TRP', 'Transponderinnstilling'], ['TIZ', 'Trafikkinformasjonssone'],
  ['TIA', 'Trafikkinformasjonsområde'], ['MTA', 'Militært øvingsområde'], ['CTA', 'Kontrollområde'],
  ['ACC', 'Kontrollsektor'], ['ASRA', 'Område for luftsport'], ['LOW', 'Forbud mot lav overflyging'],
  ['MRT', 'Militær rute'], ['TFR', 'Rute til TSA/TRA'], ['VFR', 'VFR-sektor'], ['FIS', 'FIS-sektor'],
  ['LTA', 'Nedre trafikkområde'], ['UTA', 'Øvre trafikkområde'], ['MCTR', 'Militær kontrollsone'],
];
export const TYPE_LABEL = Object.fromEntries(TYPES);
const CLASSES = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const UNITS = { 0: 'M', 1: 'FT', 6: 'FL' };
const REFS = ['GND', 'MSL', 'STD'];
const ACTIVITIES = [null, 'fallskjerm', 'aerobatikk', 'flyklubb', 'mikrofly', 'hang- og paraglider'];

// Typer som ikke angår flyging nær bakken, eller som dekker hele land. De lagres ikke.
const SKIP = new Set(['FIR', 'UIR', 'ACC', 'FIS', 'UTA', 'AWY', 'TRP', 'VFR']);

// Kontrollert luftrom gir taket for oss
export const CONTROLLED = new Set(['CTR', 'TMA', 'CTA', 'MCTR', 'ATZ', 'MATZ']);

// Tekst som er UTF-8 lest som Latin-1 hos kilden («Ã\u0084» for Ä), rettes. Står Ã alene, har kilden mistet
// andre byte. Den eneste som forsvinner slik, er \u0085 (en linjeskiller), altså Å.
export function fixMojibake(s) {
  if (!/Ã/.test(s)) return s;
  return s.replace(/Ã([\u0080-\u00bf])/g, (_, b) => String.fromCharCode(0xc0 + (b.charCodeAt(0) - 0x80))).replace(/Ã(?![\u0080-\u00bf])/g, 'Å');
}
const clean = (s, n = 80) => fixMojibake(String(s ?? '')).replace(/[\u0000-\u001f\u0080-\u009f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

export function limit(l) {
  if (!l || typeof l !== 'object') return null;
  const value = Number(l.value), unit = UNITS[l.unit], ref = REFS[l.referenceDatum];
  if (!Number.isFinite(value) || !unit || !ref) return null;
  return { value: Math.round(value), unit, ref: unit === 'FL' ? 'STD' : ref };
}
// Grensen i meter. Flygenivå regnes med standardtrykk (1013 hPa), som AIP.
export const meters = (l) => Math.round(l.unit === 'M' ? l.value : l.unit === 'FL' ? l.value * 100 * FT : l.value * FT);

function ring(g) {
  if (!g || g.type !== 'Polygon' || !Array.isArray(g.coordinates?.[0])) return null;
  const out = [];
  for (const c of g.coordinates[0]) {
    if (!Array.isArray(c)) continue;
    const x = Number(c[0]), y = Number(c[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < -180 || x > 180 || y < -90 || y > 90) continue;
    const p = [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5];
    const q = out[out.length - 1];
    if (!q || q[0] !== p[0] || q[1] !== p[1]) out.push(p);
  }
  if (out.length > 1 && out[0][0] === out[out.length - 1][0] && out[0][1] === out[out.length - 1][1]) out.pop();
  return out.length >= 3 ? out : null;
}
export const bboxOf = (poly) => poly.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);

// Én sone fra kilden (formatet «enum-list») til vårt format, eller null når den mangler noe vi trenger
export function fromEnumList(a) {
  if (!a || typeof a !== 'object') return null;
  const t = TYPES[a.type];
  if (!t || SKIP.has(t[0])) return null;
  const poly = ring(a.geometry), lower = limit(a.lowerLimit), upper = limit(a.upperLimit);
  const name = clean(a.name);
  if (!poly || !lower || !upper || !name) return null;
  const country = String(Array.isArray(a.country) ? a.country[0] : a.country || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
  const id = String(a._id || a.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  if (!id) return null;
  return {
    id, country, name, type: t[0], typeLabel: t[1],
    cls: CLASSES[a.icaoClass] || null,
    lower, upper, lo: meters(lower), hi: meters(upper), loGnd: lower.ref === 'GND', hiGnd: upper.ref === 'GND',
    byNotam: !!a.byNotam, onRequest: !!a.onRequest, onDemand: !!a.onDemand,
    activity: ACTIVITIES[a.activity] || null,
    poly, bb: bboxOf(poly),
  };
}

// Strålemetoden: et punkt er inne når en stråle mot øst krysser kanten et oddetall ganger
export function inside(poly, lat, lon) {
  let inn = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inn = !inn;
  }
  return inn;
}
const inBox = (b, lat, lon) => lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3];

// Et punkt som ligger inne i sonen: midt mellom de to første kantene en linje vest–øst gjennom midten krysser
export function interiorPoint(poly) {
  const b = bboxOf(poly), lat = (b[1] + b[3]) / 2, xs = [];
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > lat) !== (yj > lat)) xs.push(((xj - xi) * (lat - yi)) / (yj - yi) + xi);
  }
  xs.sort((a, c) => a - c);
  return xs.length >= 2 ? { lat, lon: (xs[0] + xs[1]) / 2 } : null;
}

// Sonene over et punkt, laveste nedre grense først
export const zonesAt = (zones, lat, lon) => zones.filter((z) => inBox(z.bb, lat, lon) && inside(z.poly, lat, lon)).sort((a, b) => a.lo - b.lo);

// Laveste tak i kontrollert luftrom over punktet. Grenser over bakken kan ikke gjøres om til høyde over havet uten
// terrenget, så de tas med som de er og merkes.
export function ceilingAt(zones, lat, lon) {
  const z = zonesAt(zones, lat, lon).find((x) => CONTROLLED.has(x.type) && x.cls && x.cls !== 'G');
  return z ? { m: z.lo, gnd: z.loGnd, name: z.name, type: z.type, cls: z.cls, id: z.id, unconfirmed: !!z.unconfirmed } : null;
}

export const overlaps = (bb, box) => bb[2] >= box[0] && bb[0] <= box[2] && bb[3] >= box[1] && bb[1] <= box[3];
