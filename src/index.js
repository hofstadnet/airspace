// Den felles luftromstjenesten for hofstad.net (Worker hofstadnet-airspace).
//
// - scheduled: hver time hentes landene som er for gamle (src/refresh.js), og sammendraget sendes til statussiden
//   (src/status.js, binding STATUS).
// - AirspaceApi: RPC for Flylogg og Været over service binding (src/api.js, contracts/rpc/AirspaceApi.json).
// - fetch: det samme over nettet med token (src/http.js), for sider utenfor kontoen. Workeren har ingen adresse før
//   routes legges inn i wrangler.jsonc.
// Hva kilden heter, hvor den ligger og krediteringen står bare i D1 (app_kv «source»), og nøkkelen i hemmeligheten
// SOURCE_KEY. Logger har bare land, antall og status, aldri hvem som spør eller hvor.

import { WorkerEntrypoint } from 'cloudflare:workers';
import { ensureSchema } from './store.js';
import { report } from './status.js';
import { refresh } from './refresh.js';
import * as api from './api.js';
import { handle } from './http.js';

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
    ctx.waitUntil((async () => {
      try {
        await ensureSchema(env.AIRSPACE_DB);
        const r = await refresh(env, { now: event.scheduledTime });
        console.log(JSON.stringify({ msg: 'henting', ok: r.ok, fresh: !!r.fresh, error: r.error || null, countries: r.countries || null, control: r.control || null }));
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
}
