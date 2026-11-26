import { api } from '../api.js';
import { initPage, esc, toast, confirmDialog, promptDialog, errorMessage } from '../common.js';

const $ = window.jQuery;
let teams = [];
let currentTeamId = null;

async function loadTeams() {
  teams = await api('GET', `/api/teams${$('#show-archived-teams').is(':checked') ? '?includeArchived=1' : ''}`);
  if (!currentTeamId || !teams.some((t) => t._id === currentTeamId)) currentTeamId = teams[0]?._id || null;
  $('#team-list').html(teams.length ? teams.map((t) => `
    <li class="list-group-item list-group-item-action d-flex align-items-center ${t._id === currentTeamId ? 'active' : ''}" role="button" tabindex="0" data-id="${esc(t._id)}">
      <span class="me-auto">${esc(t.name)}${t.archivedAt ? ' <span class="badge text-bg-secondary">archived</span>' : ''}</span>
      <span class="badge rounded-pill text-bg-light">${t.activePlayers}</span>
    </li>`).join('') : '<li class="list-group-item empty-state">Create your first team below.</li>');
  await loadPlayers();
}

async function loadPlayers() {
  const team = teams.find((t) => t._id === currentTeamId);
  $('#players-card').toggleClass('hidden', !team);
  if (!team) return;
  $('#players-title').text(`Players — ${team.name}`);
  $('#archive-team').html(team.archivedAt ? '<i class="bi bi-arrow-counterclockwise"></i> Restore team' : '<i class="bi bi-archive"></i> Archive team');
  const players = await api('GET', `/api/players?teamId=${currentTeamId}${$('#show-archived-players').is(':checked') ? '&includeArchived=1' : ''}`);
  $('#player-rows').html(players.length ? players.map((p) => `
    <tr data-id="${esc(p._id)}">
      <td><input class="form-control form-control-sm p-edit-number" type="number" min="0" max="999" value="${p.shirtNumber ?? ''}" aria-label="Shirt number"></td>
      <td><input class="form-control form-control-sm p-edit-name" maxlength="80" value="${esc(p.displayName)}" aria-label="Name"></td>
      <td><input class="form-control form-control-sm p-edit-position" maxlength="40" value="${esc(p.position || '')}" aria-label="Position"></td>
      <td>${p.archivedAt ? '<span class="badge text-bg-secondary">archived</span>' : '<span class="badge text-bg-success">active</span>'}</td>
      <td class="text-end text-nowrap">
        <button class="btn btn-sm btn-outline-primary p-save" type="button"><i class="bi bi-check-lg"></i> Save</button>
        <button class="btn btn-sm btn-outline-${p.archivedAt ? 'success p-restore' : 'danger p-archive'}" type="button">${p.archivedAt ? 'Restore' : 'Archive'}</button>
      </td>
    </tr>`).join('') : '<tr><td colspan="5" class="empty-state">No players yet.</td></tr>');
}

$(async () => {
  await initPage('teams');
  await loadTeams();
  $('#show-archived-teams').on('change', loadTeams);
  $('#show-archived-players').on('change', loadPlayers);
  $('#team-list').on('click keydown', 'li[data-id]', async function select(e) {
    if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    currentTeamId = $(this).data('id');
    $('#team-list li').removeClass('active');
    $(this).addClass('active');
    await loadPlayers();
  });
  $('#team-form').on('submit', async (e) => {
    e.preventDefault();
    try {
      const t = await api('POST', '/api/teams', { name: $('#team-name').val() });
      currentTeamId = t._id;
      $('#team-name').val('');
      await loadTeams();
      $('#p-name').trigger('focus');
    } catch (err) { toast(errorMessage(err), 'error'); }
  });
  $('#rename-team').on('click', async () => {
    const team = teams.find((t) => t._id === currentTeamId);
    const name = await promptDialog({ title: 'Rename team', label: 'Team name', value: team.name, confirmLabel: 'Rename' });
    if (!name || name === team.name) return;
    try { await api('PATCH', `/api/teams/${currentTeamId}`, { name }); await loadTeams(); } catch (err) { toast(errorMessage(err), 'error'); }
  });
  $('#archive-team').on('click', async () => {
    const team = teams.find((t) => t._id === currentTeamId);
    if (!team.archivedAt && !(await confirmDialog({ title: 'Archive team?', body: `${team.name} will be hidden from new matches. Existing matches and reports are unaffected.`, confirmLabel: 'Archive' }))) return;
    try { await api('PATCH', `/api/teams/${currentTeamId}`, { archived: !team.archivedAt }); await loadTeams(); } catch (err) { toast(errorMessage(err), 'error'); }
  });
  $('#player-form').on('submit', async (e) => {
    e.preventDefault();
    const num = $('#p-number').val();
    try {
      await api('POST', '/api/players', { teamId: currentTeamId, displayName: $('#p-name').val(), shirtNumber: num === '' ? null : Number(num), position: $('#p-position').val() || null });
      $('#p-number,#p-name,#p-position').val('');
      $('#p-number').trigger('focus');
      await loadTeams();
    } catch (err) { toast(errorMessage(err), 'error'); }
  });
  $('#player-rows').on('click', '.p-save', async function save() {
    const tr = $(this).closest('tr');
    const num = tr.find('.p-edit-number').val();
    try {
      await api('PATCH', `/api/players/${tr.data('id')}`, { displayName: tr.find('.p-edit-name').val(), shirtNumber: num === '' ? null : Number(num), position: tr.find('.p-edit-position').val() || null });
      toast('Player saved', 'success');
    } catch (err) { toast(errorMessage(err), 'error'); }
  });
  $('#player-rows').on('click', '.p-archive, .p-restore', async function archive() {
    const tr = $(this).closest('tr');
    try {
      await api('PATCH', `/api/players/${tr.data('id')}`, { archived: $(this).hasClass('p-archive') });
      await loadTeams();
    } catch (err) { toast(errorMessage(err), 'error'); }
  });
});
