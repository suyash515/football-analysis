// Player highlights: the events a player was explicitly recorded in, turned into video clips.
// Pure module shared by server and browser. Only explicitly recorded player roles count; being on the
// pitch is never treated as involvement (spec §7.1, §14).
import { sortTimeline, sortedPeriods, elapsedAt } from './timeline.js';

export const DEFAULT_LEAD_MS = 5000;
export const DEFAULT_TRAIL_MS = 5000;
export const MAX_PAD_MS = 60000;

/** playerId → number of logged events the player is recorded in (any role). */
export function playerEventCounts(match) {
  const counts = new Map();
  for (const r of match.timeline || []) {
    if (r.kind !== 'event') continue;
    for (const id of new Set((r.players || []).map((p) => p.playerId))) counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}

/**
 * Events the player is recorded in, in timeline order.
 * filters: roles (array of roles to keep, null = all), actionCodes (array, null = all).
 */
export function playerHighlightEvents(match, playerId, { roles = null, actionCodes = null } = {}) {
  const periods = new Map((match.periods || []).map((p) => [p.id, p]));
  const out = [];
  for (const r of sortTimeline(match.timeline || [])) {
    if (r.kind !== 'event') continue;
    const mine = (r.players || []).filter((p) => p.playerId === playerId).map((p) => p.role);
    if (!mine.length) continue;
    if (roles && !mine.some((role) => roles.includes(role))) continue;
    if (actionCodes && !actionCodes.includes(r.actionCode)) continue;
    const period = periods.get(r.periodId) || null;
    out.push({
      id: r.id,
      videoMs: r.videoMs,
      periodId: r.periodId,
      periodName: period?.name ?? '',
      periodElapsedMs: period ? r.videoMs - period.startVideoMs : null,
      matchElapsedMs: elapsedAt(match, r.videoMs).matchElapsedMs,
      actionCode: r.actionCode,
      actionLabel: r.actionLabel || r.actionCode,
      direction: r.direction,
      roles: mine,
      notes: r.notes || '',
    });
  }
  return out;
}

const clampPad = (v, d) => (Number.isFinite(v) ? Math.min(MAX_PAD_MS, Math.max(0, Math.round(v))) : d);

/**
 * Turn events into playable clips [startMs, endMs): leadMs before and trailMs after each event, kept
 * inside the event's period (no half-time footage) and the media duration. Overlapping or touching
 * clips in the same period are merged so footage never plays twice.
 */
export function buildHighlightClips(events, periods, { leadMs = DEFAULT_LEAD_MS, trailMs = DEFAULT_TRAIL_MS, mediaDurationMs = null } = {}) {
  const lead = clampPad(leadMs, DEFAULT_LEAD_MS);
  const trail = clampPad(trailMs, DEFAULT_TRAIL_MS);
  const byId = new Map(sortedPeriods(periods).map((p) => [p.id, p]));
  const media = Number.isFinite(mediaDurationMs) ? mediaDurationMs : Infinity;
  const clips = [];
  for (const e of [...events].sort((a, b) => a.videoMs - b.videoMs)) {
    const p = byId.get(e.periodId);
    const lo = Math.max(0, p ? p.startVideoMs : 0);
    const hi = Math.min(media, p && Number.isFinite(p.endVideoMs) ? p.endVideoMs : Infinity);
    const startMs = Math.max(lo, e.videoMs - lead);
    let endMs = Math.min(hi, e.videoMs + trail);
    if (endMs <= startMs) endMs = Math.min(hi, startMs + 1000); // event at a boundary: keep a short clip
    if (endMs <= startMs) continue; // nothing playable (event at or past the end of the media)
    const prev = clips.at(-1);
    if (prev && prev.periodId === e.periodId && startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, endMs);
      prev.events.push(e);
    } else {
      clips.push({ index: clips.length, periodId: e.periodId, startMs, endMs, events: [e] });
    }
  }
  return clips;
}

/** Index of the clip containing videoMs (half-open), or -1. */
export function clipAt(clips, videoMs) {
  return clips.findIndex((c) => videoMs >= c.startMs && videoMs < c.endMs);
}

export function totalClipMs(clips) {
  return clips.reduce((s, c) => s + (c.endMs - c.startMs), 0);
}
