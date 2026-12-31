// Hvem man ringer før man flyr i en kontrollsone: tårnene og AFIS-enhetene fra AIP, koblet til sonene de har ansvaret
// for. Uten nettverk og uten database, så det kan testes alene.
//
// - Enhetene, med telefon, står i en tabell i AIP (format «units» i oppsettet, se docs/oppsett.md): én rad per enhet med
//   navn, type (TWR, AFIS …), telefonnumre og AFS-adressen, der de fire første bokstavene er stedet (ICAO).
// - Hvilken sone enheten har ansvaret for, står på flyplassens egen side (menysidene i oppsettet): enheten står rett
//   foran sonen (navn og type). Stedet kommer fra adressen til siden.
// - Sonene hos kilden kobles til enheten med navnet og typen, eller med navnet til enheten når flyplassens side mangler.
// Finnes ingen enhet, sier svaret det (unit: null), og sidene skal da si at nummeret mangler, aldri gjette.
import { words, farthest } from './aip.js';
import { inside } from './zones.js';

// Sonene der man ringer en enhet før man flyr, og hvilke enhetstyper som passer når navnet må brukes
export const CONTACT_TYPES = new Set(['CTR', 'TIZ', 'TIA', 'ATZ', 'MCTR', 'MATZ']);
const FITS = { CTR: ['TWR', 'APP'], MCTR: ['TWR', 'APP'], ATZ: ['TWR', 'AFIS'], MATZ: ['TWR', 'APP'], TIZ: ['AFIS', 'TWR'], TIA: ['AFIS', 'TWR', 'APP'] };

const SPAN = /<span class="SD"[^>]*?(?:\/>|>([\s\S]*?)<\/span>)<span class="sdParams"[^>]*>([^<]*)<\/span>/g;
const text = (s) => String(s || '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
  .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(+d).replace(/[<>]/g, '')).replace(/[A-Z_]+;[A-Z_0-9]+;\d+/g, '').replace(/\s+/g, ' ').trim();

/** Et telefonnummer som tekst og som tel:-verdi, eller null når det ikke ser ut som et nummer. */
export function phone(s) {
  const t = String(s || '').replace(/\(\s*\+?(\d{1,3})\s*\)/, '+$1').replace(/\s+/g, ' ').trim();
  if (!/^\+?[\d ()-]{6,24}$/.test(t)) return null;
  const digits = t.replace(/[^\d]/g, '');
  if (digits.length < 6 || digits.length > 15) return null;
  return { text: t.slice(0, 24), tel: (t.startsWith('+') ? '+' : '') + digits };
}

/** Formatet «units»: tabellen over enhetene. Gir [{ kind: 'unit', name, type, icao, phones: [{ text, tel }] }]. */
export function parseUnits(html) {
  const out = [], seen = new Set();
  for (const tr of String(html).match(/<tr\b[\s\S]*?<\/tr>/g) || []) {
    let name = null, type = null, icao = null;
    const phones = [];
    for (const m of tr.matchAll(SPAN)) {
      const [tab, field] = m[2].split(';');
      const v = text(m[1]);
      if (tab === 'TUNIT' && field === 'CUSTOM_ATT24' && !name) name = v.slice(0, 60);
      else if (tab === 'TUNIT' && field === 'CODE_TYPE' && !type) type = v.toUpperCase().slice(0, 10);
      else if (tab === 'TTEL_CONTACT' && field === 'TXT_PHONE') { const p = phone(v); if (p && phones.length < 4 && !phones.some((x) => x.tel === p.tel)) phones.push(p); }
      else if (tab === 'TONLINE_CONTACT' && field === 'TXT_URL' && !icao) { const a = /^([A-Z]{4})[A-Z]{4}$/.exec(v.trim()); if (a) icao = a[1]; }
    }
    if (!name || !type || !icao) continue;
    const key = `${icao} ${type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: 'unit', name, type, icao, phones });
  }
  return out;
}

/** Stedet (ICAO) fra adressen til en flyplassens side, eller null. */
export const icaoOfPage = (url) => /[./]([A-Z]{4})-[a-z]{2}-[A-Z]{2}\.html$/.exec(String(url || '').replace(/%20/g, ' '))?.[1] || null;

/**
 * Oppslagstabellen for et land fra områdene i AIP (parseUnits, og parseSd for flyplassene med icao og unit).
 * Gir { edition, units: { ICAO: [unit] }, links: { «ord i sonenavnet»: ICAO } }.
 */
export function buildContacts(areas, edition) {
  const units = {}, links = {};
  for (const a of areas || []) {
    if (a.kind === 'unit') (units[a.icao] ||= []).push({ name: a.name, type: a.type, phones: a.phones });
    else if (a.kind === 'name' && a.icao && a.unit && CONTACT_TYPES.has(a.type)) links[words(`${a.name} ${a.type}`)] ||= a.icao;
  }
  return { edition: edition || null, units, links };
}

const typeOf = (z) => (z.type === 'OTHER' ? null : z.type);
const pick = (list, type) => {
  for (const t of FITS[type] || []) { const u = list.find((x) => x.type === t); if (u) return u; }
  return null;
};

/** Enheten for en sone, { icao, name, type, phones, via: 'aip' | 'navn' }, eller null. */
export function unitFor(zone, contacts) {
  if (!contacts || !CONTACT_TYPES.has(typeOf(zone))) return null;
  const base = String(zone.name || '').replace(/\s+\d+$/, '');
  const icao = contacts.links?.[words(base)];
  if (icao && contacts.units?.[icao]) {
    const u = pick(contacts.units[icao], zone.type) || contacts.units[icao][0];
    return { icao, ...u, via: 'aip' };
  }
  // Uten flyplassens side: navnet på sonen uten typen mot navnet på enheten
  const w = words(base.replace(new RegExp(`\\b${zone.type}\\b`, 'i'), ''));
  if (!w) return null;
  for (const [ic, list] of Object.entries(contacts.units || {})) {
    const same = list.filter((u) => words(u.name) === w);
    const u = pick(same, zone.type);
    if (u) return { icao: ic, ...u, via: 'navn' };
  }
  return null;
}

const KM_PER_DEG = 111.32;
/** Sonene som trengs kontakt for, innen km fra punktet, nærmeste først, med enheten (eller null) og avstanden. */
export function contactsNear(zones, contacts, { lat, lon, km }) {
  const out = [];
  for (const z of zones) {
    if (!CONTACT_TYPES.has(typeOf(z)) || !Array.isArray(z.poly) || z.poly.length < 3) continue;
    const isIn = inside(z.poly, lat, lon);
    const d = isIn ? 0 : farthest([[lon, lat]], z.poly);
    if (d > km) continue;
    out.push({
      zone: { id: z.id, name: z.name, type: z.type, typeLabel: z.typeLabel, cls: z.cls ?? null, lo: z.lo, hi: z.hi, loGnd: !!z.loGnd, hiGnd: !!z.hiGnd, unconfirmed: !!z.unconfirmed },
      inside: isIn, km: Math.round(d * 10) / 10, unit: unitFor(z, contacts),
    });
  }
  // Samme sone i flere deler: bare den nærmeste
  const best = new Map();
  for (const c of out.sort((a, b) => a.km - b.km)) { const k = `${c.zone.type} ${words(c.zone.name.replace(/\s+\d+$/, ''))}`; if (!best.has(k)) best.set(k, c); }
  return [...best.values()];
}
export const boxAround = (lat, lon, km) => {
  const dy = km / 110.57, dx = km / (KM_PER_DEG * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));
  return [Math.max(-180, lon - dx), Math.max(-90, lat - dy), Math.min(180, lon + dx), Math.min(90, lat + dy)];
};
