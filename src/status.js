// Sammendraget til den felles statussiden (hofstadnet-status/1, kopien i contracts/status/v1.json), sendt over service
// binding STATUS (Workeren hofstadnet-status, StatusIngest.report) etter hver kjøring. Uten bindingen sendes ingenting.
// Bare tilstander og tall: aldri land som feiler, kildenavn, adresser eller feiltekst.
import { getKv, current } from './store.js';
import { checkConfig } from './fetch.js';
import { MAX_AGE, MORE_AGE } from './refresh.js';
import { aipStatus } from './aipfetch.js';

const SLACK = 6 * 3600 * 1000; // en kjøring kan feile før et land regnes som gammelt

export async function snapshot(env, now = Date.now()) {
  const db = env.AIRSPACE_DB;
  const [raw, cur, last, nraw, nstate, nlast] = await Promise.all([getKv(db, 'source'), current(db), getKv(db, 'last'), getKv(db, 'notam'), getKv(db, 'notam_state'), getKv(db, 'notam_last')]);
  let cfg = null;
  try { cfg = raw?.value ? checkConfig(raw.value) : null; } catch { cfg = null; }
  const fresh = (list, max) => list.filter((c) => cur[c]?.at && now - cur[c].at <= max + SLACK).length;
  const main = cfg ? cfg.countries : [], more = cfg ? cfg.more : [];
  const freshMain = fresh(main, MAX_AGE), freshMore = fresh(more, MORE_AGE);
  const ran = last?.value;
  // Jobben: aldri kjørt, gammel (et av de viktigste landene er for gammelt), feilet (siste kjøring), ellers ok
  const job = !cfg || !ran ? 'never' : freshMain < main.length ? 'late' : ran.ok === false ? 'failed' : 'ok';
  const zones = Object.values(cur).some((v) => v?.n > 0);
  const aip = await aipStatus(db, now).catch(() => null);
  const notam = nraw?.value?.sync ? notamJob(nstate?.value, nlast?.value, now) : null;
  const state = overall({ job, zones, notam, notamShown: !!nraw?.value?.show, aip: aip?.job ?? null });
  let rows = null;
  try { rows = (await db.prepare('SELECT count(*) AS n FROM zones').first())?.n ?? null; } catch { rows = null; }
  return {
    schema: 'hofstadnet-status/1', service: 'airspace', version: null, at: new Date(now).toISOString(),
    ok: state === 'ok', state,
    jobs: { airspace: job, ...(notam ? { notam } : {}), ...(aip ? { aip: aip.job } : {}) },
    sources: { total: main.length + more.length, fresh: freshMain + freshMore },
    // Kallene måles ikke ennå: null betyr «ikke målt», ikke null kall
    api_24h: { requests: null, errors: null, slow: null, avg_ms: null },
    slo_28d: {},
    errors: {},
    backup: null,
    size: { db_bytes: null, rows },
    // Detaljene per jobb (valgfritt felt i hofstadnet-status/1): når den sist gikk og lyktes, neste kjøring og antall
    detail: { jobs: [jobDetail(job, ran, cur, now), ...(nraw?.value?.sync ? [notamDetail(nstate?.value, nlast?.value, now)] : []), ...(aip ? [{ ...aip.detail, fetch: true, label: 'Kontroll mot AIP' }] : [])] },
  };
}

/**
 * Den samlede tilstanden. Kritiske deler når de er slått på: sonene alltid, NOTAM når de vises for sidene (show) og
 * hentes (sync), og AIP-kontrollen når den er satt opp. Alle friske gir ok. En kritisk del som er gammel, feiler eller
 * aldri har gått, gir degraded. Uten soner i det hele tatt er tjenesten down. NOTAM som hentes uten å vises (prøve),
 * teller ikke: sidene får dem ikke.
 */
export function overall({ job, zones, notam = null, notamShown = false, aip = null }) {
  if (job !== 'ok') return zones ? 'degraded' : 'down';
  if (notam && notamShown && notam !== 'ok') return 'degraded';
  if (aip && aip !== 'ok') return 'degraded';
  return 'ok';
}

// Neste kjøring: hver time kl. :40 (wrangler.jsonc)
export function nextRun(now) {
  const d = new Date(now);
  d.setUTCMinutes(40, 0, 0);
  if (d.getTime() <= now) d.setUTCHours(d.getUTCHours() + 1);
  return d.toISOString();
}
function jobDetail(state, ran, cur, now) {
  const iso = (t) => (Number.isFinite(t) ? new Date(t).toISOString() : null);
  const okAt = Object.values(cur).reduce((a, v) => (v?.at > a ? v.at : a), 0) || null;
  const res = Object.values(ran?.countries || {});
  const failed = res.filter((r) => !r.ok).length;
  return {
    id: 'airspace', state, last_at: iso(ran?.at), ok_at: iso(okAt), next_at: nextRun(now), ms: null,
    n: ran ? res.filter((r) => r.ok).length : null, every_h: 1,
    error: failed ? `${failed} land feilet${ran?.left ? `, ${ran.left} venter` : ''}` : null,
    // «Henter nå» på statussiden: jobben henter data, med et kort navn
    fetch: true, label: 'Luftrom',
  };
}

// NOTAM: endringene skal være under 30 minutter gamle (src/notams.js henter hvert 5. minutt)
const NOTAM_LATE = 30 * 60e3;
function notamJob(state, last, now) {
  if (!(state?.syncAt ?? state?.deltaAt)) return 'never';
  if (now - (state.syncAt ?? state.deltaAt) > NOTAM_LATE) return 'late';
  return last && !last.ok ? 'failed' : 'ok';
}
function notamDetail(state, last, now) {
  const iso = (t) => (Number.isFinite(t) ? new Date(t).toISOString() : null);
  const next = new Date(now); next.setUTCSeconds(0, 0); next.setUTCMinutes(next.getUTCMinutes() + 5 - (next.getUTCMinutes() % 5));
  return { id: 'notam', state: notamJob(state, last, now), last_at: iso(last?.at), ok_at: iso(state?.syncAt ?? state?.deltaAt), next_at: next.toISOString(), ms: null,
    n: Number.isInteger(state?.n) ? state.n : null, every_h: 0.08, error: last && !last.ok ? 'henting feilet' : null, fetch: true, label: 'NOTAM' };
}

/** Sender sammendraget. Gir { ok } eller { skipped }, og kaster aldri: statussiden skal ikke stoppe hentingen. */
export async function report(env, now = Date.now(), timeoutMs = 10000) {
  if (!env.STATUS?.report) return { skipped: 'ingen binding' };
  let timer;
  try {
    const snap = await snapshot(env, now);
    const r = await Promise.race([env.STATUS.report(snap), new Promise((_, no) => { timer = setTimeout(() => no(new Error('tidsavbrudd')), timeoutMs); })]);
    // Bare { ok: true } betyr at Status har godtatt og lagret rapporten. Avslag og tomt svar er feil.
    if (r?.ok !== true) return { ok: false, error: r?.ok === false ? `avvist: ${String(r.error || 'ukjent').slice(0, 80)}` : 'ingen kvittering' };
    return { ok: true, state: snap.state };
  } catch (e) {
    return { ok: false, error: e?.message === 'tidsavbrudd' ? 'tidsavbrudd' : (e?.name || 'Error') };
  } finally { clearTimeout(timer); }
}
