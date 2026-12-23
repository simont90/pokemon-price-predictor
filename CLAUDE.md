# Pokémon Price Predictor — AI Pair-Programming Guide

Read this file in full before making any change. It is the shared contract
between every environment this project is edited from, so the project stays
coherent regardless of who edited last.

**Primary environment: Claude Code on the web (cloud sessions).** There is no
local clone — the owner works cloud-only, and each session clones fresh from
GitHub into a container that is reclaimed after inactivity. Consequences:

- Anything not pushed to `origin/main` is lost when the container goes.
- Browser checks are headless (Playwright/Chromium in the container); card art
  and live price APIs may be blocked by the environment's network policy.
- Deploying the worker needs a `CLOUDFLARE_API_TOKEN` in the cloud
  environment and network access to `api.cloudflare.com` and
  `*.workers.dev` (see Worker editing rules).
- The iOS app (`ios/PricePredictor.xcodeproj`) is a WKWebView shell around
  the live site, so web changes reach it with no rebuild. Its Swift can be
  edited here but **not built or run**. Xcode Cloud builds it: the "Internal
  TestFlight Build" workflow archives and sends it to TestFlight (build 19,
  22/12/2026, was the first). A workflow with only a Build action compiles the
  app and sends nothing, which is how the phone stayed on build 1 for weeks.

- **Background App Refresh (added Nov 2026, on the phone since build 19).** The shell declares the `fetch` background mode and calls the
  site's `window.pkmBackgroundRefresh()` from a `BGAppRefreshTask`. That
  function is part of the contract with the app: keep its name, keep it
  returning a promise, and keep it inside iOS's ~30 second window. Details
  in `ios/README.md`.

`origin/main` on GitHub is the single source of truth. Nothing exists until
it is pushed there — a local checkout has been lost before, and everything
survived precisely because it had been pushed.

If a rule here conflicts with a one-off user instruction in chat, the chat
wins for that turn — but propose updating this file so the convention sticks.

---

## Product focus: when to buy, driven by the watchlist

As of Nov 2026 the app is a **buy-signal tool**, not a collection manager.
My Collection, Upgrades, the Sets page and Binder pages (with connected art
and pack-ripping) were removed — code and data. On load `REMOVED_FEATURE_KEYS`
in app.js wipes their localStorage keys, they are out of `SYNC_KEYS` (so a
pull can't bring them back and the next push drops them server-side), and
the worker's `get_collection` / `get_collection_stats` MCP tools are gone.
`portfolio` survives as a permanently empty `const` because ~200 read sites
ask "do I own this?"; "no" is the right answer everywhere now. Don't
reintroduce ownership features without the owner asking.

## Screens, and what each width shows (Dec 2026)

Five tabs: **Watchlist** (home), **Search** (also the card page), **Ideas**,
**Ask**, **More** (a sheet: Budget, Vintage, Pokédex, Settings). Don't add a
sixth tab or a second home for the same answer: Top 10 Value Picks, Top 50,
Standouts, Discover and AI review were all merged into Ideas or Budget because
each re-ranked the same cards. Old hashes still resolve through `go()`.

- **One watchlist.** `pkm-wishlist` holds the card, its `grade`, `print` and
  `targetGBP`; `pkm-watchlist-v1` keeps the alert state for the same ids.
  `_wlUnify()` fills either side from the other without stamping an edit, so it
  can't beat a newer list on the server. Always go through `addToWatchlist` /
  `removeFromWatchlist` / `wlEntry`. Home groups it: At your price,
  Getting close, Watching.
- **Ideas → Pickups** (the tab it opens on) lists PSA slabs on eBay UK against
  what they sell for. See "Pickups and phone alerts".
- **Ideas → Graph** plots old holos: chance of a 25% rise in a year against how
  far each has already risen, for raw and PSA 7 to 10. See "The score".
- **"Max per card" governs every Ideas tab.** A new list there filters on
  `getMaxBudgetGBP()` and says how many it left out if that could confuse. It saves
  as you type and on leaving the box: the iPhone number pad has no Enter key, so an
  input must never wait for one unless it has a visible button beside it.
- **Ideas → Slabs** lists slabs worth buying already graded, then raw cards
  worth grading yourself. Both come from `slabOrRaw()`.
- **Card page tabs:** Overview, Listings, Strategy, Details. Overview is the
  buy decision and must fit one screen. Strategy opens with **the bet**: the score,
  reward, risk and how each is worked out, at a price you can change. Grading
  is below it.
- **Budget** is one row per month and restarts each calendar year
  (`budgetMonths(year)`), then fits the watchlist into what is left.

**Three width tiers, by width only.** The owner's rule: the data fits an opened
iPhone Duo in portrait (626 × 890) without scrolling, and closing the Duo
(466 × 678) hides the less important parts by itself.

| Width | Layout |
|---|---|
| under 600 | compact: anything marked `.if-open` is hidden |
| 600 and up | opened Duo: every column |
| 821 and up | side navigation, card page in two columns |

- Mark secondary columns, buttons and notes `.if-open` (`.if-shut` is the
  reverse, for a shorter wording); never build a second copy of a row for small
  screens.
- Lists show as many rows as fit and offer "Show N more". `_fitRows(used, min)`
  and `_fitList(rows, used)` work it out from the window size, so they never
  force a layout. Both subtract `_barsHeight()`, the real safe areas plus the
  tab bar: the closed Duo has no top inset and 34px at the bottom, the opened
  one has its clock along the top. A new list page belongs in the `resize` handler beside them,
  or it keeps the old row count after a fold.
- Tables drop columns by their **own** width, with container queries on
  `#cvLadder`, `#holdGrid`, `#holdOutcomes` and `#oddsBlock`: landscape gives the
  grade table about 450px beside the chart although the screen is 890.
  `.ladder-x` is the column that goes first.
- Every card list uses the one row: `.wl-row` (`_ideaRowHtml`, `_finderRow`).
- New styles go in the "App shell and page system" layer at the end of
  style.css, with its tokens (`--fill`, `--line`, `--good`, `--bad`, `--warn`,
  `--pad`). No emoji icons, no monospace labels, nothing under 12px.

## Project overview

A single-page Pokémon TCG card valuation and collection app, GBP-first, with
an EN ↔ JP toggle. Built as a static site (HTML + vanilla JS + CSS, no
bundler) deployed to GitHub Pages. A Cloudflare Worker provides live
marketplace search, cross-device sync, and a Model Context Protocol server
for external AI assistants.

The owner: **simontariq** (`simontariq@me.com`), based in **GB / Europe/London**,
budget-conscious, advanced JS/Node developer, deep Pokémon TCG knowledge.

---

## Repos & deploy targets

| Asset | Location | How it deploys |
|---|---|---|
| Web app source | `github.com/simont90/pokemon-price-predictor` | Push to `main` → GitHub Pages auto-publishes |
| Live URL | `https://simont90.github.io/pokemon-price-predictor/` | Cache-busted via `?v=<buster>` querystring |
| Cloudflare Worker source | This repo: `worker-paste-this.js` + `wrangler.toml` | Deployed via `npx wrangler deploy` from repo root. Cloudflare removed the dashboard inline editor. |
| Worker live URL | `https://pokemon-marketplace.simontariq.workers.dev` | Routes: `/search`, `/sync`, `/mcp`, `/health` |
| KV namespace | Cloudflare → `pokemon-sync`, bound to worker as `SYNC_KV` (id: `6488eeadb6924bab9e71c36627c1658a`) | Holds per-user snapshots keyed `sync:<pair-code>` |

---

## File map (repo root)

```
index.html              # All UI scaffolding. Bumps cache buster in two places.
app.js                  # ~25k lines, monolithic. All app logic, sync, MCP-irrelevant.
style.css               # Single stylesheet, ~13k lines. The Dec 2026 layer at the end wins.
data/cards-db.js        # 26k+ Pokémon cards (EN + JP), static.
data/product-ids.json   # TCGplayer/Collectr product number per English card. Loaded when first needed.
data/sets-db.js         # Set metadata (release date, pack counts, etc.).
data/pokedex-db.js      # National Pokédex: normalised species name (EN + JP) → dex number.
data/vintage-peers.js   # What 41 studied slabs and 393 raw holos did, rounded. The card comparisons and the graph.
pickups.js              # Score, pickup rules and the odds table, shared by the site, the worker and the tests.
worker-paste-this.js    # Latest Cloudflare Worker source — deploy via `npx wrangler deploy`.
wrangler.toml           # Wrangler config: worker name, KV binding. Do not store secrets here.
tools/refresh-prices.mjs # Brings the raw prices in data/cards-db.js up to date. See "Built-in prices".
tools/setup-alerts.sh   # One command for the owner's Mac: push key into the worker, then deploy.
ios/                    # iOS app: PricePredictor.xcodeproj wraps the live site in WKWebView (see ios/README.md).
CLAUDE.md               # This file.
```

---

## Branching & push convention

- **Default branch:** `main` (GitHub Pages publishes from here). Work directly
  on `main` from any environment.
- **Always `git pull origin main` before starting a session.** Another
  environment may have committed since you last saw the tree. Two sessions
  have collided on this repo before; pulling first is what prevents it.
- **Always commit + push after a successful edit.** Never leave work
  uncommitted in a cloud container — those are reclaimed without warning.
  The next session's first move is always `git pull`, so anything not on
  `origin/main` is invisible.
- If a push is rejected because the remote moved, `git pull --rebase origin
  main`, resolve, re-verify, then push. Cache busters collide often here —
  take the higher value and bump past it, never backwards.
- Commit messages: imperative mood, scope-prefixed (`Marketplace Scan:
  fix...`, `Hold Strategy: add...`, `Sync: ...`).
- Push auth:
  - Cloud sessions → authenticated via the session's GitHub access (repo
    attached with push access).

---

## Editing rules

1. **Pull first, always.** `git pull --rebase origin main` before the first edit of a session.
2. **One AI in a file at a time.** If you suspect the other AI is mid-flight
   (uncommitted local work elsewhere), don't start parallel edits on the
   same file. Just ask the owner. The owner is the synchroniser.
3. **Never rewrite app.js wholesale.** Surgical edits only. Always `grep` /
   read before edit. The file is large and monolithic by design — splitting
   it into modules has been explicitly deferred.
4. **Bump the cache buster on every push that changes `app.js`, `style.css`,
   or `index.html`.** Two places in `index.html`:
   - `<link rel="stylesheet" href="style.css?v=<buster>">`
   - `<script src="app.js?v=<buster>"></script>`
   The buster is a date prefix + alpha suffix, e.g. `20260617a`. Increment
   the suffix monotonically (`a → b → c → ...`). Skipping a letter is
   acceptable; going backwards is not.
5. **Vocabulary: never use "scrape" / "scraping" / "crawl" / "crawling".**
   Use "collect", "fetch", "gather", "read", "browse" instead. Applies to
   commit messages, comments, UI strings, and chat responses.
6. **Don't introduce build steps.** No bundler, no transpiler, no
   TypeScript, no React. Vanilla ES2022+ in `app.js`. The site must work
   when served as static files.
7. **Static server for local dev:** `python3 -m http.server 3000` from the
   project directory. Visit `http://127.0.0.1:3000/?v=<current-buster>`.
   In a cloud container it serves headless checks only — card images
   (pokemontcg.io) and live price APIs are blocked there, so art renders
   blank and prices fall back to the static database. Layout, behaviour and
   console errors are still accurate.
8. **All money is GBP-first.** USD is shown as a secondary tag. Prefer
   `fmtGBP()` / `usdToGbp()` helpers already in `app.js`.

---

## Worker editing rules

The worker is a single file: `worker-paste-this.js` in this repo. To change it:

1. Edit `worker-paste-this.js`.
2. Commit + push to GitHub (so the next session sees the latest).
3. Deploy: `npx wrangler deploy` from the repo root (wrangler.toml is checked in).
   - Auth: wrangler reads `CLOUDFLARE_API_TOKEN` from the cloud environment's
     variables/secrets — `wrangler login` (OAuth) does not work in a container
     and is unnecessary. Token scopes needed: Workers Scripts Edit, Workers
     KV Storage Edit, D1 Edit, Account Settings Read.
   - Network: the environment must allow `api.cloudflare.com` and
     `pokemon-marketplace.simontariq.workers.dev`.
   - If either is missing, write and push worker code but say plainly it was
     not deployed or verified — never claim a deploy that didn't happen.
   - The Cloudflare dashboard no longer has an inline editor — wrangler is the only deploy path.
4. Verify after deploy: `curl https://pokemon-marketplace.simontariq.workers.dev/health` returns `ok`.

**Worker routes (do not break these):**

- `GET /health` → `ok` (used by uptime probes).
- `GET /search?q=&max=&fx=&fxEur=&grade=` → fanned-out eBay UK / eBay US /
  Cardmarket search, returns ranked deals. Cached 5 min at the edge.
- `GET /collectr?set=&number=&variant=` → resolves the card automatically and
  returns Collectr prices split by print, PSA grade prices, dated history and
  30/90-day trend. `productId=` / `url=` skip resolution. Credit-metered — see
  `COLLECTR_TOKEN`. **Do not use `?q=`**: the wrapper's `search_products`
  endpoint is broken — it returns the same fabricated 12 rows for any query
  (verified with a control query), ignores `limit`, and every `image_url` is a
  YouTube link. Product ids must come from a pasted Collectr URL.
  - `grade_id` 1–12 = PSA 1, 1.5, 2, 3, 4, 5, 6, 7, 8, **8.5**, 9, 10 in order;
    52 = ungraded. Ids above 12 are other grading companies and are ignored —
    the response lists what it skipped in `unmapped_grade_ids` so a future shift
    surfaces instead of silently truncating the ladder. Established by matching
    against PriceCharting's labelled rows on Fossil Gengar #5 — id 3 = $157.50
    against "Grade 2" $157.50, exact.
  - **PSA's scale has a half grade at 8.5 (NM-MT+) as well as 1.5.** Omitting it
    shifted everything above PSA 8 down a rung: id 11 read as PSA 10 when it is
    PSA 9, and the real PSA 10 at id 12 fell past the end of the table and was
    thrown away as another grading company. The tiles then showed PSA 9's price
    labelled PSA 10, and PSA 9 itself fell through to the ratio estimate.
    Corrected against Collectr's own page for Team Rocket's Mewtwo ex #281:
    PSA 8 $360 (id 9), PSA 9 $355 (id 11), PSA 10 $819 (id 12). Only ids ≤ 9 had
    ever been verified; the top of the ladder was assumed.
  - Prices are USD, not GBP. There is no currency field; the exact cent match
    with PriceCharting settles it.
  - `product_sub_type` is the print ("1st Edition Holofoil"), not the grade.
  - **There are two Collectr paths and only one of them is metered.** The free
    one is the worker reading Collectr's own server-rendered pages: a category
    index gives set name → groupId, and the set page carries the embedded
    catalogue. Both cached in KV for 30 days. The metered one is parse.bot
    (`COLLECTR_TOKEN` is a parse.bot key, not a Collectr one), which runs a
    headless browser because the product page is a client-rendered shell with
    no prices in the HTML at all.
  - The free set page yields more than the product id: per card **per print**
    it embeds `latest_price` (ungraded), the 30-day move, and
    `unique_sub_type_groups` — the list of grade ids that exist for that card.
    `parseCollectrSetPage` reads all of it. This is what lets a tile say
    "not graded at this level" rather than inventing a price, at zero cost.
    A product id is per *card*, not per print: both prints of Fossil Gengar are
    product 106521 and the sub-type separates them.
  - **The set page renders only its first 15 cards, and there is no way past
    it.** page / offset / limit / pageSize / sortBy / sortOrder were all tried
    and every one returns the same fifteen; the rest of the set loads from an
    API the client bundle calls. In a WOTC set those fifteen are the holo run.
    Past card 15 the free facts are unavailable and a pasted product link only
    supplies the id — the prices still need the metered call.
  - `?meter=0` returns only the free facts and spends nothing. When the metered
    call fails for credit or rate-limit reasons, the route falls back to the
    cached body if there is one, then to the free facts, and only errors if it
    has neither. Free-only replies come back as `priced: false` and the client
    re-asks after 30 minutes rather than a day, so a topped-up balance is
    picked up quickly.
  - A 402 is `credits_exhausted`, not a 502 — the allowance is spent, which is
    recoverable and says so. Top-ups happen on the parse.bot account.
  - **Collectr names the whole EX era with an "EX " prefix** — our "Legend Maker"
    is their "EX Legend Maker". `collectrResolve` matched forward prefixes only,
    so every set in that era failed to resolve and its cards fell back to the
    ratio estimate. Comparison now strips the era word from either side.
  - **Cards past the fifteen resolve through a headless browser.** `GET
    /collectr-find?set=&number=&name=&cardId=` opens the set page, types the
    name into "Find a Product in <set>", clicks the row and reads the id out of
    the URL — what a person does, in about 5 seconds. Bound as `BROWSER` in
    `wrangler.toml` (Cloudflare Browser Rendering; free tier is 10 min/day).
    `@cloudflare/puppeteer` is the only npm dependency and is worker-only — the
    web app stays build-free and no bundler touches `app.js`.
    - **`@cloudflare/puppeteer` is 3.x (Dec 2026).** 1.x brought a browser
      downloader with it, and that is where the `npm audit` warnings came from.
      3.x works on the `compatibility_date` in `wrangler.toml` as it stands; only
      its options that write files need a later one. `wrangler deploy --dry-run`
      never opens a browser, so check an upgrade with a real lookup.
    - Passing `setUserAgent` a plain string is deprecated (the new form is
      `{ userAgent }`) but still works in 3.x. The call sits in a silent
      `try/catch`, so if a later major drops the string, the user agent goes
      missing with no error. Check it first on the next major.
    - **Set a real user agent.** Collectr's data layer sits behind CloudFront
      bot protection and the default headless fingerprint trips it: the shell
      renders, the heading reads "Find a Product in Search" with no set name,
      and no cards ever load. It reads as a slow page rather than a block.
    - **Wait for the list, not for the network.** The cards arrive after
      `networkidle0`, so a fixed sleep types into an empty list and matches
      nothing — the first build failed in 6 seconds flat looking like a miss.
    - A hit is cached forever (`collectr:pid:`), a miss for 7 days
      (`collectr:findmiss:`). `?refresh=1` ignores the miss — without it, a miss
      recorded while the resolver was broken locks the card out for a week after
      the fix, with nothing able to clear it.
  - The reply for an unresolved card also carries `set_url`, and the card view
    offers "Find on Collectr" as the manual fallback.
  - Collectr splits Base Set into two groups — "Base Set (Unlimited)" (604) and
    "Base Set (1st Edition & Shadowless)" (1663) — so the selected print picks
    the group.
  - **Ask for a card by its product number, never by set name.** Collectr numbers its
    products as TCGplayer does (265 of 265 checked, 22/12/2026), and
    `data/product-ids.json` holds the number of every English card, written by the
    price tool. `fetchCollectrData` uses it; `early` in that file is Base Set's 1st
    Edition and Shadowless product, the only set where those are a product of their
    own (`_addEarlyPrints` merges it in). Matching names by prefix gave Base Set the
    prices of **Base Set 2** (Charizard read £400 against £806), Team Rocket those of EX
    Team Rocket Returns, and so on for 16 sets, and it fed the graph, the ladder, the
    watchlist and the alerts. `collectrSetName()` in the worker now takes whole names
    only; `test-collectr-sets.mjs` has every pair that was wrong.
    `repairCollectrIds()` corrects ids already saved or synced, once a visit, and leaves
    links the owner pasted (`pkm-collectr-own-v1`). Japanese numbers could not be
    checked, so those cards still go by name or pasted link.
  - **Collectr leads on graded. Raw is TCGplayer's near mint price** (`_rawOf`), at the
    top of the page, in the ladder and on the watchlist. Collectr's raw series is the
    same figure, so the graph ends where the headline is. PriceCharting's raw average
    mixes in played copies and only fills gaps; do not blend it back in, because the
    result matches nothing else on the page.
  - **On the card page, ask `rawUSDFor(card, print)` for a raw price**, never
    `getCurrentPrice()`, which is Unlimited only and is for lists. The table priced a 1st
    Edition Dark Charizard raw at £308 under a headline of £860, and costed grading from
    it. A print with no raw price drops its raw rows, and one with no prices at all shows
    none (`_cardStrategies` checks the print): Unlimited's never stand in.
  - The graph draws the print on screen or nothing (`_phSeries`). It used to draw every
    print when the chosen one was missing.
  - **"Not on PriceCharting" has to hold everywhere, not just at the lookup.**
    `pcIsUnavailable()` is the single question; `getCurrentPrice`,
    `getPsa10Anchor` and the PC row all ask it. Setting the flag only blocked
    the next fetch, so the prices already cached kept rendering and kept driving
    the model — on JP Ancient Mew that was a "Mewtwo & Mew GX #98" match at £516
    against the linked Collectr price of £272. The row also needs blanking from
    the card-open path, because it is only painted when there is data to paint:
    skip the lookup and nothing repaints, leaving the previous card's match on
    screen.
  - Collectr's raw price must never be applied after the user's own raw
    override. It was, in `renderHoldStrategy`, so a hand-corrected raw price was
    silently replaced.
  - Collectr still leads on every PSA grade it carries. Order per grade is:
    your own override, then Collectr, then PriceCharting, then the ratio
    estimate. Tiles priced from Collectr are marked "via Collectr".
  - Placeholder prices are stripped in the worker before the client sees them:
    a grade priced below 60% of *both* its neighbours is a trough, not a price.
    Unlimited Fossil Gengar quotes PSA 9 at $99.99 between $341 and $839.
    Testing against both sides matters — a ladder that merely falls is often
    real at the bottom, where the same card has PSA 1 at $372 against PSA 2 at
    $157. Dropped values are listed in the response's `suspect` array.
  - **History is trimmed per series, never by a flat row count.** Collectr returns
    a reading per grade per print per day — 4,830 rows on Dark Dragonite across
    24 series — so capping at "the newest 400 rows" yields 31 days, and the 1Y
    range on the charts could never show more than a month. `trimCollectrHistory`
    keeps daily readings for 5 weeks and weekly out to a year, per series: ~1,585
    rows and 155KB for a real year. `COLLECTR_HISTORY_CAP` in `app.js` is only a
    backstop against an oversized payload; at 400 it made the same mistake a
    second time and re-truncated the year back to a month.
  - `?refresh=1` bypasses the 24h price cache. Costs 2 credits.
  - Responses carry `Cache-Control: no-store`. The worker caches deliberately in
    KV with a TTL it picks; without the header browsers and the Cloudflare edge
    applied heuristic caching on top and kept serving a stale body for hours
    after a fix. Anything cached on purpose belongs in KV, not in a second
    invisible cache in front of it.
- `GET | PUT | DELETE /alerts` → phone alerts for the signed-in account (JWT or
  pair code): settings, phones, and the cards to look for. `POST /alerts/test`
  sends one. `GET /slab-check?url=` reads the PSA label in a listing's photo;
  signed in only, because each read costs money. See "Pickups and phone alerts".
- `GET /vintage-raw` → raw prices of WOTC holos for the graph, from TCGCSV's daily
  file. Kept in KV, refreshed after three days, one reading kept a month.
- `GET /ebay-item?url=` → one listing via the Browse API, priced or auction.
  `searchEbay` asks only for `FIXED_PRICE`, so auctions are invisible to the
  marketplace scan; this is the only path that sees them. eBay item URLs carry
  the **legacy** id, so the lookup is `get_item_by_legacy_id`, not the RESTful
  item id. Two traps, both hit in testing:
  - A listing with variations returns errorId **11006** and no price. Pass
    `legacy_variation_id` when the URL has `?var=`, and fall back to
    `get_items_by_item_group` otherwise — that path prices the cheapest variation
    and says so in `variation_note` (one real listing had 147).
  - On an auction the headline `price` **is** the current bid; on a BIN it is the
    ask. Reading one as the other puts the bid ceiling out by the whole spread.
- `GET /sync?key=` → returns stored snapshot JSON or `{data:null,ts:0}`.
- `PUT /sync?key=` → stores raw body (must be valid JSON, ≤ 5 MB).
- `DELETE /sync?key=` → deletes stored snapshot.
- `POST /auth/apple` → Sign in with Apple. Body `{ idToken, nonce }` (raw
  nonce; Apple was given its SHA-256). Verifies the token against Apple's
  JWKS (iss, aud ∈ app bundle id / web Services ID, exp, nonce), then maps
  `auth:apple:<appleSub>` → account sub: existing link → sign in; a Bearer
  session sent along → link to that account; else create `apple:<appleSub>`.
  Replies like `/auth/login`. ':' can't occur in usernames, so no collisions.
  Covered by `test-auth-apple.mjs`.
- `POST /mcp` → JSON-RPC 2.0 MCP server. Requires `Authorization: Bearer <pair-code>`.
- `GET /mcp` → returns server info JSON (not an SSE stream).

**Worker secrets — set with `npx wrangler secret put <NAME>`, never in this repo:**

- `ANTHROPIC_API_KEY` — server-side Claude calls (`/ai/chat`, `/ai/query`).
- `PSA_API_TOKEN` — PSA public API for `/cert`. Cert verification only: the
  public tier returns no population or pricing, and allows ~100 calls a day,
  so `/cert` caches every result permanently.
- `COLLECTR_TOKEN` — Collectr price history via the parse.bot REST wrapper
  (`X-API-Key`). Metered by credit: 1 per search, 2 per detail fetch, against a
  monthly allowance — so `/collectr` caches a card's product id forever and its
  prices for 24h. `COLLECTR_API_URL` optionally overrides the wrapper base URL
  if the endpoint is re-published.
- `APPLE_AUDIENCES` — optional, comma-separated. Overrides the accepted Sign
  in with Apple audiences (default: `com.simontariq.pokepredictor`,
  `com.simontariq.pokepredictor.web`).
- `APNS_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID` — Apple push key (the .p8 file's
  contents), its ID and the team. Must be a **Production** key: TestFlight uses
  Apple's live service, and a Sandbox one is refused with
  `BadEnvironmentKeyInToken`. Set by `tools/setup-alerts.sh`, which checks it. Without them
  the scan still runs and its finds show in Ideas → Pickups. `APNS_TOPIC`
  optionally overrides the bundle id.
- `POKEMONTCG_API_KEY` — optional. pokemontcg.io rate-limits Cloudflare's
  shared egress IPs hard on the anonymous tier; a free key from
  `dev.pokemontcg.io` removes that. `_pcgFetch` uses it when present.

**Other worker secrets (set in Cloudflare dashboard, not in this repo):**

- `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET` — eBay Browse API.
- `SYNC_KV` — binding to the `pokemon-sync` KV namespace.

---

## MCP server

The worker exposes 7 read-only tools at `POST /mcp` for external AI clients
(Claude.ai, Claude Desktop, Claude iOS). Auth is the same pair code used for
cross-device sync. Tool definitions live in the `MCP_TOOLS` constant in
`worker-paste-this.js` — when adding or renaming a tool, update both the
definition and the `dispatchTool` switch.

Current tools: `get_wishlist`, `get_watchlist`, `find_card_in_collection`
(searches wishlist + watchlist only), `get_hold_overrides`,
`search_card_database`, `get_card_analysis`, `search_marketplace_deals`.
`test-mcp-tools.mjs` checks every tool has a dispatch case.

When adding tools that need write access to the synced blob, do a
read-modify-write through `loadSnapshot()` and `env.SYNC_KV.put(...)`. Keep
all writes idempotent — clients may retry.

---

## Local storage keys (the "sync surface")

Everything prefixed `pkm-` is synced across devices via `/sync` PUT/GET.
Anything new that the user should see on other devices must use a `pkm-`
prefix. Anything device-local (caches, last-seen timestamps) should NOT
use the prefix.

Known synced keys:
- `pkm-wishlist` — the watchlist: card, `grade`, `print`, `targetGBP`.
- `pkm-watchlist-v1` — alert state for the same cards (see Screens above).
- `pkm-compare` — comparison shelf.
- `pkm-mkt-reassignments` / `pkm-mkt-dismissals` — marketplace scan adjustments.
- `pkm-counterpart-overrides-v1` — manual EN/JP card mapping.
- `pkm-pc-overrides-v1` — PriceCharting URL overrides per card.
- `pkm-user-cards-v1` / `pkm-card-overrides-v1` — user-edited card metadata.
- `pkm-hold-overrides` — per-card grade-specific market price overrides.
- `pkm-budget-max-gbp` — "Max per card" on Ideas (GBP, or 99999 = no limit).
- `pkm-ace-prices-v1` — per-card ACE Grading sold prices by grade (10/9/8/7), keyed by card ID.
- `pkm-pickups-log-v1` — every pickup called: price asked, going rate, odds, date. The track record.
- `pkm-vintage-v1` — Vintage page targets: `{ targets: { cardId: { grade, owned } } }` (WOTC-era PSA hunt list).
- `pkm-taste-recos-v1` — taste engine auto-adds: `{ cardId: { score, ts } }` — searched cards scoring ≥70 that joined the home recommendations.
- `pkm-collectr-own-v1` — cards whose Collectr link the owner pasted; never auto-corrected.
- `pkm-psa-links-v1` — pinned PSA reference page per card: `{ cardId: { url, ts } }`.

Excluded from sync (device-local):
- `pkm-sync-prefs-v1`, `pkm-sync-pair-code`, `pkm-sync-endpoint`, `pkm-sync-meta`,
  `pkm-sync-last-hash` — the sync system's own state.
- `pkm-price-sync-last-v1` — refresh timestamp.
- `pc-facts-v1` — PSA counts and sales pace per card, re-read from the source.
- `vintage-raw-v1` — raw prices of the old holos from the worker's `/vintage-raw`.
- `pickups-v1` — what Pickups found and when each card was checked. `alerts-v1`,
  `alerts-said-v1` — this phone's alert settings and what it has been told.
- `fx-rates-cache-v1` — 12h currency-rate cache. Deliberately unprefixed:
  rates are global, not user data. `init()` applies it synchronously and
  refreshes in the background — do **not** make startup await the FX API,
  it used to block the whole UI behind that request.

**Population data lives server-side, not here.** D1 `pop_history` is the
durable store (one dated reading per card per day, written by `PUT /pop` and
the daily cron); KV `pop:<cardId>` is only a 7-day cache. Read growth via
`GET /pop-history?cardId=`. D1 only fills from the paste flow on the card view
(`_fetchPikawizPop` is a stub returning `null`). For the grading odds the app
reads PSA counts itself, from the price page it already fetches for a card, and
keeps them in `pc-facts-v1` (see Odds below).

The `localStorage.setItem` override in `app.js` auto-pushes any `pkm-*` write
on a 4 s debounce. New synced keys "just work" as long as they follow the prefix.

---

## Owner preferences

- **Locale:** GB, currency GBP, date format DD/MM/YYYY.
- **Languages:** English primary, fluent Japanese — Japanese set/card names
  in the UI are expected and welcomed (don't romanise them away).
- **Tone:** concise, no exclamation points, no emojis unless requested. The
  owner is technical; skip beginner explanations.
- **Visual style:** dark mode default, accent colour `--accent: #e8b634` (yellow),
  Space Grotesk + JetBrains Mono fonts.
- **Mobile-first:** the owner runs the app on iPhone, iPad, and Mac mini M4.
  Test responsive at 390 × 844 (iPhone) as well as 1440 × 1100 (desktop).
- **iPhone Duo (foldable) is a target.** Also check 466 × 678 (outer),
  626 × 890 and 890 × 626 (inner), and 296 wide (⅓ Split View). Safe areas
  there are asymmetric — fixed elements must offset by their own side's
  `env(safe-area-inset-left/right)`, never assume both sides match. Lay out
  by width, never by orientation or user agent.
  On touch screens the vertical sidebar sits on the right (Apple's Duo
  guidance: vertical bars go under the status bar, by the camera) and moves
  left only when the left inset is larger — style.css + `initNavSide()`.
  In the iOS app on a Duo the shell also sets `html[data-status-bar]` and
  `--status-bar-bottom`; with a side status bar the content always clears
  the column. **Navigation follows the screen's shape (owner's decision,
  Dec 2026): closed (under 600 wide) and landscape put the tabs in a rail in
  the status-bar column; opened in portrait keeps the bottom bar**, because
  there the clock runs along the top and there is no column —
  `initNavSide()` sets `html[data-nav-rail]`. The landscape half is the one
  deliberate exception to "lay out by width". The rail is anchored to the **bottom** of the column,
  with `--rail-top` only as the highest it may climb (160px): the column's contents move — a Live
  Activity stacks above the clock and pushes clock, battery ring and dots
  down to ~220pt — so a top-anchored rail at a fixed offset overlapped them.
  Under 560px tall the rail drops to icons so every tab fits; closed, the
  targets are 70px tall and end below 220pt, clear of a Live Activity. Don't put
  fixed UI in that column other than the rail.

---

## QA before push

For visual changes:
1. Serve with `python3 -m http.server 3000` and load
   `http://127.0.0.1:3000/?v=<buster>` in headless Chromium (Playwright is
   preinstalled in cloud containers).
2. For dashboard / multi-section changes, screenshot at desktop AND mobile
   viewports and share the screenshots with the owner.
3. Capture console errors via Playwright's `page.on('console')` / `pageerror`.
4. After the push, the owner confirms on the live Pages URL on a real device.

For worker changes:
1. Add a node smoke test (see `pokemon-marketplace-worker/test-mcp.mjs` for
   the pattern).
2. Run it locally with `node test-*.mjs` and ensure all assertions pass.
3. After `npx wrangler deploy`, `curl /health` to confirm the deploy worked.

---

## Missing card data is not zero data

User-added cards (`pkm-user-cards-v1`) carry a set *name* but never a set code
or a rarity code. That is most of the JP catalogue here — 336 of 407 user-added
cards are Japanese — so the gap lands overwhelmingly on Japanese cards.

Every model input that reads `card.rc` or `card.sc` must go through
`cardRarityCode()` / `cardAgeMonths()` (both from `_cardBasis()`), which fill the
gap from the card's counterpart before falling back. Reading the fields raw
silently produced worst-case answers rather than no answer:

- `RARITY_RATES[undefined]` falls through to `''` = Standard, base 0.02 — the
  floor — against a real Holo Rare's 0.07.
- `getSetAgeMonths('')` returns a flat 12, so a 1996 card was modelled as one
  year old and lost the vintage premium.
- `rawConditionVariance` read `setsData[card.sc]` directly and bailed to the
  pack-fresh base, labelling raw vintage **Low risk** — the safest play on the
  board — while "buy raw and grade it", which carries the identical unknown
  condition, sat at High risk beside it.

Together those scored a JP Base Set Charizard at one star, "negligible growth
expected · sub-£20 target zone".

Counterpart inheritance only reaches ~16% of JP user cards (55 of 336) — the
rest have no English twin. For those, say so rather than guessing: rarity with
no source returns the `Unrated` star state, and an undatable print run gets
`RAW_VARIANCE_UNKNOWN` (0.40, medium) rather than the safe end of the scale.

## Rarity is relative to the set, not to one absolute scale

A set can only be judged against what it printed. WOTC-era sets stop at Holo
Rare, so the holo run **is** the chase — 1st Edition Team Rocket Dark Dragonite
is a top pull of its set and was scoring one star, "negligible growth expected",
because Holo Rare sits low against Special Illustration Rares that would not
exist for twenty years.

`_setRarityCeiling()` reads each set's top tier out of the catalogue and
`_isEraChaseRarity()` promotes any card sitting at it, so a Holo Rare is premium
in Base and ordinary in a modern set with no date cutoff to maintain. Two things
that make it work, both easy to break:

- The ceiling ignores tiers with fewer than three cards. Team Rocket printed
  exactly one card above its holos — Dark Raichu 83/82, the first secret rare —
  and a raw maximum let that single card define the ceiling and demote all
  sixteen holos.
- It must be computed from `cardRarityCode()`, never raw `card.rc`. `HR` is a
  genuine collision: a 1999 "Rare Holo" and a 2024 gold Hyper Rare are both
  stored `HR`, and `_cardBasis` separates them by parsing the printed rarity
  string. Reading `rc` directly puts every WOTC set's ceiling at Hyper Rare.

The star bands ranked S-tier below A-tier for the same reason it took this long
to notice: the 3-star band accepted only `isA || isB`, so an S-tier character on
moderate desirability fell past the one band that excluded it and landed on 2
stars. Dark Charizard scored under Dark Dragonite in its own set.

Do not describe anything as failing to qualify as a "Secret Rare" — the official
product guide does not list it as a rarity tier.

## One price per grade, asked for in one place

`gradeLadderUSD(card, psa10USD, variant)` is the only answer to "what does a
PSA 7 go for" (`gradePriceUSD` for a single grade): your correction, Collectr,
PriceCharting, then an estimate marked `estimated`. Never multiply a PSA 10
price by `PSA_RATIOS` at a call site.

The ratio had spread to twelve places. The grading table, the eBay scan's fair
values, the price targets, the 5-year chart and the AI's card facts all priced
PSA 7 to 9 as a fixed share of the PSA 10 while the buy table read real sales.
On EX Legend Maker Mew ex (PSA 10 £68,104) the same page said a PSA 7 costs
£691 and that a raw copy coming back a PSA 7 makes £6,284.

An unsold grade is interpolated between its sold neighbours, or scaled from the
nearest sold one. The ratio straight from the PSA 10 is only used when the
PSA 10 is the only price there is. `computeHoldCore` passes `'unlimited'`
because it is print-blind.

## The score: a number out of 100, and what it is made of (Dec 2026)

**One function decides, `Pickups.confidence()` in `pickups.js`.** `confFor(card,
key, print, { market, pay })` asks it for a card. The ring, the verdict word, "Pay
up to", the ladder's Score column, pasted listings, Pickups and the phone alerts
all read it. Never work out odds, or a "good price", at a call site.

| Score | Colour | Word |
|---|---|---|
| 1–25 | red | Avoid |
| 26–50 | amber | Wait |
| 51–75 | green | Buy |
| 76+ | blue | Strong buy |

The bands and colours are the owner's. The score **is** the chance, in 100, that
the card sells in a year for more than was paid, after eBay's 12.8%. It is the
plain average of five real purchase years (`Pickups.BY_YEAR`, 2021 to 2025, by raw
/ PSA 1–9 / PSA 10), moved by the things below. `parts` lists every move and adds
up to the score, so the page can show the working. "Pay up to" is the price where
it stops being green (`greenPrice`).

Counted, because it held up on cards it had not seen (`WEIGH`):

- **Price paid against the going rate.** The biggest lever by far.
- **Slabs: cheap for its own other grades** (`cheapness`, against `LADDER`). Cheap
  PSA 10s jumped 25% within a year 46% of the time, dear ones 26%.
- **Raw: has risen less than the others.** Half weight: the evidence is 2025–26.
- **Demand for the Pokémon** (`_betFacts` fame). Half weight.
- Sets under a year old, raw cards that have just spiked, ten points off modern
  slabs (never tested) and five off cards that hardly sell.

Shown but **not** counted, because it predicted nothing: momentum, swings, copies
graded, sales pace, distance from the high, the card's own track record. Do not add
them back without a test on cards the numbers were not fitted to.

- On 10,344 held-out cases, amber made money 40% of the time, green 59%, blue 82%
  (`HITS`). If the weights change, measure these again and change the text.
- **The year decides more than the card.** In 2021 even the top band made money
  only about a third of the time. The page always shows all five years.
- **Hedging barely works across old cards**: they move together (0.7–0.8). The
  one-in-ten loss on a PSA 1–9 is 52%, three at once 49%, three bought six months
  apart 37%, one bought 20% cheaper 40% (`HEDGE`). `together(bets)` does this for
  the month's picks on Budget. Never tell the owner that more cards means less risk.

**`data/vintage-peers.js`** is what "other cards" means. `slabs`: 41 old holos with
sold prices for raw and PSA 7 to 10, moves, swing, worst fall, sales, PSA counts and
how often past buyers won. `raw`: 393 WOTC holos with a few dated prices since March
2024. Rounded, derived figures only; never commit a source's full price history.
It and `LADDER` are dated December 2026 and age: prices in it stop being used as
prices after 120 days (`_studyGradeUSD`), and `GET /vintage-raw` on the worker
refreshes the raw ones every three days. `betPeers(key)` joins the file with any
card opened here, and gives the ranks in brackets.

**A raw market price can be one odd sale.** 1st Edition Dark Charizard read $266 with
the cheapest copy at $900, and topped the graph as a bargain; 35 of the 393 raw rows
were like it. `Pickups.buyable(market, low)` drops a price when nobody sells within
half as much again. The worker applies it to `/vintage-raw` (readings marked `v: 2`;
the page ignores the rest), and those rows have `now` set to 0 in the data file, which
keeps them off the graph until a good reading comes. Apply it when remaking the file.

**The graph** (`renderVintageMap`). Up is the chance of a 25% rise in a year; across
is the rise so far, past year for slabs and since March 2024 for raw, because the
past year is what raw's chance is worked out from and would draw a straight line.
Top left is "Primed", bottom right "Already jumped". Dot colour is the score band.

## Raw or slab (Dec 2026)

**`gradingOdds(card, variant, rungs, rawUSD)` — what does a raw copy bought
unseen come back as?** PSA's counts from the price page, else the typical WOTC
split (`ERA_GRADE_SHARE`), else a labelled guess.

- PSA only sees copies someone chose to send, so 40% drop one grade. WOTC-era
  and 10-year-old cards take that step **twice**: with one, grading an average
  raw copy of those 41 cards returned 1.28 times its cost, which the market
  would have closed. Two brings it to 1.01.
- `_rawSellsLike`: where raw sells for a PSA 1–5 price, sellers know it is
  played, so the odds keep stepping down to match. Fossil Gengar raw sells at a
  PSA 2's price; PSA's counts alone would have called it a good submission.
- `slabOrRaw()` turns that into never / slab / close / grade.

`pc-facts-v1` (device-local, 400 cards) holds what `parsePCFacts()` reads off a
price page: PSA counts, sales per 90 days, three-month raw move. One page per
card per 30 days, only for cards being opened or refreshed. Never sweep the
catalogue for it. `node test-odds.mjs` covers the reader and the grading odds,
`test-pickups.mjs` the score, `test-vintage-raw.mjs` the raw price route.

## Pickups and phone alerts (Dec 2026)

`pickups.js` holds every rule, as plain functions with no DOM, network or
storage. The site loads it with a `<script>`, the worker imports it, the tests
import it. **A change to it needs the cache buster and a worker deploy**, or the
phone and the page will disagree. Nothing decides "is this a deal" anywhere else.

- `identify(card, title)` — is the title this card, one PSA grade, one print.
- `landed()` — what it costs in your hand. **eBay UK's Buy It Now price already
  includes the buyer's fee** (£312.70 is a £300 card); adding it again was a bug
  in `ebayDealVerdict`. Auctions still have it added.
- `rateFrom(collectr, print, key, fx)` — the going rate: the latest price or the
  middle of the last 90 days, whichever is lower.
- `assess(listing, rate)` → `alert | check | good | fair | over | none`.
- `labelCheck(card, grade, print, label)` — the photo's label against the title.
- `punt({ key, market, pay })` — the bet. `record()` — the track record.

**A title is not evidence.** On 3,439 live listings the three that looked
cheapest were an Unlimited Snorlax titled 1st Edition, a Japanese Charizard
titled 151 #199/165, and an ACE slab titled PSA 10. Only the photo showed it. So
`assess` cannot return `alert` until the label has been read. If the label cannot
be read the push still goes, and says to check the photo. Do not loosen this to
get more alerts: most days there should be none.

**Other sellers' prices are not a going rate.** The cheapest ask is typically
1.15 times the last sale and the second 1.33 times. Judged against each other,
ordinary listings look like bargains. A price that moved five times or fewer in
90 days needs 10 points more off, because it hardly ever sells.

**The bet** (`punt`) turns a gambler's checks into card ones: win chance, average
result, one-in-ten loss, stake. The stake is a quarter of the Kelly figure, and
never so much that a one-in-ten result costs over a twentieth of the year's card
budget. Plain Kelly says bet everything, which is what a small sample does to it. It
leaves out the best year, because 2025 alone carries the average.

**The worker's scan** (`handleAlertScan`, every 15 minutes): the newest PSA
vintage slabs, plus three watched cards in full so price cuts are caught. Each
listing is judged once per price. A candidate then gets a fresh Collectr price, a
seller check, and the label. Everything that costs money has a daily cap in
`ALERT_CAPS`. Nothing is sent from 23:00 to 07:00 London time; overnight finds go
at 07:00. Free-plan limits it is built around: 50 outside calls and 10 ms of CPU a
run, 1,000 KV writes a day. `cards` come from the phone (`alertsSend`), because
the worker has no catalogue.

**The app side** is `AlertsBridge.swift`; the messages are listed at its top.
Apple's token
usually arrives while the watchlist is still being sent, so `alertsSend()` sends
again afterwards; dropping it left the worker with no phone. Until every step is
done, More > Settings > Alerts lists which one is missing.
`alertsLocal()` runs inside `pkmBackgroundRefresh` and announces a watched card
that has reached its target, which needs neither the worker nor a push key.

`test-pickups.mjs` has the real listings that fooled the titles.
`test-alerts.mjs` runs the scan and the push with every service stubbed.

## Popularity is a vote, and the vote is counted

A character collectors keep buying is a character the Pokemon Company keeps
printing, and the model only ever had one side of that. `getCharacterMultiplier`
returned 1.6 for Charizard whether the card was printed in 1999 or 2026.

For a closed print run that is right — no more will be made, and every new
Charizard sends collectors back to the original. For a card printed into a live
market it is inverted: the same popularity is what guarantees more supply of
that character next set. Japanese 151 is the case in miniature — $180, then $60
when the reprint landed, and two years to recover, with nothing about the card
having changed.

`_reprintPressure()` counts printings of a species in the last 5 years against
the busiest species, read from the catalogue rather than a hand-kept list.
`getCharacterMultiplier(name, card)` tapers the premium — never the base — by
that pressure scaled by how far the card sits inside a 20-year window. Vintage
is untouched; Charizard ex in 151 goes 1.60 to 1.34.

**Pass the card.** The second argument is what enables the taper; called with
the name alone it silently returns the old flat premium, which is the bug it
was written to fix. All six call sites pass it.

**Count the species, not the card name.** `_canonSpecies()` collapses "Mega
Charizard X ex", "Charizard ex" and "Dark Charizard" onto `charizard` via the
tier table. Keyed on the raw extracted name they were three separate species and
Charizard measured 0.11 pressure while being the most reprinted character in the
game.

## Gold, Silver, Bronze: three answers, not three ranks of the same answer

The Strategy and Overview tables mark medals in words (Best grade, Step up or
Alternative, Cheapest way in) instead of the old Best pick / Collector pick pair.
`_medalPicks()` computes them; `bestLongTermPick` is untouched underneath,
because Ideas (By grade) and the home signal still read it.

- **Gold — best grade.** Named that because the score, not the medal, says buy.
  The route clearing the 5-year opportunity-cost bar when
  one does, otherwise the strongest rung below the biggest cliff. Gold is
  **comparative**: on a card where nothing clears the bar it still marks the
  best way in, and the tooltip says so. It must never read as an endorsement of
  a return that is not there.
- **Bronze — just want the card.** The cheapest sensible entry; the old
  Collector pick rule. It is the floor of the board, and falls back to the
  cheapest row when the collector rule returns Gold itself.
- **Silver — the other one worth knowing about.** Deliberately **not** boxed in
  by price. A dearer row that is still trending, or still carries a margin, is
  worth naming: on Dark Dragonite that is PSA 10 at £7,458 and +30% against a
  £541 Gold. The tooltip switches to "the step up" when Silver sits above Gold,
  so a stretch option never reads as the safe one.

All three are awarded whenever the board has three real rows. The single floor
is that **Silver never undercuts Bronze** — being the cheap way in is Bronze's
job, and without it Silver took Base Charizard's PSA 2 at £194 and 0%, below
Bronze on price and under it on return, which is an alternative to nothing.

Earlier attempts boxed Silver in and each was wrong in a different direction —
capped by price it took PSA 2 below Bronze; banded strictly between Bronze and
Gold it took a rung costing more than Bronze and returning less. The rule that
holds is a floor, not a band.

A tile never carries two medals. A card with fewer than three priced rows gets
fewer than three medals: estimated prices are never medalled, so a cheap card
whose grades are mostly unpriced shows two and that is the honest answer.

## The print selector has three places to lose the print, and had lost it in all three

Selecting 1st Edition left every PSA tile on Unlimited pricing. Three separate
causes, each of which alone was enough:

1. **`renderHoldStrategy` dropped the print when PriceCharting had no row for
   it.** The variant block falls back with `_holdStratVariant = 'unlimited'`,
   and that ran *before* the Collectr block below read the same variable — so
   Collectr's per-print prices were never consulted. The fallback now fires
   only when no source can price the print, Collectr included.
2. **`switchMarketPCVariant` returned early on a PriceCharting miss**, before
   reaching `renderHoldStrategy`. A print PriceCharting has never carried is
   exactly the case where Collectr matters most, and it was the one case where
   nothing re-rendered.
3. **The switch awaited PriceCharting before rendering anything.** That fetch
   walks the whole proxy chain and can run for tens of seconds on a miss, so
   the tiles sat on Unlimited with the new print shown as selected. The print
   is now applied from Collectr immediately and PriceCharting refines it when
   it lands.

On Dark Dragonite the difference is not cosmetic: PSA 10 reads £17,389 as 1st
Edition against £7,458 Unlimited, and PSA 8 £673 against £259. **Any new
print-dependent panel must render from Collectr first and treat PriceCharting
as an enrichment**, never as the gate on whether the print exists.

## Collectr must not live inside the live-price panel's content block

`#collectrRow` sat inside `#livePriceContent`, which is hidden while prices load
and hidden again on failure. So whenever PriceCharting was slow or had no match,
Collectr vanished from the page entirely — on exactly the cards it was there to
price. It now sits beside the PSA block, outside that container, and survives
any price outcome. The PSA block was already outside, which is why it stayed
visible while Collectr disappeared.

The lookup is also bounded by `LIVE_PRICE_TIMEOUT_MS` (15s). A card with no
PriceCharting entry at all — every newly added set — makes the search try every
proxy in turn, each with its own timeout, so the panel would otherwise spin
indefinitely with no error and no end.

## Card art and set logos moved host partway through the catalogue

`images.pokemontcg.io` 404s for every set from **Ascended Heroes (me2pt5)
onwards** — logo, symbol and card art alike. Those sets are served from
`images.scrydex.com`, keyed by id rather than set + number:

- logo: `https://images.scrydex.com/pokemon/<setId>-logo/logo`
- card: `https://images.scrydex.com/pokemon/<cardId>/<small|large>`

`sets-db.js` carries a `logo` field **only where it deviates** from the old
pattern, so the exceptions are visible in one place instead of being a list to
maintain. `setLogoUrl()` and `setUsesScrydex()` are the only two questions to
ask; `scrydexCardImg()` builds card art. Six sets deviate today. Do not
hardcode either host at a new call site — there were six such sites and every
one of them broke silently, showing a text fallback rather than an error.

**The data files are cache-busted too, as of `20261011e`.** `data/cards-db.js`,
`data/sets-db.js` and `data/pokedex-db.js` were loaded with no `?v=` at all, so
adding cards shipped to nobody: GitHub Pages kept serving the old catalogue
indefinitely. Both the `<script src>` and the `<link rel="preload">` carry the
buster — they must match, or the preload fetches a second, uncached copy.

## Built-in prices (refreshed 22/12/2026)

`node tools/refresh-prices.mjs` re-prices the whole catalogue in half a minute
from TCGplayer's daily file (tcgcsv.com, free, no key) and stamps
`CARD_DB_RAW.asOf`. Then bump the cache buster. `--dry` writes nothing, `--report
x.json` lists every move, `--fill x.json` supplies prices where TCGplayer has no
sale. Read the big movers it prints before publishing.

- **Matched by set, number and name.** 24,942 of 26,605 cards. Japanese
  sets before 2001's VS had no card numbers, so 780 cards there cannot be matched: leave them.
- **The ordinary print** (`mainPrint`): Unlimited, not reverse holo or 1st Edition.
  The first import took whichever came first, which put reverse holo prices on
  thousands of commons (Legendary Collection Squirtle was $409 for a $5 card).
- **A market price can be a stray.** Legend Maker Mew ex read $1.45 with the cheapest
  copy listed at $975. It is ignored only when our last price disagrees too, because
  silly listings are as common (a Bunnelby listed at $207,013).
- **It is a near mint price.** PriceCharting's raw figure averages played copies, so
  on old holos it is often less than half. That is a difference, not a mismatch.
- **PSA 10 prices (`t`) have no free bulk source.** 1,521 came from the worker's own
  stored rows (July to December 2026), the rest are from about March 2026. Do not
  scale them by the raw move: tested, it was no closer than leaving them.

**Raw by condition (NM, LP, MP, HP).** `Pickups.RAW_SHARE` holds what each condition is
worth as a share of near mint, by the card's age, and `rawByCondition()` applies it:
one line under the raw price on every card, a table on Strategy, and the price a raw
listing is judged against (`conditionOf()` reads the seller's claim; no claim means the
usual raw copy of that age). Measured on 131 cards' asking prices on eBay, 22/12/2026.
On cards left out it was typically 19% off for LP, 24% for MP and 34% for HP, so they
are always marked `~`. HP on cards since 2020 is a guess: too few turn up. Nothing is shown under
£3, or for a card with no date. A bare "HP" next to a number is hit points.

**The newest price wins, wherever it came from.** pokemontcg.io's TCGplayer prices
stopped in October 2026, and PriceCharting has refused the worker (403) since about
15 December, so its D1 rows are ageing. `fetchLivePriceEN` prefers the catalogue
unless the API is newer, and `_storedRow` drops a stored raw price over 30 days
old (its PSA prices stay). Stamping old rows as fetched today is how July prices
were shown as live. A new `asOf` also makes each device re-read its watchlist and
recent cards once (`prices-as-of-v1`, device-local).

## A new set arrives with no prices and no pull odds

pokemontcg.io lists a set's cards within days of release but carries no
TCGplayer or Cardmarket prices for them for some time (run the price tool above:
tcgcsv.com usually has them) — all 433 cards added for
Chaos Rising, Pitch Black and 30th Celebration came in at `p: 0`. Anything
ranking by price simply skips them until prices appear; don't paper over the
gap with an estimate.

**Rarity strings are matched case-insensitively.** The importer's map was
case-sensitive, so `"Illustration rare"` and `"Special illustration rare"` —
the spelling used on Japanese sets — fell through to the empty code on 158
Black Bolt and White Flare cards. `cardRarityCode()` parses the printed string
and so papered over it, which is why it went unnoticed; the stored `rc` was
still wrong for anything reading it raw. Two genuinely new rarities arrived
with 30th Celebration and were mapped deliberately, not by pattern: **Pikachu
Rare** (30 cards, one per pack) to `R`, and **Futuristic Rare** (2 cards) to
`UR`. Neither is an illustration rare.

## A pasted listing is not necessarily the card on screen

`ebayIdentityCheck()` runs before anything is priced, and it exists because the
first end-to-end test produced three confident false positives out of four real
listings:

- **"Dark Dragonite 5/82 Pokemon Extended Artwork"** — a custom proxy, not a
  card. Priced raw at £23 against a £153 ceiling: "strong buy".
- **"Dark Dragonite … 22/82 … PSA 1"** and **"DARK DRAGONITE #22"** — Team Rocket
  printed Dark Dragonite twice, **5/82 holo** and **22/82 non-holo**. The
  non-holos were priced against the holo's ladder.

So: reject proxy wording (`EBAY_PROXY_WORDS`), and reject any title whose card
number does not match `card.cn`. The number is the reliable discriminator — a
set printing the same Pokemon twice is common and the prints are not worth the
same. A mismatch renders as a red "Not this card" block, never a verdict.

**The ceiling must come from the rendered tiles, not be recomputed.**
`computeHoldCore` is print-blind — it always prices Unlimited — so rebuilding a
ceiling "with the same helper" quoted £365 against a 1st Edition PSA 8 tile
reading £543 on the same screen, turning a listing 29% over into one 92% over.
`ebayMaxBuyFor` reads `_renderedStrategies`, which `renderHoldStrategy` sets
with `buyAllInGBP` already computed for the selected print. Using the same
formula is not the same as using the same number.

Max bid is not the max buy. The ceiling is all-in; a bid has postage and the
buyer fee stacked on top of it, so the bid ceiling is the all-in ceiling with
those taken back off.

## Speed: what made it slow, so it does not come back

Measured in headless Chromium at 390 × 844 with 4× CPU throttling: main-thread
blocking in the first 12 seconds went from 11.2s to 2.6s, and an idle page
went from rendering 60 frames a second to none. The causes were few and each
was invisible in normal use:

- **Per-card helpers that redo global work.** `_prefersSlab()` rebuilt the
  vintage set lists — one of which walks the whole 26k index — for every card.
  `_vintageSets()` / `_vintageJPSets()` are memoised now; so are name parsing
  (`extractPokemonName`, `_charTierFor`) and the small override stores
  (`_lsJSON()`, invalidated by a `Storage.prototype` patch). Anything called
  from `computeHoldCore` or `computeSignal` runs thousands of times per Home
  build: it must not sort, scan the catalogue, or `JSON.parse` localStorage.
- **One catalogue scan, at idle.** `buildAllHomeRecos()` feeds Home, Ideas
  and Budget. Top Picks used to run its own, synchronously, before first
  paint. They all share `_recoCached`; `_recoBuildPending` stops
  startup paths queueing several. Only the Refresh button builds on the spot.
- **Nothing may animate while invisible.** The faded-out loading overlay kept
  its spinner running, and an SVG `<animate>` on the hidden PokeKnow page kept
  SMIL's clock running — each forced a frame 60 times a second on every page.
  Hide with `visibility`/`display`, not opacity alone, and never use SMIL.
- **Do not pin compositor layers.** `animation-fill-mode: both` on entry
  animations, `will-change` on `.pkm-page-in`, and `translateZ(0)` on every
  card image each kept a layer alive permanently — the whole page, every home
  panel, one per card. Entry animations fill `backwards`; no layer hacks.
- **No backdrop-filter inside a backdrop-filtered panel.** It can only blur
  the panel's own fill. See the end of style.css.
- **The daily refresh is the watchlist plus recently opened cards** (owner's
  decision, Dec 2026): `_dailyRefreshIds()`, once after 06:00 GMT, last 100
  opened. It used to walk all 26k cards from the phone at several requests
  each, and closing the app threw the result away. Never put the catalogue back
  in it. Cards outside it are priced by the worker (`fetchBatchPrices`) or on
  opening. `_priceCache` is memory only except for these cards, which are kept
  in `daily-prices-v1` (device-local). An empty list, or being offline, must
  not mark the day as done, or a new device skips its first refresh.
- **Don't rebuild what has not changed.** The Pokédex grid (1,025 cells) is
  skipped on revisit via `_pdxGridSig()`, and its cells use
  `content-visibility: auto`. `go()` must not force a layout (`offsetWidth`).

## Common pitfalls (do not repeat)

- **Worker secrets** (`EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET`) are set in the
  Cloudflare dashboard under Workers → pokemon-marketplace → Settings → Variables.
  Do not put them in `wrangler.toml` or commit them.
- **Don't fetch a card image from `pokemontcg.io` without graceful
  fallback.** Many JP cards have no image; show a placeholder.
- **Don't store API keys in the client.** All third-party API calls go
  through the worker so secrets stay on the worker side.
- **Don't change pair-code format** without updating both the worker
  regex and the client generator. Current contract: 16–64 chars of `[A-Za-z0-9_-]`.
- **Don't ship without bumping the cache buster.** GitHub Pages caches
  aggressively; users will see stale code for hours otherwise.

---

## How to find what changed recently

```bash
git log --oneline -20                          # recent commits
git log --stat -1                              # last commit's files
grep -n "TODO\|FIXME\|XXX" app.js              # outstanding notes
```

---

## Card valuation methodology

Apply this framework any time the app evaluates whether a specific card/grade
is a good deal. It governs Hold Strategy AI analysis, Vintage grade picks,
and any "value" label surfaced in the UI.

### 1. Liquidity gates everything else

Before trusting any market-value figure, check two numbers at the target grade:
- **Population** (PSA pop report)
- **Sales count** in the trailing 90 days

Thresholds:
- **Thick data** (15+ sales/quarter, pop typically 700+): trust the aggregator average. Below-average pricing is a real signal.
- **Thin data** (under ~5 sales/quarter, or pop under ~200–300 at that grade): the mark is a rough guide only. A "value" built on 2–3 sales can be an outlier either direction. Widen out to the full sold range before drawing conclusions.

Never present a single "market value" number without stating which bucket it falls in.

### 2. Use the range, not the point estimate

Every aggregator value is roughly the midpoint of a spread. Pull low / average / high
from recent sales.
- Paying near the average = fair, not a deal.
- Paying in the bottom third of the observed range = a genuine deal.
- A price "below the mark" that's still above the low of the range isn't automatically cheap.

### 3. Check direction before treating "below mark" as good

A trailing average lags real-time price action.
- Below mark + flat/rising trend = real discount.
- Below mark + falling trend (negative % over 30–90 days) = the market catching down to where asks already are, not a bargain.
- Always surface the 30/90-day % change alongside any "below market" claim.

### 4. Grade-ladder check

Compare the % price step from the target grade to the grade above it, for the SAME card.
- Small step (e.g. under ~25%) → the lower grade is the value play, no reason to reach.
- Large step (50%+) → that's a real wall. Don't pay to cross it unless the higher grade is specifically the goal.

### 5. Mid-grade population dilution risk (grades 5–7 specifically)

Low pop in mid-grade vintage is often an artifact of low submission volume when the card
was cheap, not true scarcity — as prices rise, more raw copies get graded and land in
that band, diluting it. This is the biggest risk to any mid-grade thesis and it moves
*before* price does.
- Track population quarterly on anything held.
- Flag if pop at the target grade has grown meaningfully since purchase — that's an early warning, not a lagging indicator.

### 6. Card selection: signature card + budget-tier fit

- For any character, identify the **defining vintage appearance** — the card most associated with that Pokémon (e.g. Fossil 1st Ed Gengar 5/62). A low grade of a non-defining/filler card carries no character premium. A low grade of the defining card retains it.
- Flag characters with **no true vintage holo in the main WOTC sets** (Pikachu, Mew are known examples) — their vintage chases are promos/trophy cards, a different market (thin comps, higher counterfeit risk). Don't apply the same framework without a caveat.
- Flag when a character's entry price at the target grade band is an **order of magnitude off** the rest of a target list (e.g. 1st Ed Charizard vs. everything else at PSA 5–7). That's a signal to either substitute a cheaper print variant (Shadowless/Unlimited) or accept a different grade tier for that one card — not to silently force-fit it into the same budget.

### 7. Cross-grade optimizer — pick the smartest grade, not just judge one

Everything above evaluates a single grade. This step compares ALL grades of the same
card against each other to find where the smart money actually sits.

**Build the full curve.** For a candidate card, pull grades 1–10 (whatever has
population/sales data) and record per grade: pop, sales count (90d), avg/low/high sold,
30–90d trend, and a confidence label (thick/thin, from Section 1).

**Compute the step to the next grade up**, using average sold price:
- `step% = (avg[grade+1] - avg[grade]) / avg[grade]`
- Classify each step: **compressed** (<25%), **moderate** (25–50%), **wall** (50%+).

**Locate the walls.** Walk the curve from grade 10 down to grade 1. The first wall you
hit going down is the natural ceiling of "value" pricing — everything above it is paying
for the grade itself; everything at or just below it is paying mostly for the card.

**Candidate grades = the grade sitting directly below each wall**, filtered by:
- Confidence: thick data only. A cheap grade with 2 sales a year isn't a smart buy, it's an unverifiable one — flag but don't recommend it as the pick.
- Trend: exclude candidates on a falling trend unless the fall looks like it's bottoming against the grade below (check that grade's price hasn't also dropped).
- Budget: filter to the stated ceiling before ranking, not after.

**Rank survivors** by how close a realistic buy sits to the bottom of that grade's sold
range (Section 2), then by step size of the wall directly above them (bigger wall = more
value left on the table by not reaching one grade higher).

**Output format — always show the full curve, never just the winner:**

| Grade | Pop | Sales/90d | Avg | Range | Trend | Step to next | Confidence |
|---|---|---|---|---|---|---|---|

Then state the recommended grade(s) with the specific reasoning (which wall, what
confidence, what trend) — so the pick is auditable, not a black box. If two grades are
close calls, present both and say why, rather than forcing a single answer.

**Implementation:** `_ladderValueRung()` in `app.js` is the single walk — it
takes the grade strategies plus an `accept` predicate and returns the rung below
a wall, stepping further whenever `accept` rejects one (budget, ROI hurdle).
Both `_pickBestLTP()` (Best pick) and `_pickCollectorEntry()` (Collector pick)
go through it, so the two badges cannot drift apart.

The two badges take **opposite ends of the candidate list**, which is why
`opts.lowest` exists. Section 7 names the grade below *each* wall as a
candidate: Best pick is an investment call and takes the highest grade before
the cliff, while Collector pick answers "I want this card, what is the sensible
way to own it" and must not pay to cross a wall it has no reason to cross. On
1st Ed Dark Dragonite the walls are PSA 8→9 at +115% and PSA 9→10 at +783%;
taking the top one for both recommended PSA 9 at £1,161 over PSA 8 at £541.

**Grading your own copy competes on arithmetic, not era.**
`_gradingBreakEven()` finds the lowest grade whose slab is worth at least what
the submission cost — below it you paid more than the card you ended up with.
Every grade above it must cover the cost as well: a PSA 1 can outsell a PSA 4
because someone wanted the oddity.
`_gradingBeatsBuying()` then requires **90%+ odds of reaching that grade**. It
asks `slabOrRaw()`, the same function that writes the sentence on the card page,
so a medal cannot recommend a route the sentence advises against.

**The odds must be known, on every card.** `gradingOdds()` says where its odds
come from in `src`, and only `yours` (typed), `counts` (PSA's own) and
`catalogue` may win a medal. `era` and `assumed` are typical figures and never
do. An 18% default gem rate used to stand in silently, so Ancient Mew was
recommended for grading on a guess.

Test the break-even grade, not the median. The median only says you are more
likely to win than lose, which is the wrong bar for a badge that means "this is
the sensible way to own it": on 1st Ed Dark Dragonite it passed a route needing
PSA 8 to avoid a loss, with a 14% chance of landing below that, a four-to-six
week wait and no refund. The tile now prints "Break-even PSA 8 · 87% odds" so
the line is visible rather than implied, amber when the odds miss the bar.

The result is print-sensitive and should be: a 1st Ed PSA 8 costs £541 against
a £439 submission, an Unlimited one £254. Do not re-add a blanket "vintage never
grades" rule — it threw the route away where a good gem rate made it the cheaper
way in.

**Otherwise, vintage buys a slab, not a submission.** `_prefersSlab()` marks WOTC-era sets
and `_slabOnlyCandidates()` keeps raw and buy-raw-and-grade out of both picks
there. Buying raw to chase a grade carries the condition risk twice over on a
twenty-year-old card, and on a harsh-grading set where most raw copies land
PSA 7 or below, hunting a clean copy to reach a grade you could have bought
outright is effort spent to arrive where you started. A raw copy already held
is exempt — its condition is known, so "Keep Raw" stays a legitimate answer. Do not
rank grades against each other by any other means: ranking them by
`riskAdjusted` minus `ltpCapitalPenalty()` decided the pick on where a price
fell against hardcoded band edges rather than on the card's own curve — on 1st
Ed Dark Charizard it returned PSA 7 over PSA 8 despite PSA 8 leading on both ROI
and risk-adjusted return, because £938 crossed the £800 band. That scoring now
only settles graded-vs-raw, where there is no ladder to walk.

**Common outcome to expect:** the smart pick is very often NOT the cheapest grade
available. A pop-5000 PSA 3 might be cheap but sits on a compressed part of the curve
with no wall above it — no value being left behind by buying the 4 or 5 instead. The
best pick is the highest grade before a real price cliff, not the lowest price on the
sheet.

### 8. Trade / dealer-offer math

When evaluating a trade-in or dealer percentage (e.g. "80% of value"):
1. **Establish the base first, before the rate.** A dealer's own conservative estimate vs. an inflated aggregator mark changes the real outcome far more than the % does.
2. **Benchmark against a private sale net of fees** (~87% after ~13% marketplace fees) as the do-it-yourself baseline. The trade only wins if it beats that after accounting for any base-price haircut — otherwise it's convenience, not value.
3. On illiquid, thin-data cards specifically, trading away at a mark you believe is optimistic can beat a private sale — you're converting an uncertain number into guaranteed value. This is the one case where taking the mark at face value is correctly cautious rather than naive.

### Per-card checklist

For any card the tool evaluates, output:
1. Full grade curve (Section 7): pop, sales, avg/range, trend, confidence — per grade
2. Walls identified and the recommended grade(s) below them
3. Is this the character's defining vintage card? Does a true vintage holo exist at all?
4. Does the recommended grade's price fit the stated budget band, or does this card need a different set/print/grade to fit?
5. If evaluating a specific listing, its trade math (Section 8) if a trade is on the table

Don't collapse this into a single "good deal / bad deal" verdict — surface the curve and
let the confidence level (thick vs. thin data) at each grade determine how much weight
the recommendation should carry.

---

## Contact

If something in this file is wrong or out of date, update it in the same
commit as the code change. The owner reviews `CLAUDE.md` deltas in PR /
commit diffs.
