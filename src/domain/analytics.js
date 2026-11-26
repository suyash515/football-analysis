// P0 analytics (spec §14.1). Pure functions recomputed on demand; zero denominators return null.
import {
  sortedPeriods,
  periodCutoff,
  zoneIntervals,
  matchStateIntervals,
  lineupIntervals,
  replayPeriod,
  mapToLineup,
  compareRecords,
  elapsedAt,
} from './timeline.js';

export const TEN_MINUTES_MS = 600000;
export const SHOT_CODES = Object.freeze(['shot_on_target', 'shot_off_target', 'shot_blocked', 'shot_unspecified']);

export const METRIC_DEFINITIONS = Object.freeze([
  ['Report cutoff', 'Closed periods end at their end marker. Open periods end at the explicit cutoff, else the later of the confirmed coverage end and the last recorded timestamp (provisional). Seeking never advances it.'],
  ['Minutes on', 'Sum of the player\'s lineup intervals within covered period time; half-time excluded.'],
  ['Minutes off', 'Covered period duration minus minutes on.'],
  ['Goals for/against while on', 'Goals (F/A) whose lineup at the goal\'s exact timestamp and sequence includes the player.'],
  ['Goals against while off', 'A goals whose lineup at that moment excludes the player.'],
  ['GA per 10 min on/off', 'Goals against × 600000 / milliseconds on (off). N/A when the denominator is zero.'],
  ['On/off rate difference', 'On rate minus off rate; only when both denominators are positive. Observational, not causal.'],
  ['Direct / indirect involvement', 'Counts of explicitly recorded direct_contributor / indirect_contributor roles on conceded goals. Never inferred from presence.'],
  ['Shot attempts', 'Each goal counts as an on-target attempt unless linked (relatedEventId) to an already logged shot; linked shot+goal count once.'],
  ['Shot accuracy (known)', 'On-target attempts / attempts with known outcome (on, off, blocked). Unspecified shots are excluded.'],
  ['Shot accuracy (all)', 'On-target attempts / all attempts, including unspecified outcomes.'],
  ['Pass accuracy (recorded)', 'Successful / (successful + bad) recorded passes; only when both kinds were recorded.'],
  ['Territory', 'Zone A = our half, B = opponent half; not possession. A/B share uses A+B as denominator; Unknown is shown separately.'],
  ['Effective time', 'Time labelled In play. Valid only to the extent stoppages and restarts were tagged.'],
  ['Turnovers', 'Recorded "Ball lost" actions.'],
]);

export function ratio(num, den) {
  return den > 0 ? num / den : null;
}

function per10(goals, ms) {
  return ms > 0 ? (goals * TEN_MINUTES_MS) / ms : null;
}

function sumBy(intervals, key) {
  const out = {};
  for (const iv of intervals) out[iv[key]] = (out[iv[key]] || 0) + (iv.endMs - iv.startMs);
  return out;
}

function territorySummary(intervals) {
  const by = sumBy(intervals, 'zone');
  const A = by.A || 0;
  const B = by.B || 0;
  const unknown = by.unknown || 0;
  const totalMs = A + B + unknown;
  return {
    A, B, unknown, totalMs,
    knownMs: A + B,
    pctA: ratio(A, A + B),
    pctB: ratio(B, A + B),
    unknownShare: ratio(unknown, totalMs),
  };
}

/** Intersect zone intervals with in_play state intervals (active-play territory). */
function intersectActive(zones, states) {
  const out = [];
  for (const z of zones) {
    for (const s of states) {
      if (s.state !== 'in_play') continue;
      const startMs = Math.max(z.startMs, s.startMs);
      const endMs = Math.min(z.endMs, s.endMs);
      if (endMs > startMs) out.push({ zone: z.zone, startMs, endMs });
    }
  }
  return out;
}

function emptyShots() {
  return { attempts: 0, onTarget: 0, offTarget: 0, blocked: 0, unknownOutcome: 0, goals: 0, linkedGoals: 0 };
}

/**
 * Compute match analytics.
 * @param match  match aggregate
 * @param opts   { cutoffMs?: number (global video-time cutoff), mediaDurationMs?, precedingWindowMs? (default 15000) }
 */
export function computeAnalytics(match, opts = {}) {
  const { cutoffMs = null, mediaDurationMs = null, precedingWindowMs = 15000 } = opts;
  const roster = match.roster || [];
  const nameOf = (id) => roster.find((p) => p.playerId === id)?.name ?? id;
  const lineupSize = match.settings?.playersOnPitch ?? null;
  const warnings = [];

  const periodReports = [];
  const countedEvents = []; // events within covered time
  const allZone = [];
  const allState = [];
  const allActiveZone = [];
  const stints = [];
  let coveredMs = 0;
  let provisional = false;

  for (const period of sortedPeriods(match.periods)) {
    if (cutoffMs !== null && cutoffMs <= period.startVideoMs) continue;
    const c = periodCutoff(match, period, { cutoffMs, mediaDurationMs });
    if (c.provisional) provisional = true;
    const dur = c.cutoffMs - period.startVideoMs;
    coveredMs += dur;
    const zones = zoneIntervals(match, period, c.cutoffMs);
    const states = matchStateIntervals(match, period, c.cutoffMs);
    const active = intersectActive(zones, states);
    allZone.push(...zones);
    allState.push(...states);
    allActiveZone.push(...active);
    stints.push(...lineupIntervals(match, period, c.cutoffMs));

    const events = (match.timeline || [])
      .filter((r) => r.periodId === period.id && r.kind === 'event' && r.videoMs <= c.cutoffMs && (!c.closed || r.videoMs < period.endVideoMs))
      .sort(compareRecords);
    countedEvents.push(...events.map((e) => ({ e, period })));

    const goalsFor = events.filter((e) => e.actionCode === 'goal' && e.direction === 'F').length;
    const goalsAgainst = events.filter((e) => e.actionCode === 'goal' && e.direction === 'A').length;
    const stateTotals = sumBy(states, 'state');
    periodReports.push({
      periodId: period.id,
      name: period.name,
      startVideoMs: period.startVideoMs,
      endVideoMs: period.endVideoMs ?? null,
      cutoffMs: c.cutoffMs,
      closed: c.closed,
      provisional: c.provisional,
      coveredMs: dur,
      goalsFor,
      goalsAgainst,
      territory: territorySummary(zones),
      activeTerritory: territorySummary(active),
      matchState: { in_play: stateTotals.in_play || 0, stopped: stateTotals.stopped || 0, unknown: stateTotals.unknown || 0 },
    });
  }

  // ---- Score & event summary.
  const score = { for: 0, against: 0 };
  const actionCounts = new Map();
  const shots = { F: emptyShots(), A: emptyShots() };
  const byId = new Map((match.timeline || []).map((r) => [r.id, r]));
  const countedIds = new Set(countedEvents.map(({ e }) => e.id));
  const linkedShotIds = new Set();
  const linkedGoalIds = new Set();
  for (const { e } of countedEvents) {
    if (e.actionCode === 'goal' && e.relatedEventId) {
      const shot = byId.get(e.relatedEventId);
      // Only a counted, same-direction shot not already linked to another goal can absorb the goal.
      if (shot && countedIds.has(shot.id) && SHOT_CODES.includes(shot.actionCode) && shot.direction === e.direction && !linkedShotIds.has(shot.id)) {
        linkedShotIds.add(shot.id);
        linkedGoalIds.add(e.id);
      }
    }
  }
  const involvement = new Map(); // playerId → { role → count }
  for (const { e } of countedEvents) {
    const key = e.actionCode;
    if (!actionCounts.has(key)) actionCounts.set(key, { actionCode: key, label: e.actionLabel, F: 0, A: 0, unknown: 0, none: 0, total: 0 });
    const row = actionCounts.get(key);
    row[e.direction] = (row[e.direction] || 0) + 1;
    row.total += 1;
    for (const pr of e.players || []) {
      if (!involvement.has(pr.playerId)) involvement.set(pr.playerId, {});
      const m = involvement.get(pr.playerId);
      m[pr.role] = (m[pr.role] || 0) + 1;
    }
    if (e.direction !== 'F' && e.direction !== 'A') continue;
    const s = shots[e.direction];
    if (e.actionCode === 'goal') {
      if (e.direction === 'F') score.for += 1;
      else score.against += 1;
      s.goals += 1;
      const shot = linkedGoalIds.has(e.id) ? byId.get(e.relatedEventId) : null;
      if (shot) {
        s.linkedGoals += 1;
        // Linked attempt is counted once, as on target; undo the shot's own outcome classification.
        if (shot.actionCode === 'shot_off_target') s.offTarget -= 1;
        else if (shot.actionCode === 'shot_blocked') s.blocked -= 1;
        else if (shot.actionCode === 'shot_unspecified') s.unknownOutcome -= 1;
        else s.onTarget -= 1;
        s.onTarget += 1;
      } else {
        s.attempts += 1;
        s.onTarget += 1;
      }
    } else if (SHOT_CODES.includes(e.actionCode)) {
      s.attempts += 1;
      if (e.actionCode === 'shot_on_target') s.onTarget += 1;
      else if (e.actionCode === 'shot_off_target') s.offTarget += 1;
      else if (e.actionCode === 'shot_blocked') s.blocked += 1;
      else s.unknownOutcome += 1;
    }
  }
  for (const dir of ['F', 'A']) {
    const s = shots[dir];
    const known = s.onTarget + s.offTarget + s.blocked;
    s.knownOutcome = known;
    s.accuracyKnown = ratio(s.onTarget, known);
    s.accuracyAll = ratio(s.onTarget, s.attempts);
  }
  const count = (code, dir) => actionCounts.get(code)?.[dir] || 0;
  const passes = {};
  for (const dir of ['F', 'A']) {
    const ok = count('pass_successful', dir);
    const bad = count('pass_bad', dir);
    passes[dir] = { successful: ok, bad, accuracy: ok > 0 && bad > 0 ? ok / (ok + bad) : null };
  }
  const summary = {};
  for (const [label, code] of [['fouls', 'foul'], ['handballs', 'handball'], ['corners', 'corner'], ['goalKicks', 'goal_kick'], ['outs', 'ball_out'], ['turnovers', 'ball_lost']]) {
    summary[label] = { F: count(code, 'F'), A: count(code, 'A'), unknown: count(code, 'unknown') };
  }

  // ---- Territory & match state.
  const stateTotals = sumBy(allState, 'state');
  const matchState = {
    in_play: stateTotals.in_play || 0,
    stopped: stateTotals.stopped || 0,
    unknown: stateTotals.unknown || 0,
    totalMs: coveredMs,
    effectiveShare: ratio(stateTotals.in_play || 0, coveredMs),
  };
  if (matchState.unknown > 0) warnings.push({ code: 'STATE_UNKNOWN_TIME', message: 'Some match-state time is Unknown; effective time is incomplete.' });
  // Restart without a recorded stop → incomplete coverage flag.
  for (const period of sortedPeriods(match.periods)) {
    let st = period.initialMatchState || 'in_play';
    for (const r of (match.timeline || []).filter((x) => x.periodId === period.id).sort(compareRecords)) {
      const next = r.kind === 'match_state' ? r.state : r.kind === 'event' && r.matchStateEffect ? r.matchStateEffect : null;
      if (!next) continue;
      if (r.kind === 'match_state' && r.state === 'in_play' && st === 'in_play') {
        warnings.push({ code: 'RESTART_WITHOUT_STOP', message: `Restart without a recorded stoppage in ${period.name}`, recordId: r.id, videoMs: r.videoMs });
      }
      st = next;
    }
  }
  const territory = {
    overall: territorySummary(allZone),
    active: territorySummary(allActiveZone),
  };
  if (territory.overall.unknown > 0) warnings.push({ code: 'ZONE_UNKNOWN_TIME', message: 'Some territory time is Unknown (shown separately).' });
  if (provisional) warnings.push({ code: 'PROVISIONAL', message: 'At least one period is open or truncated; report is provisional.' });

  // ---- Goals: lineup at the exact timestamp+sequence.
  const goals = countedEvents
    .filter(({ e }) => e.actionCode === 'goal' && (e.direction === 'F' || e.direction === 'A'))
    .sort((x, y) => compareRecords(x.e, y.e));
  const running = { for: 0, against: 0 };
  const goalRows = goals.map(({ e, period }) => {
    if (e.direction === 'F') running.for += 1;
    else running.against += 1;
    const replay = replayPeriod(match, period, { videoMs: e.videoMs, sequence: e.sequence, inclusive: false });
    const lineup = mapToLineup(replay.lineup).map((s) => ({ ...s, name: nameOf(s.playerId) }));
    const preceding = (match.timeline || [])
      .filter((r) => r.periodId === period.id && r.kind === 'event' && r.id !== e.id && r.videoMs >= e.videoMs - precedingWindowMs && compareRecords(r, e) < 0)
      .sort(compareRecords)
      .map((r) => ({ id: r.id, videoMs: r.videoMs, actionCode: r.actionCode, actionLabel: r.actionLabel, direction: r.direction, players: (r.players || []).map((p) => ({ ...p, name: nameOf(p.playerId) })), notes: r.notes || '' }));
    return {
      eventId: e.id,
      direction: e.direction,
      periodId: period.id,
      periodName: period.name,
      videoMs: e.videoMs,
      sequence: e.sequence,
      periodElapsedMs: e.videoMs - period.startVideoMs,
      matchElapsedMs: elapsedAt(match, e.videoMs).matchElapsedMs,
      scoreAfter: { ...running },
      lineup,
      zone: replay.zone,
      matchStateBefore: replay.matchState,
      involvement: (e.players || []).map((p) => ({ ...p, name: nameOf(p.playerId) })),
      notes: e.notes || '',
      preceding,
    };
  });
  const goalsConceded = goalRows.filter((g) => g.direction === 'A');

  // ---- Player exposure.
  const msOn = new Map();
  for (const s of stints) msOn.set(s.playerId, (msOn.get(s.playerId) || 0) + (s.endMs - s.startMs));
  const players = roster.map((p) => {
    const on = msOn.get(p.playerId) || 0;
    const off = coveredMs - on;
    let gfOn = 0;
    let gaOn = 0;
    let gaOff = 0;
    let direct = 0;
    let indirect = 0;
    for (const g of goalRows) {
      const present = g.lineup.some((s) => s.playerId === p.playerId);
      if (g.direction === 'F' && present) gfOn += 1;
      if (g.direction === 'A') {
        if (present) gaOn += 1;
        else gaOff += 1;
        for (const inv of g.involvement) {
          if (inv.playerId !== p.playerId) continue;
          if (inv.role === 'direct_contributor') direct += 1;
          if (inv.role === 'indirect_contributor') indirect += 1;
        }
      }
    }
    const onRate = per10(gaOn, on);
    const offRate = per10(gaOff, off);
    return {
      playerId: p.playerId,
      name: p.name,
      msOn: on,
      msOff: off,
      stints: stints.filter((s) => s.playerId === p.playerId).length,
      goalsForOn: gfOn,
      goalsAgainstOn: gaOn,
      goalsAgainstOff: gaOff,
      goalDifferenceOn: gfOn - gaOn,
      gaPer10On: onRate,
      gaPer10Off: offRate,
      onOffDifference: onRate !== null && offRate !== null ? onRate - offRate : null,
      directInvolvementGA: direct,
      indirectInvolvementGA: indirect,
      involvement: involvement.get(p.playerId) || {},
    };
  });

  const presenceMatrix = {
    goals: goalsConceded.map((g) => ({ eventId: g.eventId, videoMs: g.videoMs })),
    rows: roster.map((p) => ({
      playerId: p.playerId,
      name: p.name,
      present: goalsConceded.map((g) => g.lineup.some((s) => s.playerId === p.playerId)),
    })),
  };

  return {
    generatedFor: { matchId: match._id ? String(match._id) : null, revision: match.revision ?? null },
    provisional,
    lineupSize,
    coveredMs,
    periods: periodReports,
    score,
    actionCounts: [...actionCounts.values()],
    shots,
    passes,
    summary,
    territory,
    matchState,
    players,
    goals: goalRows,
    goalsConceded,
    presenceMatrix,
    stints: stints.map((s) => ({ ...s, name: nameOf(s.playerId) })),
    zoneIntervals: allZone,
    matchStateIntervals: allState,
    warnings,
    definitions: METRIC_DEFINITIONS,
  };
}
