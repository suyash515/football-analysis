// Pure data preparation for the report charts (shared by browser and tests). Inputs are the analytics
// payload from computeAnalytics() plus, where noted, the match timeline. No DOM here.

export const SHOT_EVENT_CODES = Object.freeze(['shot_on_target', 'shot_off_target', 'shot_blocked', 'shot_unspecified']);

/**
 * Match clock: covered periods laid end to end (half-time removed).
 * Each segment maps video time [startVideoMs, cutoffMs] to clock time [offsetMs, offsetMs + coveredMs].
 */
export function buildClock(analytics) {
  let offsetMs = 0;
  const segments = analytics.periods
    .filter((p) => p.cutoffMs > p.startVideoMs)
    .map((p) => {
      const seg = { periodId: p.periodId, name: p.name, startVideoMs: p.startVideoMs, cutoffMs: p.cutoffMs, offsetMs, durationMs: p.cutoffMs - p.startVideoMs, provisional: p.provisional };
      offsetMs += seg.durationMs;
      return seg;
    });
  return { segments, totalMs: offsetMs };
}

/** Clock time for a video timestamp in a given period (or the period containing it); null outside covered time. */
export function clockAt(clock, videoMs, periodId = null) {
  const seg = periodId
    ? clock.segments.find((s) => s.periodId === periodId)
    : clock.segments.find((s) => videoMs >= s.startVideoMs && videoMs <= s.cutoffMs);
  if (!seg || videoMs < seg.startVideoMs || videoMs > seg.cutoffMs) return null;
  return seg.offsetMs + (videoMs - seg.startVideoMs);
}

/** Timeline events that fall inside covered time, with their clock position. */
export function coveredEvents(clock, timeline) {
  const out = [];
  for (const r of timeline || []) {
    if (r.kind !== 'event') continue;
    const seg = clock.segments.find((s) => s.periodId === r.periodId);
    if (!seg || r.videoMs < seg.startVideoMs || r.videoMs > seg.cutoffMs) continue;
    out.push({ ...r, clockMs: seg.offsetMs + (r.videoMs - seg.startVideoMs) });
  }
  return out.sort((a, b) => a.clockMs - b.clockMs || (a.sequence ?? 0) - (b.sequence ?? 0));
}

/** Intervals ({startMs, endMs} in video time, with periodId) → clock intervals. */
export function intervalsOnClock(clock, intervals) {
  const out = [];
  for (const iv of intervals || []) {
    const seg = clock.segments.find((s) => s.periodId === iv.periodId)
      || clock.segments.find((s) => iv.startMs >= s.startVideoMs && iv.endMs <= s.cutoffMs);
    if (!seg) continue;
    const a = Math.max(iv.startMs, seg.startVideoMs);
    const b = Math.min(iv.endMs, seg.cutoffMs);
    if (b <= a) continue;
    out.push({ ...iv, startClockMs: seg.offsetMs + (a - seg.startVideoMs), endClockMs: seg.offsetMs + (b - seg.startVideoMs) });
  }
  return out;
}

/**
 * Rolling share of time in Zone B among known (A+B) time, sampled per period.
 * Returns one array of points per period: { clockMs, videoMs, shareB (null if no known time in window), knownMs }.
 * The window only looks back within the same period.
 */
export function rollingTerritory(clock, zoneIntervals, { windowMs = 300000, stepMs = 30000 } = {}) {
  const ivs = intervalsOnClock(clock, zoneIntervals);
  return clock.segments.map((seg) => {
    const mine = ivs.filter((iv) => iv.startClockMs >= seg.offsetMs && iv.endClockMs <= seg.offsetMs + seg.durationMs);
    const pts = [];
    const end = seg.offsetMs + seg.durationMs;
    for (let t = seg.offsetMs; ; t += stepMs) {
      const at = Math.min(t, end);
      const from = Math.max(seg.offsetMs, at - windowMs);
      let A = 0;
      let B = 0;
      for (const iv of mine) {
        const ov = Math.min(iv.endClockMs, at) - Math.max(iv.startClockMs, from);
        if (ov <= 0) continue;
        if (iv.zone === 'A') A += ov;
        else if (iv.zone === 'B') B += ov;
      }
      pts.push({ clockMs: at, videoMs: seg.startVideoMs + (at - seg.offsetMs), shareB: A + B > 0 ? B / (A + B) : null, knownMs: A + B });
      if (at >= end) break;
    }
    return { periodId: seg.periodId, name: seg.name, points: pts };
  });
}

/** Event counts per fixed bucket of period time, split by direction. Buckets never cross a period boundary. */
export function activityBuckets(clock, events, { bucketMs = 300000 } = {}) {
  const out = [];
  for (const seg of clock.segments) {
    const n = Math.max(1, Math.ceil(seg.durationMs / bucketMs));
    for (let i = 0; i < n; i += 1) {
      const startClockMs = seg.offsetMs + i * bucketMs;
      out.push({ periodId: seg.periodId, periodName: seg.name, index: i, startClockMs, endClockMs: Math.min(startClockMs + bucketMs, seg.offsetMs + seg.durationMs), startVideoMs: seg.startVideoMs + i * bucketMs, periodFromMs: i * bucketMs, periodToMs: Math.min((i + 1) * bucketMs, seg.durationMs), F: 0, A: 0, other: 0 });
    }
  }
  for (const e of events) {
    const seg = clock.segments.find((s) => s.periodId === e.periodId);
    if (!seg) continue;
    // An event exactly at the cutoff belongs to the last bucket.
    const index = Math.min(Math.floor((e.clockMs - seg.offsetMs) / bucketMs), Math.max(1, Math.ceil(seg.durationMs / bucketMs)) - 1);
    const b = out.find((x) => x.periodId === e.periodId && x.index === index);
    if (!b) continue;
    if (e.direction === 'F') b.F += 1;
    else if (e.direction === 'A') b.A += 1;
    else b.other += 1;
  }
  return out;
}

/** Running score steps on the clock: starts at 0–0, one step per goal. */
export function scoreSteps(clock, goals) {
  const steps = [{ clockMs: 0, for: 0, against: 0, goal: null }];
  for (const g of goals) {
    const c = clockAt(clock, g.videoMs, g.periodId);
    if (c === null) continue;
    steps.push({ clockMs: c, for: g.scoreAfter.for, against: g.scoreAfter.against, goal: g });
  }
  return steps;
}

/**
 * Head-to-head rows. Direction meaning follows the action (shots: whose attempt; fouls: who gets the decision;
 * turnovers: acting team). `unknown` counts are kept separate, never folded into F or A.
 */
export function headToHead(analytics) {
  const sh = analytics.shots;
  const s = analytics.summary;
  const row = (label, F, A, unknown = 0, note = '') => ({ label, F, A, unknown, note });
  return [
    row('Goals', sh.F.goals, sh.A.goals),
    row('Shot attempts', sh.F.attempts, sh.A.attempts),
    row('On target (incl. goals)', sh.F.onTarget, sh.A.onTarget),
    row('Off target', sh.F.offTarget, sh.A.offTarget),
    row('Blocked', sh.F.blocked, sh.A.blocked),
    row('Corners', s.corners.F, s.corners.A, s.corners.unknown),
    row('Fouls (decision for)', s.fouls.F, s.fouls.A, s.fouls.unknown, 'direction = who gets the free kick'),
    row('Handballs (decision for)', s.handballs.F, s.handballs.A, s.handballs.unknown),
    row('Goal kicks', s.goalKicks.F, s.goalKicks.A, s.goalKicks.unknown),
    row('Ball out (restart to)', s.outs.F, s.outs.A, s.outs.unknown),
    row('Turnovers (ball lost)', s.turnovers.F, s.turnovers.A, s.turnovers.unknown, 'direction = team that lost the ball'),
  ];
}

export const INVOLVEMENT_ROLES = Object.freeze(['performer', 'recipient', 'direct_contributor', 'indirect_contributor', 'involved_unspecified']);

/** Per-player role counts over all counted events; players with no recorded involvement are left out. */
export function involvementRows(analytics) {
  return analytics.players
    .map((p) => {
      const counts = INVOLVEMENT_ROLES.map((role) => p.involvement?.[role] || 0);
      return { playerId: p.playerId, name: p.name, counts, total: counts.reduce((a, b) => a + b, 0) };
    })
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total);
}
