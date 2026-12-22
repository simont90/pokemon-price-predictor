// The one-year odds, the raw-or-slab call and the product-page reader, run
// straight out of app.js with the browser parts stubbed.  node test-odds.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const cut = (from, to) => { const i = src.indexOf(from), j = src.indexOf(to, i); if (i < 0 || j < 0) throw new Error('marker moved: ' + from); return src.slice(i, j); };
const sets = { base3: { releaseDate: '1999/10/10' }, mod: { releaseDate: '2023/09/22' }, fresh: { releaseDate: new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10) } };
const ctx = vm.createContext({
  Map, Set, Math, Date, JSON, console, setsData: sets, _popDataCache: new Map(), gem: {}, facts: {}, trend: {},
  localStorage: { getItem: () => null, setItem() {} }, _sigCache: new Map(), _hcCache: new Map(),
});
vm.runInContext(readFileSync(new URL('./pickups.js', import.meta.url), 'utf8'), ctx);
vm.runInContext(`
  const BUY_SELL_FRICTION = 0.128, UK_RAW_SHIPPING_GBP = 5, ONLINE_BUY_GEM_PENALTY = 0.6, DEFAULT_GEM_RATE = 0.18, GRADING_CONFIDENCE_MIN = 0.90;
  const SUBGEM_DISTRIBUTION = { 9: .55, 8: .30, 7: .10, rawLike: .05 };
  const _isPlainGrade = k => k === 'raw' || /^psa\\d+$/.test(k);
  const _cardBasis = c => ({ sc: c ? c.sc : '' }), _prefersSlab = c => !!c && c.sc === 'base3';
  const popIdFor = (id, v) => !v || v === 'unlimited' ? id : id + '#' + v, pcIsUnavailable = () => false, getPCOverride = () => null;
  const getGemOverride = id => gem[id] || null, usdToGbp = x => x, gradeLabel = k => k, fmtShort = x => '£' + Math.round(x);
  const getCollectrData = id => trend[id] == null ? null : { trend: { u: { raw_90d: { pct: trend[id] } } } }, collectrPrintFor = () => 'u';
  const estimateUkSlabShipping = v => v < 40 ? 8 : v < 100 ? 15 : v < 250 ? 18 : v < 600 ? 22 : 25, gradePriceGBP = () => ({ gbp: 0 });
  ${cut("const PC_FACTS_KEY = ", '// A price that came from our own server')}
  ${cut('const ODDS_FIRST_YEAR', '// ---- What each PSA grade is worth today')}
  ${cut('function _gradingBreakEven(', '// Whether submitting your own copy')}
  ${cut('function _gradingBeatsBuying(', 'function _slabOnlyCandidates(')}
`, ctx);
const run = (code, o = {}) => { Object.assign(ctx, o); return vm.runInContext(code, ctx); };

let ok = 0, bad = 0;
const t = (name, pass, got) => { pass ? ok++ : bad++; console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : ' → ' + JSON.stringify(got)}`); };
const near = (a, b, e = 0.02) => Math.abs(a - b) <= e;

// --- page reader ---
const month = i => 1606806000000 + i * 2.63e9;
const page = `<div>volume:&nbsp;<a>3 sales per week</a></div><div>volume: 1 sale per day </div><div>volume: 1 sale per day </div>
<div>volume: 3 sales per week </div><div>volume: 1 sale per month </div><div>volume: 3 sales per year </div>
<script>VGPC.chart_data = {"boxonly":[[${month(0)},0]],"used":[[${month(0)},5000],[${month(1)},10000],[${month(2)},12000],[${month(3)},15000],[${month(4)},17000]]};
VGPC.pop_data = {"cgc":[1,2,3,4,5,6,7,8,9,10],"psa":[192,94,226,606,1680,2475,3087,3185,1165,51]};</script>`;
const f = run('parsePCFacts(page)', { page });
t('PSA counts come from the psa list, not cgc', f.pop.length === 10 && f.pop[7] === 3185 && f.pop[9] === 51, f.pop);
t('sales pace is per 90 days, PSA 10 from the sixth column', near(f.sales.psa7, 90, .1) && near(f.sales.raw, 38.6, .1) && near(f.sales.psa10, .7, .1), f.sales);
t('three-month raw move', f.m3 === 70, f.m3);
t('a page with none of it gives nothing', run('parsePCFacts("<html></html>")') === null);

// --- one-year odds ---
const old = { i: 'old', sc: 'base3' }, mod = { i: 'mod', sc: 'mod' }, fresh = { i: 'fresh', sc: 'fresh' }, undated = { i: 'u', sc: '' };
const po = (card, key, pay, market = 100) => run('priceOdds(card, key, { market, pay })', { card, key, pay, market });
t('old PSA 8 at market is 58%', near(po(old, 'psa8', 100).p, .58), po(old, 'psa8', 100));
t('a fifth under market is 82%', near(po(old, 'psa8', 80).p, .82), po(old, 'psa8', 80).p);
t('a fifth over market is 37%', near(po(old, 'psa8', 120).p, .37), po(old, 'psa8', 120).p);
t('worst and best years are 2021 and 2025', po(old, 'psa8', 100).loYear === 2021 && po(old, 'psa8', 100).hiYear === 2025);
t('selling fees lower it', po(old, 'raw', 100).net < po(old, 'raw', 100).p);
t('a new set is marked down hard', po(fresh, 'raw', 100).p < po(mod, 'raw', 100).p - .25, [po(fresh, 'raw', 100).p, po(mod, 'raw', 100).p]);
t('no release date is not treated as new', near(po(undated, 'raw', 100).p, po(mod, 'raw', 100).p, .001));
ctx.trend = { mod: 130 };
const spiked = po(mod, 'raw', 100); ctx.trend = {};
t('a card that more than doubled is marked down', spiked.spike === 130 && spiked.p < po(mod, 'raw', 100).p - .1, spiked);
t('no price, no odds', po(old, 'psa8', 0) === null && po(old, 'gamble', 100) === null);
t('dip odds follow the table and never rise with distance', near(run("dipOdds(card,'psa8',100,90)", { card: old }), .44) && run("dipOdds(card,'psa8',100,50)") < .13 && run("dipOdds(card,'psa8',100,110)") === 1);
t('odds are shown to the nearest five', run('oddsText(.62)') === '60%' && run('oddsText(.02)') === 'under 5%' && run('oddsText(.99)') === 'over 95%');

// --- what a raw copy comes back as ---
const sum = o => Object.values(o.p).reduce((a, b) => a + b, 0);
const go = (card, rungs = null, raw = 0) => run('gradingOdds(card, "unlimited", rungs, raw)', { card, rungs, raw });
const a = go(mod), e = go(old);
t('no counts on a modern card is called a guess', a.src === 'assumed' && near(sum(a), 1, 1e-9));
t('no counts on an old card uses its age, not 18%', e.src === 'era' && e.p[10] < .02 && near(sum(e), 1, 1e-9), e);
run("_notePcFacts('old', 1, { pop: [192,94,226,606,1680,2475,3087,3185,1165,51] })");
run("_notePcFacts('mod', 2, { pop: [5,3,12,40,180,700,2100,9800,41000,38000] })");
const c = go(old), m = go(mod);
t('counts win once they are read', c.src === 'counts' && c.n === 12761 && near(sum(c), 1, 1e-9), c);
t('modern takes one step down, old takes two', near(m.p[10], .6 * 38000 / 91840, .001) && near(c.p[10], .36 * 51 / 12761, .0005), [m.p[10], c.p[10]]);
ctx.gem = { mod: .3 };
t('your own gem rate sets the PSA 10 odds', near(go(mod).p[10], .18, .001) && go(mod).src === 'yours' && near(sum(go(mod)), 1, 1e-9)); ctx.gem = {};
const sold = o => Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + 1, { usd: o[i + 1] || 1, estimated: !o[i + 1] }]));
const gengar = { 1: 160, 2: 84, 3: 93.5, 4: 123.39, 5: 129, 6: 150, 7: 207.92, 8: 359.84, 9: 425, 10: 18000 };
const pl = go(old, sold(gengar), 83.79);
t('raw at a PSA 2 price means a played copy', pl.like === 2 && pl.p[8] + pl.p[9] + pl.p[10] < .05 && near(sum(pl), 1, 1e-9), pl);
t('raw above the low grades changes nothing', go(old, sold(gengar), 200).like === null);

// --- raw or slab ---
const strat = (g, raw, fee, odds) => [{ key: 'raw', today: raw + 5 }, { key: 'gamble', today: raw + 5 + fee, odds },
  ...Object.keys(g).map(k => ({ key: 'psa' + k, grade: +k, today: g[k] }))];
const call = (s, card = old) => run('slabOrRaw(card, s, "unlimited")', { s, card });
const g1 = call(strat(gengar, 83.79, 40, pl));
t('a PSA 1 oddity is not the break-even grade', g1.breakEven === 5, g1);
t('played raw copies mean buy the slab', g1.call === 'slab', g1);
const good = { 7: 300, 8: 420, 9: 700, 10: 2000 }, g2 = call(strat(good, 200, 30, m), mod);
t('a card that nearly always covers the cost is worth grading', g2.call === 'grade' && g2.p > .9, g2);
t('and the medals agree', run('_gradingBeatsBuying(s)', { s: strat(good, 200, 30, m) }) === true && run('_gradingBeatsBuying(s)', { s: strat(good, 200, 30, a) }) === false);
t('no grade covering the cost says so', call(strat({ 9: 20, 10: 30 }, 20, 30, m), mod).call === 'never');
t('guessed odds never give a verdict', /no odds/.test(run('slabOrRawText(card, s, "unlimited", "psa8").long', { card: { i: 'x', sc: 'mod' }, s: strat(good, 200, 30, a) })));
t('leave it raw when raw is the best buy', run('slabOrRawText(card, s, "unlimited", "raw").head', { card: old, s: strat(gengar, 83.79, 40, pl) }) === 'Leave it raw.');

console.log(`\n${ok}/${ok + bad} passed`);
process.exit(bad ? 1 : 0);
