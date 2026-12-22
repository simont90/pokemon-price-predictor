// Asks Apple's live push service whether it accepts a push key, before the
// worker is given it. Nothing is sent to anyone: the phone address is made up,
// so a good key is answered with "BadDeviceToken".
//
//   node tools/check-push-key.mjs AuthKey_ABC1234567.p8 KEYID TEAMID
//
// Prints Apple's one-word reason. The key itself is never printed.
import { connect } from 'node:http2';
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const [file, kid, iss] = process.argv.slice(2);
const part = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const head = `${part({ alg: 'ES256', kid })}.${part({ iss, iat: Math.floor(Date.now() / 1000) })}`;
const jwt = `${head}.${sign('sha256', Buffer.from(head), { key: createPrivateKey(readFileSync(file)), dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;

const apple = connect(process.env.APNS_HOST || 'https://api.push.apple.com');
const quit = word => { console.log(word); process.exit(0); };
apple.on('error', () => quit('NoAnswer'));
setTimeout(() => quit('NoAnswer'), 15000);

const req = apple.request({ ':method': 'POST', ':path': `/3/device/${'0'.repeat(64)}`, authorization: `bearer ${jwt}`,
  'apns-topic': 'com.simontariq.pokepredictor', 'apns-push-type': 'alert' });
let body = '';
req.setEncoding('utf8');
req.on('data', d => { body += d; });
req.on('error', () => quit('NoAnswer'));
req.on('end', () => { try { quit(JSON.parse(body).reason || 'NoAnswer'); } catch { quit('NoAnswer'); } });
req.end(JSON.stringify({ aps: { alert: 'check' } }));
