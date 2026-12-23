// =============================================================
// Pickups: is this listing the card it says, is it cheap, and is it a good bet
// =============================================================
//
// Shared by the site (<script>), the worker (import) and the tests, so an alert
// on the phone and the card page can never disagree. Plain functions only: no
// DOM, no network, no storage. Everything hangs off globalThis.Pickups.
//
// Every rule here was tuned on 3,439 live eBay UK listings (December 2026).
// The three that looked cheapest were all something else: an Unlimited Snorlax
// titled 1st Edition, a Japanese Charizard titled "151 #199/165", and an ACE
// slab of a different Mewtwo titled "PSA 10". Nothing in the titles gave them
// away. That is why `assess` never says "alert" until the label in the photo
// has been read (`labelCheck`).
(function (root) {
'use strict';

// ---- What happened to 41 WOTC-era cards, a year after buying ----
// [middle result, spread] as logs, one pair per year of purchase. See the
// "Odds" section of CLAUDE.md for how it was measured and what not to do to it.
const FIRST_YEAR = 2021;
const BY_YEAR = {
  raw: [[-0.13, 0.22], [0.02, 0.18], [0.12, 0.19], [0.34, 0.17], [0.43, 0.20]],
  mid: [[-0.39, 0.31], [-0.08, 0.16], [0.04, 0.13], [0.32, 0.19], [0.49, 0.28]],
  ten: [[-0.30, 0.46], [-0.10, 0.34], [-0.01, 0.24], [0.27, 0.39], [0.97, 0.58]],
};
// Share ahead after selling fees, 1 to 4 years on, for cards bought 2021 to
// 2023: the same purchases at every length, so the columns compare.
const BY_HOLD = {
  raw: [0.27, 0.54, 0.74, 0.89],
  mid: [0.09, 0.33, 0.56, 0.72],
  ten: [0.16, 0.28, 0.49, 0.72],
};
const SELL_FEE = 0.128;          // eBay UK, private seller
const groupOf = key => key === 'raw' ? 'raw' : key === 'psa10' ? 'ten' : 'mid';

// Normal distribution, Abramowitz and Stegun 7.1.26.
function phi(z) {
  const x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
  const e = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + e) / 2 : (1 - e) / 2;
}
// Its inverse, by bisection: 101 fixed points, worked out once.
const Z = Array.from({ length: 101 }, (_, i) => {
  const p = (i + 0.5) / 101;
  let lo = -4, hi = 4;
  for (let k = 0; k < 40; k++) { const m = (lo + hi) / 2; if (phi(m) < p) lo = m; else hi = m; }
  return (lo + hi) / 2;
});
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;

// =============================================================
// The bet
// =============================================================
// A quarter of the textbook (Kelly) stake, which is what careful gamblers use
// because the odds are never quite as good as they look, and never so much that
// a one-in-ten bad year costs over a twentieth of the pot. Old cards rise and
// fall together, so five of them are close to one bet and share one pot.
const KELLY_PART = 0.25;
const RISK_CAP   = 0.05;

// Share of the pot that grows it fastest over these outcomes (Kelly).
function kelly(R) {
  let best = 0, top = 0;
  for (let i = 1; i <= 100; i++) {
    const f = i / 100;
    let v = 0;
    for (const r of R) v += Math.log(Math.max(1e-9, 1 + f * r));
    v /= R.length;
    if (v > top) { top = v; best = f; }
  }
  return best;
}

// A card bought for `pay`, everything included, when it sells for `market`
// without postage. Sold a year later with selling fees taken off.
//   shift, minSd   the same marks-down priceOdds uses (new sets, spikes)
//   pot            what you put into cards in a year, for the stake
// Every return is a share of what you paid: 0.25 is a 25% profit.
function punt({ key, market, pay, shift = 0, minSd = 0, pot = 0, fee = SELL_FEE }) {
  if (!(market > 0) || !(pay > 0)) return null;
  const rows = BY_YEAR[groupOf(key)], net = market * (1 - fee) / pay, need = -Math.log(net);
  const years = rows.map(([m, sd], i) => {
    const s = Math.max(sd, minSd);
    const R = Z.map(z => net * Math.exp(m + shift + s * z) - 1);
    return { year: FIRST_YEAR + i, win: phi((m + shift - need) / s), avg: mean(R), R };
  });
  const all = years.flatMap(y => y.R), up = all.filter(r => r > 0), down = all.filter(r => r <= 0);
  const win = mean(years.map(y => y.win));
  const avgWin = up.length ? mean(up) : 0, avgLoss = down.length ? -mean(down) : 0;
  const best = years.reduce((a, b) => b.avg > a.avg ? b : a), worst = years.reduce((a, b) => b.avg < a.avg ? b : a);
  const rest = years.filter(y => y !== best);
  const sorted = [...all].sort((a, b) => a - b);
  // How often it has to win to come out level. Never winning needs certainty.
  const breakEven = avgWin + avgLoss > 0 ? avgLoss / (avgWin + avgLoss) : 1;
  const evNoBest = mean(rest.map(y => y.avg));
  const worst10 = sorted[Math.floor(sorted.length / 10)];
  const frac = evNoBest > 0 ? Math.min(KELLY_PART * kelly(rest.flatMap(y => y.R)), worst10 < 0 ? RISK_CAP / -worst10 : 1) : 0;
  return {
    win, breakEven, edge: win - breakEven,
    ev: mean(years.map(y => y.avg)), evNoBest,
    avgWin, avgLoss, pays: avgLoss > 0 ? avgWin / avgLoss : null,
    line: 1 - pay / market,                                    // share under the going rate
    houseCut: 1 - net,                                         // gone if you sold it tomorrow
    worst10,
    worst: { year: worst.year, avg: worst.avg, win: worst.win },
    best: { year: best.year, avg: best.avg, win: best.win },
    // Dearest price at which it still pays without the best year.
    maxPay: pay * (1 + evNoBest),
    stake: pot > 0 ? pot * frac : 0, stakeShare: frac,
    hold: BY_HOLD[groupOf(key)],
    years: years.map(({ year, win: w, avg }) => ({ year, win: w, avg })),
  };
}

// =============================================================
// What other cards say about this one
// =============================================================
// Three things about a card separated the winners from the losers, on cards left
// out of the fit. Everything else tried (recent form, price swings, copies
// graded, how often it sells, how far below its high) did not, so those are
// shown on the page and never counted here.
//
//   cheap  Slabs. Dear or cheap against its own other grades, by the gaps that
//          are normal on other cards. PSA 10s in the cheap third rose 25% or
//          more within a year 46% of the time, the dear third 26%; cheap beat
//          dear in all five years. Prices three months old gave the same answer,
//          so it is not a wobble in one reading.
//   room   Raw only. How far it lags the past year's rise of other old holos.
//          The third that had risen least jumped 25% within six months 48% of
//          the time, the third that had risen most 22% (393 cards, 2025-26).
//          An earlier, smaller set showed almost none of it, so it counts half.
//   fame   How collected the Pokemon is, 1 to 1.6. Better in 4 years of 5 at
//          every grade. Counts half, because today's favourites were picked
//          knowing which ones rose.
const WEIGH = {
  raw: { cheap: 0,   room: 0.15, fame: 0.10 },
  mid: { cheap: 0.1, room: 0,    fame: 0.20 },
  ten: { cheap: 0.3, room: 0,    fame: 0.20 },
};
const FAME_MID = 0.112;                    // log of the middle card's 1.12
const FAR = 0.7;                           // past double or half, a gap is more likely a bad price
const _in = x => Math.max(-FAR, Math.min(FAR, x));

// Normal price of one PSA grade as a multiple of another: the middle card of 41
// old holos, December 2026. LADDER.psa9.psa8 is 1.97, so a PSA 9 is about twice a
// PSA 8. Raw is left out: sources disagree on what condition a raw price is for.
const LADDER = {
  psa7:  { psa8: 0.628, psa9: 0.319, psa10: 0.032 },
  psa8:  { psa7: 1.59, psa9: 0.508, psa10: 0.050 },
  psa9:  { psa7: 3.13, psa8: 1.97, psa10: 0.092 },
  psa10: { psa7: 31.7, psa8: 20.0, psa9: 10.8 },
};
// Log of what this grade "should" cost over what it does: above 0 is cheap.
// Null with fewer than two other real prices to go by.
function cheapness(prices, key, ladder = LADDER) {
  const now = prices && prices[key], row = ladder[key];
  if (!(now > 0) || !row) return null;
  const q = Object.keys(row).filter(k => prices[k] > 0).map(k => Math.log(prices[k] * row[k] / now)).sort((a, b) => a - b);
  if (q.length < 2) return null;
  return q.length % 2 ? q[q.length >> 1] : (q[q.length / 2 - 1] + q[q.length / 2]) / 2;
}
// Each signal as the move it adds to the year ahead, in logs.
function signals({ key, cheap, room, fame }) {
  const w = WEIGH[groupOf(key)];
  return {
    cheap: cheap == null ? 0 : w.cheap * _in(cheap),
    room: room == null ? 0 : w.room * _in(room),
    fame: fame > 0 ? w.fame * (Math.log(fame) - FAME_MID) : 0,
  };
}

// Chance the going rate rises by `up` or more within the year, before fees.
function jump({ key, shift = 0, minSd = 0, up = 0.25 }) {
  return mean(BY_YEAR[groupOf(key)].map(([m, sd]) => phi((m + shift - Math.log(1 + up)) / Math.max(sd, minSd))));
}

// =============================================================
// Confidence: one number out of 100, and where it came from
// =============================================================
// How often buying a card like this, at this price, made money after a year and
// selling fees, less points where there is little to go on. On cards the model
// had not seen: scored 26 to 50, 40% made money; 51 to 75, 59%; 76 and over,
// 82%. In 2021, the worst year, even the last group made money only 35% of the time.
//
//   market, pay         going rate without postage, and what you pay all in
//   cheap, room, fame   what other cards say (above)
//   shift, minSd        young sets and spikes, as punt() takes them
//   thin                hardly ever sells, so the going rate is a guess
//   untested            modern slabs: none were in the measurements
// `parts` adds up to the score exactly: [{ key, pts }].
const BANDS = [[25, 'red'], [50, 'amber'], [75, 'green'], [100, 'blue']];
const HITS = { amber: 0.40, green: 0.59, blue: 0.82, seen: 10344 };
const THIN_PTS = 5, UNTESTED_PTS = 10;
const bandOf = score => BANDS.find(([top]) => score <= top)[1];
function confidence({ key, market, pay, cheap, room, fame, shift = 0, minSd = 0, thin = false, untested = false }) {
  if (!(market > 0) || !(pay > 0)) return null;
  const sig = signals({ key, cheap, room, fame });
  const at = (p, sh) => mean(BY_YEAR[groupOf(key)].map(([m, sd]) => phi((m + sh + Math.log(market * (1 - SELL_FEE) / p)) / Math.max(sd, minSd)))) * 100;
  const parts = [], base = at(market, 0);
  let was = base, said = Math.round(base);
  parts.push({ key: 'start', pts: said });
  const step = (k, now, keep) => {
    const pts = Math.round(now) - said;
    was = now; said += pts;
    if (pts || keep) parts.push({ key: k, pts });
  };
  step('price', at(pay, 0), true);
  let sh = 0;
  for (const k of ['cheap', 'room', 'fame']) if (sig[k]) { sh += sig[k]; step(k, at(pay, sh)); }
  if (shift) { sh += shift; step('set', at(pay, sh)); }
  if (thin) step('thin', was - THIN_PTS);
  if (untested) step('untested', was - UNTESTED_PTS);
  const score = Math.max(1, Math.min(99, said));
  if (score !== said) parts[parts.length - 1].pts += score - said;
  return { score, band: bandOf(score), parts, shift: sh, sig, jump: jump({ key, shift: sh, minSd }) };
}
// Dearest price that still scores `want`. Null when no price down to a tenth of
// the going rate does.
function payFor(o, want) {
  let lo = o.market * 0.1, hi = o.market * 1.5;
  if (confidence({ ...o, pay: lo }).score < want) return null;
  if (confidence({ ...o, pay: hi }).score >= want) return hi;
  for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2; if (confidence({ ...o, pay: m }).score >= want) lo = m; else hi = m; }
  return lo;
}

// =============================================================
// Hedging
// =============================================================
// What a one-in-ten bad year cost, fees included, bought in the same months:
// one card, three at once, three bought six months apart, and one card at a
// fifth under. Old holos rise and fall together (their yearly results are 0.7 to
// 0.8 correlated), so a second card hardly helps. Time and price do.
const HEDGE = {
  raw: { one: 0.38, three: 0.32, apart: 0.23, under: 0.23 },
  mid: { one: 0.52, three: 0.49, apart: 0.37, under: 0.40 },
  ten: { one: 0.54, three: 0.46, apart: 0.39, under: 0.42 },
};
// Several bets as one. They share the year and differ only in their own luck.
// bets: [{ key, market, pay, shift, minSd }]. Same answer every time it is asked.
function together(bets, draws = 240) {
  const L = bets.filter(b => b && b.market > 0 && b.pay > 0), paid = L.reduce((a, b) => a + b.pay, 0);
  if (!L.length) return null;
  if (L.length === 1) { const p = punt(L[0]); return { win: p.win, ev: p.ev, worst10: p.worst10, paid }; }   // one card: the card page's own numbers
  let seed = 7;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647, all = [], wins = [];
  for (let y = 0; y < BY_YEAR.raw.length; y++) {
    let up = 0;
    for (let d = 0; d < draws; d++) {
      let back = 0;
      for (const b of L) {
        const [m, sd] = BY_YEAR[groupOf(b.key)][y];
        back += b.market * (1 - SELL_FEE) * Math.exp(m + (b.shift || 0) + Math.max(sd, b.minSd || 0) * Z[Math.floor(rnd() * Z.length)]);
      }
      const v = back / paid - 1;
      all.push(v); if (v > 0) up++;
    }
    wins.push(up / draws);
  }
  all.sort((a, b) => a - b);
  return { win: mean(wins), ev: mean(all), worst10: all[Math.floor(all.length / 10)], paid };
}

// =============================================================
// Is it the card?
// =============================================================
// Words that mean it is not one ordinary slab of the card.
const NOT_IT = new RegExp([
  String.raw`\b(proxy|prox(?:ies)?|orica|custom|fan ?art|replica|unofficial|not official|extended art(?:work)?|display|metal|gold plated|stickers?|jumbo|digital|lot|bundle|choose|pick your|potential|possible|estimated|regrade|ungraded|raw|equivalent|contender|candidate|keychain|magnet|poster|empty|label|crack(?:ed)?|damaged|repack|mystery|slab only|case only|read desc(?:ription)?|see desc(?:ription)?|topps|bandai|carddass|coin|pin|acrylic|art print|playmat|binder|sleeve|qualifier|authentic|altered|error|misprint|mislabel(?:led)?|no symbol|prerelease|staff|stamped|winner|non[- ]?holo|reverse|energy symbol|you choose)\b`,
  String.raw`psa (?:ready|worthy|quality|candidate|contender|potential|estimate)`,
  String.raw`psa\s*\d+\s*[+?!]?\?|\?\s*psa|psa\s*\d+\+`,
  String.raw`\b(?:like|for|not|possible|maybe|likely) psa\b`,
  String.raw`psa\s*\d\s*[-–/]\s*(?:psa\s*)?\d+\b(?!\s*/)`,
  String.raw`\bx ?[2-9]\b`,
].join('|'), 'i');
const OTHER_SLAB = /\b(?:cgc|bgs|sgc|beckett|gma|ags|pca|hga|ksa|cga|mnt)\b|\b(?:ace|tag|pg|get graded)\s*(?:\d|slab|graded)/i;
const OTHER_LANG = /\b(?:japan(?:ese)?|jpn?|jap|korean?|chinese|china|german|deutsch|french|fran[cç]ais|italian[oa]?|ital|spanish|espa[nñ]ol|portugu[eê]se?|dutch|nederlands|polish|russian|thai|indonesian?)\b|[぀-ヿ가-힯]/i;
const QUALIFIED = /psa\s*\d+\s*\(?\s*(?:oc|mc|mk|pd|of)\b/i;
// Later sets that print the old card again under its old number.
const REPRINTS = [[/celebrations|classic collection|25th/, /celebrations/], [/30th/, /30th/], [/anniversary/, /celebrations|30th/],
  [/evolutions/, /evolutions/], [/legendary collection/, /legendary/], [/base set 2(?![\d/])/, /base set 2/],   // not "Base Set 2/102"
  [/platinum/, /platinum/], [/call of legends/, /call of legends/]];

// The one PSA grade a title names, or null. Two different grades is a menu.
function gradeOf(title) {
  const re = /\bpsa[\s\-:.]*(?:gem\s*(?:mint|mt)|mint|nm[\s\-]*(?:mt|mint)?\+?|near mint(?:[\s\-]*mint)?|ex(?:cellent)?[\s\-]*(?:mt|mint)?|vg[\s\-]*ex|very good|vg|good|poor|pr|fair|graded?)?[\s\-:]*(10|[1-9](?:\.5)?)(?![\d/])\b/gi;
  const found = new Set([...String(title || '').matchAll(re)].map(m => m[1]));
  return found.size === 1 ? [...found][0] : null;
}

// `card`: { n name, s set, cn number, ct printed total, y release year, lang }.
// Returns { ok, g, print } or { no: reason }.
function identify(card, title) {
  const raw = String(title || ''), t = raw.toLowerCase().replace(/[’`]/g, "'");
  if (NOT_IT.test(t)) return { no: 'words' };
  if (OTHER_SLAB.test(t)) return { no: 'other slab' };
  if (card.lang !== 'JP' && OTHER_LANG.test(raw)) return { no: 'language' };
  if (card.lang === 'JP' && !/\b(?:japan(?:ese)?|jpn?|jap)\b|[぀-ヿ]/i.test(raw)) return { no: 'language' };
  if (QUALIFIED.test(t)) return { no: 'qualifier' };
  const g = gradeOf(t);
  if (!g || g.includes('.')) return { no: 'grade' };
  // The number and the set's total together. One alone is shared by dozens of
  // cards: 15/102 is Venusaur in Base Set and in Celebrations.
  const cn = parseInt(card.cn, 10), ct = parseInt(card.ct, 10), set = String(card.s || '').toLowerCase();
  const pairs = [...t.matchAll(/(?:^|[^\d])0*(\d{1,3})\s*\/\s*0*(\d{2,3})(?!\d)/g)].map(m => [+m[1], +m[2]]);
  const hash = [...t.matchAll(/(?:#|no\.?\s*)0*(\d{1,3})\b/g)].map(m => +m[1]);
  const hasSet = set === 'base' ? /\bbase\b/.test(t) : t.includes(set.replace(/^(ex|hs—) /, ''));
  if (pairs.length) { if (!pairs.some(([a, b]) => a === cn && (!ct || b === ct))) return { no: 'number' }; }
  else if (hash.length) { if (!hash.includes(cn) || !hasSet) return { no: 'number' }; }
  else return { no: 'no number' };
  const flat = s => s.replace(/[^a-z' ]/g, ' ').replace(/'s\b/g, 's');
  const words = flat(String(card.n || '').toLowerCase()).split(/\s+/).filter(w => w.length > 2);
  if (card.lang !== 'JP' && !words.every(w => flat(t).includes(w))) return { no: 'name' };
  for (const [w, ok] of REPRINTS) if (w.test(t) && !ok.test(set)) return { no: 'reprint' };
  const years = [...t.matchAll(/\b(19\d\d|20[0-4]\d)\b/g)].map(m => +m[1]);
  if (card.y && years.length && !years.some(y => Math.abs(y - card.y) <= 1.6)) return { no: 'year' };
  return { ok: true, g: +g, print: /1\s*st\b|first ed/.test(t) ? '1sted' : /shadowless/.test(t) ? 'shadowless' : 'unlimited' };
}

// What the label in the photo says against what the title claims. `label` is
// the worker's reading: { readable, grader, grade, number, first_edition,
// shadowless, language, name }. Returns { ok, why } or null when unreadable.
function labelCheck(card, g, print, label) {
  if (!label || !label.readable) return null;
  const no = why => ({ ok: false, why });
  const grader = String(label.grader || '').toUpperCase();
  if (grader && grader !== 'PSA') return no(`It is ${/^[AEIOU]/.test(grader) ? 'an' : 'a'} ${grader} slab, not PSA`);
  if (!grader) return null;
  if (label.grade == null || label.grade === '') return null;
  if (parseFloat(label.grade) !== g) return no(`The label says PSA ${label.grade}`);
  const jp = /jap|^jp/i.test(label.language || ''), lang = String(label.language || '');
  if (card.lang !== 'JP' && lang && !/^en/i.test(lang)) return no(jp ? 'It is the Japanese card' : `It is the ${lang} card`);
  if (card.lang === 'JP' && lang && !jp) return no('It is not the Japanese card');
  const num = parseInt(String(label.number || '').replace(/^[^\d]*/, ''), 10);
  if (num && num !== parseInt(card.cn, 10)) return no(`The label says #${num}, not #${parseInt(card.cn, 10)}`);
  const first = String(card.n || '').toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).filter(w => w.length > 3).pop();
  if (first && label.name && card.lang !== 'JP' && !String(label.name).toLowerCase().includes(first)) return no(`The label says ${label.name}`);
  if (print === '1sted' && !label.first_edition) return no('The label does not say 1st Edition');
  if (print === 'shadowless' && !label.shadowless) return no('The label does not say Shadowless');
  if (print === 'unlimited' && label.shadowless) return { ok: true, why: 'The label says Shadowless' };
  if (print === 'unlimited' && label.first_edition) return { ok: true, why: 'The label says 1st Edition' };
  return { ok: true, why: 'The label matches' };
}

// =============================================================
// Is it cheap?
// =============================================================
const RULES = {
  off: 0.20,          // this far under the going rate before it is worth waking you
  good: 0.08,
  tooCheap: 0.55,     // past this it has always been something else
  soldDays: 45,       // a sale older than this is not "the going rate"
  minScore: 20, minPct: 98,
  save: 20,           // and at least this many pounds
  printGap: 2.2,      // a "1st Edition" under 2.2 times the Unlimited price
  askOverSold: 1.33,  // second cheapest ask against the last sale, middle of 54 cards
  thin: 5,            // price moved this often or less in 90 days: hardly ever sells
  thinExtra: 0.10,    // so ask for this much more off before believing it
};

// The going rate for one grade out of a Collectr reply, in pounds: the latest
// price or the middle of the last 90 days, whichever is lower, so one silly
// sale does not make everything after it look cheap. `moves` counts how often
// the price changed, which is the nearest thing to a sales count in there.
const PRINT_RE = { '1sted': /1st\s*edition/i, shadowless: /shadowless/i, unlimited: /^(?!.*(1st\s*edition|shadowless)).*$/i };
function rateFrom(data, print, key, usd) {
  const names = Object.keys((data && data.prints) || {}), name = names.find(n => (PRINT_RE[print] || PRINT_RE.unlimited).test(n));
  const last = name && data.prints[name] ? data.prints[name][key] : 0;
  if (!(last > 0) || !(usd > 0)) return null;
  const rows = (data.price_history || []).filter(h => h.print === name && h.grade === key && h.price > 0)
    .map(h => [Date.parse(h.date), h.price]).sort((a, b) => a[0] - b[0]);
  const end = rows.length ? rows[rows.length - 1][0] : 0, near = rows.filter(h => h[0] >= end - 90 * 86400000).map(h => h[1]);
  const mid = near.length ? [...near].sort((a, b) => a - b)[near.length >> 1] : last;
  return {
    sold: Math.min(last, mid) * usd, soldTs: end || 0, cheap: cheapness(data.prints[name], key),
    moves: near.length >= 8 ? near.filter((p, i) => i && Math.abs(p - near[i - 1]) > 0.002 * p).length : null,
  };
}

// What it costs to have it in your hand, in pounds. eBay UK prices already
// include the buyer's fee: £312.70 is a £300 card. From abroad, 20% VAT is
// charged on the price and the postage together.
function landed({ price, shipping, country, currency = 'GBP' }, fx = {}) {
  const rate = currency === 'GBP' ? 1 : currency === 'USD' ? fx.usd : currency === 'EUR' ? fx.eur : 0;
  if (!(price > 0) || !(rate > 0)) return 0;
  const abroad = !!country && country !== 'GB';
  const post = shipping != null ? shipping * rate : abroad ? 18 : 5;
  return currency === 'GBP' ? price + post : (price * rate + post) * (abroad ? 1.2 : 1);
}

// One listing against what the card sells for.
//   l    { pay, print, sellerPct, sellerScore, nextAsk, label }   label: labelCheck's answer
//   ref  { sold, soldTs, moves, unlimited }   from rateFrom, or your own price
// level: alert, check, good, fair, over, none. Only `alert` may reach the phone.
function assess(l, ref = {}, { now = Date.now(), off: want = RULES.off } = {}) {
  const why = [], sold = ref.sold > 0 ? ref.sold : 0, thin = ref.moves != null && ref.moves <= RULES.thin;
  if (thin) want += RULES.thinExtra;
  if (!(l.pay > 0)) return { level: 'none', off: null, line: 0, why };
  if (l.label && !l.label.ok) return { level: 'none', wrong: true, off: null, line: 0, why: [l.label.why] };
  if (!sold) {
    // Asks on their own run about a third over sales, and one in five is out by
    // more than 40%. Enough to look closer, never enough to call it.
    const line = l.nextAsk > 0 ? l.nextAsk / RULES.askOverSold : 0;
    const off = line ? 1 - l.pay / line : null;
    return { level: off != null && off >= want ? 'check' : 'none', off, line, guess: true, why: ['No recent sale to compare it with'] };
  }
  // Somebody else asking less than the last sale means the market has moved.
  const line = l.nextAsk > 0 && l.nextAsk < sold ? l.nextAsk : sold;
  const off = 1 - l.pay / line + 1e-9, days = ref.soldTs ? (now - ref.soldTs) / 86400000 : null;
  if (line !== sold) why.push('Others now ask less than the last sale');
  if (thin) why.push('Hardly ever sells, so the going rate is rough');
  if (off < want) return { level: off >= RULES.good ? 'good' : off >= -0.05 ? 'fair' : 'over', off, line, days, why };
  const doubts = [];
  if (off > RULES.tooCheap) doubts.push('Too cheap to be right');
  if (days == null || days > RULES.soldDays) doubts.push(days == null ? 'The going rate has no date' : `The going rate is ${Math.round(days)} days old`);
  if (l.sellerPct != null && l.sellerPct < RULES.minPct) doubts.push(`Seller feedback is ${l.sellerPct}%`);
  if (l.sellerScore != null && l.sellerScore < RULES.minScore) doubts.push(`Seller has ${l.sellerScore} feedback`);
  if (!l.label) {
    if (l.print && l.print !== 'unlimited' && ref.unlimited > 0 && l.pay < ref.unlimited * RULES.printGap) doubts.push('Priced like an Unlimited copy');
    doubts.push('Read the label in the photo first');
  }
  if (line - l.pay < RULES.save) return { level: 'good', off, line, days, why };
  // `unread`: everything else is right and only the photo is left to check.
  return { level: doubts.length ? 'check' : 'alert', off, line, days, why: [...why, ...doubts], unread: !l.label && doubts.length === 1 };
}

// =============================================================
// Raw cards by condition: near mint is known, the rest is a share of it
// =============================================================
// Asking prices of the same card in different stated conditions, 131 cards on
// eBay UK and US, 22/12/2026, against TCGplayer's near mint price. Each is the
// middle card, then the middle half of cards. `any` is what raw copies of every
// condition sold for on PriceCharting. On cards left out of the sum the usual
// miss was 19% for LP, 24% for MP and 34% for HP. New cards turn up heavily
// played too rarely to measure, so that one leans on the older cards.
const RAW_SHARE = [
  { from: 2020, lp: [0.95, 0.90, 1], mp: [0.75, 0.67, 0.82], hp: [0.55, 0.42, 0.68], dmg: [0.40, 0.30, 0.52], any: 0.95 },
  { from: 2002, lp: [0.73, 0.62, 0.90], mp: [0.60, 0.50, 0.75], hp: [0.40, 0.28, 0.58], dmg: [0.38, 0.30, 0.50], any: 0.73 },
  { from: 0, lp: [0.72, 0.64, 0.88], mp: [0.55, 0.46, 0.67], hp: [0.42, 0.33, 0.54], dmg: [0.35, 0.29, 0.45], any: 0.53 },
];
// A market price is an average of past sales, and on a card that rarely sells it can
// be one odd sale: 1st Edition Dark Charizard read $266 with the cheapest copy listed
// at $900. If nobody will sell within half as much again, it is not a price to act on.
const buyable = (market, low) => market > 0 && !(low > market * 1.5);
const rawShare = year => RAW_SHARE.find(x => year >= x.from) || RAW_SHARE[2];

// The condition a raw listing claims: nm, lp, mp, hp, dmg, or '' when it does not
// say. A split claim ("NM/LP") counts as the lower one, because sellers round up.
// HP is also hit points, on every card, so "80 HP" and "HP280" are not a claim.
function conditionOf(text) {
  const t = ' ' + String(text || '') + ' ';
  if (/\bdmg\b|\bdamaged?\b|\bpoor\b|\bcreased?\b/i.test(t) && !/no (creases?|damage)|not damaged|heavily played/i.test(t)) return 'dmg';
  if (/heav(il)?y[ -]*play/i.test(t) || /\b(MP|LP) ?[\/-] ?HP\b/.test(t) || (/(^|[^\w])HP([^\w]|$)/.test(t) && !/\d\s*HP\b|\bHP\s*:?\s*\d/i.test(t))) return 'hp';
  if (/\bMP\b|moderate(ly)?[ -]*play|\bvery good\b|\bgood condition\b|\bwell played\b/i.test(t)) return 'mp';
  if (/\bLP\b|light(ly)?[ -]*play|\bexcellent\b/i.test(t)) return 'lp';
  if (/\bplayed\b/i.test(t) && !/\bun ?played\b|\b(never|not) played\b/i.test(t)) return 'mp';
  if (/\bNM\b|near ?mint|\bmint\b|pack ?fresh|\bunplayed\b/i.test(t)) return 'nm';
  return '';
}

// =============================================================
// Track record: tips on paper, settled later
// =============================================================
// A tip: { id, g, print, pay, line, p, ts }. `now` is what the card sells for
// today. A tip is settled once it is 30 days old, so it is not marked against
// the price it was called on.
const SETTLE_DAYS = 30;
function record(tips, priceNow, now = Date.now()) {
  const out = { tips: tips.length, settled: 0, wins: 0, beat: 0, said: 0, ret: 0 };
  let paid = 0, worth = 0;
  for (const t of tips) {
    if (!(now - t.ts >= SETTLE_DAYS * 86400000)) continue;
    const v = priceNow(t);
    if (!(v > 0) || !(t.pay > 0)) continue;
    out.settled++; paid += t.pay; worth += v;
    if (v > t.pay) out.wins++;
    if (v > t.line) out.beat++;                                // beat the going rate it was called at
    out.said += t.p || 0;
  }
  if (out.settled) { out.said /= out.settled; out.ret = worth / paid - 1; }
  return out;
}

root.Pickups = { buyable, RAW_SHARE, rawShare, conditionOf, rateFrom, FIRST_YEAR, BY_YEAR, BY_HOLD, SELL_FEE, RULES, SETTLE_DAYS, phi, groupOf, punt, WEIGH, LADDER, cheapness, signals, jump, HITS, BANDS, bandOf, confidence, payFor, HEDGE, together, gradeOf, identify, labelCheck, landed, assess, record };
})(typeof globalThis !== 'undefined' ? globalThis : this);
