// Den daglige hentingen: alle landene i oppsettet, kontrollen mot den andre kilden, og så lagring land for land.
// En feil i ett land rører ikke det som er lagret for landet. Et svar med mye færre soner enn sist lagres ikke.
import { fetchCountry, SourceError } from './fetch.js';
import { fetchControl, compare } from './check.js';
import { getKv, putKv, current, replaceCountry } from './store.js';

export const MAX_AGE = 20 * 3600 * 1000;
const MIN_SHARE = 0.5;

export async function refresh(env, { now = Date.now(), fetcher = fetch, force = false } = {}) {
  const db = env.AIRSPACE_DB;
  const cfg = (await getKv(db, 'source'))?.value;
  const cur = await current(db);
  const countries = Array.isArray(cfg?.countries) ? cfg.countries.map(String) : [];
  const stale = countries.filter((c) => force || !cur[c] || now - cur[c].at > MAX_AGE);
  if (!cfg) return { ok: false, error: 'kilden er ikke satt opp' };
  if (!stale.length) return { ok: true, fresh: true };
  if (!env.SOURCE_KEY) return { ok: false, error: 'nøkkelen mangler' };

  const ctrlCfg = (await getKv(db, 'control'))?.value || null;
  let control = null, ctrlError = null;
  try { control = await fetchControl(ctrlCfg, { fetcher }); } catch (e) { ctrlError = e.message; }

  const result = { ok: true, at: now, countries: {} };
  const checks = (await getKv(db, 'check'))?.value || {};
  for (const c of stale) {
    try {
      const { zones, skipped } = await fetchCountry(cfg, env.SOURCE_KEY, c, { fetcher });
      const before = cur[c]?.n || 0;
      if (!zones.length || (before && zones.length < before * MIN_SHARE)) throw new SourceError(`bare ${zones.length} soner (sist ${before})`);
      if (control && (ctrlCfg.countries || ['NO']).includes(c)) checks[c] = { at: now, ...compare(zones, control) };
      const saved = await replaceCountry(db, c, zones, now);
      result.countries[c] = { ok: true, n: saved.n, skipped };
    } catch (e) {
      result.ok = false;
      result.countries[c] = { ok: false, error: e instanceof SourceError ? e.message : (e?.name || 'Error') };
    }
  }
  if (ctrlError) result.control = { ok: false, error: ctrlError };
  await putKv(db, 'check', checks, now);
  await putKv(db, 'last', result, now);
  return result;
}
