// Tagging workspace controller (spec §5, §6, §8–§10, §13).
import { api, uuid } from '../api.js';
import { initPage, esc, toast, errorMessage, param, confirmDialog, mediaStatusBadge } from '../common.js';
import { MutationQueue } from '../workspace/queue.js';
import { Player } from '../workspace/player.js';
import { EventLog } from '../workspace/log.js';
import { PLAYBACK_RATES, computeTimestamp, formatMs, parseTime } from '/domain/time.js';
import { stateAt, findPeriodAt, sortedPeriods, finalLineup, sortTimeline, getPeriod } from '/domain/timeline.js';
import { SLOT_KEY_CODES, shortcutLabel, codeFromKey, allowedDirections, defaultPlayersForTag, ROLE_LABELS, PLAYER_ROLES, defaultRoleFor, shouldAskPlayer } from '/domain/actions.js';

const $ = window.jQuery;
const matchId = param('id');
const S = {
  match: null,
  media: null,
  actions: [],
  byCode: new Map(),
  byKey: new Map(),
  kb: { zoneToggleCode: 'Backquote' },
  selectedPlayerId: null,
  mouseDir: 'F',
  exactMode: false,
  focusMode: false,
  undoStack: [],
  lastAction: null,
  lastSlotsSig: '',
};
let player;
let queue;
let log;
const modals = {};

/** Bootstrap ignores hide() while a modal is still opening; defer it until shown. */
function hideModal(m) {
  if (m._isTransitioning && !m._isShown) return;
  if (m._isTransitioning) m._element.addEventListener('shown.bs.modal', () => m.hide(), { once: true });
  else m.hide();
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
const teamName = () => S.match?.teamName || 'our team';
const nameOf = (id) => S.match.roster.find((p) => p.playerId === id)?.name ?? '?';
const isModalOpen = () => $('.modal.show').length > 0;

function isEditable(el) {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !['checkbox', 'radio', 'range', 'button'].includes(el.type);
  return el.isContentEditable;
}

/** Current tagging context from the video frame. */
function tagContext(rawMs = player.currentMs) {
  const period = findPeriodAt(S.match.periods, rawMs);
  if (!period) return { raw: rawMs, period: null, videoMs: rawMs };
  const ts = computeTimestamp({ rawVideoMs: rawMs, timestampMode: S.exactMode ? 'exact' : 'corrected', correctionMs: S.match.settings.correctionMs, periodStartMs: period.startVideoMs });
  return { raw: rawMs, period, videoMs: ts.videoMs, mode: ts.timestampMode };
}

/** Pause (if playing) and capture the raw timestamp — all tags during one pause share it. */
function captureForTag() {
  player.pause();
  return tagContext(player.currentMs);
}

function requirePeriod(ctx) {
  if (ctx.period) return true;
  toast(S.match.periods.length ? 'The current frame is outside any period (half-time or after the end). Seek into a period or start a new one.' : 'Start the first period at kick-off before tagging ("Start period here").', 'warning', 5000);
  return false;
}

function latestRecordMs() {
  const tl = S.match.timeline;
  return tl.length ? Math.max(...tl.filter((r) => r.kind !== 'period_end').map((r) => r.videoMs), -1) : -1;
}

// ---------------------------------------------------------------------------------------------
// Server responses
// ---------------------------------------------------------------------------------------------
function applyResponse(res) {
  if (!res) return;
  if (res.match) {
    const media = S.match.media;
    S.match = { ...res.match, media };
  } else {
    if (res.revision) S.match.revision = res.revision;
    if (res.deleted?.length) S.match.timeline = S.match.timeline.filter((r) => !res.deleted.includes(r.id));
    for (const r of res.upserted || []) {
      const i = S.match.timeline.findIndex((x) => x.id === r.id);
      if (i === -1) S.match.timeline.push(r);
      else S.match.timeline[i] = r;
    }
    if (res.periods) S.match.periods = res.periods;
    S.match.timeline = sortTimeline(S.match.timeline);
  }
  for (const w of res.warnings || []) toast(w.message, 'warning');
  renderAll();
}

async function reloadMatch() {
  const fresh = await api('GET', `/api/matches/${matchId}`);
  S.match = fresh;
  renderAll();
}

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------
function renderAll() {
  renderHeaderAndState(true);
  renderPeriods();
  log.render();
  renderSaveState();
}

function renderHeaderAndState(force = false) {
  if (!S.match) return;
  const cur = player.currentMs;
  const ctx = tagContext(cur);
  const st = stateAt(S.match, ctx.videoMs);
  const curSt = stateAt(S.match, cur);
  $('#h-video').text(formatMs(cur));
  $('#t-current').text(formatMs(cur));
  $('#h-period').text(curSt.period ? curSt.period.name : { not_started: 'Not started', half_time: 'Break', ended: 'Ended' }[curSt.phase] || '—');
  $('#h-period-el').text(curSt.periodElapsedMs !== null ? formatMs(curSt.periodElapsedMs) : '—');
  $('#h-match-el').text(formatMs(curSt.matchElapsedMs));
  $('#h-score').text(`${curSt.score.for}–${curSt.score.against}`);
  const dur = player.durationMs;
  if (dur && !$('#seek').data('dragging')) $('#seek').val(Math.round((cur / dur) * 1000));
  $('#h-reviewing').toggleClass('hidden', !(ctx.period && ctx.videoMs < latestRecordMs()));

  // Zone + match state at the current frame.
  const zone = curSt.zone;
  $('#ov-zone').attr('class', `badge badge-zone-${zone || 'unknown'}`).text(zone ? `Zone ${zone === 'unknown' ? '?' : zone}` : 'Zone —');
  $('.zone-btns .btn').removeClass('active').filter(`[data-zone="${zone}"]`).addClass('active');
  $('#zone-last').text(curSt.lastZoneRecord ? `Last change: ${curSt.lastZoneRecord.zone === 'unknown' ? 'Unknown' : curSt.lastZoneRecord.zone} at ${formatMs(curSt.lastZoneRecord.videoMs)}` : curSt.period ? `Initial: ${zone}` : '');
  const stateLabel = { in_play: 'In play', stopped: 'Stopped', unknown: 'State ?', not_started: 'Not started', half_time: 'Break', ended: 'Ended' }[curSt.matchState] || '—';
  $('#ov-state').attr('class', `badge ${curSt.matchState === 'in_play' ? 'text-bg-success' : curSt.matchState === 'stopped' ? 'text-bg-danger' : 'text-bg-secondary'}`).text(stateLabel);
  $('.state-btns .btn').removeClass('active').filter(`[data-state="${curSt.matchState}"]`).addClass('active');
  $('#state-last').text(curSt.lastStateRecord ? `Last change: ${formatMs(curSt.lastStateRecord.videoMs)}` : '');

  // Lineup at the tagging time (corrected), so numpad selects the right occupant.
  const sig = JSON.stringify([st.lineup.map((s) => s.playerId), S.selectedPlayerId]);
  if (force || sig !== S.lastSlotsSig) {
    S.lastSlotsSig = sig;
    if (S.selectedPlayerId && st.period && !st.lineup.some((s) => s.playerId === S.selectedPlayerId)) {
      toast(`${nameOf(S.selectedPlayerId)} is not on the pitch at this time — selection cleared.`, 'warning');
      S.selectedPlayerId = null;
    }
    $('#slots').html(st.lineup.length ? st.lineup.map((s) => `
      <button type="button" class="slot-btn ${s.playerId === S.selectedPlayerId ? 'selected' : ''}" data-player="${esc(s.playerId)}" aria-pressed="${s.playerId === S.selectedPlayerId}" title="Slot ${s.slot}">
        <span class="slot-num">${s.slot <= 9 ? s.slot : s.slot === 10 ? '/' : '*'}</span><span class="text-truncate">${esc(s.name)}</span>
      </button>`).join('') : '<div class="small text-muted">No active period at this frame.</div>');
    $('#bench').html(st.period ? (st.bench.map((p) => `<span class="badge text-bg-dark border border-secondary me-1 mb-1">${esc(p.name)}</span>`).join('') || '<span class="text-muted">—</span>') : '<span class="text-muted">—</span>');
    renderSelection();
  }
  log.highlight(cur);
}

function renderSelection() {
  const sel = S.selectedPlayerId;
  $('#selection-reminder').toggleClass('active', Boolean(sel)).html(sel
    ? `Selected: <strong>${esc(nameOf(sel))}</strong> — next tag is attributed (default role by action). <kbd>Num 0</kbd> clears.`
    : 'No player selected — tags are team-level.');
}

function renderPeriods() {
  const ps = sortedPeriods(S.match.periods);
  $('#period-chips').html(ps.map((p) => `<button type="button" class="btn btn-sm ${p.endVideoMs === null ? 'btn-success' : 'btn-outline-secondary'} period-chip" data-period="${esc(p.id)}" title="Click to edit">${esc(p.name)} ${formatMs(p.startVideoMs)}–${p.endVideoMs !== null ? formatMs(p.endVideoMs) : 'open'}</button>`).join('') || '<span class="small text-warning">none yet — start the first period at kick-off</span>');
  const open = ps.find((p) => p.endVideoMs === null);
  $('#b-end-period').prop('disabled', !open);
  $('#b-coverage').prop('disabled', !ps.length);
}

function renderSaveState() {
  const failed = queue.failed;
  const pending = queue.pendingCount;
  let html;
  if (failed.length) html = `<span class="text-danger"><i class="bi bi-exclamation-triangle-fill"></i> ${failed.length} unsaved</span>`;
  else if (pending) html = `<span class="text-warning"><span class="spinner-border spinner-border-sm"></span> Saving ${pending}…</span>`;
  else html = `<span class="text-success"><i class="bi bi-check-circle"></i> Saved${queue.lastSavedAt ? ` ${queue.lastSavedAt.toLocaleTimeString()}` : ''}</span>`;
  $('#h-save').html(html);
  if (failed.length) {
    const f = failed[0];
    $('#failed-bar').removeClass('hidden').html(`<strong>Not saved:</strong> ${esc(f.label)} — ${esc(errorMessage(f.error))}
      <button class="btn btn-sm btn-light ms-2" id="q-retry" type="button">Retry</button>
      <button class="btn btn-sm btn-outline-light ms-1" id="q-discard" data-id="${esc(f.id)}" type="button">Discard</button>`);
  } else $('#failed-bar').addClass('hidden').empty();
  if (S.lastAction) {
    const st = S.lastAction.item.status === 'failed' ? '<span class="text-danger">failed</span>' : queue.items.includes(S.lastAction.item) ? '<span class="text-warning">saving…</span>' : '<span class="text-success">saved</span>';
    $('#last-action').html(`<strong>${esc(S.lastAction.label)}</strong>${S.lastAction.player ? ` · ${esc(S.lastAction.player)}` : ''} · ${formatMs(S.lastAction.videoMs)} · ${st}`);
  }
  log.render();
}

function renderActions() {
  const visible = S.actions.filter((a) => a.enabled && !a.archivedAt);
  const ORDER = ['Shooting', 'Passing', 'Possession', 'Defending', 'Set pieces', 'Fouls', 'Match management', 'Observation'];
  const rank = (c) => (ORDER.includes(c) ? ORDER.indexOf(c) : ORDER.length);
  const cats = [...new Set(visible.map((a) => a.category))].sort((x, y) => rank(x) - rank(y) || x.localeCompare(y));
  $('#action-groups').html(cats.map((c) => `
    <h6>${esc(c)}</h6>
    <div class="action-grid">${visible.filter((a) => a.category === c).map((a) => `
      <button type="button" class="action-btn" data-code="${esc(a.code)}" title="${esc(a.help || a.label)}">
        <span class="text-truncate">${esc(a.label)}</span>${a.shortcut ? `<span class="kbd">${esc(shortcutLabel(a.shortcut))}</span>` : ''}
      </button>`).join('')}</div>`).join(''));
}

function flashAction(code) {
  const btn = $(`.action-btn[data-code="${code}"]`);
  btn.removeClass('flash');
  void btn[0]?.offsetWidth;
  btn.addClass('flash');
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------
function enqueueTag({ url, body, label, videoMs, playerName = null, pending }) {
  const item = queue.push({ url, body, label, undoable: true, pending });
  S.lastAction = { label, videoMs, player: playerName, item };
  renderSaveState();
  return item;
}

function registerAction(action, { direction = null, source = 'keyboard' } = {}) {
  if (!S.match) return;
  flashAction(action.code);
  if (action.commandType === 'substitution') return openSubstitution();
  if (action.commandType === 'period_end') return openEndPeriod();
  if (action.commandType === 'note') return openNote(direction === 'A' ? 'A' : 'none');
  if (action.commandType === 'match_state') return setMatchState('in_play', 'play_restart');

  const ctx = captureForTag();
  if (!requirePeriod(ctx)) return undefined;
  const dir = direction ?? S.mouseDir;
  if (!allowedDirections(action).includes(dir)) {
    toast(`${action.label} cannot have direction "${dir}". Allowed: ${allowedDirections(action).join(', ')}.`, 'warning');
    return undefined;
  }
  // Only attach the selected player if still on the pitch at the tagging time.
  const st = stateAt(S.match, ctx.videoMs);
  const sel = S.selectedPlayerId && st.lineup.some((s) => s.playerId === S.selectedPlayerId) ? S.selectedPlayerId : null;
  if (shouldAskPlayer(action, dir)) return openPlayerPick({ action, dir, ctx, lineup: st.lineup, preselected: sel });
  const players = defaultPlayersForTag(action, dir, sel);
  saveEvent(action, dir, ctx, players);
  if (sel && !players.length && source === 'keyboard' && dir === 'A') toast(`Opponent action — ${nameOf(sel)} not attributed (add involvement in the editor if needed).`, 'info', 2500);
  return undefined;
}

function saveEvent(action, dir, ctx, players) {
  const id = uuid();
  enqueueTag({
    url: `/api/matches/${matchId}/events`,
    body: { id, periodId: ctx.period.id, actionCode: action.code, direction: dir, players, rawVideoMs: ctx.raw, playbackRate: player.rate, timestampMode: S.exactMode ? 'exact' : 'corrected' },
    label: `${action.label}${dir !== 'none' ? ` · ${dir}` : ''}`,
    videoMs: ctx.videoMs,
    playerName: players.length ? `${nameOf(players[0].playerId)} (${ROLE_LABELS[players[0].role]})` : null,
    pending: { id, kind: 'event', periodId: ctx.period.id, videoMs: ctx.videoMs, actionLabel: action.label, direction: dir, players },
  });
}

// ---------------------------------------------------------------------------------------------
// Player chooser: the tag's timestamp is captured on the key press; the dialog only picks who did it.
// ---------------------------------------------------------------------------------------------
let pickCtx = null;
const slotKeyLabel = (slot) => (slot <= 9 ? String(slot) : slot === 10 ? 'Num /' : 'Num *');

function openPlayerPick({ action, dir, ctx, lineup, preselected }) {
  pickCtx = { action, dir, ctx, lineup, highlighted: preselected };
  $('#pick-title').text(`${action.label}${dir !== 'none' ? ` · ${dir}` : ''} — who?`);
  $('#pick-time').text(`At ${formatMs(ctx.videoMs)} · players on the pitch at this time.`);
  const role = defaultRoleFor(action, dir);
  $('#pick-role').html(PLAYER_ROLES.map((r) => `<option value="${r}" ${r === role ? 'selected' : ''}>${esc(ROLE_LABELS[r])}</option>`).join(''));
  renderPlayerPick();
  modals.pick.show();
}

function renderPlayerPick() {
  const { lineup, highlighted } = pickCtx;
  $('#pick-slots').html(lineup.map((s) => `
    <button type="button" class="slot-btn ${s.playerId === highlighted ? 'selected' : ''}" data-player="${esc(s.playerId)}" aria-pressed="${s.playerId === highlighted}">
      <span class="slot-num">${esc(slotKeyLabel(s.slot))}</span><span class="text-truncate">${esc(s.name)}</span>
    </button>`).join(''));
  $('#pick-none').toggleClass('active', !highlighted);
}

/** Save the pending tag with `playerId` (null = team-level) and close the chooser. */
function confirmPlayerPick(playerId) {
  if (!pickCtx) return;
  const { action, dir, ctx } = pickCtx;
  pickCtx = null;
  hideModal(modals.pick);
  saveEvent(action, dir, ctx, playerId ? [{ playerId, role: $('#pick-role').val() }] : []);
}

/** Digit/numpad key → lineup slot inside the chooser (0 = no player). Returns undefined if not a slot key. */
function pickSlotFromCode(code) {
  if (code === 'Digit0' || code === 'Numpad0') return 0;
  if (code in SLOT_KEY_CODES) return SLOT_KEY_CODES[code];
  const m = /^Digit([1-9])$/.exec(code);
  return m ? Number(m[1]) : undefined;
}

function setZone(zone) {
  if (!S.match) return;
  const playing = !player.paused;
  const ctx = tagContext(player.currentMs); // zone changes do not pause playback
  if (!requirePeriod(ctx)) return;
  const st = stateAt(S.match, ctx.videoMs);
  if (st.zone === zone) {
    toast(`Already Zone ${zone === 'unknown' ? 'Unknown' : zone} at ${formatMs(ctx.videoMs)}`, 'info', 1500);
    return;
  }
  const id = uuid();
  enqueueTag({
    url: `/api/matches/${matchId}/zones`,
    body: { id, periodId: ctx.period.id, zone, rawVideoMs: ctx.raw, playbackRate: player.rate, timestampMode: S.exactMode ? 'exact' : 'corrected' },
    label: `Zone ${zone === 'unknown' ? 'Unknown' : zone}${playing ? ' (live)' : ''}`,
    videoMs: ctx.videoMs,
    pending: { id, kind: 'zone', periodId: ctx.period.id, videoMs: ctx.videoMs, zone },
  });
}

function toggleZone() {
  const ctx = tagContext(player.currentMs);
  if (!requirePeriod(ctx)) return;
  const z = stateAt(S.match, ctx.videoMs).zone;
  if (z === 'A') setZone('B');
  else if (z === 'B') setZone('A');
  else modals.zone.show(); // Unknown → require an explicit choice
}

function setMatchState(state, actionCode = 'manual') {
  const ctx = captureForTag();
  if (!requirePeriod(ctx)) return;
  const id = uuid();
  enqueueTag({
    url: `/api/matches/${matchId}/match-state`,
    body: { id, periodId: ctx.period.id, state, actionCode, rawVideoMs: ctx.raw, playbackRate: player.rate, timestampMode: S.exactMode ? 'exact' : 'corrected' },
    label: actionCode === 'play_restart' ? 'Play restart' : `Match state: ${state.replace('_', ' ')}`,
    videoMs: ctx.videoMs,
    pending: { id, kind: 'match_state', periodId: ctx.period.id, videoMs: ctx.videoMs, state },
  });
}

function undo() {
  const target = S.undoStack.pop();
  if (!target) {
    toast('Nothing to undo in this session', 'info', 1500);
    return;
  }
  const item = queue.push({ url: `/api/matches/${matchId}/undo`, body: { commandId: target.commandId }, idField: 'undoCommandId', label: `Undo ${target.label}` });
  item.done.then(() => toast(`Undone: ${target.label}`, 'success', 1800)).catch((e) => {
    queue.discard(item.id);
    toast(`Cannot undo ${target.label}: ${errorMessage(e)}`, 'error', 5000);
  });
}

function selectSlot(slot) {
  const ctx = tagContext(player.currentMs);
  const st = stateAt(S.match, ctx.videoMs);
  const s = st.lineup.find((x) => x.slot === slot);
  if (!s) return;
  S.selectedPlayerId = S.selectedPlayerId === s.playerId ? null : s.playerId;
  S.lastSlotsSig = '';
  renderHeaderAndState(true);
}

// ---------------------------------------------------------------------------------------------
// Dialogs: substitution, periods, note
// ---------------------------------------------------------------------------------------------
let subCtx = null;
function openSubstitution() {
  const ctx = captureForTag();
  if (!requirePeriod(ctx)) return;
  subCtx = ctx;
  const st = stateAt(S.match, ctx.videoMs);
  $('#sub-time').text(`At ${formatMs(ctx.videoMs)} (${ctx.mode === 'exact' ? 'exact' : `raw ${formatMs(ctx.raw, { millis: true })} − ${S.match.settings.correctionMs} ms`}) · lineup and bench shown as of this time.`);
  const benchOpts = ['<option value="">— stays on —</option>', ...st.bench.map((p) => `<option value="${esc(p.playerId)}">${esc(p.name)}</option>`)].join('');
  $('#sub-rows').html(st.lineup.map((s) => `
    <div class="col-md-6"><div class="input-group input-group-sm">
      <span class="input-group-text">${s.slot}. ${esc(s.name)} <i class="bi bi-arrow-right mx-1"></i></span>
      <select class="form-select sub-in" data-slot="${s.slot}" data-out="${esc(s.playerId)}" aria-label="Incoming for slot ${s.slot}">${benchOpts}</select>
    </div></div>`).join(''));
  $('#sub-notes').val('');
  $('#sub-error').text('');
  modals.sub.show();
}

function saveSubstitution() {
  const changes = $('.sub-in').map((_, el) => ($(el).val() ? { slot: Number($(el).data('slot')), outPlayerId: String($(el).data('out')), inPlayerId: $(el).val() } : null)).get().filter(Boolean);
  if (!changes.length) return $('#sub-error').text('Choose at least one incoming player.');
  const ins = changes.map((c) => c.inPlayerId);
  if (new Set(ins).size !== ins.length) return $('#sub-error').text('The same player cannot enter two slots.');
  const id = uuid();
  enqueueTag({
    url: `/api/matches/${matchId}/substitutions`,
    body: { id, periodId: subCtx.period.id, changes, rawVideoMs: subCtx.raw, playbackRate: player.rate, timestampMode: S.exactMode ? 'exact' : 'corrected', notes: $('#sub-notes').val() },
    label: `Substitution (${changes.length})`,
    videoMs: subCtx.videoMs,
    playerName: changes.map((c) => `${nameOf(c.outPlayerId)}→${nameOf(c.inPlayerId)}`).join(', '),
    pending: { id, kind: 'substitution', periodId: subCtx.period.id, videoMs: subCtx.videoMs, changes },
  });
  hideModal(modals.sub);
  return undefined;
}

let periodEdit = null; // null = new period, else period id
function lineupEditor(lineup) {
  const n = S.match.settings.playersOnPitch;
  const opts = (sel) => S.match.roster.map((p) => `<option value="${esc(p.playerId)}" ${p.playerId === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  $('#pm-lineup').html(Array.from({ length: n }, (_, i) => {
    const sel = lineup.find((s) => s.slot === i + 1)?.playerId;
    return `<div class="col-md-4"><div class="input-group input-group-sm"><span class="input-group-text">${i + 1}</span><select class="form-select pm-slot" data-slot="${i + 1}" aria-label="Slot ${i + 1}">${opts(sel)}</select></div></div>`;
  }).join(''));
}

function openPeriod(periodId = null) {
  periodEdit = periodId;
  $('#pm-error').text('');
  $('#pm-delete').remove();
  const ps = sortedPeriods(S.match.periods);
  if (periodId) {
    const p = getPeriod(S.match, periodId);
    $('#period-title').text(`Edit ${p.name}`);
    $('#pm-name').val(p.name);
    $('#pm-start').val(formatMs(p.startVideoMs, { millis: true }));
    $('#pm-zone').val(p.initialZone);
    $('#pm-state').val(p.initialMatchState);
    $('#pm-lineup-hint').text('(changing it revalidates every later substitution)');
    lineupEditor(p.initialLineup);
    $('#period-modal .modal-footer').prepend('<button type="button" class="btn btn-outline-danger me-auto" id="pm-delete"><i class="bi bi-trash"></i> Delete period</button>');
    if (p.endVideoMs !== null) $('#pm-error').html(`Ends at ${formatMs(p.endVideoMs, { millis: true })} — edit or delete the end marker in the timeline to change it.`);
  } else {
    player.pause();
    $('#period-title').text('Start period at current frame');
    $('#pm-name').val(ps.length === 0 ? 'First half' : ps.length === 1 ? 'Second half' : `Period ${ps.length + 1}`);
    $('#pm-start').val(formatMs(player.currentMs, { millis: true }));
    $('#pm-zone').val('unknown');
    $('#pm-state').val('in_play');
    const prev = ps[ps.length - 1];
    $('#pm-lineup-hint').text(prev ? `(copied from the end of ${prev.name}; edit for half-time changes)` : '(starting lineup)');
    lineupEditor(prev ? finalLineup(S.match, prev) : S.match.startingLineup);
  }
  modals.period.show();
}

async function savePeriod() {
  const start = parseTime($('#pm-start').val());
  if (start === null) return $('#pm-error').text('Enter the start as mm:ss or hh:mm:ss(.mmm)');
  const lineup = $('.pm-slot').map((_, el) => ({ slot: Number($(el).data('slot')), playerId: $(el).val() })).get();
  if (new Set(lineup.map((s) => s.playerId)).size !== lineup.length) return $('#pm-error').text('A player is listed twice in the lineup.');
  const body = { name: $('#pm-name').val(), startVideoMs: start, initialZone: $('#pm-zone').val(), initialMatchState: $('#pm-state').val(), initialLineup: lineup };
  let item;
  if (periodEdit) {
    const p = getPeriod(S.match, periodEdit);
    if (start !== p.startVideoMs) {
      if (!(await confirmDialog({ title: 'Move period start?', body: 'Changing a period boundary revalidates the timeline; records before the new start will be rejected.', confirmLabel: 'Move start' }))) return undefined;
      body.confirmBoundaryChange = true;
    } else delete body.startVideoMs;
    item = queue.push({ method: 'PATCH', url: `/api/matches/${matchId}/periods/${periodEdit}`, body, label: `Edit ${p.name}` });
  } else {
    item = queue.push({ url: `/api/matches/${matchId}/periods`, body, label: `Start ${body.name}` });
  }
  try {
    await item.done;
    hideModal(modals.period);
  } catch (e) {
    queue.discard(item.id);
    $('#pm-error').text(errorMessage(e));
  }
  return undefined;
}

async function deletePeriod() {
  const p = getPeriod(S.match, periodEdit);
  const count = S.match.timeline.filter((r) => r.periodId === p.id).length;
  if (!(await confirmDialog({ title: `Delete ${p.name}?`, body: count ? `${count} records in this period will be deleted too.` : 'The period has no records.', confirmLabel: 'Delete period', danger: true }))) return;
  const item = queue.push({ method: 'DELETE', url: `/api/matches/${matchId}/periods/${p.id}`, body: { confirm: true }, label: `Delete ${p.name}`, query: true });
  try {
    await item.done;
    hideModal(modals.period);
  } catch (e) {
    queue.discard(item.id);
    $('#pm-error').text(errorMessage(e));
  }
}

let endPeriodId = null;
function openEndPeriod() {
  player.pause(); // period end stops playback
  const cur = player.currentMs;
  const open = sortedPeriods(S.match.periods).find((p) => p.endVideoMs === null && p.startVideoMs < cur) || sortedPeriods(S.match.periods).find((p) => p.endVideoMs === null);
  if (!open) {
    toast('No open period to end.', 'warning');
    return;
  }
  endPeriodId = open.id;
  $('#end-title').text(`End ${open.name}`);
  $('#end-text').text(`Close ${open.name} (started ${formatMs(open.startVideoMs)}). Footage after the end is excluded from this period; intervals are closed at the exact end frame.`);
  $('#end-time').val(formatMs(cur, { millis: true }));
  $('#end-error').text('');
  modals.end.show();
}

async function saveEndPeriod() {
  const t = parseTime($('#end-time').val());
  if (t === null) return $('#end-error').text('Enter the end as mm:ss(.mmm)');
  const id = uuid();
  const item = queue.push({ url: `/api/matches/${matchId}/periods/${endPeriodId}/end`, body: { id, rawVideoMs: t, timestampMode: 'exact', playbackRate: player.rate, coverageConfirmed: $('#end-coverage').is(':checked') }, label: 'End of period', undoable: true, pending: { id, kind: 'period_end', periodId: endPeriodId, videoMs: t } });
  S.lastAction = { label: 'End of period', videoMs: t, item };
  try {
    await item.done;
    hideModal(modals.end);
  } catch (e) {
    queue.discard(item.id);
    $('#end-error').text(errorMessage(e));
  }
  return undefined;
}

let noteCtx = null;
function openNote(direction = 'none') {
  const ctx = captureForTag();
  if (!requirePeriod(ctx)) return;
  noteCtx = ctx;
  $('#note-time').text(`At ${formatMs(ctx.videoMs)}`);
  $('#note-text').val('');
  $('#note-dir').val(direction);
  $('#note-player').text(S.selectedPlayerId ? `Player: ${nameOf(S.selectedPlayerId)} (involved)` : 'No player');
  modals.note.show();
}

function saveNote() {
  const text = $('#note-text').val();
  if (!text.trim()) return;
  const action = S.byCode.get('tactical_note');
  const dir = $('#note-dir').val();
  const st = stateAt(S.match, noteCtx.videoMs);
  const sel = S.selectedPlayerId && st.lineup.some((s) => s.playerId === S.selectedPlayerId) ? S.selectedPlayerId : null;
  const id = uuid();
  enqueueTag({
    url: `/api/matches/${matchId}/events`,
    body: { id, periodId: noteCtx.period.id, actionCode: 'tactical_note', direction: dir, players: defaultPlayersForTag(action, dir, sel), notes: text, rawVideoMs: noteCtx.raw, playbackRate: player.rate, timestampMode: S.exactMode ? 'exact' : 'corrected' },
    label: 'Tactical note',
    videoMs: noteCtx.videoMs,
    pending: { id, kind: 'event', periodId: noteCtx.period.id, videoMs: noteCtx.videoMs, actionLabel: 'Tactical note', direction: dir, notes: text },
  });
  hideModal(modals.note);
}

function markCoverage() {
  const cur = player.currentMs;
  const p = findPeriodAt(S.match.periods, cur) || sortedPeriods(S.match.periods).filter((x) => x.startVideoMs <= cur).pop();
  if (!p) return toast('No period at this frame.', 'warning');
  const value = p.endVideoMs !== null ? Math.min(cur, p.endVideoMs) : cur;
  queue.push({ method: 'PATCH', url: `/api/matches/${matchId}/progress`, body: { periodId: p.id, coverageEndVideoMs: value }, label: 'Coverage' }).done
    .then(() => toast(`${p.name}: reviewed up to ${formatMs(value)} (report cutoff)`, 'success'))
    .catch(() => {});
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Keyboard (spec §6): KeyboardEvent.code, Shift = A, no auto-repeat for tags, no Ctrl/Alt/Meta.
// ---------------------------------------------------------------------------------------------
function onKeyDown(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && $('#note-modal').hasClass('show')) { e.preventDefault(); saveNote(); }
    return;
  }
  const code = e.code || codeFromKey(e.key);
  // Scoped modal controls.
  if (isModalOpen()) {
    if ($('#pick-modal').hasClass('show') && pickCtx) {
      if (e.repeat) return;
      const slot = pickSlotFromCode(code);
      if (slot === 0) { e.preventDefault(); confirmPlayerPick(null); }
      else if (slot !== undefined) {
        e.preventDefault();
        const s = pickCtx.lineup.find((x) => x.slot === slot);
        if (s) confirmPlayerPick(s.playerId);
      } else if (e.key === 'Enter' && e.target.tagName !== 'BUTTON' && e.target.id !== 'pick-role') {
        e.preventDefault();
        confirmPlayerPick(pickCtx.highlighted);
      }
    } else if ($('#zone-modal').hasClass('show') && (code === 'KeyA' || code === 'KeyB')) {
      e.preventDefault();
      hideModal(modals.zone);
      setZone(code === 'KeyA' ? 'A' : 'B');
    } else if ($('#sub-modal').hasClass('show') && e.key === 'Enter' && !isEditable(e.target)) {
      e.preventDefault();
      saveSubstitution();
    } else if ($('#end-modal').hasClass('show') && e.key === 'Enter') {
      e.preventDefault();
      saveEndPeriod();
    }
    return; // Escape handled by Bootstrap
  }
  if (isEditable(e.target)) return;
  const repeat = e.repeat;
  const handled = () => e.preventDefault();

  if (S.focusMode && code === 'Escape') { setFocusMode(false); return handled(); }
  if (code === 'Space') { handled(); if (!repeat) player.toggle(); return undefined; }
  if (code === 'ArrowLeft') { handled(); player.seekBy(e.shiftKey ? -1000 : -5000); return undefined; }
  if (code === 'ArrowRight') { handled(); player.seekBy(e.shiftKey ? 1000 : 5000); return undefined; }
  if (code === 'ArrowUp') { handled(); player.stepRate(1); return undefined; }
  if (code === 'ArrowDown') { handled(); player.stepRate(-1); return undefined; }
  if (code === 'Escape') { if (S.selectedPlayerId) { S.selectedPlayerId = null; renderHeaderAndState(true); handled(); } return undefined; }
  if (code === 'Numpad0') { handled(); if (!repeat) { S.selectedPlayerId = null; renderHeaderAndState(true); } return undefined; }
  if (code in SLOT_KEY_CODES) { handled(); if (!repeat) selectSlot(SLOT_KEY_CODES[code]); return undefined; }
  const zoneKey = S.focusMode ? 'Tab' : S.kb.zoneToggleCode;
  if (code === zoneKey || (code === 'Backquote' && S.kb.zoneToggleCode === 'Backquote')) {
    handled();
    if (!repeat) { if (e.shiftKey) setZone('unknown'); else toggleZone(); }
    return undefined;
  }
  if (code === 'Backspace') { handled(); if (!repeat) undo(); return undefined; }
  const action = S.byKey.get(code);
  if (action) {
    handled();
    if (repeat) return undefined; // ignore auto-repeat for tagging
    const modes = allowedDirections(action);
    let dir = null;
    if (modes.includes('F') && modes.includes('A')) dir = e.shiftKey ? 'A' : 'F';
    else if (modes.length === 1) [dir] = modes;
    registerAction(action, { direction: dir, source: 'keyboard' });
  }
  return undefined;
}

function setFocusMode(on) {
  S.focusMode = on;
  $('#focus-mode').prop('checked', on);
  $('#focus-banner').toggleClass('hidden', !on);
  if (on) document.activeElement?.blur();
}

// ---------------------------------------------------------------------------------------------
// Progress (resume position) — never bumps the revision.
// ---------------------------------------------------------------------------------------------
let lastSavedPos = null;
function saveProgress(keepalive = false) {
  if (!S.match || !player.metadataReady) return;
  const pos = player.currentMs;
  if (pos === lastSavedPos) return;
  lastSavedPos = pos;
  api('PATCH', `/api/matches/${matchId}/progress`, { lastVideoMs: pos }, { keepalive }).catch(() => {});
}

// ---------------------------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------------------------
async function setupMedia() {
  const m = S.match.media;
  const status = $('#video-status');
  if (!m) {
    status.removeClass('hidden').html(`<p>No video linked to this match.</p><a class="btn btn-primary btn-sm" href="/match-setup.html?id=${esc(matchId)}">Add a video</a>`);
    return;
  }
  if (m.status !== 'ready') {
    status.removeClass('hidden').html(`<p>${mediaStatusBadge(m)}</p><p class="small">${esc(m.error?.message || 'The video will load automatically once it is ready.')}</p><a class="btn btn-outline-light btn-sm" href="/match-setup.html?id=${esc(matchId)}">Video settings</a>`);
    if (['queued', 'downloading', 'validating'].includes(m.status)) {
      setTimeout(async () => {
        S.match.media = await api('GET', `/api/media/${m._id}`);
        setupMedia();
      }, 1500);
    }
    return;
  }
  status.addClass('hidden');
  const t = param('t');
  const start = t !== null && /^\d+$/.test(t) ? Number(t) : S.match.lastVideoMs || 0;
  player.load(`/api/media/${m._id}/content`, start);
}

function helpHtml() {
  const rows = [['Space', 'Play / pause'], ['← / →', 'Seek −5 / +5 s'], ['Shift + ← / →', 'Seek −1 / +1 s'], ['↑ / ↓', 'Next / previous speed (0.25–2×)'], ['Num 1–9 (Num /, Num * for 10–11)', 'Select the player currently in that lineup slot'], ['Player chooser: 1–9 / Num 1–9, 0', 'Save the tag with that slot\'s player / with no player'], ['Num 0', 'Clear player'], [`${shortcutLabel(S.kb.zoneToggleCode)}`, 'Toggle Zone A ↔ B (asks when Unknown)'], [`Shift + ${shortcutLabel(S.kb.zoneToggleCode)}`, 'Zone Unknown'], ['Backspace', 'Undo your last tag (this session)'], ['Esc', 'Close dialog / clear selection / exit focus mode']];
  const acts = S.actions.filter((a) => a.shortcut && a.enabled && !a.archivedAt).map((a) => [shortcutLabel(a.shortcut), `${a.label}${allowedDirections(a).includes('A') ? ' (Shift = A)' : ''}`]);
  return `<div class="row"><div class="col-md-6"><table class="table table-sm">${[...rows, ...acts].map(([k, v]) => `<tr><td class="text-nowrap"><kbd>${esc(k)}</kbd></td><td>${esc(v)}</td></tr>`).join('')}</table></div>
  <div class="col-md-6 small">
    <p><strong>Direction.</strong> F = for ${esc(teamName())}, A = against. Shots/goals: whose attempt. Fouls, handballs, ball out: who receives the decision or restart (ball out = restart entitlement, an assumption to confirm). Technical actions (passes, ball lost, marking…): the <em>acting team</em> — a bad pass by ${esc(teamName())} is F.</p>
    <p><strong>Zones.</strong> A = ${esc(teamName())}'s half, B = opponent's half, regardless of attacking direction in the video. Zone is not possession. Mark Unknown when you skip footage.</p>
    <p><strong>Timestamps.</strong> Tags use the paused frame minus ${S.match.settings.correctionMs} ms (video time, any speed). All tags made in one pause share the same time. Use <em>Exact frame</em> after seeking precisely to an event. Period boundaries are exact.</p>
    <p><strong>Match state</strong> is independent of video play/pause: goals and ball out stop play; fouls, handballs, corners and goal kicks stop it by default (edit the tag for advantage). <kbd>A</kbd> = play restart. Corners/goal kicks record the award; the restart records the execution.</p>
    <p><strong>Players.</strong> Actions that credit a ${esc(teamName())} player open the player chooser (turn it off per action under Actions); the selected player is highlighted there, so <kbd>Enter</kbd> keeps it. The selected player is attached only to ${esc(teamName())} actions by default; opponent actions and goals against get no player unless you add explicit involvement in the editor. Being on the pitch is never treated as involvement.</p>
  </div></div>`;
}

// ---------------------------------------------------------------------------------------------
// Bootstrapping
// ---------------------------------------------------------------------------------------------
$(async () => {
  await initPage(null);
  if (!matchId) {
    window.location.href = '/';
    return;
  }
  modals.sub = new window.bootstrap.Modal('#sub-modal');
  modals.period = new window.bootstrap.Modal('#period-modal');
  modals.end = new window.bootstrap.Modal('#end-modal');
  modals.note = new window.bootstrap.Modal('#note-modal');
  modals.zone = new window.bootstrap.Modal('#zone-modal');
  modals.help = new window.bootstrap.Modal('#help-modal');
  modals.pick = new window.bootstrap.Modal('#pick-modal');

  let raf = false;
  player = new Player(document.getElementById('video'), {
    onTime: () => {
      if (raf) return;
      raf = true;
      requestAnimationFrame(() => { raf = false; renderHeaderAndState(); });
    },
    onSeeked: () => saveProgress(),
    onRate: (r) => {
      $('#rate-display, #ov-rate').text(`${r}×`);
      $('#rate-group .btn').removeClass('active').filter(`[data-rate="${r}"]`).addClass('active');
    },
    onPlayState: (playing) => {
      $('#b-play').html(playing ? '<i class="bi bi-pause-fill"></i>' : '<i class="bi bi-play-fill"></i>').attr('aria-label', playing ? 'Pause' : 'Play');
      if (!playing) saveProgress();
    },
    onError: () => $('#video-status').removeClass('hidden').html('<p class="text-danger">The video could not be played in this browser. MP4 (H.264/AAC) is required.</p>'),
  });
  $('#rate-group').html(PLAYBACK_RATES.map((r) => `<button type="button" class="btn btn-outline-light ${r === 1 ? 'active' : ''}" data-rate="${r}">${r}×</button>`).join(''));

  try {
    const [match, actions, kb] = await Promise.all([api('GET', `/api/matches/${matchId}`), api('GET', '/api/action-types'), api('GET', '/api/settings/keyboard')]);
    S.match = match;
    S.actions = actions;
    S.kb = kb;
  } catch (e) {
    $('#h-title').text(errorMessage(e));
    return;
  }
  for (const a of S.actions) {
    S.byCode.set(a.code, a);
    if (a.shortcut && a.enabled && !a.archivedAt) S.byKey.set(a.shortcut, a);
  }
  document.title = `${S.match.title} · Football Analysis`;
  $('#h-title').text(S.match.title);
  $('#h-team').text(S.match.teamName);
  $('#h-opp').text(S.match.opponent || 'Opponent');
  $('#link-report').attr('href', `/report.html?id=${matchId}`);
  $('#link-highlights').attr('href', `/highlights.html?id=${matchId}`);
  $('#link-setup').attr('href', `/match-setup.html?id=${matchId}`);
  $('#zone-key-label').text(shortcutLabel(S.kb.zoneToggleCode));
  $('#correction-label').text(`Correction: ${S.match.settings.correctionMs} ms`);
  $('.dir-toggle [data-dir=F]').text(`F · for ${S.match.teamName}`).attr('title', `For ${S.match.teamName}`);
  $('.zone-btns [data-zone=A]').attr('title', `Zone A — ${S.match.teamName}'s half`);

  queue = new MutationQueue({
    getRevision: () => S.match.revision,
    onApplied: (item, res) => {
      if (item.undoable && !res.noop) S.undoStack.push({ commandId: item.commandId, label: item.label });
      if (S.undoStack.length > 200) S.undoStack.shift();
      if (res.noop && res.result?.reason === 'ZONE_UNCHANGED') toast('Zone unchanged at that time — nothing recorded', 'info', 1500);
      applyResponse(res);
    },
    onConflict: async () => {
      await reloadMatch();
      toast('The match was changed elsewhere (another tab?). State reloaded — review and retry or discard the unsaved tag.', 'warning', 7000);
    },
    onChange: () => renderSaveState(),
  });
  log = new EventLog({ S, player, queue, matchId, onApplied: applyResponse, nameOf });
  renderActions();
  renderAll();
  setupMedia();
  modals.help._element.querySelector('#help-body').innerHTML = helpHtml();

  // ---- Controls wiring.
  document.addEventListener('keydown', onKeyDown); // native: jQuery does not copy event.repeat
  $('#b-play').on('click', () => player.toggle());
  $('#b-back5').on('click', () => player.seekBy(-5000));
  $('#b-back1').on('click', () => player.seekBy(-1000));
  $('#b-fwd1').on('click', () => player.seekBy(1000));
  $('#b-fwd5').on('click', () => player.seekBy(5000));
  $('#rate-group').on('click', '[data-rate]', function rate() { player.setRate(Number($(this).data('rate'))); });
  $('#seek').on('input', function seek() {
    $(this).data('dragging', true);
    if (player.durationMs) player.seekMs(Math.round((Number(this.value) / 1000) * player.durationMs));
  }).on('change', function done() { $(this).data('dragging', false); });
  $('#volume').on('input', function vol() { player.video.volume = Number(this.value); player.video.muted = false; });
  $('#b-mute').on('click', () => {
    player.video.muted = !player.video.muted;
    $('#b-mute').html(player.video.muted ? '<i class="bi bi-volume-mute"></i>' : '<i class="bi bi-volume-up"></i>');
  });
  $('#b-fullscreen').on('click', () => (document.fullscreenElement ? document.exitFullscreen() : document.getElementById('ws-root').requestFullscreen()));
  player.video.addEventListener('loadedmetadata', () => $('#t-duration').text(formatMs(player.durationMs)));
  $('.zone-btns').on('click', '[data-zone]', function z() { setZone($(this).data('zone')); });
  $('.state-btns').on('click', '[data-state]', function st() { setMatchState($(this).data('state')); });
  $('#exact-mode').on('change', function ex() { S.exactMode = this.checked; renderHeaderAndState(true); });
  $('#focus-mode').on('change', function fm() { setFocusMode(this.checked); });
  $('.dir-toggle').on('click', '[data-dir]', function d() {
    S.mouseDir = $(this).data('dir');
    $('.dir-toggle .btn').removeClass('active');
    $(this).addClass('active');
  });
  $('#slots').on('click', '.slot-btn', function sel() {
    const id = String($(this).data('player'));
    S.selectedPlayerId = S.selectedPlayerId === id ? null : id;
    renderHeaderAndState(true);
  });
  $('#action-groups').on('click', '.action-btn', function act() {
    registerAction(S.byCode.get($(this).data('code')), { direction: null, source: 'mouse' });
  });
  $('#b-sub').on('click', openSubstitution);
  $('#sub-save').on('click', saveSubstitution);
  $('#b-note').on('click', () => openNote('none'));
  $('#note-save').on('click', saveNote);
  $('#b-undo').on('click', undo);
  $('#b-start-period').on('click', () => openPeriod(null));
  $('#period-chips').on('click', '.period-chip', function pc() { openPeriod(String($(this).data('period'))); });
  $('#period-modal').on('click', '#pm-delete', deletePeriod);
  $('#pm-save').on('click', savePeriod);
  $('#b-end-period').on('click', openEndPeriod);
  $('#end-save').on('click', saveEndPeriod);
  $('#b-coverage').on('click', markCoverage);
  $('#zone-modal').on('click', '[data-choose-zone]', function cz() { hideModal(modals.zone); setZone($(this).data('choose-zone')); });
  $('#btn-help').on('click', () => modals.help.show());
  $('#failed-bar').on('click', '#q-retry', () => queue.retry()).on('click', '#q-discard', function disc() { queue.discard($(this).data('id')); });
  $('#sub-modal').on('shown.bs.modal', () => $('.sub-in').first().trigger('focus'));
  $('#note-modal').on('shown.bs.modal', () => $('#note-text').trigger('focus'));
  $('#end-modal').on('shown.bs.modal', () => $('#end-save').trigger('focus'));
  $('#zone-modal').on('shown.bs.modal', () => $('#zone-modal [data-choose-zone=A]').trigger('focus'));
  $('#pick-slots').on('click', '.slot-btn', function pick() { confirmPlayerPick(String($(this).data('player'))); });
  $('#pick-none').on('click', () => confirmPlayerPick(null));
  $('#pick-modal').on('hidden.bs.modal', () => {
    if (pickCtx) { pickCtx = null; toast('Tag cancelled — nothing recorded', 'info', 1500); }
  });
  setInterval(() => { if (!player.paused) saveProgress(); }, 10000);
  window.addEventListener('pagehide', () => saveProgress(true));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveProgress(true); });

  // Test/automation hook (read-only snapshot) — no mutation entry points are exposed.
  window.__faWorkspace = { state: () => ({ revision: S.match.revision, timeline: S.match.timeline, periods: S.match.periods, selectedPlayerId: S.selectedPlayerId, queue: queue.items.length, rate: player.rate }) };
});
