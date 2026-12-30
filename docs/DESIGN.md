# cAdd-Ɪ — design & build doc

**cAdd-Ɪ** (formerly TOTO) is a golf app with a caddie at its heart: live team
tournaments, individual rounds, year-round cross-course matches between
friends, an on-course GPS/caddie layer powered by GolfKit, and a conversational
AI — cAdd-Ɪ itself — present on every screen. Written "cAdd-Ɪ" (the final I
carries top and bottom bars), spoken "caddy"; all spellings (caddy/caddie/caddi)
resolve to it and it never corrects anyone.

Visual source of truth: the interactive mock (claude.ai artifact
"cAdd-I on-course mock", v15) — Play/Score/Green/Moments/Group/Setup/Brand.

---

## 1 · UI constitution (frozen at mock v15)

**Laws**
1. **White ground.** Pure `#FFFFFF`; separation by hairlines + layered shadow,
   never by tinted backgrounds.
2. **Two materials.** *Clear glass* for information (translucent white,
   backdrop blur, specular top-left sheen, inner top highlight + inner bottom
   shade, hairline white border). *Saffron glass* for exactly cAdd-Ɪ plus **one
   primary action per screen**. Ink for the few heavy anchors; team colors only
   on team things.
3. **Depth for the course, razor-flat data above it.** The course renders in
   tilted 3D (satellite/geometry); numbers float sharp with extruded text
   shadows. Data is big; controls are compact.
4. **Thumb law.** Actions dock at the bottom, ordered by frequency (most-used
   lowest); data lives up top. One-handed play is the spec.
5. **cAdd-Ɪ at the heart.** Every screen reserves a bottom band (~156px with a
   white fade behind it): the breathing saffron orb center-bottom and, above
   it, one live in-character thought line (frosted glass, ink text). Tapping
   either opens the conversation sheet — frosted light glass over the current
   screen. Nothing may overlap the band.
6. **Motion with meaning.** Numbers count in; wind drifts at wind speed; putt
   lines flow along the break; screens *rise* in; records *bloom* (radial gold
   glow, breathes twice, settles). Nothing sweeps, strobes, or slides for
   decoration. `prefers-reduced-motion` honored everywhere.
7. **The course is touchable.** Tap any hazard/fairway/green → it answers with
   reach/carry/to-here numbers, computed locally.

**Tokens**
```
--bg:#FFFFFF  --ink:#221D13  --mut:#75756E  --line:#ECECE8
--gold:#F5BD25 (saffron; fills only, with ink text)  --gold2:#8F6B00 (strokes/text on light)
--amber:#B4530A (required/gap markers)  live-green:#2EAE72 / #1F8A5B (LIVE only, beating dot)
team swatches: unchanged picker (green #2E7D5B, raspberry #C22D5B, …) — decoupled from brand
font: Outfit (400–900)
glass (clear): bg linear-gradient(135deg,rgba(255,255,255,.8),transparent 45%),
  rgba(255,255,255,.6–.72) + blur(10–16px) + border rgba(255,255,255,.9)
  + shadow inset 0 1px 0 #fff, inset 0 -2px 5px rgba(34,29,19,.07), 0 8–18px ambient
glass (saffron): same sheen over linear-gradient(rgba(255,219,120,.9),rgba(240,180,28,.8)), ink text
```

**Brand**: wordmark cAdd-Ɪ with gold-serifed Ɪ; logo/orb glyph ✦ (icon
candidate **A — the spark** is the default; B — serifed Ɪ + spark — on file).
Splash: ink ground → orb rises → gold bloom → wordmark → green heartbeat +
READY. No tagline (retired).

---

## 2 · Architecture principles

- **Round is the atomic unit.** A `round` = player + course snapshot + tee +
  gross per hole. Solo play writes rounds; a season cross-course match is two
  rounds joined; bag-learning reads rounds. Live team tournaments keep the
  existing per-hole machinery untouched.
- **GolfKit at setup/prefetch time only — never in the scoring hot path.**
  Golf courses have bad signal (see OFFLINE_SYNC.md). Scorecards snapshot onto
  the tournament/round at attach time; on-course math (distances, net,
  Stableford, slope-at-ball) is local arithmetic over the prefetched pack.
- **Fill, never create.** Conversational setup/edit/score-entry produces a
  draft that lands in the existing review UI (gaps = the amber required
  markers); a human confirms every write.
- **The app notices, you confirm.** Passive detection (drive distances from
  yardage checks, CTP from green arrival, bag carries from observed shots)
  surfaces as one-tap confirm cards; only score-derived facts (birdies) record
  without asking.
- **Saffron is rationed** (constitution law 2) — the accent points, it never
  wallpapers.

---

## 3 · Data model additions (by drop)

```
-- Drop 1 (foundation)
tournament_days + course_id TEXT, tee_name TEXT, course_name TEXT,
  scorecard JSONB            -- snapshot: par/SI/yards per hole, rating/slope
roster_entries + handicap_index NUMERIC(4,1), course_handicap INT,
  strokes_by_hole JSONB      -- allocation from GolfKit at setup
hole_scores(id, match_id, hole, player_slot, gross INT, client_ts, UNIQUE(match_id,hole,player_slot))
moments(id, tournament_id, group_id, round_id, match_id, hole, player_clerk_id,
  player_name, kind TEXT, value NUMERIC, unit TEXT, geo JSONB, photo_id, created_at)

-- Drop 2 (rounds & groups)
rounds(id, player_clerk_id, course_id, course_name, tee_name, scorecard JSONB,
  holes JSONB /* gross per hole */, stableford INT, vs_par INT, started_at, posted_at, shared BOOL)
groups(id, name, created_by, created_at)
group_members(group_id, name, phone, clerk_id, joined_at)   -- name+phone mandatory
group_posts(id, group_id, kind, round_id, match_id, moment_id, text, created_at)
season_matches(id, group_id, player_a, player_b, round_no, window_end,
  round_a, round_b, status)

-- Drop 4 (wallet; cutover-gated, see §10)
ledger(id, account /* wallet:<clerk_id> | house */, delta_micros BIGINT,
  kind, ref, cost_micros BIGINT, created_at)   -- append-only; balance derived
player_profile(clerk_id PK, bag JSONB /* per-club carry + confidence + source */,
  miss TEXT, persona TEXT /* classic|needle */)
```

---

## 4 · GolfKit integration

- `lib/golfkit.js` (shipped, v3.7): server-side client; key only in Render env
  `GOLFKIT_API_KEY`; every call logs `costMicros`/`balanceMicros`.
- `routes/golfkit.js` (shipped): `/api/golfkit/{balance,openapi,call}` gated by
  a **gate pass** (`x-gate-pass` header, 5 digits, revocable in Admin); only
  read tools ≤ $0.015/call are proxied. Used for setup/dev; player-facing
  flows get purpose-built endpoints in Drop 1 (course search/attach) and
  Drop 3 (course-pack download).
- **Course pack** (Drop 3): per course per day, fetched once and shared —
  scorecard(s) ≈ $0.02, hole maps `get_hole_map` ×18 ≈ $0.036 (satellite comes
  pre-rotated tee→green with arcs drawn and pixel coords for tee/green/arcs),
  elevation ×18 ≈ $0.09, `get_round_wind` hourly ≈ $0.01, greens `get_green_3d`
  ×18 ≈ $0.27 only when green-reading is enabled. Per player:
  `get_course_handicap` + `get_strokes_on_hole` = $0.002 per tournament.
  ≈ **1.5–3¢/player/round in a group; ~$0.20–0.50 solo.**
- **Terms (api.golfkit.dev/terms, v2026-12-29)** — binding constraints baked
  into the design:
  - Real-time display; cache ≤ 24h per user session; store ids freely. **No
    databases/indexes/vector stores built from responses; no model training.**
  - Device retention of scorecards/course shapes (§5.6) requires the course to
    be recorded as a **Requested Course for a registered app** — currently
    `retain.allowed:false` ("real-time display only"). **Drop 3 TODO:**
    register the app / request courses so round-day packs may persist on
    devices; until then packs live within the 24h session window (sufficient
    for a round day).
  - **Attribution**: hole-map images carry Mapbox logos — never crop/cover —
    plus show "© Mapbox © OpenStreetMap · Improve this map"; geometry shows
    "© OpenStreetMap contributors" (ODbL); wind shows
    "Weather data by Open-Meteo.com"; public posts/videos credit
    "Data by Grassy."
- Spend control: per-tournament GolfKit budget cap; on budget hit or outage
  the app degrades to course-free mode — scoring never blocks.

---

## 5 · cAdd-Ɪ (the brain)

**Four hats, one presence**: Concierge (conversational setup/edit, "At
<course>?" location card, tee/format advice) · Caddie (club calls from *your*
bag + plays-like + wind, strategy, **match-aware** advice, green reads, pin
marking, rules-of-golf Q&A) · Scribe (voice score entry + voice moments +
bag-learning confirms) · Analyst (recaps/trash talk on demand, season trends,
scenario math, organizer nudges). Every write obeys fill-never-create.

**Bag learning**: optional 60-second setup (driver carry, 7-iron, typical
miss — ranges, not precision; gapping derives the bag) stored in
`player_profile`; observed carries from play correct it via confirm cards.
Zero profile still works (handicap-typical distances, hedged).

**Persona**: per-player "Classic" or "Needle" (sarcastic, dark humor —
competence first, roast the golf never the person). Voice: an **original
licensed/synthetic caddie character** — never a cloned real person.

**Voice architecture** (Drop 4):
- Conversation window: after each reply the mic reopens for ~30s (gold ring
  draining around the orb = mic state; speech resets it; barge-in stops TTS).
  iOS speech recognition in PWAs is flaky on pauses → auto-restart, with
  hold-to-talk as the guaranteed fallback. Mic only while the ring shows.
- **Round Mode**: wake-lock dimmed screen; a silent audio loop keeps the page
  alive → with the phone **locked**, cAdd-Ɪ can still *speak* (proactive
  yardage/alerts over Bluetooth) and the **earbud stem tap** (Media Session
  play/pause) triggers "speak my numbers". Locked listening is impossible in a
  PWA (iOS kills the mic in background) — two-way-while-locked is the known
  native-wrapper/watch ceiling, deferred deliberately. Validate the
  audio-lifeline + background-GPS combo on a real iPhone before promising it.
- STT: Web Speech (device); TTS: hosted voice (ElevenLabs-class) ≈ 3–9¢/round;
  LLM grounded in the local pack ≈ 2–5¢/round on a fast model.

---

## 6 · Formats & season play

Registry (`lib/formats.js`) extends: scoring axis gains **net** variants and
**stableford**; existing match/stroke untouched. Net math = gross − allocated
strokes (from the snapshot); Stableford points from net vs par. **Cross-course
match play = per-hole Stableford comparison** (each player against their own
course/SI/handicap). Season matches live inside a group: window per round
("play by Jan 15"), post-when-played, "awaiting opponent" states, push on
opponent posting, standings derived.

## 7 · Moments

Measured 🛰 (longest drive, closest-to-pin — from passive position samples the
GPS screen already creates; confirm card: "~283y drive — count it?") · Auto ⚡
(birdie/eagle from gross) · Honor 🤝 (chip-in, sandy, snake — one tap).
Surfaces: ticker, Records card → **trophy room** (drive drawn on the real hole
map, record lineage "the belt changes hands", Snake in mud glass, 1.5s bloom
ceremony, push when your record falls). Group-level all-time records persist.

## 8 · Groups

Group = named crew; members carry **name + phone (mandatory)**, resolving to
accounts via the existing phone-identity. The board: shared rounds
(**opt-in per round** — the share button is the brag button), season matches,
tournaments, fallen records, reactions; pushes to members on share. Tournaments
and seasons attach to a group; records go group-level and permanent.

## 9 · Conversational & proactive setup

Create/Edit gain "…or tell cAdd-Ɪ the plan" → LLM extracts onto the format
registry → pre-filled review screen (amber markers show gaps). Home, with
location permission and app open at a course: one `search_courses` by position
→ "⛳ At Twin Creeks? Quick round ›" card (no background geofencing — PWA
limit, stated honestly).

## 10 · Wallet (Drop 4; gated on Clerk production cutover)

Prepaid top-ups **$5/$10/$20** ($1 *starter credit* free — no $1 purchase: a
30¢ card fee on $1 is 33%); balances in **dollars, not coins**; **closed-loop
only** (wallets pay cAdd-Ɪ, never each other — stays ordinary single-merchant
prepaid, outside money-transmitter scope). Append-only `ledger`, balance
derived, every debit tagged with true `cost_micros` beside price → margin
dashboard for free. Stripe Checkout + saved card auto-refill; PWA = no app-store
cut. Core (scoring/boards/photos/match play) stays **free** forever; the wallet
funds the GolfKit/caddie layer: ~**$0.25/player/round** course-powered group
days (organizer pays), ~**$1.00/round** solo with caddie + greens.
**Rule: no payments on a development Clerk instance** — production cutover
lands before this drop.

---

## 11 · Drop plan (one PR per drop; merge = approval = deploy)

| Drop | Repo | Contents | Regression surface |
|---|---|---|---|
| 0.0 ✅ | api | GolfKit lib + gated proxy (`v3.7-golfkit`) | none (additive) |
| 0.1 | api | this document | none |
| **0a** | web | Rename TOTO→cAdd-Ɪ: manifest, icons (A), new splash, titles, install copy, footer, SW cache `caddi-shell-*` | SW cache swap (old caches cleaned on activate); splash timing |
| **0b** | web | Design tokens + reskin to the constitution (white/saffron/glass), screen by screen | visual-only; team colors untouched; broad CSS surface — device pass required |
| **1** | api+web | Course attach (search/tee picker, snapshot), handicaps + allocation, **gross entry**, net/Stableford registry, honor+auto moments, hole context on Entry | migrations; Entry flow; deriveBoard additive branch |
| **2** | api+web | `rounds`, solo play + My Round, `groups` + board + share, season matches + windows + standings | new surfaces mostly; Home layout |
| **3** | api+web | Course pack + device cache, GPS left-rail/touchable course (satellite tier), plays-like, wind, pin marking, measured moments, Round Mode; **register Requested Courses (§5.6)** | location permission flow; perf/battery; offline pack |
| **4** | api+web | cAdd-Ɪ brain (4 hats), voice (window/stem-tap/lifeline), bag learning, personas, **Clerk production cutover**, wallet + Stripe + ledger, usage admin | auth cutover (plan carefully); payments; LLM cost caps |

**Carry-over debt tracked**: Clerk production cutover (before wallet — currently
dev instance by owner's choice for the same 36 users); photo-outbox durability
(July's disappearing-photos hypothesis — unresolved); production runbook (paid
DB ✅, CORS set ✅, backups/domains open).

## 12 · Dev access

GolfKit calls from development: `POST /api/golfkit/call {tool,args}` with a
minted gate pass in `x-gate-pass`. Revoke the pass to revoke access. Current
balance ≈ $25 prepaid; typical dev pulls cost tenths of a cent.
