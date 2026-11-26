# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project state

So far the repository holds only `united-fc-match-tagger-technical-spec.md` (no commits yet). That spec is the source of truth. Read the relevant section before you implement or change any behavior. The section numbers (§) below point into it.

What it describes: **United FC Match Tagger**, a local-first, single-analyst browser app for manually tagging football match video. The analyst watches a recording and uses keyboard shortcuts to tag events, player involvement, substitutions, ball territory and match state. Everything is saved to MongoDB against video timestamps, and the app produces player goal-exposure and team reports.

- P0 is the minimum release (§1.2). Build P1 only after the P0 acceptance tests pass. Computer vision, AI tracking, xG, live streams, multi-user editing and automatic blame attribution are out of scope.
- Implement in the §19 order: (1) skeleton, persistence, config, health, tests, Drive import/cache and native player; (2) roster, match/period setup, keyboard, action config, event log with save/edit/undo; (3) substitutions, zones, match state, historical reconstruction, period boundaries; (4) analytics, exports, Playwright E2E, security, Docker, docs.
- Definition of done (§19): no placeholder endpoints, fake persistence or invented results. Report the actual test results and any unimplemented requirements. Don't claim Google Drive works unless it was tested against a real public video. If the live smoke test (V06) is blocked, document why.

## Stack and planned commands (§2, §17)

Supported Node LTS, ES modules, Fastify (JSON schemas, Pino logging), the official MongoDB driver, static HTML + Bootstrap 5 + jQuery + modular JS served by Fastify. There is no SPA or build pipeline, and frontend dependencies are served locally, never from CDNs. ExcelJS (or similar) handles XLSX. `ffprobe`/FFmpeg are optional. Deployment is Docker Compose (app + MongoDB, persistent volumes for `/data/media` and the DB).

Planned scripts (they don't exist until the skeleton creates `package.json`):

```bash
npm ci
npm run seed     # seeds the 26 default actions (§7)
npm start
npm test         # unit (pure domain) + Fastify inject integration tests against a test MongoDB
# Playwright browser tests for keyboard/video workflows; Drive HTTP is mocked in CI
```

Config lives in `.env` (see the `.env.example` contents in §17). All times and sizes are in integer ms / bytes. `DEFAULT_CORRECTION_MS=1000`. `MAX_MATCH_BSON_BYTES` is 12 MiB.

## Architecture (planned layout §2.1)

`src/app.js` builds the Fastify instance (used by tests). `server.js` handles startup and graceful shutdown. Other directories: `plugins/` (mongo, auth, static, errors), `routes/` (thin), `services/` (media import, match aggregate, timeline commands), `domain/` (**pure** lineup/timing/zone/analytics/validation functions), `repositories/` (MongoDB, indexes, revisions), `jobs/` (persistent media import queue), `public/js/` (player, keyboard, tagging, state, timeline, API, reports).

### Match aggregate and the unified timeline (§8.2, §11)

- Each match is **one MongoDB document**: roster snapshot, periods, settings, `revision`, `nextSequence`, `lastVideoMs`, and a single ordered `timeline` array of records with `kind` ∈ `event | substitution | zone | match_state | period_end`. This choice gives atomic edits without replica-set transactions. Enforce the BSON size budget and the 4,000-char note cap. Video bytes never go in MongoDB.
- **Derived state is never persisted.** Lineup, zone intervals, match-state intervals, elapsed time, score and exposure are recomputed on demand by pure `domain/` functions that replay the timeline from each period's initial conditions. Seeking never mutates a global lineup or zone; the app derives the historical state at that frame. The browser may run the same domain logic locally for responsiveness, but the server stays authoritative.
- **Ordering:** sort by `videoMs`, then the per-match monotonic `sequence`. Intervals are half-open `[start, end)`. A substitution sequenced before a goal at the same timestamp applies to that goal. Backdated inserts go in chronological position, and every affected later record is revalidated (e.g. an edit that invalidates a later substitution returns a 409 that names the conflicting record).
- **Mutations:** every structural endpoint goes through one aggregate command service. It loads the match, applies the command to a copy, validates the whole affected timeline, then does an atomic `{_id, revision}` update that increments `revision`. A stale revision returns 409. `commandId` (UUID) makes retries idempotent, and record UUIDs act as a second guard. Undo is a server-side inverse command, checked against the current revision. Playback-position saves (`PATCH /progress`) must not bump the revision.
- Events that imply a stoppage store it on the event itself (`matchStateEffect: "stopped"`), so edit, delete and undo stay consistent. Period end writes both the `period_end` record and `period.endVideoMs` atomically.

### Timestamps (§8.1)

`rawVideoMs = Math.round(video.currentTime * 1000)`. `videoMs = max(periodStart, rawVideoMs - correctionMs)` in `corrected` mode. Correction is in **video time**, so it stays 1 s at any playback speed. Period boundaries and `exact` mode skip the correction. All tags made during one pause share the same raw timestamp. The server recomputes the corrected time. `video.currentTime` is the only clock; never use wall-clock time.

### Media pipeline (§3, §16)

The default MVP path is to import a public Google Drive file to the disk cache, then serve it from there. The flow: parse the file ID and `resourcekey`, use an isolated anonymous download adapter, stream to a `.part` file with backpressure and size limits, validate, then rename atomically. Import status is persisted (`queued → downloading → validating → ready | failed | canceled`) and imports run with bounded concurrency. `GET/HEAD /api/media/:id/content` serves single byte ranges with correct 206/416 handling via `fs.createReadStream`. Local MP4 upload is the fallback. SSRF rules: allowlist Google hosts, enforce HTTPS, reject private or loopback IPs at every redirect hop, and never build a generic URL proxy. Never log resource keys or upstream URLs, and never send them to the browser.

## Domain conventions that are easy to get wrong

- **Direction F/A** (§7.1): for shots and goals it means whose attempt. For fouls, handballs and ball-out it means who gets the decision or restart. For technical actions (bad pass, ball lost, …) it means the **acting team**, not who benefits. `unknown` ≠ `F`. `none` is for commands. Shift+letter means A.
- **Player roles:** `performer | recipient | direct_contributor | indirect_contributor | involved_unspecified`. Never infer involvement or blame from being on the pitch. Opponent actions default to no player.
- Lineup slots 1–9 map to Numpad 1–9 and are slots, not shirt numbers. Substitutions are atomic batches, and incoming players take over the outgoing players' slots. Dismissals and unreplaced injuries are not supported in P0.
- Zone A = United FC's half, B = the opponent's half, Unknown is always explicit. Zone is not possession. The A/B percentage denominator is A+B. Seeking alone never creates a transition or advances coverage.
- Match state (`in_play | stopped | unknown`) is independent of video play/pause. Never infer a restart from resuming the video.
- Analytics (§14): return `null`/N/A for zero denominators, never 0. A goal linked via `relatedEventId` to a shot counts as one attempt. Exposure is correlation, not blame. Exports escape spreadsheet formula injection and leave out resource keys by default.

## Acceptance tests

§18 lists the required scenarios (V01–V06 video, K keyboard, T timestamps, E events, L lineup, Z zones, M match state, A analytics, P persistence, X exports, S security), plus property invariants: interval durations sum to the covered period duration, and per-goal exposure sums to the lineup size. Use the legacy note mappings in §7.2 as test fixtures. The §14.3 synthetic exposure example is the exact expected output for A01.
