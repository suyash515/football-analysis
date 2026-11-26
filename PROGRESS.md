# Football Analysis — Development Progress

Source of truth: `united-fc-match-tagger-technical-spec.md` (unchanged). The product is built as the generic
**Football Analysis** platform: every team or player name in the spec is treated as an illustrative example,
and teams, players, formats and rosters are user-managed.

Status legend: ✅ done · 🟡 partial · ⏳ pending · ⛔ blocked
Last updated: 2026-11-26

## Implementation plan and status (spec §19 order)

| # | Task | Spec | Status |
|---|---|---|---|
| 1.1 | Skeleton: config, Fastify app, Pino, error shape, health | §2, §12, §16, §17 | ✅ |
| 1.2 | MongoDB init (idempotent indexes, schema metadata), seed of 26 actions | §7, §11.1 | ✅ |
| 1.3 | Auth: scrypt hash, server-side sessions (TTL), HttpOnly SameSite cookie, CSRF, login rate limit, unsafe-config refusal | §2, §16 | ✅ |
| 1.4 | Drive URL parsing + SSRF-guarded anonymous download adapter | §3.1, §16 | ✅ (mocked + live 404 check; live video ⛔ see V06) |
| 1.5 | Persistent import queue: statuses, progress, retry/cancel, restart recovery, cache limits, reuse | §3.1, §3.2 | ✅ |
| 1.6 | Local streaming upload, ffprobe validation, FFmpeg remux, optional import dir | §3.1 | ✅ |
| 1.7 | Byte-range media endpoint (GET/HEAD, 206/416) | §3.2 | ✅ |
| 1.8 | Native player, custom controls; large-file import/seek validation | §3.3, V01–V06 | ✅ (V06 live Drive ⛔) |
| 2.1 | Teams + players (create/edit/archive), roster snapshots | §4 + generalization | ✅ |
| 2.2 | Match setup (team, format 1–11, lineup, substitutes, correction, video) | §4 | ✅ |
| 2.3 | Action configuration, shortcut collision detection, zone-key setting | §6, §7 | ✅ |
| 2.4 | Aggregate command service (revision, idempotency, receipts, undo) | §11.4 | ✅ |
| 2.5 | Workspace: player panel, keyboard controller, actions, event log, editor, undo | §5, §6, §13 | ✅ |
| 3.1 | Substitutions, zones, match state, periods, coverage, historical reconstruction | §8–§10 | ✅ |
| 4.1 | P0 analytics | §14.1 | ✅ |
| 4.2 | Exports: CSV ZIP, events CSV, XLSX, JSON backup | §15 | ✅ |
| 4.3 | Playwright E2E | §18 | ✅ |
| 4.4 | Dockerfile / Compose, README | §17 | ✅ (image builds; compose stack verification left to the owner) |
| 4.5 | Player highlights page: per-player clip reel from explicitly recorded involvement (`src/domain/highlights.js`, `/highlights.html`) | addition (not in spec) | ✅ |
| P1 | Combined timeline, advanced reports, JSON restore, replay pre-roll, speed-adjusted correction | §14.2 etc. | ⏳ not started (by design: P0 first) |

## Test results (last run 2026-11-26)

| Suite | Command | Result |
|---|---|---|
| Unit (domain, parsing, SSRF, ranges) | `npm run test:unit` | 40 / 40 pass |
| Integration (Fastify inject + MongoDB 4.4) | `npm run test:integration` | 29 / 29 pass |
| Browser (Playwright, Google Chrome) | `npm run test:e2e` | 11 / 11 pass |

## Acceptance scenarios (§18)

| ID | Status | Evidence |
|---|---|---|
| V01 | ✅ | `tests/unit/media.test.js` (link shapes, resource key, no credentials) |
| V02 | ✅ | `tests/integration/media.test.js`: mocked Drive import with progress; 300 MiB stream without Content-Length, RSS growth < 150 MiB; cache survives restart. Manual: real 1.52 GB H.264 file uploaded to a running server in ~3 s with server RSS flat at ~155 MiB |
| V03 | ✅ | Confirmation form, sign-in redirect, quota/permission/404 pages, HTML disguised as video, interrupted and truncated transfers, declared and undeclared over-limit sizes, HEVC rejection, no `.part` left behind |
| V04 | ✅ | Closed/open/suffix ranges, 416, multi-range → 200, HEAD without body, path traversal rejected, streams released |
| V05 | ✅ | Upload fallback + far seeks in Chrome (E2E) |
| V06 | ⛔ blocked | **No real public 1–2 GB Google Drive video link was supplied**, and a web search found no usable public fixture. Done instead: (a) the live anonymous adapter against real Google servers (DNS/TLS guard, redirects) correctly classifies a non-existent file as `DRIVE_NOT_FOUND`; (b) a local 1.52 GB / 25 min H.264 file, played in Google Chrome, seeked to 0:03 / 12:30 / 24:55 in 26–62 ms, and all six rates (0.25–2×) advanced video time correctly (2× at 24:55 stopped at the end of the media, as expected); ffmpeg decoded frames at 5 s / 750 s / 1490 s through HTTP range requests. Run `npm run smoke:drive -- "<link>"` with a real link to complete V06 |
| K01–K04 | ✅ | `tests/e2e/workspace.spec.js` |
| T01–T04 | ✅ | unit + integration + E2E |
| E01–E04 | ✅ | legacy §7.2 mappings as fixtures (player names generalized); roles; edit/delete/undo |
| L01–L04 | ✅ | batch/returning player, conflict naming the later record, same-time sequence + reorder, two periods |
| Z01–Z04 | ✅ | intervals, historical zone, insert/delete, seek has no side effects, known-zone denominator |
| M01–M03 | ✅ | match state independent of video, stopping effects editable, period end, provisional reports |
| A01–A04 | ✅ | §14.3 fixture exact; per-goal exposure = lineup size; linked shot once; no inferred involvement |
| P01 | ✅ | restart test (media/metadata), E2E reload (events, notes, roles, position) |
| P02 | ✅ | duplicate `commandId` → one record; stale revision → 409 with current revision |
| P03 | ✅ | E2E: network abort and HTTP 500 keep the tag visibly unsaved; retry saves exactly once |
| X01 | ✅ | CSV ZIP/XLSX/JSON consistency, BOM, quoting, newline/accents, formula escaping |
| S01 | ✅ | host allowlist, private-IP redirects, DNS guard, oversize, invalid IDs, 401/403/CSRF/origin, login rate limit |
| S02 | ✅ | p95 tagging latency < 200 ms during a slow import |
| Property invariants | ✅ | zone/state durations sum to covered time; Σ playing time = covered × lineup size; goals counted once; no negative intervals |

## Technical decisions

- **Generalization**: a `teams` collection was added. Players belong to a team, matches snapshot the team
  name and roster, and "F" / Zone A always refer to the match's team (labels are dynamic). No team
  names are hardcoded; `npm run seed:demo` creates a neutral "Demo FC" for demos only.
- **Formats**: 1–11 players on the pitch (presets 5/6/7/8/9/11-a-side + custom). Slots 1–9 use Numpad 1–9;
  slots 10–11 use `Num /` and `Num *`, a deliberate extension of the spec's 1–9 cap for 11-a-side.
- **One match aggregate** with a unified timeline and command receipts (last 200) for idempotency and
  undo. Edits that invalidate later records return 409 `TIMELINE_CONFLICT` naming the record.
- **Pure domain modules shared with the browser** (`/domain/*.js`), so seeking reconstructs state locally
  with the same code the server uses.
- **Report cutoff for open periods** = max(confirmed coverage, last recorded tag), overridable. Events
  exactly at the cutoff are counted (instants have zero duration).
- **Turnovers** = recorded `ball_lost` actions (documented in definitions).
- **Same-time ordering** is edited with "move earlier/later" (sequence swap), not free sequence numbers.
- **Redundant zone command** = no-op (no revision bump, the UI explains it).
- **Multi-range requests** are ignored → full 200 response (documented).
- **Media**: always cached before playback (no Drive range proxying). Remux is stream-copy only (audio is
  transcoded to AAC only if needed), and the duration is verified unchanged.
- **CSRF**: a token header is required for every mutation, including local unauthenticated mode, plus a
  same-origin check.
- **Password hash format** `scrypt:N:r:p:salt:hash` (`:` instead of `$`, because Docker Compose interpolates
  `$` in `.env` files; the legacy `$` form is still accepted).
- **Workspace dialogs have no fade animation**: Bootstrap ignores `hide()` mid-animation, which could drop
  fast keyboard confirmations and swallow the next key.
- **Player chooser** (product-owner request, 2026-11-26; overrides §5 "no confirmation modal for normal tags"
  for player-crediting actions): an action whose role for the chosen direction is non-null opens a chooser after the
  timestamp is captured. Slot number keys save immediately, `0` = team-level, `Enter` keeps the pre-selection, `Esc`
  cancels. Per-action `askPlayer` flag (default on; missing = on for actions stored before the flag existed).
- **Keyboard** uses a native `keydown` listener (jQuery events don't expose `event.repeat`).
- **Browser tests** run on the installed Google Chrome (`channel: 'chrome'`) because it plays H.264.
- **Report charts** (2026-11-26) are hand-built SVG (`public/js/report/charts.js`), no chart library. Data prep is
  pure and unit-tested (`domain/chartData.js`). They use the "match clock": covered periods placed end to end, with
  half-time removed. All charts come from the analytics payload plus the match timeline; no extra endpoints. The page
  CSP forbids inline `style=` attributes, so show/hide uses classes and sizes go through the CSSOM. Match-state colours
  are now teal (in play) / amber (stopped) instead of green/red, so they don't read as "us/them".

## Pending requirements

- V06 live Drive smoke test: needs a real public 1–2 GB video link (`npm run smoke:drive -- "<link>"`).
- Docker Compose stack: image build verified; full compose run left to the owner (the hash-format issue
  found during that attempt is fixed).
- P1 features (§1.2, §14.2): not started.

## Known limitations

- Live Drive behaviour (redirect shapes, confirmation pages, quotas) is Google-controlled and only
  verified with mocks plus a live not-found check.
- No dismissals or injuries without replacement (constant number of players on the pitch).
- Action shortcuts can't use modifier keys (Shift = direction; Ctrl/Alt/Cmd reserved for the browser).
  Digits and punctuation are assignable instead.
- Undo is per browser session; concurrent tabs are detected, not merged.
- Without ffprobe, only MP4 signatures are validated and the duration is unknown (no out-of-video bound).
- `npm audit --omit=dev`: `@fastify/static` was upgraded to v11 to clear a high-severity path advisory. Two moderate advisories remain: `exceljs` → `uuid` (buffer bounds check in uuid v3/v5/v6 when a buffer is passed). ExcelJS doesn't use that path for our exports, and the only "fix" offered is a breaking downgrade to exceljs 3.4, so it's left as is.
