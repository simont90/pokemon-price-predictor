// The pickup rules, on real listings found in December 2026.  node test-pickups.mjs
import './pickups.js';
const { identify, labelCheck, landed, assess, punt, confidence, payFor, cheapness, together, bandOf, HITS, record, RULES, conditionOf, rawShare, RAW_SHARE } = globalThis.Pickups;

let ok = 0, bad = 0;
const t = (name, pass, got) => { pass ? ok++ : bad++; console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : ' → ' + JSON.stringify(got)}`); };
const near = (a, b, e = 0.02) => Math.abs(a - b) <= e;
const DAY = 86400000, now = Date.UTC(2026, 11, 22);

const snorlax = { n: 'Snorlax', s: 'Jungle', cn: '11', ct: 64, y: 1999.5, lang: 'EN' };
const venusaur = { n: 'Venusaur', s: 'Base', cn: '15', ct: 102, y: 1999, lang: 'EN' };
const dalakazam = { n: 'Dark Alakazam', s: 'Team Rocket', cn: '1', ct: 82, y: 2000.3, lang: 'EN' };
const dragonite = { n: 'Dragonite', s: 'Fossil', cn: '4', ct: 62, y: 1999.8, lang: 'EN' };
const rmewtwo = { n: "Team Rocket's Mewtwo ex", s: 'Destined Rivals', cn: '231', ct: 182, y: 2025.4, lang: 'EN' };
const zard151 = { n: 'Charizard ex', s: '151', cn: '199', ct: 165, y: 2023.7, lang: 'EN' };

// --- the title ---
const is = (c, title, g, print) => { const r = identify(c, title); t(`right card: ${title.slice(0, 60)}`, r.ok && r.g === g && r.print === print, r); };
const not = (c, title, why) => { const r = identify(c, title); t(`rejected (${why}): ${title.slice(0, 60)}`, r.no === why, r); };
is(dalakazam, 'Pokémon TCG Team Rocket Dark Alakazam 1/82 Unlimited Holo English PSA 10 - POP65', 10, 'unlimited');
is(dragonite, 'Dragonite 4/62 PSA 7 Fossil Holo', 7, 'unlimited');
is(snorlax, 'Snorlax 11/64 1st Edition Jungle Holo PSA 7 NM', 7, '1sted');
is(rmewtwo, "Team Rocket's Mewtwo ex PSA 10 Gem Mint 231/182 Destined Rivals SIR Pokemon TCG", 10, 'unlimited');
not(dragonite, '1999 Pokémon TCG Fossil Dragonite 19/62 Rare Regular Unlimited PSA 8', 'number');
not(venusaur, 'Venusaur 15/102 Celebrations Classic Collection PSA 10', 'reprint');
not(venusaur, 'Venusaur 15/102 Base Set 2021 PSA 9', 'year');
is({ n: 'Blastoise', s: 'Base', cn: '2', ct: 102, y: 1999, lang: 'EN' }, 'Blastoise Base Set 2/102 Holo PSA 8', 8, 'unlimited');
not(rmewtwo, "Very Likely PSA 10 Team Rocket's Mewtwo ex 231/182 SIR Holo Full Art", 'words');
not(snorlax, 'Snorlax 11/64 Jungle Holo PSA 8+ ready', 'words');
not(snorlax, 'Snorlax 11/64 Jungle Holo CGC 9 not PSA 9', 'words');
not(snorlax, 'Snorlax 11/64 Jungle ACE 9 PSA 9', 'other slab');
not(snorlax, 'Snorlax 11/64 Jungle Japanese PSA 9', 'language');
not(snorlax, 'Snorlax 11/64 Jungle PSA 8 PSA 9 available', 'grade');
not(snorlax, 'Snorlax Jungle Holo PSA 9', 'no number');

// --- the label: the three that got past the title ---
const lab = o => ({ readable: true, grader: 'PSA', grade: '10', language: 'English', first_edition: false, shadowless: false, ...o });
t('Snorlax titled 1st Edition is Unlimited', labelCheck(snorlax, 7, '1sted', lab({ grade: '7', number: '11', name: 'SNORLAX-HOLO' })).ok === false);
t('Charizard titled 151 #199/165 is Japanese', /Japanese/.test(labelCheck(zard151, 10, 'unlimited', lab({ number: '201', name: 'CHARIZARD ex', language: 'Japanese' })).why));
t('Mewtwo titled PSA 10 is an ACE slab', /an ACE slab/.test(labelCheck(rmewtwo, 10, 'unlimited', lab({ grader: 'ACE', number: '281', name: "TEAM ROCKET'S MEWTWO EX" })).why));
t('a matching label passes', labelCheck(dalakazam, 10, 'unlimited', lab({ number: '1', name: 'DARK ALAKAZAM-HOLO' })).ok === true);
t('the wrong grade fails', labelCheck(dragonite, 7, 'unlimited', lab({ grade: '6', number: '4', name: 'DRAGONITE-HOLO' })).ok === false);
t('the wrong number fails', labelCheck(dragonite, 7, 'unlimited', lab({ grade: '7', number: '19', name: 'DRAGONITE' })).ok === false);
t('an unreadable label settles nothing', labelCheck(dragonite, 7, 'unlimited', { readable: false }) === null && labelCheck(dragonite, 7, 'unlimited', null) === null);

// --- the price ---
t('eBay UK price already has the buyer fee in it', landed({ price: 312.7, shipping: 5.8, country: 'GB' }) === 318.5);
t('from the US: VAT on price and postage', near(landed({ price: 100, shipping: 20, currency: 'USD', country: 'US' }, { usd: 0.78 }), 112.32, .01));
t('no rate, no price', landed({ price: 100, currency: 'USD', country: 'US' }, {}) === 0);
const good = { ok: true }, seller = { sellerPct: 100, sellerScore: 400 };
const A = (l, ref, o) => assess({ ...seller, ...l }, { soldTs: now - 5 * DAY, ...ref }, { now, ...o });
t('a fifth under a recent sale, label read: alert', A({ pay: 240, label: good }, { sold: 300 }).level === 'alert');
t('the same with the label unread: check it', A({ pay: 240 }, { sold: 300 }).level === 'check');
t('an old sale never alerts', A({ pay: 240, label: good }, { sold: 300, soldTs: now - 90 * DAY }).level === 'check');
t('an undated sale never alerts', A({ pay: 240, label: good }, { sold: 300, soldTs: 0 }).level === 'check');
t('Chansey at a third of its price from a seller with no feedback', A({ pay: 580, label: good, sellerPct: 0, sellerScore: 0 }, { sold: 1230 }).level === 'check');
t('Snorlax "1st Edition" priced like an Unlimited copy is flagged', A({ pay: 234.89, print: '1sted' }, { sold: 447, unlimited: 117 }).why.includes('Priced like an Unlimited copy'));
t('a listing that is something else is never cheap', A({ pay: 234.89, print: '1sted', label: { ok: false, why: 'x' } }, { sold: 447 }).level === 'none');
t('a sale above what others now ask is not the going rate', near(A({ pay: 240, label: good, nextAsk: 260 }, { sold: 300 }).off, .077, .01));
t('Dark Alakazam at £3,070 against £3,611 is a good price, not an alert', A({ pay: 3070, label: good }, { sold: 3611 }).level === 'good');
t('no sale at all: asks alone never alert', A({ pay: 200, label: good, nextAsk: 400 }, { sold: 0 }).level === 'check');
t('Zapdos asked at £182 against £127 sold is over', A({ pay: 182, label: good }, { sold: 127 }).level === 'over');
t('a few pounds is not worth an alert', A({ pay: 30, label: good }, { sold: 40 }).level === 'good');
t('your own threshold is used', A({ pay: 240, label: good }, { sold: 300 }, { off: .3 }).level === 'good');

t('a card that hardly ever sells needs more off', A({ pay: 240, label: good }, { sold: 300, moves: 2 }).level === 'good' && A({ pay: 200, label: good }, { sold: 300, moves: 2 }).level === 'alert');
const hist = (ps, k = 'psa8') => ps.map((price, i) => ({ date: new Date(now - (ps.length - 1 - i) * 5 * DAY).toISOString(), print: 'Unlimited Holofoil', grade: k, price }));
const cr = (last, ps) => ({ prints: { 'Unlimited Holofoil': { psa8: last }, '1st Edition Holofoil': { psa8: 900 } }, price_history: hist(ps) });
const { rateFrom } = globalThis.Pickups;
t('one silly sale does not move the going rate', rateFrom(cr(400, [200, 210, 205, 200, 210, 205, 200, 210, 400]), 'unlimited', 'psa8', 1).sold === 205);
t('a falling price is taken at its latest', rateFrom(cr(150, [300, 280, 260, 240, 220, 200, 190, 170, 150]), 'unlimited', 'psa8', .8).sold === 120);
t('a price that never moves is thin', rateFrom(cr(200, Array(12).fill(200)), 'unlimited', 'psa8', 1).moves === 0);
t('each print has its own rate, and a missing grade has none', rateFrom(cr(200, []), '1sted', 'psa8', 1).sold === 900 && rateFrom(cr(200, []), 'shadowless', 'psa8', 1) === null && rateFrom(cr(200, []), 'unlimited', 'psa9', 1) === null);

// --- the bet ---
const at = (key, pay, pot = 3000) => punt({ key, market: 100, pay, pot });
const fair = at('psa8', 100), cheap = at('psa8', 80), dear = at('psa8', 120);
t('PSA 8 at the going rate: about 42% win after fees', near(fair.win, .42), fair.win);
t('a fifth under: about 69%, needing about 31%', near(cheap.win, .69) && near(cheap.breakEven, .31, .03), [cheap.win, cheap.breakEven]);
t('edge and average return agree on the side of nought', [fair, cheap, dear].every(p => p.edge > 0 === p.ev > 0 || Math.abs(p.ev) < .03));
t('the edge is the price paid', cheap.ev > fair.ev && fair.ev > dear.ev);
t('at the going rate it loses without the best year', fair.evNoBest < 0 && fair.stake === 0, fair.evNoBest);
t('a fifth under still pays without it', cheap.evNoBest > .05, cheap.evNoBest);
t('the top price is where that stops being true', Math.abs(punt({ key: 'psa8', market: 100, pay: cheap.maxPay }).evNoBest) < .01, cheap.maxPay);
t('the house takes 12.8% at the going rate', near(fair.houseCut, .128, .001));
t('a bad year on the stake costs a twentieth of the pot at most', [cheap, at('psa10', 80), at('psa8', 50)].every(p => p.stake > 0 && p.stakeShare <= .25 && p.stake * Math.max(0, -p.worst10) <= 150.01), [cheap.stake, at('psa8', 50).stake]);
t('worst and best years are 2021 and 2025', cheap.worst.year === 2021 && cheap.best.year === 2025);
t('a marked-down card is a worse bet', punt({ key: 'raw', market: 100, pay: 80, shift: -.42, minSd: .4 }).ev < at('raw', 80).ev);
t('nothing to bet on, no bet', punt({ key: 'psa8', market: 0, pay: 10 }) === null);

// --- the score ---
const cf = (key, pay, o = {}) => confidence({ key, market: 100, pay, ...o });
t('red to 25, amber to 50, green to 75, blue above', ['red', 'amber', 'amber', 'green', 'green', 'blue'].every((b, i) => bandOf([25, 26, 50, 51, 75, 76][i]) === b));
t('with nothing known it is the chance of a win after fees', ['raw', 'psa8', 'psa10'].every(k => [70, 100, 130].every(pay => near(cf(k, pay).score / 100, punt({ key: k, market: 100, pay }).win, .012))), cf('psa8', 100));
t('an old slab at the going rate is amber, a fifth under is green', cf('psa8', 100).band === 'amber' && cf('psa8', 80).band === 'green', [cf('psa8', 100).score, cf('psa8', 80).score]);
t('paying more never scores more', ['raw', 'psa8', 'psa10'].every(k => { let was = 100; for (let p = 40; p <= 200; p += 4) { const s = cf(k, p, { cheap: .2, fame: 1.3, thin: true }).score; if (s > was) return false; was = s; } return true; }));
t('the parts add up to the score', [['psa8', 80, {}], ['psa10', 85, { cheap: .4, fame: 1.6, thin: true }], ['raw', 105, { room: -.5, fame: 1 }], ['psa9', 300, { untested: true, minSd: .4, shift: -.55 }], ['psa9', 20, {}]].every(([k, p, o]) => { const c = cf(k, p, o); return c.parts.reduce((a, x) => a + x.pts, 0) === c.score && c.score >= 1 && c.score <= 99; }));
t('cheap for its other grades helps, dear hurts', cf('psa10', 100, { cheap: .5 }).score > cf('psa10', 100).score && cf('psa10', 100, { cheap: -.5 }).score < cf('psa10', 100).score);
t('and it counts for nothing on a raw card', cf('raw', 100, { cheap: .5 }).score === cf('raw', 100).score);
t('lagging the others helps a raw card only', cf('raw', 100, { room: .6 }).score > cf('raw', 100).score && cf('psa8', 100, { room: .6 }).score === cf('psa8', 100).score);
t('one wild price cannot run away with it', cf('psa10', 100, { cheap: 5 }).score === cf('psa10', 100, { cheap: .7 }).score);
t('little to go on costs points', cf('psa8', 80, { thin: true }).score === cf('psa8', 80).score - 5 && cf('psa8', 80, { untested: true }).score === cf('psa8', 80).score - 10);
t('the green price is where green starts', ['raw', 'psa8', 'psa10'].every(k => { const at = payFor({ key: k, market: 100 }, 51); return cf(k, at * .995).score >= 51 && cf(k, at * 1.02).score < 51; }), payFor({ key: 'psa8', market: 100 }, 51));
t('no price is low enough for some bets', payFor({ key: 'psa8', market: 100, shift: -3 }, 51) === null);
t('no price, no score', cf('psa8', 0) === null && confidence({ key: 'psa8', market: 0, pay: 5 }) === null);
t('cheapness reads the other grades', near(cheapness({ psa7: 62.8, psa8: 100, psa9: 197 }, 'psa8'), 0, .02) && cheapness({ psa7: 62.8, psa8: 70, psa9: 197 }, 'psa8') > .3 && cheapness({ psa7: 62.8, psa8: 140, psa9: 197 }, 'psa8') < -.3);
t('and says nothing on fewer than two of them', cheapness({ psa8: 100, psa9: 197 }, 'psa8') === null && cheapness({ psa7: 62.8, psa9: 197 }, 'psa8') === null);
const one = together([{ key: 'psa8', market: 100, pay: 100 }]), five = together(Array(5).fill({ key: 'psa8', market: 100, pay: 100 }));
t('five old slabs at once are barely safer than one', five.worst10 > one.worst10 && five.worst10 < one.worst10 + .12 && near(five.ev, one.ev, .03), [one, five]);
t('paying less is safer than either', together([{ key: 'psa8', market: 100, pay: 80 }]).worst10 > one.worst10 + .08);
t('the hit rates the page quotes rise with the score', HITS.amber < HITS.green && HITS.green < HITS.blue);

t('longer holds did better at every step', Object.values(globalThis.Pickups.BY_HOLD).every(r => r.every((v, i) => !i || v > r[i - 1])));

// --- the record ---
const tips = [{ pay: 80, line: 100, p: .7, ts: now - 60 * DAY, v: 120 }, { pay: 80, line: 100, p: .7, ts: now - 60 * DAY, v: 90 }, { pay: 80, line: 100, p: .7, ts: now - 40 * DAY, v: 60 }, { pay: 80, line: 100, p: .7, ts: now - 3 * DAY, v: 500 }];
const rec = record(tips, x => x.v, now);
t('only tips a month old are settled', rec.tips === 4 && rec.settled === 3);
t('strike rate, beating the line and the return', rec.wins === 2 && rec.beat === 1 && near(rec.ret, .125, .001) && near(rec.said, .7), rec);
t('rules are the ones the text quotes', RULES.off === .2 && RULES.soldDays === 45);

// ---- Raw cards by condition ----
for (const [title, want] of [
  ['Pokemon Gengar 5/62 Fossil Holo LP', 'lp'], ['Gengar 5/62 Fossil NM/LP WOTC', 'lp'], ['Gengar Fossil 5/62 LP/MP Holo', 'mp'], ['Charizard 4/102 MP-HP Base Set', 'hp'],
  ['Mewtwo 10/102 Heavily Played Base Set', 'hp'], ['Ninetales 12/102 Base Set Holo HP', 'hp'], ['Machamp 8/102 100 HP Holo Base', ''], ["Team Rocket's Mewtwo ex 081/182 HP280", ''],
  ['Pikachu 58/102 HP: 40 near mint', 'nm'], ['Blastoise 2/102 Near Mint Base Set', 'nm'], ['Dark Raichu 83/82 Moderately Played', 'mp'], ['Venusaur 15/102 played condition', 'mp'],
  ['Alakazam 1/102 never played pack fresh', 'nm'], ['Zapdos 15/62 creased', 'dmg'], ['Zapdos 15/62 no creases LP', 'lp'], ['Lugia 9/111 damaged', 'dmg'], ['Charizard ex 199/165 SIR', ''],
  ['. Heavily played (Poor) . Ungraded', 'hp'], ['. Lightly played (Excellent) . Ungraded', 'lp'], ['. Moderately played (Very good) . Ungraded', 'mp'], ['. Near mint or better . Ungraded', 'nm'],
]) t(`condition: ${title}`, conditionOf(title) === want, conditionOf(title));
t('an old card uses the old shares, a new one the new', rawShare(1999.8) === RAW_SHARE[2] && rawShare(2006) === RAW_SHARE[1] && rawShare(2023.7) === RAW_SHARE[0]);
t('worse condition is never worth more, and each sits inside its spread', RAW_SHARE.every(r => 1 >= r.lp[0] && r.lp[0] > r.mp[0] && r.mp[0] > r.hp[0] && r.hp[0] > r.dmg[0]
  && ['lp', 'mp', 'hp', 'dmg'].every(k => r[k][1] < r[k][0] && r[k][0] < r[k][2] || r[k][0] === 0.95)));

console.log(`\n${ok} passed, ${bad} failed`);
if (bad) process.exit(1);
