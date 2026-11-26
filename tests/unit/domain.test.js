// Pure domain tests: timestamps, timeline ordering, reconstruction, intervals, analytics and invariants.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTimestamp, captureRawMs, formatMs, parseTime, nextPlaybackRate, PLAYBACK_RATES } from '../../src/domain/time.js';
import {
  stateAt, zoneIntervals, matchStateIntervals, lineupIntervals, validateMatch, periodCutoff, sortTimeline, findPeriodAt, phaseAt, elapsedAt,
} from '../../src/domain/timeline.js';
import { computeAnalytics } from '../../src/domain/analytics.js';
import { DEFAULT_ACTIONS, findShortcutCollisions, defaultPlayersForTag, allowedDirections, shouldAskPlayer } from '../../src/domain/actions.js';

const MIN = 60000;
let seq = 0;
const rec = (kind, videoMs, extra = {}) => ({ id: `r${++seq}`, periodId: 'p1', kind, sequence: seq, videoMs, rawVideoMs: videoMs, correctionMs: 0, timestampMode: 'exact', playbackRate: 1, ...extra });
const goal = (videoMs, direction, extra = {}) => rec('event', videoMs, { actionCode: 'goal', actionLabel: 'Goal', direction, players: [], matchStateEffect: 'stopped', ...extra });
const sub = (videoMs, changes, extra = {}) => rec('substitution', videoMs, { changes, ...extra });

function makeMatch({ size = 6, periods, timeline = [], bench = ['b1', 'b2', 'b3'] } = {}) {
  const starters = Array.from({ length: size }, (_, i) => `s${i + 1}`);
  const roster = [...starters, ...bench].map((id) => ({ playerId: id, name: id.toUpperCase() }));
  return {
    _id: 'm1',
    roster,
    settings: { playersOnPitch: size, correctionMs: 1000 },
    periods: periods || [{ id: 'p1', name: 'First half', startVideoMs: 0, endVideoMs: 20 * MIN, initialZone: 'A', initialMatchState: 'in_play', initialLineup: starters.map((playerId, i) => ({ slot: i + 1, playerId })) }],
    timeline,
  };
}
const closeP1 = (m, end = m.periods[0].endVideoMs) => { m.timeline.push(rec('period_end', end, { actionCode: 'period_end' })); return m; };

test('T01: pause at 11:27 with 1000 ms correction saves 11:26, preserves raw; elapsed from 04:10 is 07:16', () => {
  const raw = captureRawMs(687.0);
  const ts = computeTimestamp({ rawVideoMs: raw, correctionMs: 1000, periodStartMs: 250000 });
  assert.deepEqual(ts, { rawVideoMs: 687000, videoMs: 686000, correctionMs: 1000, timestampMode: 'corrected' });
  assert.equal(formatMs(ts.videoMs), '11:26');
  const m = makeMatch({ periods: [{ id: 'p1', name: 'H1', startVideoMs: 250000, endVideoMs: null, initialZone: 'A', initialLineup: makeMatch().periods[0].initialLineup }] });
  assert.equal(formatMs(elapsedAt(m, ts.videoMs).periodElapsedMs), '07:16');
});

test('T02: same pause → same timestamp; correction is one video second at any playback rate', () => {
  for (const rate of PLAYBACK_RATES) {
    const a = computeTimestamp({ rawVideoMs: 50000, correctionMs: 1000 });
    const b = computeTimestamp({ rawVideoMs: 50000, correctionMs: 1000 });
    assert.equal(a.videoMs, 49000, `rate ${rate}`);
    assert.equal(a.videoMs, b.videoMs);
  }
  assert.equal(nextPlaybackRate(1, 1), 1.25);
  assert.equal(nextPlaybackRate(2, 1), 2);
  assert.equal(nextPlaybackRate(0.25, -1), 0.25);
});

test('T03: negative corrected time clamps to period start (and to 0); exact mode skips correction', () => {
  assert.equal(computeTimestamp({ rawVideoMs: 400, correctionMs: 1000 }).videoMs, 0);
  assert.equal(computeTimestamp({ rawVideoMs: 250500, correctionMs: 1000, periodStartMs: 250000 }).videoMs, 250000);
  assert.deepEqual(computeTimestamp({ rawVideoMs: 686000, timestampMode: 'exact', correctionMs: 1000 }), { rawVideoMs: 686000, videoMs: 686000, correctionMs: 0, timestampMode: 'exact' });
  // Overlapping periods are invalid.
  const m = makeMatch();
  m.periods.push({ ...m.periods[0], id: 'p2', name: 'Second', startVideoMs: 19 * MIN, endVideoMs: null });
  closeP1(m);
  assert.ok(validateMatch(m).errors.some((e) => e.code === 'PERIOD_OVERLAP'));
  // Records beyond the video duration are invalid.
  const m2 = closeP1(makeMatch({ timeline: [goal(5 * MIN, 'A')] }));
  assert.ok(validateMatch(m2, { mediaDurationMs: 4 * MIN }).errors.some((e) => e.code === 'OUT_OF_VIDEO'));
});

test('time formatting and parsing', () => {
  assert.equal(formatMs(3725000), '1:02:05');
  assert.equal(formatMs(65432, { millis: true }), '01:05.432');
  assert.equal(parseTime('11:26'), 686000);
  assert.equal(parseTime('1:02:05.5'), 3725500);
  assert.equal(parseTime('bad'), null);
});

test('L01: multi-player batch substitution is atomic; incoming inherit slots; returning player supported', () => {
  const m = makeMatch({ timeline: [sub(5 * MIN, [{ slot: 1, outPlayerId: 's1', inPlayerId: 'b1' }, { slot: 2, outPlayerId: 's2', inPlayerId: 'b2' }]), sub(10 * MIN, [{ slot: 1, outPlayerId: 'b1', inPlayerId: 's1' }])] });
  closeP1(m);
  assert.deepEqual(validateMatch(m).errors, []);
  const at7 = stateAt(m, 7 * MIN);
  assert.equal(at7.lineup.find((s) => s.slot === 1).playerId, 'b1');
  assert.equal(at7.lineup.find((s) => s.slot === 2).playerId, 'b2');
  assert.ok(at7.bench.some((p) => p.playerId === 's1'));
  const at12 = stateAt(m, 12 * MIN);
  assert.equal(at12.lineup.find((s) => s.slot === 1).playerId, 's1', 'player returns to the pitch');
  const s1 = lineupIntervals(m, m.periods[0], 20 * MIN).filter((x) => x.playerId === 's1');
  assert.equal(s1.length, 2, 'two separate playing intervals');
  assert.equal(s1.reduce((a, x) => a + x.endMs - x.startMs, 0), 15 * MIN);
});

test('L02: invalid substitutions are rejected, and a backdated change invalidating a later one names the conflict', () => {
  const bad = (changes) => validateMatch(closeP1(makeMatch({ timeline: [sub(MIN, changes)] }))).errors;
  assert.ok(bad([{ slot: 1, outPlayerId: 's2', inPlayerId: 'b1' }]).length, 'outgoing not in slot');
  assert.ok(bad([{ slot: 1, outPlayerId: 's1', inPlayerId: 's2' }]).length, 'incoming already on pitch');
  assert.ok(bad([{ slot: 1, outPlayerId: 's1', inPlayerId: 's1' }]).length, 'no-op');
  assert.ok(bad([{ slot: 1, outPlayerId: 's1', inPlayerId: 'b1' }, { slot: 2, outPlayerId: 's2', inPlayerId: 'b1' }]).length, 'duplicate incoming');
  assert.ok(bad([{ slot: 1, outPlayerId: 's1', inPlayerId: 'zz' }]).length, 'not in roster');
  // Later sub s3→b1 at 10:00; inserting an earlier sub s4→b1 at 05:00 makes the later one invalid.
  const later = sub(10 * MIN, [{ slot: 3, outPlayerId: 's3', inPlayerId: 'b1' }]);
  const m = closeP1(makeMatch({ timeline: [later, sub(5 * MIN, [{ slot: 4, outPlayerId: 's4', inPlayerId: 'b1' }])] }));
  const errs = validateMatch(m).errors;
  assert.equal(errs[0].recordId, later.id);
  assert.equal(errs[0].videoMs, 10 * MIN);
});

test('L03: goal and substitution at the same timestamp follow sequence order', () => {
  const sBefore = sub(5 * MIN, [{ slot: 1, outPlayerId: 's1', inPlayerId: 'b1' }]);
  const g = goal(5 * MIN, 'A');
  const m1 = closeP1(makeMatch({ timeline: [sBefore, g] }));
  const a1 = computeAnalytics(m1);
  assert.ok(a1.goalsConceded[0].lineup.some((s) => s.playerId === 'b1'), 'sub entered before goal applies');
  const g2 = goal(5 * MIN, 'A');
  const sAfter = sub(5 * MIN, [{ slot: 1, outPlayerId: 's1', inPlayerId: 'b1' }]);
  const m2 = closeP1(makeMatch({ timeline: [g2, sAfter] }));
  const a2 = computeAnalytics(m2);
  assert.ok(a2.goalsConceded[0].lineup.some((s) => s.playerId === 's1'), 'sub entered after goal does not apply');
  assert.equal(stateAt(m2, 5 * MIN, { sequence: sAfter.sequence }).lineup[0].playerId, 's1');
  assert.equal(stateAt(m2, 5 * MIN, { sequence: sAfter.sequence, inclusive: true }).lineup[0].playerId, 'b1');
});

test('L04: two periods with distinct lineups; half-time excluded from exposure', () => {
  const base = makeMatch();
  const lineup2 = [{ slot: 1, playerId: 'b1' }, ...base.periods[0].initialLineup.slice(1)];
  const m = makeMatch({ periods: [base.periods[0], { id: 'p2', name: 'Second half', startVideoMs: 30 * MIN, endVideoMs: 50 * MIN, initialZone: 'B', initialMatchState: 'in_play', initialLineup: lineup2 }] });
  closeP1(m);
  m.timeline.push(rec('period_end', 50 * MIN, { periodId: 'p2', actionCode: 'period_end' }));
  assert.deepEqual(validateMatch(m).errors, []);
  const a = computeAnalytics(m);
  assert.equal(a.coveredMs, 40 * MIN);
  assert.equal(a.players.find((p) => p.playerId === 's1').msOn, 20 * MIN);
  assert.equal(a.players.find((p) => p.playerId === 'b1').msOn, 20 * MIN);
  assert.equal(a.players.find((p) => p.playerId === 's2').msOn, 40 * MIN);
  assert.equal(phaseAt(m.periods, 25 * MIN), 'half_time');
  assert.equal(phaseAt(m.periods, 55 * MIN), 'ended');
  assert.equal(elapsedAt(m, 35 * MIN).matchElapsedMs, 25 * MIN);
});

test('Z01/Z02/Z03: zone intervals, historical zone, insert/delete recalculation', () => {
  const toB = rec('zone', 5 * MIN, { zone: 'B' });
  const toU = rec('zone', 12 * MIN, { zone: 'unknown' });
  const m = closeP1(makeMatch({ timeline: [toB, toU] }));
  assert.deepEqual(zoneIntervals(m, m.periods[0], 20 * MIN).map((z) => [z.zone, z.startMs, z.endMs]), [['A', 0, 5 * MIN], ['B', 5 * MIN, 12 * MIN], ['unknown', 12 * MIN, 20 * MIN]]);
  assert.equal(stateAt(m, 3 * MIN).zone, 'A', 'zone at earlier seek');
  assert.equal(stateAt(m, 6 * MIN).lastZoneRecord.id, toB.id);
  // Insert an earlier change: the later transition still applies.
  m.timeline.push(rec('zone', 8 * MIN, { zone: 'A' }));
  assert.deepEqual(zoneIntervals(m, m.periods[0], 20 * MIN).map((z) => z.zone), ['A', 'B', 'A', 'unknown']);
  // Delete → recalculated and merged.
  m.timeline = m.timeline.filter((r) => r.id !== toB.id);
  assert.deepEqual(zoneIntervals(m, m.periods[0], 20 * MIN).map((z) => [z.zone, z.startMs, z.endMs]), [['A', 0, 12 * MIN], ['unknown', 12 * MIN, 20 * MIN]]);
  // Z03: seeking (stateAt) never creates transitions nor moves the cutoff.
  const before = JSON.stringify(m);
  stateAt(m, 1 * MIN);
  stateAt(m, 19 * MIN);
  assert.equal(JSON.stringify(m), before);
});

test('Z04: unknown time explicit; A/B percentage uses known-zone denominator', () => {
  const m = closeP1(makeMatch({ timeline: [rec('zone', 6 * MIN, { zone: 'B' }), rec('zone', 10 * MIN, { zone: 'unknown' })] }));
  const t = computeAnalytics(m).territory.overall;
  assert.equal(t.A, 6 * MIN);
  assert.equal(t.B, 4 * MIN);
  assert.equal(t.unknown, 10 * MIN);
  assert.equal(t.pctA, 0.6);
  assert.equal(t.pctB, 0.4);
  const empty = computeAnalytics(closeP1(makeMatch({ timeline: [rec('zone', 0, { zone: 'unknown' })] }))).territory.overall;
  assert.equal(empty.pctA, null, 'no known time → null, not 0');
});

test('M01/M02: match state independent of video; stops from events; restart; repeated stops not double counted', () => {
  const g = goal(5 * MIN, 'F');
  const m = closeP1(makeMatch({ timeline: [g, rec('match_state', 6 * MIN, { state: 'in_play', actionCode: 'play_restart' }), rec('match_state', 8 * MIN, { state: 'stopped' }), rec('match_state', 8.5 * MIN, { state: 'stopped' }), rec('match_state', 9 * MIN, { state: 'in_play' })] }));
  const iv = matchStateIntervals(m, m.periods[0], 20 * MIN);
  assert.deepEqual(iv.map((x) => [x.state, x.startMs, x.endMs]), [['in_play', 0, 5 * MIN], ['stopped', 5 * MIN, 6 * MIN], ['in_play', 6 * MIN, 8 * MIN], ['stopped', 8 * MIN, 9 * MIN], ['in_play', 9 * MIN, 20 * MIN]]);
  assert.equal(stateAt(m, 5.5 * MIN).matchState, 'stopped');
  // Deleting the stopping event removes its effect.
  m.timeline = m.timeline.filter((r) => r.id !== g.id);
  assert.equal(stateAt(m, 5.5 * MIN).matchState, 'in_play');
  const a = computeAnalytics(m);
  assert.equal(a.matchState.stopped, 1 * MIN);
  assert.ok(a.warnings.some((w) => w.code === 'RESTART_WITHOUT_STOP'));
});

test('M03: period end closes intervals and excludes later footage; open period report is provisional', () => {
  const m = closeP1(makeMatch({ timeline: [goal(5 * MIN, 'A')] }));
  assert.equal(findPeriodAt(m.periods, 20 * MIN), null);
  assert.equal(stateAt(m, 21 * MIN).phase, 'ended');
  const late = makeMatch({ timeline: [goal(21 * MIN, 'A')] });
  closeP1(late);
  assert.ok(validateMatch(late).errors.some((e) => e.code === 'OUTSIDE_PERIOD'));
  const open = makeMatch({ timeline: [goal(7 * MIN, 'A')] });
  open.periods[0].endVideoMs = null;
  const c = periodCutoff(open, open.periods[0]);
  assert.equal(c.cutoffMs, 7 * MIN);
  assert.equal(c.provisional, true);
  open.periods[0].coverageEndVideoMs = 9 * MIN;
  assert.equal(periodCutoff(open, open.periods[0]).cutoffMs, 9 * MIN);
  const a = computeAnalytics(open);
  assert.equal(a.provisional, true);
  assert.equal(a.score.against, 1);
});

test('A01: §14.3 synthetic exposure fixture yields exact times and rates; zero denominators are null', () => {
  // 20-minute period, six starters; s1 (player A) replaced by b1 (player B) at 10:00. GA at 5:00, 8:00, 15:00.
  const m = closeP1(makeMatch({ timeline: [goal(5 * MIN, 'A'), goal(8 * MIN, 'A'), sub(10 * MIN, [{ slot: 1, outPlayerId: 's1', inPlayerId: 'b1' }]), goal(15 * MIN, 'A')] }));
  const a = computeAnalytics(m);
  const A = a.players.find((p) => p.playerId === 's1');
  const B = a.players.find((p) => p.playerId === 'b1');
  const C = a.players.find((p) => p.playerId === 's2');
  const bench = a.players.find((p) => p.playerId === 'b2');
  assert.deepEqual([A.msOn, A.goalsAgainstOn, A.goalsAgainstOff, A.gaPer10On, A.gaPer10Off], [10 * MIN, 2, 1, 2, 1]);
  assert.deepEqual([B.msOn, B.goalsAgainstOn, B.goalsAgainstOff, B.gaPer10On, B.gaPer10Off], [10 * MIN, 1, 2, 1, 2]);
  assert.equal(A.onOffDifference, 1);
  assert.deepEqual([C.msOn, C.goalsAgainstOn, C.gaPer10On, C.msOff, C.gaPer10Off, C.onOffDifference], [20 * MIN, 3, 1.5, 0, null, null]);
  assert.equal(bench.msOn, 0);
  assert.equal(bench.gaPer10On, null, 'bench-only player has no on-rate');
});

test('A02 + invariants: per-goal exposure equals lineup size; durations sum to covered time', () => {
  const m = closeP1(makeMatch({ timeline: [goal(2 * MIN, 'A'), sub(4 * MIN, [{ slot: 2, outPlayerId: 's2', inPlayerId: 'b2' }, { slot: 5, outPlayerId: 's5', inPlayerId: 'b3' }]), goal(4 * MIN, 'A'), rec('zone', 6 * MIN, { zone: 'B' }), goal(11 * MIN, 'F'), rec('match_state', 12 * MIN, { state: 'unknown' }), goal(17 * MIN, 'A'), rec('zone', 18 * MIN, { zone: 'unknown' })] }));
  assert.deepEqual(validateMatch(m).errors, []);
  const a = computeAnalytics(m);
  for (let gi = 0; gi < a.goalsConceded.length; gi += 1) {
    const present = a.presenceMatrix.rows.filter((r) => r.present[gi]).length;
    assert.equal(present, 6);
  }
  const p = m.periods[0];
  const dur = 20 * MIN;
  const zsum = zoneIntervals(m, p, dur).reduce((s, x) => s + (x.endMs - x.startMs), 0);
  const ssum = matchStateIntervals(m, p, dur).reduce((s, x) => s + (x.endMs - x.startMs), 0);
  assert.equal(zsum, dur);
  assert.equal(ssum, dur);
  assert.ok(zoneIntervals(m, p, dur).every((x) => x.endMs > x.startMs));
  assert.equal(a.players.reduce((s, x) => s + x.msOn, 0), dur * 6);
  assert.equal(a.score.against, 3);
  assert.equal(a.score.for, 1);
  const allGoals = a.goals.map((g) => g.eventId);
  assert.equal(new Set(allGoals).size, allGoals.length, 'each goal counted once');
});

test('A03: linked shot+goal counts once (on target); unspecified shot stays outcome unknown; null accuracy without data', () => {
  const shot = rec('event', 3 * MIN, { actionCode: 'shot_off_target', actionLabel: 'Shot off target', direction: 'F', players: [] });
  const g = goal(3 * MIN, 'F', { relatedEventId: shot.id });
  const unspec = rec('event', 4 * MIN, { actionCode: 'shot_unspecified', actionLabel: 'Shot', direction: 'F', players: [] });
  const lone = goal(6 * MIN, 'F');
  const a = computeAnalytics(closeP1(makeMatch({ timeline: [shot, g, unspec, lone] })));
  assert.equal(a.shots.F.attempts, 3);
  assert.equal(a.shots.F.onTarget, 2);
  assert.equal(a.shots.F.offTarget, 0);
  assert.equal(a.shots.F.unknownOutcome, 1);
  assert.equal(a.shots.F.accuracyKnown, 1);
  assert.equal(a.shots.A.accuracyKnown, null);
  assert.equal(a.passes.F.accuracy, null);
});

test('A04: explicit contribution never inferred from presence', () => {
  const g = goal(5 * MIN, 'A', { players: [{ playerId: 's3', role: 'direct_contributor' }, { playerId: 's4', role: 'indirect_contributor' }] });
  const a = computeAnalytics(closeP1(makeMatch({ timeline: [g] })));
  const by = (id) => a.players.find((p) => p.playerId === id);
  assert.equal(by('s3').directInvolvementGA, 1);
  assert.equal(by('s4').indirectInvolvementGA, 1);
  assert.equal(by('s1').directInvolvementGA, 0);
  assert.equal(by('s1').goalsAgainstOn, 1, 'exposure is separate from involvement');
});

test('E01: every legacy note mapping (§7.2) has a valid structured representation', () => {
  const codes = new Map(DEFAULT_ACTIONS.map((x) => [x.code, x]));
  const fixtures = [
    ['Corner - A', 'corner', 'A', []], ['Corder - A', 'corner', 'A', []],
    ['Outside - F', 'ball_out', 'F', []], ['Outside - A', 'ball_out', 'A', []],
    ['Foul - <player>', 'foul', 'unknown', [['b1', 'involved_unspecified']]],
    ['Foul - F', 'foul', 'F', []], ['Foul - A', 'foul', 'A', []],
    ['Foul F on <player>', 'foul', 'F', [['b2', 'recipient']]],
    ['Shot Off Target - F', 'shot_off_target', 'F', []],
    ['Shot F by <player> Off Target', 'shot_off_target', 'F', [['b2', 'performer']]],
    ['Shot On Target - A', 'shot_on_target', 'A', []], ['Shot On Target - F', 'shot_on_target', 'F', []],
    ['Shot - A', 'shot_unspecified', 'A', []], ['Goal - A', 'goal', 'A', []],
    ['Play restarts after goal', 'play_restart', 'none', []], ['Goal Kick - F', 'goal_kick', 'F', []],
    ['Handball by <player> - A', 'handball', 'A', [['s2', 'performer']]],
  ];
  for (const [note, code, dir, players] of fixtures) {
    const action = codes.get(code);
    assert.ok(action, note);
    assert.ok(allowedDirections(action).includes(dir), `${note}: direction ${dir}`);
    if (players.length) assert.ok(action.supportsPlayers, note);
  }
  assert.equal(codes.get('substitution').commandType, 'substitution');
  assert.equal(codes.get('period_end').commandType, 'period_end');
  assert.equal(DEFAULT_ACTIONS.length, 26);
});

test('E02/E03: default role assignment follows §7.1 and never attributes opponent actions silently', () => {
  const a = (code) => DEFAULT_ACTIONS.find((x) => x.code === code);
  assert.deepEqual(defaultPlayersForTag(a('foul'), 'F', 'p'), [{ playerId: 'p', role: 'recipient' }]);
  assert.deepEqual(defaultPlayersForTag(a('foul'), 'A', 'p'), [{ playerId: 'p', role: 'performer' }]);
  assert.deepEqual(defaultPlayersForTag(a('foul'), 'unknown', 'p'), [{ playerId: 'p', role: 'involved_unspecified' }]);
  assert.deepEqual(defaultPlayersForTag(a('pass_bad'), 'F', 'p'), [{ playerId: 'p', role: 'performer' }]);
  assert.deepEqual(defaultPlayersForTag(a('pass_bad'), 'A', 'p'), []);
  assert.deepEqual(defaultPlayersForTag(a('goal'), 'A', 'p'), []);
  assert.deepEqual(defaultPlayersForTag(a('shot_on_target'), 'A', 'p'), []);
  assert.deepEqual(defaultPlayersForTag(a('goal'), 'F', null), []);
});

test('K04: shortcut collisions and reserved keys are detected', () => {
  assert.deepEqual(findShortcutCollisions(DEFAULT_ACTIONS), []);
  const dup = [...DEFAULT_ACTIONS, { code: 'x', shortcut: 'KeyG', enabled: true }];
  assert.equal(findShortcutCollisions(dup)[0].code, 'KeyG');
  assert.equal(findShortcutCollisions([{ code: 'x', shortcut: 'Space' }])[0].reason, 'reserved_or_unsupported');
  assert.equal(findShortcutCollisions([{ code: 'x', shortcut: 'Digit1' }], { zoneToggleCode: 'Digit1' })[0].reason, 'duplicate');
  assert.deepEqual(findShortcutCollisions([{ code: 'x', shortcut: 'KeyG', archivedAt: new Date() }, { code: 'y', shortcut: 'KeyG' }]), []);
});

test('sortTimeline: videoMs, then period_end last, then sequence', () => {
  const list = sortTimeline([{ videoMs: 5, sequence: 3, kind: 'period_end' }, { videoMs: 5, sequence: 9, kind: 'event' }, { videoMs: 5, sequence: 4, kind: 'event' }, { videoMs: 1, sequence: 10, kind: 'zone' }]);
  assert.deepEqual(list.map((r) => r.sequence), [10, 4, 9, 3]);
});

test('Player chooser opens only when the action credits one of our players', () => {
  const a = (code) => DEFAULT_ACTIONS.find((x) => x.code === code);
  assert.equal(shouldAskPlayer(a('goal'), 'F'), true);
  assert.equal(shouldAskPlayer(a('goal'), 'A'), false); // goals against: no player by default
  assert.equal(shouldAskPlayer(a('pass_bad'), 'F'), true);
  assert.equal(shouldAskPlayer(a('pass_bad'), 'A'), false);
  assert.equal(shouldAskPlayer(a('foul'), 'A'), true); // our player committed it
  assert.equal(shouldAskPlayer(a('corner'), 'F'), false);
  assert.equal(shouldAskPlayer(a('substitution'), 'none'), false);
  assert.equal(shouldAskPlayer(a('tactical_note'), 'F'), false); // note dialog handles its own player
  assert.equal(shouldAskPlayer({ ...a('goal'), askPlayer: false }, 'F'), false);
  const { askPlayer, ...legacy } = a('goal'); // stored before the flag existed
  assert.equal(askPlayer, true);
  assert.equal(shouldAskPlayer(legacy, 'F'), true);
});
