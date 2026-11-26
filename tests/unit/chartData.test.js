// Report chart data helpers: clock layout, rolling territory, buckets, score steps, head-to-head.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeAnalytics } from '../../src/domain/analytics.js';
import { buildClock, clockAt, coveredEvents, intervalsOnClock, rollingTerritory, activityBuckets, scoreSteps, headToHead, involvementRows } from '../../src/domain/chartData.js';

const MIN = 60000;
let seq = 0;
const rec = (periodId, kind, videoMs, extra = {}) => ({ id: `r${++seq}`, periodId, kind, sequence: seq, videoMs, rawVideoMs: videoMs, correctionMs: 0, timestampMode: 'exact', playbackRate: 1, ...extra });
const ev = (periodId, videoMs, actionCode, direction, extra = {}) => rec(periodId, 'event', videoMs, { actionCode, actionLabel: actionCode, direction, players: [], ...extra });

function twoHalves() {
  const lineup = ['a', 'b', 'c'].map((playerId, i) => ({ slot: i + 1, playerId }));
  const m = {
    _id: 'm', roster: ['a', 'b', 'c', 'd'].map((playerId) => ({ playerId, name: playerId.toUpperCase() })),
    settings: { playersOnPitch: 3 },
    periods: [
      { id: 'p1', name: 'H1', startVideoMs: 1 * MIN, endVideoMs: 11 * MIN, initialZone: 'A', initialMatchState: 'in_play', initialLineup: lineup },
      { id: 'p2', name: 'H2', startVideoMs: 20 * MIN, endVideoMs: 30 * MIN, initialZone: 'B', initialMatchState: 'in_play', initialLineup: lineup },
    ],
    timeline: [],
  };
  m.timeline.push(
    rec('p1', 'zone', 6 * MIN, { zone: 'B' }),
    ev('p1', 3 * MIN, 'shot_on_target', 'F'),
    ev('p1', 4 * MIN, 'goal', 'F', { players: [{ playerId: 'a', role: 'performer' }] }),
    rec('p1', 'period_end', 11 * MIN, { actionCode: 'period_end' }),
    rec('p2', 'substitution', 25 * MIN, { changes: [{ slot: 3, outPlayerId: 'c', inPlayerId: 'd' }] }),
    ev('p2', 27 * MIN, 'goal', 'A', { players: [{ playerId: 'b', role: 'direct_contributor' }] }),
    ev('p2', 28 * MIN, 'foul', 'unknown'),
    rec('p2', 'period_end', 30 * MIN, { actionCode: 'period_end' }),
  );
  return m;
}

test('clock lays periods end to end and maps video time into it', () => {
  const a = computeAnalytics(twoHalves());
  const clock = buildClock(a);
  assert.equal(clock.totalMs, 20 * MIN);
  assert.deepEqual(clock.segments.map((s) => [s.offsetMs, s.durationMs]), [[0, 10 * MIN], [10 * MIN, 10 * MIN]]);
  assert.equal(clockAt(clock, 4 * MIN), 3 * MIN);
  assert.equal(clockAt(clock, 27 * MIN, 'p2'), 17 * MIN);
  assert.equal(clockAt(clock, 15 * MIN), null); // half-time is not on the clock
});

test('clock intervals keep total duration (interval durations sum to covered time)', () => {
  const a = computeAnalytics(twoHalves());
  const clock = buildClock(a);
  for (const ivs of [a.zoneIntervals, a.matchStateIntervals]) {
    const on = intervalsOnClock(clock, ivs);
    assert.equal(on.reduce((s, iv) => s + iv.endClockMs - iv.startClockMs, 0), a.coveredMs);
  }
  const stints = intervalsOnClock(clock, a.stints);
  assert.equal(stints.reduce((s, iv) => s + iv.endClockMs - iv.startClockMs, 0), 3 * a.coveredMs);
});

test('rolling territory: share of B over known time, window stays inside the period', () => {
  const a = computeAnalytics(twoHalves());
  const clock = buildClock(a);
  const [h1, h2] = rollingTerritory(clock, a.zoneIntervals, { windowMs: 5 * MIN, stepMs: MIN });
  assert.equal(h1.points[0].shareB, null); // no time yet at the period start
  assert.equal(h1.points.find((p) => p.clockMs === 5 * MIN).shareB, 0);
  assert.equal(h1.points.find((p) => p.clockMs === 7 * MIN).shareB, 2 / 5);
  assert.equal(h1.points.at(-1).shareB, 1);
  assert.equal(h2.points[1].shareB, 1); // H2 window does not reach back into H1's Zone A time
});

test('activity buckets split by direction and never cross period boundaries', () => {
  const m = twoHalves();
  const a = computeAnalytics(m);
  const clock = buildClock(a);
  const b = activityBuckets(clock, coveredEvents(clock, m.timeline), { bucketMs: 5 * MIN });
  assert.equal(b.length, 4);
  assert.deepEqual(b.map((x) => [x.F, x.A, x.other]), [[2, 0, 0], [0, 0, 0], [0, 0, 0], [0, 1, 1]]);
});

test('score steps, head-to-head and involvement rows', () => {
  const a = computeAnalytics(twoHalves());
  const clock = buildClock(a);
  assert.deepEqual(scoreSteps(clock, a.goals).map((s) => [s.clockMs, s.for, s.against]), [[0, 0, 0], [3 * MIN, 1, 0], [17 * MIN, 1, 1]]);
  const h = headToHead(a);
  assert.deepEqual(h.find((r) => r.label === 'Goals'), { label: 'Goals', F: 1, A: 1, unknown: 0, note: '' });
  assert.equal(h.find((r) => r.label.startsWith('Fouls')).unknown, 1);
  assert.deepEqual(involvementRows(a).map((r) => [r.name, r.total]), [['A', 1], ['B', 1]]);
});
