// Match aggregate command service (spec §8.2, §11.4). Every structural mutation goes through `execute`:
// load → idempotency check → revision check → apply to a copy → validate the whole timeline →
// size budget → atomic {_id, revision} update. Undo is a server-side inverse validated against the
// current state of the affected records.
import { randomUUID } from 'node:crypto';
import { BSON } from 'mongodb';
import { toObjectId } from '../repositories/db.js';
import { AppError, badRequest, conflict, notFound, tooLarge, unprocessable } from '../lib/errors.js';
import { computeTimestamp } from '../domain/time.js';
import {
  validateMatch,
  getPeriod,
  findPeriodAt,
  replayPeriod,
  sortTimeline,
  sortedPeriods,
  compareRecords,
  stateAt,
  finalLineup,
} from '../domain/timeline.js';
import { allowedDirections, PLAYER_ROLES, MATCH_STATES, ZONES, MAX_PLAYERS_ON_PITCH } from '../domain/actions.js';

const COMMAND_LOG_LIMIT = 200;

/** Canonical JSON (sorted keys) for deep-equality of persisted records. */
function canonical(value) {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
const same = (a, b) => canonical(a) === canonical(b);

export function serializeMatch(m, { includeLog = false } = {}) {
  if (!m) return m;
  const { commandLog, ...rest } = m;
  const out = { ...rest, _id: String(m._id), mediaId: m.mediaId ? String(m.mediaId) : null, teamId: m.teamId ? String(m.teamId) : null };
  out.timeline = sortTimeline(m.timeline || []);
  if (includeLog) out.commandLog = commandLog;
  return out;
}

export class MatchService {
  constructor({ db, config, log }) {
    this.db = db;
    this.config = config;
    this.log = log;
    this.matches = db.collection('matches');
  }

  async load(id) {
    const _id = toObjectId(id);
    if (!_id) throw notFound('Match');
    const m = await this.matches.findOne({ _id });
    if (!m) throw notFound('Match');
    return m;
  }

  async mediaDuration(match) {
    if (!match.mediaId) return null;
    const media = await this.db.collection('media').findOne({ _id: match.mediaId }, { projection: { durationMs: 1 } });
    return media?.durationMs ?? null;
  }

  async actionByCode(code) {
    const a = await this.db.collection('action_types').findOne({ code });
    if (!a) throw unprocessable('UNKNOWN_ACTION', `Unknown action "${code}"`);
    return a;
  }

  /**
   * Execute a command. mutate(working, ctx) mutates the working copy and may return { noop, result }.
   */
  async execute(matchId, { commandId = null, expectedRevision, type }, mutate) {
    const match = await this.load(matchId);
    if (commandId) {
      const receipt = (match.commandLog || []).find((r) => r.commandId === commandId);
      if (receipt) {
        const byId = new Map((match.timeline || []).map((r) => [r.id, r]));
        return {
          alreadyApplied: true,
          revision: match.revision,
          upserted: (receipt.after.records || []).filter(Boolean).map((r) => byId.get(r.id) || r),
          deleted: (receipt.before.records || []).filter((r, i) => r && !receipt.after.records[i]).map((r) => r.id),
          periods: match.periods,
          result: receipt.result ?? null,
          warnings: [],
        };
      }
    }
    if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== match.revision) {
      throw conflict('STALE_REVISION', 'The match was changed elsewhere. Reload and retry.', { currentRevision: match.revision });
    }
    const now = new Date();
    const working = {
      ...match,
      timeline: structuredClone(match.timeline || []),
      periods: structuredClone(match.periods || []),
      roster: structuredClone(match.roster || []),
      settings: structuredClone(match.settings || {}),
    };
    const ctx = {
      now,
      nextSequence: () => {
        const s = working.nextSequence;
        working.nextSequence += 1;
        return s;
      },
    };
    const out = (await mutate(working, ctx)) || {};
    if (out.noop) {
      return { noop: true, revision: match.revision, upserted: [], deleted: [], periods: match.periods, result: out.result ?? null, warnings: [] };
    }

    const mediaDurationMs = await this.mediaDuration(working);
    const { errors, warnings } = validateMatch(working, { mediaDurationMs });
    if (errors.length) {
      const first = errors[0];
      throw conflict('TIMELINE_CONFLICT', first.message, { conflicts: errors.slice(0, 20) });
    }

    // Diff records and periods for the receipt / response.
    const beforeById = new Map((match.timeline || []).map((r) => [r.id, r]));
    const afterById = new Map(working.timeline.map((r) => [r.id, r]));
    const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
    const changed = [...ids].filter((id) => !same(beforeById.get(id) ?? null, afterById.get(id) ?? null));
    const periodsChanged = !same(match.periods || [], working.periods);
    const metaFields = out.metaFields || [];

    const revision = match.revision + 1;
    const receipt = {
      commandId: commandId || randomUUID(),
      type,
      at: now,
      revision,
      undone: false,
      result: out.result ?? null,
      before: { records: changed.map((id) => beforeById.get(id) ?? null), periods: periodsChanged ? match.periods : null },
      after: { records: changed.map((id) => afterById.get(id) ?? null), periods: periodsChanged ? working.periods : null },
    };
    if (out.markUndone) {
      const target = (working.commandLog || []).find((r) => r.commandId === out.markUndone);
      if (target) target.undone = true;
    }
    const commandLog = [...(working.commandLog || []), receipt].slice(-COMMAND_LOG_LIMIT);
    const $set = {
      timeline: sortTimeline(working.timeline),
      periods: working.periods,
      nextSequence: working.nextSequence,
      revision,
      updatedAt: now,
      commandLog,
    };
    for (const f of metaFields) $set[f] = working[f];

    const size = BSON.calculateObjectSize({ ...match, ...$set });
    if (size > this.config.maxMatchBsonBytes) {
      throw tooLarge('MATCH_TOO_LARGE', `Match data would exceed the ${Math.round(this.config.maxMatchBsonBytes / 1048576)} MiB budget`, { bytes: size });
    }
    const res = await this.matches.updateOne({ _id: match._id, revision: match.revision }, { $set });
    if (res.matchedCount === 0) {
      const current = await this.matches.findOne({ _id: match._id }, { projection: { revision: 1 } });
      throw conflict('STALE_REVISION', 'The match was changed elsewhere. Reload and retry.', { currentRevision: current?.revision ?? null });
    }
    return {
      revision,
      commandId: receipt.commandId,
      upserted: changed.map((id) => afterById.get(id)).filter(Boolean),
      deleted: changed.filter((id) => !afterById.has(id)),
      periods: working.periods,
      result: out.result ?? null,
      warnings: warnings.filter((w) => changed.includes(w.recordId)),
      match: out.returnMatch ? serializeMatch({ ...match, ...$set }) : undefined,
    };
  }

  // ---- helpers ------------------------------------------------------------------------------

  resolvePeriod(working, { periodId, rawVideoMs }) {
    if (periodId) {
      const p = getPeriod(working, periodId);
      if (!p) throw unprocessable('UNKNOWN_PERIOD', 'Unknown period');
      return p;
    }
    const p = findPeriodAt(working.periods, rawVideoMs);
    if (!p) throw unprocessable('OUTSIDE_PERIOD', 'The current video time is not inside a period. Start a period first.');
    return p;
  }

  /** Common record fields with server-side timestamp computation (spec §8.1). */
  baseRecord(working, ctx, body, kind, { defaultMode = 'corrected' } = {}) {
    const raw = body.rawVideoMs;
    if (!Number.isInteger(raw) || raw < 0) throw badRequest('INVALID_TIMESTAMP', 'rawVideoMs must be a non-negative integer');
    const period = this.resolvePeriod(working, body);
    const mode = body.timestampMode || defaultMode;
    const ts = computeTimestamp({ rawVideoMs: raw, timestampMode: mode, correctionMs: working.settings.correctionMs ?? this.config.defaultCorrectionMs, periodStartMs: period.startVideoMs });
    if (ts.videoMs < period.startVideoMs) throw unprocessable('OUTSIDE_PERIOD', `Time is before the start of ${period.name}`);
    if (period.endVideoMs !== null && period.endVideoMs !== undefined && ts.videoMs >= period.endVideoMs && kind !== 'period_end') {
      throw unprocessable('OUTSIDE_PERIOD', `Time is at or after the end of ${period.name}`);
    }
    const rate = body.playbackRate ?? 1;
    return {
      id: body.id || randomUUID(),
      periodId: period.id,
      kind,
      sequence: ctx.nextSequence(),
      ...ts,
      playbackRate: rate,
      notes: this.cleanNotes(body.notes),
      createdAt: ctx.now,
      updatedAt: ctx.now,
    };
  }

  cleanNotes(notes) {
    if (notes === undefined || notes === null) return '';
    if (typeof notes !== 'string') throw badRequest('INVALID_NOTES', 'Notes must be text');
    if (notes.length > this.config.maxNoteLength) throw tooLarge('NOTE_TOO_LONG', `Notes are limited to ${this.config.maxNoteLength} characters`);
    return notes;
  }

  checkRecordIdFree(working, id) {
    if (id && working.timeline.some((r) => r.id === id)) {
      throw conflict('DUPLICATE_RECORD', 'A record with this id already exists', { recordId: id });
    }
  }

  validatePlayers(working, action, players) {
    const list = players || [];
    if (!Array.isArray(list)) throw badRequest('INVALID_PLAYERS', 'players must be an array');
    if (list.length && action && !action.supportsPlayers) throw unprocessable('PLAYERS_NOT_SUPPORTED', `${action.label} does not take players`);
    const rosterIds = new Set(working.roster.map((p) => p.playerId));
    const seen = new Set();
    for (const pr of list) {
      if (!PLAYER_ROLES.includes(pr.role)) throw unprocessable('INVALID_ROLE', `Invalid role ${pr.role}`);
      if (!rosterIds.has(pr.playerId)) throw unprocessable('PLAYER_NOT_IN_ROSTER', 'Player is not in the match roster', { playerId: pr.playerId });
      const key = `${pr.playerId}:${pr.role}`;
      if (seen.has(key)) throw unprocessable('DUPLICATE_PLAYER_ROLE', 'The same player-role pair is listed twice');
      seen.add(key);
    }
    if (action?.requiresPlayer && !list.length) throw unprocessable('PLAYER_REQUIRED', `${action.label} requires a player`);
    return list.map((p) => ({ playerId: String(p.playerId), role: p.role }));
  }

  validateDirection(action, direction) {
    const allowed = allowedDirections(action);
    const dir = direction ?? (allowed.length === 1 ? allowed[0] : undefined);
    if (!allowed.includes(dir)) throw unprocessable('INVALID_DIRECTION', `Direction for ${action.label} must be one of ${allowed.join(', ')}`);
    return dir;
  }

  validateRelated(working, relatedEventId, selfId) {
    if (relatedEventId === undefined || relatedEventId === null) return null;
    const r = working.timeline.find((x) => x.id === relatedEventId && x.kind === 'event');
    if (!r || relatedEventId === selfId) throw unprocessable('INVALID_RELATED_EVENT', 'relatedEventId must reference another event');
    return relatedEventId;
  }

  // ---- commands -----------------------------------------------------------------------------

  async createEvent(matchId, body) {
    const action = await this.actionByCode(body.actionCode);
    if (action.archivedAt || action.enabled === false) throw unprocessable('ACTION_DISABLED', `${action.label} is disabled`);
    if (!['event', 'note'].includes(action.commandType)) {
      throw unprocessable('NOT_AN_EVENT_ACTION', `${action.label} is a command; use its dedicated endpoint`);
    }
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'create_event' }, (w, ctx) => {
      this.checkRecordIdFree(w, body.id);
      const base = this.baseRecord(w, ctx, body, 'event');
      const effect = body.matchStateEffect === undefined ? action.defaultMatchStateEffect ?? null : body.matchStateEffect;
      if (effect !== null && !MATCH_STATES.includes(effect)) throw unprocessable('INVALID_STATE', 'Invalid matchStateEffect');
      const record = {
        ...base,
        actionCode: action.code,
        actionLabel: action.label,
        actionCategory: action.category,
        direction: this.validateDirection(action, body.direction),
        players: this.validatePlayers(w, action, body.players),
        matchStateEffect: effect,
        relatedEventId: this.validateRelated(w, body.relatedEventId, base.id),
      };
      w.timeline.push(record);
      return { result: { recordId: record.id } };
    });
  }

  async createSubstitution(matchId, body) {
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'create_substitution' }, (w, ctx) => {
      this.checkRecordIdFree(w, body.id);
      const base = this.baseRecord(w, ctx, body, 'substitution');
      const period = getPeriod(w, base.periodId);
      const { lineup } = replayPeriod(w, period, { videoMs: base.videoMs });
      const changes = (body.changes || []).map((ch) => {
        const outPlayerId = ch.outPlayerId ?? lineup.get(ch.slot);
        if (!outPlayerId) throw unprocessable('INVALID_SUBSTITUTION', `Slot ${ch.slot} is not active`);
        return { slot: ch.slot, outPlayerId: String(outPlayerId), inPlayerId: String(ch.inPlayerId) };
      });
      if (!changes.length) throw unprocessable('INVALID_SUBSTITUTION', 'Select at least one change');
      w.timeline.push({ ...base, changes });
      return { result: { recordId: base.id } };
    });
  }

  async setZone(matchId, body) {
    if (!ZONES.includes(body.zone)) throw unprocessable('INVALID_ZONE', 'Zone must be A, B or unknown');
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'set_zone' }, (w, ctx) => {
      this.checkRecordIdFree(w, body.id);
      const base = this.baseRecord(w, ctx, body, 'zone');
      const period = getPeriod(w, base.periodId);
      const current = replayPeriod(w, period, { videoMs: base.videoMs }).zone;
      if (current === body.zone) return { noop: true, result: { reason: 'ZONE_UNCHANGED', zone: current } };
      w.timeline.push({ ...base, zone: body.zone });
      return { result: { recordId: base.id } };
    });
  }

  async setMatchState(matchId, body) {
    if (!MATCH_STATES.includes(body.state)) throw unprocessable('INVALID_STATE', 'State must be in_play, stopped or unknown');
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'set_match_state' }, (w, ctx) => {
      this.checkRecordIdFree(w, body.id);
      const base = this.baseRecord(w, ctx, body, 'match_state');
      // Repeated stops/restarts are valid observations; intervals merge so time is never double counted.
      w.timeline.push({ ...base, state: body.state, actionCode: body.actionCode === 'play_restart' ? 'play_restart' : 'manual' });
      return { result: { recordId: base.id } };
    });
  }

  async endPeriod(matchId, periodId, body) {
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'end_period' }, (w, ctx) => {
      const period = getPeriod(w, periodId);
      if (!period) throw notFound('Period');
      if (period.endVideoMs !== null && period.endVideoMs !== undefined) throw conflict('PERIOD_CLOSED', `${period.name} is already closed`);
      const base = this.baseRecord(w, ctx, { ...body, periodId }, 'period_end', { defaultMode: 'exact' });
      if (base.videoMs <= period.startVideoMs) throw unprocessable('INVALID_PERIOD', 'The end must be after the period start');
      period.endVideoMs = base.videoMs;
      if (body.coverageConfirmed) period.coverageEndVideoMs = base.videoMs;
      w.timeline.push({ ...base, actionCode: 'period_end' });
      return { result: { recordId: base.id, endVideoMs: base.videoMs } };
    });
  }

  async editRecord(matchId, recordId, body) {
    const actionForCode = body.actionCode ? await this.actionByCode(body.actionCode) : null;
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'edit_record' }, async (w, ctx) => {
      const idx = w.timeline.findIndex((r) => r.id === recordId);
      if (idx === -1) throw notFound('Timeline record');
      const rec = { ...w.timeline[idx] };
      const period = getPeriod(w, rec.periodId);

      // Timestamp edits: manual/exact (videoMs) or corrected raw (rawVideoMs). Others preserved.
      if (body.videoMs !== undefined) {
        if (!Number.isInteger(body.videoMs) || body.videoMs < 0) throw badRequest('INVALID_TIMESTAMP', 'videoMs must be a non-negative integer');
        Object.assign(rec, { rawVideoMs: body.videoMs, videoMs: body.videoMs, correctionMs: 0, timestampMode: 'exact' });
      } else if (body.rawVideoMs !== undefined) {
        if (!Number.isInteger(body.rawVideoMs) || body.rawVideoMs < 0) throw badRequest('INVALID_TIMESTAMP', 'rawVideoMs must be a non-negative integer');
        const mode = body.timestampMode || rec.timestampMode;
        const correctionMs = mode === 'corrected' ? (rec.correctionMs || w.settings.correctionMs) : 0;
        Object.assign(rec, computeTimestamp({ rawVideoMs: body.rawVideoMs, timestampMode: mode, correctionMs, periodStartMs: period.startVideoMs }));
      }
      if (body.notes !== undefined) rec.notes = this.cleanNotes(body.notes);

      if (body.moveSequence) {
        const peers = sortTimeline(w.timeline.filter((r) => r.videoMs === rec.videoMs && r.kind !== 'period_end' && r.periodId === rec.periodId));
        const pos = peers.findIndex((r) => r.id === rec.id);
        const other = peers[body.moveSequence === 'earlier' ? pos - 1 : pos + 1];
        if (!other) throw unprocessable('CANNOT_REORDER', 'No other record at the same timestamp in that direction');
        const oi = w.timeline.findIndex((r) => r.id === other.id);
        w.timeline[oi] = { ...other, sequence: rec.sequence, updatedAt: ctx.now };
        rec.sequence = other.sequence;
      }

      switch (rec.kind) {
        case 'event': {
          const action = actionForCode || (await this.actionByCode(rec.actionCode));
          if (actionForCode) {
            if (!['event', 'note'].includes(actionForCode.commandType)) throw unprocessable('NOT_AN_EVENT_ACTION', 'Cannot convert to a command action');
            rec.actionCode = actionForCode.code;
            rec.actionLabel = actionForCode.label;
            rec.actionCategory = actionForCode.category;
          }
          if (body.direction !== undefined || actionForCode) rec.direction = this.validateDirection(action, body.direction ?? rec.direction);
          if (body.players !== undefined) rec.players = this.validatePlayers(w, action, body.players);
          if (body.matchStateEffect !== undefined) {
            if (body.matchStateEffect !== null && !MATCH_STATES.includes(body.matchStateEffect)) throw unprocessable('INVALID_STATE', 'Invalid matchStateEffect');
            rec.matchStateEffect = body.matchStateEffect;
          }
          if (body.relatedEventId !== undefined) rec.relatedEventId = this.validateRelated(w, body.relatedEventId, rec.id);
          break;
        }
        case 'substitution':
          if (body.changes !== undefined) {
            rec.changes = body.changes.map((c) => ({ slot: c.slot, outPlayerId: String(c.outPlayerId), inPlayerId: String(c.inPlayerId) }));
          }
          break;
        case 'zone':
          if (body.zone !== undefined) {
            if (!ZONES.includes(body.zone)) throw unprocessable('INVALID_ZONE', 'Invalid zone');
            rec.zone = body.zone;
          }
          break;
        case 'match_state':
          if (body.state !== undefined) {
            if (!MATCH_STATES.includes(body.state)) throw unprocessable('INVALID_STATE', 'Invalid state');
            rec.state = body.state;
          }
          break;
        case 'period_end':
          if (!body.confirmBoundaryChange && (body.videoMs !== undefined || body.rawVideoMs !== undefined)) {
            throw conflict('CONFIRMATION_REQUIRED', 'Changing a period boundary requires confirmation');
          }
          period.endVideoMs = rec.videoMs;
          if (period.coverageEndVideoMs !== null && period.coverageEndVideoMs !== undefined && period.coverageEndVideoMs > rec.videoMs) {
            period.coverageEndVideoMs = rec.videoMs;
          }
          break;
        default:
          break;
      }
      rec.updatedAt = ctx.now;
      w.timeline[idx] = rec;
      return { result: { recordId: rec.id } };
    });
  }

  async deleteRecord(matchId, recordId, body = {}) {
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'delete_record' }, (w) => {
      const rec = w.timeline.find((r) => r.id === recordId);
      if (!rec) throw notFound('Timeline record');
      if (rec.kind === 'period_end') {
        if (!body.confirmBoundaryChange) throw conflict('CONFIRMATION_REQUIRED', 'Reopening a period requires confirmation');
        const period = getPeriod(w, rec.periodId);
        period.endVideoMs = null;
      }
      w.timeline = w.timeline.filter((r) => r.id !== recordId);
      // Unlink goals that referenced the deleted event.
      for (const r of w.timeline) if (r.relatedEventId === recordId) r.relatedEventId = null;
      return { result: { recordId } };
    });
  }

  async undo(matchId, body) {
    return this.execute(matchId, { commandId: body.undoCommandId || body.commandIdForUndo || null, expectedRevision: body.expectedRevision, type: 'undo' }, (w) => {
      const receipt = (w.commandLog || []).find((r) => r.commandId === body.commandId);
      if (!receipt) throw conflict('UNDO_UNAVAILABLE', 'That command is no longer available to undo');
      if (receipt.undone) throw conflict('UNDO_UNAVAILABLE', 'That command was already undone');
      if (receipt.type === 'undo') throw conflict('UNDO_UNAVAILABLE', 'Undo of an undo is not supported');
      const byId = new Map(w.timeline.map((r) => [r.id, r]));
      receipt.after.records.forEach((after, i) => {
        const id = (after || receipt.before.records[i]).id;
        if (!same(byId.get(id) ?? null, after ?? null)) {
          throw conflict('UNDO_CONFLICT', 'The record was changed after this command; edit or delete it explicitly instead', { recordId: id });
        }
      });
      if (receipt.after.periods && !same(w.periods, receipt.after.periods)) {
        throw conflict('UNDO_CONFLICT', 'Periods were changed after this command');
      }
      receipt.before.records.forEach((before, i) => {
        const id = (before || receipt.after.records[i]).id;
        if (before) byId.set(id, before);
        else byId.delete(id);
      });
      w.timeline = [...byId.values()];
      if (receipt.before.periods) w.periods = structuredClone(receipt.before.periods);
      return { markUndone: receipt.commandId, result: { undoneCommandId: receipt.commandId, undoneType: receipt.type } };
    });
  }

  // ---- periods ------------------------------------------------------------------------------

  normalizeLineup(w, lineup) {
    if (!Array.isArray(lineup)) throw badRequest('INVALID_LINEUP', 'initialLineup must be an array');
    return lineup.map((s, i) => ({ slot: s.slot ?? i + 1, playerId: String(s.playerId) }));
  }

  async addPeriod(matchId, body) {
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'add_period' }, (w) => {
      if (!Number.isInteger(body.startVideoMs) || body.startVideoMs < 0) throw badRequest('INVALID_TIMESTAMP', 'startVideoMs must be a non-negative integer');
      const existing = sortedPeriods(w.periods);
      let lineup;
      if (body.initialLineup) lineup = this.normalizeLineup(w, body.initialLineup);
      else if (existing.length) lineup = finalLineup(w, existing[existing.length - 1]);
      else lineup = structuredClone(w.startingLineup || []);
      let n = w.periods.length + 1;
      while (w.periods.some((p) => p.id === `p${n}`)) n += 1;
      const period = {
        id: `p${n}`,
        name: (body.name || '').trim() || (n === 1 ? 'First half' : n === 2 ? 'Second half' : `Period ${n}`),
        startVideoMs: body.startVideoMs,
        endVideoMs: null,
        coverageEndVideoMs: null,
        initialZone: body.initialZone || 'unknown',
        initialMatchState: body.initialMatchState || 'in_play',
        initialLineup: lineup,
      };
      if (!ZONES.includes(period.initialZone)) throw unprocessable('INVALID_ZONE', 'Invalid initial zone');
      if (!MATCH_STATES.includes(period.initialMatchState)) throw unprocessable('INVALID_STATE', 'Invalid initial match state');
      w.periods.push(period);
      w.periods = sortedPeriods(w.periods);
      return { result: { periodId: period.id } };
    });
  }

  async editPeriod(matchId, periodId, body) {
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'edit_period' }, (w) => {
      const p = getPeriod(w, periodId);
      if (!p) throw notFound('Period');
      if (body.name !== undefined) p.name = String(body.name).trim() || p.name;
      if (body.startVideoMs !== undefined) {
        if (!Number.isInteger(body.startVideoMs) || body.startVideoMs < 0) throw badRequest('INVALID_TIMESTAMP', 'startVideoMs must be a non-negative integer');
        if (!body.confirmBoundaryChange && w.timeline.some((r) => r.periodId === p.id)) throw conflict('CONFIRMATION_REQUIRED', 'Changing the start of a period with records requires confirmation');
        p.startVideoMs = body.startVideoMs;
      }
      if (body.initialZone !== undefined) {
        if (!ZONES.includes(body.initialZone)) throw unprocessable('INVALID_ZONE', 'Invalid zone');
        p.initialZone = body.initialZone;
      }
      if (body.initialMatchState !== undefined) {
        if (!MATCH_STATES.includes(body.initialMatchState)) throw unprocessable('INVALID_STATE', 'Invalid state');
        p.initialMatchState = body.initialMatchState;
      }
      if (body.initialLineup !== undefined) p.initialLineup = this.normalizeLineup(w, body.initialLineup);
      if (body.coverageEndVideoMs !== undefined) this.applyCoverage(p, body.coverageEndVideoMs);
      w.periods = sortedPeriods(w.periods);
      return { result: { periodId } };
    });
  }

  applyCoverage(p, value) {
    if (value === null) {
      p.coverageEndVideoMs = null;
      return;
    }
    if (!Number.isInteger(value) || value < p.startVideoMs) throw unprocessable('INVALID_COVERAGE', 'Coverage end must be within the period');
    if (p.endVideoMs !== null && p.endVideoMs !== undefined && value > p.endVideoMs) throw unprocessable('INVALID_COVERAGE', 'Coverage end must be within the period');
    p.coverageEndVideoMs = value;
  }

  async removePeriod(matchId, periodId, body = {}) {
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'remove_period' }, (w) => {
      const p = getPeriod(w, periodId);
      if (!p) throw notFound('Period');
      const count = w.timeline.filter((r) => r.periodId === periodId).length;
      if (count && !body.confirm) throw conflict('PERIOD_NOT_EMPTY', `${p.name} has ${count} records; confirm to delete them`, { count });
      w.periods = w.periods.filter((x) => x.id !== periodId);
      w.timeline = w.timeline.filter((r) => r.periodId !== periodId);
      return { result: { periodId, removedRecords: count } };
    });
  }

  async setCoverage(matchId, body) {
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'set_coverage' }, (w) => {
      const p = getPeriod(w, body.periodId);
      if (!p) throw notFound('Period');
      this.applyCoverage(p, body.coverageEndVideoMs);
      return { result: { periodId: p.id, coverageEndVideoMs: p.coverageEndVideoMs } };
    });
  }

  // ---- match metadata --------------------------------------------------------------------------

  async updateMatch(matchId, body, { rosterFor }) {
    return this.execute(matchId, { commandId: body.commandId, expectedRevision: body.expectedRevision, type: 'update_match' }, async (w) => {
      const fields = [];
      for (const f of ['title', 'opponent', 'date', 'notes', 'teamName']) {
        if (body[f] !== undefined) {
          w[f] = typeof body[f] === 'string' ? body[f].trim() : body[f];
          fields.push(f);
        }
      }
      if (body.title !== undefined && !w.title) throw badRequest('TITLE_REQUIRED', 'Match title is required');
      if (body.notes !== undefined) w.notes = this.cleanNotes(body.notes);
      if (body.mediaId !== undefined) {
        const newId = body.mediaId === null ? null : toObjectId(body.mediaId);
        if (body.mediaId !== null && !newId) throw badRequest('INVALID_ID', 'Invalid media id');
        const changing = String(newId ?? '') !== String(w.mediaId ?? '');
        if (changing && w.mediaId && w.timeline.length && !body.confirmReplaceMedia) {
          throw conflict('CONFIRMATION_REQUIRED', 'This match already has tags against its current video. Confirm to replace the video.');
        }
        if (newId && !(await this.db.collection('media').findOne({ _id: newId }))) throw notFound('Media');
        w.mediaId = newId;
        fields.push('mediaId');
      }
      if (body.settings) {
        const s = { ...w.settings };
        if (body.settings.correctionMs !== undefined) {
          if (!Number.isInteger(body.settings.correctionMs) || body.settings.correctionMs < 0 || body.settings.correctionMs > 60000) throw unprocessable('INVALID_SETTING', 'correctionMs must be 0–60000');
          s.correctionMs = body.settings.correctionMs; // never retroactively modifies existing records
        }
        if (body.settings.defaultPlaybackRate !== undefined) s.defaultPlaybackRate = body.settings.defaultPlaybackRate;
        if (body.settings.precedingWindowMs !== undefined) s.precedingWindowMs = body.settings.precedingWindowMs;
        w.settings = s;
        fields.push('settings');
      }
      if (body.startingLineup || body.substitutes) {
        const starting = body.startingLineup ?? w.startingLineup.map((s) => s.playerId);
        const subs = body.substitutes ?? w.roster.map((p) => p.playerId).filter((id) => !w.startingLineup.some((s) => s.playerId === id));
        const built = await rosterFor(w.teamId, starting, subs, w.settings.playersOnPitch, w.roster);
        w.roster = built.roster;
        w.startingLineup = built.startingLineup;
        // If the first period exists and has no records yet, keep its initial lineup in sync.
        const first = sortedPeriods(w.periods)[0];
        if (first && body.startingLineup && !w.timeline.some((r) => r.periodId === first.id)) first.initialLineup = structuredClone(built.startingLineup);
        fields.push('roster', 'startingLineup');
      }
      return { metaFields: [...new Set(fields)], returnMatch: true };
    });
  }

  state(match, videoMs, opts) {
    return stateAt(match, videoMs, opts);
  }
}

/** Build roster snapshot + starting lineup from player ids (spec §4). */
export async function buildRoster(db, teamId, startingIds, substituteIds, playersOnPitch, previousRoster = []) {
  if (!Number.isInteger(playersOnPitch) || playersOnPitch < 1 || playersOnPitch > MAX_PLAYERS_ON_PITCH) {
    throw unprocessable('INVALID_FORMAT', `Players on pitch must be 1–${MAX_PLAYERS_ON_PITCH}`);
  }
  const start = (startingIds || []).map(String);
  const subs = (substituteIds || []).map(String);
  if (start.length !== playersOnPitch) throw unprocessable('INVALID_LINEUP', `Starting lineup must have exactly ${playersOnPitch} players`);
  if (new Set(start).size !== start.length) throw unprocessable('INVALID_LINEUP', 'Starting lineup has duplicate players');
  if (new Set(subs).size !== subs.length) throw unprocessable('INVALID_LINEUP', 'Substitutes list has duplicates');
  if (subs.some((id) => start.includes(id))) throw unprocessable('INVALID_LINEUP', 'A substitute is already in the starting lineup');
  const ids = [...start, ...subs];
  const objIds = ids.map(toObjectId);
  if (objIds.some((x) => !x)) throw badRequest('INVALID_ID', 'Invalid player id');
  const docs = await db.collection('players').find({ _id: { $in: objIds } }).toArray();
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const prev = new Map(previousRoster.map((p) => [p.playerId, p]));
  const roster = ids.map((id) => {
    const d = byId.get(id);
    if (!d) throw unprocessable('UNKNOWN_PLAYER', 'Unknown player', { playerId: id });
    if (teamId && d.teamId && String(d.teamId) !== String(teamId)) throw unprocessable('PLAYER_NOT_IN_TEAM', `${d.displayName} belongs to another team`);
    if (prev.has(id)) return prev.get(id); // keep historical snapshot stable
    if (d.archivedAt) throw unprocessable('PLAYER_ARCHIVED', `${d.displayName} is archived`);
    return { playerId: id, name: d.displayName, shirtNumber: d.shirtNumber ?? null, position: d.position ?? null };
  });
  return { roster, startingLineup: start.map((playerId, i) => ({ slot: i + 1, playerId })) };
}

export { AppError, compareRecords };
