// Lagringen i D1 (binding AIRSPACE_DB). Tabellene lages av ensureSchema, så en ny database virker uten migrering.
//   app_kv  oppsettet (source, control) og hva som gjelder nå (current, check, last)
//   zones   sonene, én rad per sone og generasjon. Et land byttes ved å skrive en ny generasjon og så peke på den,
//           så et oppslag aldri ser et halvt land.

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS app_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS zones (country TEXT NOT NULL, gen INTEGER NOT NULL, id TEXT NOT NULL, x0 REAL NOT NULL, y0 REAL NOT NULL, x1 REAL NOT NULL, y1 REAL NOT NULL, lo INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (country, gen, id))',
  // Oppslaget spør bare på området (zonesIn), så indeksen starter med vestkanten
  'DROP INDEX IF EXISTS zones_box',
  'CREATE INDEX IF NOT EXISTS zones_area ON zones (x0, x1, y0, y1)',
];
// Én gang per database og isolat
const ready = new WeakMap();
export async function ensureSchema(db) {
  if (!ready.has(db)) ready.set(db, db.batch(SCHEMA.map((s) => db.prepare(s))).catch((e) => { ready.delete(db); throw e; }));
  return ready.get(db);
}

export async function getKv(db, k) {
  const r = await db.prepare('SELECT v, at FROM app_kv WHERE k = ?').bind(k).first();
  if (!r) return null;
  try { return { value: JSON.parse(r.v), at: r.at }; } catch { return null; }
}
export const putKv = (db, k, v, at = Date.now()) => db.prepare('INSERT INTO app_kv (k, v, at) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, at = excluded.at').bind(k, JSON.stringify(v), at).run();

// Hva som gjelder nå: { NO: { gen, at, n }, … }
export const current = async (db) => (await getKv(db, 'current'))?.value || {};

// Skriver et land som ny generasjon, peker på den og sletter de gamle
export async function replaceCountry(db, country, zones, now = Date.now()) {
  const cur = await current(db);
  const gen = (cur[country]?.gen || 0) + 1;
  const rows = zones.map((z) => db.prepare('INSERT INTO zones (country, gen, id, x0, y0, x1, y1, lo, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
    .bind(country, gen, z.id, z.bb[0], z.bb[1], z.bb[2], z.bb[3], z.lo, JSON.stringify(z)));
  await db.prepare('DELETE FROM zones WHERE country = ? AND gen = ?').bind(country, gen).run();
  for (let i = 0; i < rows.length; i += 50) await db.batch(rows.slice(i, i + 50));
  const next = { ...(await current(db)), [country]: { gen, at: now, n: zones.length } };
  await putKv(db, 'current', next, now);
  await db.prepare('DELETE FROM zones WHERE country = ? AND gen <> ?').bind(country, gen).run();
  return next[country];
}

// Sonene som overlapper et område [vest, sør, øst, nord], med nedre grense under maxLo meter
export async function zonesIn(db, box, { maxLo = 100000, limit = 2000 } = {}) {
  const cur = await current(db);
  // Bare området i spørringen (D1 tar høyst 100 parametere), og generasjonen som gjelder for hvert land etterpå
  const { results } = await db.prepare('SELECT country, gen, data FROM zones WHERE x1 >= ? AND x0 <= ? AND y1 >= ? AND y0 <= ? AND lo <= ? ORDER BY lo LIMIT ?')
    .bind(box[0], box[2], box[1], box[3], maxLo, limit * 2).all();
  return results.filter((r) => cur[r.country]?.gen === r.gen).slice(0, limit).map((r) => JSON.parse(r.data));
}
