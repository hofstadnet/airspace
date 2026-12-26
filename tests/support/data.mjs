// Oppdiktede soner i formatet «enum-list» og en oppdiktet kontrollkilde. Navnene og stedene finnes ikke.
export const square = (x, y, d = 0.1) => ({ type: 'Polygon', coordinates: [[[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]] });
const lim = (value, unit = 1, referenceDatum = 1) => ({ value, unit, referenceDatum });

export const items = [
  { _id: 'a1', name: 'Testby CTR', type: 4, icaoClass: 3, country: 'NO', geometry: square(16.0, 68.0, 0.2), lowerLimit: lim(0, 1, 0), upperLimit: lim(2500) },
  { _id: 'a2', name: 'Testby TMA', type: 7, icaoClass: 3, country: 'NO', geometry: square(15.9, 67.9, 0.5), lowerLimit: lim(4500), upperLimit: lim(105, 6, 2) },
  { _id: 'a3', name: 'EN-D999 Oppdiktet', type: 2, icaoClass: 8, country: 'NO', byNotam: true, geometry: square(16.05, 68.05, 0.05), lowerLimit: lim(0, 1, 0), upperLimit: lim(250, 6, 2) },
  { _id: 'a4', name: 'Hele landet', type: 10, icaoClass: 6, country: 'NO', geometry: square(0, 50, 30), lowerLimit: lim(0, 1, 0), upperLimit: lim(660, 6, 2) },
  { _id: 'a5', name: 'Uten grenser', type: 1, icaoClass: 8, country: 'NO', geometry: square(17, 68, 0.1) },
];
export const page = (list, n = 1, total = 1) => ({ page: n, limit: 1000, totalCount: list.length, totalPages: total, items: list });

export const control = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { name: 'Testby CTR', class: 'D', 'from (m amsl)': 0 }, geometry: square(16.0, 68.0, 0.2) },
    // Kontrollkilden sier klasse C for TMA-en, og har en sone som ikke finnes i hovedkilden
    { type: 'Feature', properties: { name: 'Testby TMA 2', class: 'C', 'from (m amsl)': 1372 }, geometry: square(15.9, 67.9, 0.5) },
    { type: 'Feature', properties: { name: 'END999 Oppdiktet', class: 'Q', 'from (m amsl)': 0 }, geometry: square(16.05, 68.05, 0.05) },
    { type: 'Feature', properties: { name: 'Bare her TIZ', class: 'G', 'from (m amsl)': 0 }, geometry: square(18, 69, 0.1) },
  ],
};

export const SOURCE = {
  url: 'https://source.example.invalid/api/zones', format: 'enum-list', countries: ['NO'], auth: { header: 'x-key' },
  credit: { label: 'Kilden', href: 'https://source.example.invalid/', license: 'CC BY-NC 4.0', licenseHref: 'https://license.example.invalid/' },
};
export const CONTROL = { url: 'https://control.example.invalid/zones.geojson', format: 'props-m', countries: ['NO'] };

// fetch som svarer fra en tabell over adresser og husker hva som ble spurt om
export function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url, headers: init.headers || {} });
    const u = new URL(url), key = u.origin + u.pathname;
    const r = typeof routes[key] === 'function' ? routes[key](u) : routes[key];
    if (r == null) return new Response('nei', { status: 404 });
    if (r instanceof Response) return r;
    return new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  f.calls = calls;
  return f;
}
