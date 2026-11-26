import { api, uploadFile } from '../api.js';
import { initPage, esc, toast, errorMessage, param, fmtBytes, mediaStatusBadge, confirmDialog } from '../common.js';

const $ = window.jQuery;
const matchId = param('id');
let match = null;
let players = [];
let mediaId = null;
let pollTimer = null;

function size() {
  return Math.max(1, Math.min(11, Number($('#players-on-pitch').val()) || 6));
}

function renderLineup() {
  const n = size();
  const prev = $('#lineup-slots select').map((_, el) => $(el).val()).get();
  const opts = (sel) => ['<option value="">— select —</option>', ...players.map((p) => `<option value="${esc(p._id)}" ${p._id === sel ? 'selected' : ''}>${p.shirtNumber !== null && p.shirtNumber !== undefined ? `#${p.shirtNumber} ` : ''}${esc(p.displayName)}</option>`)].join('');
  $('#lineup-slots').html(Array.from({ length: n }, (_, i) => `
    <div class="col-sm-6"><div class="input-group input-group-sm"><span class="input-group-text">Slot ${i + 1}</span>
      <select class="form-select slot-select" data-slot="${i + 1}" aria-label="Slot ${i + 1}">${opts(prev[i])}</select></div></div>`).join(''));
  renderSubs();
}

function renderSubs() {
  const starters = new Set($('#lineup-slots select').map((_, el) => $(el).val()).get().filter(Boolean));
  const checked = new Set($('#subs-list input:checked').map((_, el) => el.value).get());
  const avail = players.filter((p) => !starters.has(p._id));
  $('#subs-list').html(avail.map((p) => `
    <input type="checkbox" class="btn-check sub-check" id="sub-${esc(p._id)}" value="${esc(p._id)}" autocomplete="off" ${checked.has(p._id) ? 'checked' : ''}>
    <label class="btn btn-sm btn-outline-secondary" for="sub-${esc(p._id)}">${p.shirtNumber !== null && p.shirtNumber !== undefined ? `#${p.shirtNumber} ` : ''}${esc(p.displayName)}</label>`).join('') || '<span class="text-muted small">All players are in the starting lineup.</span>');
}

async function loadPlayers() {
  const teamId = $('#team').val();
  players = teamId ? await api('GET', `/api/players?teamId=${teamId}`) : [];
  if (match) {
    // Keep historical roster players selectable even if archived.
    for (const r of match.roster) if (!players.some((p) => p._id === r.playerId)) players.push({ _id: r.playerId, displayName: r.name, shirtNumber: r.shirtNumber });
  }
  $('#no-players-hint').html(players.length ? '' : 'This team has no players yet — <a href="/teams.html">add players</a> first.');
  renderLineup();
}

function showMedia(m) {
  mediaId = m?._id || null;
  $('#media-status').html(mediaStatusBadge(m));
  $('#media-progress').toggleClass('hidden', !m);
  if (!m) return;
  const active = ['queued', 'downloading', 'validating'].includes(m.status);
  const label = { queued: 'Queued…', downloading: m.sourceType === 'upload' ? 'Receiving upload…' : 'Downloading from Google Drive…', validating: 'Validating video…', ready: `Ready — ${m.codecs?.video || 'video'} ${m.codecs?.width ? `${m.codecs.width}×${m.codecs.height}` : ''}${m.durationMs ? `, ${Math.round(m.durationMs / 60000)} min` : ''}`, failed: 'Import failed', canceled: 'Import canceled', removed: 'Cached file removed (tags are kept)' }[m.status];
  $('#media-progress-label').text(`${label || m.status}${m.originalName ? ` · ${m.originalName}` : ''}`);
  $('#media-progress-bytes').text(m.status === 'ready' ? fmtBytes(m.sizeBytes) : `${fmtBytes(m.bytesReceived)}${m.totalBytes ? ` / ${fmtBytes(m.totalBytes)}` : ''}`);
  const pct = m.status === 'ready' ? 100 : m.progress !== null ? Math.round(m.progress * 100) : active ? 100 : 0;
  $('#media-progress-bar').css('width', `${pct}%`).toggleClass('progress-bar-striped progress-bar-animated', active && m.progress === null)
    .toggleClass('bg-danger', m.status === 'failed').toggleClass('bg-success', m.status === 'ready').attr('aria-valuenow', pct);
  $('#media-cancel').toggleClass('hidden', !active);
  $('#media-retry').toggleClass('hidden', !m.retryable || active || m.status === 'ready');
  $('#media-remove').toggleClass('hidden', m.status !== 'ready');
  $('#media-error').toggleClass('hidden', !m.error || m.status === 'ready').text(m.error ? `${m.error.message}${m.status === 'failed' ? ' You can also upload the file locally instead.' : ''}` : '');
  clearTimeout(pollTimer);
  if (active) pollTimer = setTimeout(async () => showMedia(await api('GET', `/api/media/${mediaId}`)), 1000);
}

async function loadCached() {
  const list = await api('GET', '/api/media');
  $('#cached-media').html(['<option value="">— choose a cached video —</option>', ...list.filter((m) => m.status === 'ready').map((m) => `<option value="${esc(m._id)}">${esc(m.originalName || m.driveFileId || m._id)} · ${fmtBytes(m.sizeBytes)}</option>`)].join(''));
}

$(async () => {
  await initPage('matches');
  const teams = await api('GET', '/api/teams');
  $('#team').html(teams.map((t) => `<option value="${esc(t._id)}">${esc(t.name)}</option>`).join('') || '<option value="">Create a team first</option>');
  if (matchId) {
    match = await api('GET', `/api/matches/${matchId}`);
    $('#page-title').text('Edit match setup');
    $('#title').val(match.title);
    $('#opponent').val(match.opponent);
    $('#date').val(match.date || '');
    $('#notes').val(match.notes);
    $('#correction').val(match.settings.correctionMs);
    if (!teams.some((t) => t._id === match.teamId)) $('#team').append(`<option value="${esc(match.teamId)}">${esc(match.teamName)}</option>`);
    $('#team').val(match.teamId).prop('disabled', true);
    $('#players-on-pitch').val(match.settings.playersOnPitch).prop('disabled', true);
    $('#format').val(String(match.settings.playersOnPitch)).prop('disabled', true);
    if ($('#format').val() === null) $('#format').val('custom');
    await loadPlayers();
    match.startingLineup.forEach((s) => $(`#lineup-slots select[data-slot=${s.slot}]`).val(s.playerId));
    renderSubs();
    const starters = new Set(match.startingLineup.map((s) => s.playerId));
    match.roster.filter((r) => !starters.has(r.playerId)).forEach((r) => $(`#sub-${r.playerId}`).prop('checked', true));
    showMedia(match.media);
    if (match.periods.length) $('#lineup-slots').before('<div class="alert alert-info py-1 small">Periods already exist: lineup changes apply to the first period only while it has no tags. Use the workspace period editor for later changes.</div>');
  } else {
    await loadPlayers();
  }
  await loadCached();

  $('#team').on('change', loadPlayers);
  $('#format').on('change', function f() {
    if ($(this).val() !== 'custom') $('#players-on-pitch').val($(this).val());
    renderLineup();
  });
  $('#players-on-pitch').on('change input', () => {
    const v = String(size());
    $('#format').val($('#format option[value="' + v + '"]').length ? v : 'custom');
    renderLineup();
  });
  $('#lineup-slots').on('change', 'select', renderSubs);

  $('#drive-import').on('click', async () => {
    const url = $('#drive-url').val().trim();
    if (!url) return toast('Paste a Google Drive file link', 'warning');
    let reimport = false;
    try {
      const r = await api('POST', '/api/media/imports', { url, reimport });
      if (r.reused) toast('This video is already cached — reusing it', 'info');
      showMedia(r.media);
    } catch (e) { toast(errorMessage(e), 'error'); }
    return undefined;
  });
  $('#upload-btn').on('click', async () => {
    const file = $('#upload-file')[0].files[0];
    if (!file) return toast('Choose a video file', 'warning');
    $('#media-progress').removeClass('hidden');
    $('#upload-btn').prop('disabled', true);
    try {
      const r = await uploadFile('/api/media/uploads', file, (loaded, total) => {
        const pct = total ? Math.round((loaded / total) * 100) : 0;
        $('#media-progress-label').text(loaded === total ? 'Validating video…' : 'Uploading…');
        $('#media-progress-bytes').text(`${fmtBytes(loaded)} / ${fmtBytes(total)}`);
        $('#media-progress-bar').css('width', `${pct}%`);
      });
      showMedia(r.media);
      toast('Video uploaded and validated', 'success');
      await loadCached();
    } catch (e) {
      toast(errorMessage(e), 'error');
      $('#media-error').removeClass('hidden').text(e.message);
    } finally {
      $('#upload-btn').prop('disabled', false);
    }
    return undefined;
  });
  $('#cached-media').on('change', async function pick() {
    if ($(this).val()) showMedia(await api('GET', `/api/media/${$(this).val()}`));
  });
  $('#media-cancel').on('click', async () => { try { showMedia(await api('POST', `/api/media/${mediaId}/cancel`)); } catch (e) { toast(errorMessage(e), 'error'); } });
  $('#media-retry').on('click', async () => { try { showMedia(await api('POST', `/api/media/${mediaId}/retry`)); } catch (e) { toast(errorMessage(e), 'error'); } });
  $('#media-remove').on('click', async () => {
    if (!(await confirmDialog({ title: 'Remove cached video?', body: 'The video file is deleted from the server cache. Tags and match data are kept; re-import (Drive) or re-upload to play it again.', confirmLabel: 'Remove file', danger: true }))) return;
    try { showMedia(await api('DELETE', `/api/media/${mediaId}/cache`)); } catch (e) { toast(errorMessage(e), 'error'); }
  });

  $('#match-form').on('submit', async (e) => {
    e.preventDefault();
    $('#form-error').addClass('hidden');
    const starting = $('#lineup-slots select').map((_, el) => $(el).val()).get();
    const substitutes = $('#subs-list input:checked').map((_, el) => el.value).get();
    const fail = (msg) => $('#form-error').text(msg).removeClass('hidden');
    if (!$('#title').val().trim()) return fail('Match title is required.');
    if (starting.some((x) => !x)) return fail(`Choose a player for every one of the ${size()} lineup slots.`);
    if (new Set(starting).size !== starting.length) return fail('A player appears twice in the starting lineup.');
    try {
      let id = matchId;
      if (matchId) {
        const body = { expectedRevision: match.revision, title: $('#title').val(), opponent: $('#opponent').val(), date: $('#date').val() || null, notes: $('#notes').val(), startingLineup: starting, substitutes, settings: { correctionMs: Number($('#correction').val()) } };
        if ((mediaId || null) !== (match.mediaId || null)) {
          body.mediaId = mediaId;
          if (match.timeline.length) {
            if (!(await confirmDialog({ title: 'Replace video?', body: 'This match already has tags recorded against its current video. Replace it only if the new file has the same timeline.', confirmLabel: 'Replace video', danger: true }))) return undefined;
            body.confirmReplaceMedia = true;
          }
        }
        await api('PATCH', `/api/matches/${matchId}`, body);
      } else {
        const m = await api('POST', '/api/matches', { title: $('#title').val(), teamId: $('#team').val(), opponent: $('#opponent').val(), date: $('#date').val() || null, notes: $('#notes').val(), playersOnPitch: size(), startingLineup: starting, substitutes, correctionMs: Number($('#correction').val()), mediaId });
        id = m._id;
      }
      window.location.href = `/match.html?id=${id}`;
    } catch (err) {
      fail(errorMessage(err));
    }
    return undefined;
  });
});
