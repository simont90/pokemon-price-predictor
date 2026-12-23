// GET /vintage-raw with tcgcsv.com and KV stubbed. node test-vintage-raw.mjs
import { readFileSync } from 'node:fs';
import './pickups.js';
const src = readFileSync(new URL('./worker-paste-this.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
const { default: W } = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
let ok = 0, bad = 0;
const t = (n, c, x) => { c ? ok++ : (bad++, console.log('FAIL', n, x ?? '')); };
const kv = new Map(), env = { SYNC_KV: { get: async (k, k2) => { const v = kv.get(k); return v == null ? null : k2 === 'json' ? JSON.parse(v) : v; }, put: async (k, v) => { kv.set(k, v); } } };
let calls = 0, down = 0, price = 100;
globalThis.fetch = async u => {
  calls++;
  const g = +String(u).match(/3\/(\d+)\/prices/)[1];
  if (g === down) return new Response('no', { status: 500 });
  return Response.json({ results: [
    { productId: g * 10, marketPrice: price, subTypeName: g === 1663 ? 'Unlimited Holofoil' : 'Holofoil' },
    { productId: g * 10, marketPrice: price * 3, subTypeName: '1st Edition Holofoil' },
    { productId: g * 10 + 1, marketPrice: 50, subTypeName: 'Reverse Holofoil' },
    { productId: g * 10 + 2, marketPrice: 4, subTypeName: 'Holofoil' },
    { productId: g * 10 + 3, marketPrice: null, subTypeName: 'Holofoil' },
    { productId: g * 10 + 4, marketPrice: 265.83, lowPrice: 899.99, subTypeName: '1st Edition Holofoil' },
    { productId: g * 10 + 5, marketPrice: 387.74, lowPrice: 274.64, subTypeName: 'Holofoil' },
  ] });
};
const RealDate = Date, at = iso => { const n = RealDate.parse(iso); globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [n])); } static now() { return n; } }; };
const get = async () => { const r = await W.fetch(new Request('https://w/vintage-raw'), env, {}); return { status: r.status, cors: r.headers.get('access-control-allow-origin'), ...(await r.json()) }; };

down = 604; at('2026-12-21T10:00:00Z');
let r = await get();
t('nothing kept and a set missing is an error, not half a reading', r.status === 502 && !kv.size, r);
down = 0; calls = 0;
r = await get();
t('one call a set', calls === 13, calls);
t('answers with today', r.status === 200 && r.readings.length === 1 && r.readings[0].d === '2026-12-21', r.readings?.length);
t('unlimited, first edition and shadowless are told apart', r.readings[0].p['6040|0'] === 100 && r.readings[0].p['6040|1'] === 300 && r.readings[0].p['16630|2'] === 100 && !('16630|0' in r.readings[0].p));
t('a price nobody will sell at is left out', !('6044|1' in r.readings[0].p) && r.readings[0].p['6045|0'] === 387.74);
t('readings say which rules they follow', r.readings[0].v === 2);
t('reverse holos, cheap cards and blanks are left out', Object.keys(r.readings[0].p).length === 39, Object.keys(r.readings[0].p).length);
t('the page may read it', !!r.cors);
{ const k = [...kv.keys()][0]; kv.set(k, JSON.stringify(JSON.parse(kv.get(k)).map(({ v, ...x }) => x))); calls = 0; at('2026-12-21T12:00:00Z'); r = await get(); t('a reading from before the rule is replaced at once', calls === 13 && r.readings.length === 1 && r.readings[0].v === 2, calls); }
calls = 0; at('2026-12-23T10:00:00Z'); await get();
t('two days on it answers from the store', calls === 0, calls);
price = 120; at('2026-12-28T10:00:00Z'); r = await get();
t('a newer reading replaces the one from the same month', r.readings.length === 1 && r.readings[0].d === '2026-12-28' && r.readings[0].p['6040|0'] === 120);
price = 150; at('2027-01-05T10:00:00Z'); r = await get();
t('a new month adds one', r.readings.length === 2 && r.readings[1].p['6040|0'] === 150);
down = 635; at('2027-02-05T10:00:00Z'); r = await get();
t('a set not answering keeps the last good readings', r.status === 200 && r.readings.length === 2, r.readings?.length);
down = 0;
for (let m = 2; m < 20; m++) { at(new RealDate(RealDate.UTC(2027, m, 10)).toISOString()); r = await get(); }
t('keeps about a year', r.readings.length === 14, r.readings.length);
console.log(`${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
