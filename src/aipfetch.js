// Henter den offisielle publikasjonen (AIP) for et land, side for side over flere kjøringer, og lagrer områdene den
// beskriver i D1. src/refresh.js bruker dem til å rette og merke sonene (src/aip.js).
//
// Oppsettet står bare i D1 (app_kv «aip»), ikke her:
//   { pagesPerRun, countries: { XX: { index, current, pages: [{ path, format: 'sd'|'rows', type?, desig? }],
//     menu?: { path, match, format }, codes: [...] } } }
// index er siden som lister utgavene; current er et regulært uttrykk for teksten foran gjeldende utgave. Første lenke
// etter den er utgaven, og sidene ligger under mappen til den lenken.
//
// Tilstand per land i app_kv «aip:XX» { edition, base, pending, pages, complete, at, checkedAt, error } og områdene
// per side i «aip:XX:<n>».

import { parseSd, parseRows } from './aip.js';
import { parseUnits, icaoOfPage, buildContacts } from './contacts.js';
import { getKv, putKv } from './store.js';

export const CHECK_EVERY = 6 * 3600 * 1000; // så ofte indekssiden sjekkes for ny utgave
// Uten vellykket sjekk på så lenge regnes utgaven som ukjent: den kan være erstattet (en AIRAC-syklus er 28 dager)
export const AIP_LATE = 2 * 864e5;
export const AIP_STALE = 28 * 864e5;
const PAGES_PER_RUN = 8;

class AipError extends Error {}

const abs = (href, base) => new URL(href.replace(/\\/g, '/'), base).href;
const dirOf = (url) => url.replace(/[^/]*$/, '');

/** Finner gjeldende utgave på indekssiden: første lenke etter teksten i current. */
export function findEdition(html, pageUrl, current) {
  const m = new RegExp(current, 'i').exec(html);
  if (!m) throw new AipError('fant ikke gjeldende utgave');
  const a = /href="([^"]+)"/i.exec(html.slice(m.index));
  if (!a) throw new AipError('fant ikke lenken til utgaven');
  const link = abs(a[1].replace(/&amp;/g, '&'), pageUrl);
  return { edition: a[1].replace(/&amp;/g, '&').slice(0, 200), base: dirOf(link) };
}

/** Lenkene i en meny som passer match, relativt til menysiden. */
export function menuLinks(html, menuUrl, match) {
  const re = new RegExp(match), out = new Set();
  for (const m of html.matchAll(/href="([^"#]+)/gi)) if (re.test(m[1])) out.add(abs(m[1], menuUrl));
  return [...out];
}

async function get(fetcher, url) {
  const r = await fetcher(url, { headers: { Accept: 'text/html' }, redirect: 'follow' });
  if (!r.ok) throw new AipError(`svar ${r.status}`);
  return { html: await r.text(), url: r.url || url };
}

/** Områdene på én side, med typen fra oppsettet. */
export function parsePage(html, page) {
  if (page.format === 'units') return parseUnits(html);
  const areas = page.format === 'rows' ? parseRows(html, page.desig) : parseSd(html);
  // Flyplassens side: stedet fra adressen, så sonene kan kobles til enheten (src/contacts.js)
  const icao = page.url && /-AD-2/.test(page.url) ? icaoOfPage(page.url) : null;
  if (icao) for (const a of areas) if (a.kind === 'name' && a.unit) a.icao = icao;
  if (page.type) for (const a of areas) if (a.kind === 'code') a.type = page.type;
  return areas;
}

/** Ett steg for alle land: ny utgave sjekkes, og noen sider hentes. Returnerer hva som ble gjort. */
export async function aipStep(env, { now = Date.now(), fetcher = fetch } = {}) {
  const db = env.AIRSPACE_DB;
  const cfg = (await getKv(db, 'aip'))?.value;
  if (!cfg?.countries) return { skipped: true };
  let budget = cfg.pagesPerRun || PAGES_PER_RUN;
  const out = {};
  for (const [c, cc] of Object.entries(cfg.countries)) {
    const key = `aip:${c}`;
    const st = (await getKv(db, key))?.value || {};
    // Endres sidene i oppsettet, hentes utgaven på nytt (ellers ville nye sider vente til neste AIRAC-syklus)
    const sig = JSON.stringify([cc.pages, cc.menu || null]);
    try {
      if (!st.checkedAt || now - st.checkedAt >= CHECK_EVERY || (st.edition && !st.next && st.sig !== sig)) {
        if (budget <= 0) continue;
        budget--;
        const idx = await get(fetcher, cc.index);
        const ed = findEdition(idx.html, idx.url, cc.current);
        st.checkedAt = now; st.okAt = now;
        if (ed.edition !== st.edition || st.sig !== sig) {
          let pages = cc.pages.map((p) => ({ ...p, url: abs(p.path, ed.base) }));
          if (cc.menu) {
            if (budget <= 0) { await putKv(db, key, st, now); continue; }
            budget--;
            const menuUrl = abs(cc.menu.path, ed.base);
            const menu = await get(fetcher, menuUrl);
            pages = pages.concat(menuLinks(menu.html, menu.url, cc.menu.match).map((url) => ({ format: cc.menu.format || 'sd', url })));
          }
          // Ny utgave: alt hentes på nytt. Den forrige brukes til den nye er komplett.
          Object.assign(st, { next: ed.edition, base: ed.base, pending: pages, pages: 0, error: null, sig });
          await db.prepare('DELETE FROM app_kv WHERE k LIKE ?').bind(`aip-next:${c}:%`).run();
        }
      }
      let n = 0;
      while (st.pending?.length && budget > 0) {
        const page = st.pending[0];
        budget--;
        const got = await get(fetcher, page.url);
        await putKv(db, `aip-next:${c}:${st.pages}`, parsePage(got.html, page), now);
        st.pending.shift(); st.pages++; n++;
      }
      if (st.next && !st.pending?.length) {
        // Komplett: den nye utgaven erstatter den gamle
        await db.prepare('DELETE FROM app_kv WHERE k LIKE ?').bind(`aip:${c}:%`).run();
        await db.prepare("UPDATE app_kv SET k = 'aip:' || substr(k, 10) WHERE k LIKE ?").bind(`aip-next:${c}:%`).run();
        st.edition = st.next; st.complete = now; delete st.next;
        // Telefonlista for utgaven (enhetene og hvilke soner de har), lagret for seg så oppslagene er små
        const ar = await aipAreas(db, c, now, st);
        await putKv(db, `contacts:${c}`, buildContacts(ar?.areas, st.edition), now);
      }
      st.at = now; st.error = null;
      out[c] = { ok: true, edition: st.edition || null, next: st.next || null, fetched: n, left: st.pending?.length || 0 };
    } catch (e) {
      st.error = e instanceof AipError ? e.message : (e?.name || 'Error');
      st.at = now;
      // Prøv igjen ved neste kjøring, ikke først om 6 timer
      st.checkedAt = null;
      out[c] = { ok: false, error: st.error };
    }
    await putKv(db, key, st, now);
  }
  return out;
}

/** Områdene i gjeldende utgave for et land, eller null når ingen utgave er komplett. stale: utgaven er for gammel. */
export async function aipAreas(db, c, now = Date.now(), state = null) {
  const st = state || (await getKv(db, `aip:${c}`))?.value;
  if (!st?.edition) return null;
  // Utgaven er ikke bekreftet på lenge: den brukes ikke, så gamle data ikke vises som gjeldende
  if (now - (st.okAt || st.complete || 0) > AIP_STALE) return { edition: st.edition, stale: true, areas: [] };
  const { results } = await db.prepare('SELECT v FROM app_kv WHERE k LIKE ?').bind(`aip:${c}:%`).all();
  const areas = [];
  for (const r of results || []) { try { areas.push(...JSON.parse(r.v)); } catch { /* en ødelagt side hoppes over */ } }
  return { edition: st.edition, complete: st.complete, areas };
}

/** Tilstanden for statussiden: { job, detail }. Bare tall og faste ord. */
export async function aipStatus(db, now = Date.now()) {
  const cfg = (await getKv(db, 'aip'))?.value;
  const list = Object.keys(cfg?.countries || {});
  if (!list.length) return null;
  const st = await Promise.all(list.map(async (c) => (await getKv(db, `aip:${c}`))?.value || {}));
  const okAt = Math.min(...st.map((s) => s.okAt || 0));
  const job = st.some((s) => !s.edition) && !st.some((s) => s.okAt) ? 'never'
    : st.some((s) => !s.okAt || now - s.okAt > AIP_LATE) ? 'late'
      : st.some((s) => s.error) ? 'failed' : 'ok';
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  const stale = st.filter((s) => now - (s.okAt || s.complete || 0) > AIP_STALE).length;
  const failed = st.filter((s) => s.error).length;
  return { job, detail: { id: 'aip', state: job, last_at: iso(Math.max(...st.map((s) => s.at || 0))), ok_at: iso(okAt), next_at: null, ms: null,
    n: st.filter((s) => s.edition && now - (s.okAt || 0) <= AIP_STALE).length, every_h: 6,
    error: stale ? `${stale} land med utgått utgave` : failed ? `${failed} land feilet` : null } };
}
