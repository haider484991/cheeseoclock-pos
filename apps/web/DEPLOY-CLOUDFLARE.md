# Cheese O'Clock's website on Cloudflare Workers

**Since 27 Oct 2026, 11:20 UTC, the live site (www.cheeseoclock.net and the bare domain) is the Cloudflare Worker**
(Workers Paid, $5 a month). The same code still builds on Vercel from main, but Vercel only answers people whose DNS
still asks Namecheap's old nameservers (gone by about 29 Oct). On Vercel nothing changes: the Cloudflare parts switch
on only inside the Worker's entry.

⚠ **A push to main no longer reaches the live site.** Deploy the Worker (below) to put a change live.

## What is where

| Piece | Where |
|---|---|
| The addresses | DNS is on Cloudflare (zone cheeseoclock.net, Free plan, nameservers bill/mallory). Worker routes `www.cheeseoclock.net/*` and `cheeseoclock.net/*` sit on the zone's two records, which stay as they were (A 216.198.79.1, CNAME www → Vercel) but are proxied. They are routes, not custom domains: Cloudflare will not put a custom domain over an existing record, and deleting the records first leaves the names missing for a moment, which resolvers then remember for up to 30 minutes |
| The zone's settings | HSTS `max-age=63072000` (as Vercel). ECH off (Pakistani ISPs reset ECH connections). Automatic HTTPS Rewrites, Email Obfuscation, Rocket Loader, Speed Brain and Browser Integrity Check are off, and the security level is essentially off. No bot or AI-crawler blocking and no managed robots.txt, so the pages reach search engines exactly as the Worker sends them |
| Email | contact@cheeseoclock.net → cheeseoclock110@gmail.com through Cloudflare Email Routing (Namecheap's Redirect Email stopped with its DNS) |
| The Worker's entry | `cloudflare/worker.mjs`: a scope per request (lib/db.ts keeps that request's own database pool there; `@vercel/functions` waitUntil reaches `ctx.waitUntil`), Hyperdrive's address as `DATABASE_URL`, the bare domain and plain http sent to `https://www.cheeseoclock.net` by a 308 (as Vercel does), Vercel's browser `Cache-Control` for answers meant for a CDN, workers.dev never indexed |
| The kept pages (ISR) | `cloudflare/open-next.config.ts`: Workers KV for the pages and for `revalidatePath`'s tags, regeneration as a request of the Worker to itself |
| The Workers | `cloudflare/wrangler.production.jsonc` (`cheeseoclock`, the live database) and `cloudflare/wrangler.test.jsonc` (`cheeseoclock-test`, a copy: Supabase schema `cftest`) |
| The database | Hyperdrive `cheeseoclock-db` → the website's own login through Supabase's session pooler, no query caching, about 5 connections. A Worker cannot reach Supabase itself: Supabase's certificate is from its own root CA, and a Worker's TLS verifies against public ones |
| The till's cloud copies | The private R2 bucket `cheeseoclock-till-backups` (test: `cheeseoclock-till-backups-test`), bound as `TILL_BACKUPS` and handed to lib/backup-objects.ts by `cloudflare/worker.mjs`: the same names as Vercel's Blob store, out of the database, so a database outage does not take them down. Copies still in the database stay listed. On the way back to Vercel the till writes to the Blob store again and the bucket's copies are not listed there |

## Build and deploy

```bash
node apps/web/scripts/build-cloudflare.mjs production --db-url-file "<file holding the database address>" --deploy
```

It builds in a throwaway copy under the temp folder, never in this checkout (on Windows the OpenNext build leaves
junctions pointing at the real packages, and a delete that follows one empties them). The top of the script lists what
the copy changes. The production build needs `NEXT_PUBLIC_META_PIXEL_ID` in the shell, as Vercel's build has it.

Secrets are set once on the Worker (they survive deploys) with `npx wrangler secret bulk <file.json>` from the build
copy's `apps/web`; the list is in `cloudflare/wrangler.production.jsonc`.

## Measured (27 Oct 2026)

- The test Worker: 225 of 225 checks pass: every page, an order from checkout to delivered, the till's calls, the
  dashboard, Meta's webhook.
- CPU per request: median 60 ms, at most about 1 s (the share images). The free plan (10 ms) cut about 1 request in 5;
  Workers Paid with `limits.cpu_ms` 30000 none. A Worker made before the upgrade was still cut at 50 ms until that line.
- The live Worker against Vercel: 24 of 26 paths the same for search engines (title, description, canonical, robots,
  Open Graph, JSON-LD, h1, robots.txt, the sitemap, the redirects); only the 404 pages' canonical differs.

## The way back

Both ways are instant and leave no moment without an address. Vercel keeps deploying from main and reads the same
database with the same till secret.

- In Cloudflare → Workers routes, delete the two routes: Cloudflare then passes requests to the records' target, Vercel.
- Or set the two records back to DNS only (grey cloud): Cloudflare's DNS then answers with Vercel's addresses again.

## Rewards app

The rewards app's API (`/api/app/v1/*`), its WhatsApp sign-in (inside the WhatsApp webhook), its hook on the till's
status pushes and its nightly job ship inside this Worker (packages/rewards-server, wired in `src/lib/rewards`). Until
the secret and the migration below are in place, only `/api/app/v1` answers 503 and the rest of the site is unchanged.

**Secrets** (per Worker, with `npx wrangler secret bulk <file.json>`; a different hash secret on `cheeseoclock-test`):

| Name | What |
|---|---|
| `REWARDS_HASH_SECRET` | 32+ random characters (e.g. `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`). It keys every phone, device and code hash and every session. **Never rotate it after launch** (everyone is signed out and the one-welcome-per-phone links break); keep an offline copy |
| `REWARDS_OWNER_PHONES` | Comma-separated `+923XXXXXXXXX`. Empty in production: the owner works in the dashboard |
| `REWARDS_REVIEW_PHONES` | The Play review phones, comma-separated `+923XXXXXXXXX`; may be empty. Never an owner phone |
| `REWARDS_REFERRAL_BASE` | Optional plain var; default `https://www.cheeseoclock.net/r/` |
| `ANDROID_APP_CERT_SHA256` | Plain var for `/.well-known/assetlinks.json`: the app's signing certificates' SHA-256, comma-separated (colon-hex or 64 hex), **both** Play's app-signing key (Play Console, App integrity) and the upload key. Unset = `[]`, and Android then never opens `/r/<code>` links in the app. Set it **before the first closed-test install**: Android checks once, at install or update |

SMS sign-in and Spin & Win stay off; nothing here switches them on.

**Migration** (`packages/rewards-server/migrations/0001_rewards.sql`: 17 `rw_` tables and one foreign key to
`web_orders`). Only with the user's OK, and only **outside shop hours (1 PM to 1 AM PKT)**: the foreign key briefly
locks `web_orders` (the file gives up after 3 s). Run it as **cheeseoclock_web**, the role that owns the shop's tables
(the file switches to that role and stops under any other); never through the Supabase MCP `apply_migration` or the
SQL editor, which run as postgres inside their own transaction:

```bash
psql "<the live database address>" -v ON_ERROR_STOP=1 -f packages/rewards-server/migrations/0001_rewards.sql
# or, on a PC without psql (the site's own postgres.js; the address stays in its file):
node apps/web/scripts/run-sql-file.mjs --db-url-file <file with the live address> packages/rewards-server/migrations/0001_rewards.sql
```

The file is safe to run twice (every table and index is created only if missing).

Run it on the test copy first. The test copy's tables belong to `cheeseoclock_cftest` in schema `cftest`: make its
copy of the file with the role and the schema line changed (nothing else; the tool stops if either is not found):

```bash
node packages/rewards-server/migrations/for-schema.mjs packages/rewards-server/migrations/0001_rewards.sql   --role cheeseoclock_cftest --schema cftest > rewards-cftest.sql
psql "<the test copy's database address>" -v ON_ERROR_STOP=1 -f rewards-cftest.sql
# or: node apps/web/scripts/run-sql-file.mjs --db-url-file <file with the test copy's address> rewards-cftest.sql
```

**Cron**: `triggers.crons` `0 21 * * *` (02:00 in Karachi) in both wrangler files runs the nightly job
(`cloudflare/worker.mjs` `scheduled` → `/api/app/internal/nightly`, 404 to anything but the cron). It settles app
orders the till's hook missed, prunes old sign-ins and runs levels and lapses, then writes every `rw_` table as JSONL to
the private bucket under `rewards-export/<UTC date>/`, keeping 30 days. Expiry reminders are counted, never sent.

**Rollback**:
- Code: deploy the previous build (the routes are new; the till-status hook and the cron do nothing without the
  tables). A "CHEESE 1234"-shaped WhatsApp text to the shop's number is swallowed (not in the inbox, no
  auto-reply) only when it is sign-in traffic: its number started a WhatsApp sign-in in the app in the last 30
  minutes. Any other such text, and every text before the secret and the migration exist, goes on as before. To stop the cron, deploy with
  `"triggers": { "crons": [] }` in the wrangler file: removing the `triggers` key leaves the schedule running (wrangler
  only changes the schedule when `crons` is given). A rollback to a build from before the rewards app needs the same
  `"crons": []` in that build's wrangler file, or the cron goes on calling a Worker with no `scheduled` handler.
- Before launch: `packages/rewards-server/migrations/0001_rewards.down.sql`, the same way as the migration (export the
  data first: it drops every `rw_` table).
- After launch: never the down file. Switch rewards off in the dashboard's settings (`rewardsEnabled` false); customers'
  Cheese Cash stays in the ledger.

### App credit (phase 2: Cheese Cash on the till's bill)

The rewards server takes an order's Cheese Cash off **after tax** (`web_orders.total_cents` is what is left to pay,
`web_orders.app_credit_cents` the credit). A till that bills it announces `app_credit` in its heartbeat
(`store_status.app_credit`); only then may customers spend (`appCreditBilled`), and the bridge hands an order with
credit only to a till whose own pull says `bills=app_credit`. An older till keeps spending off and never imports a
credit order; one nobody takes expires after 45 minutes and the credit goes back (the nightly job expires any left
overnight that no till claimed). One a till claimed is expired only by that till's own poll, which first re-acks what it
imported (3 days for a credit order), so an order already billed with the credit off is never cancelled under it. A
full refund after delivery (the till pushes `cancelled` once more and records `refund_told`) gives an app order's
Cheese Cash back and takes its cashback back, while the customer's tracker stays delivered; a part refund gives money
only. Contract:
`packages/shared-types/src/web-bridge.ts` APP CREDIT.

**Migration** `packages/rewards-server/migrations/0002_app_credit.sql` (two columns, schema version 2), exactly like
0001: only with the user's OK, outside shop hours, as cheeseoclock_web, test copy first (`for-schema.mjs
0002_app_credit.sql --role cheeseoclock_cftest --schema cftest`). **Run it before the Worker deploy**: the website adds
both columns on demand too, but that path has no lock timeout.

**Order**: migration → Worker deploy (nothing changes while the till is older; the level names Crispy Signature, Cheesy
Star and Crown Crust go live) → the till release that announces `app_credit` (every polling till) → the Spend switch
says "The till puts Cheese Cash on the bill" → the owner switches on Spend, then Welcome gift, Refer & Earn and Sorry
credit. Spin & Win (accepted by the owner on 8 Dec 2026, `REWARDS_SPIN_CLEARED` set) counts as on only while Cheese
Cash can be spent.

**Profile and birthday gift** (`packages/rewards-server/migrations/0003_profile.sql`: four nullable `rw_customers`
columns for birthday day and month, when it was saved, and type of work; two CHECKs; the ledger reason `birthday`;
schema version 3). Same rules as 0002: only with the user's OK, outside shop hours, as cheeseoclock_web, test copy first
(`for-schema.mjs 0003_profile.sql --role cheeseoclock_cftest --schema cftest`). **Run it before the Worker deploy**: the
server needs schema version 3, so a newer Worker on an older database answers 503 on `/api/app/v1`. **Order**:
migration → Worker deploy → the app build on Play → the owner approves the amount and words → the Birthday gift switch
(checklist: `docs/LAUNCH-DECISIONS.md` D13 in the rewards app repo). The nightly cron (`0 21 * * *`) pays the gifts;
the Settings page says when it last ran. `0003_profile.down.sql` refuses once any birthday gift exists.

**What Delete account keeps** (`packages/rewards-server/migrations/0004_deleted_welcome_devices.sql`: one new, empty
table `rw_deleted_welcome_devices`, the keyed hash of each app install a welcome was paid for on an account since
deleted, with the Karachi day; schema version 4; owner decision 8 Dec 2026, D10 in the rewards app repo). The file
reaches this repo the way 0003 did: the rewards app repo's `scripts/sync-to-site.mjs` copies its whole
`server/migrations` folder to `packages/rewards-server/migrations`, so no hand-made copy is needed here (until that sync,
this repo has no 0004 and its code still needs only version 3). Same rules as 0003: only with the user's OK, outside
shop hours (1 PM to 1 AM PKT is open), as cheeseoclock_web through `apps/web/scripts/run-sql-file.mjs` (it must say
`connected as cheeseoclock_web`), test copy first:

```bash
node packages/rewards-server/migrations/for-schema.mjs packages/rewards-server/migrations/0004_deleted_welcome_devices.sql --role cheeseoclock_cftest --schema cftest > welcome-devices-cftest.sql
node apps/web/scripts/run-sql-file.mjs --db-url-file <file with the test copy's address> welcome-devices-cftest.sql
# then, live:
node apps/web/scripts/run-sql-file.mjs --db-url-file <file with the live address> packages/rewards-server/migrations/0004_deleted_welcome_devices.sql
```

It stops, keeping nothing, unless 0003 has run in that schema (`rw_schema_version` has 3) and unless it runs as the
schema's owner role. **Run it before the Worker deploy** that carries the synced code: that server needs schema version
4, so on a database still at 3, until 0004 runs, `/api/app/v1` answers 503, WhatsApp sign-ins fail (the texts reach the
shop's inbox as before), the till's status hook skips app orders (their cashback and welcome wait for the nightly job
after the migration), and the dashboard's Rewards section and the nightly job (with its R2 export) refuse. A new, empty
table: no lock on any table customers use, well under a second. Rollback: none needed (an older Worker never reads the
table, and version 4 still satisfies code that needs 3). `0004_deleted_welcome_devices.down.sql` forgets the kept
phones (a second welcome on them becomes possible): only with the user's OK, and only while no Worker that reads the
table is live.

**Rollback**: the owner's Spend switch is the kill switch (instant). Before rolling the Worker back once spending has
been on: Spend off, then wait until no `web_orders` row is `new` with `app_credit_cents > 0` (45 minutes at most),
because the older build sends no `appCreditCents` and the till would bill those orders in full. Never drop
`app_credit_cents` while a build that reads it is live (`0002_app_credit.down.sql` refuses while any order has credit).

Two more things a rollback does:

- **Worker rolled back after any Cheese Cash was spent**: the older dashboard schema refuses the payment method
  `app_credit`, and the till's dashboard push does not move its cursor past a refused batch, so the owner's phone
  dashboard stops updating until the newer Worker is back. Prefer rolling forward; if you must roll back, expect the
  dashboard to pause (sales on the till are unaffected).
- **Till put back to v0.7.58**: its database keeps 0058, but the older code ignores `orders.app_credit_cents` (credit
  orders already on the board would be billed in full) and pushes `app_credit` payments to the dashboard as cash.
  Before a downgrade: Spend off, then settle or void every open order with Cheese Cash on it. Better: fix forward with
  the next release.

### Launch offer (app only; owner 8 Dec 2026)

While `launchOfferEnabled` is on, the welcome gift is the app launch offer: on the customer's first app order only, one
launch burger for Rs 350 or one Medium 9" regular pizza for Rs 450, and that price back as Cheese Cash after delivery.
The terms are `docs/LAUNCH-OFFER-SPEC.md` in the rewards app repo (`C:\Projects\cheeseoclock-rewards-app`), decision
D14 in its `docs/LAUNCH-DECISIONS.md`. The two items are on the till in the category **App Launch Deals** (exact name).
This Worker leaves that category out of `GET /api/menu`, the menu pages and their JSON-LD, the site facts (home lineup,
prices in page text, manifest and share images), the Meta/WhatsApp catalog and the WhatsApp bot
(`withoutAppOnlyItems`, `src/lib/public-menu.ts`), and `POST /api/orders` refuses its items with 409 `app_only`. The
rewards app still sees and prices them: `src/lib/rewards/shop-policy.ts` never filters them. No new migration, secret
or cron.

**Order** (each step only with the user's OK):

1. **The Worker first, with the offer off.** Deploy this Worker (Build and deploy, above) with `launchOfferEnabled`
   still off, its default. Run migration 0003 first if it is still pending (Profile and birthday gift, above), and 0004
   once it is synced (What Delete account keeps, above), outside 1 PM to 1 AM. Check: `GET /api/menu` and `/menu` list no "App Launch Deals".
   ⚠ **Never import the till items before this Worker is live.** The till publishes its menu right after any import,
   and an older Worker would list both items on the website, the feeds and the WhatsApp bot, and sell them at Rs 350
   and Rs 450 to anyone. The till's "off the website" setting is no way around it: an item that is off is not
   published at all, so the app could not see it either.
2. **Import the two till items** from `C:\Projects\cheeseoclock-menu\pos-import\cheeseoclock-menu-import.json`
   (already made by `py -3 build_pos_import.py`; next to the old file it adds only the category, the burger choice
   group and the two items): Menu > Import on a till, or `py -3 deploy_menu.py` from the costing PC (`deploy_menu
   HOW-TO.txt`; `build_and_deploy.cmd` makes the file again first). Then the owner, on the till:
   - **Never discounted**: Menu → Categories → App Launch Deals: check that it says "Never discounted", and set it
     explicitly. A menu file cannot carry it (it is the category's `no_discount`, till migration 0047, and an import
     never changes it). Until it is set, the till already treats the category as never discounted because its name
     contains "Deals".
   - **Price includes tax**: the file sets it on both items (`priceIncludesTax`); check that both show it.
   - Then the dashboard's Menu marks App Launch Deals "App only: the app sells these, the website never shows them",
     and the website's menu still does not list them.
3. **Food costs** (`rw_item_costs`, for Profit Guard): Dashboard → Rewards → Food costs, never SQL. Each item's food
   cost is the average of its choices. By the costing file's own ingredient costs (packaging included):

   | Item | Food cost | Its choices |
   |---|---|---|
   | Launch Burger | **Rs 324.80** | Classic Crispy Chicken 287.97 · Crispy Signature 290.80 · Signature Cheese Dipped 339.36 · Nashville Authentic 381.06 |
   | Launch Pizza — Medium | **Rs 405.54** | the 8 Medium regular pizzas, from Cheesalious 351.31 to Classic Pepperoni 499.78 |

   The till's live ingredient prices may differ from the costing file; if they do, average the choices again from the
   till's costs. With the 15% tax inside the price the till keeps Rs 304.35 and Rs 391.30, so Signature Cheese Dipped,
   Nashville Authentic and 5 of the 8 pizzas sell below food cost before the cashback.
4. **The app build** with the launch offer (the AAB after v2) on Play. Older builds never see the items: `GET menu`
   `items` never holds them; only `launchItems` does, and only while the offer runs.
5. **Last, the dashboard switch**, after the owner approves the words (`docs/OWNER-COPY.md` section 7 in the rewards
   app repo), and only once no customer still orders from an older app build (Play Console → Statistics, by app
   version; or a forced update). ⚠ An older build still shows "Rs 250 on your first Rs 1,000 order" and never sees
   the launch items, and this Worker cannot tell it apart (it does not read the app's `X-COC-App` version header), so
   with the switch on its first order earns no welcome. A version gate is not built. Then: Dashboard → Rewards →
   Settings → Switches → **App launch offer** on. It is greyed out until Spend is on,
   and customers see the offer only while the Welcome gift switch is on too. In the "App launch offer" group, leave
   **Launch offer’s last day** empty for no end date (or set the last Karachi day; its shop night counts), and keep
   **Most one launch item pays back** at Rs 450 unless the till prices change.

The items are app only, so they are **not** added to Google, the WhatsApp catalog, the website or auto-replies (unless
the owner wants the offer announced there, with his approved words).

**Rollback**: the App launch offer switch is the kill switch (instant). The app's Welcome gift section and launch
words go, checkout refuses the items ("The welcome gift is not on right now."), and orders placed after it get the
Rs 250 welcome rules again. A launch order placed before the switch went off still gets its cashback after delivery
(checkout promised it). Before rolling this Worker back to a build without the launch filter while the till has the
items, take App Launch Deals off the website (or hide it) on the till first, which takes it out of the app too:
otherwise the older build lists and sells both items on the website.
