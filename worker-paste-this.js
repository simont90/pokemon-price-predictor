import puppeteer from "@cloudflare/puppeteer";
import './pickups.js';   // the pickup rules, shared with the site: globalThis.Pickups

/**
 * Pokémon Price Predictor — Marketplace Scanner Worker
 * =====================================================
 * A Cloudflare Worker that proxies live listing data from:
 *   • eBay UK + eBay US — via the official Browse API (OAuth client_credentials)
 *   • Cardmarket EU     — via lightweight HTML scraping (no public API exists)
 *
 * Endpoints
 * ---------
 *   GET /search?q=<query>&max=<fairValueGBP>&grade=<raw|7|8|9|10>&fx=<usdToGbp>
 *       → returns { ebay_uk: [...], ebay_us: [...], cardmarket: [...], deals: [...] }
 *       where `deals` is a merged, value-scored list (cheapest vs fair value first).
 *
 *   GET /health   → simple OK probe
 *
 *   GET    /sync?key=<syncKey>   → returns last-saved blob (or {data:null,ts:0})
 *   PUT    /sync?key=<syncKey>   → body stored as the blob for this key
 *   DELETE /sync?key=<syncKey>   → wipes the blob for this key
 *       Cross-device sync for collection / wishlist / reassignments etc.
 *       Backed by a KV namespace bound as `SYNC_KV`. If the binding is
 *       missing, sync endpoints return 503 so the client can show a setup hint.
 *
 * Secrets (set with `wrangler secret put`):
 *   EBAY_CLIENT_ID
 *   EBAY_CLIENT_SECRET
 *
 * KV bindings (set in Cloudflare dashboard → Worker → Settings → Variables
 * → KV Namespace Bindings):
 *   SYNC_KV  → bind to a KV namespace named e.g. `pokemon-sync`
 *
 *
 * CORS: open to https://simont90.github.io (and localhost for dev). Tighten in
 * production by editing ALLOWED_ORIGINS below.
 */

const ALLOWED_ORIGINS = [
  'https://simont90.github.io',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

// Any port on the dev machine, not just 3000. The static server has no reason
// to own a fixed port, but the allowlist made it own one: on any other port
// every call from localhost failed CORS — sync, Collectr, the marketplace scan
// — which looks like the worker being down rather than an origin mismatch.
// Production stays an exact match; this only widens loopback.
const _LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
function _originAllowed(origin) {
  return ALLOWED_ORIGINS.includes(origin) || _LOCAL_ORIGIN_RE.test(origin);
}

const EBAY_TOKEN_URL = 'https://api.ebay.com/identity/v1/oauth2/token';
const EBAY_BROWSE_URL = 'https://api.ebay.com/buy/browse/v1/item_summary/search';
const CARDMARKET_SEARCH = 'https://www.cardmarket.com/en/Pokemon/Products/Search';

// ---- CORS helper ----
function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allow = _originAllowed(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, PUT, DELETE, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

// ---- Auth helpers (JWT + PBKDF2 password hashing) ----
async function _jwtKey(secret) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
function _b64u(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
function _b64uDec(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
async function jwtSign(payload, secret, days = 120) {
  const key = await _jwtKey(secret);
  const enc = new TextEncoder();
  const h = _b64u(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const now = Math.floor(Date.now() / 1000);
  const b = _b64u(enc.encode(JSON.stringify({ ...payload, iat: now, exp: now + days * 86400 })));
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${h}.${b}`));
  return `${h}.${b}.${_b64u(sig)}`;
}
async function jwtVerify(token, secret) {
  try {
    const [h, b, s] = token.split('.');
    if (!h || !b || !s) return null;
    const key = await _jwtKey(secret);
    const ok = await crypto.subtle.verify('HMAC', key, _b64uDec(s),
      new TextEncoder().encode(`${h}.${b}`));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(_b64uDec(b)));
    if (p.exp < Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch { return null; }
}
async function pwHash(password, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password),
    'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  return Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function hexToU8(hex) {
  const a = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) a[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  return a;
}
async function authMiddleware(request, env) {
  if (!env.JWT_SECRET) return null;
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  return jwtVerify(auth.slice(7), env.JWT_SECRET);
}

// ---- Auth route handlers ----
async function handleAuthRegister(request, env) {
  const ch = corsHeaders(request);
  if (!env.SYNC_KV) return _jsonResp(503, { error: 'Storage not configured.' }, ch);
  if (!env.JWT_SECRET) return _jsonResp(503, { error: 'JWT_SECRET not set in worker secrets.' }, ch);
  let body; try { body = await request.json(); } catch { return _jsonResp(400, { error: 'Invalid JSON.' }, ch); }
  const { username = '', password = '' } = body;
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username))
    return _jsonResp(400, { error: 'Username: 3–32 chars, letters/digits/._- only.' }, ch);
  if (password.length < 8)
    return _jsonResp(400, { error: 'Password must be at least 8 characters.' }, ch);
  const uKey = `auth:user:${username.toLowerCase()}`;
  if (await env.SYNC_KV.get(uKey)) return _jsonResp(409, { error: 'Username already taken.' }, ch);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const saltHex = Array.from(salt).map(b => b.toString(16).padStart(2, '0')).join('');
  const hash = await pwHash(password, salt);
  await env.SYNC_KV.put(uKey, JSON.stringify({ username, passwordHash: hash, salt: saltHex, createdAt: new Date().toISOString() }));
  const token = await jwtSign({ sub: username.toLowerCase() }, env.JWT_SECRET);
  return _jsonResp(200, { token, username, expiresAt: new Date(Date.now() + 120 * 86400000).toISOString() }, ch);
}

async function handleAuthLogin(request, env) {
  const ch = corsHeaders(request);
  if (!env.SYNC_KV) return _jsonResp(503, { error: 'Storage not configured.' }, ch);
  if (!env.JWT_SECRET) return _jsonResp(503, { error: 'JWT_SECRET not set in worker secrets.' }, ch);
  let body; try { body = await request.json(); } catch { return _jsonResp(400, { error: 'Invalid JSON.' }, ch); }
  const { username = '', password = '' } = body;
  const uKey = `auth:user:${username.toLowerCase()}`;
  const raw = await env.SYNC_KV.get(uKey);
  // Always hash (constant-time behaviour) before checking existence
  const rec = raw ? JSON.parse(raw) : null;
  // Accounts created by Sign in with Apple have no password at all.
  const salt = rec?.salt ? hexToU8(rec.salt) : crypto.getRandomValues(new Uint8Array(16));
  const hash = await pwHash(password, salt);
  if (!rec?.passwordHash || hash !== rec.passwordHash)
    return _jsonResp(401, { error: 'Invalid username or password.' }, ch);
  const user = JSON.parse(raw);
  const token = await jwtSign({ sub: username.toLowerCase() }, env.JWT_SECRET);
  return _jsonResp(200, { token, username: user.username, expiresAt: new Date(Date.now() + 120 * 86400000).toISOString() }, ch);
}

async function handleUserSync(request, env) {
  const ch = corsHeaders(request);
  if (!env.SYNC_KV) return _jsonResp(503, { error: 'Storage not configured.' }, ch);
  const claims = await authMiddleware(request, env);
  if (!claims) return _jsonResp(401, { error: 'Unauthorised — sign in first.' }, ch);
  const kvKey = `user:data:${claims.sub}`;
  if (request.method === 'GET') {
    const stored = await env.SYNC_KV.get(kvKey);
    if (!stored) return _jsonResp(200, { data: null, ts: 0 }, ch);
    return new Response(stored, { headers: { ...ch, 'Content-Type': 'application/json' } });
  }
  if (request.method === 'PUT') {
    const body = await request.text();
    if (body.length > 5 * 1024 * 1024) return _jsonResp(413, { error: 'Payload too large (max 5 MB).' }, ch);
    try { JSON.parse(body); } catch { return _jsonResp(400, { error: 'Body must be valid JSON.' }, ch); }
    await env.SYNC_KV.put(kvKey, body);
    return _jsonResp(200, { ok: true, ts: Date.now(), bytes: body.length }, ch);
  }
  if (request.method === 'DELETE') {
    await env.SYNC_KV.delete(kvKey);
    return _jsonResp(200, { ok: true }, ch);
  }
  return _jsonResp(405, { error: 'Method not allowed.' }, ch);
}

async function handleDeleteAccount(request, env) {
  const ch = corsHeaders(request);
  const claims = await authMiddleware(request, env);
  if (!claims) return _jsonResp(401, { error: 'Unauthorised.' }, ch);
  const rec = JSON.parse((await env.SYNC_KV?.get(`auth:user:${claims.sub}`)) || 'null');
  await Promise.all([
    env.SYNC_KV?.delete(`auth:user:${claims.sub}`),
    env.SYNC_KV?.delete(`user:data:${claims.sub}`),
    rec?.apple ? env.SYNC_KV?.delete(`auth:apple:${rec.apple}`) : null,
  ]);
  return _jsonResp(200, { ok: true }, ch);
}

// ---- Sign in with Apple ----
//
// A second way into the same accounts as /auth/login: the client (native
// sheet in the iOS app, Apple's JS popup on the website) gets an identity
// token from Apple and posts it here with the raw nonce. The token is
// verified against Apple's published keys, and the Apple user id is mapped
// to an account:
//   - already mapped              -> sign in to that account
//   - Bearer token of a signed-in
//     username account sent along -> link the Apple ID to it (data stays put)
//   - neither                      -> create an account keyed "apple:<id>"
// The reply has the same shape as /auth/login, so the client treats it
// identically. ':' cannot appear in a username, so the keys never collide.
//
// APPLE_AUDIENCES (optional, comma-separated) overrides the accepted token
// audiences: the app's bundle id and the website's Services ID.
const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';
const APPLE_DEFAULT_AUDIENCES = ['com.simontariq.pokepredictor', 'com.simontariq.pokepredictor.web'];
let _appleJwks = null;
let _appleJwksAt = 0;

async function _appleKeys(force = false) {
  if (!force && _appleJwks && Date.now() - _appleJwksAt < 6 * 3600 * 1000) return _appleJwks;
  const res = await fetch(APPLE_JWKS_URL);
  if (!res.ok) throw new Error(`Apple keys ${res.status}`);
  _appleJwks = (await res.json()).keys || [];
  _appleJwksAt = Date.now();
  return _appleJwks;
}

async function _sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Returns the verified claims, or { error } saying which check failed.
async function verifyAppleIdToken(idToken, rawNonce, audiences) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) return { error: 'Malformed identity token.' };
  const [h, b, sig] = parts;
  let header, claims;
  try {
    header = JSON.parse(new TextDecoder().decode(_b64uDec(h)));
    claims = JSON.parse(new TextDecoder().decode(_b64uDec(b)));
  } catch { return { error: 'Malformed identity token.' }; }
  if (header.alg !== 'RS256') return { error: 'Unexpected token algorithm.' };

  let keys = await _appleKeys();
  let jwk = keys.find(k => k.kid === header.kid);
  if (!jwk) { keys = await _appleKeys(true); jwk = keys.find(k => k.kid === header.kid); }
  if (!jwk) return { error: 'Unknown Apple signing key.' };
  const key = await crypto.subtle.importKey('jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, _b64uDec(sig),
    new TextEncoder().encode(`${h}.${b}`));
  if (!ok) return { error: 'Identity token signature is invalid.' };

  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== APPLE_ISSUER) return { error: 'Token was not issued by Apple.' };
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.some(a => audiences.includes(a))) return { error: `Token audience ${auds.join(',')} is not accepted.` };
  if (!(claims.exp > now - 60)) return { error: 'Identity token has expired.' };
  if (!claims.sub) return { error: 'Token has no subject.' };
  // Both clients send Apple the SHA-256 of a one-time nonce and post the raw
  // value here, so a token lifted from elsewhere cannot be replayed.
  if (!rawNonce || claims.nonce !== await _sha256Hex(rawNonce)) return { error: 'Nonce mismatch.' };
  return { claims };
}

async function handleAuthApple(request, env) {
  const ch = corsHeaders(request);
  if (!env.SYNC_KV) return _jsonResp(503, { error: 'Storage not configured.' }, ch);
  if (!env.JWT_SECRET) return _jsonResp(503, { error: 'JWT_SECRET not set in worker secrets.' }, ch);
  let body; try { body = await request.json(); } catch { return _jsonResp(400, { error: 'Invalid JSON.' }, ch); }
  const audiences = (env.APPLE_AUDIENCES || '').split(',').map(x => x.trim()).filter(Boolean);

  let verified;
  try {
    verified = await verifyAppleIdToken(body.idToken, body.nonce, audiences.length ? audiences : APPLE_DEFAULT_AUDIENCES);
  } catch (e) {
    return _jsonResp(502, { error: `Could not reach Apple to verify the sign-in (${e.message}).` }, ch);
  }
  if (verified.error) return _jsonResp(401, { error: verified.error }, ch);
  const appleId = verified.claims.sub;
  const linkKey = `auth:apple:${appleId}`;

  let sub = (JSON.parse((await env.SYNC_KV.get(linkKey)) || 'null'))?.sub || null;
  let linked = false, created = false;
  if (!sub) {
    const current = await authMiddleware(request, env);   // signed-in username account?
    if (current?.sub) {
      sub = current.sub;
      linked = true;
    } else {
      sub = `apple:${appleId}`;
      created = true;
    }
    await env.SYNC_KV.put(linkKey, JSON.stringify({ sub, linkedAt: new Date().toISOString() }));
  }

  const uKey = `auth:user:${sub}`;
  const user = JSON.parse((await env.SYNC_KV.get(uKey)) || 'null')
    || { username: 'Apple ID', createdAt: new Date().toISOString() };
  if (user.apple !== appleId) {
    user.apple = appleId;
    await env.SYNC_KV.put(uKey, JSON.stringify(user));
  }
  const token = await jwtSign({ sub }, env.JWT_SECRET);
  return _jsonResp(200, {
    token, username: user.username, apple: true, linked, created,
    expiresAt: new Date(Date.now() + 120 * 86400000).toISOString(),
  }, ch);
}

// ---- eBay OAuth client_credentials token (cached in memory per isolate) ----
let _ebayToken = null;
let _ebayTokenExp = 0;
async function getEbayToken(env) {
  const now = Date.now();
  if (_ebayToken && now < _ebayTokenExp - 60_000) return _ebayToken;
  const creds = btoa(`${env.EBAY_CLIENT_ID}:${env.EBAY_CLIENT_SECRET}`);
  const res = await fetch(EBAY_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${creds}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=https://api.ebay.com/oauth/api_scope',
  });
  if (!res.ok) throw new Error(`eBay token ${res.status}: ${await res.text()}`);
  const json = await res.json();
  _ebayToken = json.access_token;
  _ebayTokenExp = now + (json.expires_in * 1000);
  return _ebayToken;
}

// ---- eBay single listing (Browse API) ----
//
// searchEbay only ever asked for FIXED_PRICE, so auctions were invisible to the
// whole app. A pasted link is the one case where the listing is already chosen
// and the question is what it is worth — including a live auction, where the
// number that matters is the most you should bid rather than the price on
// screen right now.
//
// eBay item URLs carry the legacy id (ebay.co.uk/itm/123456789012), so the
// lookup goes through getItemByLegacyId rather than the RESTful item id.
const EBAY_ITEM_LEGACY_URL = 'https://api.ebay.com/buy/browse/v1/item/get_item_by_legacy_id';

function extractEbayItemId(raw) {
  const t = String(raw || '').trim();
  if (/^\d{9,15}$/.test(t)) return t;
  try {
    const u = new URL(t);
    if (!/(^|\.)ebay\./i.test(u.hostname)) return null;
    const m = u.pathname.match(/\/itm\/(?:.*\/)?(\d{9,15})/);
    if (m) return m[1];
    const q = u.searchParams.get('item') || u.searchParams.get('itemId');
    if (q && /^\d{9,15}$/.test(q)) return q;
  } catch {}
  const loose = t.match(/\b(\d{12,15})\b/);
  return loose ? loose[1] : null;
}

// Listings with variations (a seller offering several cards under one item)
// carry ?var= in the URL. Without it eBay rejects the legacy lookup outright
// rather than picking one, so the id alone is not enough to price the thing.
function extractEbayVariationId(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    const v = u.searchParams.get('var');
    return v && /^\d{6,20}$/.test(v) ? v : null;
  } catch { return null; }
}

function ebayMarketplaceFor(raw) {
  const t = String(raw || '');
  if (/ebay\.co\.uk/i.test(t)) return { id: 'EBAY_GB', cur: 'GBP' };
  if (/ebay\.de/i.test(t))     return { id: 'EBAY_DE', cur: 'EUR' };
  if (/ebay\.com\.au/i.test(t)) return { id: 'EBAY_AU', cur: 'AUD' };
  if (/ebay\.ca/i.test(t))     return { id: 'EBAY_CA', cur: 'CAD' };
  return { id: 'EBAY_US', cur: 'USD' };
}

const _num = v => { const n = parseFloat(v); return isFinite(n) ? n : null; };

// GET /ebay-item?url=<listing url or item id>
async function handleEbayItem(request, env, url) {
  const ch = { ...corsHeaders(request), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (!env.EBAY_CLIENT_ID || !env.EBAY_CLIENT_SECRET) {
    return _jsonResp(503, { error: 'eBay credentials are not configured on the worker.' }, ch);
  }
  const raw = (url.searchParams.get('url') || '').trim();
  if (!raw) return _jsonResp(400, { error: 'Pass ?url= an eBay listing link or item id.' }, ch);
  const itemId = extractEbayItemId(raw);
  if (!itemId) return _jsonResp(400, { error: 'That does not look like an eBay listing link.' }, ch);
  const mk = ebayMarketplaceFor(raw);

  let token;
  try { token = await getEbayToken(env); }
  catch (e) { return _jsonResp(502, { error: `eBay auth failed: ${e.message}` }, ch); }

  const hdrs = {
    Authorization: `Bearer ${token}`,
    'X-EBAY-C-MARKETPLACE-ID': mk.id,
    Accept: 'application/json',
  };
  const varId = extractEbayVariationId(raw);
  const api = new URL(EBAY_ITEM_LEGACY_URL);
  api.searchParams.set('legacy_item_id', itemId);
  if (varId) api.searchParams.set('legacy_variation_id', varId);

  let r = await fetch(api.toString(), { headers: hdrs });
  let d = null;
  if (r.status === 404) return _jsonResp(200, { found: false, reason: 'not_found', item_id: itemId }, ch);
  if (r.ok) {
    d = await r.json();
  } else {
    const body = await r.text().catch(() => '');
    // 11006: this id is a group of variations. Without a chosen variation there
    // is no single price, so take the cheapest and say which one was priced —
    // guessing silently would price a card the listing may not even be for.
    if (/11006/.test(body)) {
      const grp = new URL('https://api.ebay.com/buy/browse/v1/item/get_items_by_item_group');
      grp.searchParams.set('item_group_id', itemId);
      const gr = await fetch(grp.toString(), { headers: hdrs });
      if (gr.ok) {
        const gj = await gr.json();
        const items = Array.isArray(gj.items) ? gj.items.filter(Boolean) : [];
        if (items.length) {
          items.sort((a, b) => (_num(a.price?.value) ?? 1e12) - (_num(b.price?.value) ?? 1e12));
          d = items[0];
          d.__variationOf = items.length;
        }
      }
    }
    if (!d) {
      return _jsonResp(502, { error: `eBay item ${r.status}`, detail: body.slice(0, 200), item_id: itemId }, ch);
    }
  }

  const opts = d.buyingOptions || [];
  const isAuction = opts.includes('AUCTION');
  // On an auction the headline price IS the current bid; on a BIN it is the
  // asking price. Reading one as the other is how a bid ceiling ends up wrong.
  const price = _num(d.price?.value);
  const bid   = _num(d.currentBidPrice?.value);
  const ship  = _num(d.shippingOptions?.[0]?.shippingCost?.value);

  return _jsonResp(200, {
    found: true,
    item_id: itemId,
    marketplace: mk.id,
    title: d.title || '',
    url: d.itemWebUrl || raw,
    image: d.image?.imageUrl || d.thumbnailImages?.[0]?.imageUrl || null,
    condition: d.condition || null,
    // eBay's own condition for a raw trading card: "Lightly played (Excellent)" and so on.
    card_condition: ((d.conditionDescriptors || []).flatMap(x => (x.values || []).map(v => v.content)).filter(Boolean).join(', ')) || null,
    seller: d.seller?.username || null,
    seller_feedback_pct: _num(d.seller?.feedbackPercentage),
    seller_feedback_score: d.seller?.feedbackScore ?? null,
    currency: d.price?.currency || mk.cur,
    price,                                   // BIN ask, or current bid on an auction
    current_bid: isAuction ? (bid ?? price) : null,
    bid_count: isAuction ? (d.bidCount ?? 0) : null,
    is_auction: isAuction,
    buy_it_now: opts.includes('FIXED_PRICE'),
    end_time: d.itemEndDate || null,
    shipping: ship,
    shipping_currency: d.shippingOptions?.[0]?.shippingCost?.currency || d.price?.currency || mk.cur,
    item_location: d.itemLocation?.country || null,
    top_rated: !!d.topRatedBuyingExperience,
    // Set when the link was a variation group and we priced one of several.
    variation_count: d.__variationOf || null,
    variation_note: d.__variationOf
      ? `This link is a listing with ${d.__variationOf} variations; priced on the cheapest. Open it and pick the exact card to be sure.`
      : null,
    returns: d.returnTerms?.returnsAccepted ?? null,
    fetched_at: Date.now(),
  }, ch);
}

// ---- eBay search (Browse API) ----
// We pull a wide page (up to 100 listings per marketplace) so the client-side
// risk band has the full catalog to rate — including premium overpriced ones.
// Without this, sort=price+limit=15 means popular cards only ever surface the
// 15 cheapest results, which for graded singles is mostly mislabeled junk.
async function searchEbay(env, marketplaceId, query, maxPrice, currency) {
  const token = await getEbayToken(env);
  const url = new URL(EBAY_BROWSE_URL);
  url.searchParams.set('q', query);
  url.searchParams.set('limit', '100');
  url.searchParams.set('sort', 'price'); // cheapest first
  // Filter: BIN only, price <= maxPrice in marketplace currency, condition: used or new
  const filters = [
    'buyingOptions:{FIXED_PRICE}',
    `price:[..${maxPrice.toFixed(2)}]`,
    `priceCurrency:${currency}`,
    'itemLocationCountry:' + (marketplaceId === 'EBAY_GB' ? 'GB' : 'US'),
  ];
  url.searchParams.set('filter', filters.join(','));

  const res = await fetch(url.toString(), {
    headers: {
      'Authorization': `Bearer ${token}`,
      'X-EBAY-C-MARKETPLACE-ID': marketplaceId,
      'Accept': 'application/json',
    },
  });
  if (!res.ok) {
    const txt = await res.text();
    return { error: `eBay ${marketplaceId} ${res.status}`, detail: txt.slice(0, 200), items: [] };
  }
  const json = await res.json();
  const items = (json.itemSummaries || []).map(it => ({
    title: it.title,
    price: parseFloat(it.price?.value || '0'),
    currency: it.price?.currency || currency,
    image: it.image?.imageUrl || it.thumbnailImages?.[0]?.imageUrl || '',
    url: it.itemWebUrl,
    condition: it.condition || '',
    seller: it.seller?.username || '',
    location: it.itemLocation?.country || '',
    source: marketplaceId === 'EBAY_GB' ? 'eBay UK' : 'eBay US',
  }));
  return { items };
}

// ---- Cardmarket scrape (no public API; light HTML parse) ----
// We do a single GET against their search page and pull the product/price rows
// from the table. Cardmarket changes their HTML occasionally; if the structure
// shifts, update the regexes below.
async function searchCardmarket(query, maxEUR) {
  const url = new URL(CARDMARKET_SEARCH);
  url.searchParams.set('searchString', query);
  url.searchParams.set('idCategory', '6');
  url.searchParams.set('idGame', '6');
  url.searchParams.set('maxPrice', Math.round(maxEUR).toString());
  url.searchParams.set('sortBy', 'price_asc');

  const res = await fetch(url.toString(), {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; pokemon-price-predictor/1.0)',
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  if (!res.ok) {
    return { error: `Cardmarket ${res.status}`, items: [] };
  }
  const html = await res.text();

  // Each product row is rendered inside a <div class="row no-gutters" ...>.
  // We extract: product name, link, lowest price ("from"), and image.
  const items = [];
  const productRegex = /<a[^>]+href="(\/en\/Pokemon\/Products\/Singles\/[^"]+)"[^>]*>([^<]+)<\/a>[\s\S]*?<div class="col-price[^>]*>\s*<span[^>]*>([\d,\.]+)\s*&euro;/g;
  let m;
  while ((m = productRegex.exec(html)) !== null && items.length < 50) {
    const [, href, name, priceStr] = m;
    const price = parseFloat(priceStr.replace(/\./g, '').replace(',', '.'));
    if (!isNaN(price) && price > 0 && price <= maxEUR) {
      items.push({
        title: name.trim(),
        price,
        currency: 'EUR',
        image: '',
        url: `https://www.cardmarket.com${href}`,
        condition: '',
        seller: '',
        location: 'EU',
        source: 'Cardmarket',
      });
    }
  }
  return { items };
}

// ---- Score & merge ----
function scoreDeals(buckets, fairValueGBP, fxUsdToGbp, fxEurToGbp) {
  const all = [];
  for (const item of buckets) {
    let priceGBP = item.price;
    if (item.currency === 'USD') priceGBP = item.price * fxUsdToGbp;
    if (item.currency === 'EUR') priceGBP = item.price * fxEurToGbp;
    const spreadPct = fairValueGBP > 0 ? ((fairValueGBP - priceGBP) / fairValueGBP) * 100 : 0;
    let signal = 'WATCH';
    if (spreadPct >= 25) signal = 'STRONG VALUE';
    else if (spreadPct >= 10) signal = 'VALUE';
    else if (spreadPct >= 0) signal = 'FAIR';
    else signal = 'PREMIUM';
    all.push({ ...item, priceGBP, spreadPct, signal });
  }
  all.sort((a, b) => b.spreadPct - a.spreadPct);
  return all;
}

// ---- eBay listing image proxy ----
// Accepts ?url=<eBay listing URL>, fetches the listing page, and extracts
// all carousel image URLs from eBay's embedded JSON data and meta tags.
// No extra API permissions needed — reads the public listing page.
// No Cache-Control meant browsers fell back to heuristic caching and held a
// response for hours on their own initiative. Every route that caches on
// purpose does it in KV with a TTL it chooses, so a second, invisible cache in
// front of that only serves stale data after a fix — which is exactly what
// happened when the Collectr grade ids were corrected and clients kept reading
// the old ladder back out of their own cache.
function _jsonResp(status, body, ch) {
  return new Response(JSON.stringify(body), { status, headers: {
    ...ch, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

async function handleImgProxy(request, env, url) {
  const ch = corsHeaders(request);
  const rawUrl = (url.searchParams.get('url') || '').trim();
  if (!rawUrl) return _jsonResp(400, { error: 'Missing url param.' }, ch);

  const m = rawUrl.match(/\/itm\/(\d+)/);
  if (!m) return _jsonResp(400, { error: 'Paste a direct eBay listing URL (must contain /itm/{id}).' }, ch);
  const itemId = m[1];

  // Use Browse API item endpoint — same OAuth token as /search, no extra permissions.
  // Pipe chars in the item ID path segment must be percent-encoded.
  let token;
  try { token = await getEbayToken(env); } catch (e) {
    return _jsonResp(503, { error: `eBay auth failed: ${e.message}` }, ch);
  }

  const encodedId = `v1%7C${itemId}%7C0`;
  const hi = u => u.replace(/s-l\d+(\.\w+)$/, 's-l1600$1');

  for (const mktId of ['EBAY_GB', 'EBAY_US']) {
    let resp;
    try {
      resp = await fetch(`https://api.ebay.com/buy/browse/v1/item/${encodedId}`, {
        headers: { 'Authorization': `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': mktId, 'Accept': 'application/json' },
      });
    } catch { continue; }
    if (!resp.ok) continue;
    const item = await resp.json();
    const images = [];
    if (item.image?.imageUrl) images.push(hi(item.image.imageUrl));
    for (const img of (item.additionalImages || [])) {
      if (img.imageUrl) images.push(hi(img.imageUrl));
    }
    if (!images.length) continue;
    const price = item.price ? { value: item.price.value, currency: item.price.currency } : null;
    return new Response(JSON.stringify({ images, title: item.title || '', itemId, price }), {
      headers: { ...ch, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
    });
  }
  return _jsonResp(404, { error: 'Listing not found or images unavailable.' }, ch);
}

// ---- AI card grading ----
// POST /grade-card — body: { imageUrl?: string } | { imageB64: string, mimeType: string }
// Requires ANTHROPIC_API_KEY secret in Cloudflare dashboard.
// Returns { centering, corners, edges, surface, verdict }
async function handleGradeCard(request, env) {
  const ch = corsHeaders(request);
  let body;
  try { body = await request.json(); } catch { return _jsonResp(400, { error: 'Invalid JSON body.' }, ch); }

  let { imageUrl, imageB64, mimeType = 'image/jpeg' } = body || {};
  if (!imageUrl && !imageB64) return _jsonResp(400, { error: 'Provide imageUrl or imageB64.' }, ch);
  if (!env.ANTHROPIC_API_KEY) return _jsonResp(503, { error: 'ANTHROPIC_API_KEY not configured in worker secrets.' }, ch);

  // Fetch image server-side and convert to base64 — avoids relying on Claude's API fetching
  // arbitrary CDN URLs which can fail for eBay images or other restricted hosts.
  if (imageUrl && !imageB64) {
    let imgResp;
    try {
      imgResp = await fetch(imageUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CardGrader/1.0)' },
      });
    } catch (e) {
      return _jsonResp(502, { error: `Could not fetch image: ${e.message}` }, ch);
    }
    if (!imgResp.ok) return _jsonResp(502, { error: `Image fetch failed: HTTP ${imgResp.status}` }, ch);
    mimeType = imgResp.headers.get('Content-Type')?.split(';')[0] || 'image/jpeg';
    const buf = await imgResp.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    imageB64 = btoa(binary);
  }

  const imageContent = { type: 'image', source: { type: 'base64', media_type: mimeType, data: imageB64 } };

  const prompt = `You are a PSA trading card grading expert assessing a Pokémon card photo taken by a private seller.

PHOTO CONTEXT: Most seller photos are taken with the card still in a penny sleeve or toploader, and from non-professional angles. This means:
- Sleeve glare, reflection, and plastic texture are NOT card defects — ignore them.
- You may not be able to fully see corner tips or edge detail — if visibility is poor, default to 8 (cautious) rather than assuming 10.
- Holo shimmer, rainbow pattern, and light bounce off foil are NOT surface scratches.

WHAT PSA ACTUALLY GRADES (focus here):

1. CENTERING — the single most objective factor. Compare left/right border widths and top/bottom border widths.
   PSA 10 = ≤55/45 on both axes (borders look visually even)
   PSA 9  = ≤60/40
   PSA 8  = ≤65/35
   PSA 7  = ≤70/30
   Score: 10=clearly centred, 8=slightly off, 6=noticeably off, 4=severely off

2. WHITENING — the #1 reason cards fail PSA 10. Look for white fibre or print showing through on corner tips and along edges, especially on dark-bordered cards. Even faint whitening on one corner caps at PSA 9.
   corners: 10=razor-sharp tips, zero whitening; 8=near-invisible micro-fraying at most; 6=visible whitening or rounding on one or more corners; 4=clear rounding or chipping
   edges: 10=all four edges clean with no white fibre; 8=barely detectable at one point; 6=visible whitening or nicks; 4=heavy damage

3. SURFACE — scratches and print defects only. Not reflections.
   10=no marks; 8=faint genuine scratches only under direct light; 6=clearly visible scratches or print lines; 4=creases, indentations, or staining

Grade conservatively: if you cannot confirm a feature is defect-free due to the photo angle or sleeve, score 8 not 10.

Write one sentence under 20 words identifying the primary grading risk (centering, whitening, or surface).

Reply with ONLY this JSON — no markdown, no extra text:
{"centering":10,"corners":8,"edges":10,"surface":10,"verdict":"Likely PSA 9 — faint corner whitening on top-right is the ceiling."}

Valid score values: 4, 6, 8, or 10 only.`;

  let claudeResp;
  try {
    claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 256,
        messages: [{ role: 'user', content: [imageContent, { type: 'text', text: prompt }] }],
      }),
    });
  } catch (e) {
    return _jsonResp(502, { error: `Claude API unreachable: ${e.message}` }, ch);
  }

  if (!claudeResp.ok) {
    const errTxt = await claudeResp.text().catch(() => '');
    return _jsonResp(502, { error: `Claude API error ${claudeResp.status}: ${errTxt.slice(0, 120)}` }, ch);
  }

  const result = await claudeResp.json();
  const raw = (result.content?.[0]?.text || '').trim();

  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    const m = raw.match(/\{[\s\S]*?\}/);
    if (m) try { parsed = JSON.parse(m[0]); } catch {}
  }
  if (!parsed) return _jsonResp(502, { error: 'Could not parse grading response.' }, ch);

  const valid = [4, 6, 8, 10];
  ['centering', 'corners', 'edges', 'surface'].forEach(k => {
    if (!valid.includes(parsed[k])) parsed[k] = 8;
  });

  return new Response(JSON.stringify(parsed), {
    headers: { ...ch, 'Content-Type': 'application/json' },
  });
}

// ---- AI chat proxy (Anthropic → OpenAI-compatible SSE) ----
async function handleAiChat(request, env) {
  const ch = corsHeaders(request);
  if (!env.ANTHROPIC_API_KEY) return _jsonResp(503, { error: 'ANTHROPIC_API_KEY not configured.' }, ch);

  let body;
  try { body = await request.json(); } catch { return _jsonResp(400, { error: 'Invalid JSON.' }, ch); }

  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const systemMsg = msgs.find(m => m.role === 'system');
  const chatMsgs = msgs.filter(m => m.role !== 'system');
  if (!chatMsgs.length) return _jsonResp(400, { error: 'No messages.' }, ch);

  const upResp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: Math.min(8192, Math.max(256, body.max_tokens || 1500)),
      stream: true,
      ...(systemMsg ? { system: systemMsg.content } : {}),
      messages: chatMsgs,
    }),
  });

  if (!upResp.ok) {
    const err = await upResp.text().catch(() => '');
    return _jsonResp(upResp.status, { error: `Anthropic error: ${err.slice(0, 200)}` }, ch);
  }

  // Transform Anthropic SSE → OpenAI-compatible SSE
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  (async () => {
    const reader = upResp.body.getReader();
    let buf = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          try {
            const j = JSON.parse(data);
            if (j.type === 'content_block_delta' && j.delta?.type === 'text_delta' && j.delta.text) {
              const chunk = JSON.stringify({ choices: [{ delta: { content: j.delta.text } }] });
              await writer.write(encoder.encode(`data: ${chunk}\n\n`));
            } else if (j.type === 'message_stop') {
              await writer.write(encoder.encode('data: [DONE]\n\n'));
            }
          } catch {}
        }
      }
    } finally {
      await writer.close().catch(() => {});
    }
  })();

  return new Response(readable, {
    headers: { ...ch, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' },
  });
}

// ---- TCGPlayer price API ----
// Uses TCGPlayer's internal marketplace API (mpapi.tcgplayer.com) which returns
// JSON price data per printing type without requiring auth.
async function handleTcgPrice(request, url) {
  const ch = corsHeaders(request);
  const productId = (url.searchParams.get('productId') || '').trim();
  if (!productId || !/^\d+$/.test(productId)) return _jsonResp(400, { error: 'productId required (digits only)' }, ch);

  let data;
  try {
    const r = await fetch(`https://mpapi.tcgplayer.com/v2/product/${productId}/pricepoints`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'application/json',
        'Referer': 'https://www.tcgplayer.com/',
        'Origin': 'https://www.tcgplayer.com',
      },
      cf: { cacheEverything: true, cacheTtl: 900 },
    });
    if (!r.ok) return _jsonResp(r.status, { error: `TCGPlayer API returned ${r.status}` }, ch);
    data = await r.json();
  } catch (e) {
    return _jsonResp(502, { error: `Fetch failed: ${e.message}` }, ch);
  }

  if (!Array.isArray(data) || data.length === 0) return _jsonResp(404, { error: 'No price data for this product' }, ch);

  // Pick the most relevant printing type; prefer foil/holo variants
  const PREF = ['holofoil', '1st edition holofoil', 'unlimited holofoil', 'foil', 'reverse holofoil', '1st edition normal', 'normal', 'unlimited'];
  const sorted = [...data].sort((a, b) => {
    const ai = PREF.indexOf((a.printingType || '').toLowerCase());
    const bi = PREF.indexOf((b.printingType || '').toLowerCase());
    const aRank = ai === -1 ? 99 : ai;
    const bRank = bi === -1 ? 99 : bi;
    if (aRank !== bRank) return aRank - bRank;
    return (b.marketPrice || 0) - (a.marketPrice || 0);
  });

  const pick = sorted[0];
  const market = pick.marketPrice || 0;
  const mid = pick.listedMedianPrice || 0;

  if (market <= 0 && mid <= 0) return _jsonResp(404, { error: 'All prices are zero for this product' }, ch);

  return _jsonResp(200, {
    market,
    low: 0,
    mid,
    high: 0,
    directLow: 0,
    printingType: pick.printingType,
    allPrices: data.map(p => ({ type: p.printingType, market: p.marketPrice, mid: p.listedMedianPrice })),
    source: 'tcgplayer-mpapi',
  }, ch);
}

// ---- OAuth 2.1 Authorization Server (for Claude.ai MCP integration) ----
// Implements Dynamic Client Registration (RFC 7591) + Authorization Code + PKCE.

function _oauthLoginPage(params, error = '') {
  const qs = new URLSearchParams(params).toString();
  return `<!DOCTYPE html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorise — Pokémon Price Predictor</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}
.box{background:#1a1a1a;border:1px solid #2a2a2a;border-radius:14px;padding:32px 28px;width:100%;max-width:360px}
h1{margin:0 0 4px;font-size:1.15rem;color:#e8b634}
p{margin:0 0 20px;font-size:0.83rem;color:#888;line-height:1.5}
label{font-size:0.78rem;color:#aaa;display:block;margin-bottom:4px;margin-top:12px}
input{width:100%;background:#111;border:1px solid #333;border-radius:8px;color:#eee;padding:10px 12px;font-size:0.95rem;outline:none}
input:focus{border-color:#e8b634}
button{width:100%;margin-top:20px;background:#e8b634;color:#111;border:none;border-radius:8px;padding:12px;font-size:0.95rem;font-weight:600;cursor:pointer}
.err{background:rgba(220,50,50,.15);border:1px solid rgba(220,50,50,.4);border-radius:8px;padding:10px 12px;margin-top:14px;font-size:0.83rem;color:#f88}
</style></head><body>
<div class="box">
  <h1>Pokémon Price Predictor</h1>
  <p>Claude is requesting read access to your collection. Sign in to authorise.</p>
  <form method="POST" action="/oauth/authorize?${qs}">
    <label for="u">Username</label>
    <input id="u" name="username" type="text" autocomplete="username" required autofocus>
    <label for="p">Password</label>
    <input id="p" name="password" type="password" autocomplete="current-password" required>
    <button type="submit">Authorise Claude</button>
  </form>
  ${error ? `<div class="err">${error}</div>` : ''}
</div></body></html>`;
}

async function handleOAuthMeta(request, env, url) {
  const base = `${url.protocol}//${url.host}`;
  return new Response(JSON.stringify({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['read'],
  }), { headers: { 'Content-Type': 'application/json', ...corsHeaders(request) } });
}

async function handleOAuthRegister(request, env) {
  const ch = corsHeaders(request);
  if (!env.SYNC_KV) return _jsonResp(503, { error: 'storage_error' }, ch);
  let body = {};
  try { body = await request.json(); } catch {}
  const clientId = crypto.randomUUID();
  const client = {
    client_id: clientId,
    redirect_uris: body.redirect_uris || [],
    client_name: body.client_name || '',
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code'],
    response_types: ['code'],
  };
  await env.SYNC_KV.put(`oauth:client:${clientId}`, JSON.stringify(client), { expirationTtl: 365 * 86400 });
  return new Response(JSON.stringify(client), { status: 201, headers: { 'Content-Type': 'application/json', ...ch } });
}

async function handleOAuthAuthorize(request, env, url) {
  if (!env.SYNC_KV) return new Response('Storage not configured', { status: 503 });
  const clientId = url.searchParams.get('client_id') || '';
  const redirectUri = url.searchParams.get('redirect_uri') || '';
  const state = url.searchParams.get('state') || '';
  const codeChallenge = url.searchParams.get('code_challenge') || '';
  const codeChallengeMethod = url.searchParams.get('code_challenge_method') || '';
  const params = { client_id: clientId, redirect_uri: redirectUri, state, code_challenge: codeChallenge, code_challenge_method: codeChallengeMethod, response_type: 'code' };

  if (clientId) {
    const clientRaw = await env.SYNC_KV.get(`oauth:client:${clientId}`);
    if (!clientRaw) return new Response('Unknown client_id', { status: 400 });
  }

  if (request.method === 'GET') {
    return new Response(_oauthLoginPage(params), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }

  // POST — form submission
  let username = '', password = '';
  try { const fd = await request.formData(); username = fd.get('username') || ''; password = fd.get('password') || ''; }
  catch { return new Response('Bad request', { status: 400 }); }

  const uKey = `auth:user:${username.toLowerCase()}`;
  const userRaw = await env.SYNC_KV.get(uKey);
  const fail = () => new Response(_oauthLoginPage(params, 'Invalid username or password'), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  if (!userRaw) return fail();
  const user = JSON.parse(userRaw);
  const hash = await pwHash(password, hexToU8(user.salt));
  if (hash !== user.passwordHash) return fail();

  const code = crypto.randomUUID();
  await env.SYNC_KV.put(`oauth:code:${code}`, JSON.stringify({ sub: username.toLowerCase(), clientId, redirectUri, codeChallenge, codeChallengeMethod }), { expirationTtl: 600 });

  const dest = new URL(redirectUri);
  dest.searchParams.set('code', code);
  if (state) dest.searchParams.set('state', state);
  return Response.redirect(dest.toString(), 302);
}

async function handleOAuthToken(request, env) {
  const ch = corsHeaders(request);
  if (!env.SYNC_KV) return _jsonResp(503, { error: 'storage_error' }, ch);
  if (!env.JWT_SECRET) return _jsonResp(503, { error: 'server_error' }, ch);

  let grantType, code, codeVerifier;
  const ct = request.headers.get('Content-Type') || '';
  if (ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data')) {
    const fd = await request.formData().catch(() => new FormData());
    grantType = fd.get('grant_type'); code = fd.get('code'); codeVerifier = fd.get('code_verifier');
  } else {
    const body = await request.json().catch(() => ({}));
    grantType = body.grant_type; code = body.code; codeVerifier = body.code_verifier;
  }

  if (grantType !== 'authorization_code') return _jsonResp(400, { error: 'unsupported_grant_type' }, ch);
  if (!code) return _jsonResp(400, { error: 'invalid_request', error_description: 'missing code' }, ch);

  const codeDataRaw = await env.SYNC_KV.get(`oauth:code:${code}`);
  if (!codeDataRaw) return _jsonResp(400, { error: 'invalid_grant' }, ch);
  await env.SYNC_KV.delete(`oauth:code:${code}`);
  const codeData = JSON.parse(codeDataRaw);

  if (codeData.codeChallenge) {
    if (!codeVerifier) return _jsonResp(400, { error: 'invalid_grant', error_description: 'code_verifier required' }, ch);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
    if (_b64u(digest) !== codeData.codeChallenge) return _jsonResp(400, { error: 'invalid_grant' }, ch);
  }

  const accessToken = await jwtSign({ sub: codeData.sub }, env.JWT_SECRET, 120);
  return _jsonResp(200, { access_token: accessToken, token_type: 'bearer', expires_in: 120 * 86400 }, ch);
}

// ---- AI query parser (natural language → structured card search params) ----
// pokemontcg.io fetch with a 24h KV cache, one retry on 429/5xx, and an
// optional API key. The anonymous tier rate-limits Cloudflare's shared egress
// IPs hard, so a cache hit is both faster and far more reliable.
// Returns the parsed body, or { _error: {status|error} } on failure.
async function _pcgFetch(url, env, cacheTtlSec) {
  const ttl = cacheTtlSec || 86400;
  const ck = 'pcg:' + url.slice(0, 480);
  if (env.SYNC_KV) {
    try { const hit = await env.SYNC_KV.get(ck, 'json'); if (hit) return hit; } catch (e) {}
  }
  const headers = { 'User-Agent': 'PokemonPricePredictor/1.0' };
  if (env.POKEMONTCG_API_KEY) headers['X-Api-Key'] = env.POKEMONTCG_API_KEY;

  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 700));
    let r;
    try { r = await fetch(url, { headers }); }
    catch (e) { last = { error: e.message }; continue; }
    if (r.ok) {
      let data; try { data = await r.json(); } catch (e) { last = { error: 'bad json' }; break; }
      if (env.SYNC_KV) {
        try { await env.SYNC_KV.put(ck, JSON.stringify(data), { expirationTtl: ttl }); } catch (e) {}
      }
      return data;
    }
    last = { status: r.status };
    if (r.status !== 429 && r.status < 500) break; // 404 and friends won't improve
  }
  return { _error: last || { error: 'unknown' } };
}

async function handleAiQuery(request, env, url) {
  const ch = corsHeaders(request);
  if (!env.ANTHROPIC_API_KEY) return _jsonResp(503, { error: 'ANTHROPIC_API_KEY not configured.' }, ch);

  const q = (url.searchParams.get('q') || '').trim();
  if (!q) return _jsonResp(400, { error: 'Missing ?q= parameter.' }, ch);

  const SYSTEM = `You are a Pokémon TCG card search query parser. Extract search intent from a natural language query and return ONLY a valid JSON object with no prose, no markdown, and no explanation.

Fields:
- vintage: boolean — true for WOTC/classic/pre-2004 era (1999–2003: Base Set, Jungle, Fossil, Gym, Neo, Legendary Collection, etc.)
- modern: boolean — true for post-2004 era (EX, Diamond & Pearl, Black & White, XY, Sun & Moon, Sword & Shield, Scarlet & Violet, etc.)
- grade: number|null — a SINGLE specific PSA grade (10, 9, 8, 7, 6, 5) or null; use null if a range is given
- gradeMin: number|null — lower bound of a PSA grade range (e.g. 7 for "PSA 10-7"); null if not a range query
- gradeMax: number|null — upper bound of a PSA grade range (e.g. 10 for "PSA 10-7"); null if not a range query
- gradeType: "psa"|null — "psa" if PSA grading mentioned at all without a specific single grade, null otherwise
- maxGBP: number|null — max budget in GBP (extract from "under £X", "cheap", "affordable", "budget", "less than £X", bare "£X")
- minGBP: number|null — minimum price in GBP (from "over £X", "at least £X")
- rarity: "holo"|"fullart"|"altart"|"secret"|"rainbow"|null
- pokemon: string|null — specific Pokémon name, capitalised (e.g. "Charizard", "Pikachu", "Mewtwo"); null if not mentioned
- setName: string|null — specific set in English (e.g. "Base Set", "Neo Genesis", "Jungle", "151", "Prismatic Evolutions"); null if not mentioned
- dealsOnly: boolean — true if user wants deals, value, undervalued, cheap finds, or bargains

Examples:
"vintage PSA under £150" → {"vintage":true,"modern":false,"grade":null,"gradeMin":null,"gradeMax":null,"gradeType":"psa","maxGBP":150,"minGBP":null,"rarity":null,"pokemon":null,"setName":null,"dealsOnly":false}
"vintage PSA 10-7 under £150" → {"vintage":true,"modern":false,"grade":null,"gradeMin":7,"gradeMax":10,"gradeType":"psa","maxGBP":150,"minGBP":null,"rarity":null,"pokemon":null,"setName":null,"dealsOnly":false}
"cheap Charizard" → {"vintage":false,"modern":false,"grade":null,"gradeMin":null,"gradeMax":null,"gradeType":null,"maxGBP":null,"minGBP":null,"rarity":null,"pokemon":"Charizard","setName":null,"dealsOnly":true}
"PSA 9 Base Set holos under £500" → {"vintage":true,"modern":false,"grade":9,"gradeMin":null,"gradeMax":null,"gradeType":"psa","maxGBP":500,"minGBP":null,"rarity":"holo","pokemon":null,"setName":"Base Set","dealsOnly":false}
"modern alt art deals under £100" → {"vintage":false,"modern":true,"grade":null,"gradeMin":null,"gradeMax":null,"gradeType":null,"maxGBP":100,"minGBP":null,"rarity":"altart","pokemon":null,"setName":null,"dealsOnly":true}
"affordable Pikachu vintage" → {"vintage":true,"modern":false,"grade":null,"gradeMin":null,"gradeMax":null,"gradeType":null,"maxGBP":50,"minGBP":null,"rarity":null,"pokemon":"Pikachu","setName":null,"dealsOnly":true}
"Neo Genesis rare finds" → {"vintage":true,"modern":false,"grade":null,"gradeMin":null,"gradeMax":null,"gradeType":null,"maxGBP":null,"minGBP":null,"rarity":null,"pokemon":null,"setName":"Neo Genesis","dealsOnly":true}`;

  let claudeResp;
  try {
    claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 200,
        system: SYSTEM,
        messages: [{ role: 'user', content: q }],
      }),
    });
  } catch (e) {
    return _jsonResp(502, { error: `Claude API unreachable: ${e.message}` }, ch);
  }

  if (!claudeResp.ok) {
    const errTxt = await claudeResp.text().catch(() => '');
    return _jsonResp(502, { error: `Claude API error ${claudeResp.status}: ${errTxt.slice(0, 80)}` }, ch);
  }

  const result = await claudeResp.json();
  const raw = (result.content?.[0]?.text || '').trim();

  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    const m = raw.match(/\{[\s\S]*?\}/);
    if (m) try { parsed = JSON.parse(m[0]); } catch {}
  }
  if (!parsed) return _jsonResp(502, { error: 'Failed to parse AI response.' }, ch);

  return new Response(JSON.stringify(parsed), {
    headers: { ...ch, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
  });
}

// ---- Main handler ----
async function handle(request, env, ctx) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(request) });
  if (url.pathname === '/health') return new Response('ok', { headers: corsHeaders(request) });
  // The root has no job, but it is the URL a person pastes into a browser or
  // into the sync panel's Worker URL field. Answering "Not found" there reads
  // like the worker is down when every route beside it is fine.
  if (url.pathname === '/' || url.pathname === '') {
    return _jsonResp(200, {
      ok: true,
      worker: 'pokemon-marketplace',
      note: 'Alive. This URL is the base — paste it into the app\'s sync panel as-is; the app appends its own path.',
      routes: ['/health', '/search', '/collectr', '/sync', '/pop', '/pop-history', '/cert', '/sales', '/prices', '/mcp'],
    }, { ...corsHeaders(request), 'Content-Type': 'application/json' });
  }
  if (url.pathname === '/market-intel' || url.pathname === '/vintage-intel') return handleMarketIntel(request, env, ctx);

  if (url.pathname === '/sync') return handleSync(request, env, url);
  if (url.pathname === '/mcp') return handleMcp(request, env, url);
  if (url.pathname === '/img-proxy') return handleImgProxy(request, env, url);
  if (url.pathname === '/grade-card' && request.method === 'POST') return handleGradeCard(request, env);
  if (url.pathname === '/.well-known/oauth-authorization-server') return handleOAuthMeta(request, env, url);
  if (url.pathname === '/oauth/register') return handleOAuthRegister(request, env);
  if (url.pathname === '/oauth/authorize') return handleOAuthAuthorize(request, env, url);
  if (url.pathname === '/oauth/token' && request.method === 'POST') return handleOAuthToken(request, env);
  if (url.pathname === '/auth/register' && request.method === 'POST') return handleAuthRegister(request, env);
  if (url.pathname === '/auth/login' && request.method === 'POST') return handleAuthLogin(request, env);
  if (url.pathname === '/auth/apple' && request.method === 'POST') return handleAuthApple(request, env);
  if (url.pathname === '/user/sync') return handleUserSync(request, env);
  if (url.pathname === '/auth/account' && request.method === 'DELETE') return handleDeleteAccount(request, env);
  if (url.pathname === '/ai/chat' && request.method === 'POST') return handleAiChat(request, env);
  if (url.pathname === '/ai/query') return handleAiQuery(request, env, url);
  if (url.pathname === '/tcg-price') return handleTcgPrice(request, url);
  if (url.pathname === '/price-warm') return handlePriceWarm(request, env, url);
  if (url.pathname === '/prices') return handlePricesBatch(request, env, url);
  if (url.pathname === '/collectr') return handleCollectr(request, env, url);
  if (url.pathname === '/collectr-find') return handleCollectrFind(request, env, url);
  if (url.pathname === '/alerts' || url.pathname === '/alerts/test') return handleAlerts(request, env, url);
  if (url.pathname === '/slab-check') return handleSlabCheck(request, env, url);
  if (url.pathname === '/vintage-raw') return handleVintageRaw(request, env);
  if (url.pathname === '/ebay-item') return handleEbayItem(request, env, url);
  if (url.pathname === '/pop')   return handlePopQuery(request, env, url);
  if (url.pathname === '/pop-history') return handlePopHistory(request, env, url);
  if (url.pathname === '/cert')  return handleCertLookup(request, env, url);
  if (url.pathname === '/sales') return handleSalesQuery(request, env, url);
  if (url.pathname !== '/search') return new Response('Not found', { status: 404, headers: corsHeaders(request) });

  const q = url.searchParams.get('q') || '';
  const fairValueGBP = parseFloat(url.searchParams.get('max') || '0');
  const fxUsdToGbp = parseFloat(url.searchParams.get('fx') || '0.79');
  const fxEurToGbp = parseFloat(url.searchParams.get('fxEur') || '0.86');
  const grade = url.searchParams.get('grade') || 'raw';
  const ukOnly = url.searchParams.get('source') === 'uk_only';

  if (!q || !fairValueGBP) {
    return new Response(JSON.stringify({ error: 'Missing q or max param' }), {
      status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders(request) },
    });
  }

  const maxUSD = fairValueGBP / fxUsdToGbp;
  const maxEUR = fairValueGBP / fxEurToGbp;

  // Fan out to sources in parallel; tolerate per-source failures.
  // When ukOnly is set, skip eBay US and Cardmarket to reduce latency.
  const [ukRes, usRes, cmRes] = await Promise.allSettled([
    searchEbay(env, 'EBAY_GB', q, fairValueGBP, 'GBP'),
    ukOnly ? Promise.resolve({ items: [] }) : searchEbay(env, 'EBAY_US', q, maxUSD, 'USD'),
    ukOnly ? Promise.resolve({ items: [] }) : searchCardmarket(q, maxEUR),
  ]);

  const ukItems = ukRes.status === 'fulfilled' ? (ukRes.value.items || []) : [];
  const usItems = usRes.status === 'fulfilled' ? (usRes.value.items || []) : [];
  const cmItems = cmRes.status === 'fulfilled' ? (cmRes.value.items || []) : [];
  const errors = [];
  if (ukRes.status === 'rejected') errors.push('ebay_uk:' + ukRes.reason?.message);
  else if (ukRes.value.error) errors.push('ebay_uk:' + ukRes.value.error);
  if (!ukOnly) {
    if (usRes.status === 'rejected') errors.push('ebay_us:' + usRes.reason?.message);
    else if (usRes.value.error) errors.push('ebay_us:' + usRes.value.error);
    if (cmRes.status === 'rejected') errors.push('cardmarket:' + cmRes.reason?.message);
    else if (cmRes.value.error) errors.push('cardmarket:' + cmRes.value.error);
  }

  const deals = scoreDeals([...ukItems, ...usItems, ...cmItems], fairValueGBP, fxUsdToGbp, fxEurToGbp);

  return new Response(JSON.stringify({
    query: q, grade, fairValueGBP, fxUsdToGbp, fxEurToGbp,
    counts: { ebay_uk: ukItems.length, ebay_us: usItems.length, cardmarket: cmItems.length },
    errors,
    deals: deals.slice(0, 200),
  }), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=300', // 5 min CDN cache
      ...corsHeaders(request),
    },
  });
}

// ---- Cross-device sync (KV-backed) ----
// The client picks a long random sync key once, saves it on each of their
// devices, and the worker just stores+returns whatever blob the client pushes.
// We don't inspect the payload — it's an opaque snapshot of localStorage. Cap
// the size at 5 MB so a corrupted client can't blow the KV value limit (25 MB).
async function handleSync(request, env, url) {
  const jsonHeaders = { 'Content-Type': 'application/json', ...corsHeaders(request) };
  if (!env.SYNC_KV) {
    return new Response(JSON.stringify({
      error: 'Sync not configured',
      detail: 'Bind a KV namespace named SYNC_KV in the worker settings, then redeploy.',
    }), { status: 503, headers: jsonHeaders });
  }
  const key = url.searchParams.get('key') || '';
  // Sync keys are 16-64 chars of URL-safe base64. Anything else is rejected so a
  // typo or empty key can't accidentally wipe / overwrite real data.
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) {
    return new Response(JSON.stringify({
      error: 'Invalid sync key',
      detail: 'Must be 16-64 characters of letters, digits, underscore, or hyphen.',
    }), { status: 400, headers: jsonHeaders });
  }
  const kvKey = `sync:${key}`;

  if (request.method === 'GET') {
    const stored = await env.SYNC_KV.get(kvKey);
    if (!stored) return new Response(JSON.stringify({ data: null, ts: 0 }), { headers: jsonHeaders });
    return new Response(stored, { headers: jsonHeaders });
  }
  if (request.method === 'PUT') {
    const body = await request.text();
    if (body.length > 5 * 1024 * 1024) {
      return new Response(JSON.stringify({ error: 'Payload too large', limitBytes: 5 * 1024 * 1024 }), {
        status: 413, headers: jsonHeaders,
      });
    }
    // Validate JSON shape — must be an object so a future migration can read it.
    try { JSON.parse(body); }
    catch (e) {
      return new Response(JSON.stringify({ error: 'Body must be valid JSON' }), { status: 400, headers: jsonHeaders });
    }
    await env.SYNC_KV.put(kvKey, body);
    return new Response(JSON.stringify({ ok: true, ts: Date.now(), bytes: body.length }), { headers: jsonHeaders });
  }
  if (request.method === 'DELETE') {
    await env.SYNC_KV.delete(kvKey);
    return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders });
  }
  return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: jsonHeaders });
}

// =========================================================================
// Remote MCP Server (Model Context Protocol over Streamable HTTP)
// =========================================================================
// Spec: https://modelcontextprotocol.io/specification/2025-03-26
//
// Transport: Streamable HTTP. Clients POST JSON-RPC 2.0 messages to /mcp and
// the server replies with a single JSON body (no SSE — we don't push events).
//
// Auth: Bearer token = the sync pair code the user already has on their
// devices. The token doubles as the data-scope key — KV row sync:<code>
// holds that user's full app snapshot. No accounts, no OAuth dance, no
// PII leaving the worker.
//
// Tools all read from the snapshot; only search_marketplace_deals reaches
// out to eBay/Cardmarket via the existing /search pipeline.
// =========================================================================

const MCP_PROTOCOL_VERSION = '2025-03-26';
const MCP_SERVER_INFO = { name: 'pokemon-price-predictor', version: '1.0.0' };
const PAIR_CODE_REGEX = /^[A-Za-z0-9_-]{16,64}$/;

const MCP_TOOLS = [
  {
    name: 'get_wishlist',
    description: 'Return the cards the user has wishlisted (cards they want to buy but don\'t own yet). Use when the user asks about wishlist, watch-buys, or what they\'re hunting for.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_watchlist',
    description: 'Return cards on the user\'s marketplace watchlist (cards they are actively monitoring for deals). Different from the wishlist — watchlist is for live price-tracking, wishlist is aspirational.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'find_card_in_collection',
    description: 'Search the user\'s wishlist + watchlist for cards matching a name, set, or card-number fragment. Case-insensitive substring match. Returns up to 50 entries showing which list each match is in. Use when the user asks "am I watching X?" or "have I wishlisted Y?". (The app no longer tracks a collection.)',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name fragment, set code, or card number to match (e.g. "Charizard", "sv4", "212/172").' },
        lists: { type: 'array', items: { type: 'string', enum: ['wishlist', 'watchlist'] }, description: 'Which lists to search. Default: both.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_hold_overrides',
    description: 'Return the user\'s manual market-price overrides — per-card actual eBay clearing prices they entered to correct the model\'s fair-value estimate. Keyed by card id, with sub-keys raw / psa7 / psa8 / psa9 / psa10 holding GBP values. Use when reasoning about which cards the user thinks are mispriced.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'search_card_database',
    description: 'Search the Pokémon TCG card database for any card — not just cards the user owns. Use this when the user asks to find a card, explore what exists in a set, look up Pokémon cards by character name, rarity, or set. Returns card details, current market prices in GBP, and whether the card is already in the user\'s collection or wishlist. Works for EN cards. Examples: "find Charizard SIRs", "what Umbreon cards are in Scarlet & Violet?", "show me Illustration Rares from 151".',
    inputSchema: {
      type: 'object',
      properties: {
        pokemon:  { type: 'string', description: 'Pokémon name to search for (e.g. "Charizard", "Umbreon", "Mew"). Partial names work.' },
        set:      { type: 'string', description: 'Set name or code (e.g. "Obsidian Flames", "sv3", "151", "Scarlet & Violet").' },
        rarity:   { type: 'string', description: 'Rarity type (e.g. "Special Illustration Rare", "Illustration Rare", "Hyper Rare", "Double Rare").' },
        limit:    { type: 'integer', minimum: 1, maximum: 20, description: 'Max results to return. Default: 10.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_card_analysis',
    description: 'Get a full investment analysis for a specific card: current market price (GBP), max buy price (what you should pay on eBay including fee buffer), star rating (1–5), entry timing (is now a good time to buy?), and grading economics (is it worth submitting to PSA?). Use when the user asks "is X card worth buying?", "what should I pay for Y?", "should I grade this?", or wants a full breakdown of a specific card.',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: 'pokemontcg.io card ID (e.g. "sv3-215", "sv3pt5-197"). Use this if you already know it from a search_card_database result.' },
        query:   { type: 'string', description: 'Card name + set to search for if you don\'t have the card ID (e.g. "Charizard ex Obsidian Flames 215").' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_marketplace_deals',
    description: 'Search live eBay UK, eBay US, and Cardmarket for listings of a specific card under a given fair-value ceiling. Returns ranked deals with seller, price, currency, URL, and a deal score. Use when the user asks "any good deals on X right now?" or wants to find underpriced listings.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Card name + set/number to search for (e.g. "Charizard ex 199/165 MEW", "リザードンVSTAR SAR"). Be specific to avoid noise.' },
        fair_value_gbp: { type: 'number', minimum: 0.01, description: 'Fair-value ceiling in GBP. Listings under this are surfaced; listings above are still returned but marked above-market.' },
        grade: { type: 'string', enum: ['raw', 'psa7', 'psa8', 'psa9', 'psa10'], description: 'Condition you\'re shopping for. Default: raw.' },
      },
      required: ['query', 'fair_value_gbp'],
      additionalProperties: false,
    },
  },
];

function mcpJson(payload, init = {}) {
  return new Response(JSON.stringify(payload), {
    status: init.status || 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...(init.headers || {}),
    },
  });
}

function mcpError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return mcpJson({ jsonrpc: '2.0', id: id ?? null, error: err });
}

function mcpResult(id, result) {
  return mcpJson({ jsonrpc: '2.0', id, result });
}

function extractBearer(request) {
  const h = request.headers.get('Authorization') || request.headers.get('authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function loadSnapshot(env, kvKey) {
  if (!env.SYNC_KV) return { error: 'SYNC_KV not bound. Bind a KV namespace in the worker settings.' };
  const raw = await env.SYNC_KV.get(kvKey);
  if (!raw) return { snap: null, empty: true };
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { return { error: 'Stored snapshot is not valid JSON.' }; }
  return { snap: parsed, empty: false };
}

// Resolves the Bearer token to a KV key — accepts either a JWT (account auth)
// or a legacy pair code. Token may come from the Authorization header or the
// ?token= query param (for Claude.ai integrations that don't support custom headers).
// Returns { kvKey } on success or { error } on failure.
async function resolveMcpAuth(request, env) {
  const url = new URL(request.url);
  const token = extractBearer(request) || url.searchParams.get('token') || '';
  if (!token) return { error: 'Missing auth — pass Authorization: Bearer <token> or ?token= in the URL' };
  if (token.includes('.')) {
    // JWT path (account-based auth)
    if (!env.JWT_SECRET) return { error: 'JWT_SECRET not configured in worker secrets.' };
    const claims = await jwtVerify(token, env.JWT_SECRET);
    if (!claims) return { error: 'Invalid or expired token — sign in to the app again.' };
    return { kvKey: `user:data:${claims.sub}` };
  }
  // Legacy pair code path
  if (!PAIR_CODE_REGEX.test(token)) return { error: 'Pair code must be 16–64 chars of [A-Za-z0-9_-]' };
  return { kvKey: `sync:${token}` };
}

// The browser stores localStorage values as JSON-encoded strings inside the
// snapshot's `data` map. Parse on demand and tolerate parse errors so a
// single bad key can't break a tool call.
function snapKey(snap, key, fallback) {
  if (!snap || !snap.data || typeof snap.data[key] !== 'string') return fallback;
  try { return JSON.parse(snap.data[key]); }
  catch { return fallback; }
}

function asTextContent(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }] };
}

function asError(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

async function dispatchTool(name, args, env, kvKey) {
  const { snap, empty, error } = await loadSnapshot(env, kvKey);
  if (error) return asError(error);
  const SNAPSHOT_FREE_TOOLS = ['search_marketplace_deals', 'search_card_database', 'get_card_analysis'];
  if (empty && !SNAPSHOT_FREE_TOOLS.includes(name)) {
    return asError('No data synced yet. Open the app on any device and tap sync first.');
  }

  switch (name) {
    case 'get_wishlist': {
      const wishlist = snapKey(snap, 'pkm-wishlist', []);
      const list = Array.isArray(wishlist) ? wishlist : [];
      return asTextContent({ count: list.length, items: list.map(c => _enrichWithStars(c)) });
    }
    case 'get_watchlist': {
      const watchlist = snapKey(snap, 'pkm-watchlist-v1', []);
      const list = Array.isArray(watchlist) ? watchlist : [];
      return asTextContent({ count: list.length, items: list.map(c => _enrichWithStars(c)) });
    }
    case 'find_card_in_collection': {
      const query = (args && args.query ? String(args.query) : '').trim().toLowerCase();
      if (!query) return asError('query is required.');
      const lists = (args && Array.isArray(args.lists) && args.lists.length)
        ? args.lists
        : ['wishlist', 'watchlist'];
      const buckets = {
        wishlist: snapKey(snap, 'pkm-wishlist', []),
        watchlist: snapKey(snap, 'pkm-watchlist-v1', []),
      };
      const matches = [];
      for (const listName of lists) {
        const arr = Array.isArray(buckets[listName]) ? buckets[listName] : [];
        for (const item of arr) {
          const hay = [item.name, item.cardName, item.set, item.setCode, item.number, item.cardNumber, item.id, item.i]
            .filter(Boolean).join(' ').toLowerCase();
          if (hay.includes(query)) matches.push({ list: listName, item: _enrichWithStars(item) });
          if (matches.length >= 50) break;
        }
        if (matches.length >= 50) break;
      }
      return asTextContent({ query, match_count: matches.length, matches });
    }
    case 'get_hold_overrides': {
      const overrides = snapKey(snap, 'pkm-hold-overrides', {});
      return asTextContent({ count: Object.keys(overrides || {}).length, overrides });
    }
    case 'search_marketplace_deals': {
      const q = args && args.query ? String(args.query).trim() : '';
      const fv = args && Number(args.fair_value_gbp) > 0 ? Number(args.fair_value_gbp) : 0;
      if (!q || !fv) return asError('query and fair_value_gbp are both required.');
      const grade = args.grade || 'raw';
      const fxUsdToGbp = 0.79;
      const fxEurToGbp = 0.86;
      const maxUSD = fv / fxUsdToGbp;
      const maxEUR = fv / fxEurToGbp;
      const [ukRes, usRes, cmRes] = await Promise.allSettled([
        searchEbay(env, 'EBAY_GB', q, fv, 'GBP'),
        searchEbay(env, 'EBAY_US', q, maxUSD, 'USD'),
        searchCardmarket(q, maxEUR),
      ]);
      const ukItems = ukRes.status === 'fulfilled' ? (ukRes.value.items || []) : [];
      const usItems = usRes.status === 'fulfilled' ? (usRes.value.items || []) : [];
      const cmItems = cmRes.status === 'fulfilled' ? (cmRes.value.items || []) : [];
      const deals = scoreDeals([...ukItems, ...usItems, ...cmItems], fv, fxUsdToGbp, fxEurToGbp);
      return asTextContent({
        query: q, grade, fair_value_gbp: fv,
        counts: { ebay_uk: ukItems.length, ebay_us: usItems.length, cardmarket: cmItems.length },
        deals: deals.slice(0, 30),
      });
    }
    case 'search_card_database': {
      const pokemon  = args && args.pokemon  ? String(args.pokemon).trim()  : '';
      const set      = args && args.set      ? String(args.set).trim()      : '';
      const rarity   = args && args.rarity   ? String(args.rarity).trim()   : '';
      const limit    = (args && Number.isInteger(args.limit) && args.limit > 0) ? Math.min(args.limit, 20) : 10;
      if (!pokemon && !set && !rarity) return asError('Provide at least one of: pokemon, set, rarity.');

      // Build pokemontcg.io query string
      const qParts = [];
      if (pokemon) qParts.push(`name:"${pokemon.replace(/"/g, '')}*"`);
      if (set) {
        // Looks like a set ID (e.g. sv3, swsh9, xy1)?
        const looksLikeId = /^[a-z][a-z0-9_-]{1,10}$/i.test(set) && !set.includes(' ');
        qParts.push(looksLikeId ? `set.id:${set}` : `set.name:"${set.replace(/"/g, '')}"`);
      }
      if (rarity) qParts.push(`rarity:"${rarity.replace(/"/g, '')}"`);

      const tcgUrl = `https://api.pokemontcg.io/v2/cards?q=${encodeURIComponent(qParts.join(' '))}&pageSize=${limit}&orderBy=-set.releaseDate`;
      let tcgResp;
      try {
        tcgResp = await fetch(tcgUrl, { headers: { 'User-Agent': 'PokemonPricePredictor/1.0' } });
      } catch (e) {
        return asError(`Card database fetch failed: ${e.message}`);
      }
      if (!tcgResp.ok) return asError(`Card database returned ${tcgResp.status}.`);
      const tcgData = await tcgResp.json();
      const cards = (tcgData.data || []).slice(0, limit);
      if (!cards.length) return asTextContent({ query: qParts.join(' '), count: 0, cards: [], note: 'No cards matched. Try a broader search.' });

      // Load user's owned / wishlisted card IDs for cross-reference
      const portfolio = !empty ? (snapKey(snap, 'pkm-portfolio', []) || []) : [];
      const wishlist  = !empty ? (snapKey(snap, 'pkm-wishlist',  []) || []) : [];
      const ownedIds  = new Set(portfolio.map(c => (c.id || c.cardId || '').toLowerCase()));
      const wishedIds = new Set(wishlist.map(c  => (c.id || c.cardId || '').toLowerCase()));

      const FX = 0.79;
      const results = cards.map(c => {
        const priceUSD = _bestTcgPrice(c.tcgplayer);
        const priceGBP = priceUSD != null ? +(priceUSD * FX).toFixed(2) : null;
        const cardIdLow = (c.id || '').toLowerCase();
        return {
          id:         c.id,
          name:       c.name,
          set:        c.set?.name,
          set_code:   c.set?.id,
          number:     c.number,
          rarity:     c.rarity,
          release_date: c.set?.releaseDate,
          price_usd:  priceUSD != null ? +priceUSD.toFixed(2) : null,
          price_gbp:  priceGBP,
          image_sm:   c.images?.small,
          investment_stars:       _cardStars(c.name, c.rarity),
          investment_stars_label: _STAR_LABELS[_cardStars(c.name, c.rarity)],
          in_collection: ownedIds.has(cardIdLow),
          in_wishlist:   wishedIds.has(cardIdLow),
        };
      });
      return asTextContent({
        query: qParts.join(' '),
        count: results.length,
        cards: results,
        star_framework: _STAR_FRAMEWORK,
      });
    }

    case 'get_card_analysis': {
      const cardId    = args && args.card_id ? String(args.card_id).trim() : '';
      const queryStr  = args && args.query   ? String(args.query).trim()   : '';
      if (!cardId && !queryStr) return asError('Provide card_id or query.');

      let card;
      {
        const url = cardId
          ? `https://api.pokemontcg.io/v2/cards/${encodeURIComponent(cardId)}`
          : `https://api.pokemontcg.io/v2/cards?q=${encodeURIComponent(`name:"${queryStr.replace(/"/g, '')}"`)}&pageSize=1&orderBy=-set.releaseDate`;
        const d = await _pcgFetch(url, env);
        if (d._error) {
          return asError(d._error.status === 429
            ? 'The card database is busy right now. Try again in a few seconds.'
            : `Card database unavailable (${d._error.status || d._error.error}).`);
        }
        card = cardId ? d.data : (d.data?.[0] ?? null);
        if (!card) {
          return cardId
            ? asError(`Card ${cardId} not found.`)
            : asTextContent({ found: false, query: queryStr, note: 'No card matched. Try a more specific name.' });
        }
      }

      const FX = 0.79;
      const priceUSD = _bestTcgPrice(card.tcgplayer);
      const priceGBP = priceUSD != null ? priceUSD * FX : null;

      // eBay economics
      const EBAY_FEE = 0.129, EBAY_FIXED = 0.30;
      const ebayNetGBP    = priceGBP != null ? +(priceGBP * (1 - EBAY_FEE) - EBAY_FIXED).toFixed(2) : null;
      const maxBuy20pctGBP = ebayNetGBP != null ? +(ebayNetGBP / 1.20).toFixed(2) : null;
      const ebayFairList   = priceGBP  != null ? +((priceGBP + EBAY_FIXED) / (1 - EBAY_FEE)).toFixed(2) : null;

      // Entry timing
      const releaseDate = card.set?.releaseDate;
      const timing = _entryTiming(releaseDate);

      // Grading economics
      const grading = priceGBP != null ? _gradingEconomics(priceGBP) : null;

      // Stars
      const stars      = _cardStars(card.name, card.rarity);
      const starsLabel = _STAR_LABELS[stars];

      // Ownership
      const portfolio = !empty ? (snapKey(snap, 'pkm-portfolio', []) || []) : [];
      const wishlist  = !empty ? (snapKey(snap, 'pkm-wishlist',  []) || []) : [];
      const idLow = (card.id || '').toLowerCase();
      const inCollection = portfolio.some(c => (c.id || c.cardId || '').toLowerCase() === idLow);
      const inWishlist   = wishlist.some(c  => (c.id || c.cardId || '').toLowerCase() === idLow);

      const recommendation = _makeRecommendation(stars, timing, priceGBP, maxBuy20pctGBP, inCollection, inWishlist);

      return asTextContent({
        id:         card.id,
        name:       card.name,
        set:        card.set?.name,
        set_code:   card.set?.id,
        number:     card.number,
        rarity:     card.rarity,
        release_date: releaseDate,
        investment_stars:       stars,
        investment_stars_label: starsLabel,
        recommendation,
        price_usd:  priceUSD != null ? +priceUSD.toFixed(2) : null,
        price_gbp:  priceGBP != null ? +priceGBP.toFixed(2) : null,
        ebay: priceGBP != null ? {
          net_if_sold_now_gbp:    ebayNetGBP,
          max_buy_for_20pct_roi:  maxBuy20pctGBP,
          fair_listing_price_gbp: ebayFairList,
        } : null,
        entry_timing:     timing,
        grading:          grading,
        in_collection:    inCollection,
        in_wishlist:      inWishlist,
        image_sm:  card.images?.small,
        image_lg:  card.images?.large,
        star_framework:   _STAR_FRAMEWORK,
      });
    }

    default:
      return asError(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// Helper functions for new MCP tools
// ---------------------------------------------------------------------------

function _enrichWithStars(card) {
  const name   = card.name || card.cardName || '';
  const rarity = card.rarity || '';
  const s = _cardStars(name, rarity);
  return { ...card, investment_stars: s, investment_stars_label: _STAR_LABELS[s] };
}

function _makeRecommendation(stars, timing, priceGBP, maxBuyGBP, inCollection, inWishlist) {
  if (inCollection) {
    if (stars >= 4) return `Already in your collection. ${stars === 5 ? '5-star card — hold long-term (3–5+ years).' : '4-star — hold unless you need liquidity.'}`;
    if (stars === 3) return 'Already in your collection. Moderate card — hold if at a profit, otherwise reassign budget to higher-star picks.';
    return 'Already in your collection. Low-star card — consider selling if not personally attached and redirecting to a higher-star opportunity.';
  }

  const priceFair  = (maxBuyGBP != null && priceGBP != null) ? priceGBP <= maxBuyGBP * 1.10 : null;
  const priceCheap = (maxBuyGBP != null && priceGBP != null) ? priceGBP <= maxBuyGBP * 0.90 : null;
  const tLabel = timing?.label ?? '';
  const optimalTiming = tLabel === 'Optimal entry';
  const approachTiming = tLabel === 'Approaching window';
  const tooEarly = tLabel === 'Too early';

  if (stars === 5) {
    if (tooEarly) return '5-star card but set is under 3 months old — prices still inflated. Wait for the 6-month window then buy.';
    if (optimalTiming && priceCheap) return 'Strong buy — 5-star card in the optimal entry window at below-fair price. Buy now.';
    if (optimalTiming) return 'Buy — 5-star card in the optimal entry window. Long-hold investment.';
    if (approachTiming) return 'Watch — 5-star card approaching the buy window. Set a price alert and move in the next 2–3 months.';
    return '5-star card outside the ideal entry window. Still worth buying on a dip; hold 3–5+ years.';
  }
  if (stars === 4) {
    if (tooEarly) return '4-star card but too early — wait for the 6-month window.';
    if ((optimalTiming || approachTiming) && priceFair !== false) return 'Good buy — 4-star card in a solid entry window at fair value.';
    if (optimalTiming || approachTiming) return 'Watch — 4-star card but price is above your 20% ROI threshold. Wait for a dip.';
    return '4-star card. Buy on a significant dip only.';
  }
  if (stars === 3) {
    if (priceCheap && optimalTiming) return 'Moderate pick — 3-star card at a good price in the right window. Acceptable at this level.';
    return '3-star card. Only buy if the price is notably below market (>15% under fair value).';
  }
  if (stars === 2) return '2-star card. Low investment priority — only buy for personal collection reasons, not investment.';
  return '1-star card. Pass from an investment standpoint.';
}

function _bestTcgPrice(tcgplayer) {
  if (!tcgplayer?.prices) return null;
  const ORDER = ['holofoil', '1stEditionHolofoil', 'unlimitedHolofoil', 'reverseHolofoil', 'normal', 'unlimited', '1stEdition'];
  for (const k of ORDER) {
    if (tcgplayer.prices[k]?.market != null) return tcgplayer.prices[k].market;
  }
  for (const k of Object.keys(tcgplayer.prices)) {
    if (tcgplayer.prices[k]?.market != null) return tcgplayer.prices[k].market;
  }
  return null;
}

const _STAR_LABELS = [
  '',
  '1 star — low priority: common character, standard rarity. Hold or pass.',
  '2 stars — average: premium rarity but niche Pokémon, or popular Pokémon in basic rarity. Situational buy.',
  '3 stars — moderate: strong character or premium art. Worth buying at the right price.',
  '4 stars — strong pick: top-tier character with premium art, or S-tier at a basic premium rarity. Buy on the dip.',
  '5 stars — top tier: S-tier Pokémon (Charizard, Umbreon, Mew, Mewtwo, Pikachu, Eevee) in Special Illustration Rare or Hyper Rare. Long-hold investment.',
];

const _STAR_FRAMEWORK = {
  description: 'Investment rating 1–5 based on character desirability and card rarity/art tier.',
  criteria: {
    '5': 'S-tier Pokémon + Ultra Premium rarity (SIR, Hyper Rare, Shiny Super Rare). Highest long-term value.',
    '4': 'S-tier + Premium rarity, OR A-tier + Ultra Premium. Strong investment.',
    '3': 'A-tier + Premium rarity, OR S-tier without premium rarity.',
    '2': 'Premium/high-art rarity but B-tier or unknown Pokémon.',
    '1': 'Common/uncommon rarity or low-demand Pokémon.',
  },
  s_tier_pokemon: ['Charizard','Umbreon','Mew','Mewtwo','Pikachu','Eevee'],
  a_tier_pokemon: ['Gengar','Dragonite','Gyarados','Lugia','Lucario','Gardevoir','Greninja','Sylveon','Snorlax','Blastoise','Venusaur','Togekiss','Garchomp','Infernape','Empoleon'],
  ultra_premium_rarities: ['Special Illustration Rare','Hyper Rare','Shiny Super Rare','Shiny Ultra Rare'],
  premium_rarities: ['Illustration Rare','Double Rare','Ultra Rare','Secret Rare','Rainbow Rare','Gold Rare'],
  note: 'Entry timing and current market conditions also affect buy/hold/sell decisions — see entry_timing and ebay fields.',
};

const _S_CHARS = ['charizard','umbreon','mew','mewtwo','pikachu','eevee'];
const _A_CHARS = ['gengar','dragonite','gyarados','lugia','lucario','gardevoir','greninja','sylveon','snorlax',
                  'blastoise','venusaur','articuno','zapdos','moltres','alakazam','togekiss','garchomp',
                  'infernape','empoleon','espeon','flareon','vaporeon','jolteon','leafeon','glaceon','sylveon'];
const _ULTRA_PREM_RARITIES = new Set(['Special Illustration Rare','Hyper Rare','Shiny Super Rare','Shiny Ultra Rare']);
const _PREM_RARITIES       = new Set(['Illustration Rare','Double Rare','Ultra Rare','Secret Rare','Rainbow Rare','Gold Rare']);

function _cardStars(name, rarity) {
  const n = (name || '').toLowerCase();
  const isS = _S_CHARS.some(c => n.includes(c));
  const isA = _A_CHARS.some(c => n.includes(c));
  const isUltra = _ULTRA_PREM_RARITIES.has(rarity || '');
  const isPrem  = isUltra || _PREM_RARITIES.has(rarity || '');
  if (isS && isUltra) return 5;
  if ((isS && isPrem) || (isA && isUltra)) return 4;
  if ((isA && isPrem) || (isS && !isPrem)) return 3;
  if (isPrem) return 2;
  return 1;
}

function _setAgeDays(releaseDate) {
  if (!releaseDate) return null;
  const rel = new Date(releaseDate.replace(/\//g, '-'));
  if (isNaN(rel.getTime())) return null;
  return Math.floor((Date.now() - rel.getTime()) / 86400000);
}

function _entryTiming(releaseDate) {
  const days = _setAgeDays(releaseDate);
  if (days === null) return { label: 'Unknown', detail: 'Release date not available.' };
  const months = days / 30;
  if (months < 3)  return { label: 'Too early',          months_since_release: +months.toFixed(1), detail: 'Set under 3 months old. Prices inflated post-launch. Wait.' };
  if (months < 6)  return { label: 'Approaching window', months_since_release: +months.toFixed(1), detail: '3–6 months out. Prices cooling. Watch closely but not yet optimal.' };
  if (months < 10) return { label: 'Optimal entry',      months_since_release: +months.toFixed(1), detail: '6–10 months post-launch is the ideal buy window before secondary market recovers.' };
  if (months < 24) return { label: 'Mature market',      months_since_release: +months.toFixed(1), detail: 'Over 10 months old. Fair value established. Buy on dips only.' };
  return            { label: 'Aged set',                  months_since_release: +months.toFixed(1), detail: 'Over 2 years. Value locked in. Premium for nostalgia pieces; hold long-term.' };
}

function _gradingEconomics(marketGBP) {
  const GRADING_COST = 28;   // approx PSA regular (£) after shipping both ways
  const PSA10_MULT   = 3.0;  // conservative: many cards do 3–5×, use 3× floor
  const psa10est = marketGBP * PSA10_MULT;
  const netIfSold = psa10est * (1 - 0.129) - 0.30;
  const breakEven = marketGBP + GRADING_COST;
  const worthIt   = netIfSold > breakEven * 1.30;  // need 30% margin over break-even
  return {
    raw_market_gbp:         +marketGBP.toFixed(2),
    psa10_estimate_gbp:     +psa10est.toFixed(2),
    grading_cost_approx_gbp: GRADING_COST,
    estimated_net_after_grading_and_ebay: +netIfSold.toFixed(2),
    worth_grading: worthIt,
    note: worthIt
      ? `PSA 10 est. £${psa10est.toFixed(0)} → net ~£${netIfSold.toFixed(0)} after fees. Likely worth grading.`
      : `PSA 10 est. £${psa10est.toFixed(0)} → net ~£${netIfSold.toFixed(0)} after fees. Grading at £${GRADING_COST} probably not worth it at this price.`,
  };
}

async function handleMcp(request, env, url) {
  const cors = corsHeaders(request);
  // CORS preflight always OK; bearer is enforced on POST.
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      headers: { ...cors, 'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, mcp-session-id, Accept' },
    });
  }
  if (request.method === 'GET') {
    // Some clients hit GET /mcp to discover — return server info, not an SSE stream.
    return new Response(JSON.stringify({
      server: MCP_SERVER_INFO,
      protocolVersion: MCP_PROTOCOL_VERSION,
      transport: 'streamable-http',
      auth: 'Authorization: Bearer <pair-code>',
      note: 'POST JSON-RPC 2.0 messages to this same URL.',
    }, null, 2), { headers: { 'Content-Type': 'application/json', ...cors } });
  }
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: cors });
  }

  const { kvKey, error: authError } = await resolveMcpAuth(request, env);
  if (authError) {
    const base = `${url.protocol}//${url.host}`;
    return new Response(JSON.stringify({ error: authError }), {
      status: 401, headers: {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer realm="${base}", resource_metadata="${base}/.well-known/oauth-authorization-server"`,
        ...cors,
      },
    });
  }

  let msg;
  try { msg = await request.json(); }
  catch { return mcpError(null, -32700, 'Parse error: body is not valid JSON'); }

  // Batched requests — array of messages. Process serially, drop notifications.
  const messages = Array.isArray(msg) ? msg : [msg];
  const responses = [];
  for (const m of messages) {
    const isNotification = !m || !('id' in m) || m.id === null || m.id === undefined;
    if (!m || m.jsonrpc !== '2.0' || !m.method) {
      if (!isNotification) {
        responses.push({ jsonrpc: '2.0', id: m.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      }
      continue;
    }

    switch (m.method) {
      case 'initialize': {
        responses.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: MCP_SERVER_INFO,
            instructions: `Pokémon TCG investment assistant. You have access to the user's synced collection, wishlist, and watchlist, plus live card database search and marketplace deal scanning.

INVESTMENT STAR SYSTEM (1–5, always factor into recommendations):
★★★★★ 5 — S-tier Pokémon (Charizard, Umbreon, Mew, Mewtwo, Pikachu, Eevee) in Special Illustration Rare / Hyper Rare / Shiny Super Rare. Long-hold, highest long-term value. BUY and hold 3–5+ years.
★★★★  4 — S-tier in a Premium rarity (Illustration Rare, Double Rare, Ultra Rare), OR A-tier (Gengar, Dragonite, Gyarados, Lugia, Lucario, Gardevoir, Greninja, Sylveon, Snorlax, Blastoise, Venusaur, Togekiss, Garchomp, Infernape, Empoleon) in SIR/Hyper Rare. Strong investment — buy on dips.
★★★   3 — A-tier in Premium rarity, OR S-tier in standard rarity. Moderate — buy at the right price.
★★    2 — Premium/high-art rarity with B-tier or unknown Pokémon. Situational.
★     1 — Common or low-demand. Low priority; consider alternatives first.

ENTRY TIMING (6–10 months post-launch = optimal window):
- Under 3 months: too early — prices still inflated
- 3–6 months: approaching — prices cooling, watch closely
- 6–10 months: OPTIMAL — best time to buy
- 10–24 months: mature — buy on dips only
- 24+ months: aged — value established, premium for nostalgia pieces

GRADING (PSA): only submit if PSA 10 estimated value > (raw market + grading cost) × 1.3.

Always cite the star rating and entry timing when recommending buy/hold/sell. Be direct and concise — GBP figures, no fluff.`,
          },
        });
        break;
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'notifications/progress':
        // Notifications: no response.
        break;
      case 'ping':
        responses.push({ jsonrpc: '2.0', id: m.id, result: {} });
        break;
      case 'tools/list':
        responses.push({ jsonrpc: '2.0', id: m.id, result: { tools: MCP_TOOLS } });
        break;
      case 'tools/call': {
        const tname = m.params?.name;
        const targs = m.params?.arguments || {};
        if (!tname) {
          responses.push({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Missing tool name in params' } });
          break;
        }
        if (!MCP_TOOLS.find(t => t.name === tname)) {
          responses.push({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `Unknown tool: ${tname}` } });
          break;
        }
        try {
          const result = await dispatchTool(tname, targs, env, kvKey);
          responses.push({ jsonrpc: '2.0', id: m.id, result });
        } catch (e) {
          responses.push({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: e.message || 'Tool execution failed' } });
        }
        break;
      }
      case 'resources/list':
      case 'prompts/list':
        // Not implemented; return empty arrays so probing clients don't error.
        responses.push({ jsonrpc: '2.0', id: m.id, result: m.method === 'resources/list' ? { resources: [] } : { prompts: [] } });
        break;
      default:
        if (!isNotification) {
          responses.push({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
        }
    }
  }

  // Pure-notification batch — spec says 202 Accepted with no body.
  if (responses.length === 0) {
    return new Response(null, { status: 202, headers: cors });
  }
  const body = Array.isArray(msg) ? responses : responses[0];
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...cors,
    },
  });
}


// ---- Cron: background price warm-up ----------------------------------------
// Scheduled at 0 3 * * * (3 AM UTC) via Cloudflare → Worker → Triggers →
// Cron Triggers. Fetches PriceCharting prices for every tracked card
// (portfolio + wishlist + watchlist) from all known pair-code snapshots and
// stores the result in KV so the app can hydrate on first load without waiting.
//
// The Worker makes direct server-to-server requests to PriceCharting —
// no CORS proxy needed — so this is more reliable than the browser path.

const PC_WARM_CONCURRENCY  = 10;
const PC_WARM_MAX_PER_USER = 300; // cap so a huge collection doesn't time out
const PC_WARM_KV_TTL       = 25 * 3600; // 25 h — expires before the next cron run

function _warmBuildPCQuery(card) {
  const name    = (card.n || card.name || '').replace(/\s*\(JP\)/, '').replace(/\s*#\d+/, '').trim();
  const setName = (card.s || card.setName || card.set || '').replace(/\s*\(.*?\)/g, '').trim();
  const num     = card.cn || card.cardNumber || '';
  const langTag = (card.lang || '').toUpperCase() === 'JP' ? 'japanese' : '';
  return [setName, name, num, langTag].filter(Boolean).join(' ').trim();
}

function _warmScorePCProduct(product, card) {
  const pName = (product.productName || '').toLowerCase();
  const pCons = (product.consoleName || '').toLowerCase();
  const cName = (card.n || card.name || '').toLowerCase().replace(/\s*\(jp\)/, '').trim();
  const setName = (card.s || card.setName || card.set || '').toLowerCase();
  const isJP = (card.lang || '').toUpperCase() === 'JP';
  let score = 0;
  if (isJP && !pCons.includes('japanese')) score -= 50;
  if (!isJP && pCons.includes('japanese')) score -= 50;
  if (setName && pCons.includes(setName)) score += 40;
  const cTokens = cName.split(/\s+/).filter(t => t.length > 1);
  const pTokens = pName.split(/\s+/).filter(t => t.length > 1);
  for (const t of cTokens) if (pTokens.includes(t)) score += 8;
  for (const dt of ['mega', 'shiny', 'gold', 'reverse', 'shadowless', 'first', 'edition', 'holo']) {
    if (pTokens.includes(dt) && !cTokens.includes(dt)) score -= 12;
  }
  score -= Math.min(pTokens.filter(t => !cTokens.includes(t) && !['pokemon', 'card', 'tcg', 'japanese', '#'].includes(t)).length, 4) * 3;
  if (card.cn || card.cardNumber) {
    const cardNum = String(card.cn || card.cardNumber).replace(/^0+/, '');
    if (new RegExp(`#?0*${cardNum}\\b`).test(pName)) score += 25;
    else score -= 8;
  }
  return score;
}

function _warmParsePC(s) {
  if (!s) return 0;
  return parseFloat(String(s).replace(/[^0-9.]/g, '')) || 0;
}

async function _warmFetchPCCard(card) {
  const q = _warmBuildPCQuery(card);
  if (!q) return null;
  const pcUrl = `https://www.pricecharting.com/search-products?type=prices&q=${encodeURIComponent(q)}&format=json`;
  let resp;
  try {
    resp = await fetch(pcUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PokemonPricePredictor/1.0)', Accept: 'application/json' },
    });
  } catch { return null; }
  if (!resp.ok) return null;
  let data;
  try { data = await resp.json(); } catch { return null; }
  const products = data.products || [];
  if (!products.length) return null;
  for (const p of products) p._score = _warmScorePCProduct(p, card);
  products.sort((a, b) => b._score - a._score);
  const best = products[0];
  if (best._score < 10) return null; // too uncertain
  return {
    pcUngraded: _warmParsePC(best.price1),
    pcPsa10:    _warmParsePC(best.price2),
    pcGrade9:   _warmParsePC(best.price3),
    market:     _warmParsePC(best.price1),
    mid:        _warmParsePC(best.price1),
    pcName:     best.productName || '',
    pcConsole:  best.consoleName || '',
    pcId:       best.id || '',
    source:     'pricecharting',
    _ts:        Date.now(),
  };
}

function _warmSnapKey(snap, key) {
  if (!snap?.data?.[key]) return [];
  try { return JSON.parse(snap.data[key]) || []; } catch { return []; }
}

// ── Market intelligence (all card eras) ─────────────────────────────────────────────────────

const MARKET_INTEL_KV_KEY    = 'market-intel-v1';
const MARKET_INTEL_CHECK_KEY = 'market-intel-last-check';
const VINTAGE_BACKFILL_KEY    = 'vintage-backfill-queue';  // [{id, title}] written from local batch
const VINTAGE_SEEN_KEY        = 'vintage-seen-videos';      // Set of processed video IDs (JSON array)
const MARKET_BACKFILL_PER_RUN = 15;                        // videos processed per cron run

// All monitored channels — RSS + backfill queue cover historical + new content
const MARKET_CHANNELS = [
  { id: 'UCsSA2eBWW7qAwSV_COyW8uQ', name: 'PikaPikaPaPa'              },
  { id: 'UCw47gkI_OV46GQyq08jQ-8w', name: 'MasterBalless'             },
  { id: 'UCJrBXKBCYtHrW_PSjZc3amQ', name: 'Sleeve No Card Behind'     }, // was mislabelled Phillips Collectibles
  { id: 'UCEYiwUuZO02Ewqrc5aZlzyQ', name: 'PokeTamer'                 }, // was mislabelled Collectors Corner TCG
  { id: 'UCd0bq0P8Xz9vEJqdnyqHYrg', name: 'PokeData Dad Guy'          },
  { id: 'UCH92NLGznIRpQxErnKm_ZHQ', name: 'Collectors Corner TCG'     }, // was mislabelled Sleeve No Card Behind
  { id: 'UCDFqWkHUKWDMm590DopfCvg', name: 'Phillips Collectibles'     }, // was mislabelled PokeTamer
  { id: 'UCQg9Hzbs5f6A7W1dE46sc2A', name: 'Randolph Pokémon'          },
  { id: 'UCePvxCHy42gdfsFvNDBRQdQ', name: 'It Was Never A Phase Cards' }, // was mislabelled PokeJace
  { id: 'UCfEGPbDglUfd4Shi3ebuZCw', name: 'PokeJace'                  }, // was mislabelled It Was Never a Phase
  { id: 'UCweh8CzIYgMpvgvhniVKNQw', name: 'Snomnom'                   }, // was mislabelled Jordan Collects
  { id: 'UC-mDbPaXMhSCKgHIjyVX2Vw', name: 'Max Does Pokemon'          }, // was mislabelled Snomnomnomnom
  { id: 'UCvq8m0HTf4Mu_tVJO8GFyJg', name: 'Dewgong Don'               },
  { id: 'UCDs1k6MPQJKG5_1oAvLbo1g', name: 'Top 10 Pokemon'            },
  { id: 'UCTHk5ZPd0lv6jWwV5aVt1iA', name: 'PokeAnalyst Ed'            },
];

// User-pinned video IDs — always processed if not yet in intel sources
const MARKET_PINNED_VIDEOS = [
  { videoId: '_cyddOc1SMU', title: 'The Entire History of Shiny Pokémon Cards',                             channelName: 'Sleeve No Card Behind'    },
  { videoId: 'w1HHF9GUiwo', title: 'Top 10 EXPENSIVE Pitch Black Pokemon Cards!',                          channelName: 'Top 10 Pokemon'            },
  { videoId: 'KHxEw59qjCI', title: "I Can't Believe These 8 Pokémon Cards Are Still Under $10!",           channelName: 'Phillips Collectibles'     },
  { videoId: 'mQE8W5gc5Cw', title: "I'm Not Worried About Pokémon Card Prices Dropping Right Now...",      channelName: 'Phillips Collectibles'     },
  { videoId: '5d7tjpVKFOc', title: "Your Pokémon Cards Dropped 42% This Summer — Here's Why That's Good", channelName: 'PokeAnalyst Ed'            },
  { videoId: 'PawseRgrbzw', title: 'MOST EXPENSIVE Card for EVERY Pokemon EVER',                           channelName: 'ThePokePlanet'             },
  { videoId: 'tZtCOYKD5IY', title: 'Is The Summer Slump Even That Bad? Pokemon Market Update',             channelName: 'It Was Never A Phase Cards' },
  { videoId: 'hLvJqNVmbE8', title: 'Why Investing In Japanese Pokemon Cards Is A Smart Decision!',               channelName: 'Phillips Collectibles'     },
  // Batch 3 — budget picks, buy-now signals, JP trends (July 2026)
  { videoId: 'sj2-b1SKiUU', title: '10 Cheap Pokemon Cards That Will Explode In Price! (2026)',                   channelName: 'PokeBim'                   },
  { videoId: 'Y1D0cmSOliY', title: '10 POKEMON CARDS TO BUY NOW!',                                               channelName: 'Jordan Collects'           },
  { videoId: 'WUwy56CCj1Q', title: 'Buy These Pokemon Cards NOW While They Are Still Affordable',                 channelName: 'TyDean Cards'              },
  { videoId: '_rkj-BdSQII', title: "The Japanese Pokemon Crash Just Made You Rich (If You're Smart)",            channelName: "Henry's Poke Corner"       },
  { videoId: '1X3zfYV8oQE', title: '10 POKEMON CARDS TO BUY UNDER $20!!!',                                       channelName: 'Jordan Collects'           },
  { videoId: '3QXPiSXf8to', title: '10 POKEMON CARDS TO BUY NOW!',                                               channelName: 'Jordan Collects'           },
  { videoId: 'gspIRMC8-nQ', title: '10 POKEMON CARDS TO BUY NOW!',                                               channelName: 'Jordan Collects'           },
  { videoId: '2XcOAf8ecSY', title: "5 Cheap Pokemon Cards I'm Buying NOW!",                                      channelName: 'The Card Science'          },
  { videoId: 'hvtmQKv8O3w', title: 'Is Now FINALLY The Time To Buy Ascended Heroes Pokemon Cards?',              channelName: 'Danny Phantump'            },
  { videoId: 'JUeU36q_JUk', title: "How I'd Spend $500 In The Current Pokemon Market!",                          channelName: 'Phillips Collectibles'     },
  // Batch 4 — Japanese card deep-dive series (July 2026)
  { videoId: 'HP0CqeKwkLQ', title: '10 ULTIMATE Japanese Pokémon Cards To Buy!',                                  channelName: 'Phillips Collectibles'     },
  { videoId: 'Sg3tSUGmbKc', title: 'Why You Should Start Buying Japanese Pokémon Cards (The Complete Guide)',     channelName: 'jMac Collects'             },
  { videoId: 'McA4qmms49Q', title: 'Why It Seems Everyone Is Switching To Japanese Pokemon Cards...',             channelName: 'Phillips Collectibles'     },
  { videoId: 'MhKB5tjbfYE', title: 'Something Weird Is Happening With Japanese Pokemon Cards...',                 channelName: 'Phillips Collectibles'     },
  { videoId: 'HYwzO2OOadQ', title: 'If You HOLD Japanese Cards, You Are RICHER Than You Think.',                 channelName: "Collector's Dream TCG"     },
  { videoId: '23wyNg1VMSI', title: 'The Ugly Truth About Japanese Pokemon Card Prices',                           channelName: 'Top Chaserz'               },
  { videoId: 'rcqdvtkqkCo', title: "Japanese Pokemon Cards are WEIRD Right Now (And That's OKAY!)",              channelName: 'Card Penguin Pokemon'      },
  { videoId: 'T_XEDV4gBAE', title: 'My Japanese Pokémon Card Investment a Year Later...',                         channelName: 'Randolph Pokemon'          },
  { videoId: 'OaYY0VbmVzk', title: "The Sad Reality of the Japan's Pokemon Card Market",                         channelName: 'Randolph Pokemon'          },
  // Batch 5
  { videoId: 'xH1hXzSB3Ec', title: "What's Really About To Happen To Pokémon Card Prices?",                      channelName: 'Phillips Collectibles'     },
  { videoId: 'HpKbB3CGmN4', title: 'a broke persons guide to collecting pokemon cards in 2026',                   channelName: 'Snomnom'                   },
  // Batch 6 — July 2026 correction signal
  { videoId: 'iJjZxbMm8-k', title: 'Pokemon Cards Are Officially Coming Down (And Quick!)',                       channelName: 'Phillips Collectibles'     },
];

// Seed data from "Everything's About to Change... And Vintage Pokémon Will Explode"
// by PikaPikaPaPa (Jul 2025). Re-used as fallback when KV is empty or unreachable.
const MARKET_INTEL_SEED = {
  ts: 1752192000000, // 2025-07-11
  framework: {
    era: 'All eras — WOTC, modern SV/SwSh, Japanese, sealed product',
    priority: ['First Edition', 'Unlimited'],
    sweet_spot: 'PSA 9 when PSA 10 has significantly outpaced it (e.g. 3× in 1yr while PSA 9 only +14%). PSA 10 is often out of reach for casual collectors; the PSA 9 captures most of the upside at a fraction of the price.',
    japanese_cards: {
      summary: 'Japanese Pokémon cards offer structural advantages over English equivalents: PSA 10 hit rates 60–89% vs substantially lower for EN, 20–80% price premium for equivalent condition on vintage, and every tracked JP sealed box has appreciated 155–1,838% above retail. Gen 1 & 2 and all shiny sets — prefer JP when price is comparable or lower. Gen 3+ default to EN unless JP is >20% cheaper, EXCEPT shiny sets where JP is always preferred.',
      era_guide: {
        gen1_gen2: 'Prefer JP if JP price ≤ EN price. Base Set JP (1996), Jungle, Fossil, Team Rocket, Gym Heroes/Challenge — distinct thick borders, typically better centering than EN Unlimited. Key species: Charizard, Blastoise, Venusaur, Mewtwo, Alakazam, Gengar, Gyarados, Zapdos, Raichu.',
        neo_era: 'Strong JP preference. Shining cards (Neo Revelation/Destiny JP) are structurally scarcer than EN Shining cards. Shining Gyarados, Shining Charizard, Shining Mewtwo, Shining Celebi — buy JP when available at comparable price.',
        ex_gold_star: 'JP Gold Stars from Offense and Defense of the Furthest Ends (EX Dragon Frontiers EN equiv) and Team Rocket Returns JP. Charizard Gold Star, Rayquaza Gold Star, Umbreon Gold Star — JP versions preferred for condition and print quality.',
        gen3_plus: 'Default EN for Gen 3+. Exception: all shiny sets — always prefer JP regardless of price gap. Exception 2: JP >20% cheaper than EN — take the JP.',
        jp_exclusive_shiny: 'JP-exclusive shiny sets with no EN equivalent: Ultra Shiny GX (2018) — Umbreon GX SR 229/150, Mewtwo GX SR; Shiny Star V (2020) — Charizard VMAX SR, Black Kyurem VMAX SR; Shiny Treasure ex (2023) — Gardevoir ex SAR 348/190, Mew ex SAR 347/190. These represent the highest JP-specific demand.',
        sealed: 'MEGA-era JP booster boxes (~$53/¥8,000) remain accessible with 30th Anniversary upside. Abyss Eye (Pitch Black JP equiv) leads EN pricing by 2–4 weeks — use JP sold prices as EN price forecast.',
      },
      buy_strategy: [
        'Gen 1 & 2: always check JP price first — buy JP if JP price ≤ EN price',
        'Shiny sets (any era): always prefer JP regardless of price comparison — print quality advantage is decisive',
        'Gen 3+ non-shiny: prefer EN unless JP is >20% cheaper',
        'JP market corrects faster than EN on speculation — patience during JP corrections creates structural entry points that do not appear on the EN side',
        'Grade JP selectively: only submit cards with clean centering; PSA 10 hit rate 60–89% makes submission economics work at lower raw price floors than EN',
        'JP-exclusive sets (Ultra Shiny GX, Shiny Star V, Shiny Treasure ex) have no EN equivalent — demand is global but supply is JP-only; collect before Western demand fully discovers them',
      ],
      key_sets: [
        { set: 'Base Set JP (Expansion Pack)', year: 1996, note: 'Foundation vintage; thick borders; Charizard/Blastoise/Venusaur/Mewtwo are definitive JP blue chips' },
        { set: 'Neo Revelation / Neo Destiny JP', year: '2000–2001', note: 'Shining cards; JP versions scarcer than EN; Shining Gyarados is the #1 shiny card' },
        { set: 'Offense & Defense of the Furthest Ends JP', year: 2006, note: 'Gold Star Charizard source (EN: EX Dragon Frontiers); among the most valuable JP sets' },
        { set: 'Ultra Shiny GX', year: 2018, note: 'JP-exclusive; 150-card set; Umbreon GX SR 229/150 and Mewtwo GX SR are headliners' },
        { set: 'Shiny Star V', year: 2020, note: 'JP-exclusive; Charizard VMAX SR is the flagship; strong sustained demand' },
        { set: 'Shiny Treasure ex', year: 2023, note: 'JP-exclusive 190-card set; Gardevoir ex SAR 348/190 and Mew ex SAR 347/190 lead demand' },
        { set: 'Abyss Eye (Pitch Black JP equiv)', year: 2026, note: 'JP prerelease price leads EN by 2–4 weeks; Mega Darkrai ex leads the set' },
      ],
    },
    buy_signals: [
      'PSA 10 pop < 500 — genuinely scarce in top grade',
      'PSA 9 pop < 1 000 — still findable, price gap to PSA 10 represents opportunity',
      'PSA 10 price growing >2× faster than PSA 9 over past year — the market is underpricing PSA 9',
      'Iconic Pokémon: Zapdos, Mewtwo, Charizard, Mew, Dragonite, Venusaur, Gengar',
      'First Edition print — always prefer over Unlimited even at a grade lower',
      'Set rarity: Fossil, Team Rocket, Gym Challenge, Neo, WOTC Black Star Promos',
      'Budget raw WOTC entry under $10: iconic-species commons/uncommons from Jungle, Fossil, Team Rocket remain ≤$10 raw — a single PSA 10 can return 50–200× the card cost; bulk-buy-and-submit is viable even at small scale (Phillips Collectibles 2026)',
      '$100–$300 investor bracket covers both vintage WOTC PSA 9 holos and modern Alternate Art PSA 10s from Evolving Skies — optimal range balancing upside and liquidity for new investors (PokeKingShop 2026)',
      'Japanese vintage cards at correction lows offer structural buy opportunities — the JP market overshoots on panic while collector fundamentals (scarcity, trophy status) remain intact through speculative cycles (Henrys Poke Corner 2026)',
      'Vintage WOTC cards often trade below modern Alternate Art prices despite 25+ years of fixed supply — a pricing paradox that corrects as the nostalgia cohort reaches peak income years (Sleeve No Card Behind 2026)',
      'Corrections in structurally sound Pokémon markets are accumulation windows, not exit signals — experienced collectors increase positions during temporary price dips (Phillips Collectibles 2026)',
      'Crowd-buying behaviour precedes explosive short-term gains — when multiple major channels highlight the same card simultaneously, price acceleration typically follows within weeks (PikaPikaPaPa 2026)',
      'Alternate Art and Special Illustration Rare cards exhibit a recurring spike-reset cycle; each reset establishes a higher structural floor — the right entry is the reset, not the spike (Danny Phantump 2026)',
      'Professional grading is only economically justified when PSA 10 value is at least 5× raw price and the card has a realistic chance at gem mint — most modern bulk fails this threshold (Dewgong Don 2026)',
      'Sealed product from discontinued sets (Evolving Skies ETBs, Brilliant Stars booster boxes) appreciates reliably once out-of-print — fixed supply compounds with growing demand (multiple creators 2026)',
      'Shiny Pokémon cards — Japanese variants command 40–80% price premiums over English equivalents due to lower print runs and superior print quality; JP shiny versions are structurally better value across all eras (Sleeve No Card Behind 2026)',
      'Neo-era Shining cards (Gyarados, Charizard, Mewtwo, Celebi from Neo Revelation/Destiny) are the scarcest vintage shiny prints — PSA 10 pop under 200 for each; Shining Gyarados PSA 10 ~$50k is the #1 most historically significant shiny card (Sleeve No Card Behind 2026)',
      'Gold Star era (EX Dragon Frontiers, EX Deoxys, POP Series 5, Team Rocket Returns) represents peak mid-2000s shiny printing — Charizard Gold Star PSA 10 ~$22k, Rayquaza Gold Star PSA 10 ~$22k, Umbreon Gold Star raw ~$1,800 are the strongest holds (Sleeve No Card Behind 2026)',
      'Modern shiny sets (Ultra Shiny GX, Shiny Treasure ex) offer lower entry points with steady appreciation — Umbreon GX SR 229/150, Gardevoir ex SAR 348/190, Mew ex SAR 347/190 are standout picks; Japanese print quality advantage amplified in modern sets (Sleeve No Card Behind 2026)',
      'Pitch Black (July 2026 release) — wait 3–6 weeks post-launch before buying singles as global pack openings push prices down; Mega Darkrai ex SIR ($440) and MHR ($996) are the set chase cards; Mega Zeraora ex SIR ($184) is best-value SIR at launch with projected settled range $150–$280 (Top 10 Pokemon 2026)',
      'Pitch Black set contains only 6 SIRs out of 120 cards (36 total secret rares) — concentrated collector spend on a small number of cards historically sustains SIR premiums longer than sets with more SIRs (Top 10 Pokemon 2026)',
      'Summer 2026 TCG correction: modern singles down 20–45% from 2025 peaks — the correction is supply/speculation-driven, not demand-driven; experienced collectors treat this as a structured accumulation window ahead of Q4 2026 and the 30th Anniversary catalyst (PokeAnalyst Ed 2026)',
      'Japanese Pokémon card investing advantages: PSA 10 hit rates run 60–89% for Japanese vs substantially lower for English; every tracked Japanese sealed box has appreciated above retail (155%–1,838% range); MEGA-era Japanese boxes (~$53/¥8,000) flagged as accessible 30th Anniversary entry point (Phillips Collectibles 2026)',
      '30th Anniversary (October 2026) is a structural demand catalyst — milestone drives renewed mainstream and collector interest across all eras; Q4 2026 surge expected after summer accumulation window; older SV sets already surging in anticipation (It Was Never A Phase Cards 2026)',
      'Pitch Black post-launch price tracking confirms 3–6 week softening pattern on schedule — singles settling toward floor; older Scarlet & Violet sets surging concurrently as new-release attention widens market participation (It Was Never A Phase Cards 2026)',
      '"Most expensive card for every Pokémon species" reference data: 1st Ed PSA 10 Charizard ~$954,800, 1st Ed PSA 10 Blastoise ~$138,880, PSA 10 Venusaur ~$55,000, Mega Gengar ex SIR ~$960 for modern; use this as ceiling pricing context when evaluating species-level collector demand (ThePokePlanet 2026)',
      'Budget standouts under $20: modern Illustration Rares from 2023–2025 sets at summer 2026 correction lows are prime accumulation targets — strong art of popular Pokémon and trainers with PSA 10 upside of 4–8× raw price (Jordan Collects 2026)',
      'Cheap cards poised to rise: look for Illustration Rares and Special Illustration Rares from popular sets where the reprint risk is low and the Pokémon has broad collector appeal — these are the "future standouts" in the $5–$20 range (PokeBim 2026)',
      '$500 portfolio allocation framework: (1) 40% vintage WOTC PSA 9s from iconic sets, (2) 30% modern SIR/AA PSA 10s from Evolving Skies / high-demand SV sets, (3) 20% JP exclusives at correction lows, (4) 10% sealed ETB from discontinued sets — balanced across conviction tiers (Phillips Collectibles 2026)',
      'Ascended Heroes (2026 set): early correction following launch is creating accumulation window — iconic species in this set have historically recovered from post-launch dips within 6–8 weeks; monitor for stabilisation before committing (Danny Phantump 2026)',
      'JP switching trend (2026): mainstream EN collectors are actively migrating to JP equivalents for the first time — this structural demand shift is still early; JP cards of popular species that EN collectors know well (Charizard, Pikachu, Mewtwo, Umbreon) will see outsized demand pressure (Phillips Collectibles / jMac Collects 2026)',
      'JP cards held long-term outperform EN equivalents on a risk-adjusted basis: JP fixed supply + improving Western familiarity + PSA 10 grade advantage creates compounding tailwind; "holding JP is being richer than you think" — the unrealised gain is structural (Collector\'s Dream TCG 2026)',
      'JP market volatility (2026): Japanese card prices are experiencing unusual short-term moves driven by domestic speculation and ETF-like behaviour — this creates both risks (short-term overpaying) and opportunities (corrections below intrinsic value); focus on vintage and JP-exclusive cards, avoid chasing recent JP hype moves (Randolph Pokemon / Top Chaserz 2026)',
    ],
    macro: 'TPCi leased 1 M+ sq ft in NC for new printing facility → modern card supply will surge, flippers exit, prices temporarily dip then recover stronger. PSA grading volume now >1 M TCG cards/month (4 of last 5 months) — modern card PSA pops will be enormous. Vintage WOTC pops grow only as sealed product is opened (rare). Conclusion: relative scarcity of vintage PSA 10s/9s increases over time.\n\nUK MARKET NOTE (PokeTamer 2025): First Edition and Shadowless Base Set cards were almost entirely released in the US — genuinely rare to find in UK bulk lots. Most UK-sourced vintage cards will be Unlimited or 4th Print. Base Set print run hierarchy by value: 1st Edition > Shadowless > Unlimited > 4th Print. Exception: every Base Set Machamp has a 1st Ed stamp (came with starter deck) — only meaningful value if also Shadowless. Price discovery: TCGPlayer listings are overinflated (US-biased); use eBay sold/completed to find real market value, especially for GBP. Real-world data point: 360-card "well-loved" vintage WOTC binder (Base Set–Gym Challenge) sold on eBay UK for £16,945 in 2025 with £1,585 profit after fees.\n\nBUDGET VINTAGE ENTRY POINTS (Phillips Collectibles 2026): Despite a rising vintage market, mid-tier WOTC sets (Jungle, Fossil, Team Rocket, Neo) still contain cards featuring iconic species available raw under $10. These represent extreme value asymmetry — the PSA 10 of a popular species from any WOTC set typically trades $200–$2,000+. Key strategy: buy in bulk, submit selectively, hold the gems. Eight specific cards identified as severely under-priced at sub-$10 raw.\n\nSUB-$300 INVESTMENT SWEEP (PokeKingShop 2026): The $100–$300 price window is the most accessible entry zone with meaningful upside. It simultaneously covers: (1) vintage WOTC PSA 9 holos from Jungle/Fossil/Base Set; (2) modern Evolving Skies Alternate Arts (Umbreon VMAX, Rayquaza VMAX) in PSA 9–10; (3) sealed ETBs from popular out-of-print sets. As the "nostalgia cohort" (Millennials/Gen Z who grew up with Gen I–III) enters peak income years through 2027–2030, demand for both vintage and iconic modern cards will structurally increase.\n\nJAPANESE MARKET CORRECTION (Henrys Poke Corner 2026): The Japanese Pokémon card market underwent a significant speculative correction. Patient investors who understand JP fundamentals — fixed vintage print runs, genuine scarcity of gem-mint copies, and strong domestic collector demand — treat such corrections as structural entry points. The crash is speculation-driven, not demand-driven; the collector floor for genuinely scarce JP cards remains intact.\n\nVINTAGE vs MODERN PRICING PARADOX (Sleeve No Card Behind 2026): WOTC-era vintage holos with 25+ years of fixed supply sometimes trade below modern Alternate Art and SIR cards printed in the millions. The convergence thesis: as the nostalgia cohort ages into peak income years (2026–2032), vintage supply stays fixed while demand compounds. This pricing gap historically corrects — vintage is structurally undervalued relative to modern prints in the long run.\n\n2026 MARKET BIFURCATION (Phillips Collectibles 2026): Multiple Phillips Collectibles videos document a bifurcated 2026 market — modern JP, new-set promos, and sealed product near all-time highs while vintage WOTC is in a cyclical correction. Core thesis: dips in structurally sound assets are accumulation opportunities, not exits. Framework from 7 Timeless Rules: buy iconic species, buy scarcity, buy grade asymmetry, hold minimum 2 years, avoid hype-driven modern bulk, prioritise 1st Edition, never over-expose to a single card.\n\nALTERNATE ARTS / SIR CYCLICAL PATTERN (Danny Phantump 2026): Alternate Art and Special Illustration Rare cards from Sword & Shield and Scarlet & Violet exhibit a repeating spike-reset cycle where each reset establishes a higher structural floor than the prior one. Evolving Skies (Umbreon VMAX AA, Rayquaza VMAX AA) and top Scarlet & Violet SIRs are the most liquid modern investment vehicles. Ascended Heroes set evaluation: early-set price corrections can be ideal accumulation windows for iconic species in new sets.\n\nGRADING ECONOMICS (Dewgong Don 2026): Professional grading is only economically justified when the card has a realistic shot at PSA 9+ given visible condition, PSA 10 value is at least 5× the raw price, and grading fees are recoverable within the expected hold period. Most modern bulk fails this test at 2026 grading fees. For vintage WOTC, selective submission of well-centred, corner-sharp cards from iconic sets remains viable.\n\nJULY 2026 BROAD CORRECTION (Phillips Collectibles 2026-07-16): An aggressive, broad-based price correction is underway across modern Pokémon cards as of mid-July 2026. Charizard SIR (Pokémon 151) PSA 10 and Mega Charizard X PSA 10 are each down close to $1,000 from recent highs. Blastoise 151, Greninja PSA 10, Mega Greninja SIR, Mega Lucario Mega Hype Rare, and Pokémon 151 ETBs all falling. Critically, Japanese cards — which typically lag English moves — are also dropping, signalling a broader correction rather than an EN-only event. Creator assessment: "this time is different" — the correction has more structural characteristics than prior seasonal dips, driven by overcorrection from recent highs rather than demand collapse. STANDOUT CAUTION: Mega Evolution SIRs (Mega Charizard X, Mega Greninja, Mega Lucario MHR) are taking the heaviest hits — avoid buying into these at current elevated price points. 151 SIRs and ETBs in active correction. Long-term thesis remains intact but short-term pressure is real and accelerating. STRATEGY IMPLICATION: Wait for the correction to stabilise before entering modern SIRs; rotate focus toward vintage WOTC and JP fundamentals in the current climate.',
  },
  featured_picks: [
    { name: 'Shining Gyarados', set: 'Neo Revelation', grade: 'PSA 10', price_usd: 50000, note: 'First-ever shiny card printed (1999); PSA 10 pop ~150; definitive Neo-era shiny blue chip (Sleeve No Card Behind 2026)' },
    { name: 'Umbreon Gold Star', set: 'POP Series 5', grade: 'Raw', price_usd: 1800, note: 'Highest-demand Gold Star after Charizard/Rayquaza; strong Eeveelution collector base; PSA 10 well above raw (Sleeve No Card Behind 2026)' },
    { name: 'Gardevoir ex SAR', set: 'Shiny Treasure ex', grade: 'Raw', price_usd: 120, note: 'Modern shiny standout; rarity and strong demand driving steady appreciation; JP version preferred (Sleeve No Card Behind 2026)' },
    { name: 'Mega Zeraora ex SIR', set: 'Pitch Black', grade: 'Raw', price_usd: 184, note: 'Best-value SIR at July 2026 launch; projected settled price $150–$280; buy after initial wave subsides (Top 10 Pokemon 2026)' },
    { name: 'Mega Darkrai ex SIR', set: 'Pitch Black', grade: 'Raw', price_usd: 440, note: 'Set chase card alongside $996 MHR version; Akira Egawa illustration; best long-hold SIR in the set (Top 10 Pokemon 2026)' },
    { name: '1st Ed Fossil Zapdos', set: 'fossil', grade: 'PSA 9', price_usd: 330, psa10_usd: 3300, psa10_pop: 378, note: 'PSA 10 tripled in 1 yr; PSA 9 only +14% — strong asymmetry' },
    { name: '1st Ed Team Rocket Dark Dragonite', set: 'base3', grade: 'PSA 9', price_usd: 850, psa10_usd: 7700, psa10_pop: 223, note: 'PSA 10 rose from $3k to $7.7k; PSA 9 flat at ~$850 with 2 261 in holders' },
    { name: '1st Ed Gym Challenge Team Rocket\'s Mewtwo', set: 'gym2', grade: 'PSA 9', price_usd: 837, psa10_usd: 6000, psa9_pop: 953, note: 'Creator\'s top pick. PSA 10 from $1.5k to $6k; PSA 9 sub-$900 with sub-1k pop' },
    { name: '1st Ed Gym Challenge Erika\'s Venusaur', set: 'gym2', grade: 'PSA 9', price_usd: 881, psa10_usd: 5500, psa10_pop: 107, note: 'Only 107 PSA 10s ever graded — exceptional scarcity' },
    { name: 'WOTC Black Star Promo Mew', set: 'basep', grade: 'PSA 9', price_usd: 285, psa10_usd: 4525, psa9_pop: 3239, note: 'Mew brand momentum strong. PSA 10 from $1k to $4.5k in 1 yr' },
  ],
  sources: [
    { video_id: '_cyddOc1SMU', channel: 'Sleeve No Card Behind',    title: 'The Entire History of Shiny Pokémon Cards',                             published: '2026-07-14' },
    { video_id: 'w1HHF9GUiwo', channel: 'Top 10 Pokemon',          title: 'Top 10 EXPENSIVE Pitch Black Pokemon Cards!',                          published: '2026-07-14' },
    { video_id: '5d7tjpVKFOc', channel: 'PokeAnalyst Ed',          title: "Your Pokémon Cards Dropped 42% This Summer — Here's Why That's Good", published: '2026-07-14' },
    { video_id: 'PawseRgrbzw', channel: 'ThePokePlanet',           title: 'MOST EXPENSIVE Card for EVERY Pokemon EVER',                          published: '2026-07-14' },
    { video_id: 'tZtCOYKD5IY', channel: 'It Was Never A Phase Cards', title: 'Is The Summer Slump Even That Bad? Pokemon Market Update',          published: '2026-07-14' },
    { video_id: 'hLvJqNVmbE8', channel: 'Phillips Collectibles',   title: 'Why Investing In Japanese Pokemon Cards Is A Smart Decision!',         published: '2026-07-14' },
    { video_id: 'JUeU36q_JUk', channel: 'Phillips Collectibles',   title: "How I'd Spend $500 In The Current Pokemon Market!",                      published: '2026-07-14' },
    { video_id: 'HP0CqeKwkLQ', channel: 'Phillips Collectibles',   title: '10 ULTIMATE Japanese Pokémon Cards To Buy!',                              published: '2026-07-14' },
    { video_id: 'McA4qmms49Q', channel: 'Phillips Collectibles',   title: 'Why It Seems Everyone Is Switching To Japanese Pokemon Cards...',         published: '2026-07-14' },
    { video_id: 'MhKB5tjbfYE', channel: 'Phillips Collectibles',   title: 'Something Weird Is Happening With Japanese Pokemon Cards...',             published: '2026-07-14' },
    { video_id: 'sj2-b1SKiUU', channel: 'PokeBim',                 title: '10 Cheap Pokemon Cards That Will Explode In Price! (2026)',               published: '2026-07-14' },
    { video_id: 'Y1D0cmSOliY', channel: 'Jordan Collects',         title: '10 POKEMON CARDS TO BUY NOW!',                                            published: '2026-07-14' },
    { video_id: '1X3zfYV8oQE', channel: 'Jordan Collects',         title: '10 POKEMON CARDS TO BUY UNDER $20!!!',                                   published: '2026-07-14' },
    { video_id: '3QXPiSXf8to', channel: 'Jordan Collects',         title: '10 POKEMON CARDS TO BUY NOW!',                                            published: '2026-07-14' },
    { video_id: 'gspIRMC8-nQ', channel: 'Jordan Collects',         title: '10 POKEMON CARDS TO BUY NOW!',                                            published: '2026-07-14' },
    { video_id: 'WUwy56CCj1Q', channel: 'TyDean Cards',            title: 'Buy These Pokemon Cards NOW While They Are Still Affordable',             published: '2026-07-14' },
    { video_id: '2XcOAf8ecSY', channel: 'The Card Science',        title: "5 Cheap Pokemon Cards I'm Buying NOW!",                                   published: '2026-07-14' },
    { video_id: 'Sg3tSUGmbKc', channel: 'jMac Collects',           title: 'Why You Should Start Buying Japanese Pokémon Cards (The Complete Guide)', published: '2026-07-14' },
    { video_id: 'HYwzO2OOadQ', channel: "Collector's Dream TCG",   title: 'If You HOLD Japanese Cards, You Are RICHER Than You Think.',              published: '2026-07-14' },
    { video_id: '23wyNg1VMSI', channel: 'Top Chaserz',             title: 'The Ugly Truth About Japanese Pokemon Card Prices',                       published: '2026-07-14' },
    { video_id: 'rcqdvtkqkCo', channel: 'Card Penguin Pokemon',    title: "Japanese Pokemon Cards are WEIRD Right Now (And That's OKAY!)",           published: '2026-07-14' },
    { video_id: 'T_XEDV4gBAE', channel: 'Randolph Pokemon',        title: 'My Japanese Pokémon Card Investment a Year Later...',                      published: '2026-07-14' },
    { video_id: 'OaYY0VbmVzk', channel: 'Randolph Pokemon',        title: "The Sad Reality of the Japan's Pokemon Card Market",                      published: '2026-07-14' },
    { video_id: '1RD5N457AaI', channel: 'PikaPikaPaPa', title: "Everything's About to Change... And Vintage Pokémon Will Explode", published: '2025-07-11' },
    { video_id: 'yCAE55_kkf4', channel: 'PokeTamer', title: 'Vintage Pokémon Cards — What Are They Actually Worth in 2025?', published: '2025-01-01' },
    { video_id: '41uDYckkWGI', channel: 'Dewgong Don', title: "Most Pokemon Cards Aren't Worth Grading. Here's How to Tell.", published: '2026-07-12' },
    { video_id: 'KHxEw59qjCI', channel: 'Phillips Collectibles', title: "I Can't Believe These 8 Pokémon Cards Are Still Under $10!", published: '2026-07-12' },
    { video_id: '_rkj-BdSQII', channel: 'PokeKingShop', title: 'The Best Pokémon Cards To Invest In Under $300', published: '2026-07-12' },
    { video_id: 'ti8YuWTfhTo', channel: "Henry's-Poke-Corner", title: "The Japanese Pokemon Crash Just Made You Rich (If You're Smart)", published: '' },
    { video_id: 'qNgtRA-AFME', channel: 'Danny Phantump', title: 'Why Vintage Pokemon Cards are Being Bought!', published: '' },
    { video_id: 'mQE8W5gc5Cw', channel: 'Phillips Collectibles', title: "I'm Not Worried About Pokémon Card Prices Dropping Right Now...", published: '' },
    { video_id: 'F0peR4qq0gE', channel: 'Phillips Collectibles', title: 'The Vintage Pokemon Card Crash EXPLAINED.', published: '' },
    { video_id: '6-RDG7TqYJk', channel: 'Pack Heads', title: '5 Tips for Collecting Pokemon Cards in 2026 - Casual Collector Edition', published: '' },
    { video_id: '9q4bYI6VWBQ', channel: 'Phillips Collectibles', title: '7 Timeless Pokémon Investing Rules Every Collector Should Know!', published: '' },
    { video_id: '2reTF00uuSA', channel: 'Phillips Collectibles', title: 'The Future of Pokémon Investing No One Is Ready For!', published: '' },
    { video_id: 'JKwX_Dkenr0', channel: 'Sleeve No Card Behind', title: 'Why Vintage Cards Are Cheaper Than Modern', published: '' },
    { video_id: 'zWt4d_2BPyE', channel: 'Phillips Collectibles', title: 'The Real Reason Pokemon Cards Are Still Expensive...', published: '' },
    { video_id: 'YiZjF_vus7M', channel: 'ZyroCards', title: "I Opened Pokémon Boxes with the BEST Hit Rates... Is It True?", published: '' },
    { video_id: 'x8jOk4-AkQ0', channel: 'PikaPikaPaPa', title: 'Some Are EXPLODING... Some Are CRASHING... ALL of Them Are HUGE Opportunities', published: '' },
    { video_id: 'mMcZspyjgf8', channel: 'Danny Phantump', title: 'There Go The Alternate Arts...AGAIN!', published: '' },
    { video_id: 'hvtmQKv8O3w', channel: 'Danny Phantump', title: 'Is Now FINALLY The Time To Buy Ascended Heroes Pokemon Cards?', published: '' },
    { video_id: 'v8mNwFxm2rg', channel: 'PikaPikaPaPa', title: "Top 10 Pokémon Cards Everyone's Buying... STUPID Gains Always Follow", published: '' },
    { video_id: 'WxwPb2J18D4', channel: 'Phillips Collectibles', title: 'How to Collect Pokemon Cards Without Going Broke In This Insane 2026 Market!', published: '' },
    { video_id: 'HpKbB3CGmN4', channel: 'Snomnom', title: 'a broke persons guide to collecting pokemon cards in 2026', published: '' },
    { video_id: 'hYYQy9nmvyA', channel: 'Pokermon', title: 'Absolutely BROKEN Pokemon Investing Strat', published: '' },
    { video_id: 'iJjZxbMm8-k', channel: 'Phillips Collectibles', title: 'Pokemon Cards Are Officially Coming Down (And Quick!)', published: '2026-07-16' },
  ],
};

// GET /market-intel — returns cached Pokémon TCG market intelligence
// POST /market-intel — bypasses rate gate, fires background re-analysis, returns immediately
async function handleMarketIntel(request, env, ctx) {
  if (request.method === 'POST') {
    // Clear the rate gate so the next refreshMarketIntel call actually runs
    if (env.SYNC_KV) {
      try { await env.SYNC_KV.delete(MARKET_INTEL_CHECK_KEY); } catch {}
    }
    ctx.waitUntil(refreshMarketIntel(env));
    return new Response(JSON.stringify({ ok: true, scheduled: true }), {
      headers: { ...corsHeaders(request), 'Content-Type': 'application/json' },
    });
  }
  const ch = { ...corsHeaders(request), 'Cache-Control': 'no-store' };
  let intel = MARKET_INTEL_SEED;
  if (env.SYNC_KV) {
    try {
      const raw = await env.SYNC_KV.get(MARKET_INTEL_KV_KEY);
      if (raw) intel = JSON.parse(raw);
    } catch {}
  }
  return new Response(JSON.stringify(intel), { headers: { ...ch, 'Content-Type': 'application/json' } });
}

// Helper: fetch + clean a YouTube VTT transcript → plain text (max maxChars)
async function _fetchTranscript(videoId, maxChars = 12000) {
  try {
    const res = await fetch(
      `https://www.youtube.com/api/timedtext?v=${videoId}&lang=en&fmt=vtt`,
      { cf: { cacheTtl: 86400 } },
    );
    if (!res.ok) return '';
    const vtt = await res.text();
    return vtt
      .replace(/WEBVTT[\s\S]*?\n\n/, '')
      .replace(/\d{2}:\d{2}[^\n]*\n/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, maxChars);
  } catch { return ''; }
}

// Helper: call Claude Haiku to extract structured insights from a transcript
async function _extractInsights(transcript, channelName, apiKey) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 700,
      messages: [{
        role: 'user',
        content: `Pokémon TCG market analyst. Extract actionable insights from this ${channelName} transcript as JSON (omit keys you cannot populate). Covers any card era — vintage WOTC, modern, Japanese, sealed product, graded slabs, or set releases.\n{"key_thesis":string,"buy_signals":[string],"featured_picks":[{"name":string,"set":string,"grade":string,"price_usd":number,"note":string}],"macro_notes":string}\n\nTranscript:\n${transcript}`,
      }],
    }),
  });
  if (!res.ok) return null;
  const j = await res.json();
  const text = j.content?.[0]?.text || '';
  const m = text.match(/\{[\s\S]+\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

// Merge extracted insights into the running intel object (mutates intel)
function _mergeInsights(intel, extracted, videoId, channelName, title, published) {
  intel.sources = intel.sources || [];
  if (!intel.sources.find(s => s.video_id === videoId)) {
    intel.sources.unshift({ video_id: videoId, channel: channelName, title, published: published || '' });
  }
  if (extracted.featured_picks?.length) {
    const existingNames = new Set((intel.featured_picks || []).map(p => p.name));
    for (const p of extracted.featured_picks) {
      if (!existingNames.has(p.name)) {
        intel.featured_picks = [p, ...(intel.featured_picks || [])];
        existingNames.add(p.name);
      }
    }
  }
  if (extracted.macro_notes) {
    intel.framework = intel.framework || {};
    intel.framework.macro = (extracted.macro_notes + '\n\n' + (intel.framework.macro || '')).slice(0, 4000);
  }
  intel.ts = Date.now();
}

// Cron task: (1) watch all channels' RSS for new videos, (2) drain backfill queue
async function refreshMarketIntel(env) {
  if (!env.SYNC_KV || !env.ANTHROPIC_API_KEY) return;

  // Rate-gate: once per day (cron runs at 06:00 UTC; gate ensures we don't double-process)
  const lastCheck = await env.SYNC_KV.get(MARKET_INTEL_CHECK_KEY);
  if (lastCheck && Date.now() - Number(lastCheck) < 20 * 3600 * 1000) return;
  await env.SYNC_KV.put(MARKET_INTEL_CHECK_KEY, String(Date.now()), { expirationTtl: 2 * 24 * 3600 });

  // Load existing intel + seen-video set.
  // Always merge with current MARKET_INTEL_SEED so manually-curated fields
  // (buy_signals, japanese_cards, macro) are applied even when KV has an older blob.
  let intel = { ...MARKET_INTEL_SEED };
  try {
    const r = await env.SYNC_KV.get(MARKET_INTEL_KV_KEY);
    if (r) {
      const stored = JSON.parse(r);
      intel = {
        ...stored,
        framework: {
          ...(stored.framework || {}),
          // Seed-curated fields always win — they're updated by code deploys
          buy_signals:    MARKET_INTEL_SEED.framework.buy_signals,
          japanese_cards: MARKET_INTEL_SEED.framework.japanese_cards,
        },
      };
    }
  } catch {}
  let seenIds = new Set((intel.sources || []).map(s => s.video_id));
  try {
    const sv = await env.SYNC_KV.get(VINTAGE_SEEN_KEY);
    if (sv) JSON.parse(sv).forEach(id => seenIds.add(id));
  } catch {}

  let processed = 0;
  const toProcess = []; // {videoId, title, published, channelName}

  // 1. Check each channel RSS for new videos — prepend any new ones to the stored channel list
  for (const { id: channelId, name: channelName } of MARKET_CHANNELS) {
    try {
      const rssRes = await fetch(
        `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
        { cf: { cacheTtl: 3600 } },
      );
      if (!rssRes.ok) continue;
      const rss = await rssRes.text();
      const entryRx = /<entry>([\s\S]*?)<\/entry>/g;
      const newVids = [];
      let m;
      while ((m = entryRx.exec(rss)) !== null) {
        const e = m[1];
        const vid = (e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1];
        const tit = (e.match(/<title>([^<]+)<\/title>/) || [])[1];
        const pub = (e.match(/<published>([^<]+)<\/published>/) || [])[1] || '';
        if (!vid || !tit) continue;
        if (!seenIds.has(vid)) {
          newVids.push({ id: vid, title: tit, published: pub });
          toProcess.push({ videoId: vid, title: tit, published: pub, channelName });
        }
      }
      // Prepend new videos to the stored channel video list in KV
      if (newVids.length > 0) {
        try {
          const kvKey = `channel-videos:${channelId}`;
          const existing = await env.SYNC_KV.get(kvKey);
          const stored = existing ? JSON.parse(existing) : { channelId, name: channelName, videos: [] };
          const existingIds = new Set(stored.videos.map(v => v.id));
          const toAdd = newVids.filter(v => !existingIds.has(v.id));
          if (toAdd.length > 0) {
            stored.videos = [...toAdd, ...stored.videos];
            stored.total = stored.videos.length;
            await env.SYNC_KV.put(kvKey, JSON.stringify(stored), { expirationTtl: 365 * 24 * 3600 });
            // Update channel index
            const idxRaw = await env.SYNC_KV.get('channel-index');
            if (idxRaw) {
              const idx = JSON.parse(idxRaw);
              const entry = idx.find(c => c.channelId === channelId);
              if (entry) { entry.total = stored.total; await env.SYNC_KV.put('channel-index', JSON.stringify(idx)); }
            }
          }
        } catch {}
      }
    } catch {}
  }

  // 2. Drain backfill queue — take enough to fill up to MARKET_BACKFILL_PER_RUN total
  let backfillQueue = [];
  try { const bq = await env.SYNC_KV.get(VINTAGE_BACKFILL_KEY); if (bq) backfillQueue = JSON.parse(bq); } catch {}
  const slotsLeft = MARKET_BACKFILL_PER_RUN - toProcess.length;
  if (slotsLeft > 0 && backfillQueue.length > 0) {
    // Find the channel name for backfill items (use 'Community' as fallback)
    const batch = backfillQueue.splice(0, slotsLeft);
    for (const { id: videoId, title } of batch) {
      if (!seenIds.has(videoId)) toProcess.push({ videoId, title, published: '', channelName: 'Community' });
    }
    // Save the trimmed queue back
    await env.SYNC_KV.put(VINTAGE_BACKFILL_KEY, JSON.stringify(backfillQueue),
      { expirationTtl: 365 * 24 * 3600 });
  }

  // 3. Inject pinned videos that haven't made it into sources yet
  const processedIds = new Set(intel.sources.map(s => s.video_id));
  for (const pinned of MARKET_PINNED_VIDEOS) {
    if (!processedIds.has(pinned.videoId) && !toProcess.some(t => t.videoId === pinned.videoId)) {
      seenIds.delete(pinned.videoId); // allow retry even if previously attempted
      toProcess.unshift(pinned);
    }
  }

  // 4. Process each candidate video
  for (const { videoId, title, published, channelName } of toProcess) {
    if (processed >= MARKET_BACKFILL_PER_RUN) break;
    seenIds.add(videoId); // mark before processing so retries skip it
    const transcript = await _fetchTranscript(videoId);
    if (transcript.length < 200) continue;
    try {
      const extracted = await _extractInsights(transcript, channelName, env.ANTHROPIC_API_KEY);
      if (extracted) _mergeInsights(intel, extracted, videoId, channelName, title, published);
      processed++;
    } catch {}
  }

  // Always write back — advances ts, applies seed merges, even if no transcripts processed
  intel.ts = Date.now();
  await env.SYNC_KV.put(MARKET_INTEL_KV_KEY, JSON.stringify(intel), { expirationTtl: 90 * 24 * 3600 });
  // Always persist the updated seen set
  await env.SYNC_KV.put(VINTAGE_SEEN_KEY, JSON.stringify([...seenIds]),
    { expirationTtl: 365 * 24 * 3600 });
}

// ---- Population & sales data KV helpers ----
// KV keys: pop:<cardId>  /  sales:<cardId>
const POP_KV_TTL   = 7 * 24 * 3600;  // 7 days — PSA pop changes slowly
const SALES_KV_TTL = 24 * 3600;      // 24 hours — sales comps refresh daily

// ── Population history (D1) ────────────────────────────────────────────────
// KV is a 7-day cache, which is wrong for hand-entered PSA figures — they'd
// silently vanish. D1 is the durable store, and keeping every reading gives
// us population *growth*, which the valuation methodology calls the earliest
// warning on a mid-grade thesis: pop moves before price does.
let _popTableReady = false;
async function _d1EnsurePopTable(db) {
  if (!db || _popTableReady) return;
  try {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS pop_history (
         card_id TEXT NOT NULL,
         ts      INTEGER NOT NULL,
         pop     TEXT NOT NULL,
         total   INTEGER NOT NULL,
         src     TEXT,
         PRIMARY KEY (card_id, ts)
       )`
    ).run();
    _popTableReady = true;
  } catch (e) { /* reads/writes will no-op if this fails */ }
}

function _popTotal(pop) {
  let t = 0;
  for (let g = 1; g <= 10; g++) t += (pop && pop[g]) || 0;
  return t;
}

// Records a reading, but only one per card per day — repeated saves or cron
// runs shouldn't fill the table with identical rows.
async function _d1PutPopReading(db, cardId, pop, src) {
  if (!db || !cardId || !pop) return;
  await _d1EnsurePopTable(db);
  const total = _popTotal(pop);
  if (!total) return;
  const dayStart = Math.floor(Date.now() / 86400000) * 86400000;
  try {
    await db.prepare(
      `INSERT INTO pop_history (card_id, ts, pop, total, src) VALUES (?,?,?,?,?)
       ON CONFLICT(card_id, ts) DO UPDATE SET
         pop=excluded.pop, total=excluded.total, src=excluded.src`
    ).bind(cardId, dayStart, JSON.stringify(pop), total, src || 'manual').run();
  } catch (e) {}
}

async function _d1GetPopHistory(db, cardId, limit) {
  if (!db || !cardId) return [];
  await _d1EnsurePopTable(db);
  try {
    const { results } = await db.prepare(
      `SELECT ts, pop, total, src FROM pop_history
        WHERE card_id = ? ORDER BY ts DESC LIMIT ?`
    ).bind(cardId, limit || 52).all();
    return (results || []).map(r => ({
      ts: r.ts, total: r.total, src: r.src,
      pop: (() => { try { return JSON.parse(r.pop); } catch { return null; } })(),
    }));
  } catch (e) { return []; }
}

async function _kvGetPop(env, cardId) {
  if (!env.SYNC_KV) return null;
  try {
    const raw = await env.SYNC_KV.get(`pop:${cardId}`);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function _kvPutPop(env, cardId, data) {
  if (!env.SYNC_KV) return;
  await env.SYNC_KV.put(`pop:${cardId}`, JSON.stringify(data), { expirationTtl: POP_KV_TTL });
}

async function _kvGetSales(env, cardId) {
  if (!env.SYNC_KV) return null;
  try {
    const raw = await env.SYNC_KV.get(`sales:${cardId}`);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function _kvPutSales(env, cardId, data) {
  if (!env.SYNC_KV) return;
  await env.SYNC_KV.put(`sales:${cardId}`, JSON.stringify(data), { expirationTtl: SALES_KV_TTL });
}

// Pikawiz population fetcher stub.
// Pikawiz pages list grade totals per card.  The live fetch logic should be
// completed once the URL structure is confirmed; for now the stub returns null
// so the client degrades gracefully to confidence-badge-free display.
async function _fetchPikawizPop(cardId) {
  // TODO: implement when Pikawiz URL structure is confirmed
  // Typical pattern: https://pikawiz.com/cards/pop-report/<set-slug>
  return null;
}

// Card Ladder sales data fetcher stub.
// Returns {sales:{1..10:{avg,low,high,count,change90}}} or null.
async function _fetchCardLadderSales(cardId) {
  // TODO: implement when Card Ladder per-card page structure is confirmed
  return null;
}

// GET /pop-history?cardId=  — every stored reading plus the growth between the
// first and latest. Rising population at a grade is the early warning the
// valuation methodology flags: supply arrives before the price reacts.
async function handlePopHistory(request, env, url) {
  const ch = { ...corsHeaders(request), 'Content-Type': 'application/json' };
  const cardId = url.searchParams.get('cardId');
  if (!cardId) return new Response(JSON.stringify({ error: 'cardId required' }), { status: 400, headers: ch });
  if (!env.PRICES_DB) return new Response(JSON.stringify({ readings: [], growth: null }), { headers: ch });

  const readings = await _d1GetPopHistory(env.PRICES_DB, cardId, 52); // newest first
  if (readings.length < 2) {
    return new Response(JSON.stringify({ readings, growth: null }), { headers: ch });
  }
  const latest = readings[0], first = readings[readings.length - 1];
  const days = Math.max(1, Math.round((latest.ts - first.ts) / 86400000));
  const byGrade = {};
  for (let g = 1; g <= 10; g++) {
    const a = (first.pop && first.pop[g]) || 0;
    const b = (latest.pop && latest.pop[g]) || 0;
    if (a || b) byGrade[g] = { from: a, to: b, added: b - a, pct: a > 0 ? +(((b - a) / a) * 100).toFixed(1) : null };
  }
  const growth = {
    days,
    total_from: first.total,
    total_to: latest.total,
    total_added: latest.total - first.total,
    total_pct: first.total > 0 ? +(((latest.total - first.total) / first.total) * 100).toFixed(1) : null,
    per_grade: byGrade,
  };
  return new Response(JSON.stringify({ readings, growth }), { headers: ch });
}

// GET /cert?n=<certNumber> — PSA's own record for a slab: what they graded,
// what grade, and whether the cert is genuine. The public API is cert-only
// (no pop, no pricing) and allows ~100 calls a day, so every result is cached
// permanently in KV — a cert's contents never change.
async function handleCertLookup(request, env, url) {
  const ch = { ...corsHeaders(request), 'Content-Type': 'application/json' };
  const raw = (url.searchParams.get('n') || url.searchParams.get('cert') || '').trim();
  const cert = raw.replace(/\D/g, '');
  if (!cert) return new Response(JSON.stringify({ error: 'Pass a certificate number as ?n=' }), { status: 400, headers: ch });
  if (cert.length < 7 || cert.length > 12) {
    return new Response(JSON.stringify({ error: 'That does not look like a PSA certificate number.' }), { status: 400, headers: ch });
  }

  const ck = `cert:${cert}`;
  if (env.SYNC_KV) {
    try {
      const hit = await env.SYNC_KV.get(ck);
      if (hit) return new Response(hit, { headers: { ...ch, 'X-Cache': 'hit' } });
    } catch (e) {}
  }

  if (!env.PSA_API_TOKEN) {
    return new Response(JSON.stringify({ error: 'PSA lookup is not configured yet — add the PSA_API_TOKEN secret.' }), { status: 503, headers: ch });
  }

  let r;
  try {
    r = await fetch(`https://api.psacard.com/publicapi/cert/GetByCertNumber/${encodeURIComponent(cert)}`, {
      headers: { 'Authorization': `bearer ${env.PSA_API_TOKEN}`, 'Accept': 'application/json' },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Could not reach PSA.' }), { status: 502, headers: ch });
  }
  // PSA use their own status conventions rather than the usual ones: their
  // docs state a 500 "usually indicates invalid credentials", a 204 means the
  // request arrived empty, and a 200 can still carry a failure inside
  // `ServerMessage`. Read the body once up front and let PSA explain itself —
  // a generic "rejected" message here costs a lookup to re-diagnose.
  const bodyText = await r.text().catch(() => '');
  let data = null; try { data = JSON.parse(bodyText); } catch (e) {}
  // PSA use `ServerMessage` on the documented endpoints but a bare `Message`
  // on the gateway-level rejections, and sometimes double-encode the latter.
  let psaMsg = (data && (data.ServerMessage || data.serverMessage || data.Message)) || '';
  if (!psaMsg && bodyText) {
    try { psaMsg = JSON.parse(JSON.parse(bodyText)).Message || ''; } catch (e) {}
  }

  if (r.status === 401 || r.status === 403 || r.status === 500) {
    // A token can be perfectly valid and still be refused: the public API is
    // gated to accounts PSA have separately approved. Say which it is, because
    // the fixes are entirely different — one is a re-paste, the other an email.
    const notApproved = /approved customer/i.test(psaMsg) || /approved customer/i.test(bodyText);
    return new Response(JSON.stringify({
      error: notApproved
        ? 'PSA have not approved this account for API access. Generating a token is not enough — request access from collectors-apis@collectors.com.'
        : 'PSA rejected the API token. Generate a fresh one at psacard.com/publicapi and re-set the PSA_API_TOKEN secret.',
      reason: notApproved ? 'not_approved' : 'bad_token',
      psa_status: r.status,
      psa_message: psaMsg || bodyText.slice(0, 200) || null,
    }), { status: 502, headers: ch });
  }
  if (r.status === 429) {
    // PSA count rejected calls against the same 100/day allowance, so a spell
    // of failed testing can exhaust it. Pass their retry window through.
    const retry = r.headers.get('retry-after');
    return new Response(JSON.stringify({
      error: "PSA's daily lookup limit (100/day) has been reached. It resets on a rolling window, not at midnight.",
      reason: 'quota',
      retry_after_seconds: retry ? Number(retry) : null,
      psa_message: psaMsg || bodyText.slice(0, 200) || null,
    }), { status: 429, headers: ch });
  }
  if (r.status === 204) {
    return new Response(JSON.stringify({ found: false, cert }), { headers: ch });
  }
  if (!r.ok) {
    return new Response(JSON.stringify({
      error: `PSA returned ${r.status}.`,
      psa_message: psaMsg || null,
    }), { status: 502, headers: ch });
  }

  // A 200 with IsValidRequest:false means the cert number itself was rejected.
  if (data && data.IsValidRequest === false) {
    return new Response(JSON.stringify({
      found: false, cert, psa_message: psaMsg || 'PSA rejected the certificate number.',
    }), { headers: ch });
  }
  const c = data && (data.PSACert || data.psaCert || data);
  if (!c || !c.CertNumber) {
    return new Response(JSON.stringify({ found: false, cert }), { headers: ch });
  }
  const out = {
    found: true,
    cert: String(c.CertNumber),
    grade: c.CardGrade != null ? String(c.CardGrade) : null,
    subject: c.Subject || null,
    year: c.YearIssued || null,
    brand: c.Brand || null,
    variety: c.Variety || null,
    card_number: c.CardNumber != null ? String(c.CardNumber) : null,
    category: c.Category || null,
    label_type: c.LabelType || null,
    attributes: c.CardAttributes || null,
    image: c.ImageURL || null,
    // PSA return these as null on the public tier — surfaced so the client
    // can tell "not provided" from "zero".
    total_population: c.TotalPopulation ?? null,
    population_higher: c.PopulationHigher ?? null,
  };
  const body = JSON.stringify(out);
  if (env.SYNC_KV) { try { await env.SYNC_KV.put(ck, body); } catch (e) {} }
  return new Response(body, { headers: { ...ch, 'X-Cache': 'miss' } });
}

// ── Collectr ───────────────────────────────────────────────────────────────
// Price history by grade, which nothing else in the app provides — the
// marketplace scan and PriceCharting are both point-in-time, so a "below
// market" call currently has no trend behind it.
//
// Reached through an independent REST wrapper rather than Collectr directly.
// That wrapper meters by credit — 1 to search, 2 for detail — against a
// monthly allowance, so both halves are cached hard: a card's product id
// never changes and is kept forever, while prices are held for a day. A cold
// card therefore costs 3 credits once and 2 a day thereafter, and a warm one
// costs nothing.
// Note the id here is the scraper's, which is not the one in the marketplace
// page URL. Overridable by secret so a re-published endpoint does not need a
// code change and a deploy.
const COLLECTR_API_DEFAULT = 'https://api.parse.bot/scraper/f9af367c-0a37-4e37-b6fe-637f181eaf96';
const COLLECTR_PRICE_TTL = 86400;   // 24h — prices move, ids do not

function extractCollectrProductId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.endsWith('getcollectr.com')) return null;
    const m = u.pathname.match(/\/explore\/product\/(\d+)/);
    return m ? m[1] : null;
  } catch { return null; }
}

function extractNumericPrice(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v > 0 ? v : null;
  if (typeof v === 'string') {
    const n = parseFloat(v.replace(/[^0-9.]/g, ''));
    return isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

// Collectr identifies grades by a numeric id, not a label — `product_sub_type`
// carries the print ("1st Edition Holofoil"), not the grade. Ids 1–12 walk PSA's
// scale in order; 52 is the ungraded price. Established by matching prices
// against PriceCharting's labelled rows on the same card, Fossil Gengar #5:
//
//   id 3 = $157.50 against PriceCharting "Grade 2" $157.50   exact
//   id 5 = $294.33 against "Grade 4" $294.45
//   id 8 = $689.90 against "Grade 7" $680.00
//   id 9 = $983.52 against "Grade 8" $974.00
//   id 9 = $341.70 against "Grade 8" $327.50 on the Unlimited print
//
// PSA's scale carries a half grade at 8.5 as well as at 1.5 — NM-MT+ sits
// between 8 and 9 — so the ladder is twelve steps, not eleven. Leaving 8.5 out
// shifted everything above PSA 8 down a rung: id 11 was read as PSA 10 when it
// is PSA 9, and the real PSA 10 at id 12 fell past the top of the table and was
// discarded as another grading company. Confirmed on Team Rocket's Mewtwo ex
// #281 against Collectr's own page: PSA 8 $360 (id 9), PSA 9 $355 (id 11),
// PSA 10 $819 (id 12). Nothing above id 9 had ever been checked — the four
// matches above all sit at or below it, and the top of the ladder was assumed.
//
// Ids above 12 belong to other grading companies (BGS, CGC, SGC and so on) and
// are ignored rather than guessed at; `unmapped_grade_ids` in the response
// lists what was skipped, so a future change surfaces instead of silently
// truncating the ladder again. The exact cent match also settles the currency:
// these are USD, the same as PriceCharting, and there is no currency field in
// the response to say so.
const COLLECTR_PSA_GRADE = {
  1: 'psa1', 2: 'psa1_5', 3: 'psa2',  4: 'psa3',   5: 'psa4', 6: 'psa5',
  7: 'psa6', 8: 'psa7',   9: 'psa8', 10: 'psa8_5', 11: 'psa9', 12: 'psa10',
};
const COLLECTR_RAW_GRADE_ID = 52;

// Collectr splits a card by print the same way the app does, so prices come
// back keyed by print rather than flattened — a Shadowless Charizard and a 1st
// Edition Charizard are one product here with two price sets.
function parseCollectrResponse(body) {
  const d = body?.data?.data ?? body?.data ?? body;
  if (!d) return null;

  const prints = {};
  const printOf = name => (prints[name] ||= {});

  for (const u of (d.ungraded_sub_types || [])) {
    const p = extractNumericPrice(u.market_price ?? u.price);
    if (p != null) printOf(u.product_sub_type || 'default').raw = p;
  }
  const unmapped = new Set();
  for (const g of (d.graded_sub_types || [])) {
    const id = parseInt(g.grade_id, 10);
    const key = COLLECTR_PSA_GRADE[id];
    if (!key) { if (isFinite(id)) unmapped.add(id); continue; }  // another grading company
    const p = extractNumericPrice(g.market_price ?? g.price);
    if (p != null) printOf(g.product_sub_type || 'default')[key] = p;
  }
  // Flat shape fallback for a product with no sub-types at all.
  if (!Object.keys(prints).length) {
    const p = extractNumericPrice(d.market_price);
    if (p != null) printOf('default').raw = p;
  }

  // Placeholder prices show up as a trough: a grade priced far below both the
  // grade under it and the grade over it. Unlimited Fossil Gengar quotes PSA 9
  // at $99.99 between $341 and $839, which is not a price.
  //
  // Testing against both neighbours matters. A ladder that simply falls is
  // often real at the bottom — the same card has PSA 1 at $372 against PSA 2
  // at $157, because low-grade vintage is thin and an "authentic" label on an
  // iconic card carries its own demand. An earlier version compared each grade
  // against the running maximum and threw away five good prices to catch one
  // bad one.
  const suspect = [];
  const LADDER = ['psa1', 'psa1_5', 'psa2', 'psa3', 'psa4', 'psa5', 'psa6', 'psa7', 'psa8', 'psa8_5', 'psa9', 'psa10'];
  for (const [printName, p] of Object.entries(prints)) {
    const present = LADDER.filter(k => p[k] > 0);
    for (let i = 1; i < present.length - 1; i++) {
      const key = present[i], v = p[key];
      const prev = p[present[i - 1]], next = p[present[i + 1]];
      if (v < prev * 0.6 && v < next * 0.6) {
        suspect.push({ print: printName, grade: key, price: v, between: [prev, next] });
        delete p[key];
      }
    }
  }

  const price_history = (Array.isArray(d.price_history) ? d.price_history : [])
    .map(h => {
      const id = parseInt(h.grade_id, 10);
      return {
        date:  h.insertion_date ?? h.date ?? '',
        print: h.product_sub_type || 'default',
        grade: id === COLLECTR_RAW_GRADE_ID ? 'raw' : (COLLECTR_PSA_GRADE[id] || null),
        price: extractNumericPrice(h.price) ?? 0,
      };
    })
    .filter(h => h.price > 0 && h.grade && h.date);

  // Card art, when Collectr carries it. Many JP and promo cards have no
  // pokemontcg.io image, so the app falls back to a card-back placeholder —
  // Collectr has already resolved the exact product, so its image is the right
  // one for the print in view. The key has moved before, so accept the usual
  // spellings and report what was found rather than assuming one.
  const _img = [d.image_url, d.imageUrl, d.image, d.product_image, d.product_image_url,
                d.image_url_large, d.large_image_url, d.thumbnail_url]
    .find(v => typeof v === 'string' && /^https?:\/\//i.test(v) && !/youtu\.?be|youtube/i.test(v)) || '';

  return {
    image: _img,
    image_keys_seen: Object.keys(d).filter(k => /image|img|thumb|art/i.test(k)),
    card_name: d.product_name ?? '',
    set_name:  d.catalog_group ?? '',        // not `set_name` — Collectr calls it this
    card_number: d.card_number ?? null,
    rarity: d.rarity ?? null,
    currency: 'USD',
    prints,
    price_history,
    suspect,
    unmapped_grade_ids: [...unmapped].sort((a, b) => a - b),
  };
}

// Percentage move over a window, taken from the history rather than a
// separate call. This is the number the valuation framework wants beside any
// "below market" claim and has never had.
function collectrTrend(history, grade, days, print) {
  const rows = (history || [])
    .filter(h => h.grade === grade && (!print || h.print === print))
    .map(h => ({ t: Date.parse(h.date), price: h.price }))
    .filter(h => isFinite(h.t) && h.price > 0)
    .sort((a, b) => a.t - b.t);
  if (rows.length < 2) return null;
  const latest = rows[rows.length - 1];
  const cutoff = latest.t - days * 86400000;
  // The reading closest to the cutoff without going past it — history is not
  // evenly spaced, so picking by index would compare different windows on
  // different cards.
  let base = null;
  for (const r of rows) { if (r.t <= cutoff) base = r; else break; }
  if (!base) base = rows[0];
  if (!(base.price > 0) || base === latest) return null;
  return {
    pct: +(((latest.price - base.price) / base.price) * 100).toFixed(1),
    from: base.price, to: latest.price,
    days: Math.round((latest.t - base.t) / 86400000),
  };
}

// ── Automatic product resolution ───────────────────────────────────────────
// The wrapper's search endpoint is unusable — it answers every query with the
// same fabricated rows — so ids are resolved from Collectr's own set pages
// instead. Those are ordinary web pages, not the metered API, so resolution
// costs no credits at all; only the final price fetch does.
//
// Two hops, both cached hard because neither changes: a category index gives
// set name to groupId, and a set page carries the embedded catalogue for that
// set, keyed by card number. The set page server-renders its first fifteen
// cards, which in a WOTC set is the holo run — the cards actually being
// valued. Anything past that falls back to a pasted link.
const COLLECTR_SITE = 'https://app.getcollectr.com';
const COLLECTR_POKEMON_CATEGORY = '3';
const COLLECTR_MAP_TTL = 2592000;   // 30 days — ids are stable

async function _collectrFetchText(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
    cf: { cacheEverything: true, cacheTtl: 3600 },
  });
  if (!r.ok) throw new Error(`Collectr site returned ${r.status}`);
  return r.text();
}

// name (lowercased, punctuation stripped) -> groupId
async function collectrSetIndex(env) {
  const key = 'collectr:setindex:v2';   // v2: whole names, not cut at the first "&"
  if (env.SYNC_KV) {
    try { const hit = await env.SYNC_KV.get(key); if (hit) return JSON.parse(hit); } catch (e) {}
  }
  const html = await _collectrFetchText(`${COLLECTR_SITE}/sets/category/${COLLECTR_POKEMON_CATEGORY}`);
  const out = {};
  const re = /group_id..:..(\d+)[^}]{0,200}?group_name..:..([^"]{1,80}?)\\*"/g;
  let m;
  while ((m = re.exec(html))) out[_collectrNorm(m[2].replace(/\\+u0026/g, ' '))] = m[1];
  if (env.SYNC_KV && Object.keys(out).length) {
    try { await env.SYNC_KV.put(key, JSON.stringify(out), { expirationTtl: COLLECTR_MAP_TTL }); } catch (e) {}
  }
  return out;
}

function _collectrNorm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

// Collectr's name for one of our sets, out of its index. Whole names only: taking the
// first name that merely started the same way gave Base Set the prices of Base Set 2,
// Team Rocket those of EX Team Rocket Returns, and Dragon those of Dragon Majesty.
// Null when nothing fits, because no price beats another card's.
const COLLECTR_SET_NAMES = {
  '151': 'sv 151', 'scarlet violet black star promos': 'scarlet violet promo', 'swsh black star promos': 'sword shield promo', 'sm black star promos': 'sun moon promo', 'wizards black star promos': 'wotc promo', 'hs undaunted': 'undaunted', 'hs triumphant': 'triumphant', 'hs unleashed': 'unleashed',
  'expedition base set': 'expedition', 'arceus': 'platinum arceus', 'pokemon rumble': 'rumble', 'hgss black star promos': 'hgss promos', 'bw black star promos': 'black and white promos',
  'dp black star promos': 'diamond and pearl promos', 'xy black star promos': 'xy promos', 'black white': 'black and white', 'diamond pearl': 'diamond and pearl', 'mcdonald s collection 2021': 'mcdonald s 25th anniversary promos',
};
function collectrSetName(index, setName, variant) {
  const want = _collectrNorm(setName), has = n => (index[n] ? n : null);
  if (want === 'base') {
    const early = variant === '1sted' || variant === 'shadowless';
    return Object.keys(index).find(n => /^base set\b/.test(n) && (early ? /1st edition|shadowless/ : /unlimited/).test(n)) || null;
  }
  const mc = want.match(/^mcdonald s collection (\d{4})$/);
  return has(COLLECTR_SET_NAMES[want]) || has(want) || has('ex ' + want) || has(want.replace(/^ex /, '')) || has(want + ' base set') || has(want + ' unlimited') || (mc && has('mcdonald s promos ' + mc[1])) || null;
}

// The set page is server-rendered, so reading it costs nothing — no parse.bot
// credit, no key, no account. It carries more than the product id the resolver
// was taking from it: for each print of each card it also embeds the ungraded
// market price, the 30-day move, and the list of grade ids that exist at all.
//
// Two hard limits. It renders only the first fifteen cards of a set (there is
// no pagination — page/offset/limit/pageSize all return the same fifteen), and
// it carries no per-grade prices. The PSA ladder still needs the metered call.
//
// card number -> { name, rarity, prints: { [subType]: {...} } }
function parseCollectrSetPage(html) {
  const text = String(html).replace(/\\"/g, '"').replace(/\\u0026/g, '&');
  const out = {};
  // Records are delimited by product_id; slice between them so one card's
  // fields can never be read off the next card's record.
  const starts = [];
  const idRe = /"product_id":"(\d+)"/g;
  let m;
  while ((m = idRe.exec(text))) starts.push({ id: m[1], at: m.index });
  for (let i = 0; i < starts.length; i++) {
    const rec = text.slice(starts[i].at, i + 1 < starts.length ? starts[i + 1].at : starts[i].at + 6000);
    const f = re => { const x = rec.match(re); return x ? x[1] : ''; };
    const numRaw = f(/"card_number":"([^"]{1,12})"/);
    if (!numRaw) continue;
    const num = numRaw.trim().split('/')[0].replace(/^0+(?=\d)/, '');
    if (!num) continue;
    const subType = f(/"product_sub_type":"([^"]{1,60})"/) || 'Holofoil';
    const gradeIds = [];
    const grpBlock = rec.match(/"unique_sub_type_groups":\[(.*?)\]/);
    if (grpBlock) {
      const gRe = /"grade_id":"(\d+)"/g;
      let g;
      while ((g = gRe.exec(grpBlock[1]))) gradeIds.push(Number(g[1]));
    }
    const price = parseFloat(f(/"latest_price":"([\d.]+)"/));
    const pct   = parseFloat(f(/"market_price_percentage_diff":"(-?[\d.]+)"/));
    const entry = out[num] || (out[num] = {
      name: (f(/"product_name":"([^"]{1,60})"/) || '').trim(),
      rarity: f(/"rarity":"([^"]{1,40})"/),
      prints: {},
    });
    if (!entry.prints[subType]) {
      entry.prints[subType] = {
        productId: starts[i].id,
        rawPrice: isFinite(price) && price > 0 ? price : null,
        pct30d:   isFinite(pct) ? pct : null,
        gradeIds,
      };
    }
  }
  return out;
}

async function collectrSetCards(env, groupId) {
  const key = `collectr:set:v2:${groupId}`;   // v2: prints, prices and grade ids
  if (env.SYNC_KV) {
    try { const hit = await env.SYNC_KV.get(key); if (hit) return JSON.parse(hit); } catch (e) {}
  }
  const html = await _collectrFetchText(
    `${COLLECTR_SITE}/sets/category/${COLLECTR_POKEMON_CATEGORY}/x?groupId=${encodeURIComponent(groupId)}&cardType=cards`);
  const out = parseCollectrSetPage(html);
  if (env.SYNC_KV && Object.keys(out).length) {
    try { await env.SYNC_KV.put(key, JSON.stringify(out), { expirationTtl: COLLECTR_MAP_TTL }); } catch (e) {}
  }
  return out;
}

// Which print of a card the caller means. Collectr labels them per set
// ("1st Edition Holofoil", "Unlimited Holofoil", plain "Holofoil"), so the
// match is on the wording rather than an exact key.
function _collectrPickPrint(prints, variant) {
  const keys = Object.keys(prints || {});
  if (!keys.length) return null;
  const early = variant === '1sted' || variant === 'shadowless';
  const want  = variant === '1sted' ? /1st edition/i : variant === 'shadowless' ? /shadowless/i : /unlimited/i;
  const hit = keys.find(k => want.test(k))
    || (early ? null : keys.find(k => !/1st edition|shadowless/i.test(k)))
    || keys[0];
  return hit ? { subType: hit, ...prints[hit] } : null;
}

// Collectr splits Base Set into an Unlimited group and a combined 1st
// Edition/Shadowless one, so the print being viewed decides which to ask for.
// Everything else is a single group per set.
async function collectrResolve(env, setName, cardNumber, variant) {
  if (!setName || !cardNumber) return null;
  const index = await collectrSetIndex(env);
  const pick = collectrSetName(index, setName, variant);
  if (!pick) return null;
  const groupId = index[pick];
  const cards = await collectrSetCards(env, groupId);
  const num = String(cardNumber).trim().split('/')[0].replace(/^0+(?=\d)/, '');
  const hit = cards[num];
  if (!hit) return null;
  const print = _collectrPickPrint(hit.prints, variant);
  if (!print) return null;
  return {
    productId: print.productId, subType: print.subType,
    name: hit.name, rarity: hit.rarity,
    // Free facts, straight off the server-rendered page.
    rawPrice: print.rawPrice, pct30d: print.pct30d, gradeIds: print.gradeIds,
    groupId, collectrSet: pick,
  };
}

// The grade ids the set page says exist, translated into the app's PSA keys.
// Ids outside the PSA table belong to other grading companies and are dropped,
// exactly as the priced path drops them.
function collectrPsaGradesPresent(gradeIds) {
  if (!Array.isArray(gradeIds) || !gradeIds.length) return null;
  const out = [];
  for (const id of gradeIds) {
    const key = COLLECTR_PSA_GRADE[id];
    if (key) out.push(key);
  }
  return out.length ? out : null;
}

// A spent allowance and a rate limit are both "come back later", and neither is
// an upstream fault — reporting them as 502 Bad Gateway sent the client looking
// for a broken worker. The raw upstream string leaked too: the card view showed
// "Collectr API returned 402", which says nothing about what to do next.
function _collectrErrResp(e, ch) {
  if (e.status === 402) {
    return _jsonResp(402, {
      error: 'Collectr credits are used up for this billing period. Top up the parse.bot key or wait for the monthly reset — prices already fetched keep working from cache.',
      reason: 'credits_exhausted', detail: e.detail || null,
    }, ch);
  }
  if (e.status === 429) {
    return _jsonResp(429, {
      error: 'Collectr is rate limiting — try again shortly.',
      reason: 'rate_limited', detail: e.detail || null,
    }, ch);
  }
  return _jsonResp(502, { error: e.message, reason: 'upstream_error', detail: e.detail || null }, ch);
}

// Collectr returns a reading per grade per print per day — 4,830 rows on Dark
// Dragonite across 24 series. A flat "newest 400 rows" cap sounds like a year
// and is not: 400 rows over 24 series is 31 days, so the 1Y range on the charts
// could never show more than a month however far back the data went.
//
// Trim per series instead, and by resolution rather than by count: daily for
// the last 5 weeks so the 1M view stays sharp, weekly beyond that out to a
// year. Roughly 87 points per series against 365, which keeps the payload near
// where the old cap had it while actually covering the range it claims.
const COLLECTR_HIST_DAILY_DAYS = 35;
const COLLECTR_HIST_MAX_DAYS   = 400;
function trimCollectrHistory(rows) {
  const now = Date.now();
  const bySeries = new Map();
  for (const h of (rows || [])) {
    const t = Date.parse(h.date);
    if (!isFinite(t)) continue;
    const ageDays = (now - t) / 86400000;
    if (ageDays > COLLECTR_HIST_MAX_DAYS || ageDays < 0) continue;
    const key = `${h.print || ''}|${h.grade || ''}`;
    let arr = bySeries.get(key);
    if (!arr) bySeries.set(key, arr = []);
    arr.push({ h, t, ageDays });
  }
  const out = [];
  for (const arr of bySeries.values()) {
    arr.sort((a, b) => b.t - a.t);           // newest first
    let lastKeptWeek = null;
    for (const row of arr) {
      if (row.ageDays <= COLLECTR_HIST_DAILY_DAYS) { out.push(row.h); continue; }
      const week = Math.floor(row.ageDays / 7);
      if (week !== lastKeptWeek) { out.push(row.h); lastKeptWeek = week; }
    }
  }
  return out.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}

// Resolve a card to its Collectr product id with a real browser.
//
// Every fetch-only route was tried and none can reach a card past number 15:
// the set page server-renders only the first fifteen, Collectr's own search and
// its product pages are client-rendered, there is no sitemap, and the metered
// search_products endpoint returns the same fabricated rows for any query.
// The card list does exist client-side though — the in-set search filters it
// with no network call at all — so the id is reachable the moment JS runs.
//
// The steps mirror what a person does: open the set, type the card name into
// "Find a Product in <set>", click the match, read the id out of the URL.
const COLLECTR_FIND_TIMEOUT_MS = 45000;
// A browser session is the most expensive thing this worker does, so a card
// that does not resolve must not buy another one on every page view. A hit is
// cached forever — a product id never changes — and a miss for a week, which
// Refresh overrides.
const COLLECTR_FIND_MISS_TTL = 7 * 86400;

async function collectrFindProductId(env, groupId, cardName, cardNumber, dbg) {
  if (!env.BROWSER) throw Object.assign(new Error('Browser binding not configured'), { status: 503 });
  let browser;
  const note = (k, v) => { if (dbg) dbg[k] = v; };
  try {
    browser = await puppeteer.launch(env.BROWSER);
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    // Collectr's data layer sits behind CloudFront bot protection, which the
    // default headless fingerprint trips. A real UA and language header is the
    // cheap thing to rule out before blaming the IP range.
    try {
      await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
      await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-GB,en;q=0.9' });
    } catch (e) {}
    const setUrl = `${COLLECTR_SITE}/sets/category/${COLLECTR_POKEMON_CATEGORY}/x?groupId=${encodeURIComponent(groupId)}&cardType=cards`;
    await page.goto(setUrl, { waitUntil: 'networkidle0', timeout: COLLECTR_FIND_TIMEOUT_MS });

    // The list arrives after load, so wait for it rather than for the network to
    // fall quiet — typing into an empty list matches nothing, which is what the
    // first attempt did in 6 seconds flat.
    const waitFor = async (fn, arg, ms = 20000, step = 500) => {
      for (let i = 0; i < Math.ceil(ms / step); i++) {
        try { if (await page.evaluate(fn, arg)) return true; } catch (e) {}
        await new Promise(r => setTimeout(r, step));
      }
      return false;
    };
    const listReady = await waitFor(() => {
      const inp = [...document.querySelectorAll('input')]
        .find(i => /find a product|search/i.test(i.placeholder || ''));
      return !!inp && (document.body.innerText || '').length > 3000;
    });
    note('listReady', listReady);
    note('bodyLen', await page.evaluate(() => (document.body.innerText || '').length));
    note('bodyHead', await page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 220)));
    note('cardLinks', await page.evaluate(() => document.querySelectorAll('a[href*="/explore/product/"]').length));

    // The in-set search filters a list already held in memory.
    const typed = await page.evaluate((name) => {
      const inp = [...document.querySelectorAll('input')]
        .find(i => /find a product|search/i.test(i.placeholder || ''));
      if (!inp) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, name);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }, cardName);
    note('typed', typed);
    note('title', await page.title().catch(() => ''));
    if (!typed) {
      note('inputs', await page.evaluate(() => [...document.querySelectorAll('input')].map(i => i.placeholder || '(none)')));
      return null;
    }
    // Wait for the filter to actually produce the row, not a fixed guess.
    const matched = await waitFor((n) => {
      const norm = t => String(t || '').trim().toLowerCase();
      return [...document.querySelectorAll('*')]
        .some(e => e.children.length === 0 && norm(e.textContent) === norm(n));
    }, cardName, 15000);
    note('matched', matched);
    note('exactMatches', await page.evaluate((n) => {
      const norm = t => String(t || '').trim().toLowerCase();
      return [...document.querySelectorAll('*')].filter(e => e.children.length === 0 && norm(e.textContent) === norm(n)).length;
    }, cardName));

    // Prefer the row that also carries the card number — a set can hold several
    // cards whose names differ only by a suffix, and "Mew ex" matches "Mew ex"
    // before it matches nothing.
    const clicked = await page.evaluate((name, num) => {
      const norm = t => String(t || '').trim().toLowerCase();
      const leaves = [...document.querySelectorAll('*')].filter(e => e.children.length === 0);
      const exact = leaves.filter(e => norm(e.textContent) === norm(name));
      const pickFrom = (nodes) => {
        for (const el of nodes) {
          let t = el;
          for (let i = 0; i < 6 && t; i++, t = t.parentElement) {
            if (num && new RegExp(`\\b${num}\\b`).test(t.textContent || '')) {
              if (t.tagName === 'A' || getComputedStyle(t).cursor === 'pointer') { t.click(); return true; }
            }
          }
        }
        return false;
      };
      if (pickFrom(exact)) return true;
      for (const el of exact) {
        let t = el;
        for (let i = 0; i < 6 && t; i++, t = t.parentElement) {
          if (t.tagName === 'A' || t.getAttribute?.('role') === 'button' || getComputedStyle(t).cursor === 'pointer') {
            t.click(); return true;
          }
        }
      }
      return false;
    }, cardName, String(cardNumber || ''));
    note('clicked', clicked);
    if (!clicked) return null;

    // The click is a client-side route change, so wait on the URL rather than
    // on navigation — there is no document load to hook.
    for (let i = 0; i < 30; i++) {
      const m = (page.url() || '').match(/\/explore\/product\/(\d+)/);
      if (m) return m[1];
      await new Promise(r => setTimeout(r, 400));
    }
    return null;
  } finally {
    if (browser) { try { await browser.close(); } catch (e) {} }
  }
}

// GET /collectr-find?set=&number=&name=  — resolve a product id and cache it.
async function handleCollectrFind(request, env, url) {
  const ch = { ...corsHeaders(request), 'Content-Type': 'application/json' };
  const setName = (url.searchParams.get('set') || '').trim();
  const cardNo  = (url.searchParams.get('number') || '').trim();
  const cardName= (url.searchParams.get('name') || '').trim();
  const cardId  = (url.searchParams.get('cardId') || '').trim();
  if (!setName || !cardName) return _jsonResp(400, { error: 'set and name are required.' }, ch);

  const idKey = cardId ? `collectr:pid:v2:${cardId}` : null;
  if (idKey && env.SYNC_KV) {
    try {
      const hit = await env.SYNC_KV.get(idKey);
      if (hit) return _jsonResp(200, { found: true, product_id: hit, source: 'cache' }, ch);
    } catch (e) {}
  }

  // A failed resolve is remembered for a day so a card Collectr genuinely does
  // not carry cannot spend a browser session on every page view.
  // ?refresh=1 ignores it. A miss recorded while the resolver was broken would
  // otherwise lock the card out for a day after the fix, with nothing to clear
  // it — which is exactly what happened while this was being built.
  const missKey = cardId ? `collectr:findmiss:v2:${cardId}` : null;
  const skipMiss = url.searchParams.get('refresh') === '1';
  if (missKey && env.SYNC_KV && !skipMiss) {
    try { if (await env.SYNC_KV.get(missKey)) return _jsonResp(200, { found: false, reason: 'recent_miss' }, ch); } catch (e) {}
  }

  let groupId = null;
  try {
    const index = await collectrSetIndex(env);
    const hit = collectrSetName(index, setName, 'unlimited');
    if (hit) groupId = index[hit];
  } catch (e) {}
  if (!groupId) return _jsonResp(200, { found: false, reason: 'set_not_on_collectr' }, ch);

  const dbg = url.searchParams.get('debug') === '1' ? {} : null;
  let pid = null;
  try {
    pid = await collectrFindProductId(env, groupId, cardName, cardNo, dbg);
  } catch (e) {
    if (dbg) return _jsonResp(200, { found: false, reason: 'browser_error', error: String(e && e.message), debug: dbg }, ch);
    return _jsonResp(e.status === 503 ? 503 : 502,
      { error: e.message || 'Browser lookup failed.', reason: 'browser_error' }, ch);
  }
  if (!pid) {
    if (missKey && env.SYNC_KV) { try { await env.SYNC_KV.put(missKey, '1', { expirationTtl: COLLECTR_FIND_MISS_TTL }); } catch (e) {} }
    return _jsonResp(200, { found: false, reason: 'not_found_on_set_page', groupId, debug: dbg || undefined }, ch);
  }
  if (idKey && env.SYNC_KV) { try { await env.SYNC_KV.put(idKey, pid); } catch (e) {} }
  return _jsonResp(200, { found: true, product_id: pid, source: 'browser' }, ch);
}

async function _collectrCall(env, path, params) {
  const base = (env.COLLECTR_API_URL || COLLECTR_API_DEFAULT).replace(/\/+$/, '');
  const u = new URL(base + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u.toString(), {
    headers: { 'X-API-Key': env.COLLECTR_TOKEN, 'Accept': 'application/json' },
  });
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    const err = new Error(`Collectr API returned ${r.status}`);
    err.status = r.status;
    err.detail = text.slice(0, 200);
    throw err;
  }
  return r.json();
}

// GET /collectr?cardId=&q=      resolve by search, then fetch prices
// GET /collectr?productId=      skip the search when the id is already known
// GET /collectr?url=            accept a pasted app.getcollectr.com product link
async function handleCollectr(request, env, url) {
  const ch = { ...corsHeaders(request), 'Content-Type': 'application/json' };
  if (!env.COLLECTR_TOKEN) {
    return _jsonResp(503, { error: 'Collectr lookup is not configured yet — add the COLLECTR_TOKEN secret.' }, ch);
  }

  const cardId = (url.searchParams.get('cardId') || '').trim();
  const q      = (url.searchParams.get('q') || '').trim();
  const pasted = (url.searchParams.get('url') || '').trim();
  let productId = (url.searchParams.get('productId') || '').trim();

  if (!productId && pasted) {
    productId = extractCollectrProductId(pasted) || '';
    if (!productId) return _jsonResp(400, { error: 'That is not a Collectr product link.' }, ch);
  }

  // A resolved id is permanent, so it is worth a lookup of its own first.
  const idKey = cardId ? `collectr:pid:v2:${cardId}` : null;
  if (!productId && idKey && env.SYNC_KV) {
    try { productId = (await env.SYNC_KV.get(idKey)) || ''; } catch (e) {}
  }

  // Resolve from Collectr's own set pages — free, unlike the broken search.
  let resolved = null;
  const setName = (url.searchParams.get('set') || '').trim();
  const cardNo  = (url.searchParams.get('number') || '').trim();
  const variant = (url.searchParams.get('variant') || 'unlimited').trim();
  // Runs whenever the set and number are known, not only when the product id is
  // still missing. The set page is free and KV-cached for a month, and it is
  // the only source of the grade list — gated behind "no id yet", a card whose
  // id was resolved once could never get its free facts again, which took the
  // credit-exhausted fallback below with it.
  if (setName && cardNo) {
    try {
      resolved = await collectrResolve(env, setName, cardNo, variant);
      // The caller's number is exact. Facts about any other product are not this card's.
      if (resolved && productId && resolved.productId !== productId) resolved = null;
      if (resolved && !productId) {
        productId = resolved.productId;
        if (idKey && env.SYNC_KV) { try { await env.SYNC_KV.put(idKey, productId); } catch (e) {} }
      }
    } catch (e) { /* fall through to the search / paste paths */ }
  }
  if (!productId && setName && cardNo) {
    // The card is past the fifteen the set page renders, but the set itself
    // resolved — so hand back its Collectr page. Finding the card from there is
    // one click, against hunting for the right set by hand.
    let setUrl = null, setLabel = null;
    try {
      const index = await collectrSetIndex(env);
      const hit = collectrSetName(index, setName, variant);
      if (hit) {
        setLabel = hit;
        setUrl = `${COLLECTR_SITE}/sets/category/${COLLECTR_POKEMON_CATEGORY}/x?groupId=${encodeURIComponent(index[hit])}&cardType=cards`;
      }
    } catch (e) {}
    return _jsonResp(200, { found: false, reason: 'not_in_collectr_set_page',
      set_url: setUrl, set_label: setLabel,
      note: 'Collectr only renders the first fifteen cards of a set; open the set and paste the product link.' }, ch);
  }

  // What the free set page told us, if it was the thing that resolved the card.
  // Costs nothing, so it is worth returning whether or not the priced call runs.
  const freeFacts = resolved ? {
    print:        resolved.subType || null,
    raw_usd:      resolved.rawPrice ?? null,
    raw_pct_30d:  resolved.pct30d ?? null,
    psa_grades:   collectrPsaGradesPresent(resolved.gradeIds),
    source:       'set_page',
  } : null;

  // meter=0 asks for only what the free page gives — no credit is spent.
  if (url.searchParams.get('meter') === '0') {
    return _jsonResp(200, freeFacts
      ? { found: true, product_id: productId, free: freeFacts, priced: false, credits_used: 0 }
      : { found: false, reason: 'no_free_data', note: 'The free set page did not resolve this card.' }, ch);
  }

  let searched = false;
  if (!productId) {
    if (!q) return _jsonResp(400, { error: 'Pass productId, url, or q= to search for.' }, ch);
    let hits;
    try {
      hits = await _collectrCall(env, '/search_products', { query: q, limit: '5' });
    } catch (e) {
      return _collectrErrResp(e, ch);
    }
    searched = true;
    const items = hits?.items || hits?.data?.items || [];
    if (!items.length) return _jsonResp(200, { found: false, query: q, credits_used: 1 }, ch);
    productId = String(items[0].product_id ?? items[0].productId ?? '');
    if (!productId) return _jsonResp(200, { found: false, query: q, credits_used: 1 }, ch);
    if (idKey && env.SYNC_KV) { try { await env.SYNC_KV.put(idKey, productId); } catch (e) {} }
  }

  const priceKey = `collectr:data:v2:${productId}`;   // v2: grade ids remapped, 8.5 added
  const refresh = url.searchParams.get('refresh') === '1';
  let cached = null;
  if (env.SYNC_KV && !searched) {
    try { cached = await env.SYNC_KV.get(priceKey); } catch (e) {}
    if (cached && !refresh) {
      return new Response(cached, { headers: {
        ...ch, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Cache': 'hit' } });
    }
  }

  let detail;
  try {
    detail = await _collectrCall(env, '/get_product_details', { product_id: productId });
  } catch (e) {
    // A refresh that cannot be paid for should leave what is already known
    // standing. Erroring here threw away a good cached body and blanked the
    // card's whole grade ladder over a spent allowance.
    if (cached && (e.status === 402 || e.status === 429)) {
      return new Response(cached, { headers: {
        ...ch, 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        'X-Cache': 'stale', 'X-Collectr-Refresh': e.status === 402 ? 'credits_exhausted' : 'rate_limited' } });
    }
    // No cache to fall back on, but the free page already answered the ungraded
    // price and which grades exist. Handing that back beats an error: it is the
    // difference between "PSA 3 was never graded for this card" and "we could
    // not afford to ask", which the card view has to tell apart.
    if (freeFacts && (e.status === 402 || e.status === 429)) {
      return _jsonResp(200, {
        found: true, product_id: productId, free: freeFacts, priced: false,
        priced_error: e.status === 402 ? 'credits_exhausted' : 'rate_limited',
        credits_used: 0,
      }, ch);
    }
    return _collectrErrResp(e, ch);
  }

  const parsed = parseCollectrResponse(detail);
  if (!parsed) return _jsonResp(502, { error: 'Collectr returned nothing usable for that product.' }, ch);

  // A trend per print, since that is the level the prices are quoted at.
  const trend = {};
  for (const print of Object.keys(parsed.prints)) {
    trend[print] = {
      raw_30d:   collectrTrend(parsed.price_history, 'raw',   30, print),
      raw_90d:   collectrTrend(parsed.price_history, 'raw',   90, print),
      psa10_30d: collectrTrend(parsed.price_history, 'psa10', 30, print),
      psa10_90d: collectrTrend(parsed.price_history, 'psa10', 90, print),
    };
  }
  // The trend above is computed from the whole history; the history itself is
  // then trimmed before it goes over the wire. Collectr returns a reading per
  // grade per print per day — 4,659 rows on Fossil Gengar — and the client was
  // holding all of it in localStorage, 441KB for one card, re-parsed on every
  // price lookup. Callers only ever draw the recent shape, so a year is kept.
  const trimmed = trimCollectrHistory(parsed.price_history);

  const out = {
    found: true, product_id: productId, ...parsed,
    price_history: trimmed,
    history_total: parsed.price_history.length,
    trend, credits_used: searched ? 3 : 2,
    free: freeFacts, priced: true,
  };
  const body = JSON.stringify(out);
  if (env.SYNC_KV) {
    try { await env.SYNC_KV.put(priceKey, body, { expirationTtl: COLLECTR_PRICE_TTL }); } catch (e) {}
  }
  return new Response(body, { headers: {
    ...ch, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Cache': 'miss' } });
}

// GET  /pop?cardId=   — returns cached pop data or fetches fresh and caches it
// PUT  /pop?cardId=   — stores caller-supplied pop data (body: JSON {pop:{...}})
async function handlePopQuery(request, env, url) {
  const ch = corsHeaders(request);
  const cardId = url.searchParams.get('cardId');
  if (!cardId) return new Response(JSON.stringify({ error: 'cardId required' }), { status: 400, headers: { ...ch, 'Content-Type': 'application/json' } });

  if (request.method === 'PUT') {
    try {
      const body = await request.json();
      if (!body || !body.pop) return new Response(JSON.stringify({ error: 'body must contain pop' }), { status: 400, headers: { ...ch, 'Content-Type': 'application/json' } });
      const entry = { pop: body.pop, ts: Date.now(), src: body.src || 'manual' };
      await _kvPutPop(env, cardId, entry);
      // Durable copy + a dated reading for the growth history. KV alone would
      // drop hand-entered PSA figures after its 7-day TTL.
      if (env.PRICES_DB) await _d1PutPopReading(env.PRICES_DB, cardId, body.pop, entry.src);
      return new Response(JSON.stringify({ ok: true }), { headers: { ...ch, 'Content-Type': 'application/json' } });
    } catch { return new Response(JSON.stringify({ error: 'invalid JSON' }), { status: 400, headers: { ...ch, 'Content-Type': 'application/json' } }); }
  }

  // GET — KV cache first, then the durable D1 reading, then any live source.
  let cached = await _kvGetPop(env, cardId);
  if (!cached && env.PRICES_DB) {
    const hist = await _d1GetPopHistory(env.PRICES_DB, cardId, 1);
    if (hist.length && hist[0].pop) {
      cached = { pop: hist[0].pop, ts: hist[0].ts, src: hist[0].src };
      await _kvPutPop(env, cardId, cached); // repopulate the cache
    }
  }
  if (!cached) {
    const live = await _fetchPikawizPop(cardId);
    if (live) {
      cached = { pop: live, ts: Date.now() };
      await _kvPutPop(env, cardId, cached);
      if (env.PRICES_DB) await _d1PutPopReading(env.PRICES_DB, cardId, live, 'auto');
    }
  }
  if (!cached) return new Response(JSON.stringify({ pop: null, ts: 0 }), { headers: { ...ch, 'Content-Type': 'application/json' } });
  return new Response(JSON.stringify(cached), { headers: { ...ch, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } });
}

// GET  /sales?cardId=  — returns cached sales data or fetches fresh and caches it
// PUT  /sales?cardId=  — stores caller-supplied sales data
async function handleSalesQuery(request, env, url) {
  const ch = corsHeaders(request);
  const cardId = url.searchParams.get('cardId');
  if (!cardId) return new Response(JSON.stringify({ error: 'cardId required' }), { status: 400, headers: { ...ch, 'Content-Type': 'application/json' } });

  if (request.method === 'PUT') {
    try {
      const body = await request.json();
      if (!body || !body.sales) return new Response(JSON.stringify({ error: 'body must contain sales' }), { status: 400, headers: { ...ch, 'Content-Type': 'application/json' } });
      await _kvPutSales(env, cardId, { sales: body.sales, ts: Date.now() });
      return new Response(JSON.stringify({ ok: true }), { headers: { ...ch, 'Content-Type': 'application/json' } });
    } catch { return new Response(JSON.stringify({ error: 'invalid JSON' }), { status: 400, headers: { ...ch, 'Content-Type': 'application/json' } }); }
  }

  let cached = await _kvGetSales(env, cardId);
  if (!cached) {
    const live = await _fetchCardLadderSales(cardId);
    if (live) {
      cached = { sales: live, ts: Date.now() };
      await _kvPutSales(env, cardId, cached);
    }
  }
  if (!cached) return new Response(JSON.stringify({ sales: null, ts: 0 }), { headers: { ...ch, 'Content-Type': 'application/json' } });
  return new Response(JSON.stringify(cached), { headers: { ...ch, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=1800' } });
}

async function handleCronRefresh(env) {
  if (!env.SYNC_KV) return;
  let listed;
  try { listed = await env.SYNC_KV.list({ prefix: 'sync:' }); } catch { return; }
  for (const { name: kvKey } of (listed.keys || [])) {
    const pairCode = kvKey.slice('sync:'.length);
    if (!PAIR_CODE_REGEX.test(pairCode)) continue;
    let snap;
    try {
      const raw = await env.SYNC_KV.get(kvKey);
      if (!raw) continue;
      snap = JSON.parse(raw);
    } catch { continue; }
    const allCards = [
      ..._warmSnapKey(snap, 'pkm-portfolio'),
      ..._warmSnapKey(snap, 'pkm-wishlist'),
      ..._warmSnapKey(snap, 'pkm-watchlist-v1'),
    ];
    const cardMap = new Map();
    for (const card of allCards) {
      const id = card.i || card.id || card.cardId;
      if (id && !cardMap.has(id)) cardMap.set(id, card);
    }
    const cards = [...cardMap.entries()].slice(0, PC_WARM_MAX_PER_USER);
    if (!cards.length) continue;
    const priceMap = {};
    let ci = 0;
    await Promise.all(Array.from({ length: Math.min(PC_WARM_CONCURRENCY, cards.length) }, async () => {
      while (ci < cards.length) {
        const [cardId, card] = cards[ci++];
        try {
          const price = await _warmFetchPCCard(card);
          if (price && price.pcUngraded > 0) priceMap[cardId] = price;
        } catch {}
      }
    }));
    if (Object.keys(priceMap).length > 0) {
      await env.SYNC_KV.put(
        `price-warm:${pairCode}`,
        JSON.stringify({ ts: Date.now(), prices: priceMap }),
        { expirationTtl: PC_WARM_KV_TTL },
      );
      // Also persist to D1 so /prices can serve them instantly to all users
      if (env.PRICES_DB) await _d1UpsertPrices(env.PRICES_DB, priceMap);
    }

    // Take a dated population reading for each of this user's cards that has
    // pop data. _d1PutPopReading keeps one row per card per day, so a daily
    // cron builds a weekly-resolution growth curve without duplicate rows.
    // Nothing is fetched here — it records what's already known, which is why
    // it stays well inside limits.
    if (env.PRICES_DB) {
      for (const [cardId] of cards) {
        try {
          const p = await _kvGetPop(env, cardId);
          if (p && p.pop) await _d1PutPopReading(env.PRICES_DB, cardId, p.pop, p.src || 'snapshot');
        } catch (e) {}
      }
    }
  }
  // Also refresh market intelligence from YouTube channels (all card eras)
  try { await refreshMarketIntel(env); } catch {}
  // Refresh stale D1 entries so the next day's prices are ready at 6AM
  if (env.PRICES_DB) try { await _d1CronRefreshStale(env.PRICES_DB); } catch {}
  // Refresh population data for unique cards across all synced collections
  // Pikawiz fetcher is a stub — runs silently until implemented
  try {
    const allCardIds = new Set();
    for (const { name: kvKey } of (listed?.keys || [])) {
      const pairCode = kvKey.slice('sync:'.length);
      if (!PAIR_CODE_REGEX.test(pairCode)) continue;
      const raw = await env.SYNC_KV.get(kvKey).catch(() => null);
      if (!raw) continue;
      let snap; try { snap = JSON.parse(raw); } catch { continue; }
      for (const key of ['pkm-portfolio', 'pkm-wishlist', 'pkm-watchlist-v1']) {
        for (const card of _warmSnapKey(snap, key)) {
          const id = card.i || card.id || card.cardId;
          if (id) allCardIds.add(id);
        }
      }
    }
    for (const cardId of allCardIds) {
      const existing = await _kvGetPop(env, cardId).catch(() => null);
      if (existing && (Date.now() - existing.ts) < POP_KV_TTL * 1000 * 0.8) continue; // not stale yet
      const fresh = await _fetchPikawizPop(cardId).catch(() => null);
      if (fresh) await _kvPutPop(env, cardId, { pop: fresh, ts: Date.now() }).catch(() => {});
    }
  } catch {}
}

// Refresh the oldest stale entries in D1, capped to keep within Worker time limits.
// Uses the stored pc_name + pc_console to re-query PriceCharting directly —
// no need for the original card metadata since we already know the exact PC product.
const D1_CRON_BATCH = 1000; // cards refreshed per scheduled run
const D1_CRON_CONC  = 10;

async function _d1CronRefreshStale(db) {
  const cutoff = Date.now() - D1_FRESH_MS;
  let rows;
  try {
    const { results } = await db.prepare(
      `SELECT card_id, pc_name, pc_console FROM prices
       WHERE updated_at < ? AND pc_name != ''
       ORDER BY updated_at ASC LIMIT ?`
    ).bind(cutoff, D1_CRON_BATCH).all();
    rows = results;
  } catch { return; }
  if (!rows?.length) return;

  const fresh = {};
  let ci = 0;
  await Promise.all(Array.from({ length: Math.min(D1_CRON_CONC, rows.length) }, async () => {
    while (ci < rows.length) {
      const row = rows[ci++];
      if (!row.pc_name) continue;
      try {
        // Search PC for the exact product we already matched — pc_name is the canonical name.
        const q = `${row.pc_name} ${row.pc_console}`.trim();
        const pcUrl = `https://www.pricecharting.com/search-products?type=prices&q=${encodeURIComponent(q)}&format=json`;
        const resp = await fetch(pcUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PokemonPricePredictor/1.0)', Accept: 'application/json' },
        });
        if (!resp.ok) continue;
        const data = await resp.json();
        const products = data.products || [];
        // Pick the product whose name and console match exactly.
        const match = products.find(p =>
          (p.productName || '') === row.pc_name && (p.consoleName || '') === row.pc_console
        ) || products[0];
        if (!match) continue;
        const price = _warmParsePC(match.price1);
        if (!price) continue;
        fresh[row.card_id] = {
          pcUngraded: price,
          pcPsa10:    _warmParsePC(match.price2),
          pcGrade9:   _warmParsePC(match.price3),
          market:     price,
          mid:        price,
          pcName:     match.productName || row.pc_name,
          pcConsole:  match.consoleName || row.pc_console,
          pcId:       match.id || '',
          source:     'pricecharting',
          _ts:        Date.now(),
        };
      } catch {}
    }
  }));
  if (Object.keys(fresh).length) await _d1UpsertPrices(db, fresh);
}

// ── D1 price database ────────────────────────────────────────────────────────
// prices table: card_id PK, numeric price columns, updated_at epoch ms.
// Prices older than D1_FRESH_MS are treated as stale and re-fetched inline.

const D1_FRESH_MS           = 23 * 3600 * 1000; // fresh window: 23 h
const PRICES_BATCH_MAX      = 100;               // max IDs per /prices request
const PRICES_FETCH_CONC     = 8;                 // PriceCharting concurrency for misses

async function _d1FetchPrices(db, ids) {
  if (!db || !ids.length) return {};
  const ph = ids.map(() => '?').join(',');
  try {
    const { results } = await db.prepare(
      `SELECT card_id,pc_ungraded,pc_psa10,pc_psa9,pc_psa8,pc_psa7,pc_psa6,pc_psa5,
              pc_name,pc_console,pc_id,market,mid,updated_at
         FROM prices WHERE card_id IN (${ph})`
    ).bind(...ids).all();
    const map = {};
    for (const r of results) map[r.card_id] = r;
    return map;
  } catch { return {}; }
}

async function _d1UpsertPrices(db, priceMap) {
  if (!db) return;
  const entries = Object.entries(priceMap);
  if (!entries.length) return;
  const stmts = entries.map(([id, p]) =>
    db.prepare(
      `INSERT INTO prices (card_id,pc_ungraded,pc_psa10,pc_psa9,pc_psa8,pc_psa7,pc_psa6,pc_psa5,
                           pc_name,pc_console,pc_id,market,mid,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(card_id) DO UPDATE SET
         pc_ungraded=excluded.pc_ungraded, pc_psa10=excluded.pc_psa10,
         pc_psa9=excluded.pc_psa9, pc_psa8=excluded.pc_psa8, pc_psa7=excluded.pc_psa7,
         pc_psa6=excluded.pc_psa6, pc_psa5=excluded.pc_psa5,
         pc_name=excluded.pc_name, pc_console=excluded.pc_console, pc_id=excluded.pc_id,
         market=excluded.market, mid=excluded.mid, updated_at=excluded.updated_at`
    ).bind(
      id,
      p.pcUngraded||0, p.pcPsa10||0, p.pcPsa9||p.pcGrade9||0,
      p.pcPsa8||0, p.pcPsa7||0, p.pcPsa6||0, p.pcPsa5||0,
      p.pcName||'', p.pcConsole||'', p.pcId||'',
      p.market||p.pcUngraded||0, p.mid||p.pcUngraded||0,
      p._ts||Date.now()
    )
  );
  for (let i = 0; i < stmts.length; i += 100) {
    try { await db.batch(stmts.slice(i, i + 100)); } catch (e) { console.error('D1 batch error:', e?.message || e); }
  }
}

function _d1RowToPrice(r) {
  if (!r) return null;
  return {
    pcUngraded: r.pc_ungraded||0, pcPsa10: r.pc_psa10||0,
    pcPsa9:     r.pc_psa9||0,     pcPsa8:  r.pc_psa8||0,
    pcPsa7:     r.pc_psa7||0,     pcPsa6:  r.pc_psa6||0,
    pcPsa5:     r.pc_psa5||0,
    pcName:     r.pc_name||'',    pcConsole: r.pc_console||'',
    pcId:       r.pc_id||'',
    market:     r.market||0,      mid:     r.mid||0,
    _ts:        r.updated_at||0,  _src:    'd1',
  };
}

// POST /prices  body: { ids:[...], cards:{ id:{n,s,cn,lang} } }
// GET  /prices?ids=id1,id2,...  (D1 read-only, no PC fallback)
// Returns { id: priceData|null, ... }
// GET /vintage-raw: near mint prices of every WOTC-era holo, for the graph on
// Ideas and the rankings on the card page. TCGplayer's daily market price by way
// of tcgcsv.com, which is free but sends no CORS header, so the page cannot ask
// it directly. Read when somebody looks and the last reading is three days old,
// with one kept a month for a year so the app can work out what has moved.
//   { readings: [{ d: '2026-12-21', p: { '<product>|<print>': dollars } }] }   print: 0 unlimited, 1 first edition, 2 shadowless
const VINTAGE_GROUPS = [604, 1663, 635, 630, 605, 1373, 1441, 1440, 1396, 1434, 1389, 1444, 1374];
const VINTAGE_RAW_KEY = 'vintage-raw:v1', VINTAGE_RAW_DAYS = 3, VINTAGE_RAW_KEEP = 14;
const VINTAGE_RAW_V = 2;   // 2: prices nobody can buy at are left out. The page ignores older readings.
async function handleVintageRaw(request, env, now = Date.now()) {
  const ch = { ...corsHeaders(request), 'Cache-Control': 'no-store' };
  const kept = (env.SYNC_KV && await env.SYNC_KV.get(VINTAGE_RAW_KEY, 'json').catch(() => null)) || [];
  const last = kept[kept.length - 1];
  if (last && last.v === VINTAGE_RAW_V && now - Date.parse(last.d) < VINTAGE_RAW_DAYS * 86400000) return _jsonResp(200, { readings: kept }, ch);
  const p = {};
  const got = await Promise.all(VINTAGE_GROUPS.map(async g => {
    try {
      const r = await fetch(`https://tcgcsv.com/tcgplayer/3/${g}/prices`, { headers: { 'User-Agent': 'price-predictor/1.0' }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) return false;
      for (const x of (await r.json()).results || []) {
        if (!(x.marketPrice >= 10) || !/Holofoil/.test(x.subTypeName) || /Reverse/.test(x.subTypeName)) continue;
        if (!Pickups.buyable(x.marketPrice, x.lowPrice)) continue;
        p[`${x.productId}|${/1st/.test(x.subTypeName) ? 1 : g === 1663 ? 2 : 0}`] = x.marketPrice;
      }
      return true;
    } catch { return false; }
  }));
  // Half a reading would make the missing sets look unpriced.
  if (!got.every(Boolean)) return _jsonResp(kept.length ? 200 : 502, kept.length ? { readings: kept } : { error: 'tcgcsv.com did not answer for every set.' }, ch);
  const d = new Date(now).toISOString().slice(0, 10), same = last && last.d.slice(0, 7) === d.slice(0, 7);
  const readings = [...(same ? kept.slice(0, -1) : kept), { d, p, v: VINTAGE_RAW_V }].slice(-VINTAGE_RAW_KEEP);
  if (env.SYNC_KV) await env.SYNC_KV.put(VINTAGE_RAW_KEY, JSON.stringify(readings)).catch(() => {});
  return _jsonResp(200, { readings }, ch);
}

async function handlePricesBatch(request, env, url) {
  const ch = corsHeaders(request);
  if (!env.PRICES_DB) return _jsonResp(503, { error: 'Price DB not configured.' }, ch);

  let ids = [], cardMeta = {};
  if (request.method === 'POST') {
    let body; try { body = await request.json(); } catch { return _jsonResp(400, { error: 'Invalid JSON.' }, ch); }
    ids      = (body.ids || []).slice(0, PRICES_BATCH_MAX);
    cardMeta = body.cards || {};
  } else {
    ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, PRICES_BATCH_MAX);
  }
  if (!ids.length) return _jsonResp(400, { error: 'No ids provided.' }, ch);

  const cutoff  = Date.now() - D1_FRESH_MS;
  const d1Rows  = await _d1FetchPrices(env.PRICES_DB, ids);
  const result  = {};
  const misses  = []; // stale or missing, and we have metadata to re-fetch

  for (const id of ids) {
    const row = d1Rows[id];
    if (row && (row.updated_at||0) > cutoff) {
      result[id] = _d1RowToPrice(row);
    } else {
      result[id] = row ? _d1RowToPrice(row) : null; // return stale if we have it
      if (cardMeta[id]) misses.push(id);
    }
  }

  // Fetch misses from PriceCharting inline, store back to D1
  if (misses.length) {
    const fresh = {};
    let ci = 0;
    await Promise.all(Array.from({ length: Math.min(PRICES_FETCH_CONC, misses.length) }, async () => {
      while (ci < misses.length) {
        const id = misses[ci++];
        const m  = cardMeta[id];
        if (!m) continue;
        try {
          const p = await _warmFetchPCCard({ i: id, n: m.n, s: m.s, cn: m.cn, lang: m.lang });
          if (p) { result[id] = { ...p, _src: 'pc' }; fresh[id] = p; }
        } catch {}
      }
    }));
    if (Object.keys(fresh).length) {
      await _d1UpsertPrices(env.PRICES_DB, fresh);
    }
  }

  return _jsonResp(200, result, ch);
}

// GET /price-warm?key=<pairCode> — returns the pre-warmed price map for this user.
async function handlePriceWarm(request, env, url) {
  const ch = corsHeaders(request);
  if (!env.SYNC_KV) return _jsonResp(503, { error: 'Not configured' }, ch);
  const key = (url.searchParams.get('key') || '').trim();
  if (!PAIR_CODE_REGEX.test(key)) return _jsonResp(400, { error: 'Invalid key' }, ch);
  const raw = await env.SYNC_KV.get(`price-warm:${key}`);
  if (!raw) return _jsonResp(200, { prices: {}, ts: 0 }, ch);
  return new Response(raw, { headers: { ...ch, 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' } });
}

// =============================================================
// Pickup alerts
// =============================================================
//
// Every quarter of an hour: read the newest PSA slabs on eBay UK, keep the ones
// that are a card the owner is after, and push the few that are really cheap.
// The judging is pickups.js, the same file the site uses.
//
// KV:  alerts:index            who has alerts on
//      alerts:cfg:<account>    settings, phones and the cards to look for, sent by the site
//      alerts:state:<account>  listings already seen, what was found, the last check
//      slab:v1:<item id>       what the label in a listing's photo says
//
// Everything that costs money is counted by the day and stops at a cap:
// labels (Anthropic, about a penny each), fresh prices (Collectr, two credits).
const PICK = globalThis.Pickups;
const ALERT_USERS_MAX = 5, ALERT_HUNTS_MAX = 260, ALERT_BODY_MAX = 400000, ALERT_SEEN_MAX = 1500, ALERT_FINDS_MAX = 40;
const ALERT_CAPS = { push: 6, rate: 4, label: 60, labelAlert: 12, test: 20 };
const ALERT_HOLD_MS = 10 * 3600000;                 // a find made overnight is still worth telling at 07:00
const PICKUP_QUERIES = ['psa pokemon (jungle,fossil,rocket,"base set",gym)', 'psa pokemon (neo,expedition,aquapolis,skyridge,legendary)'];

async function _kvJson(env, key, fallback) {
  try { const raw = await env.SYNC_KV.get(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
}
const _kvPut = (env, key, value, ttl) => env.SYNC_KV.put(key, JSON.stringify(value), ttl ? { expirationTtl: ttl } : undefined);

// True, and counted, while today's allowance for `what` lasts.
async function _spend(env, what, now = Date.now()) {
  const key = `alerts:count:${what}:${new Date(now).toISOString().slice(0, 10)}`;
  const n = (await _kvJson(env, key, 0)) || 0;
  if (n >= ALERT_CAPS[what]) return false;
  await _kvPut(env, key, n + 1, 3 * 86400);
  return true;
}
const _pushReady = env => !!(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);

function _cleanHunts(list) {
  const num = v => (Number.isFinite(+v) ? +v : 0), str = (v, n) => String(v ?? '').slice(0, n), out = [];
  for (const h of (Array.isArray(list) ? list : []).slice(0, ALERT_HUNTS_MAX)) {
    if (!h || !h.i || !h.n || !h.cn) continue;
    const p = {};
    for (const k of Object.keys(h.p || {}).slice(0, 40)) {
      if (/^psa(10|[1-9])\|(unlimited|1sted|shadowless)$/.test(k) && Array.isArray(h.p[k])) p[k] = h.p[k].slice(0, 3).map(num);
    }
    const o = { i: str(h.i, 60), n: str(h.n, 80), s: str(h.s, 80), cn: str(h.cn, 12), ct: num(h.ct), y: num(h.y), lang: str(h.lang || 'EN', 4), a: h.a ? 1 : 0, p };
    if (h.w) o.w = 1;
    if (num(h.c) > 0) o.c = Math.round(num(h.c));
    if (num(h.e) > 0) o.e = Math.round(num(h.e));
    if (Array.isArray(h.t) && num(h.t[2]) > 0) o.t = [str(h.t[0], 6), str(h.t[1], 12), num(h.t[2])];
    out.push(o);
  }
  return out;
}

// GET, PUT and DELETE /alerts
async function handleAlerts(request, env, url) {
  const ch = { ...corsHeaders(request), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (!env.SYNC_KV) return _jsonResp(503, { error: 'Not configured' }, ch);
  const auth = await resolveMcpAuth(request, env);
  if (auth.error) return _jsonResp(401, { error: auth.error }, ch);
  const who = auth.kvKey, cfgKey = `alerts:cfg:${who}`, stateKey = `alerts:state:${who}`;
  const index = await _kvJson(env, 'alerts:index', []);

  if (url.pathname === '/alerts/test') {
    if (request.method !== 'POST') return _jsonResp(405, { error: 'POST only' }, ch);
    const cfg = await _kvJson(env, cfgKey, null);
    if (!_pushReady(env)) return _jsonResp(200, { sent: false, reason: 'the Apple push key is not set up' }, ch);
    if (!cfg || !(cfg.devices || []).length) return _jsonResp(200, { sent: false, reason: 'no phone is registered' }, ch);
    if (!(await _spend(env, 'test'))) return _jsonResp(200, { sent: false, reason: 'too many tests today' }, ch);
    const res = await _pushAll(env, cfgKey, cfg, { title: 'Alerts are working', body: 'This is what a pickup will look like. Tap one to see the odds at that price.' });
    return _jsonResp(200, res.sent ? { sent: true } : { sent: false, reason: res.reason || 'Apple refused it', key: env.APNS_KEY_ID.trim() }, ch);
  }

  if (request.method === 'DELETE') {
    await Promise.all([env.SYNC_KV.delete(cfgKey), env.SYNC_KV.delete(stateKey)]);
    if (index.includes(who)) await _kvPut(env, 'alerts:index', index.filter(k => k !== who));
    return _jsonResp(200, { on: false }, ch);
  }

  let cfg = await _kvJson(env, cfgKey, null);
  if (request.method === 'PUT') {
    const raw = await request.text();
    if (raw.length > ALERT_BODY_MAX) return _jsonResp(413, { error: 'Too many cards.' }, ch);
    let b; try { b = JSON.parse(raw); } catch { return _jsonResp(400, { error: 'Invalid JSON.' }, ch); }
    if (!index.includes(who)) {
      if (index.length >= ALERT_USERS_MAX) return _jsonResp(409, { error: 'Alerts are full.' }, ch);
      await _kvPut(env, 'alerts:index', [...index, who]);
    }
    const devices = ((cfg && cfg.devices) || []).filter(d => d && d.token);
    const d = b.device;
    if (d && /^[0-9a-f]{64,200}$/i.test(d.token || '')) {
      const at = devices.findIndex(x => x.token === d.token);
      if (at >= 0) devices.splice(at, 1);
      devices.unshift({ token: d.token, env: d.env === 'sandbox' ? 'sandbox' : 'production' });
    }
    cfg = { on: true, scope: b.scope === 'watch' ? 'watch' : 'vintage', off: Math.min(0.5, Math.max(0.1, +b.off || 0.2)),
      fx: +b.fx > 0.3 && +b.fx < 2 ? +b.fx : 0.79, hunts: _cleanHunts(b.hunts), devices: devices.slice(0, 4), ts: Date.now() };
    await _kvPut(env, cfgKey, cfg);
  } else if (request.method !== 'GET') return _jsonResp(405, { error: 'GET, PUT or DELETE' }, ch);

  const st = await _kvJson(env, stateKey, {});
  return _jsonResp(200, { on: !!(cfg && cfg.on), push: _pushReady(env), labels: !!env.ANTHROPIC_API_KEY,
    phones: cfg ? cfg.devices.length : 0, cards: cfg ? cfg.hunts.length : 0, last: st.last || null, finds: st.finds || [] }, ch);
}

// PSA slabs on eBay UK. The graded filter and the category are dropped if eBay
// objects to them, since the titles are checked anyway.
async function _ebaySlabs(env, q, { sort = 'newlyListed', limit = 200 } = {}) {
  const token = await getEbayToken(env);
  const ask = async strict => {
    const url = new URL(EBAY_BROWSE_URL);
    url.searchParams.set('q', q);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('sort', sort);
    if (strict) url.searchParams.set('category_ids', '183454');
    url.searchParams.set('filter', ['buyingOptions:{FIXED_PRICE}', 'price:[15..9000]', 'priceCurrency:GBP', 'itemLocationCountry:GB', ...(strict ? ['conditionIds:{2750}'] : [])].join(','));
    return fetch(url.toString(), { headers: { Authorization: `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_GB', Accept: 'application/json' } });
  };
  let res = await ask(true);
  if (res.status === 400) res = await ask(false);
  if (!res.ok) throw new Error(`eBay ${res.status}`);
  return ((await res.json()).itemSummaries || []).map(it => ({
    id: it.legacyItemId || (String(it.itemWebUrl || '').match(/\/itm\/(\d+)/) || [])[1] || '',
    title: it.title || '', price: parseFloat(it.price?.value || '0'), currency: it.price?.currency || 'GBP',
  })).filter(x => x.id && x.price > 0 && x.currency === 'GBP');
}

// The going rate now, from Collectr. A price it already has today is free.
async function _freshRate(env, h, key, print, fx) {
  if (!env.COLLECTR_TOKEN) return null;
  const u = new URL('https://worker/collectr');
  u.searchParams.set('cardId', h.i); u.searchParams.set('set', h.s); u.searchParams.set('number', h.cn); u.searchParams.set('variant', print);
  // The phone sends the exact product numbers (`e` is Base Set's early prints).
  const own = (print !== 'unlimited' && h.e) || h.c;
  const pid = own ? String(own) : await env.SYNC_KV.get(`collectr:pid:v2:${h.i}`).catch(() => null);
  if (own) u.searchParams.set('productId', pid);
  const have = pid && await env.SYNC_KV.get(`collectr:data:v2:${pid}`).catch(() => null);
  if (!have && !(await _spend(env, 'rate'))) return null;
  try {
    const d = await (await handleCollectr(new Request(u), env, u)).json();
    return d && d.found && d.priced !== false ? PICK.rateFrom(d, print, key, fx) : null;
  } catch { return null; }
}

const SLAB_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['readable', 'grader', 'grade', 'number', 'name', 'language', 'first_edition', 'shadowless'],
  properties: {
    readable: { type: 'boolean', description: 'Whether the printed label can be read well enough to be sure of the other answers' },
    grader: { type: 'string', enum: ['PSA', 'ACE', 'CGC', 'BGS', 'SGC', 'TAG', 'OTHER', ''], description: 'The company named on the label, or empty if there is no graded slab in the photo' },
    grade: { type: 'string', description: 'The number only, such as 9 or 8.5' },
    number: { type: 'string', description: 'The card number as printed on the label, without the # sign' },
    name: { type: 'string', description: 'The card name line of the label' },
    language: { type: 'string', description: 'Japanese if the label says Japanese, JPN or JP; any other language it names; otherwise English' },
    first_edition: { type: 'boolean', description: 'True only if the label itself says 1ST EDITION' },
    shadowless: { type: 'boolean', description: 'True only if the label itself says SHADOWLESS' },
  },
};

// What the label in the photo says. Null when it cannot be read or afforded.
async function _readSlab(env, id, image, cap) {
  const key = `slab:v1:${id}`, known = await _kvJson(env, key, null);
  if (known) return known;
  if (!env.ANTHROPIC_API_KEY || !/^https:\/\/i\.ebayimg\.com\//.test(image || '')) return null;
  if (!(await _spend(env, 'label')) || (cap && !(await _spend(env, cap)))) return null;
  const big = image.replace(/s-l\d+(\.\w+)$/, 's-l1600$1');
  const ask = source => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
    body: JSON.stringify({
      model: 'claude-opus-5-6', max_tokens: 2000, fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SLAB_SCHEMA } },
      messages: [{ role: 'user', content: [
        { type: 'image', source },
        { type: 'text', text: 'This is the main photo of an online listing for a graded Pokémon card. Read the grading company’s printed label at the top of the slab and report what it says. Go by the label alone: sellers often put the wrong set, print or grade in the title, and finding that out is the point. If the label is blurred, cut off or missing, set readable to false.' },
      ] }],
    }),
  });
  try {
    let r = await ask({ type: 'url', url: big });
    if (r.status === 400) {                         // the photo host may refuse; send the picture itself
      const img = await fetch(big), type = (img.headers.get('content-type') || 'image/jpeg').split(';')[0];
      if (!img.ok) return null;
      r = await ask({ type: 'base64', media_type: type, data: Buffer.from(await img.arrayBuffer()).toString('base64') });
    }
    const d = r.ok ? await r.json() : null;
    if (!d || d.stop_reason !== 'end_turn') return null;
    const label = JSON.parse(d.content.filter(b => b.type === 'text').pop().text);
    await _kvPut(env, key, label, 60 * 86400);
    return label;
  } catch { return null; }
}

const _listingFacts = async (env, id) => {
  const u = new URL('https://worker/ebay-item'); u.searchParams.set('url', `https://www.ebay.co.uk/itm/${id}`);
  try { return await (await handleEbayItem(new Request(u), env, u)).json(); } catch { return null; }
};

// GET /slab-check?url=<ebay listing>  signed in, because it costs money
async function handleSlabCheck(request, env, url) {
  const ch = { ...corsHeaders(request), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const auth = await resolveMcpAuth(request, env);
  if (auth.error) return _jsonResp(401, { error: auth.error }, ch);
  const id = (String(url.searchParams.get('url') || '').match(/\/itm\/(?:[^/]*\/)?(\d{9,14})/) || [])[1];
  if (!id) return _jsonResp(400, { error: 'Pass url= with an eBay listing.' }, ch);
  let label = await _kvJson(env, `slab:v1:${id}`, null);
  if (!label) { const d = await _listingFacts(env, id); label = d && d.image ? await _readSlab(env, id, d.image) : null; }
  return _jsonResp(200, { label }, ch);
}

const _londonHour = now => +new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' }).format(now);
const _pounds = v => '£' + Math.round(v).toLocaleString('en-GB');

async function handleAlertScan(env, now = Date.now()) {
  if (!env.SYNC_KV || !env.EBAY_CLIENT_ID) return;
  const index = await _kvJson(env, 'alerts:index', []);
  if (!index.length) return;
  const fresh = new Map(), errors = [];
  for (const q of PICKUP_QUERIES) {
    try { for (const l of await _ebaySlabs(env, q)) fresh.set(l.id, l); } catch (e) { errors.push(e.message); }
  }
  for (const who of index.slice(0, ALERT_USERS_MAX)) {
    try { await _scanFor(env, who, [...fresh.values()], errors, now); } catch (e) { console.log('alert scan', e.message); }
  }
}

async function _scanFor(env, who, newest, errors, now) {
  const cfgKey = `alerts:cfg:${who}`, stateKey = `alerts:state:${who}`;
  const [cfg, st] = await Promise.all([_kvJson(env, cfgKey, null), _kvJson(env, stateKey, {})]);
  if (!cfg || !cfg.on || !cfg.hunts.length) return;
  const seen = new Set(st.seen || []), finds = st.finds || [], want = cfg.off || PICK.RULES.off;

  // Three watched cards a run in full: that is what catches a price being cut.
  const watched = cfg.hunts.filter(h => h.w), listings = new Map(newest.map(l => [l.id, l]));
  let turn = st.turn || 0;
  for (let k = 0; k < Math.min(3, watched.length); k++) {
    const h = watched[turn++ % watched.length];
    try { for (const l of await _ebaySlabs(env, `${h.n.replace(/[^\p{L}\p{N} -]/gu, ' ')} ${h.cn} ${h.ct || ''} PSA`.replace(/\s+/g, ' ').slice(0, 95), { sort: 'price', limit: 50 })) listings.set(l.id, l); }
    catch (e) { errors.push(e.message); }
  }

  // By card number first, so each title is only read against the few cards it could be.
  const byNo = new Map();
  for (const h of cfg.hunts) { const n = parseInt(h.cn, 10); if (!byNo.has(n)) byNo.set(n, []); byNo.get(n).push(h); }
  const hits = [], asks = new Map();
  let fresh = 0;
  for (const l of listings.values()) {
    const mark = `${l.id}:${Math.round(l.price)}`, isNew = !seen.has(mark);
    if (isNew) { seen.add(mark); fresh++; }
    const nums = new Set([...l.title.matchAll(/\d{1,3}/g)].map(m => +m[0]));
    for (const n of nums) for (const h of byNo.get(n) || []) {
      const hit = PICK.identify(h, l.title);
      if (!hit.ok) continue;
      const k = `${h.i}|${hit.g}|${hit.print}`;
      if (!asks.has(k)) asks.set(k, []);
      asks.get(k).push(l.price);
      if (isNew) hits.push({ h, l, g: hit.g, print: hit.print, k });
    }
  }

  // Cheap against the price the phone sent, or at the owner's own target.
  const cands = [];
  for (const x of hits) {
    const key = 'psa' + x.g, own = x.h.p[`${key}|${x.print}`], plain = x.h.p[`${key}|unlimited`], pay = PICK.landed({ price: x.l.price, country: 'GB' });
    const rough = own ? own[0] : plain ? plain[0] : 0, target = x.h.t && x.h.t[0] === key && x.h.t[1] === x.print ? x.h.t[2] : 0;
    if (!(target && pay <= target) && !(rough && pay <= rough * (1 - want) * 1.1)) continue;
    const rest = asks.get(x.k).filter(p => p !== x.l.price).sort((a, b) => a - b);
    cands.push({ ...x, key, pay, target, own, plain: plain ? plain[0] : 0, nextAsk: rest[0] || 0, rough: rough ? 1 - pay / rough : 0 });
  }
  cands.sort((a, b) => b.rough - a.rough);
  for (const c of cands.slice(0, 4)) {
    const f = await _judge(env, c, cfg, want, now).catch(() => null);
    if (f) finds.unshift(f);
  }

  const hour = _londonHour(now), day = new Date(now).toISOString().slice(0, 10);
  if (hour >= 7 && hour < 23 && _pushReady(env) && cfg.devices.length) {
    for (const f of finds.filter(x => x.tell && !x.told && now - x.ts < ALERT_HOLD_MS).sort((a, b) => (b.off || 0) - (a.off || 0)).slice(0, 3)) {
      if (!(await _spend(env, 'push', now))) break;
      const res = await _pushAll(env, cfgKey, cfg, _alertText(f), f);
      if (res.sent) f.told = day; else { errors.push('push: ' + res.reason); break; }
    }
  }
  await _kvPut(env, stateKey, { seen: [...seen].slice(-ALERT_SEEN_MAX), finds: finds.slice(0, ALERT_FINDS_MAX), turn: watched.length ? turn % watched.length : 0,
    last: { ts: now, new: fresh, matched: hits.length, cheap: cands.length, errors: errors.slice(0, 3) } });
}

// One listing that looks cheap: the real price, the seller, then the label.
async function _judge(env, c, cfg, want, now) {
  const { h, l, g, key, print } = c;
  const d = await _listingFacts(env, l.id);
  if (d && d.price > 0 && d.currency === 'GBP') c.pay = PICK.landed({ price: +d.price, shipping: d.shipping != null ? +d.shipping : null, country: 'GB' });
  const own = c.own ? { sold: c.own[0], soldTs: c.own[1] * 1000, moves: c.own[2] < 0 ? null : c.own[2] } : {};
  const ref = { ...((await _freshRate(env, h, key, print, cfg.fx)) || own), unlimited: print === 'unlimited' ? 0 : c.plain };
  const at = { pay: c.pay, print, nextAsk: c.nextAsk, sellerPct: d && d.seller_feedback_pct != null ? +d.seller_feedback_pct : null, sellerScore: d && d.seller_feedback_score != null ? +d.seller_feedback_score : null };
  const seller = (at.sellerPct == null || at.sellerPct >= PICK.RULES.minPct) && (at.sellerScore == null || at.sellerScore >= PICK.RULES.minScore);
  let v = PICK.assess(at, ref, { now, off: want });
  const atTarget = c.target > 0 && c.pay <= c.target && seller;
  if (v.unread || atTarget) {
    const label = await _readSlab(env, l.id, d && d.image, 'labelAlert');
    at.label = PICK.labelCheck(h, g, print, label);
    v = PICK.assess(at, ref, { now, off: want });
  }
  if (v.wrong) return null;
  const deal = v.level === 'alert' || v.unread;
  if (!deal && !atTarget && v.level !== 'check') return null;
  const b = v.line > 0 && !v.guess ? PICK.confidence({ key, market: v.line, pay: c.pay, cheap: h.a ? ref.cheap : null, fame: h.f, minSd: h.a ? 0 : 0.4, thin: ref.moves != null && ref.moves <= PICK.RULES.thin, untested: !h.a }) : null;
  return { id: l.id, card: h.i, n: h.n, g, key, print, pay: +c.pay.toFixed(2), line: Math.round(v.line), off: v.off, level: atTarget && v.level !== 'alert' ? 'good' : v.level, guess: v.guess || undefined,
    why: v.why, label: at.label || undefined, pct: at.sellerPct, score: at.sellerScore, seller: (d && d.seller) || '', target: atTarget ? c.target : undefined,
    conf: b ? b.score : undefined, ts: now, tell: deal || atTarget || undefined };
}

function _alertText(f) {
  const print = f.print === '1sted' ? '1st Ed ' : f.print === 'shadowless' ? 'Shadowless ' : '', pc = v => Math.round(v * 100) + '%';
  return {
    title: `${f.n} ${print}PSA ${f.g}, ${_pounds(f.pay)}`,
    body: [
      f.off > 0 && !f.guess ? `${pc(f.off)} under the ${_pounds(f.line)} it sells for${f.target ? `, and at your ${_pounds(f.target)}` : ''}.` : `At or under your ${_pounds(f.target || 0)}.`,
      f.conf ? `Confidence ${f.conf}.` : '',
      f.label ? 'Label checked.' : 'Label not read: check the photo first.',
    ].filter(Boolean).join(' '),
  };
}

// ---- Apple push ----
let _apnsJwt = null, _apnsJwtAt = 0, _apnsJwtKey = '';
async function _apnsToken(env, now = Date.now()) {
  if (_apnsJwt && _apnsJwtKey === env.APNS_KEY_ID && now - _apnsJwtAt < 50 * 60000) return _apnsJwt;
  const der = Uint8Array.from(atob(env.APNS_KEY.replace(/-----[^-]+-----|\\n|\s/g, '')), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = o => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const head = `${part({ alg: 'ES256', kid: env.APNS_KEY_ID.trim() })}.${part({ iss: env.APNS_TEAM_ID.trim(), iat: Math.floor(now / 1000) })}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(head)));
  _apnsJwt = `${head}.${btoa(String.fromCharCode(...sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  _apnsJwtAt = now; _apnsJwtKey = env.APNS_KEY_ID;
  return _apnsJwt;
}
async function _pushOne(env, device, text, f) {
  const send = async where => {
    const r = await fetch(`https://${where === 'sandbox' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com'}/3/device/${device.token}`, {
      method: 'POST',
      headers: { authorization: `bearer ${await _apnsToken(env)}`, 'apns-topic': env.APNS_TOPIC || 'com.simontariq.pokepredictor', 'apns-push-type': 'alert', 'apns-priority': '10',
        'apns-expiration': String(Math.floor(Date.now() / 1000) + 6 * 3600), ...(f ? { 'apns-collapse-id': 'ebay-' + f.id } : {}) },
      body: JSON.stringify({ aps: { alert: text, sound: 'default', 'thread-id': 'pickups' }, ...(f ? { open: { card: f.card, key: f.key, print: f.print, pay: f.pay, line: f.guess ? 0 : f.line, item: f.id } } : {}) }),
    });
    return r.ok ? { ok: true } : { ok: false, status: r.status, reason: ((await r.json().catch(() => null)) || {}).reason || `Apple ${r.status}` };
  };
  let res = await send(device.env);
  // A build run from Xcode and one from TestFlight register with different servers.
  if (!res.ok && res.reason === 'BadDeviceToken') {
    const other = device.env === 'sandbox' ? 'production' : 'sandbox', again = await send(other);
    if (again.ok) { device.env = other; return { ok: true, moved: true }; }
    return { ...again, gone: true };
  }
  return { ...res, gone: res.status === 410 };
}
async function _pushAll(env, cfgKey, cfg, text, f) {
  let sent = 0, reason = '', changed = false;
  for (const dev of [...cfg.devices]) {
    let r; try { r = await _pushOne(env, dev, text, f); } catch (e) { r = { ok: false, reason: e.message }; }
    if (r.ok) { sent++; changed = changed || !!r.moved; }
    else { reason = r.reason; if (r.gone) { cfg.devices = cfg.devices.filter(x => x !== dev); changed = true; } }
  }
  if (changed) await _kvPut(env, cfgKey, cfg);
  return { sent, reason };
}

export default {
  async fetch(request, env, ctx) {
    try { return await handle(request, env, ctx); }
    catch (e) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders(request) },
      });
    }
  },
  async scheduled(event, env, ctx) {
    // wrangler.toml: 06:00 daily is the price refresh, every quarter hour the pickups.
    ctx.waitUntil(event.cron === '0 6 * * *' ? handleCronRefresh(env) : handleAlertScan(env));
  },
};
