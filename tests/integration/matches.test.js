// API integration tests against a real MongoDB test database (Fastify inject).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { unzipSync, strFromU8 } from 'fflate';
import { createTestApp, setupMatch } from '../helpers.js';

let ctx;
before(async () => { ctx = await createTestApp(); });
after(async () => ctx.close());

const MIN = 60000;
const uuid = () => crypto.randomUUID();

async function newMatch(opts = {}) {
  const r = await setupMatch(ctx.api, { firstPeriodStart: 250000, ...opts });
  return { ...r, id: r.match._id, url: `/api/matches/${r.match._id}` };
}

test('T01/T03: server computes corrected time, clamps to period start and rejects out-of-period tags', async () => {
  const m = await newMatch();
  let r = await ctx.api('POST', `${m.url}/events`, { actionCode: 'pass_bad', direction: 'F', rawVideoMs: 687000, playbackRate: 2, players: [{ playerId: m.ids[4], role: 'performer' }], notes: 'Pass intercepted' });
  assert.equal(r.status, 201);
  const ev = r.body.upserted[0];
  assert.deepEqual([ev.rawVideoMs, ev.videoMs, ev.correctionMs, ev.timestampMode, ev.playbackRate], [687000, 686000, 1000, 'corrected', 2]);
  assert.equal(ev.actionLabel, 'Bad pass');
  const st = await ctx.api('GET', `${m.url}/state?videoMs=686000`);
  assert.equal(st.body.periodElapsedMs, 436000); // 07:16
  r = await ctx.api('POST', `${m.url}/events`, { actionCode: 'tackle', direction: 'F', rawVideoMs: 250400 });
  assert.equal(r.body.upserted[0].videoMs, 250000, 'clamped to period start');
  r = await ctx.api('POST', `${m.url}/events`, { actionCode: 'tackle', direction: 'F', rawVideoMs: 1000 });
  assert.equal(r.status, 422);
  assert.equal(r.body.error.code, 'OUTSIDE_PERIOD');
});

test('validation: bad direction, unknown action, unknown roster player, oversize note, malformed body', async () => {
  const m = await newMatch();
  const base = { rawVideoMs: 300000 };
  assert.equal((await ctx.api('POST', `${m.url}/events`, { ...base, actionCode: 'goal', direction: 'unknown' })).body.error.code, 'INVALID_DIRECTION');
  assert.equal((await ctx.api('POST', `${m.url}/events`, { ...base, actionCode: 'nope', direction: 'F' })).body.error.code, 'UNKNOWN_ACTION');
  assert.equal((await ctx.api('POST', `${m.url}/events`, { ...base, actionCode: 'foul', direction: 'F', players: [{ playerId: 'xyz', role: 'recipient' }] })).body.error.code, 'PLAYER_NOT_IN_ROSTER');
  assert.equal((await ctx.api('POST', `${m.url}/events`, { ...base, actionCode: 'foul', direction: 'F', notes: 'x'.repeat(4001) })).status, 413);
  assert.equal((await ctx.api('POST', `${m.url}/events`, { ...base, actionCode: 'foul', direction: 'F', extra: 1 })).status, 400);
  assert.equal((await ctx.api('POST', `${m.url}/events`, { ...base, actionCode: 'substitution', direction: 'none' })).body.error.code, 'NOT_AN_EVENT_ACTION');
  assert.equal((await ctx.api('GET', '/api/matches/123/timeline')).status, 400);
  assert.equal((await ctx.api('GET', '/api/matches/aaaaaaaaaaaaaaaaaaaaaaaa')).status, 404);
});

test('E02/E03: foul roles, unknown foul direction, opponent goal without player, explicit contributors', async () => {
  const m = await newMatch();
  const f = (body) => ctx.api('POST', `${m.url}/events`, { rawVideoMs: 300000, ...body });
  assert.equal((await f({ actionCode: 'foul', direction: 'F', players: [{ playerId: m.ids[3], role: 'recipient' }] })).status, 201);
  assert.equal((await f({ actionCode: 'foul', direction: 'unknown', players: [{ playerId: m.ids[2], role: 'involved_unspecified' }] })).status, 201);
  const g = await f({ actionCode: 'goal', direction: 'A' });
  assert.equal(g.status, 201);
  assert.deepEqual(g.body.upserted[0].players, []);
  assert.equal(g.body.upserted[0].matchStateEffect, 'stopped');
  await ctx.api('PATCH', `${m.url}/timeline/${g.body.upserted[0].id}`, { players: [{ playerId: m.ids[0], role: 'direct_contributor' }] });
  const a = (await ctx.api('GET', `${m.url}/analytics`)).body;
  assert.equal(a.players.find((p) => p.playerId === m.ids[0]).directInvolvementGA, 1);
  assert.equal(a.players.find((p) => p.playerId === m.ids[1]).directInvolvementGA, 0);
  assert.equal(a.players.find((p) => p.playerId === m.ids[1]).goalsAgainstOn, 1);
});

test('P02: duplicate command retry creates one event; stale revision rejected with current revision', async () => {
  const m = await newMatch();
  const body = { commandId: uuid(), expectedRevision: 2, id: uuid(), actionCode: 'goal', direction: 'F', rawVideoMs: 400000 };
  const r1 = await ctx.api('POST', `${m.url}/events`, body);
  assert.equal(r1.status, 201);
  const r2 = await ctx.api('POST', `${m.url}/events`, body);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.alreadyApplied, true);
  assert.equal(r2.body.upserted[0].id, body.id);
  const tl = (await ctx.api('GET', `${m.url}/timeline`)).body;
  assert.equal(tl.records.length, 1);
  const stale = await ctx.api('POST', `${m.url}/events`, { ...body, commandId: uuid(), id: uuid(), expectedRevision: 2 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'STALE_REVISION');
  assert.equal(stale.body.error.details.currentRevision, tl.revision);
  const dup = await ctx.api('POST', `${m.url}/events`, { ...body, commandId: uuid(), expectedRevision: tl.revision });
  assert.equal(dup.body.error.code, 'DUPLICATE_RECORD');
  // Progress save does not bump the revision.
  await ctx.api('PATCH', `${m.url}/progress`, { lastVideoMs: 123456 });
  const after2 = (await ctx.api('GET', m.url)).body;
  assert.equal(after2.revision, tl.revision);
  assert.equal(after2.lastVideoMs, 123456);
});

test('L01/L02/L03: atomic batch, invalid subs rejected, conflicting edit names the later record, same-time ordering', async () => {
  const m = await newMatch();
  const [s1, s2, , s4, , , b1, b2] = m.ids;
  let r = await ctx.api('POST', `${m.url}/substitutions`, { rawVideoMs: 301000, changes: [{ slot: 1, inPlayerId: b1 }, { slot: 2, inPlayerId: b2 }] });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.upserted[0].changes, [{ slot: 1, outPlayerId: s1, inPlayerId: b1 }, { slot: 2, outPlayerId: s2, inPlayerId: b2 }]);
  // Incoming already on pitch → whole batch rejected (nothing saved).
  r = await ctx.api('POST', `${m.url}/substitutions`, { rawVideoMs: 311000, changes: [{ slot: 3, inPlayerId: s1 }, { slot: 4, inPlayerId: b1 }] });
  assert.equal(r.status, 409);
  assert.equal((await ctx.api('GET', `${m.url}/timeline?kind=substitution`)).body.records.length, 1);
  // Returning player at 06:00: s1 back for b1 in slot 1.
  const back = await ctx.api('POST', `${m.url}/substitutions`, { rawVideoMs: 361000, changes: [{ slot: 1, inPlayerId: s1 }] });
  assert.equal(back.status, 201);
  // Backdated sub that brings b1 on in slot 3 before 06:00 invalidates the later one → 409 naming it.
  r = await ctx.api('POST', `${m.url}/substitutions`, { rawVideoMs: 331000, changes: [{ slot: 3, inPlayerId: s1 }] });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'TIMELINE_CONFLICT');
  assert.equal(r.body.error.details.conflicts[0].recordId, back.body.upserted[0].id);
  // L03: goal then substitution at the same timestamp; reorder moves the sub before the goal.
  const g = await ctx.api('POST', `${m.url}/events`, { actionCode: 'goal', direction: 'A', rawVideoMs: 421000 });
  const s = await ctx.api('POST', `${m.url}/substitutions`, { rawVideoMs: 421000, changes: [{ slot: 4, inPlayerId: m.ids[9] }] });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  let gc = (await ctx.api('GET', `${m.url}/analytics`)).body.goalsConceded[0];
  assert.ok(gc.lineup.some((x) => x.playerId === s4));
  await ctx.api('PATCH', `${m.url}/timeline/${s.body.upserted[0].id}`, { moveSequence: 'earlier' });
  gc = (await ctx.api('GET', `${m.url}/analytics`)).body.goalsConceded[0];
  assert.ok(!gc.lineup.some((x) => x.playerId === s4));
  assert.ok(gc.lineup.some((x) => x.playerId === m.ids[9]));
  assert.equal(gc.eventId, g.body.upserted[0].id);
});

test('Z/M via API: zones, redundant zone no-op, match state, editing a stopping event updates intervals', async () => {
  const m = await newMatch();
  let r = await ctx.api('POST', `${m.url}/zones`, { zone: 'A', rawVideoMs: 260000 });
  assert.equal(r.body.noop, true, 'initial zone is A → no-op');
  r = await ctx.api('POST', `${m.url}/zones`, { zone: 'B', rawVideoMs: 311000 });
  assert.equal(r.status, 201);
  const out = await ctx.api('POST', `${m.url}/events`, { actionCode: 'ball_out', direction: 'F', rawVideoMs: 371000 });
  await ctx.api('POST', `${m.url}/match-state`, { state: 'in_play', actionCode: 'play_restart', rawVideoMs: 401000 });
  await ctx.api('POST', `${m.url}/periods/p1/end`, { rawVideoMs: 550000 });
  let a = (await ctx.api('GET', `${m.url}/analytics`)).body;
  assert.equal(a.territory.overall.A, 60000);
  assert.equal(a.territory.overall.B, 240000);
  assert.equal(a.matchState.stopped, 30000);
  assert.equal(a.provisional, false);
  await ctx.api('PATCH', `${m.url}/timeline/${out.body.upserted[0].id}`, { matchStateEffect: null });
  a = (await ctx.api('GET', `${m.url}/analytics`)).body;
  assert.equal(a.matchState.stopped, 0);
  // Tags after the period end are rejected.
  r = await ctx.api('POST', `${m.url}/events`, { actionCode: 'tackle', direction: 'F', periodId: 'p1', rawVideoMs: 600000 });
  assert.equal(r.status, 422);
});

test('periods: second period copies final lineup, overlap rejected, boundary edits need confirmation', async () => {
  const m = await newMatch();
  await ctx.api('POST', `${m.url}/substitutions`, { rawVideoMs: 301000, changes: [{ slot: 1, inPlayerId: m.ids[6] }] });
  let r = await ctx.api('POST', `${m.url}/periods`, { startVideoMs: 900000 });
  assert.equal(r.status, 409, 'overlaps open first period');
  const end = await ctx.api('POST', `${m.url}/periods/p1/end`, { rawVideoMs: 800000, coverageConfirmed: true });
  assert.equal(end.status, 200);
  assert.equal(end.body.periods[0].endVideoMs, 800000);
  r = await ctx.api('POST', `${m.url}/periods`, { startVideoMs: 900000, initialZone: 'B' });
  assert.equal(r.status, 201);
  const p2 = r.body.periods.find((p) => p.id === 'p2');
  assert.equal(p2.initialLineup[0].playerId, m.ids[6]);
  const marker = r.body.periods && (await ctx.api('GET', `${m.url}/timeline?kind=period_end`)).body.records[0];
  assert.equal((await ctx.api('DELETE', `${m.url}/timeline/${marker.id}`)).body.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal((await ctx.api('DELETE', `${m.url}/timeline/${marker.id}?confirmBoundaryChange=true`)).status, 409, 'reopening p1 would overlap p2');
  assert.equal((await ctx.api('DELETE', `${m.url}/periods/p1`)).body.error.code, 'PERIOD_NOT_EMPTY');
});

test('E04: edit, delete and undo update score, timeline and analytics; notes survive reload', async () => {
  const m = await newMatch();
  const g = await ctx.api('POST', `${m.url}/events`, { commandId: uuid(), actionCode: 'goal', direction: 'F', rawVideoMs: 300000, notes: 'Volley, top corner — "café", 1,2\nsecond line' });
  const g2 = await ctx.api('POST', `${m.url}/events`, { commandId: uuid(), actionCode: 'goal', direction: 'A', rawVideoMs: 310000 });
  let a = (await ctx.api('GET', `${m.url}/analytics`)).body;
  assert.deepEqual(a.score, { for: 1, against: 1 });
  await ctx.api('PATCH', `${m.url}/timeline/${g2.body.upserted[0].id}`, { direction: 'F' });
  a = (await ctx.api('GET', `${m.url}/analytics`)).body;
  assert.deepEqual(a.score, { for: 2, against: 0 });
  // Undo the edit is not allowed (record changed after the create) → explicit conflict.
  let u = await ctx.api('POST', `${m.url}/undo`, { commandId: g2.body.commandId });
  assert.equal(u.body.error.code, 'UNDO_CONFLICT');
  u = await ctx.api('POST', `${m.url}/undo`, { commandId: g.body.commandId, undoCommandId: uuid() });
  assert.equal(u.status, 200);
  assert.deepEqual(u.body.deleted, [g.body.upserted[0].id]);
  a = (await ctx.api('GET', `${m.url}/analytics`)).body;
  assert.deepEqual(a.score, { for: 1, against: 0 });
  assert.equal((await ctx.api('POST', `${m.url}/undo`, { commandId: g.body.commandId })).body.error.code, 'UNDO_UNAVAILABLE');
  // Batch substitution undo removes the whole batch.
  const sub = await ctx.api('POST', `${m.url}/substitutions`, { commandId: uuid(), rawVideoMs: 320000, changes: [{ slot: 1, inPlayerId: m.ids[6] }, { slot: 2, inPlayerId: m.ids[7] }] });
  await ctx.api('POST', `${m.url}/undo`, { commandId: sub.body.commandId });
  assert.equal((await ctx.api('GET', `${m.url}/state?videoMs=330000`)).body.lineup[0].playerId, m.ids[0]);
  await ctx.api('DELETE', `${m.url}/timeline/${g2.body.upserted[0].id}`);
  a = (await ctx.api('GET', `${m.url}/analytics`)).body;
  assert.deepEqual(a.score, { for: 0, against: 0 });
  // Notes with accents/newlines survive (re-create and reload).
  const n = await ctx.api('POST', `${m.url}/events`, { actionCode: 'tactical_note', direction: 'none', rawVideoMs: 330000, notes: 'Volley, top corner — "café", 1,2\nsecond line' });
  const reloaded = (await ctx.api('GET', m.url)).body;
  assert.equal(reloaded.timeline.find((r) => r.id === n.body.upserted[0].id).notes, 'Volley, top corner — "café", 1,2\nsecond line');
});

test('A03 via API: goal linked to a shot counts once', async () => {
  const m = await newMatch();
  const shot = await ctx.api('POST', `${m.url}/events`, { actionCode: 'shot_on_target', direction: 'F', rawVideoMs: 300000 });
  await ctx.api('POST', `${m.url}/events`, { actionCode: 'goal', direction: 'F', rawVideoMs: 300000, relatedEventId: shot.body.upserted[0].id });
  await ctx.api('POST', `${m.url}/events`, { actionCode: 'shot_unspecified', direction: 'F', rawVideoMs: 320000 });
  const s = (await ctx.api('GET', `${m.url}/analytics`)).body.shots.F;
  assert.deepEqual([s.attempts, s.onTarget, s.unknownOutcome, s.goals], [2, 1, 1, 1]);
});

test('X01: CSV zip, events CSV, XLSX and JSON are consistent; user text is formula-escaped', async () => {
  const m = await newMatch();
  await ctx.api('PATCH', `/api/players/${m.ids[0]}`, { displayName: '=HYPERLINK("x")' }); // roster snapshot keeps original name
  const g = await ctx.api('POST', `${m.url}/events`, { actionCode: 'goal', direction: 'A', rawVideoMs: 301000, notes: '=cmd|calc, "q"\nline2 é', players: [{ playerId: m.ids[1], role: 'indirect_contributor' }] });
  await ctx.api('POST', `${m.url}/zones`, { zone: 'B', rawVideoMs: 281000 });
  await ctx.api('POST', `${m.url}/periods/p1/end`, { rawVideoMs: 400000 });

  const zipRes = await ctx.app.inject({ method: 'GET', url: `${m.url}/export?format=csv` });
  assert.equal(zipRes.headers['content-type'], 'application/zip');
  const files = unzipSync(new Uint8Array(zipRes.rawPayload));
  assert.deepEqual(Object.keys(files).sort(), ['events.csv', 'goals_conceded.csv', 'match_metadata.csv', 'match_state_intervals.csv', 'player_exposure.csv', 'substitutions.csv', 'zone_intervals.csv']);
  const events = strFromU8(files['events.csv']);
  assert.deepEqual([...files['events.csv'].subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM for Excel');
  assert.ok(events.replace(/^\uFEFF/, '').startsWith('Record ID'));
  assert.ok(events.includes(`"'=cmd|calc, ""q""\nline2 é"`), 'formula escaped, quoted, newline + accent preserved');
  assert.ok(events.includes(g.body.upserted[0].id));
  assert.ok(events.includes('300000,05:00.000'));
  const zones = strFromU8(files['zone_intervals.csv']);
  assert.ok(zones.includes('p1,First half,A,250000,280000'));
  assert.ok(zones.includes('p1,First half,B,280000,400000'));
  const meta = strFromU8(files['match_metadata.csv']);
  assert.ok(meta.includes('Test Team'));
  assert.ok(!meta.includes('Media source'));

  const xRes = await ctx.app.inject({ method: 'GET', url: `${m.url}/export?format=xlsx` });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xRes.rawPayload);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Events', 'Substitutions', 'Zone Intervals', 'Match State Intervals', 'Player Exposure', 'Goals Conceded', 'Match Metadata']);
  const evSheet = wb.getWorksheet('Events');
  const notesCol = evSheet.getRow(1).values.indexOf('Notes');
  const goalRow = evSheet.getRows(2, evSheet.rowCount - 1).find((row) => row.getCell(1).value === g.body.upserted[0].id);
  assert.equal(goalRow.getCell(notesCol).value, '\'=cmd|calc, "q"\nline2 é');
  assert.equal(goalRow.getCell(notesCol).formula, undefined);
  const gcSheet = wb.getWorksheet('Goals Conceded');
  assert.match(String(gcSheet.getRow(2).getCell(gcSheet.getRow(1).values.indexOf('Explicit involvement')).value), /indirect_contributor/);

  const jRes = await ctx.app.inject({ method: 'GET', url: `${m.url}/export?format=json` });
  const backup = jRes.json();
  assert.equal(backup.format, 'football-analysis-backup');
  assert.equal(backup.version, 1);
  assert.equal(backup.match.timeline.length, 3);
  assert.equal(backup.match.roster[0].name, 'Player 1', 'historical snapshot stable after roster rename');
  assert.equal(backup.match.commandLog, undefined);
  assert.equal(backup.reports.analytics.score.against, 1);

  const one = await ctx.app.inject({ method: 'GET', url: `${m.url}/export?format=events-csv` });
  assert.match(one.headers['content-type'], /text\/csv/);
  assert.match(one.headers['content-disposition'], /attachment; filename="Test_Team_vs_Opponent-2026-11-22-events.csv"/);
});

test('actions: shortcut collisions rejected, codes immutable, custom actions are plain events, referenced actions archived', async () => {
  const list = (await ctx.api('GET', '/api/action-types')).body;
  assert.equal(list.length, 26);
  let r = await ctx.api('POST', '/api/action-types', { code: 'press_won', label: 'Press won', category: 'Pressing', shortcut: 'KeyG' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'SHORTCUT_COLLISION');
  r = await ctx.api('POST', '/api/action-types', { code: 'press_won', label: 'Press won', category: 'Pressing', shortcut: 'Space' });
  assert.equal(r.body.error.code, 'INVALID_SHORTCUT');
  r = await ctx.api('POST', '/api/action-types', { code: 'press_won', label: 'Press won', category: 'Pressing', shortcut: 'Digit1' });
  assert.equal(r.status, 201);
  assert.equal(r.body.commandType, 'event');
  assert.equal(r.body.askPlayer, true);
  assert.equal((await ctx.api('PATCH', `/api/action-types/${r.body._id}`, { askPlayer: false })).body.askPlayer, false);
  assert.equal((await ctx.api('PATCH', `/api/action-types/${r.body._id}`, { code: 'other' })).body.error.code, 'IMMUTABLE_CODE');
  assert.equal((await ctx.api('PUT', '/api/settings/keyboard', { zoneToggleCode: 'Digit1' })).status, 409);
  const m = await newMatch();
  await ctx.api('POST', `${m.url}/events`, { actionCode: 'press_won', direction: 'F', rawVideoMs: 300000 });
  const del = await ctx.api('DELETE', `/api/action-types/${r.body._id}`);
  assert.deepEqual(del.body, { deleted: false, archived: true });
  assert.equal((await ctx.api('GET', m.url)).body.timeline[0].actionLabel, 'Press won', 'label snapshot retained');
});

test('match setup: lineup size, duplicates, substitutes and roster snapshot stability', async () => {
  const team = (await ctx.api('POST', '/api/teams', { name: 'Seven FC' })).body;
  const ids = [];
  for (let i = 0; i < 9; i += 1) ids.push((await ctx.api('POST', '/api/players', { teamId: team._id, displayName: `P${i}` })).body._id);
  const base = { title: 'Seven-a-side', teamId: team._id, playersOnPitch: 7 };
  assert.equal((await ctx.api('POST', '/api/matches', { ...base, startingLineup: ids.slice(0, 6) })).status, 422);
  assert.equal((await ctx.api('POST', '/api/matches', { ...base, startingLineup: [...ids.slice(0, 6), ids[0]] })).status, 422);
  assert.equal((await ctx.api('POST', '/api/matches', { ...base, startingLineup: ids.slice(0, 7), substitutes: [ids[0]] })).status, 422);
  assert.equal((await ctx.api('POST', '/api/matches', { ...base, playersOnPitch: 12, startingLineup: ids.slice(0, 7) })).status, 400);
  const r = await ctx.api('POST', '/api/matches', { ...base, startingLineup: ids.slice(0, 7), substitutes: ids.slice(7) });
  assert.equal(r.status, 201);
  assert.equal(r.body.roster.length, 9);
  assert.equal(r.body.teamName, 'Seven FC');
  await ctx.api('PATCH', `/api/teams/${team._id}`, { name: 'Renamed FC' });
  await ctx.api('DELETE', `/api/players/${ids[0]}`);
  const again = (await ctx.api('GET', `/api/matches/${r.body._id}`)).body;
  assert.equal(again.teamName, 'Seven FC');
  assert.equal(again.roster[0].name, 'P0');
  assert.equal((await ctx.api('GET', `/api/players?teamId=${team._id}`)).body.length, 8, 'archived player hidden');
  assert.equal((await ctx.api('DELETE', `/api/matches/${r.body._id}`)).status, 200);
});

test('health endpoint reports app and DB without configuration', async () => {
  const r = await ctx.api('GET', '/health');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['db', 'status', 'uptimeS']);
});
