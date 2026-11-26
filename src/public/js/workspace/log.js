// Event log with filters, click-to-seek, current-row highlight and the record editor (spec §13).
import { esc, confirmDialog, errorMessage, toast } from '../common.js';
import { formatMs, parseTime } from '/domain/time.js';
import { sortTimeline, getPeriod, sortedPeriods, lineupToMap } from '/domain/timeline.js';
import { PLAYER_ROLES, ROLE_LABELS, allowedDirections } from '/domain/actions.js';

const $ = window.jQuery;
const PAGE = 250;

export class EventLog {
  constructor({ S, player, queue, matchId, onApplied, nameOf }) {
    Object.assign(this, { S, player, queue, matchId, onApplied, nameOf });
    this.page = null; // null = auto (page containing the latest rows)
    this.rows = [];
    this.currentId = null;
    this.editing = null;
    this.modal = new window.bootstrap.Modal('#edit-modal');
    this.bind();
  }

  bind() {
    $('#f-period, #f-kind, #f-action, #f-dir, #f-player, #f-onpitch, #f-zone').on('change', () => { this.page = null; this.render(); });
    $('#f-lineup').on('change', () => this.render());
    $('#log-rows').on('click', 'tr.log-row', (e) => {
      if ($(e.target).closest('button, a, input, select').length) return;
      const ms = Number($(e.currentTarget).data('ms'));
      this.player.pause();
      this.player.seekMs(ms); // review navigation never creates a tag
    });
    $('#log-rows').on('click', '.edit-rec', (e) => this.openEditor(String($(e.currentTarget).closest('tr').data('id'))));
    $('#log-pager').on('click', '[data-page]', (e) => { this.page = Number($(e.currentTarget).data('page')); this.render(); });
    $('#edit-save').on('click', () => this.save());
    $('#edit-delete').on('click', () => this.remove());
    $('#edit-body').on('click', '.add-role', () => this.addRoleRow());
    $('#edit-body').on('click', '.rm-role', (e) => $(e.currentTarget).closest('.role-row').remove());
    $('#edit-body').on('click', '[data-move]', (e) => this.move($(e.currentTarget).data('move')));
  }

  /** One pass per period: zone and lineup *before* each record (no O(n²) replays). */
  annotate() {
    const out = new Map();
    const m = this.S.match;
    for (const p of sortedPeriods(m.periods)) {
      let zone = p.initialZone;
      const lineup = lineupToMap(p.initialLineup);
      for (const r of sortTimeline(m.timeline.filter((x) => x.periodId === p.id))) {
        out.set(r.id, { zone, lineup: [...lineup.values()] });
        if (r.kind === 'zone') zone = r.zone;
        if (r.kind === 'substitution') for (const c of r.changes) lineup.set(c.slot, c.inPlayerId);
      }
    }
    return out;
  }

  refreshFilters() {
    const m = this.S.match;
    const keep = (sel, html) => { const v = $(sel).val(); $(sel).html(html); if (v !== null && $(sel).find(`option[value="${CSS.escape(v)}"]`).length) $(sel).val(v); };
    keep('#f-period', ['<option value="">All periods</option>', ...sortedPeriods(m.periods).map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)].join(''));
    const codes = [...new Map(m.timeline.filter((r) => r.actionCode && r.kind === 'event').map((r) => [r.actionCode, r.actionLabel])).entries()];
    keep('#f-action', ['<option value="">All actions</option>', ...codes.map(([c, l]) => `<option value="${esc(c)}">${esc(l)}</option>`)].join(''));
    const players = m.roster.map((p) => `<option value="${esc(p.playerId)}">${esc(p.name)}</option>`).join('');
    keep('#f-player', `<option value="">Any player involved</option>${players}`);
    keep('#f-onpitch', `<option value="">Anyone on pitch</option>${players}`);
  }

  filtered(annot) {
    const f = { period: $('#f-period').val(), kind: $('#f-kind').val(), action: $('#f-action').val(), dir: $('#f-dir').val(), player: $('#f-player').val(), onpitch: $('#f-onpitch').val(), zone: $('#f-zone').val() };
    return sortTimeline(this.S.match.timeline).filter((r) => {
      if (f.period && r.periodId !== f.period) return false;
      if (f.kind && r.kind !== f.kind) return false;
      if (f.action && r.actionCode !== f.action) return false;
      if (f.dir && r.direction !== f.dir) return false;
      if (f.player && !(r.players || []).some((p) => p.playerId === f.player) && !(r.changes || []).some((c) => c.inPlayerId === f.player || c.outPlayerId === f.player)) return false;
      const a = annot.get(r.id);
      if (f.onpitch && !a?.lineup.includes(f.onpitch)) return false;
      if (f.zone && a?.zone !== f.zone) return false;
      return true;
    });
  }

  describe(r) {
    const n = this.nameOf;
    switch (r.kind) {
      case 'event': return { label: r.actionLabel, players: (r.players || []).map((p) => `${n(p.playerId)} (${ROLE_LABELS[p.role] || p.role})`).join(', ') };
      case 'substitution': return { label: 'Substitution', players: (r.changes || []).map((c) => `${c.slot}: ${n(c.outPlayerId)} → ${n(c.inPlayerId)}`).join(', ') };
      case 'zone': return { label: `Zone → ${r.zone === 'unknown' ? 'Unknown' : r.zone}`, players: '' };
      case 'match_state': return { label: r.actionCode === 'play_restart' ? 'Play restart' : `State → ${String(r.state).replace('_', ' ')}`, players: '' };
      case 'period_end': return { label: 'End of period', players: '' };
      default: return { label: r.kind, players: '' };
    }
  }

  render() {
    if (!this.S.match) return;
    this.refreshFilters();
    const annot = this.annotate();
    const rows = this.filtered(annot);
    const pending = this.queue.items.filter((i) => i.pending).map((i) => ({ ...i.pending, sequence: Infinity, _pending: i.status }));
    const pages = Math.max(1, Math.ceil(rows.length / PAGE));
    const page = this.page === null ? pages - 1 : Math.min(this.page, pages - 1);
    const visible = rows.slice(page * PAGE, page * PAGE + PAGE);
    const showLineup = $('#f-lineup').is(':checked');
    $('.col-lineup').toggleClass('hidden', !showLineup);
    const periodName = (id) => getPeriod(this.S.match, id)?.name ?? '';
    const elapsed = (r) => { const p = getPeriod(this.S.match, r.periodId); return p ? formatMs(r.videoMs - p.startVideoMs) : ''; };
    const html = [...visible, ...(page === pages - 1 ? pending : [])].map((r) => {
      const d = r._pending ? { label: r.actionLabel || (r.kind === 'zone' ? `Zone → ${r.zone}` : r.kind === 'substitution' ? 'Substitution' : r.kind === 'period_end' ? 'End of period' : `State → ${r.state}`), players: '' } : this.describe(r);
      const a = annot.get(r.id);
      const dir = r.direction && r.direction !== 'none' ? `<span class="badge badge-dir-${esc(r.direction)}">${r.direction === 'unknown' ? '?' : esc(r.direction)}</span>` : '';
      const stop = r.matchStateEffect ? ' <i class="bi bi-stop-circle text-danger" title="Stops match state"></i>' : '';
      return `<tr class="log-row kind-${esc(r.kind)} ${r._pending ? (r._pending === 'failed' ? 'failed pending' : 'pending') : ''}" data-id="${esc(r.id)}" data-ms="${r.videoMs}">
        <td class="font-monospace">${formatMs(r.videoMs)}</td>
        <td class="font-monospace">${elapsed(r)}</td>
        <td>${esc(periodName(r.periodId))}</td>
        <td>${esc(d.label)}${stop}${r._pending ? ` <span class="badge text-bg-${r._pending === 'failed' ? 'danger' : 'warning'}">${r._pending === 'failed' ? 'unsaved' : 'saving'}</span>` : ''}</td>
        <td>${dir}</td>
        <td>${esc(d.players)}</td>
        <td class="text-truncate">${esc(r.notes || '')}</td>
        <td>${a ? `<span class="badge badge-zone-${esc(a.zone)}">${a.zone === 'unknown' ? '?' : esc(a.zone)}</span>` : ''}</td>
        <td class="col-lineup small ${showLineup ? '' : 'hidden'}">${a ? esc(a.lineup.map((id) => this.nameOf(id)).join(', ')) : ''}</td>
        <td class="text-end">${r._pending ? '' : '<button class="btn btn-sm btn-link text-light p-0 edit-rec" type="button" aria-label="Edit"><i class="bi bi-pencil-square"></i></button>'}</td>
      </tr>`;
    }).join('');
    $("#log-rows").html(html || '<tr><td colspan="10" class="text-center text-muted py-3">No records yet. Start the first period, then tag with the keyboard.</td></tr>');
    $('#log-count').text(`${rows.length} of ${this.S.match.timeline.length} records`);
    $('#log-pager').html(pages > 1 ? Array.from({ length: pages }, (_, i) => `<button type="button" class="btn btn-sm ${i === page ? 'btn-light' : 'btn-outline-light'}" data-page="${i}">${i + 1}</button>`).join('') : '');
    this.currentId = null;
    this.highlight(this.player.currentMs);
  }

  /** Highlight the latest record at or before the current frame (review aid). */
  highlight(ms) {
    let best = null;
    $('#log-rows tr.log-row').each((_, el) => {
      const t = Number(el.dataset.ms);
      if (t <= ms && !el.classList.contains('pending')) best = el;
    });
    const id = best?.dataset.id ?? null;
    if (id === this.currentId) return;
    this.currentId = id;
    $('#log-rows tr.current').removeClass('current');
    if (best) best.classList.add('current');
  }

  // ---- Editor ------------------------------------------------------------------------------
  roleRow(p = {}) {
    const players = this.S.match.roster.map((x) => `<option value="${esc(x.playerId)}" ${x.playerId === p.playerId ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
    const roles = PLAYER_ROLES.map((r) => `<option value="${r}" ${r === p.role ? 'selected' : ''}>${ROLE_LABELS[r]}</option>`).join('');
    return `<div class="input-group input-group-sm mb-1 role-row"><select class="form-select er-player" aria-label="Player">${players}</select><select class="form-select er-role" aria-label="Role">${roles}</select><button class="btn btn-outline-danger rm-role" type="button" aria-label="Remove"><i class="bi bi-x"></i></button></div>`;
  }

  addRoleRow() {
    $('#er-roles').append(this.roleRow({ role: 'involved_unspecified' }));
  }

  openEditor(id) {
    const r = this.S.match.timeline.find((x) => x.id === id);
    if (!r) return;
    this.editing = r;
    const period = getPeriod(this.S.match, r.periodId);
    const peers = this.S.match.timeline.filter((x) => x.videoMs === r.videoMs && x.periodId === r.periodId && x.kind !== 'period_end' && x.id !== r.id);
    let html = `
      <div class="row g-2 mb-2">
        <div class="col-md-4"><label class="form-label small" for="er-time">Video time (stored)</label><input class="form-control font-monospace" id="er-time" value="${formatMs(r.videoMs, { millis: true })}"></div>
        <div class="col-md-8 small text-muted pt-md-4">${r.timestampMode === 'corrected' ? `Raw ${formatMs(r.rawVideoMs, { millis: true })} − applied correction ${r.rawVideoMs - r.videoMs} ms (configured ${r.correctionMs} ms)` : 'Exact timestamp (no correction)'} · ${esc(period?.name || '')} · elapsed ${formatMs(r.videoMs - (period?.startVideoMs || 0))} · seq ${r.sequence}. Changing the time stores it as an exact timestamp.</div>
      </div>`;
    if (peers.length && r.kind !== 'period_end') {
      html += `<div class="mb-2 small">Same-time order: <button type="button" class="btn btn-sm btn-outline-light" data-move="earlier">Move earlier</button> <button type="button" class="btn btn-sm btn-outline-light" data-move="later">Move later</button> <span class="text-muted">(e.g. a substitution before/after a goal at the same time)</span></div>`;
    }
    if (r.kind === 'event') {
      const action = this.S.byCode.get(r.actionCode);
      const dirs = action ? allowedDirections(action) : ['F', 'A', 'unknown', 'none'];
      const eventActions = this.S.actions.filter((a) => ['event', 'note'].includes(a.commandType) && !a.archivedAt);
      const shots = this.S.match.timeline.filter((x) => x.kind === 'event' && x.periodId === r.periodId && /^shot_/.test(x.actionCode) && x.videoMs <= r.videoMs && x.direction === r.direction);
      html += `
        <div class="row g-2 mb-2">
          <div class="col-md-5"><label class="form-label small" for="er-action">Action</label><select class="form-select" id="er-action">${eventActions.map((a) => `<option value="${esc(a.code)}" ${a.code === r.actionCode ? 'selected' : ''}>${esc(a.label)}</option>`).join('')}${eventActions.some((a) => a.code === r.actionCode) ? '' : `<option value="${esc(r.actionCode)}" selected>${esc(r.actionLabel)} (archived)</option>`}</select></div>
          <div class="col-md-3"><label class="form-label small" for="er-dir">Direction</label><select class="form-select" id="er-dir">${['F', 'A', 'unknown', 'none'].filter((d) => dirs.includes(d) || d === r.direction).map((d) => `<option value="${d}" ${d === r.direction ? 'selected' : ''}>${d === 'unknown' ? 'Unknown' : d === 'none' ? 'None' : d}</option>`).join('')}</select></div>
          <div class="col-md-4"><label class="form-label small" for="er-effect">Match state effect</label><select class="form-select" id="er-effect"><option value="">None (play continues/advantage)</option>${['stopped', 'in_play', 'unknown'].map((s) => `<option value="${s}" ${s === r.matchStateEffect ? 'selected' : ''}>${s.replace('_', ' ')}</option>`).join('')}</select></div>
        </div>
        <label class="form-label small">Player involvement (explicit roles — never inferred from being on the pitch)</label>
        <div id="er-roles">${(r.players || []).map((p) => this.roleRow(p)).join('')}</div>
        <button type="button" class="btn btn-sm btn-outline-light add-role mb-2"><i class="bi bi-plus"></i> Add player</button>
        ${r.actionCode === 'goal' ? `<div class="mb-2"><label class="form-label small" for="er-related">Linked shot (counts the attempt once)</label><select class="form-select form-select-sm" id="er-related"><option value="">— none —</option>${shots.map((s) => `<option value="${esc(s.id)}" ${s.id === r.relatedEventId ? 'selected' : ''}>${formatMs(s.videoMs)} ${esc(s.actionLabel)}</option>`).join('')}</select></div>` : ''}`;
    } else if (r.kind === 'substitution') {
      const n = this.nameOf;
      const opts = (sel) => this.S.match.roster.map((p) => `<option value="${esc(p.playerId)}" ${p.playerId === sel ? 'selected' : ''}>${esc(n(p.playerId))}</option>`).join('');
      html += `<label class="form-label small">Changes (slot: out → in)</label>${r.changes.map((c) => `<div class="input-group input-group-sm mb-1 er-change" data-slot="${c.slot}"><span class="input-group-text">Slot ${c.slot}</span><select class="form-select er-out" aria-label="Out">${opts(c.outPlayerId)}</select><span class="input-group-text">→</span><select class="form-select er-in" aria-label="In">${opts(c.inPlayerId)}</select></div>`).join('')}`;
    } else if (r.kind === 'zone') {
      html += `<label class="form-label small" for="er-zone">Zone</label><select class="form-select mb-2" id="er-zone">${['A', 'B', 'unknown'].map((z) => `<option value="${z}" ${z === r.zone ? 'selected' : ''}>${z === 'unknown' ? 'Unknown' : `Zone ${z}`}</option>`).join('')}</select>`;
    } else if (r.kind === 'match_state') {
      html += `<label class="form-label small" for="er-state">State</label><select class="form-select mb-2" id="er-state">${['in_play', 'stopped', 'unknown'].map((s) => `<option value="${s}" ${s === r.state ? 'selected' : ''}>${s.replace('_', ' ')}</option>`).join('')}</select>`;
    } else if (r.kind === 'period_end') {
      html += '<div class="alert alert-warning py-1 small">Changing the end time or deleting this marker reopens/moves the period boundary (confirmation required). Later records must still fit inside the period.</div>';
    }
    html += `<label class="form-label small mt-2" for="er-notes">Notes</label><textarea class="form-control" id="er-notes" rows="3" maxlength="4000">${esc(r.notes || '')}</textarea>`;
    $('#edit-title').text(`Edit — ${this.describe(r).label} at ${formatMs(r.videoMs)}`);
    $('#edit-body').html(html);
    $('#edit-error').text('');
    this.modal.show();
  }

  async run(item) {
    try {
      await item.done;
      if (this.modal._isTransitioning) this.modal._element.addEventListener('shown.bs.modal', () => this.modal.hide(), { once: true });
      else this.modal.hide();
      return true;
    } catch (e) {
      this.queue.discard(item.id); // keep the dialog input; the server rejected it
      $('#edit-error').text(errorMessage(e));
      return false;
    }
  }

  async save() {
    const r = this.editing;
    const body = {};
    const t = parseTime($('#er-time').val());
    if (t === null) return $('#edit-error').text('Invalid time (mm:ss.mmm)');
    if (t !== r.videoMs) {
      body.videoMs = t;
      if (r.kind === 'period_end') {
        if (!(await confirmDialog({ title: 'Move period end?', body: 'The period boundary moves; every record must remain inside the period.', confirmLabel: 'Move end' }))) return undefined;
        body.confirmBoundaryChange = true;
      }
    }
    const notes = $('#er-notes').val();
    if (notes !== (r.notes || '')) body.notes = notes;
    if (r.kind === 'event') {
      if ($('#er-action').val() !== r.actionCode) body.actionCode = $('#er-action').val();
      if ($('#er-dir').val() !== r.direction) body.direction = $('#er-dir').val();
      const effect = $('#er-effect').val() || null;
      if (effect !== (r.matchStateEffect ?? null)) body.matchStateEffect = effect;
      const players = $('#er-roles .role-row').map((_, el) => ({ playerId: $(el).find('.er-player').val(), role: $(el).find('.er-role').val() })).get();
      if (JSON.stringify(players) !== JSON.stringify(r.players || [])) body.players = players;
      if ($('#er-related').length) {
        const rel = $('#er-related').val() || null;
        if (rel !== (r.relatedEventId ?? null)) body.relatedEventId = rel;
      }
    } else if (r.kind === 'substitution') {
      const changes = $('.er-change').map((_, el) => ({ slot: Number($(el).data('slot')), outPlayerId: $(el).find('.er-out').val(), inPlayerId: $(el).find('.er-in').val() })).get();
      if (JSON.stringify(changes) !== JSON.stringify(r.changes)) body.changes = changes;
    } else if (r.kind === 'zone' && $('#er-zone').val() !== r.zone) body.zone = $('#er-zone').val();
    else if (r.kind === 'match_state' && $('#er-state').val() !== r.state) body.state = $('#er-state').val();
    if (!Object.keys(body).length) { this.modal.hide(); return undefined; }
    await this.run(this.queue.push({ method: 'PATCH', url: `/api/matches/${this.matchId}/timeline/${r.id}`, body, label: `Edit ${this.describe(r).label}` }));
    return undefined;
  }

  async move(direction) {
    const r = this.editing;
    const ok = await this.run(this.queue.push({ method: 'PATCH', url: `/api/matches/${this.matchId}/timeline/${r.id}`, body: { moveSequence: direction }, label: 'Reorder' }));
    if (ok) toast(`Moved ${direction}`, 'success', 1500);
  }

  async remove() {
    const r = this.editing;
    const isEnd = r.kind === 'period_end';
    if (!(await confirmDialog({ title: isEnd ? 'Reopen period?' : 'Delete record?', body: isEnd ? 'Deleting the end marker reopens the period.' : `${this.describe(r).label} at ${formatMs(r.videoMs)} will be deleted. Reports update immediately.`, confirmLabel: isEnd ? 'Reopen period' : 'Delete', danger: true }))) return;
    await this.run(this.queue.push({ method: 'DELETE', url: `/api/matches/${this.matchId}/timeline/${r.id}`, body: isEnd ? { confirmBoundaryChange: true } : {}, label: 'Delete', query: true }));
  }
}
