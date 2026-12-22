// Which of Collectr's sets is ours. Names are from Collectr's index, 22/12/2026.
// Every pair here used to be answered with the wrong set, or with none.  node test-collectr-sets.mjs
import { readFileSync } from 'node:fs';
const src = readFileSync('worker-paste-this.js', 'utf8');
const { _collectrNorm, collectrSetName } = new Function(src.slice(src.indexOf('function _collectrNorm'), src.indexOf('// The set page is server-rendered, so reading')) + ';return { _collectrNorm, collectrSetName }')();

const NAMES = ['Base Set 2', 'EX Team Rocket Returns', 'Dragon Majesty', 'EX Dragon Frontiers', 'Platinum Arceus', 'XY Promos', 'Celebrations: Classic Collection', 'Lost Origin Trainer Gallery',
  'Crown Zenith: Galarian Gallery', 'Hidden Fates: Shiny Vault', 'Generations: Radiant Collection', 'Base Set (1st Edition & Shadowless)', 'Base Set (Unlimited)', 'Team Rocket', 'EX Dragon', 'Platinum',
  'XY Base Set', 'Celebrations', 'Lost Origin', 'Crown Zenith', 'Hidden Fates', 'Generations', 'EX Legend Maker', 'EX FireRed & LeafGreen', 'Sword & Shield Base Set', 'Sun & Moon Base Set', 'SV: 151', 'Fossil',
  'Pokemon GO', 'Expedition', 'Undaunted', 'McDonald\'s Promos 2019', 'WoTC Promo'];
const index = Object.fromEntries(NAMES.map(n => [_collectrNorm(n), n]));
let ok = 0, bad = 0;
const t = (ours, want, variant = 'unlimited') => { const got = index[collectrSetName(index, ours, variant)] || null; got === want ? ok++ : bad++; console.log(`${got === want ? 'ok  ' : 'FAIL'} ${ours} (${variant}) is ${got}${got === want ? '' : ', want ' + want}`); };

t('Base', 'Base Set (Unlimited)'); t('Base', 'Base Set (1st Edition & Shadowless)', '1sted'); t('Base', 'Base Set (1st Edition & Shadowless)', 'shadowless');
for (const n of ['Base Set 2', 'Team Rocket', 'Platinum', 'Celebrations', 'Lost Origin', 'Crown Zenith', 'Hidden Fates', 'Generations', 'Fossil']) t(n, n);
t('Team Rocket', 'Team Rocket', '1sted');
t('Dragon', 'EX Dragon'); t('Team Rocket Returns', 'EX Team Rocket Returns'); t('Dragon Frontiers', 'EX Dragon Frontiers'); t('Legend Maker', 'EX Legend Maker');
t('XY', 'XY Base Set'); t('Sword & Shield', 'Sword & Shield Base Set'); t('Sun & Moon', 'Sun & Moon Base Set'); t('FireRed & LeafGreen', 'EX FireRed & LeafGreen'); t('151', 'SV: 151');
t('Pokémon GO', 'Pokemon GO'); t('Expedition Base Set', 'Expedition'); t('HS—Undaunted', 'Undaunted'); t('McDonald\'s Collection 2019', 'McDonald\'s Promos 2019'); t('Wizards Black Star Promos', 'WoTC Promo'); t('Arceus', 'Platinum Arceus');
t('Rocket', null); t('Fossils', null); t('', null);

console.log(`\n${ok} passed, ${bad} failed`);
if (bad) process.exit(1);
