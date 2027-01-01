// Henter sonene fra kilden. Adressen, formatet, landene og hvordan nøkkelen sendes står i oppsettet i D1
// (app_kv «source», se docs/oppsett.md), og nøkkelen i hemmeligheten SOURCE_KEY. Ingenting om brukerne sendes:
// hentingen er den samme hver natt, uansett hvem som bruker tjenesten.
import { fromEnumList } from './zones.js';
import { ALL } from './countries.js';

const PAGE_MAX = 25, TIMEOUT = 30000;
const FORMATS = { 'enum-list': fromEnumList };

export class SourceError extends Error {}
// Landet har flere sider enn det er igjen av budsjettet i denne kjøringen: det hentes helt ved neste kjøring i stedet
export class DeferError extends Error { constructor(total) { super(`trenger ${total} sider`); this.total = total; } }

export function checkConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new SourceError('kilden er ikke satt opp');
  let u;
  try { u = new URL(cfg.url); } catch { throw new SourceError('adressen i oppsettet er ugyldig'); }
  if (u.protocol !== 'https:') throw new SourceError('adressen må være https');
  if (!FORMATS[cfg.format]) throw new SourceError('ukjent format');
  const codes = (v) => (Array.isArray(v) ? v : []).map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  const countries = codes(cfg.countries);
  if (!countries.length) throw new SourceError('ingen land i oppsettet');
  // more: landene som hentes sjeldnere, etter de første. "*" er alle (src/countries.js).
  const more = (cfg.more === '*' ? ALL : codes(cfg.more)).filter((c) => !countries.includes(c));
  return {
    url: u, format: cfg.format, countries, more, auth: cfg.auth || {},
    pageSize: Math.min(Math.max(Number(cfg.pageSize) || 1000, 50), 1000),
    pagesPerRun: Math.min(Math.max(Number(cfg.pagesPerRun) || 30, 1), 40),
  };
}

// Alle sonene i ett land, side for side. Kaster ved første feil, så et halvt land aldri erstatter et helt. Har landet
// flere sider enn maxPages, kastes DeferError etter første side, så landet aldri hentes halvt. Sidesekvensen må være
// komplett: en tom side før den siste, eller et antall sider som endrer seg underveis, er en feil.
// Med onPage gis sonene videre side for side (og holdes ikke i minnet), ellers samlet i zones.
// pageSize gir færre soner per side enn oppsettet (land med store soner, se src/refresh.js), aldri flere.
export async function fetchCountry(cfg, key, country, { fetcher = fetch, maxPages = PAGE_MAX, onPage = null, pageSize = 0 } = {}) {
  const c = checkConfig(cfg), parse = FORMATS[c.format];
  const limit = pageSize ? Math.min(Math.max(Math.floor(pageSize), 50), c.pageSize) : c.pageSize;
  let zones = [], skipped = 0, n = 0, first = 0;
  const ids = new Set();
  for (let page = 1; page <= PAGE_MAX; page++) {
    const u = new URL(c.url);
    u.searchParams.set('country', country);
    u.searchParams.set('page', String(page));
    u.searchParams.set('limit', String(limit));
    const headers = { Accept: 'application/json', 'User-Agent': 'hofstadnet-airspace' };
    if (key && c.auth.header) headers[String(c.auth.header)] = key;
    if (key && c.auth.query) u.searchParams.set(String(c.auth.query), key);
    const r = await fetcher(u.toString(), { headers, signal: AbortSignal.timeout(TIMEOUT) });
    if (!r.ok) { await r.body?.cancel?.(); throw new SourceError(`kilden svarte ${r.status}`); }
    let j = await r.json();
    const items = Array.isArray(j?.items) ? j.items : null;
    if (!items) throw new SourceError('svaret har ingen liste');
    const total = Number(j.totalPages) || 1;
    // Siden kilden sier den har sendt, må være den som ble bedt om (samme side to ganger eller feil rekkefølge)
    if (j.page != null && Number(j.page) !== page) throw new SourceError(`fikk side ${Number(j.page) || '?'} for side ${page}`);
    j = null;
    if (page === 1 && total > PAGE_MAX) throw new SourceError('for mange sider');
    if (page === 1 && total > maxPages) throw new DeferError(total);
    if (page === 1) first = total;
    else if (total !== first) throw new SourceError(`antall sider endret seg (${first} → ${total})`);
    if (!items.length && page < total) throw new SourceError(`side ${page} av ${total} er tom`);
    const got = [];
    for (let i = 0; i < items.length; i++) { const z = parse(items[i]); items[i] = null; if (z) got.push(z); else skipped++; }
    // Samme sone to ganger (gjentatt side): da stemmer ikke antallet, og landet byttes ikke
    for (const z of got) { if (ids.has(z.id)) throw new SourceError('samme sone på flere sider'); ids.add(z.id); }
    n += got.length;
    if (onPage) await onPage(got); else zones = zones.concat(got);
    if (page >= total) return { zones, n, skipped, pages: page };
  }
  throw new SourceError('for mange sider');
}
