// Exports (spec §15): ZIP of UTF-8 CSVs, single events CSV, XLSX workbook and versioned JSON backup.
// All formats share the same table builder so timestamps, roles and intervals are consistent.
import ExcelJS from 'exceljs';
import { zipSync, strToU8 } from 'fflate';
import { computeAnalytics } from '../domain/analytics.js';
import { stateAt, sortTimeline, getPeriod } from '../domain/timeline.js';
import { formatMs } from '../domain/time.js';
import { escapeFormula, toCsv } from '../lib/spreadsheet.js';
import { canonicalShareUrl } from './media/driveUrl.js';

export const BACKUP_FORMAT = 'football-analysis-backup';
export const BACKUP_VERSION = 1;

const t = (ms) => (ms === null || ms === undefined ? '' : formatMs(ms, { millis: true }));
const round = (v, d = 3) => (v === null || v === undefined ? null : Math.round(v * 10 ** d) / 10 ** d);

/** Build every export table. Column `text: true` marks user-entered text (formula-escaped). */
export function buildTables(match, { mediaDurationMs = null, cutoffMs = null, media = null, includeMediaSource = false } = {}) {
  const a = computeAnalytics(match, { cutoffMs, mediaDurationMs, precedingWindowMs: match.settings?.precedingWindowMs ?? 15000 });
  const nameOf = (id) => (match.roster || []).find((p) => p.playerId === id)?.name ?? id;
  const periodName = (id) => getPeriod(match, id)?.name ?? id;
  const timeline = sortTimeline(match.timeline || []);
  const elapsed = (r) => {
    const p = getPeriod(match, r.periodId);
    return p ? r.videoMs - p.startVideoMs : null;
  };

  const eventRows = timeline
    .filter((r) => r.kind !== 'substitution')
    .map((r) => {
      const s = stateAt(match, r.videoMs, { sequence: r.sequence, inclusive: false });
      return {
        recordId: r.id,
        sequence: r.sequence,
        kind: r.kind,
        periodId: r.periodId,
        period: periodName(r.periodId),
        videoMs: r.videoMs,
        videoTime: t(r.videoMs),
        rawVideoMs: r.rawVideoMs,
        correctionMs: r.correctionMs,
        timestampMode: r.timestampMode,
        playbackRate: r.playbackRate,
        periodElapsedMs: elapsed(r),
        periodElapsed: t(elapsed(r)),
        actionCode: r.actionCode || (r.kind === 'zone' ? 'zone_change' : ''),
        actionLabel: r.actionLabel || (r.kind === 'zone' ? `Zone ${r.zone}` : r.kind === 'match_state' ? `Match state: ${r.state}` : r.kind === 'period_end' ? 'End of period' : ''),
        direction: r.direction || '',
        players: (r.players || []).map((p) => `${nameOf(p.playerId)} (${p.role})`).join('; '),
        playerIds: (r.players || []).map((p) => `${p.playerId}:${p.role}`).join(';'),
        zone: r.kind === 'zone' ? r.zone : '',
        zoneAtEvent: s.zone ?? '',
        state: r.kind === 'match_state' ? r.state : '',
        matchStateEffect: r.matchStateEffect || '',
        relatedEventId: r.relatedEventId || '',
        lineupAtEvent: s.lineup.map((x) => `${x.slot}:${x.name}`).join('; '),
        notes: r.notes || '',
      };
    });

  const subRows = [];
  for (const r of timeline.filter((x) => x.kind === 'substitution')) {
    for (const ch of r.changes) {
      subRows.push({
        recordId: r.id, sequence: r.sequence, periodId: r.periodId, period: periodName(r.periodId), videoMs: r.videoMs, videoTime: t(r.videoMs),
        rawVideoMs: r.rawVideoMs, correctionMs: r.correctionMs, periodElapsedMs: elapsed(r), periodElapsed: t(elapsed(r)), slot: ch.slot,
        outPlayerId: ch.outPlayerId, outPlayer: nameOf(ch.outPlayerId), inPlayerId: ch.inPlayerId, inPlayer: nameOf(ch.inPlayerId), notes: r.notes || '',
      });
    }
  }

  const zoneRows = a.zoneIntervals.map((z) => ({ periodId: z.periodId, period: periodName(z.periodId), zone: z.zone, startMs: z.startMs, endMs: z.endMs, start: t(z.startMs), end: t(z.endMs), durationMs: z.endMs - z.startMs }));
  const stateRows = a.matchStateIntervals.map((z) => ({ periodId: z.periodId, period: periodName(z.periodId), state: z.state, startMs: z.startMs, endMs: z.endMs, start: t(z.startMs), end: t(z.endMs), durationMs: z.endMs - z.startMs }));
  const exposureRows = a.players.map((p) => ({
    playerId: p.playerId, player: p.name, msOn: p.msOn, minutesOn: t(p.msOn), msOff: p.msOff, minutesOff: t(p.msOff), stints: p.stints,
    goalsForOn: p.goalsForOn, goalsAgainstOn: p.goalsAgainstOn, goalsAgainstOff: p.goalsAgainstOff, goalDifferenceOn: p.goalDifferenceOn,
    gaPer10On: round(p.gaPer10On), gaPer10Off: round(p.gaPer10Off), onOffDifference: round(p.onOffDifference),
    directInvolvementGA: p.directInvolvementGA, indirectInvolvementGA: p.indirectInvolvementGA,
  }));
  const goalRows = a.goalsConceded.map((g) => ({
    eventId: g.eventId, periodId: g.periodId, period: g.periodName, videoMs: g.videoMs, videoTime: t(g.videoMs), periodElapsedMs: g.periodElapsedMs, periodElapsed: t(g.periodElapsedMs),
    scoreAfter: `${g.scoreAfter.for}-${g.scoreAfter.against}`, lineup: g.lineup.map((s) => `${s.slot}:${s.name}`).join('; '), lineupIds: g.lineup.map((s) => s.playerId).join(';'),
    zone: g.zone, involvement: g.involvement.map((i) => `${i.name} (${i.role})`).join('; '), notes: g.notes,
    precedingEvents: g.preceding.map((p) => `${t(p.videoMs)} ${p.actionLabel} ${p.direction}`).join('; '),
  }));
  const metaRows = [
    ['Application', 'Football Analysis'],
    ['Export format version', BACKUP_VERSION],
    ['Match ID', String(match._id)],
    ['Title', match.title],
    ['Team', match.teamName || ''],
    ['Opponent', match.opponent || ''],
    ['Date', match.date || ''],
    ['Players on pitch', match.settings?.playersOnPitch],
    ['Timestamp correction (ms)', match.settings?.correctionMs],
    ['Revision', match.revision],
    ['Score', `${a.score.for}-${a.score.against}`],
    ['Report provisional', a.provisional ? 'yes' : 'no'],
    ['Covered duration', t(a.coveredMs)],
    ...a.periods.map((p) => [`Period ${p.name}`, `start ${t(p.startVideoMs)}, end ${t(p.endVideoMs)}, report cutoff ${t(p.cutoffMs)}${p.provisional ? ' (provisional)' : ''}`]),
    ['Direction convention', `F = for ${match.teamName || 'the team'}, A = against. Technical actions: acting team. Fouls/handballs/ball out: who receives the decision/restart.`],
    ['Zones', `A = ${match.teamName || 'team'} half, B = opponent half, unknown = not observed. Not possession.`],
    ['Exported at', new Date().toISOString()],
  ];
  if (includeMediaSource && media?.sourceType === 'drive') metaRows.push(['Media source', canonicalShareUrl({ fileId: media.drive.fileId, resourceKey: media.drive.resourceKey }, { includeResourceKey: false })]);
  else if (includeMediaSource && media?.originalName) metaRows.push(['Media source', media.originalName]);
  for (const [k, v] of a.definitions) metaRows.push([`Definition: ${k}`, v]);
  const metadata = metaRows.map(([key, value]) => ({ key, value }));

  const C = (key, header, text = false) => ({ key, header, text });
  return {
    analytics: a,
    sheets: [
      { name: 'Events', file: 'events.csv', columns: [C('recordId', 'Record ID'), C('sequence', 'Sequence'), C('kind', 'Kind'), C('periodId', 'Period ID'), C('period', 'Period', true), C('videoMs', 'Video ms'), C('videoTime', 'Video time'), C('rawVideoMs', 'Raw video ms'), C('correctionMs', 'Correction ms'), C('timestampMode', 'Timestamp mode'), C('playbackRate', 'Playback rate'), C('periodElapsedMs', 'Period elapsed ms'), C('periodElapsed', 'Period elapsed'), C('actionCode', 'Action code'), C('actionLabel', 'Action', true), C('direction', 'Direction'), C('players', 'Players (role)', true), C('playerIds', 'Player IDs:role'), C('zone', 'Zone set'), C('zoneAtEvent', 'Zone at event'), C('state', 'State set'), C('matchStateEffect', 'Match state effect'), C('relatedEventId', 'Related event ID'), C('lineupAtEvent', 'Lineup at event', true), C('notes', 'Notes', true)], rows: eventRows },
      { name: 'Substitutions', file: 'substitutions.csv', columns: [C('recordId', 'Record ID'), C('sequence', 'Sequence'), C('periodId', 'Period ID'), C('period', 'Period', true), C('videoMs', 'Video ms'), C('videoTime', 'Video time'), C('rawVideoMs', 'Raw video ms'), C('correctionMs', 'Correction ms'), C('periodElapsedMs', 'Period elapsed ms'), C('periodElapsed', 'Period elapsed'), C('slot', 'Slot'), C('outPlayerId', 'Out player ID'), C('outPlayer', 'Out', true), C('inPlayerId', 'In player ID'), C('inPlayer', 'In', true), C('notes', 'Notes', true)], rows: subRows },
      { name: 'Zone Intervals', file: 'zone_intervals.csv', columns: [C('periodId', 'Period ID'), C('period', 'Period', true), C('zone', 'Zone'), C('startMs', 'Start ms'), C('endMs', 'End ms'), C('start', 'Start'), C('end', 'End'), C('durationMs', 'Duration ms')], rows: zoneRows },
      { name: 'Match State Intervals', file: 'match_state_intervals.csv', columns: [C('periodId', 'Period ID'), C('period', 'Period', true), C('state', 'State'), C('startMs', 'Start ms'), C('endMs', 'End ms'), C('start', 'Start'), C('end', 'End'), C('durationMs', 'Duration ms')], rows: stateRows },
      { name: 'Player Exposure', file: 'player_exposure.csv', columns: [C('playerId', 'Player ID'), C('player', 'Player', true), C('msOn', 'Ms on'), C('minutesOn', 'Time on'), C('msOff', 'Ms off'), C('minutesOff', 'Time off'), C('stints', 'Stints'), C('goalsForOn', 'GF on'), C('goalsAgainstOn', 'GA on'), C('goalsAgainstOff', 'GA off'), C('goalDifferenceOn', 'GD on'), C('gaPer10On', 'GA/10 on'), C('gaPer10Off', 'GA/10 off'), C('onOffDifference', 'On-off diff'), C('directInvolvementGA', 'Direct involvement (GA)'), C('indirectInvolvementGA', 'Indirect involvement (GA)')], rows: exposureRows },
      { name: 'Goals Conceded', file: 'goals_conceded.csv', columns: [C('eventId', 'Event ID'), C('periodId', 'Period ID'), C('period', 'Period', true), C('videoMs', 'Video ms'), C('videoTime', 'Video time'), C('periodElapsedMs', 'Period elapsed ms'), C('periodElapsed', 'Period elapsed'), C('scoreAfter', 'Score after'), C('lineup', 'Lineup at goal', true), C('lineupIds', 'Lineup IDs'), C('zone', 'Zone'), C('involvement', 'Explicit involvement', true), C('notes', 'Notes', true), C('precedingEvents', 'Preceding events (15 s)', true)], rows: goalRows },
      { name: 'Match Metadata', file: 'match_metadata.csv', columns: [C('key', 'Key'), C('value', 'Value', true)], rows: metadata },
    ],
  };
}

export function safeFileBase(match) {
  const base = `${match.title || 'match'}${match.date ? `-${match.date}` : ''}`.normalize('NFKD').replace(/[^\w.-]+/g, '_').replace(/_+/g, '_').slice(0, 80);
  return base || 'match';
}

export function exportCsvZip(tables) {
  const files = {};
  for (const s of tables.sheets) files[s.file] = strToU8(toCsv(s.columns, s.rows));
  return Buffer.from(zipSync(files, { level: 6 }));
}

export function exportEventsCsv(tables) {
  const s = tables.sheets.find((x) => x.name === 'Events');
  return Buffer.from(toCsv(s.columns, s.rows), 'utf8');
}

export async function exportXlsx(tables) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Football Analysis';
  wb.created = new Date();
  for (const s of tables.sheets) {
    const ws = wb.addWorksheet(s.name);
    ws.columns = s.columns.map((c) => ({ header: c.header, key: c.key, width: Math.min(60, Math.max(10, c.header.length + 2)) }));
    for (const row of s.rows) {
      const out = {};
      for (const c of s.columns) {
        const v = row[c.key];
        // Strings are always stored as text cells (never formulas); user text is additionally escaped.
        out[c.key] = c.text ? escapeFormula(v ?? '') : v ?? null;
      }
      ws.addRow(out);
    }
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Versioned JSON backup: enough to reconstruct tags, lineup and territory. No media bytes or cookies. */
export function exportJson(match, { media = null, includeMediaSource = false, tables = null } = {}) {
  const { commandLog, ...m } = match;
  const out = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    schemaVersion: match.schemaVersion ?? 1,
    exportedAt: new Date().toISOString(),
    match: {
      ...m,
      _id: String(match._id),
      teamId: match.teamId ? String(match.teamId) : null,
      mediaId: match.mediaId ? String(match.mediaId) : null,
      timeline: sortTimeline(match.timeline || []),
    },
    media: media
      ? {
          sourceType: media.sourceType,
          durationMs: media.durationMs ?? null,
          sizeBytes: media.sizeBytes ?? null,
          originalName: media.originalName ?? null,
          ...(includeMediaSource && media.sourceType === 'drive' ? { driveFileId: media.drive.fileId, sourceUrl: canonicalShareUrl(media.drive) } : {}),
        }
      : null,
    reports: tables ? { analytics: tables.analytics } : undefined,
  };
  return Buffer.from(JSON.stringify(out, null, 2), 'utf8');
}
