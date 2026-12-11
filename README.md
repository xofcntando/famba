# Famba

**Name your fare. Ride in minutes.** A WhatsApp-first ride-hailing platform for Zimbabwe, built by **NK-Brands / NtandoKelly-Mods**.

Famba takes inDrive's central idea — the passenger sets the price and drivers compete for the trip — and removes the thing that keeps most Zimbabwean drivers off ride-hailing platforms: the app. There is nothing to download on either side. A passenger sends a WhatsApp message. A driver sends one message to sign up and never opens an app store. The chat *is* the product.

```
Passenger: ndiri kuAvondale, ndoda kuenda Eastgate
Famba:     Your trip 🚗
           📍 From: Avondale
           🏁 To: Eastgate Mall
           📏 About 5.2 km · ~14 min
           A fair price is around $5.50 (145.75 ZiG).
           You set the price — what will you offer?

Passenger: 5
Famba:     ✅ Request sent! Your code is 5547.
           💰 Your offer: $5.00
           I've pinged 4 drivers near you.
```

---

## Live location, voice alerts and admin login

**Real GPS.** Drivers tap *Share my live GPS* (it also starts when they go online). The phone's own position is sent every few seconds while moving, plus a heartbeat so presence does not expire at a rank. Fixes are validated and throttled on the server, named after the nearest suburb, and shown on the map with heading and accuracy. Passengers who book with *My location* send a real pin, and see their own blue dot and their driver's live ETA. The passenger's live position stays on their phone.

**Voice.** Both sides get spoken alerts (Web Speech API, with a chime and vibration as fallback): driver matched, approaching, arrived at pickup, trip started, almost at the destination, reached the destination, trip complete. Arrival is judged on the phone with an accuracy-aware radius and two consecutive fixes, so one bad GPS reading cannot fire it. Drivers can tick *Mark arrived automatically*, and get a *Navigate* button that opens Google Maps.

Browsers pause GPS when the screen locks, so the driver page requests a screen wake lock and the driver must keep it open while online.

**Turn-by-turn voice.** Once a passenger picks a driver, the driver's phone gets a real road route (OpenStreetMap data via an OSRM server, fetched through Famba so the browser never calls it directly). It speaks "In 300 metres, turn right onto Samora Machel Avenue", repeats nearer, then "Turn right now", with warning distances that grow with speed. It follows progress along the road, so a skipped GPS fix cannot replay a turn, and it reroutes by itself after two fixes off the road. A card shows the next turn, distance and ETA, and the route is drawn on the map. The route leg switches from pickup to drop-off when the trip starts. `ROUTING_URL` sets the OSRM server; the default is the free public demo, so self-host OSRM or use a paid provider before you carry real volume.

**Admin login.** Set `ADMIN_USER` and `ADMIN_PASS` in the server environment (never in code - this repo is public). Dispatch > Subscriptions shows a login form; sessions last 12 hours and five wrong attempts lock an address for 15 minutes. The old `ADMIN_KEY` header still works.

## Rider conveniences and safety

**Saved places.** `save home Avondale` and `save work Joina City` store a place once. After that `home to Eastgate`, `Eastgate to work` or `ndoda kuenda kumba` book the trip. `my places` lists them, `forget home` removes one.

**Share my trip.** Once a driver has accepted, `share trip` returns a private link (`PUBLIC_URL/t/<token>`) plus a message ready to forward. The page needs no app and no login, refreshes every few seconds and shows status, driver first name, car, plate and the driver's live position. It never shows phone numbers or earnings, and it stops working 24 hours after the trip closes.

**SOS.** Any passenger or driver can send `sos` (or `panic`, `emergency`). Famba records the alert, sends the trip, driver, car, last known location and live link to every number in `SOS_PHONES`, and tells the sender to call the police (999 or 995 - confirm the right numbers for your area). Repeat alerts within two minutes are not re-sent. Admins list alerts at `GET /api/admin/sos` and close them with `POST /api/admin/sos/:id/resolve`.

**History and receipts.** `history` shows the last five completed trips (drivers see what they earned). `receipt` shows the full receipt of the latest trip in USD and ZiG.

## Driver registration on WhatsApp

A driver's WhatsApp number is their account. Set `WHATSAPP_NUMBER` (digits, country code first, e.g. `263771234500`) and the site shows a **Register on WhatsApp** button and a QR code on the home and driver pages. Both open `wa.me/<number>?text=driver`, so the driver taps send and the bot creates the account from the number they message from, then walks them through name, car, plate, city, location and KYC. Without `WHATSAPP_NUMBER` the same button opens the built-in simulator with "driver" already sent.

**Website access is proven over WhatsApp.** The driver page asks for a WhatsApp number and sends a 6 digit code to it (`POST /api/drivers/whatsapp/code`, then `/verify`). A registered number is logged straight in. A new number gets a one-use proof that `POST /api/drivers/register` now requires, so nobody can register a number they do not hold. The PIN is optional. Codes last 10 minutes, allow 5 guesses and are rate limited per number and per IP. A registered driver can also type `web` in WhatsApp to get a login code.

Driver API endpoints now always require a token. Before, drivers who signed up on WhatsApp had none and the endpoints let anyone act as them.

**Meta Cloud API note:** free text only reaches numbers that messaged you in the last 24 hours. For website codes to reach anyone, create an approved *authentication* template and set `WA_OTP_TEMPLATE` (and `WA_OTP_TEMPLATE_LANG`). Registering inside WhatsApp does not need this. The template path is untested against live Meta.

## Place names on the map

A GPS fix used to be labelled "Near Ascot" using only the ~190 places in the gazetteer. Now `lib/reverse.js` asks OpenStreetMap (Nominatim) for the real road and suburb, so a driver reads "Banff Road, Hillside". The label shows immediately from what we already know, then upgrades in the background, so a slow lookup never delays a GPS fix. Results are cached (about 110 m cells, 24 h), requests are queued to one a second, and if OpenStreetMap is unreachable the label falls back to a distance and direction ("1 km SW of Hillside"). Passenger pickups and WhatsApp pins are named the same way.

The public Nominatim server is for light use. For real volume run your own or use a paid provider: `REVERSE_URL`, `REVERSE_CONTACT` (an email address, required by their usage policy) and `REVERSE_DISABLED=1` to switch it off.

The map now labels every known place that has room (not just a Harare shortlist, which left Bulawayo and Gweru almost unlabelled), names each driver's position under their pin, and names the pickup and drop-off of a ride.

## Rider ratings

Passengers already rate drivers. Now drivers rate passengers too. When a trip completes, the driver's trip summary ends with *Rate your passenger: reply 1 to 5*, and a reply of `1`-`5` (or `rate 4`) stores the score on the rider. Every later ride request shows the rider's average on the driver's phone (`4.8 (12 ratings)`, or `New rider`), and riders who average under 3.5 across at least 3 ratings are flagged `low rating` so a driver can decline with full information. A trip can be rated once, an unanswered prompt is dropped when the next request arrives, and the score is kept in the rider's session so it survives restarts.

## Driver licence

When an admin approves a driver's KYC, Famba issues them a **Famba driver licence**: a numbered, dated, revocable permit to drive on the platform, like `FAM-K7Q3-M9XD`. The driver is told on WhatsApp, can send `licence` at any time, and sees it on their web console with a link and a *View licence* page they can show or print. Drivers verified before licences existed get theirs automatically the first time they ask.

**Passengers can check it.** `/l/<number>` is a public page (no login, no scripts from elsewhere) with the licence status, first name and initial, car, plate, rating and dates, plus a QR code. It never shows a phone number, ID number or photo. A passenger can also WhatsApp `check FAM-K7Q3-M9XD`, and the "Driver confirmed" message carries the driver's licence link. Numbers are random, not sequential, and lookups are limited to 60 a minute per address.

**Admin control.** `GET /api/admin/licences`, then `POST /api/admin/licence/:driverId/issue | renew | revoke | reinstate` (revoke takes `{ "reason": "..." }`). Revoking takes the driver offline and blocks them from going online. A rejected KYC shows the licence as *suspended*. Licences last `LICENCE_VALID_DAYS` (default 365); set `LICENCE_ENFORCE_EXPIRY=true` to stop expired licences going online, otherwise expiry is shown but not enforced.

This is Famba's own platform licence. It is not a government driving licence and never replaces one: KYC still requires a photo of the driver's real licence.

## Going live: security checklist

Set these on the host before real passengers use the site.

- `WHATSAPP_PROVIDER=meta`, `WA_PHONE_NUMBER_ID`, `WA_TOKEN`, `WA_VERIFY_TOKEN`, and **`WA_APP_SECRET`** (Meta app secret). With the secret set, webhooks must carry a valid `X-Hub-Signature-256`, so nobody can pose as a customer by posting to the webhook. For Twilio set `TWILIO_AUTH_TOKEN` and `PUBLIC_URL` so `X-Twilio-Signature` is checked.
- `WHATSAPP_NUMBER` so the site shows the real Register/Request buttons and QR codes.
- `ADMIN_USER`, `ADMIN_PASS`, `ADMIN_PHONES`, `SOS_PHONES`, and `PUBLIC_URL` (the https address of the site).
- `KYC_DIR` on a persistent disk. Without one, a redeploy deletes driver ID photos.
- The WhatsApp simulator (`/api/sim/message`) lets a caller pose as any phone number, so it is switched off automatically once a real provider is live. `SIM_ENABLED=true` overrides that on a staging copy only.

What is public: driver names, cars, plates, ratings and live positions (the map needs them), and ride requests with first name only and locations rounded to about 1 km. Pickup codes, phone numbers and exact points go only to the ride's own passenger, a verified driver, or an admin. The live stream carries only ride status and driver positions; SOS, payments, KYC and WhatsApp messages never go on it. `/api/messages` is admin only.

## Driver verification (KYC)

Passengers get into a stranger's car, so a driver proves who they are before taking a ride. A new driver (WhatsApp or web) gives:

1. their ID number (Zimbabwe national ID such as `63-123456-K-42`, or a passport number)
2. a photo of the ID
3. a photo of their driving licence
4. a selfie
5. a photo of the car with the number plate readable

On WhatsApp this is a chat: the bot asks for each item in turn, accepts JPEG/PNG/WebP photos, and says what is wrong when a file is not an image or is too small. On the web driver page the same items are uploaded from the phone camera (photos are shrunk in the browser first). Once everything is in, the status becomes `pending` and `ADMIN_PHONES` get a WhatsApp alert.

An admin reviews the documents under Dispatch > Driver verification, opens each photo, and approves or rejects with a reason (and, through the API, which documents to redo). Approval verifies the driver, starts the free trial and tells them on WhatsApp; rejection sends the reason and `kyc` resumes at the missing document. Until approved a driver cannot go online or be matched.

Photos are saved to `KYC_DIR` (default `data/kyc`), outside `public/`, and are served only to a logged-in admin. **In production point `KYC_DIR` at a persistent volume**: if your host wipes its disk on deploy, the photos go with it. ID numbers are never written to the public message log, never returned by driver endpoints, and one ID number can belong to only one driver.

Drivers verified before KYC existed keep working and can add documents by sending `kyc`. Set `KYC_ENFORCE_LEGACY=true` to require documents from them too, and `KYC_REQUIRED=false` to switch KYC off.

Endpoints: `GET /api/drivers/:id/kyc`, `POST /api/drivers/:id/kyc/idnumber`, `POST /api/drivers/:id/kyc/:kind` (raw image body, `kind` is `idphoto`, `licence`, `selfie` or `car`), `POST /api/drivers/:id/kyc/submit`; admin: `GET /api/admin/kyc`, `GET /api/admin/kyc/:id/:kind`, `POST /api/admin/kyc/:id/approve`, `POST /api/admin/kyc/:id/reject`.

Note that a person checking photos is not a background check. Face-matching and licence validation with a provider is the next step if you need it.

## Why this shape

Zimbabwe's ride-hailing market is small, cash-heavy and price-sensitive. Three constraints shaped every decision here.

**Data is expensive and phones are modest.** A 40 MB app is a real barrier, and an app that needs a 4G connection to render a map is worse than no app. Famba is a WhatsApp conversation, which every phone in the country already has installed, and the web console ships a hand-drawn SVG map with no tile server, no API key and no network calls.

**Cash is the default, and USD and ZiG circulate side by side.** Every quote is shown in both currencies, and the parser understands both. A driver's payout is computed in cents so nothing drifts.

**Fares are negotiated, not calculated.** An algorithm that sets the price is an algorithm that can be argued with. inDrive's model — the passenger names a number, nearby drivers accept it or counter — moves the negotiation into the open where both sides can see it. Famba keeps that, and adds a *suggested* fair price as a reference point rather than a rule.

---

## The WhatsApp-first architecture

The design rule is that a driver never installs anything. Their phone number is their account, their chat is their dashboard, and their location arrives as a message.

```
                    ┌──────────────────────────────┐
   WhatsApp  ──────►│  lib/whatsapp.js             │
   (Meta / Twilio / │  normalise → { from, type,   │
    simulator)      │    text, location }          │
                    └──────────────┬───────────────┘
                                   ▼
                    ┌──────────────────────────────┐
                    │  lib/conversation.js         │
                    │  one message in, one reply   │
                    │  out — the whole product     │
                    └──┬────────┬────────┬─────────┘
                       ▼        ▼        ▼
              ┌────────┐ ┌──────────┐ ┌────────┐
              │ nlp.js │ │  geo.js  │ │rides.js│
              │ intent │ │gazetteer │ │bidding │
              │ + slot │ │ + fares  │ │ + life │
              └────────┘ └──────────┘ └───┬────┘
                                          ▼
                                   ┌────────────┐
                                   │ drivers.js │
                                   │ presence   │
                                   └────────────┘
```

### How the AI gets a driver's location

This is the part the product lives or dies on, so it is deliberately not a single mechanism. `drivers.touchLocation()` accepts three kinds of input and records which one it got, because the confidence differs:

| Source | How it arrives | Accuracy | Recorded as |
|---|---|---|---|
| **Location pin** | Driver taps 📎 → Location in WhatsApp | Exact lat/lng | `locationSource: 'pin'` |
| **Typed place** | "ndiri kuAvondale", "I'm at Sam Levy's" | Suburb-level, ~200 m | `locationSource: 'text'` |
| **Live location** | WhatsApp keeps sending pins during a shift | Exact, continuously updated | `locationSource: 'pin'` |

A typed place is resolved against a local gazetteer of **172 locations** — 136 suburbs, landmarks, malls and hospitals plus 36 named roads — across ten Zimbabwean cities. There is no geocoding API in the loop, which means it works on a $2 bundle with the data off, and it never bills per lookup. The resolver walks a ladder of six strategies and stops at the first hit: explicit coordinates, exact name match, road intersection ("Samora Machel and Second"), contained substring, Levenshtein fuzzy match, then a disambiguation menu if several places share a name.

Two details matter more than they look. The index is keyed by `${city}|${name}`, because "CBD" exists in all ten cities and a global name map would silently send every Bulawayo passenger to Harare. And Shona and Ndebele attach locative prefixes directly to nouns with no space — *kuAvondale*, *paJoina*, *kwaBorrowdale* — so `ku-`, `pa-` and `kwa-` are stripped as grammar rather than treated as part of the place name.

### Presence without an app

A driver who closes WhatsApp has effectively ended their shift, and there is no "offline" button to press. `PRESENCE_TTL_MS` is twelve minutes: any driver whose last location ping is older than that stops being matchable, automatically. That is how a real shift ends — you stop looking at your phone. The demo fleet is exempt, because simulated drivers are a picture of a live fleet rather than real handsets, and a demo map that empties itself after twelve minutes is a broken demo.

### Why rule-based NLP and not an LLM

A fare bot that hallucinates a suburb is worse than a bot that says "sorry?". `lib/nlp.js` is deterministic: rule-based intent classification plus entity extraction, roughly 300 lines, no model, no API call, no per-message cost. It answers in under a millisecond on a cheap Android, it works with the data off, and — the part that actually matters — when it is unsure it asks a question instead of inventing an answer. An LLM in this position would need a latency budget, a cost budget and a fallback path, and would still occasionally invent a pickup point.

---

## The bidding model

An "accept" from a driver is a **bid at the passenger's price**, not a lock on the ride. That distinction is the whole product.

```
1. Passenger names a fare            →  ride.status = 'requested'
2. Ride broadcasts to nearby drivers →  ride.status = 'offered'
3. Driver replies "1"                →  offer.status = 'bid'   (ride stays open)
   Driver replies "6"                →  offer.kind  = 'counter'
4. Passenger sees a numbered menu    →  picks one
5. chooseOffer()                     →  ride.status = 'accepted', others 'lost'
```

Because the ride stays open while bids arrive, a passenger with four nearby drivers gets four options and picks the best one — cheapest, closest, best rated, or the car they recognise. Every driver who bid and lost is told so immediately, because a driver sitting on a silent chat waiting for a ride that already left is a driver who goes back to rank-hailing.

The ride lifecycle is `requested → offered → accepted → arrived → started → completed`, with `cancelled` and `expired` as terminal states. A ride that nobody takes expires after `rideTimeoutSec` (180 s by default) and stops accepting bids.

---

## Money

The economics are deliberately boring and visible to both sides.

| Item | Value |
|---|---|
| Base fare | $1.50 |
| Per kilometre | $0.55 |
| Per minute | $0.08 |
| Minimum fare | $2.00 |
| Long-trip discount | 10% beyond 15 km |
| Driver subscription | $5.00 per 30 days, flat (first 7 days free) |
| Commission | none: the driver keeps 100% of every fare |
| ZiG reference rate | 26.5 per USD (configurable) |

The quote engine models Harare traffic by hour rather than pretending every kilometre takes the same time: 19 km/h in the morning peak, 17 km/h in the evening peak, 26 km/h midday, 34 km/h after dark. Surge follows the same clock — ×1.2 at peak, ×1.4 late at night, ×1.3 in rain — and is always shown as a line item rather than folded invisibly into the total.

A $10 fare pays the driver $10.00. Famba earns from a flat **$5 per month** driver subscription instead of a cut of each trip, computed in integer cents. The completion message shows it every time:

```
🎉 Trip complete!
Fare: $10.00
Commission: none - you keep the whole fare
You earned: $10.00
Today's total: $10.00
```

---

## Real drivers, InnBucks and the $5 monthly subscription

There is no demo fleet. A driver exists only because a real person registered on the **Driver** tab (or through WhatsApp): full name, WhatsApp number, their own InnBucks number, car, plate, **city** (Harare, Gweru, Bulawayo, Mutare and so on), where they are right now (typed suburb or the GPS button) and a 4-digit PIN. Existing databases have any old seeded demo drivers removed on first boot.

Passengers can pay by InnBucks, cash or EcoCash. Famba takes **no commission**. Every driver pays a flat **$5.00 per 30 days** by InnBucks to the platform number (`INNBUCKS_NUMBER`, currently 0771629199) and submits the InnBucks reference on the Driver tab. New drivers get a **7-day free trial**. You then open **Dispatch → Subscriptions by InnBucks**, enter `ADMIN_KEY`, check your InnBucks wallet and press Confirm. Each confirmed $5 adds 30 days on top of any time left (so paying early wastes nothing; $10 buys two months). When the time runs out the driver goes offline and cannot go online until they pay. Drivers are reminded on the trip-complete message in their last 3 days.

The price, period and trial are settings: `subscriptionCents` (500), `subscriptionDays` (30) and `trialDays` (7). Setting `commissionPct` above 0 re-enables the old per-trip fee ledger, but it is 0 by default. Existing databases are migrated on first boot: every current driver gets a fresh 7-day trial so nobody is locked out on deploy.

Payments are confirmed by hand. There is no InnBucks API call, so nothing is marked paid until you confirm it.

## MongoDB

```bash
MONGODB_URI=mongodb+srv://user:pass@cluster.mongodb.net/   # Atlas or any MongoDB
MONGODB_DB=famba                                           # optional
```

On first boot with an empty database, an existing `data/famba.json` is imported. Each of drivers, rides, offers, passengers, messages and payments is its own collection, one document per record, and only changed records are written. Settings, counters and sessions live in one `meta` document. Leave `MONGODB_URI` unset to keep using the JSON file.

## Running it

```bash
cd famba
npm install
npm start            # http://localhost:3000
npm test             # no test framework
```

Node 18 or newer. Four dependencies — `express`, `compression`, `dotenv`, `mongodb` — and no build step. Set `MONGODB_URI` to store everything in MongoDB; without it state lives in `data/famba.json`, written atomically (temp file, then rename).

### Booking from the website (no WhatsApp)

A passenger can book entirely in the browser on `/#passenger`: name, phone number, pickup (typed, or the GPS button), drop-off and the fare they offer. Nearby drivers still receive the request on WhatsApp, bid, and the passenger picks one on the page. They then follow the trip, can cancel, and rate the driver afterwards.

How it is kept safe: each booking returns a secret token that only that browser holds (it is saved in `localStorage`, so a refresh does not lose the ride). Choosing a driver, cancelling and rating all require it. The phone number is shown to the matched driver only and is masked everywhere else. Web passengers get no WhatsApp messages. Bookings are limited to 6 per IP per 15 minutes and one open ride per phone number. Driver-side actions (accept, counter, arrive, start, complete) now require the driver's own login token.

### The five screens

| Route | What it is |
|---|---|
| `/` | Landing page — the pitch, the fare calculator, the economics |
| `/#passenger` | Request a ride, name a fare, watch offers arrive |
| `/#driver` | Go online, receive offers, run the trip, update location |
| `/#dispatch` | Operations — live map, fleet, ride feed, message log |
| `/#whatsapp` | A working WhatsApp simulator wired to the real bot |

The simulator is the important one. `POST /api/sim/message` feeds a message into `conversation.handle()` — the exact same entry point the Meta webhook uses — and returns the replies. The entire product can be demonstrated, tested and debugged without a Meta business account, a phone number or a single cent of API credit.

---

## Connecting real WhatsApp

The transport layer is one interface with three back ends, chosen by environment variable. The conversation engine never knows which one is live.

### Meta Cloud API (recommended for production)

```bash
WHATSAPP_PROVIDER=meta
WA_PHONE_NUMBER_ID=123456789012345
WA_TOKEN=EAAG...              # permanent system-user token
WA_VERIFY_TOKEN=famba-verify  # any string you choose
```

Point the Meta webhook at `https://your-host/api/whatsapp/webhook`. Meta calls it once with `hub.mode=subscribe` to verify — the handler echoes `hub.challenge` back when the token matches — then POSTs message batches to the same URL. Inbound text, location pins, button replies and list replies are all normalised into one shape.

The Cloud API is the cheaper path: Meta bills per conversation, not per message, and there is no BSP sitting in the middle adding markup.

### Twilio

```bash
WHATSAPP_PROVIDER=twilio
TWILIO_ACCOUNT_SID=AC...
TWILIO_AUTH_TOKEN=...
TWILIO_WHATSAPP_FROM=whatsapp:+14155238886
```

Point the Twilio webhook at `POST /api/whatsapp/twilio`. Twilio sends form-encoded bodies including `Latitude`/`Longitude` when a user shares a pin, and the handler normalises those too.

### Simulator (default)

```bash
WHATSAPP_PROVIDER=famba   # or just leave it unset
```

Every outbound message is stored and pushed over Server-Sent Events to the simulator UI. Nothing leaves the machine.

A failed send is logged and recorded but never thrown — a transport hiccup must not destroy a ride in progress.

---

## What the bot understands

Passengers type what they would type to a friend, in English, Shona or Ndebele, and the parser handles the code-switching that real Zimbabwean messages contain.

| They type | Famba does |
|---|---|
| `Avondale to Eastgate` | Quotes the trip |
| `ndiri kuAvondale, ndoda kuenda Eastgate` | Quotes the trip (locative prefixes stripped) |
| `ngiseBelvedere, ngifuna ukuya Eastgate` | Quotes the trip (Ndebele) |
| `ndiri paJoina City, ndoda kuenda kwaBorrowdale` | Quotes the trip (landmark + `kwa-`) |
| `5` | Requests the ride at $5.00 |
| `100 zig` | Requests the ride at $3.77 (ZiG converted, not read as dollars) |
| `Samora Machel and Second` | Resolves the intersection |
| 📎 Location pin | Uses the pin as the pickup |
| `status` | Where is my driver |
| `cancel` | Cancels the active ride |
| `driver` | Starts (or resumes) driver onboarding |

Drivers get a second vocabulary: `online`, `offline`, `location`, `1` to accept, a number to counter, `arrived`, `start`, `done`, `earnings`, `help`. A bare `1` from a driver holding an offer is always an accept — never one dollar — which is the kind of ambiguity that only shows up when you actually run the thing.

Global interrupts (`help`, `status`, `cancel`, `thanks`) work in every state, because people type them mid-conversation regardless of what the bot is waiting for. And the draft survives the interruption: asking for help halfway through booking does not lose the pickup you already gave.

---

## Tests

```bash
npm test
```

157 assertions across four files, no mocha, no jest, no 400 MB of `node_modules`. The runner is `test/harness.js` — about 150 lines that print a pass/fail summary and set a non-zero exit code. A test runner heavier than the thing it tests is a smell.

| File | Tests | Covers |
|---|---|---|
| `test/geo.test.js` | 31 | Gazetteer integrity, haversine vs road distance, traffic speeds, fare model, ZiG, resolution ladder, city scoping, map payload |
| `test/nlp.test.js` | 39 | Intent classification, English/Shona/Ndebele route extraction, fare parsing including ZiG, phone normalisation, malformed input |
| `test/rides.test.js` | 34 | Creation, broadcast, bidding, choosing, lifecycle, cancellation, expiry, the zero-commission payout |
| `test/conversation.test.js` | 53 | The whole WhatsApp state machine, end to end, through `conversation.handle()` |

Each file runs in its own throwaway data directory (`test/harness.js` sets `DATA_DIR` before any library is required), so a test run never touches the demo database.

The conversation tests are the ones worth reading. They drive the bot the way a person would — typing, not calling internals — because the failures that matter are conversational: asking the same question twice, losing a place name, printing `undefined` into the chat, treating a driver's `1` as one dollar. Several of those were real bugs found this way.

---

## API

Everything the web console does, the API does.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | Liveness, provider, uptime |
| `GET` | `/api/config` | Brand, settings, fare table, cities, place count |
| `GET` | `/api/map?city=harare` | Places, roads, bbox for the SVG map |
| `GET` | `/api/drivers?city=` | Fleet with presence and location |
| `POST` | `/api/drivers/:id/online` \| `/offline` | Shift control |
| `POST` | `/api/drivers/:id/location` | Update position (pin or place) |
| `GET` | `/api/quote?from=&to=` | Fare quote with breakdown |
| `GET` | `/api/resolve?q=` | Place resolution, with candidates |
| `GET` | `/api/rides` \| `/api/rides/:id` | Ride feed and detail |
| `POST` | `/api/rides` | Create a request |
| `POST` | `/api/rides/:id/accept` \| `counter` \| `choose` \| `cancel` \| `arrive` \| `start` \| `complete` | Lifecycle |
| `GET` | `/api/stats` | GMV, commission, completion rate |
| `GET` | `/api/messages?phone=` | WhatsApp history |
| `GET` | `/api/stream` | Server-Sent Events — live map and dispatch |
| `GET`/`POST` | `/api/whatsapp/webhook` | Meta Cloud API |
| `POST` | `/api/whatsapp/twilio` | Twilio |
| `POST` | `/api/sim/message` | Simulator — the same path the webhook takes |

---

## Layout

```
famba/
├── server.js              Express app, routes, timers, graceful shutdown
├── lib/
│   ├── store.js           Atomic JSON persistence, debounced writes
│   ├── events.js          In-process event bus → SSE
│   ├── geo.js             Gazetteer, haversine, traffic, fares, ZiG, resolver
│   ├── nlp.js             Intent + entity extraction, Shona/Ndebele
│   ├── drivers.js         Registry, onboarding, presence, ratings, earnings
│   ├── rides.js           Bidding, lifecycle, commission
│   ├── conversation.js    The WhatsApp state machine — the product
│   ├── whatsapp.js        Provider abstraction: simulator / Meta / Twilio
├── public/
│   ├── index.html         All five views
│   ├── css/               Design system, per-view styles
│   └── js/
│       ├── app.js         Routing, API client, WhatsApp simulator
│       └── map.js         Hand-drawn SVG map — no tiles, no API key
├── test/                  Harness + four suites
└── data/famba.json        State when MongoDB is not configured
```

---

## Known limits

The gazetteer covers ten cities and 172 locations, which is enough for Harare and thin outside it — a driver in Zvishavane will be asked for a pin rather than a place name. Payment is recorded as `cash` or `wallet` but nothing settles automatically; integrating EcoCash or Paynow would be the next piece of real work. The map is a schematic, not a routing engine: distances are haversine with a road factor, not turn-by-turn. And presence is a twelve-minute TTL rather than a real background location service, which is the honest trade for having no app to run one.

---

**Famba** — *famba* is Shona for *go*. Built by NK-Brands / NtandoKelly-Mods.
