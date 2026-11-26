# Football Analysis

A keyboard-first workspace for manual football match video analysis. Watch a recording, pause, and tag
events, player involvement, substitutions, ball territory and match state against exact video
timestamps. Everything is saved to MongoDB, and the app produces score, shooting, territory,
match-state, player goal-exposure and goals-conceded reports with CSV / XLSX / JSON exports.

It works for any team: you create your own teams, players and matches, choose the match format
(1–11 players on the pitch) and the squad. Reports and exports use your team and match names.

- **Stack:** Node.js 22 LTS · Fastify 5 · MongoDB (official driver) · HTML5 `<video>` · Bootstrap 5 · jQuery · ES modules. No build step; all frontend libraries are served locally (no CDN).
- **Video:** public Google Drive link (anonymous download, no Google account or API key) or local upload, cached on the server's disk and streamed with full byte-range seeking.
- **Scope:** single analyst, local-first. No computer vision, xG or automatic attribution: every observation is entered by the analyst.

Contents: [Installation](#installation) · [Configuration](#configuration) · [Running](#running) ·
[Deployment](#deployment) · [Using the application](#using-the-application) ·
[Keyboard shortcuts](#keyboard-shortcuts) · [Conventions](#tagging-conventions) · [Reports & exports](#reports-and-exports) ·
[Testing](#testing) · [Architecture](#architecture) · [API](#rest-api) · [Operations](#operations-backup-cache-logs) ·
[Troubleshooting](#troubleshooting) · [Limitations](#known-limitations)

---

## Installation

Requirements:

| Component | Version | Notes |
|---|---|---|
| Node.js | 22 LTS or newer | ES modules, built-in test runner |
| MongoDB | 4.4 or newer | Standalone server is enough (no replica set needed) |
| FFmpeg / ffprobe | optional, recommended | Validates codecs/duration; remuxes MKV/MOV → MP4. Without it only MP4 signatures are checked |
| Google Chrome | for browser tests | Playwright uses the installed Chrome (H.264 support) |

```bash
npm ci
cp .env.example .env      # then edit, see below
npm run seed              # 26 default actions (idempotent; never overwrites your customisations)
npm start                 # http://127.0.0.1:3000
```

Optional demo data: `npm run seed:demo` creates a "Demo FC" team with 11 example players. It never creates match events.

## Configuration

All settings live in `.env` (or the process environment). Times are integer milliseconds and sizes are integer bytes.

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address. Any non-loopback host **requires** `AUTH_ENABLED=true` |
| `PORT` | `3000` | HTTP port |
| `MONGODB_URI` | `mongodb://localhost:27017/football_analysis` | Database (use a least-privilege user when MongoDB auth is on) |
| `MEDIA_CACHE_DIR` | `./data/media` | Persistent video cache. Video bytes never go into MongoDB |
| `MAX_VIDEO_BYTES` | `5368709120` (5 GiB) | Per-video limit, enforced even when the source sends no Content-Length |
| `MAX_CACHE_BYTES` | `21474836480` (20 GiB) | Total cache limit (ready + in-progress) |
| `MAX_CONCURRENT_IMPORTS` | `1` | Parallel Drive imports |
| `MAX_MATCH_BSON_BYTES` | `12582912` (12 MiB) | Budget per match document (MongoDB's limit is 16 MiB) |
| `MAX_NOTE_LENGTH` | `4000` | Characters per note |
| `DEFAULT_CORRECTION_MS` | `1000` | Default reaction-delay correction for new matches |
| `AUTH_ENABLED` | `true` | Single-user login. `false` is only accepted when `HOST` is loopback |
| `ADMIN_PASSWORD_HASH` | — | Generate with `npm run hash-password` |
| `SESSION_SECRET` | — | ≥ 32 characters; generate with `npm run generate-secret` |
| `SESSION_TTL_MS` | `43200000` | Session lifetime (12 h) |
| `COOKIE_SECURE` | `false` | Set `true` when served over HTTPS |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy (correct client IPs for login rate limiting) |
| `LOG_LEVEL` | `info` | `fatal` … `trace`, or `silent` |
| `FFPROBE_PATH`, `FFMPEG_PATH` | `ffprobe`, `ffmpeg` | Tool locations (auto-detected) |
| `FFMPEG_REMUX` | `true` | Stream-copy remux of non-MP4 containers with H.264 video |
| `DRIVE_TIMEOUT_MS`, `DRIVE_MAX_REDIRECTS` | `30000`, `5` | Outbound Drive request limits |
| `IMPORT_DIR` | unset | Optional server-local folder whose video files can be imported by name |

**Startup fails on unsafe settings**: auth enabled without a valid hash or a long enough secret, or auth disabled on a non-loopback address.

Create login credentials:

```bash
npm run hash-password          # prompts; or: echo 'my long password' | npm run -s hash-password
npm run generate-secret
```

Put the outputs in `ADMIN_PASSWORD_HASH` and `SESSION_SECRET`. The hash format is
`scrypt:N:r:p:salt:hash`. It contains no `$`, so it can be pasted into `.env` files, including Docker Compose ones, without escaping.

For purely local use you can set `AUTH_ENABLED=false` with `HOST=127.0.0.1`. Mutating requests are still
CSRF-protected.

## Running

```bash
npm start            # production-style start
npm run dev          # restart on file changes
```

Open `http://127.0.0.1:3000`. Health check: `GET /health` returns `{status, db, uptimeS}`, or 503 when the database is down.

Graceful shutdown (SIGINT/SIGTERM) stops accepting imports, aborts running ones (marked as retryable),
closes streams and the database connection.

## Deployment

### Docker Compose

`compose.yaml` runs the app and MongoDB with persistent volumes (`media` → `/data/media`, `mongo-data`).
MongoDB is not published, and the app is published on **host loopback** `127.0.0.1:3000` by default.

```bash
cp .env.example .env
# set ADMIN_PASSWORD_HASH and SESSION_SECRET (auth is forced on inside the container)
docker compose up -d --build
docker compose logs -f app
```

The image includes FFmpeg, runs as the non-root `node` user, seeds default actions on start and has a
health check. To publish beyond loopback, set `PUBLISH_ADDR=0.0.0.0` (and `PUBLISH_PORT`) only behind HTTPS.

### Manual (systemd or similar)

`npm ci --omit=dev`, `npm run seed`, then run `node src/server.js` under a process manager with the
`.env` above. Keep `MEDIA_CACHE_DIR` on a persistent disk with room for your videos.

### Reverse proxy (HTTPS, large uploads, range streaming)

Serve the app behind HTTPS and set `COOKIE_SECURE=true` and `TRUST_PROXY=true`. Example for nginx:

```nginx
server {
  listen 443 ssl;
  server_name analysis.example.org;
  client_max_body_size 6g;            # ≥ MAX_VIDEO_BYTES for local uploads
  proxy_request_buffering off;        # stream uploads straight to the app
  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;              # don't buffer video range responses
    gzip off;                         # never compress video
  }
}
```

## Using the application

1. **Teams & players**: create a team and add players (name, optional shirt number and position).
   Players are archived, never deleted. Each match keeps its own roster snapshot, so renaming or archiving
   a player never changes historical matches or reports.
2. **Actions & shortcuts** (optional): rename actions, re-assign keys, enable/disable, add custom actions,
   change the zone-toggle key. Conflicting or reserved keys are rejected.
3. **New match**: title, team, opponent, date, timestamp correction, match format (5/6/7/8/9/11-a-side or
   custom 1–11), the ordered starting lineup (slots 1…N) and substitutes. Then attach a video:
   - **Google Drive link**: the file must be shared with *anyone with the link* and allow downloading.
     The server downloads it once into the cache, showing progress, then validates it. Cancel or retry is
     available, and re-importing the same link reuses the cached copy.
   - **Upload file**: MP4 (H.264/AAC recommended), streamed to disk with progress.
   - **Cached videos**: reuse a video that is already in the cache.
4. **Workspace** (`Analyse`):
   - Seek to kick-off and click **Start period here**. Choose the name, initial zone, initial match
     state and lineup. For later periods the previous period's final lineup is copied and stays editable.
   - Watch, pause and tag with the keyboard (see below). Tags are saved immediately. The header shows
     *Saving… / Saved / unsaved*, and failed saves stay listed with **Retry / Discard**. Nothing is lost silently.
   - **Substitution** (`U`): choose the incoming bench player per changing slot. All changes are saved as
     one batch, and the incoming player takes the slot.
   - **Zones / match state**: use the buttons or keys. Zone changes made during playback don't pause the video.
   - **Reviewed up to here**: confirms your coverage of a period (the report cutoff for open periods).
     Seeking alone never advances it.
   - **End period** (`Z`): closes the period at the exact frame and stops playback.
   - **Timeline**: filter by period, type, action, direction, involved player, player on pitch or zone.
     Clicking a row pauses and seeks to that record without creating a tag. The pencil opens the editor
     (time, direction, action, player roles, stoppage effect, linked shot, notes, same-time order, delete).
   - The resume position is saved automatically (on pause, after seeking, every 10 s and on leaving).
5. **Reports**: score by period, shooting, restarts/discipline, territory, match state, player exposure,
   goals conceded (lineup, zone, explicit involvement, preceding events), the player × goal presence matrix,
   and definitions. Timestamps link back into the workspace. Exports are under **Export**.
6. **Player highlights** (`/highlights.html?id=<match>&player=<player>`, reachable from the match list,
   the workspace header and the report): choose a player to get a clip reel of every event in which that
   player's involvement was explicitly recorded (any role; being on the pitch is not involvement). Each clip
   runs from *Before* seconds ahead of the event to *After* seconds past it (default 5 s / 5 s). Clips stay
   inside their period, so no half-time footage, and overlapping clips are merged. Filter by action or role.
   Clicking an event in the list plays only that event's window and then stops; clicking a clip's header
   plays that clip and stops. Play, `N`/`P` and the reel bar play the reel, and with auto-advance on,
   playback jumps from clip to clip. Keys: `Space` play/pause, `N`/`P` next/previous
   clip, `R` replay, `←`/`→` ±2 s, `↑`/`↓` speed. Read-only: it never changes the match.

## Keyboard shortcuts

Shortcuts use the physical key (`KeyboardEvent.code`), so they work with any layout and with Num Lock off.
They are ignored while typing in inputs or dialogs, key auto-repeat never creates tags, and
Ctrl/Alt/Cmd combinations are left to the browser.

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `←` / `→` | Seek −5 s / +5 s |
| `Shift` + `←` / `→` | Seek −1 s / +1 s |
| `↑` / `↓` | Speed up / down: 0.25×, 0.5×, 1×, 1.25×, 1.5×, 2× |
| `Num 1`–`Num 9` | Select the player **currently** in lineup slot 1–9 |
| `Num /`, `Num *` | Select slot 10, 11 (11-a-side) |
| `Num 0` | Clear the selected player |
| `` ` `` (backquote) | Toggle Zone A ↔ B (asks A/B when the zone is Unknown) |
| `Shift` + `` ` `` | Zone Unknown |
| `Backspace` | Undo your last tag from this session |
| `Esc` | Close dialog / clear selection / exit focus mode |
| letter | Tag the action (**F**, for your team) |
| `Shift` + letter | Tag the action (**A**, against your team) |

**Player chooser.** When a tagged action credits one of your players (for example `G` for a goal for your
team, `P` for your bad pass, `Shift`+`F` for a foul your player committed), the video pauses, the timestamp is
captured, and a player chooser opens with the lineup at that moment. Press the slot number (`1`–`9` on the
number row or numpad, `Num /` / `Num *` for slots 10–11) to save the tag with that player, `0` to save it with
no player, `Enter` to keep the highlighted (pre-selected) player, or `Esc` to cancel the tag. The role defaults
by action (performer, recipient for a foul you won, and so on) and can be changed in the dialog. Opponent actions
(`Shift` + letter for technical actions, goals against, corners, goal kicks, ball out) never ask. Turn the
chooser off per action with **Ask player** on the Actions page; those actions then use the selected player as
before.

Default action keys:

| Key | Action | Key | Action | Key | Action |
|---|---|---|---|---|---|
| G | Goal | L | Ball lost | K | Corner |
| S | Shot on target | R | Ball recovered | J | Goal kick |
| W | Shot off target | V | Successful dribble | O | Outside / ball out |
| B | Shot blocked | X | Unsuccessful dribble | F | Foul |
| Q | Shot (unspecified) | T | Tackle | H | Handball |
| C | Successful pass | I | Interception | U | Substitution |
| P | Bad pass | E | Clearance | A | Play restart |
| M | Missed marking | D | Defensive positioning error | Z | End of period |
| Y | Goalkeeper save | N | Tactical note | | |

**Tagging focus mode** (workspace toggle): `Tab` toggles the zone instead of moving focus. A banner is
shown, and `Esc` exits. Outside that mode, `Tab` keeps normal focus navigation.

## Tagging conventions

- **Timestamps.** When you tag, the video pauses and its exact time is captured. The stored time is that
  time minus the correction (default 1 s of *video* time, at any playback speed), never earlier than the
  period start. Several tags in the same pause share one timestamp. Enable **Exact frame** when you have
  seeked to the precise moment, to avoid double correction. Period starts and ends are always exact. The
  raw time and correction are stored and shown in the editor. Changing the correction never rewrites
  existing tags.
- **Direction F/A**: F = for your team, A = against. Shots and goals: whose attempt. Fouls and
  handballs: who receives the decision. Ball out: who gets the restart (an assumption — confirm it for
  your data). Technical actions (passes, ball lost, dribbles, tackles, marking…): the **acting team**, so
  a bad pass by your team is `pass_bad` F. Unknown is separate from F, and commands have no direction.
- **Players and roles**: performer, recipient, direct contributor, indirect contributor, involved
  (unspecified). The selected player is attached with a default role only to your team's actions
  (and fouls: F → recipient, A → performer). Opponent actions and goals against get no player unless you
  add explicit involvement in the editor. Being on the pitch is **never** treated as involvement.
  The selection is cleared when that player isn't on the pitch at the tagging time.
- **Zones**: A = your team's half and B = the opponent's half, whatever the attacking direction in the
  video. Zone is **not possession**. Use Unknown for unobserved time, and mark gaps when skipping footage.
- **Match state** (in play / stopped / unknown) is independent of video play/pause. Goals and ball out
  stop play. Fouls, handballs, corners and goal kicks stop it by default; edit the tag for advantage.
  Corners and goal kicks record the award, and **Play restart** (`A`) records the execution.
  Resuming the video never restarts play.
- **Ordering**: records sort by video time, then entry sequence. A substitution entered before a goal at
  the same timestamp applies to that goal; use *Move earlier/later* in the editor to change the order.
  Backdated tags are inserted chronologically, and any edit that would make a later substitution invalid is
  rejected with the conflicting record named.

## Reports and exports

- **Cutoff**: closed periods are reported to their end. Open periods are reported up to the later of the
  confirmed coverage and the last recorded tag (marked *provisional*), or to an explicit cutoff you enter.
- **Zero denominators return N/A**, never 0. For example, the off-pitch rate of an always-on player is N/A.
- **Shots**: a goal counts as an on-target attempt unless it's linked to an already logged shot, in which
  case the pair counts once. Unspecified shots count as attempts with unknown outcome.
- **Exposure** (minutes on/off, goals for/against while on, GA per 10 minutes, on − off) is observational
  correlation, not blame. Direct/indirect counts come only from explicitly recorded roles.
- **Exports** (all from the same tables):
  - **XLSX**: sheets Events, Substitutions, Zone Intervals, Match State Intervals, Player Exposure,
    Goals Conceded, Match Metadata (with cutoffs and metric definitions).
  - **CSV ZIP** of the same tables (UTF-8 with BOM), or **events only CSV**.
  - **JSON backup** (versioned `football-analysis-backup` v1): enough to reconstruct tags, lineups and territory.
  - User text starting with `= + - @` (and tab/CR) is prefixed with `'` against spreadsheet formula
    injection. The video source link is included only if you tick *Include video source link*.
    Resource keys, cookies and video bytes are never exported.

## Testing

```bash
npm test                  # unit + integration (needs a local MongoDB; uses throw-away databases)
npm run test:unit         # pure domain / parsing tests only
npm run test:integration  # Fastify inject tests against MongoDB (TEST_MONGODB_URI to override)
npm run test:e2e          # Playwright browser tests (system Google Chrome; PW_CHANNEL= for bundled Chromium)
```

FFmpeg generates the video fixtures on first run (`tests/fixtures/generated/`, git-ignored).
Google Drive HTTP is **mocked** in automated tests. That proves the pipeline's handling of redirects,
confirmation pages, quota/permission pages, interrupted and oversized transfers, but **not** live Drive
behaviour. The live check is manual:

```bash
npm run smoke:drive -- "https://drive.google.com/file/d/<FILE_ID>/view"
```

It imports through the real anonymous adapter into a temporary cache, then performs range reads and
decodes frames near the beginning/middle/end. Results are written to `data/smoke-results/`. Playback
rates in the browser are covered by the Playwright suite.

## Architecture

```text
src/
  app.js                  Fastify instance (used by tests)       server.js   startup + graceful shutdown
  config.js               env parsing/validation                  plugins/    auth (sessions, CSRF, login)
  routes/                 thin HTTP handlers: roster, actions, matches, media, reports, health
  services/
    matchService.js       aggregate command service (revision, idempotency, undo, validation)
    exportService.js      CSV/XLSX/JSON builders
    media/                driveUrl, netGuard (SSRF), driveAdapter, probe (ffprobe/remux), mediaService (queue + cache)
  domain/                 PURE modules shared with the browser: time, actions, timeline, analytics
  repositories/db.js      connection, idempotent indexes/migration metadata, seeding
  lib/                    errors, HTTP range parsing, CSV/formula escaping
  public/                 HTML pages + js/ (api, common, pages/, workspace/: player, queue, log)
scripts/                  seed, hash-password, drive-smoke-test
tests/                    unit/, integration/, e2e/
```

Key design decisions:

- **One match = one MongoDB document** (roster snapshot, periods, settings, a unified `timeline` of
  `event | substitution | zone | match_state | period_end` records, `revision`, `nextSequence`). Every
  structural change goes through one command service: load → idempotency check (`commandId`) → revision
  check → apply to a copy → validate the whole timeline → size budget → atomic update on
  `{_id, revision}`. This gives atomic multi-record edits on a standalone MongoDB.
- **Derived state is never stored.** Lineup, zone and state intervals, elapsed time, score and exposure
  are recomputed from each period's initial conditions by pure functions in `src/domain/`. The browser
  imports the same modules (`/domain/*.js`), so the workspace shows historical state instantly when you
  seek, while the server stays authoritative.
- **Undo** is a server-side inverse taken from a bounded command receipt log. It's refused if the
  affected records changed since.
- **Media** is downloaded or uploaded to `<id>.part` with backpressure and size limits, sniffed (HTML and
  executables rejected), probed, optionally remuxed, then atomically renamed to `<id>.mp4`. Statuses
  (`queued → downloading → validating → ready | failed | canceled`, plus `removed`) are persisted.
  Interrupted jobs become retryable failures on restart.

## REST API

All under `/api`. JSON in and out (except media and downloads). Errors use
`{ "error": { "code", "message", "details" } }` with status 400 (malformed), 401, 403 (CSRF), 404,
409 (stale revision / timeline conflict / confirmation required), 413 (size), 422 (invalid domain value).
Mutations need the `X-CSRF-Token` header (from `GET /api/auth/session`). Timeline commands accept
`commandId` (UUID, idempotent retries) and `expectedRevision`.

| Method | Route | Purpose |
|---|---|---|
| GET/POST | `/api/teams`, PATCH/DELETE `/api/teams/:id` | Teams (DELETE archives) |
| GET/POST | `/api/players`, PATCH/DELETE `/api/players/:id` | Players (`?teamId=`; DELETE archives) |
| GET/POST | `/api/action-types`, PATCH/DELETE `/api/action-types/:id`, POST `…/:id/restore` | Action library |
| GET/PUT | `/api/settings/keyboard` | Zone-toggle key |
| GET/POST | `/api/matches` | List / create |
| GET/PATCH/DELETE | `/api/matches/:id` | Read / update metadata, lineup, settings, media / delete |
| POST | `/api/matches/:id/periods` | Add period |
| PATCH/DELETE | `/api/matches/:id/periods/:periodId` | Edit / remove (`?confirm=true` when non-empty) |
| POST | `/api/matches/:id/periods/:periodId/end` | End period |
| PATCH | `/api/matches/:id/progress` | Resume position (no revision bump) / coverage |
| GET | `/api/matches/:id/timeline` | Sorted records; filters `periodId, kind, actionCode, direction, playerId, onPitch, zone` |
| POST | `/api/matches/:id/events` · `/substitutions` · `/zones` · `/match-state` | Tagging commands |
| PATCH/DELETE | `/api/matches/:id/timeline/:recordId` | Edit (incl. `moveSequence`) / delete |
| POST | `/api/matches/:id/undo` | Undo a command by `commandId` |
| GET | `/api/matches/:id/state?videoMs=&sequence=&inclusive=` | Lineup, bench, zone, match state, period, score at a time |
| GET | `/api/matches/:id/analytics?cutoffMs=` | Reports |
| GET | `/api/matches/:id/export?format=csv\|events-csv\|xlsx\|json&cutoffMs=&includeMediaSource=` | Exports |
| POST | `/api/media/imports` | Queue a Drive import (`{url, reimport}`) |
| POST | `/api/media/uploads` | Multipart streaming upload |
| GET | `/api/media`, `/api/media/:id` | Status and progress (no resource keys or upstream URLs) |
| POST | `/api/media/:id/retry`, `/api/media/:id/cancel` | Retry / cancel |
| DELETE | `/api/media/:id/cache` | Remove cached bytes, keep metadata and tags |
| GET/HEAD | `/api/media/:id/content` | Byte-range video stream |

**Range behaviour:** single ranges (`bytes=0-1023`, `bytes=500-`, `bytes=-500`) return `206` with
`Content-Range`. Unsatisfiable ranges return `416` with `Content-Range: bytes */SIZE`. Multi-range or
malformed `Range` headers are ignored and the full file is returned with `200` (permitted by RFC 9110).
`HEAD` sends headers only.

## Operations: backup, cache, logs

- **Database backup** (independent of the JSON export):
  `mongodump --uri "$MONGODB_URI" --archive=fa-$(date +%F).gz --gzip` and restore with
  `mongorestore --uri "$MONGODB_URI" --archive=fa-YYYY-MM-DD.gz --gzip --drop`.
  With Compose: `docker compose exec mongo mongodump --archive --gzip > fa.gz`.
- **Media cache**: files are `MEDIA_CACHE_DIR/<mediaId>.mp4`. Remove a video from the match setup page
  (*Remove cached file*) or with `DELETE /api/media/:id/cache`; tags are kept. A file that is being
  streamed cannot be removed. Back up the cache folder only if re-downloading or re-uploading is impractical.
- **Logs**: structured JSON (Pino) on stdout, with no cookies, query strings, resource keys or upstream
  URLs. Import failures, mutation errors, startup and shutdown are logged.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `Configuration error: …` at startup | Unsafe or missing auth settings, see [Configuration](#configuration) |
| Drive import fails with *access denied* | The file isn't shared with "anyone with the link", or downloading is disabled by the owner |
| *Quota exceeded* | Google limits anonymous downloads of popular files. Retry later or upload the file locally |
| *Google Drive returned a web page* | Drive served a warning/error page instead of the video. Use a direct file link (not a folder) or upload locally |
| *Unsupported codec* | Convert to MP4 H.264/AAC (`ffmpeg -i in.mov -c:v libx264 -c:a aac out.mp4`) and upload |
| Video won't play / black frame | Browser lacks the codec (e.g. HEVC). Use H.264. Chromium builds without proprietary codecs can't play H.264; use Chrome/Firefox |
| Keys do nothing | Focus is in a text field or a dialog is open. Click the video area. Ctrl/Alt combos are intentionally ignored |
| "Not inside a period" | Start a period at kick-off, or seek back into a period (half-time is outside periods) |
| "Match changed elsewhere" | Another tab edited the match. The workspace reloads state, so review, then *Retry* or *Discard* the unsaved tag |
| Substitution rejected with a time | A later substitution would become invalid. Fix or delete the named record first |
| Large uploads fail behind a proxy | Raise `client_max_body_size` and the timeouts, and disable request buffering (see nginx example) |
| Port already in use | Change `PORT` |

## Known limitations

- **Live Google Drive** compatibility is best-effort: anonymous download behaviour, quotas and
  confirmation pages are controlled by Google. The automated tests mock Drive. See `PROGRESS.md` for the
  status of the live 1–2 GB smoke test.
- Dismissals (red cards) and injuries without replacement, i.e. a variable number of players on the
  pitch, are **not supported** and are never represented as substitutions.
- Action shortcuts use letters, digits and punctuation keys. Shift is reserved for direction and
  Ctrl/Alt/Cmd for the browser, so modifier shortcuts aren't offered.
- Single analyst. Concurrent edits from two tabs are detected (revision conflict), not merged.
- Undo history covers the current browser session (server receipts keep the last 200 commands).
- P1 features (combined timeline, lineup-combination and cross-match reports, JSON restore, replay
  pre-roll, speed-adjusted correction) aren't implemented yet.
