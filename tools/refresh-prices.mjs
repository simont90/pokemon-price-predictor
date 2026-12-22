#!/usr/bin/env node
// Brings the raw prices in data/cards-db.js up to date.
//
//   node tools/refresh-prices.mjs                 today's prices
//   node tools/refresh-prices.mjs --dry           say what would change, write nothing
//   node tools/refresh-prices.mjs --fill x.json   also use { cardId: usd } or { cardId: { p, t } }
//                                                 where TCGplayer has no sale (t = PSA 10)
//
// Prices are TCGplayer's market price (what copies sold for, near mint, US dollars)
// from tcgcsv.com, which republishes them free once a day at about 20:00 UTC.
// Two small files a set, about 500 requests, half a minute. Then bump the cache buster.
//
// A card is matched by set, number AND name. Which print counts is decided once,
// in mainPrint(): the ordinary one. The first import took whichever came first,
// so thousands of cards carried their reverse holo or 1st Edition price.
//
// Each card's product number is written to data/product-ids.json at the same time:
// Collectr uses the same numbers, so its prices and graphs are asked for by number.
// English cards only: Collectr's Japanese numbers could not be checked.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB = path.join(ROOT, 'data/cards-db.js'), IDS = path.join(ROOT, 'data/product-ids.json');
const API = 'https://tcgcsv.com';
const args = process.argv.slice(2), dry = args.includes('--dry');
const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : ''; };
const cacheDir = opt('--cache') || path.join(os.tmpdir(), 'refresh-prices-' + new Date().toISOString().slice(0, 10));
fs.mkdirSync(cacheDir, { recursive: true });

// ---- fetching: one file at a time per worker, kept for the day ----
async function get(url, name) {
  const f = path.join(cacheDir, name);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  for (let t = 0; ; t++) {
    try {
      const r = await fetch(API + url, { headers: { 'User-Agent': 'price-predictor/1.0' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const text = await r.text(), d = url.endsWith('.txt') ? text.trim() : JSON.parse(text).results;
      fs.writeFileSync(f, JSON.stringify(d));
      await new Promise(s => setTimeout(s, 100));
      return d;
    } catch (e) { if (t >= 3) throw new Error(`${url}: ${e.message}`); await new Promise(s => setTimeout(s, 1000 * (t + 1))); }
  }
}
async function pool(jobs, n, fn) { const q = [...jobs]; await Promise.all(Array.from({ length: n }, async () => { while (q.length) await fn(q.shift()); })); }

// ---- names and numbers ----
const memo = new Map();
export const words = s => {
  if (memo.has(s)) return memo.get(s);
  const w = new Set(String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\(jp\)|δ|delta species/g, ' ')
    .replace(/★|☆|\*/g, ' star ').replace(/&/g, ' and ').replace(/♀/g, ' f ').replace(/♂/g, ' m ')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s-\s.*$/, ' ').replace(/lv\.? ?x/g, 'lvx').replace(/['’`.:,!?-]/g, ' ')
    .split(/\s+/).filter(x => x.length > 1 || /\d/.test(x)));
  memo.set(s, w); return w;
};
export const alike = (a, b) => { const A = words(a), B = words(b); if (!A.size || !B.size) return 0; let n = 0; for (const w of A) if (B.has(w)) n++; return n / Math.min(A.size, B.size) / 2 + n / Math.max(A.size, B.size) / 2; };
export const num = s => { const t = String(s || '').split('/')[0].trim().toUpperCase(), m = t.match(/^([A-Z]*)0*(\d+)([A-Z]*)$/); return m ? m[1] + m[2] + m[3] : t; };

// Copies of a card that are not the card in the set: stamped, staff, error, deck-only.
const ODD = /error|cosmos|stamp|staff|pre-?release|ball|pattern|league|exclusive|jumbo|place|cracked|championship|cheeks|no rarity|misprint|\be3\b|deck|movie|worlds|winner|gamestop|toys|best buy|walmart|target|costco|mirror|oversize|promo|non-?holo|glossy|bleed|theme|1999|pikachu world|d edition|confetti|play! ?pok/i;
const PRIZE = /staff|top[ -]|finalist|champion\b|winner/i;
const extras = n => (n.match(/\(([^)]*)\)|\[[^\]]*\]/g) || []).join(' ') + ' ' + n.split(' - ').slice(2).join(' ');
export function ordinary(list) {
  for (const keep of [x => !PRIZE.test(extras(x.name)), x => !ODD.test(extras(x.name)), x => !extras(x.name).replace(/\(\d+\)/g, '').trim()]) {
    const some = list.filter(keep); if (some.length) list = some;
  }
  return [...list].sort((a, b) => a.id - b.id)[0];
}

// The print a plain copy is. 1st Edition or reverse holo only when that is all there is.
const FOIL = /holo|ultra|secret|illustration|rainbow|shiny|prime|legend|star|ace spec|amazing|radiant|promo|double|hyper|break|classic|mega|black white/i;
export function mainPrint(prints, rarity) {
  const order = FOIL.test(rarity) ? ['Unlimited Holofoil', 'Holofoil', 'Unlimited', 'Normal'] : ['Unlimited', 'Normal', 'Unlimited Holofoil', 'Holofoil'];
  const has = order.find(k => k in prints) || ['1st Edition Holofoil', '1st Edition', 'Reverse Holofoil'].find(k => k in prints);
  return has ? { print: has, usd: prints[has] } : null;
}

// ---- our sets to TCGplayer's ----
// Japanese sets carry TCGplayer's own code, except these. Sets before 2001 had no
// card numbers, so nothing can be matched safely and they stay unpriced.
const JP_OLD = { VS1: 24180, E1: 23730, E2: 23731, E3: 23732, E4: 23733, E5: 23734, PCG1: 24117, PCG2: 24114, PCG3: 24135, PCG4: 24103, PCG5: 24101, PCG6: 24085, PCG7: 24084, PCG8: 24099, PCG9: 24090 };

async function main() {
  const text = fs.readFileSync(DB, 'utf8'), db = new Function(text + ';return CARD_DB_RAW')();
  const asOf = (await get('/last-updated.txt', 'last.json')).slice(0, 10);
  const sets = new Map();                                     // "EN base3" -> { cat, name, rows }
  for (const r of db.d) {
    if (r[0].startsWith('mc-')) continue;                     // sealed products, dropped on load
    const jp = (r[9] || {}).l === 'JP', code = jp ? r[0].split('-').slice(1, -1).join('-') : r[0].slice(0, r[0].lastIndexOf('-'));
    const k = (jp ? 'JP ' : 'EN ') + code;
    if (!sets.has(k)) sets.set(k, { cat: jp ? 85 : 3, code, name: db.sets[r[2]], rows: [] });
    sets.get(k).rows.push(r);
  }
  const groups = { 3: await get('/tcgplayer/3/groups', '3-groups.json'), 85: await get('/tcgplayer/85/groups', '85-groups.json') };
  const jpGroup = code => JP_OLD[code] || (groups[85].find(g => g.abbreviation.toLowerCase() === code.toLowerCase()) || {}).groupId;
  const need = [...groups[3].map(g => [3, g.groupId]), ...[...sets.values()].filter(s => s.cat === 85).map(s => [85, jpGroup(s.code)]).filter(x => x[1])];
  const asks = new Map(), shelf = {};                                           // groupId -> { number: [{ id, name, rarity, prints }] }
  await pool(need, 5, async ([cat, g]) => {
    const products = await get(`/tcgplayer/${cat}/${g}/products`, `${cat}-${g}-products.json`), prices = await get(`/tcgplayer/${cat}/${g}/prices`, `${cat}-${g}-prices.json`);
    const prints = {}, by = {};
    for (const p of prices) { const q = prints[p.productId] = prints[p.productId] || {}; q[p.subTypeName] = p.marketPrice || 0; asks.set(p.productId + p.subTypeName, p.lowPrice || 0); }
    for (const p of products) {
      const x = k => ((p.extendedData || []).find(e => e.name === k) || {}).value || '', n = x('Number');
      if (n) (by[num(n)] = by[num(n)] || []).push({ id: p.productId, name: p.name, rarity: x('Rarity'), prints: prints[p.productId] || {} });
    }
    shelf[g] = by;
  });

  const fill = opt('--fill') ? JSON.parse(fs.readFileSync(opt('--fill'), 'utf8')) : {};
  const n = { cards: 0, matched: 0, fresh: 0, filled: 0, kept: 0, none: 0, psa10: 0, stale10: 0 }, moves = [], missing = {}, unsold = [], glitch = [];
  const ids = { asOf, sets: {}, early: {} };
  for (const s of sets.values()) {
    const find = (g, r) => ((shelf[g] || {})[num(r[7] || r[6])] || []).filter(p => alike(r[1], p.name) >= .5);
    let from;
    if (s.cat === 85) from = [jpGroup(s.code)].filter(Boolean);
    else {
      const score = groups[3].map(g => [s.rows.filter(r => find(g.groupId, r).length).length, g]).filter(x => x[0]).sort((a, b) => b[0] - a[0]);
      const best = score.length ? score[0][0] : 0;
      // Extra groups with the set's own name hold its subsets (Radiant Collection and the like).
      from = score.filter(([c, g]) => c >= best * .5 || [...words(s.name)].every(w => words(g.name.replace(/:/g, ' ')).has(w))).map(x => x[1].groupId);
    }
    for (const r of s.rows) {
      n.cards++;
      let hit = null;
      for (const g of from) {
        let list = find(g, r);
        // Half the Japanese names here are in Japanese, so those go by set and number alone.
        if (!list.length && s.cat === 85 && /[\u3040-\u30ff\u4e00-\u9fff]/.test(r[1])) list = (shelf[g] || {})[num(r[7] || r[6])] || [];
        if (list.length) { const top = Math.max(...list.map(p => alike(r[1], p.name))); hit = ordinary(list.filter(p => alike(r[1], p.name) >= top - .001)); break; }
      }
      const was = r[8], got = hit && mainPrint(hit.prints, hit.rarity || db.rars[r[4]]), f = typeof fill[r[0]] === 'number' ? { p: fill[r[0]] } : fill[r[0]] || {};
      if (hit) { n.matched++; if (s.cat === 3) (ids.sets[s.code] = ids.sets[s.code] || {})[r[0].slice(s.code.length + 1)] = hit.id; }
      // Base Set is the one set whose 1st Edition and Shadowless copies are a product of their own.
      if (s.code === 'base1') { const e = find(1663, r); if (e.length) ids.early[r[0]] = ordinary(e).id; }
      if (!hit) (missing[s.name] = missing[s.name] || []).push(`${r[1]} ${r[7]}`);
      let now = got ? got.usd : 0;
      // A stray sale can leave the market price at a dollar while the cheapest copy is
      // listed at hundreds. One silly listing is common, so our last price must agree too.
      if (now > 0 && was > now * 5 && asks.get(hit.id + got.print) > now * 10) { glitch.push(`${r[0]} ${r[1]}: $${now}, cheapest listed $${asks.get(hit.id + got.print)}, was $${was}`); now = 0; }
      const live = now > 0;
      if (live) n.fresh++;
      else if (f.p > 0) { now = f.p; n.filled++; }
      else if (was > 0) { now = was; n.kept++; unsold.push([was, r[0], r[1]]); }
      else n.none++;
      now = +now.toFixed(2);
      if (now !== was) { moves.push([was, now, r[0], r[1], live ? got.print : 'filled']); r[8] = now; }
      if (f.t > 0 && f.t !== (r[9] || {}).t) { r[9] = r[9] || {}; r[9].t = +f.t.toFixed(2); n.psa10++; }
      // A PSA 10 does not sell for less than the raw card: that price is out of date.
      if (r[9] && r[9].t < now) { delete r[9].t; n.stale10++; if (!Object.keys(r[9]).length) r.length = 9; }
    }
  }
  db.asOf = asOf;
  console.log(`Prices as of ${asOf}.`, JSON.stringify(n));
  const big = moves.filter(m => m[0] >= 20 || m[1] >= 20).map(m => [...m, m[0] > 0 ? m[1] / m[0] : 0]).filter(m => m[5] && (m[5] > 4 || m[5] < .25)).sort((a, b) => Math.max(b[0], b[1]) - Math.max(a[0], a[1]));
  if (args.includes('--report')) fs.writeFileSync(opt('--report'), JSON.stringify({ n, moves, missing, glitch, unsold: unsold.sort((a, b) => b[0] - a[0]), big }));
  console.log(`${moves.length} changed, ${big.length} by more than four times:`);
  for (const [a, b, i, name, print] of big.slice(0, 12)) console.log(`  ${i} ${name}: $${a} to $${b} (${print})`);
  if (glitch.length) console.log(`${glitch.length} market prices ignored as strays:\n  ` + glitch.slice(0, 20).join('\n  '));
  if (dry) return console.log('Dry run: nothing written.');
  // Same shape as before, with the date first so a glance at the file shows its age.
  const { v, count, asOf: d, ...rest } = db;
  fs.writeFileSync(DB, 'const CARD_DB_RAW=' + JSON.stringify({ v, count, asOf: d, ...rest }) + ';' + (/\n$/.test(text) ? '\n' : ''));
  fs.writeFileSync(IDS, JSON.stringify(ids) + '\n');
  console.log('Wrote data/cards-db.js and data/product-ids.json. Bump the cache buster in index.html.');
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => { console.error('Stopped, nothing written:', e.message); process.exit(1); });
