// The eBay scan and the Apple push, end to end with every outside service
// stubbed.  node test-alerts.mjs
import { readFileSync } from 'node:fs';
import './pickups.js';

let ok = 0, bad = 0;
const t = (name, pass, got) => { pass ? ok++ : bad++; console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : ' → ' + JSON.stringify(got)}`); };
const DAY = 86400000;
const src = readFileSync(new URL('./worker-paste-this.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '').replace('export default {', 'export { handleAlertScan };\nexport default {');
const load = () => import('data:text/javascript;base64,' + Buffer.from(src + `\n// ${Math.random()}`).toString('base64'));

// --- outside services ---
const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const pem = '-----BEGIN PRIVATE KEY-----\n' + Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END PRIVATE KEY-----\n';
const TOKEN = 'ab'.repeat(32), PAIR = 'pairpairpairpair1';
const net = { listings: [], items: {}, labels: {}, pushes: [], ai: [], ebay: [], apns: () => new Response(null, { status: 200 }), strict400: false };
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (u, o = {}) => {
  u = String(u && u.url || u);
  if (u.includes('/oauth2/token')) return J({ access_token: 'x', expires_in: 7200 });
  if (u.includes('/item_summary/search')) {
    const q = new URL(u).searchParams; net.ebay.push(q);
    if (net.strict400 && q.get('category_ids')) return J({ errors: [] }, 400);
    return J({ itemSummaries: net.listings.filter(l => q.get('q').startsWith('psa pokemon') ? !l.only : l.only).map(l => ({ legacyItemId: l.id, title: l.title, price: { value: String(l.price), currency: 'GBP' } })) });
  }
  if (u.includes('get_item_by_legacy_id')) {
    const id = new URL(u).searchParams.get('legacy_item_id'), l = net.listings.find(x => x.id === id), i = net.items[id] || {};
    return J({ title: l.title, price: { value: String(l.price), currency: 'GBP' }, image: { imageUrl: `https://i.ebayimg.com/images/g/${id}/s-l225.jpg` },
      seller: { username: 'seller', feedbackPercentage: String(i.pct ?? 100), feedbackScore: i.score ?? 400 }, shippingOptions: [{ shippingCost: { value: String(i.ship ?? 0), currency: 'GBP' } }], buyingOptions: ['FIXED_PRICE'] });
  }
  if (u.includes('api.anthropic.com')) {
    const b = JSON.parse(o.body), url = b.messages[0].content[0].source.url; net.ai.push(b);
    const label = net.labels[(url.match(/\/g\/(\d+)\//) || [])[1]];
    return label === 'refuse' ? J({ stop_reason: 'refusal', content: [] }) : J({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(label || { readable: false, grader: '', grade: '', number: '', name: '', language: '', first_edition: false, shadowless: false }) }] });
  }
  if (u.includes('push.apple.com')) { net.pushes.push({ u, h: o.headers, b: JSON.parse(o.body) }); return net.apns(u); }
  throw new Error('unexpected call: ' + u);
};
const kv = () => { const m = new Map(); return { m, get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async k => { m.delete(k); }, list: async () => ({ keys: [] }) }; };
const envWith = o => ({ SYNC_KV: kv(), EBAY_CLIENT_ID: 'a', EBAY_CLIENT_SECRET: 'b', ANTHROPIC_API_KEY: 'k', COLLECTR_TOKEN: 'c', APNS_KEY: pem, APNS_KEY_ID: 'KEYID12345', APNS_TEAM_ID: 'TEAM123456', ...o });

// --- the owner's list ---
const at = Date.UTC(2026, 11, 22, 12, 5), secs = Math.round((at - 3 * DAY) / 1000);
const hunts = [
  { i: 'base5-1', n: 'Dark Alakazam', s: 'Team Rocket', cn: '1', ct: 82, y: 2000, lang: 'EN', a: 1, p: { 'psa10|unlimited': [3611, secs, 12] } },
  { i: 'base2-11', n: 'Snorlax', s: 'Jungle', cn: '11', ct: 64, y: 1999, lang: 'EN', a: 1, p: { 'psa7|unlimited': [117, secs, 20], 'psa7|1sted': [447, secs, 20] } },
  { i: 'sv3pt5-199', n: 'Charizard ex', s: '151', cn: '199', ct: 165, y: 2023, lang: 'EN', a: 0, p: { 'psa10|unlimited': [830, secs, 40] }, w: 1 },
  { i: 'neo2-1', n: 'Espeon', s: 'Neo Discovery', cn: '1', ct: 75, y: 2001, lang: 'EN', a: 1, p: { 'psa8|unlimited': [316, secs, 22] }, w: 1, t: ['psa8', 'unlimited', 330] },
];
const L = (id, title, price, only) => ({ id, title, price, only });
const lab = o => ({ readable: true, grader: 'PSA', grade: '10', number: '', name: '', language: 'English', first_edition: false, shadowless: false, ...o });
const ALAK = L('820413147150', 'Dark Alakazam 1/82 Team Rocket Holo PSA 10', 2700);
const put = (W, env, body, auth = `Bearer ${PAIR}`) => W.default.fetch(new Request('https://w/alerts', { method: 'PUT', headers: auth ? { Authorization: auth } : {}, body: JSON.stringify(body) }), env, {});
const get = async (W, env) => (await W.default.fetch(new Request('https://w/alerts', { headers: { Authorization: `Bearer ${PAIR}` } }), env, {})).json();
const start = async (o = {}, body = {}) => { Object.assign(net, { pushes: [], ai: [], ebay: [], strict400: false, apns: () => new Response(null, { status: 200 }) }); const W = await load(), env = envWith(o); await put(W, env, { hunts, off: .2, fx: .78, device: { token: TOKEN, env: 'production' }, ...body }); return { W, env }; };

{ // settings
  const W = await load(), env = envWith();
  t('no sign-in, no alerts', (await put(W, env, { hunts }, '')).status === 401);
  const r = await (await put(W, env, { hunts: [...hunts, { i: 'x' }, null], off: 9, device: { token: 'not hex' } })).json();
  t('cards kept, junk dropped, a bad phone token ignored', r.on && r.cards === 4 && r.phones === 0 && r.push === true, r);
  await put(W, env, { hunts, device: { token: TOKEN, env: 'sandbox' } }); await put(W, env, { hunts, device: { token: TOKEN, env: 'production' } });
  t('the same phone is kept once', (await get(W, env)).phones === 1);
  await W.default.fetch(new Request('https://w/alerts', { method: 'DELETE', headers: { Authorization: `Bearer ${PAIR}` } }), env, {});
  t('turning off removes everything', ![...env.SYNC_KV.m.keys()].some(k => /cfg|state/.test(k)) && env.SYNC_KV.m.get('alerts:index') === '[]');
  await W.handleAlertScan(env, at);
  t('nobody listening, nothing asked of eBay', net.ebay.length === 0);
}
{ // the scan, with the listings that fooled the titles
  net.listings = [ALAK,
    L('366888678362', 'Snorlax 11/64 1st Edition Jungle Holo PSA 7', 234.89),
    L('307201730596', 'Charizard ex 199/165 Scarlet & Violet 151 PSA 10', 450, true),
    L('407441867595', 'Espeon 1/75 Neo Discovery Holo PSA 8', 320, true),
    L('111111111111', 'Dark Alakazam 1/82 Team Rocket Holo CGC 10', 900)];
  net.items = {}; net.labels = { 820413147150: lab({ number: '1', name: 'DARK ALAKAZAM-HOLO' }), 307201730596: lab({ number: '201', name: 'CHARIZARD ex', language: 'Japanese' }), 407441867595: lab({ grade: '8', number: '1', name: 'ESPEON-HOLO' }) };
  const { W, env } = await start();
  await W.handleAlertScan(env, at);
  const s = await get(W, env), by = id => s.finds.find(f => f.id === id);
  t('the real one is sent', net.pushes.some(p => p.b.aps.alert.title === 'Dark Alakazam PSA 10, £2,700'), net.pushes.map(p => p.b));
  t('it says how far under, the odds and that the label was read', /^25% under the £3,611 it sells for\. Wins \d+%, needs \d+%\. Label checked\.$/.test(net.pushes[0].b.aps.alert.body), net.pushes[0].b.aps.alert.body);
  t('a tap knows which card, grade, price and listing', net.pushes[0].b.open.card === 'base5-1' && net.pushes[0].b.open.key === 'psa10' && net.pushes[0].b.open.pay === 2700 && net.pushes[0].b.open.item === ALAK.id);
  t('a watched card at your price is sent too', net.pushes.some(p => /at your £330/.test(p.b.aps.alert.body) || /At or under your £330/.test(p.b.aps.alert.body)), net.pushes.map(p => p.b.aps.alert.body));
  t('the Japanese card is thrown out by its label', !by('307201730596'), s.finds);
  t('the Unlimited copy titled 1st Edition is not sent', !net.pushes.some(p => /Snorlax/.test(p.b.aps.alert.title)));
  t('exactly two alerts', net.pushes.length === 2, net.pushes.length);
  t('the last check is reported', s.last.ts === at && s.last.new === 5 && s.last.matched === 4, s.last);
  t('photos are read at full size, asking only for the label', net.ai.every(b => /s-l1600\.jpg$/.test(b.messages[0].content[0].source.url) && b.output_config.format.type === 'json_schema'));

  const [h64, p64, s64] = net.pushes[0].h.authorization.replace('bearer ', '').split('.');
  const good = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keys.publicKey, Buffer.from(s64, 'base64url'), new TextEncoder().encode(`${h64}.${p64}`));
  const head = JSON.parse(Buffer.from(h64, 'base64url')), body = JSON.parse(Buffer.from(p64, 'base64url'));
  t('Apple’s token is signed and names the key and team', good && head.alg === 'ES256' && head.kid === 'KEYID12345' && body.iss === 'TEAM123456', { good, head, body });
  t('sent to the right app and phone', net.pushes[0].h['apns-topic'] === 'com.simontariq.pokepredictor' && net.pushes[0].h['apns-push-type'] === 'alert' && net.pushes[0].u === `https://api.push.apple.com/3/device/${TOKEN}`);

  const calls = net.ai.length;
  await W.handleAlertScan(env, at + 900000);
  t('the same listings are not judged or sent again', net.pushes.length === 2 && net.ai.length === calls);
  net.listings = net.listings.map(l => l.id === ALAK.id ? { ...l, price: 2500 } : l);
  await W.handleAlertScan(env, at + 1800000);
  t('a price cut is looked at again, without reading the label twice', net.pushes.length === 3 && net.ai.length === calls && /£2,500/.test(net.pushes[2].b.aps.alert.title));
}
{ // night
  net.listings = [ALAK];
  const { W, env } = await start(), night = Date.UTC(2026, 11, 23, 2, 0);
  await W.handleAlertScan(env, night);
  t('nothing is sent at 02:00', net.pushes.length === 0 && (await get(W, env)).finds.length === 1);
  await W.handleAlertScan(env, Date.UTC(2026, 11, 23, 6, 45));
  t('nor at 06:45', net.pushes.length === 0);
  await W.handleAlertScan(env, Date.UTC(2026, 11, 23, 7, 0)); await W.handleAlertScan(env, Date.UTC(2026, 11, 23, 7, 15));
  t('it arrives once at 07:00', net.pushes.length === 1);
}
{ // sellers, unread labels, stale prices
  net.listings = [ALAK]; net.items = { [ALAK.id]: { pct: 0, score: 0 } };
  let x = await start(); await x.W.handleAlertScan(x.env, at);
  t('a seller with no feedback is listed, not sent, and no label is paid for', net.pushes.length === 0 && net.ai.length === 0 && (await get(x.W, x.env)).finds[0].level === 'check');
  net.items = {}; net.labels = { [ALAK.id]: 'refuse' };
  x = await start(); await x.W.handleAlertScan(x.env, at);
  t('an unread label still tells you, and says so', net.pushes.length === 1 && /check the photo first/.test(net.pushes[0].b.aps.alert.body), net.pushes[0]);
  const old = hunts.map(h => ({ ...h, p: Object.fromEntries(Object.entries(h.p).map(([k, v]) => [k, [v[0], secs - 200 * 86400, v[2]]])) }));
  net.labels = {}; x = await start({}, { hunts: old }); await x.W.handleAlertScan(x.env, at);
  t('an old price is not enough by itself', net.pushes.length === 0);
  x = await start({}, { hunts: old });
  x.env.SYNC_KV.m.set('collectr:pid:base5-1', '555');
  x.env.SYNC_KV.m.set('collectr:data:v2:555', JSON.stringify({ found: true, priced: true, product_id: '555', prints: { 'Unlimited Holofoil': { psa10: 4629 } }, price_history: Array.from({ length: 20 }, (_, i) => ({ date: new Date(at - i * 4 * DAY).toISOString(), print: 'Unlimited Holofoil', grade: 'psa10', price: 4629 + (i % 2) * 90 })) }));
  net.labels = { [ALAK.id]: lab({ number: '1', name: 'DARK ALAKAZAM' }) };
  await x.W.handleAlertScan(x.env, at);
  t('a fresh price from Collectr settles it', net.pushes.length === 1 && /25% under/.test(net.pushes[0].b.aps.alert.body), net.pushes.map(p => p.b.aps.alert.body));
}
{ // Apple's answers, eBay's objections, the caps
  net.listings = [ALAK]; net.labels = { [ALAK.id]: lab({ number: '1', name: 'DARK ALAKAZAM' }) };
  let x = await start();
  net.apns = u => u.includes('sandbox') ? new Response(null, { status: 200 }) : J({ reason: 'BadDeviceToken' }, 400);
  await x.W.handleAlertScan(x.env, at);
  t('a build run from Xcode is found on the other server', net.pushes.length === 2 && JSON.parse(x.env.SYNC_KV.m.get(`alerts:cfg:sync:${PAIR}`)).devices[0].env === 'sandbox');
  x = await start(); net.apns = () => J({ reason: 'Unregistered' }, 410);
  await x.W.handleAlertScan(x.env, at);
  t('a phone that deleted the app is forgotten', (await get(x.W, x.env)).phones === 0);
  x = await start(); net.strict400 = true; await x.W.handleAlertScan(x.env, at);
  t('eBay refusing the filter does not stop the scan', net.pushes.length === 1);
  x = await start({ APNS_KEY: '' }); await x.W.handleAlertScan(x.env, at);
  const s = await get(x.W, x.env);
  t('without a push key the find is still kept for the app', s.push === false && s.finds.length === 1 && net.pushes.length === 0);
  x = await start(); x.env.SYNC_KV.m.set('alerts:count:push:2026-12-22', '6'); await x.W.handleAlertScan(x.env, at);
  t('six alerts a day at most', net.pushes.length === 0);
}
{ // routes
  net.listings = [ALAK]; net.labels = { [ALAK.id]: lab({ number: '1', name: 'DARK ALAKAZAM' }) };
  const { W, env } = await start(), auth = { Authorization: `Bearer ${PAIR}` };
  const test = await (await W.default.fetch(new Request('https://w/alerts/test', { method: 'POST', headers: auth }), env, {})).json();
  t('the test alert goes out', test.sent === true && net.pushes.length === 1, test);
  const u = `https://w/slab-check?url=${encodeURIComponent('https://www.ebay.co.uk/itm/' + ALAK.id)}`;
  t('reading a label needs a sign-in', (await W.default.fetch(new Request(u), env, {})).status === 401 && net.ai.length === 0);
  const a = await (await W.default.fetch(new Request(u, { headers: auth }), env, {})).json(), b = await (await W.default.fetch(new Request(u, { headers: auth }), env, {})).json();
  t('and is paid for once', a.label.grader === 'PSA' && b.label.number === '1' && net.ai.length === 1, a);
  let ran = []; const cron = async c => { const w = []; await W.default.scheduled({ cron: c }, env, { waitUntil: p => w.push(p) }); await Promise.all(w); };
  net.ebay = []; await cron('0 6 * * *').catch(() => {}); ran.push(net.ebay.length); await cron('*/15 * * * *'); ran.push(net.ebay.length);
  t('the morning run refreshes prices, the others look for pickups', ran[0] === 0 && ran[1] > 0, ran);
}
console.log(`\n${ok} passed, ${bad} failed`);
if (bad) process.exit(1);
