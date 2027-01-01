// Den felles luftromstjenesten for hofstad.net (Worker hofstadnet-airspace).
//
// - scheduled: hver time hentes landene som er for gamle (src/refresh.js), og sammendraget sendes til statussiden
//   (src/status.js, binding STATUS).
// - AIP: den offisielle publikasjonen hentes side for side og retter sonene (src/aipfetch.js, src/aip.js).
// - NOTAM hvert 5. minutt (src/notams.js): endringer, og full henting én gang i døgnet. Vises bare fra produksjon.
// - Sikkerhetskopi av D1 hver natt til R2 (src/backup.js, bøtta airspace-backup).
// - AirspaceApi: RPC for Flylogg og Været over service binding (src/api.js, contracts/rpc/AirspaceApi.json).
// - fetch: det samme over nettet med token (src/http.js), for sider utenfor kontoen. Workeren har ingen adresse før
//   routes legges inn i wrangler.jsonc.
// Hva kilden heter, hvor den ligger og krediteringen står bare i D1 (app_kv «source»), og nøkkelen i hemmeligheten
// SOURCE_KEY. Logger har bare land, antall og status, aldri hvem som spør eller hvor.

import { WorkerEntrypoint } from 'cloudflare:workers';
import { ensureSchema, getKv } from './store.js';
import { report } from './status.js';
import { refresh } from './refresh.js';
import { aipStep } from './aipfetch.js';
import { probe, probeDue } from './notam.js';
import { sync as notamSync } from './notams.js';
import { box } from './contract.js';
import * as api from './api.js';
import { handle } from './http.js';
import { runBackup, backupDue } from './backup.js';

const NOTAM_CRON = '*/5 * * * *'; // samme som i wrangler.jsonc

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (e) {
      console.log(JSON.stringify({ msg: 'http', ok: false, error: e?.name || 'Error' }));
      return new Response('{"ok":false,"error":"feil i tjenesten"}', { status: 500, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }
  },
  async scheduled(event, env, ctx) {
    // Hvert 5. minutt: NOTAM (src/notams.js). Ellers: luftrommet hver time.
    if (event.cron === NOTAM_CRON) {
      ctx.waitUntil((async () => {
        // Sikkerhetskopien (src/backup.js) går før NOTAM i kjøringen kl. :20, så den ikke deler minne og tid med
        // hentingen av sonene (:40). Én gang i døgnet, fra kl. 02 UTC.
        if (backupDue(event.scheduledTime)) {
          try {
            const b = await runBackup(env, event.scheduledTime);
            if (!b.skipped) console.log(JSON.stringify({ msg: 'kopi', ok: true }));
          } catch (e) { console.log(JSON.stringify({ msg: 'kopi', ok: false, error: e?.name || 'Error' })); }
        }
        // Sammendraget sendes ved full henting og ved feil, og én gang til når hentingen går igjen etter en feil, så
        // statussiden ikke står med feilen til neste time
        const before = (await getKv(env.AIRSPACE_DB, 'notam_last').catch(() => null))?.value;
        const r = await notamSync(env, { now: event.scheduledTime });
        if (!r.skipped) console.log(JSON.stringify({ msg: 'notam', ok: r.ok, kind: r.kind || null, n: r.n ?? null, error: r.error || null }));
        if (r.kind === 'full' || r.ok === false || (before && before.ok === false && r.ok)) { const s = await report(env, event.scheduledTime); if (!s.skipped && !s.ok) console.log(JSON.stringify({ msg: 'status', ok: false, error: s.error })); }
      })());
      return;
    }
    ctx.waitUntil((async () => {
      try {
        await ensureSchema(env.AIRSPACE_DB);
        // AIP først: noen sider per kjøring, og en ny komplett utgave gjør at landet hentes på nytt (src/aipfetch.js)
        const a = await aipStep(env, { now: event.scheduledTime });
        if (!a.skipped) console.log(JSON.stringify({ msg: 'aip', countries: a }));
        const r = await refresh(env, { now: event.scheduledTime });
        console.log(JSON.stringify({ msg: 'henting', ok: r.ok, fresh: !!r.fresh, error: r.error || null, countries: r.countries || null, control: r.control || null }));
        // NOTAM: foreløpig bare målingen av dekningen (src/notam.js), høyst én gang i døgnet eller når det er bedt om det
        if (await probeDue(env.AIRSPACE_DB, event.scheduledTime)) {
          const p = await probe(env, { now: event.scheduledTime });
          console.log(JSON.stringify({ msg: 'notam-måling', ok: p.ok, error: p.error || null, asks: (p.asks || []).map((a) => ({ ok: a.ok, n: a.n ?? null })) }));
        }
        // Sammendraget til den felles statussiden (src/status.js)
        const s = await report(env, event.scheduledTime);
        if (!s.skipped && !s.ok) console.log(JSON.stringify({ msg: 'status', ok: false, error: s.error }));
      } catch (e) {
        console.log(JSON.stringify({ msg: 'henting', ok: false, error: e?.name || 'Error' }));
      }
    })());
  },
};

// Avsenderen er den som har en service binding hit. Bare Flylogg og Været skal ha den (README.md).
export class AirspaceApi extends WorkerEntrypoint {
  zones(args) { return api.zones(this.env.AIRSPACE_DB, args); }
  at(args) { return api.at(this.env.AIRSPACE_DB, args); }
  info() { return api.info(this.env.AIRSPACE_DB); }
  // Hvem man ringer: kontrollsonene og TIZ nær et punkt med tårnet eller AFIS-enheten, og hele lista per land
  contacts(args) { return api.contacts(this.env.AIRSPACE_DB, args); }
  units(args) { return api.units(this.env.AIRSPACE_DB, args); }
  // NOTAM for steder, regioner og et område. Gir available: false til NOTAM er hentet fra produksjon og slått på.
  async notams(args = {}) {
    try {
      const b = args.bbox ? box(args.bbox) : undefined;
      const list = (v) => (Array.isArray(v) ? v.map((x) => String(x).toUpperCase()) : []);
      return { ok: true, ...(await api.notams(this.env.AIRSPACE_DB, { bbox: b, locations: list(args.locations), firs: list(args.firs) })) };
    } catch (e) {
      if (e?.contract) return { ok: false, error: e.message };
      console.log(JSON.stringify({ msg: 'notam-oppslag', ok: false, error: e?.name || 'Error' }));
      return { ok: false, error: 'feil i tjenesten' };
    }
  }
}
