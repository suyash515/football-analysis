import { api } from '../api.js';
import { initPage, esc, toast, errorMessage, confirmDialog } from '../common.js';
import { ASSIGNABLE_CODES, shortcutLabel, findShortcutCollisions } from '/domain/actions.js';

const $ = window.jQuery;
let actions = [];
let kb = { zoneToggleCode: 'Backquote', zoneToggleOptions: [] };

const keyOptions = (selected) => ['<option value="">— none —</option>', ...ASSIGNABLE_CODES.map((c) => `<option value="${c}" ${c === selected ? 'selected' : ''}>${esc(shortcutLabel(c))}</option>`)].join('');
const dirLabel = { FA: 'F / A', FAU: 'F / A / ?', none: 'none (command)', optional: 'optional' };

function render() {
  const sorted = [...actions].sort((a, b) => a.category.localeCompare(b.category) || a.label.localeCompare(b.label));
  $('#action-rows').html(sorted.map((a) => `
    <tr data-id="${esc(a._id)}" class="${a.archivedAt ? 'table-secondary' : ''}">
      <td class="small">${esc(a.category)}</td>
      <td><input class="form-control form-control-sm a-label" value="${esc(a.label)}" maxlength="60" aria-label="Label" ${a.archivedAt ? 'disabled' : ''}></td>
      <td class="small font-monospace">${esc(a.code)}${a.builtIn ? '' : ' <span class="badge text-bg-info">custom</span>'}</td>
      <td><select class="form-select form-select-sm a-key" aria-label="Shortcut" ${a.archivedAt ? 'disabled' : ''}>${keyOptions(a.shortcut)}</select></td>
      <td class="small">${esc(dirLabel[a.directionMode] || a.directionMode)}</td>
      <td>${a.commandType === 'event' ? `<select class="form-select form-select-sm a-stop" aria-label="Default match-state effect" ${a.archivedAt ? 'disabled' : ''}><option value="">no</option><option value="stopped" ${a.defaultMatchStateEffect === 'stopped' ? 'selected' : ''}>stops</option></select>` : '<span class="small text-muted">command</span>'}</td>
      <td>${a.commandType === 'event' && a.supportsPlayers ? `<input class="form-check-input a-ask" type="checkbox" aria-label="Ask for the player when tagged" title="Open the player chooser when this action credits one of your players" ${a.askPlayer !== false ? 'checked' : ''} ${a.archivedAt ? 'disabled' : ''}>` : '<span class="small text-muted">—</span>'}</td>
      <td><input class="form-check-input a-enabled" type="checkbox" aria-label="Enabled" ${a.enabled ? 'checked' : ''} ${a.archivedAt ? 'disabled' : ''}></td>
      <td class="text-end text-nowrap">
        ${a.archivedAt ? '<button class="btn btn-sm btn-outline-success a-restore" type="button">Restore</button>' : `<button class="btn btn-sm btn-outline-primary a-save" type="button">Save</button>
        <button class="btn btn-sm btn-outline-danger a-archive" type="button" aria-label="Archive"><i class="bi bi-archive"></i></button>`}
      </td>
    </tr>`).join(''));
  const used = new Set(actions.filter((a) => !a.archivedAt && a.enabled).map((a) => a.shortcut));
  $('#na-key').html(['<option value="">— none —</option>', ...ASSIGNABLE_CODES.filter((c) => !used.has(c) && c !== kb.zoneToggleCode).map((c) => `<option value="${c}">${esc(shortcutLabel(c))}</option>`)].join(''));
  $('#zone-key').html(kb.zoneToggleOptions.map((c) => `<option value="${c}" ${c === kb.zoneToggleCode ? 'selected' : ''}>${esc(shortcutLabel(c))}${c === 'Tab' ? ' (focus mode only)' : ''}</option>`).join(''));
  const fixed = [['Space', 'Play / pause'], ['← / →', 'Seek −5 / +5 s'], ['Shift + ← / →', 'Seek −1 / +1 s'], ['↑ / ↓', 'Speed up / down'], ['Num 1–9', 'Select lineup slot 1–9'], ['Num / , Num *', 'Select slot 10, 11'], ['Num 0', 'Clear player'], [shortcutLabel(kb.zoneToggleCode), 'Toggle zone A ↔ B'], [`Shift + ${shortcutLabel(kb.zoneToggleCode)}`, 'Zone unknown'], ['Backspace', 'Undo last tag'], ['Esc', 'Close dialog / clear selection']];
  const actionKeys = sorted.filter((a) => a.shortcut && a.enabled && !a.archivedAt).map((a) => [shortcutLabel(a.shortcut), a.label + (a.directionMode === 'FA' || a.directionMode === 'FAU' ? ' (Shift = A)' : '')]);
  $('#shortcut-map').html([...fixed, ...actionKeys].map(([k, v]) => `<tr><td class="text-nowrap"><kbd>${esc(k)}</kbd></td><td>${esc(v)}</td></tr>`).join(''));
}

async function load() {
  [actions, kb] = await Promise.all([api('GET', `/api/action-types${$('#show-archived').is(':checked') ? '?includeArchived=1' : ''}`), api('GET', '/api/settings/keyboard')]);
  render();
}

$(async () => {
  await initPage('actions');
  await load();
  $('#show-archived').on('change', load);
  $('#action-rows').on('click', '.a-save', async function save() {
    const tr = $(this).closest('tr');
    const id = tr.data('id');
    const shortcut = tr.find('.a-key').val() || null;
    const candidate = actions.map((a) => (a._id === id ? { ...a, shortcut, enabled: tr.find('.a-enabled').is(':checked') } : a));
    const problems = findShortcutCollisions(candidate, kb);
    if (problems.length) {
      toast(`Shortcut ${shortcutLabel(problems[0].code)} is already used by ${problems[0].owners.join(', ')}`, 'error');
      return;
    }
    const body = { label: tr.find('.a-label').val(), shortcut, enabled: tr.find('.a-enabled').is(':checked') };
    if (tr.find('.a-ask').length) body.askPlayer = tr.find('.a-ask').is(':checked');
    if (tr.find('.a-stop').length) body.defaultMatchStateEffect = tr.find('.a-stop').val() || null;
    try {
      await api('PATCH', `/api/action-types/${id}`, body);
      toast('Action saved', 'success');
      await load();
    } catch (e) { toast(errorMessage(e), 'error'); }
  });
  $('#action-rows').on('click', '.a-archive', async function archive() {
    const id = $(this).closest('tr').data('id');
    const a = actions.find((x) => x._id === id);
    if (!(await confirmDialog({ title: `Archive "${a.label}"?`, body: 'It disappears from the workspace. Existing tags keep their label; you can restore it later.', confirmLabel: 'Archive' }))) return;
    try { await api('DELETE', `/api/action-types/${id}`); await load(); } catch (e) { toast(errorMessage(e), 'error'); }
  });
  $('#action-rows').on('click', '.a-restore', async function restore() {
    try { await api('POST', `/api/action-types/${$(this).closest('tr').data('id')}/restore`); await load(); } catch (e) { toast(errorMessage(e), 'error'); }
  });
  $('#new-action-form').on('submit', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/action-types', { label: $('#na-label').val(), code: $('#na-code').val(), category: $('#na-category').val(), shortcut: $('#na-key').val() || null, directionMode: $('#na-dir').val() });
      $('#na-label,#na-code').val('');
      toast('Action created', 'success');
      await load();
    } catch (err) { toast(errorMessage(err), 'error'); }
  });
  $('#na-label').on('input', function slug() {
    if (!$('#na-code').data('touched')) $('#na-code').val($(this).val().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'a_$1').slice(0, 40));
  });
  $('#na-code').on('input', function touched() { $(this).data('touched', true); });
  $('#save-zone-key').on('click', async () => {
    try {
      kb = await api('PUT', '/api/settings/keyboard', { zoneToggleCode: $('#zone-key').val() });
      toast('Zone key saved', 'success');
      render();
    } catch (e) { toast(errorMessage(e), 'error'); }
  });
});
