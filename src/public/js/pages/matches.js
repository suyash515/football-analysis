import { api } from '../api.js';
import { initPage, esc, toast, confirmDialog, mediaStatusBadge, errorMessage } from '../common.js';
import { formatMs } from '/domain/time.js';

const $ = window.jQuery;

async function load() {
  const list = await api('GET', '/api/matches');
  if (!list.length) {
    $('#match-rows').html('<tr><td colspan="9" class="empty-state">No matches yet. Create a team with players, then a new match.</td></tr>');
    return;
  }
  $('#match-rows').html(list.map((m) => `
    <tr data-id="${esc(m._id)}">
      <td class="text-nowrap">${esc(m.date || '—')}</td>
      <td><a href="/match.html?id=${esc(m._id)}" class="fw-semibold">${esc(m.title)}</a></td>
      <td>${esc(m.teamName || '')}</td>
      <td>${esc(m.opponent || '')}</td>
      <td>${mediaStatusBadge(m.media)}</td>
      <td>${m.periodCount}</td>
      <td>${m.recordCount}</td>
      <td class="font-monospace">${formatMs(m.lastVideoMs || 0)}</td>
      <td class="text-end text-nowrap">
        <a class="btn btn-sm btn-primary" href="/match.html?id=${esc(m._id)}" title="Open tagging workspace"><i class="bi bi-play-fill"></i> Analyse</a>
        <a class="btn btn-sm btn-outline-secondary" href="/report.html?id=${esc(m._id)}" title="Reports"><i class="bi bi-bar-chart"></i></a>
        <a class="btn btn-sm btn-outline-secondary" href="/highlights.html?id=${esc(m._id)}" title="Player highlights"><i class="bi bi-film"></i></a>
        <a class="btn btn-sm btn-outline-secondary" href="/match-setup.html?id=${esc(m._id)}" title="Edit setup"><i class="bi bi-pencil"></i></a>
        <button class="btn btn-sm btn-outline-danger delete-match" type="button" title="Delete match" aria-label="Delete ${esc(m.title)}"><i class="bi bi-trash"></i></button>
      </td>
    </tr>`).join(''));
}

$(async () => {
  await initPage('matches');
  await load();
  $('#match-rows').on('click', '.delete-match', async function onDelete() {
    const id = $(this).closest('tr').data('id');
    const title = $(this).closest('tr').find('a.fw-semibold').text();
    if (!(await confirmDialog({ title: 'Delete match?', body: `"${title}" and all of its tags will be permanently deleted. The cached video is kept.`, confirmLabel: 'Delete match', danger: true }))) return;
    try {
      await api('DELETE', `/api/matches/${id}`);
      toast('Match deleted', 'success');
      await load();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  });
});
