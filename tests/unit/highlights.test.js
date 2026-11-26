// Player highlights: event selection by explicit roles, clip padding, period/media clamping, merging.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { playerEventCounts, playerHighlightEvents, buildHighlightClips, clipAt, totalClipMs } from '../../src/domain/highlights.js';

const S = 1000;
const MIN = 60000;
let seq = 0;
const rec = (periodId, kind, videoMs, extra = {}) => ({ id: `r${++seq}`, periodId, kind, sequence: seq, videoMs, rawVideoMs: videoMs, correctionMs: 0, timestampMode: 'exact', playbackRate: 1, ...extra });
const ev = (periodId, videoMs, actionCode, direction, players = [], extra = {}) => rec(periodId, 'event', videoMs, { actionCode, actionLabel: actionCode, direction, players, ...extra });

function fixture() {
  const lineup = ['a', 'b', 'c'].map((playerId, i) => ({ slot: i + 1, playerId }));
  return {
    roster: ['a', 'b', 'c', 'd'].map((playerId) => ({ playerId, name: playerId.toUpperCase() })),
    settings: { playersOnPitch: 3 },
    periods: [
      { id: 'p1', name: 'H1', startVideoMs: 1 * MIN, endVideoMs: 11 * MIN, initialLineup: lineup },
      { id: 'p2', name: 'H2', startVideoMs: 20 * MIN, endVideoMs: null, initialLineup: lineup },
    ],
    timeline: [
      ev('p1', 1 * MIN + 2 * S, 'pass_successful', 'F', [{ playerId: 'a', role: 'performer' }]),
      ev('p1', 3 * MIN, 'shot_on_target', 'F', [{ playerId: 'a', role: 'performer' }]),
      ev('p1', 3 * MIN + 4 * S, 'goal', 'F', [{ playerId: 'a', role: 'performer' }, { playerId: 'b', role: 'recipient' }]),
      ev('p1', 5 * MIN, 'goal', 'A', [{ playerId: 'b', role: 'direct_contributor' }]),
      ev('p1', 6 * MIN, 'foul', 'A'), // on the pitch, but no recorded involvement
      ev('p1', 11 * MIN - 1 * S, 'ball_lost', 'F', [{ playerId: 'a', role: 'performer' }]),
      rec('p1', 'period_end', 11 * MIN),
      rec('p2', 'substitution', 25 * MIN, { changes: [{ slot: 3, outPlayerId: 'c', inPlayerId: 'd' }] }),
      ev('p2', 20 * MIN + 1 * S, 'interception', 'F', [{ playerId: 'a', role: 'performer' }]),
    ],
  };
}

test('counts only explicitly recorded involvement, once per event', () => {
  const m = fixture();
  m.timeline.push(ev('p2', 30 * MIN, 'goal', 'F', [{ playerId: 'c', role: 'performer' }, { playerId: 'c', role: 'direct_contributor' }]));
  const c = playerEventCounts(m);
  assert.equal(c.get('a'), 5);
  assert.equal(c.get('b'), 2);
  assert.equal(c.get('c'), 1);
  assert.equal(c.has('d'), false); // substitution is not an action
});

test('selects a player\'s events in timeline order with roles, period and filters', () => {
  const m = fixture();
  const all = playerHighlightEvents(m, 'b');
  assert.deepEqual(all.map((e) => [e.actionCode, e.roles]), [['goal', ['recipient']], ['goal', ['direct_contributor']]]);
  assert.equal(all[0].periodName, 'H1');
  assert.equal(all[0].periodElapsedMs, 2 * MIN + 4 * S);
  assert.deepEqual(playerHighlightEvents(m, 'b', { roles: ['recipient'] }).map((e) => e.direction), ['F']);
  assert.deepEqual(playerHighlightEvents(m, 'a', { actionCodes: ['interception'] }).map((e) => e.matchElapsedMs), [10 * MIN + 1 * S]);
  assert.deepEqual(playerHighlightEvents(m, 'd'), []);
});

test('clips are padded, merged when they overlap, and stay inside the period', () => {
  const m = fixture();
  const clips = buildHighlightClips(playerHighlightEvents(m, 'a'), m.periods, { leadMs: 5 * S, trailMs: 3 * S });
  assert.deepEqual(clips.map((c) => [c.startMs, c.endMs, c.events.length]), [
    [1 * MIN, 1 * MIN + 5 * S, 1], // lead clamped to the period start
    [3 * MIN - 5 * S, 3 * MIN + 7 * S, 2], // shot + goal merged
    [11 * MIN - 6 * S, 11 * MIN, 1], // trail clamped to the period end (no half-time footage)
    [20 * MIN, 20 * MIN + 4 * S, 1],
  ]);
  assert.deepEqual(clips.map((c) => c.index), [0, 1, 2, 3]);
  assert.equal(totalClipMs(clips), 5 * S + 12 * S + 6 * S + 4 * S);
  assert.equal(clipAt(clips, 3 * MIN), 1);
  assert.equal(clipAt(clips, 3 * MIN + 7 * S), -1); // half-open
});

test('clips never merge across periods and respect the media duration', () => {
  const periods = [{ id: 'p1', startVideoMs: 0, endVideoMs: 10 * S }, { id: 'p2', startVideoMs: 10 * S, endVideoMs: null }];
  const events = [{ periodId: 'p1', videoMs: 9 * S }, { periodId: 'p2', videoMs: 11 * S }, { periodId: 'p2', videoMs: 30 * S }];
  const clips = buildHighlightClips(events, periods, { leadMs: 2 * S, trailMs: 2 * S, mediaDurationMs: 20 * S });
  assert.deepEqual(clips.map((c) => [c.periodId, c.startMs, c.endMs]), [['p1', 7 * S, 10 * S], ['p2', 10 * S, 13 * S]]);
});

test('zero padding still gives a playable clip; negative padding clamps to 0, non-numbers use defaults', () => {
  const periods = [{ id: 'p1', startVideoMs: 0, endVideoMs: null }];
  assert.deepEqual(buildHighlightClips([{ periodId: 'p1', videoMs: 5 * S }], periods, { leadMs: 0, trailMs: 0 }).map((c) => [c.startMs, c.endMs]), [[5 * S, 6 * S]]);
  assert.deepEqual(buildHighlightClips([{ periodId: 'p1', videoMs: 10 * S }], periods, { leadMs: -4, trailMs: Number.NaN }).map((c) => [c.startMs, c.endMs]), [[10 * S, 15 * S]]);
});
