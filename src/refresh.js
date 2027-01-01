// Hentingen hver time: landene i oppsettet. «countries» hentes når de er over 20 timer gamle, «more» når de er over
// 7 dager gamle, eldste først, og aldri flere sider enn pagesPerRun per kjøring (grensen for kall per kjøring i
// Workers). Et land som trenger flere sider enn det er igjen, hentes helt ved neste kjøring, så det aldri byttes
// halvt. Kontrollen mot den andre kilden gjøres for landene den dekker. En feil i ett land rører ikke det som er
// lagret for landet, og landet prøves tidligst igjen etter 6 timer. Et svar med mye færre soner enn sist lagres ikke.
// Svarer ikke kontrollkilden, beholdes landene den dekker i opptil 3 døgn, så sonene bare den har, ikke forsvinner.
// Forsøket på et land noteres før hentingen (failed, «avbrutt»). Stopper kjøringen underveis (for lite minne med store
// soner), står merket igjen: landet venter da dobbelt så lenge for hvert forsøk (6 t, 12 t, … høyst 7 d), og hentes
// med halvparten så mange soner per side. Sidestørrelsen som virket, huskes i app_kv page_size.
import { checkConfig, fetchCountry, SourceError, DeferError } from './fetch.js';
import { fetchControl, compare } from './check.js';
import { getKv, putKv, current, replaceCountry, beginCountry } from './store.js';
import { applyAip } from './aip.js';
import { aipAreas } from './aipfetch.js';

export const MAX_AGE = 20 * 3600 * 1000;
export const MORE_AGE = 7 * 864e5;
const RETRY = 6 * 3600 * 1000;
const RETRY_MAX = 7 * 864e5;
export const CRASHED = 'avbrutt';

/** Hvor lenge et land venter etter en feil: lenger for hvert forsøk som ble avbrutt. */
export function retryOf(f) {
  if (!f) return 0;
  if (f.error !== CRASHED) return RETRY;
  return Math.min(RETRY * 2 ** Math.max((f.tries || 1) - 1, 0), RETRY_MAX);
}
const MIN_SHARE = 0.5;
// Svarer ikke kontrollkilden, beholdes forrige utgave av landene den dekker (med sonene bare den har) i opptil så lenge
const CTRL_WAIT = 3 * 864e5;

/** Landene som skal hentes nå, i rekkefølge. */
export function due(c, cur, failed, now, force = false) {
  const age = (k) => (cur[k]?.at ? now - cur[k].at : Infinity);
  const ok = (k) => !(failed[k] && now - failed[k].at < retryOf(failed[k]));
  const pick = (list, max) => list.filter((k) => (force || age(k) > max) && (force || ok(k))).sort((a, b) => age(b) - age(a));
  return [...pick(c.countries, MAX_AGE), ...pick(c.more, MORE_AGE)];
}

export async function refresh(env, { now = Date.now(), fetcher = fetch, force = false } = {}) {
  const db = env.AIRSPACE_DB;
  const raw = (await getKv(db, 'source'))?.value;
  if (!raw) return { ok: false, error: 'kilden er ikke satt opp' };
  let cfg;
  try { cfg = checkConfig(raw); } catch (e) { return { ok: false, error: e.message }; }
  const cur = await current(db);
  const failed = (await getKv(db, 'failed'))?.value || {};
  const queue = due(cfg, cur, failed, now, force);
  // Et land med en ny, komplett AIP-utgave hentes på nytt med en gang, så rettelsene kommer med
  const aipCfg = (await getKv(db, 'aip'))?.value?.countries || {};
  const checks = (await getKv(db, 'check'))?.value || {};
  for (const c of Object.keys(aipCfg)) {
    if (queue.includes(c) || !(cfg.countries.includes(c) || cfg.more?.includes(c))) continue;
    const st = (await getKv(db, `aip:${c}`))?.value;
    if (st?.edition && st.complete && (checks[c]?.aip?.edition !== st.edition) && !(failed[c] && now - failed[c].at < retryOf(failed[c]))) queue.unshift(c);
  }
  if (!queue.length) {
    // Også en kjøring uten noe å hente, er en kjøring: sammendraget til Status (src/status.js) leser når jobben sist gikk
    const waiting = Object.keys(failed).length;
    await putKv(db, 'last', { ok: true, at: now, fresh: true, countries: {}, left: 0, ...(waiting ? { waiting } : {}) }, now);
    return { ok: true, fresh: true };
  }
  if (!env.SOURCE_KEY) return { ok: false, error: 'nøkkelen mangler' };

  const ctrlCfg = (await getKv(db, 'control'))?.value || null;
  const ctrlFor = new Set(ctrlCfg?.countries || ['NO']);
  let control = null, ctrlError = null;
  if (ctrlCfg && queue.some((c) => ctrlFor.has(c))) {
    try { control = await fetchControl(ctrlCfg, { fetcher }); } catch (e) { ctrlError = e.message; }
  }

  const result = { ok: true, at: now, countries: {}, left: 0 };
  const sizes = (await getKv(db, 'page_size'))?.value || {};
  let pages = 0;
  for (const c of queue) {
    if (pages >= cfg.pagesPerRun) { result.left++; continue; }
    // Forrige forsøk ble avbrutt: halvparten så store sider denne gangen
    const prev = failed[c]?.error === CRASHED ? failed[c] : null;
    const pageSize = prev ? Math.max(Math.floor((prev.size || cfg.pageSize) / 2), 50) : (sizes[c] || cfg.pageSize);
    failed[c] = { at: now, error: CRASHED, tries: (prev?.tries || 0) + 1, size: pageSize };
    await putKv(db, 'failed', failed, now);
    try {
      // Landet første i køen får hele budsjettet, de neste bare det som er igjen
      const maxPages = pages ? cfg.pagesPerRun - pages : Math.max(cfg.pagesPerRun, 25);
      const before0 = cur[c]?.n || 0;
      // Uten kontrollen ville sonene som bare finnes der (og rettelsene fra den), forsvinne fra landet til neste henting
      if (ctrlError && ctrlFor.has(c) && cur[c]?.at && now - cur[c].at < CTRL_WAIT) throw new SourceError('kontrollkilden svarte ikke, forrige utgave beholdes');
      if (!(control && ctrlFor.has(c)) && !aipCfg[c]) {
        // Uten kontroll skrives landet side for side, så store land ikke må ligge i minnet samtidig
        const w = await beginCountry(db, c);
        let got;
        try {
          got = await fetchCountry(raw, env.SOURCE_KEY, c, { fetcher, maxPages, pageSize, onPage: (zs) => w.add(zs) });
          if (before0 && got.n < before0 * MIN_SHARE) throw new SourceError(`bare ${got.n} soner (sist ${before0})`);
        } catch (e) { await w.abort(); throw e; }
        pages += got.pages || 1;
        const saved = await w.commit(now);
        delete failed[c];
        if (pageSize < cfg.pageSize) sizes[c] = pageSize; else delete sizes[c];
        result.countries[c] = { ok: true, n: saved.n, skipped: got.skipped };
        continue;
      }
      const got = await fetchCountry(raw, env.SOURCE_KEY, c, { fetcher, maxPages, pageSize });
      pages += got.pages || 1;
      const { zones, skipped } = got;
      const before = cur[c]?.n || 0;
      if (before && zones.length < before * MIN_SHARE) throw new SourceError(`bare ${zones.length} soner (sist ${before})`);
      let all = zones;
      if (control && ctrlFor.has(c)) {
        const { added, ...sum } = compare(zones, control, { addMissing: ctrlCfg.addMissing === true, country: c, verified: ctrlCfg.verified });
        checks[c] = { at: now, ...sum, added: added?.length || 0 };
        if (added?.length) all = zones.concat(added);
      }
      // Den offisielle publikasjonen går foran: omriss, høyder og klasse rettes der den gir et rent omriss
      if (aipCfg[c]) {
        const ar = await aipAreas(db, c, now);
        if (ar?.stale) checks[c] = { ...(checks[c] || { at: now }), aip: { at: now, edition: ar.edition, stale: true } };
        if (ar?.areas.length) {
          const { zones: fixed, sum } = applyAip(all, ar.areas, { country: c, edition: ar.edition, codes: aipCfg[c].codes || [] });
          all = fixed;
          checks[c] = { ...(checks[c] || { at: now }), aip: { at: now, ...sum, fixed: sum.fixed.length, added: sum.added.length, flagged: sum.flagged.length, notInAip: sum.notInAip.length, list: { fixed: sum.fixed.slice(0, 100), added: sum.added.slice(0, 100), flagged: sum.flagged.slice(0, 100), notInAip: sum.notInAip.slice(0, 100) } } };
        }
      }
      const saved = await replaceCountry(db, c, all, now);
      delete failed[c];
      if (pageSize < cfg.pageSize) sizes[c] = pageSize; else delete sizes[c];
      result.countries[c] = { ok: true, n: saved.n, skipped };
    } catch (e) {
      pages++;
      if (e instanceof DeferError) { if (prev) failed[c] = prev; else delete failed[c]; result.left++; continue; }
      result.ok = false;
      const error = e instanceof SourceError ? e.message : (e?.name || 'Error');
      failed[c] = { at: now, error };
      result.countries[c] = { ok: false, error };
    }
  }
  if (ctrlError) result.control = { ok: false, error: ctrlError };
  await putKv(db, 'check', checks, now);
  await putKv(db, 'failed', failed, now);
  await putKv(db, 'page_size', sizes, now);
  await putKv(db, 'last', result, now);
  return result;
}
