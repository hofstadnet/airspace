// Det appene kan sende inn over RPC-en, og teksten de alltid skal vise ved sonene (contracts/rpc/AirspaceApi.json)

export const MAX_BOX = 8; // grader, hver vei
export const NOTICE = 'Luftrommet kan være ufullstendig eller utdatert. AIP og NOTAM gjelder alltid.';

const fail = (message) => Object.assign(new Error(message), { contract: true });

export function box(b) {
  const a = Array.isArray(b) ? b.map(Number) : String(b ?? '').split(',').map(Number);
  if (a.length !== 4 || a.some((x) => !Number.isFinite(x))) throw fail('bbox må være [vest, sør, øst, nord]');
  const [w, s, e, n] = a;
  if (w < -180 || e > 180 || s < -90 || n > 90 || e < w || n < s) throw fail('bbox er utenfor kartet');
  if (e - w > MAX_BOX || n - s > MAX_BOX) throw fail(`bbox kan være høyst ${MAX_BOX} grader hver vei`);
  return a;
}

export function point(lat, lon) {
  const p = { lat: Number(lat), lon: Number(lon) };
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon) || Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180) throw fail('ugyldig punkt');
  return p;
}
