// Unified timeline: ordering, historical state reconstruction, derived intervals and validation (spec §8–§11).
// Pure module shared by server and browser. Derived state is never persisted.

export const RECORD_KINDS = Object.freeze(['event', 'substitution', 'zone', 'match_state', 'period_end']);

/** Sort key: videoMs, then period_end last at the same time, then the monotonic per-match sequence. */
export function compareRecords(a, b) {
  if (a.videoMs !== b.videoMs) return a.videoMs - b.videoMs;
  const ae = a.kind === 'period_end' ? 1 : 0;
  const be = b.kind === 'period_end' ? 1 : 0;
  if (ae !== be) return ae - be;
  return a.sequence - b.sequence;
}

export function sortTimeline(records) {
  return [...records].sort(compareRecords);
}

export function sortedPeriods(periods) {
  return [...(periods || [])].sort((a, b) => a.startVideoMs - b.startVideoMs);
}

export function getPeriod(match, periodId) {
  return (match.periods || []).find((p) => p.id === periodId) || null;
}

/** Period containing videoMs with half-open [start, end) semantics; open periods extend indefinitely. */
export function findPeriodAt(periods, videoMs) {
  for (const p of sortedPeriods(periods)) {
    if (videoMs >= p.startVideoMs && (p.endVideoMs === null || p.endVideoMs === undefined || videoMs < p.endVideoMs)) {
      return p;
    }
  }
  return null;
}

/** Phase outside periods: not_started, half_time (between periods) or ended. */
export function phaseAt(periods, videoMs) {
  const list = sortedPeriods(periods);
  if (findPeriodAt(list, videoMs)) return 'in_period';
  if (!list.length || videoMs < list[0].startVideoMs) return 'not_started';
  const later = list.some((p) => p.startVideoMs > videoMs);
  return later ? 'half_time' : 'ended';
}

/**
 * Is record strictly before the given position?
 * position = { videoMs, sequence?, inclusive? }.
 *  - with sequence: records at the same videoMs count only if their sequence is lower (state immediately
 *    before that record), or lower-or-equal when inclusive (state immediately after it).
 *  - without sequence: every non-period_end record at videoMs counts (state at the current frame).
 */
export function isAtOrBefore(record, position) {
  if (record.videoMs < position.videoMs) return true;
  if (record.videoMs > position.videoMs) return false;
  if (record.kind === 'period_end') return false;
  if (position.sequence === undefined || position.sequence === null) return true;
  return position.inclusive ? record.sequence <= position.sequence : record.sequence < position.sequence;
}

export function lineupToMap(lineup) {
  const map = new Map();
  for (const { slot, playerId } of lineup || []) map.set(slot, playerId);
  return map;
}

export function mapToLineup(map) {
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([slot, playerId]) => ({ slot, playerId }));
}

/** Records of a period in timeline order. */
export function periodRecords(match, periodId) {
  return sortTimeline((match.timeline || []).filter((r) => r.periodId === periodId));
}

/**
 * Replay a period's records up to (and including) the given position.
 * Returns { lineup: Map(slot→playerId), zone, matchState, lastZoneRecord, lastStateRecord }.
 */
export function replayPeriod(match, period, position = null) {
  const lineup = lineupToMap(period.initialLineup);
  let zone = period.initialZone || 'unknown';
  let matchState = period.initialMatchState || 'in_play';
  let lastZoneRecord = null;
  let lastStateRecord = null;
  for (const r of periodRecords(match, period.id)) {
    if (position && !isAtOrBefore(r, position)) break;
    if (r.kind === 'substitution') {
      for (const ch of r.changes) lineup.set(ch.slot, ch.inPlayerId);
    } else if (r.kind === 'zone') {
      zone = r.zone;
      lastZoneRecord = r;
    } else if (r.kind === 'match_state') {
      matchState = r.state;
      lastStateRecord = r;
    } else if (r.kind === 'event' && r.matchStateEffect) {
      matchState = r.matchStateEffect;
      lastStateRecord = r;
    }
  }
  return { lineup, zone, matchState, lastZoneRecord, lastStateRecord };
}

/** Final lineup of a period (used to offer "copy previous period's final lineup"). */
export function finalLineup(match, period) {
  return mapToLineup(replayPeriod(match, period).lineup);
}

function isGoal(r) {
  return r.kind === 'event' && r.actionCode === 'goal' && (r.direction === 'F' || r.direction === 'A');
}

/** Score at a position (counts goals at-or-before it across all periods). */
export function scoreAt(match, position = null) {
  const score = { for: 0, against: 0 };
  for (const r of match.timeline || []) {
    if (!isGoal(r)) continue;
    if (position && !isAtOrBefore(r, position)) continue;
    if (r.direction === 'F') score.for += 1;
    else score.against += 1;
  }
  return score;
}

/** Elapsed: period elapsed and cumulative match elapsed (completed earlier periods + current). */
export function elapsedAt(match, videoMs) {
  const periods = sortedPeriods(match.periods);
  const current = findPeriodAt(periods, videoMs);
  let completed = 0;
  for (const p of periods) {
    if (current && p.id === current.id) break;
    if (p.endVideoMs !== null && p.endVideoMs !== undefined && p.endVideoMs <= videoMs) {
      completed += p.endVideoMs - p.startVideoMs;
    }
  }
  if (!current) return { periodElapsedMs: null, matchElapsedMs: completed };
  const periodElapsedMs = videoMs - current.startVideoMs;
  return { periodElapsedMs, matchElapsedMs: completed + periodElapsedMs };
}

/**
 * Historical state at a video time (spec §8.2 / GET /state). Never mutates anything.
 * options.sequence + options.inclusive refine ordering at shared timestamps.
 */
export function stateAt(match, videoMs, { sequence = null, inclusive = false } = {}) {
  const position = { videoMs, sequence, inclusive };
  const period = findPeriodAt(match.periods, videoMs);
  const phase = phaseAt(match.periods, videoMs);
  const { periodElapsedMs, matchElapsedMs } = elapsedAt(match, videoMs);
  const roster = match.roster || [];
  const nameOf = (id) => roster.find((p) => p.playerId === id)?.name ?? null;
  const base = {
    videoMs,
    phase,
    period: period ? { id: period.id, name: period.name, startVideoMs: period.startVideoMs, endVideoMs: period.endVideoMs ?? null } : null,
    periodElapsedMs,
    matchElapsedMs,
    score: scoreAt(match, position),
  };
  if (!period) {
    return {
      ...base,
      lineup: [],
      bench: roster.map((p) => ({ playerId: p.playerId, name: p.name })),
      zone: null,
      matchState: phase,
      lastZoneRecord: null,
      lastStateRecord: null,
    };
  }
  const replay = replayPeriod(match, period, position);
  const lineup = mapToLineup(replay.lineup).map((s) => ({ ...s, name: nameOf(s.playerId) }));
  const onPitch = new Set(lineup.map((s) => s.playerId));
  return {
    ...base,
    lineup,
    bench: roster.filter((p) => !onPitch.has(p.playerId)).map((p) => ({ playerId: p.playerId, name: p.name })),
    zone: replay.zone,
    matchState: replay.matchState,
    lastZoneRecord: replay.lastZoneRecord,
    lastStateRecord: replay.lastStateRecord,
  };
}

// ---- Derived intervals --------------------------------------------------------------------

/** Merge adjacent intervals with the same value; drop empty ones. Half-open [startMs, endMs). */
export function mergeIntervals(intervals, key = 'value') {
  const out = [];
  for (const iv of intervals) {
    if (iv.endMs <= iv.startMs) continue;
    const last = out[out.length - 1];
    if (last && last[key] === iv[key] && last.endMs === iv.startMs) last.endMs = iv.endMs;
    else out.push({ ...iv });
  }
  return out;
}

/** Transition-based intervals for a period from initial value and change records, clipped to [start, cutoff). */
function stepIntervals(match, period, cutoffMs, initial, pick, key) {
  const start = period.startVideoMs;
  const end = cutoffMs;
  if (end <= start) return [];
  const raw = [];
  let current = initial;
  let since = start;
  for (const r of periodRecords(match, period.id)) {
    const v = pick(r);
    if (v === undefined) continue;
    if (r.videoMs >= end) break;
    const at = Math.max(start, r.videoMs);
    raw.push({ [key]: current, startMs: since, endMs: at });
    current = v;
    since = at;
  }
  raw.push({ [key]: current, startMs: since, endMs: end });
  return mergeIntervals(raw, key).map((iv) => ({ periodId: period.id, ...iv }));
}

export function zoneIntervals(match, period, cutoffMs) {
  return stepIntervals(match, period, cutoffMs, period.initialZone || 'unknown', (r) => (r.kind === 'zone' ? r.zone : undefined), 'zone');
}

export function matchStateIntervals(match, period, cutoffMs) {
  return stepIntervals(
    match,
    period,
    cutoffMs,
    period.initialMatchState || 'in_play',
    (r) => {
      if (r.kind === 'match_state') return r.state;
      if (r.kind === 'event' && r.matchStateEffect) return r.matchStateEffect;
      return undefined;
    },
    'state',
  );
}

/** Player playing stints within [start, cutoff): [{ periodId, playerId, slot, startMs, endMs }]. */
export function lineupIntervals(match, period, cutoffMs) {
  const start = period.startVideoMs;
  if (cutoffMs <= start) return [];
  const open = new Map(); // slot → { playerId, startMs }
  for (const { slot, playerId } of period.initialLineup || []) open.set(slot, { playerId, startMs: start });
  const out = [];
  for (const r of periodRecords(match, period.id)) {
    if (r.kind !== 'substitution') continue;
    if (r.videoMs >= cutoffMs) break;
    for (const ch of r.changes) {
      const cur = open.get(ch.slot);
      if (cur && r.videoMs > cur.startMs) out.push({ periodId: period.id, playerId: cur.playerId, slot: ch.slot, startMs: cur.startMs, endMs: r.videoMs });
      open.set(ch.slot, { playerId: ch.inPlayerId, startMs: Math.max(start, r.videoMs) });
    }
  }
  for (const [slot, cur] of open) {
    if (cutoffMs > cur.startMs) out.push({ periodId: period.id, playerId: cur.playerId, slot, startMs: cur.startMs, endMs: cutoffMs });
  }
  return out.sort((a, b) => a.startMs - b.startMs || a.slot - b.slot);
}

/**
 * Report cutoff for a period (spec §9, §11.2):
 *  - closed period → its end (or an earlier explicit override);
 *  - open period → explicit override, else max(coverageEndVideoMs, last recorded timestamp in the period),
 *    bounded by media duration. Seeking never changes it.
 */
export function periodCutoff(match, period, { cutoffMs = null, mediaDurationMs = null } = {}) {
  const closed = period.endVideoMs !== null && period.endVideoMs !== undefined;
  let cutoff;
  if (closed) {
    cutoff = cutoffMs !== null ? Math.min(period.endVideoMs, cutoffMs) : period.endVideoMs;
  } else if (cutoffMs !== null) {
    cutoff = cutoffMs;
  } else {
    let last = period.startVideoMs;
    if (period.coverageEndVideoMs !== null && period.coverageEndVideoMs !== undefined) last = Math.max(last, period.coverageEndVideoMs);
    for (const r of match.timeline || []) if (r.periodId === period.id) last = Math.max(last, r.videoMs);
    cutoff = last;
  }
  if (mediaDurationMs) cutoff = Math.min(cutoff, mediaDurationMs);
  cutoff = Math.max(period.startVideoMs, cutoff);
  return { cutoffMs: cutoff, closed, provisional: !closed || cutoff < (period.endVideoMs ?? Infinity) };
}

// ---- Validation ---------------------------------------------------------------------------

function err(code, message, record = null, extra = {}) {
  return {
    code,
    message,
    recordId: record?.id ?? null,
    videoMs: record?.videoMs ?? null,
    kind: record?.kind ?? null,
    ...extra,
  };
}

/**
 * Validate the whole match aggregate: periods, initial lineups, record placement, substitutions,
 * period-end markers and player references. Returns { errors, warnings } (spec §9, §11.4).
 */
export function validateMatch(match, { mediaDurationMs = null } = {}) {
  const errors = [];
  const warnings = [];
  const rosterIds = new Set((match.roster || []).map((p) => p.playerId));
  const size = match.settings?.playersOnPitch;
  const periods = sortedPeriods(match.periods);
  const periodIds = new Set();

  // Periods: unique ids, start < end, no overlap, valid lineups.
  for (let i = 0; i < periods.length; i += 1) {
    const p = periods[i];
    if (periodIds.has(p.id)) errors.push(err('DUPLICATE_PERIOD', `Duplicate period id ${p.id}`, null, { periodId: p.id }));
    periodIds.add(p.id);
    const closed = p.endVideoMs !== null && p.endVideoMs !== undefined;
    if (closed && !(p.startVideoMs < p.endVideoMs)) {
      errors.push(err('INVALID_PERIOD', `${p.name}: start must be before end`, null, { periodId: p.id }));
    }
    if (mediaDurationMs && (p.startVideoMs > mediaDurationMs || (closed && p.endVideoMs > mediaDurationMs))) {
      errors.push(err('OUT_OF_VIDEO', `${p.name} lies outside the video duration`, null, { periodId: p.id }));
    }
    const next = periods[i + 1];
    if (next) {
      const end = closed ? p.endVideoMs : Infinity;
      if (next.startVideoMs < end) {
        errors.push(err('PERIOD_OVERLAP', `${p.name} overlaps ${next.name}`, null, { periodId: next.id }));
      }
    }
    const lineup = p.initialLineup || [];
    if (size && lineup.length !== size) {
      errors.push(err('INVALID_LINEUP', `${p.name}: initial lineup must have exactly ${size} players`, null, { periodId: p.id }));
    }
    const slots = new Set();
    const players = new Set();
    for (const s of lineup) {
      if (!Number.isInteger(s.slot) || s.slot < 1 || (size && s.slot > size)) {
        errors.push(err('INVALID_LINEUP', `${p.name}: invalid slot ${s.slot}`, null, { periodId: p.id }));
      }
      if (slots.has(s.slot)) errors.push(err('INVALID_LINEUP', `${p.name}: duplicate slot ${s.slot}`, null, { periodId: p.id }));
      if (players.has(s.playerId)) errors.push(err('INVALID_LINEUP', `${p.name}: player listed twice`, null, { periodId: p.id, playerId: s.playerId }));
      if (!rosterIds.has(s.playerId)) errors.push(err('INVALID_LINEUP', `${p.name}: player not in match roster`, null, { periodId: p.id, playerId: s.playerId }));
      slots.add(s.slot);
      players.add(s.playerId);
    }
  }

  // Records.
  const seenIds = new Set();
  const seenSeq = new Set();
  for (const r of match.timeline || []) {
    if (seenIds.has(r.id)) errors.push(err('DUPLICATE_RECORD', 'Duplicate record id', r));
    if (seenSeq.has(r.sequence)) errors.push(err('DUPLICATE_SEQUENCE', 'Duplicate sequence number', r));
    seenIds.add(r.id);
    seenSeq.add(r.sequence);
    if (!periodIds.has(r.periodId)) errors.push(err('UNKNOWN_PERIOD', 'Record references an unknown period', r));
    if (mediaDurationMs && r.videoMs > mediaDurationMs) errors.push(err('OUT_OF_VIDEO', 'Record lies beyond the video duration', r));
    if (r.kind === 'event') {
      for (const pr of r.players || []) {
        if (!rosterIds.has(pr.playerId)) errors.push(err('PLAYER_NOT_IN_ROSTER', 'Involved player is not in the match roster', r, { playerId: pr.playerId }));
      }
    }
  }

  for (const p of periods) {
    const closed = p.endVideoMs !== null && p.endVideoMs !== undefined;
    const lineup = lineupToMap(p.initialLineup);
    const endMarkers = [];
    for (const r of periodRecords(match, p.id)) {
      if (r.kind === 'period_end') {
        endMarkers.push(r);
        continue;
      }
      if (r.videoMs < p.startVideoMs) errors.push(err('OUTSIDE_PERIOD', `Record is before the start of ${p.name}`, r));
      if (closed && r.videoMs >= p.endVideoMs) errors.push(err('OUTSIDE_PERIOD', `Record is at or after the end of ${p.name}`, r));
      if (r.kind === 'substitution') {
        const onPitch = new Set(lineup.values());
        const outSlots = new Set();
        const inPlayers = new Set();
        if (!r.changes?.length) errors.push(err('INVALID_SUBSTITUTION', 'Substitution has no changes', r));
        for (const ch of r.changes || []) {
          if (outSlots.has(ch.slot)) errors.push(err('INVALID_SUBSTITUTION', `Slot ${ch.slot} used twice`, r));
          if (inPlayers.has(ch.inPlayerId)) errors.push(err('INVALID_SUBSTITUTION', 'Incoming player listed twice', r));
          outSlots.add(ch.slot);
          inPlayers.add(ch.inPlayerId);
          if (lineup.get(ch.slot) !== ch.outPlayerId) {
            errors.push(err('INVALID_SUBSTITUTION', `Outgoing player is not in slot ${ch.slot} at this time`, r, { slot: ch.slot, playerId: ch.outPlayerId }));
          }
          if (ch.inPlayerId === ch.outPlayerId) errors.push(err('INVALID_SUBSTITUTION', 'No-op substitution', r));
          if (!rosterIds.has(ch.inPlayerId)) errors.push(err('INVALID_SUBSTITUTION', 'Incoming player is not in the match roster', r, { playerId: ch.inPlayerId }));
          if (onPitch.has(ch.inPlayerId) && !(r.changes || []).some((c) => c.outPlayerId === ch.inPlayerId)) {
            errors.push(err('INVALID_SUBSTITUTION', 'Incoming player is already on the pitch', r, { playerId: ch.inPlayerId }));
          }
        }
        // Simultaneous application.
        for (const ch of r.changes || []) lineup.set(ch.slot, ch.inPlayerId);
        if (new Set(lineup.values()).size !== lineup.size) errors.push(err('INVALID_SUBSTITUTION', 'Substitution produces a duplicate player on the pitch', r));
      } else if (r.kind === 'event') {
        const onPitch = new Set(lineup.values());
        for (const pr of r.players || []) {
          if (rosterIds.has(pr.playerId) && !onPitch.has(pr.playerId)) {
            warnings.push(err('PLAYER_NOT_ON_PITCH', 'Involved player was not on the pitch at this time', r, { playerId: pr.playerId }));
          }
        }
      }
    }
    if (closed) {
      if (endMarkers.length !== 1) errors.push(err('PERIOD_END_MISMATCH', `${p.name} must have exactly one end marker`, endMarkers[1] || null, { periodId: p.id }));
      else if (endMarkers[0].videoMs !== p.endVideoMs) errors.push(err('PERIOD_END_MISMATCH', `${p.name} end marker does not match its end time`, endMarkers[0]));
    } else if (endMarkers.length) {
      errors.push(err('PERIOD_END_MISMATCH', `${p.name} is open but has an end marker`, endMarkers[0]));
    }
  }
  return { errors, warnings };
}
