// Shared UI helpers: navigation, escaping, toasts, confirmation dialog, formatting.
import { api, ensureSession } from './api.js';

export const $ = window.jQuery;

/** Escape text for HTML insertion (names/notes are always rendered as text). */
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function fmtBytes(n) {
  if (n === null || n === undefined) return '—';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

export function fmtPct(v, digits = 0) {
  return v === null || v === undefined ? 'N/A' : `${(v * 100).toFixed(digits)}%`;
}

export function fmtNum(v, digits = 2) {
  return v === null || v === undefined ? 'N/A' : Number(v).toFixed(digits);
}

export function param(name) {
  return new URLSearchParams(window.location.search).get(name);
}

export function renderNav(active) {
  const items = [
    ['matches', '/', 'bi-collection-play', 'Matches'],
    ['teams', '/teams.html', 'bi-people', 'Teams & players'],
    ['actions', '/actions.html', 'bi-keyboard', 'Actions & shortcuts'],
  ];
  const html = `
  <nav class="navbar navbar-expand navbar-dark navbar-fa mb-3">
    <div class="container-fluid">
      <a class="navbar-brand" href="/"><span class="brand-mark"><i class="bi bi-bullseye"></i></span>Football Analysis</a>
      <ul class="navbar-nav me-auto">
        ${items.map(([key, href, icon, label]) => `<li class="nav-item"><a class="nav-link ${key === active ? 'active' : ''}" href="${href}"><i class="bi ${icon} me-1"></i>${label}</a></li>`).join('')}
      </ul>
      <button class="btn btn-sm btn-outline-light hidden" id="logout-btn" type="button"><i class="bi bi-box-arrow-right"></i> Sign out</button>
    </div>
  </nav>`;
  $('#nav').html(html);
  $('#logout-btn').on('click', async () => {
    await api('POST', '/api/auth/logout', {});
    window.location.href = '/login.html';
  });
}

export async function initPage(active) {
  if (active) renderNav(active);
  const s = await ensureSession();
  if (s.authEnabled) $('#logout-btn').removeClass('hidden');
  return s;
}

export function toast(message, type = 'info', delay = 3500) {
  let c = $('#toast-container');
  if (!c.length) c = $('<div id="toast-container" class="toast-container position-fixed bottom-0 end-0 p-3"></div>').appendTo('body');
  const cls = { info: 'text-bg-dark', success: 'text-bg-success', error: 'text-bg-danger', warning: 'text-bg-warning' }[type] || 'text-bg-dark';
  const el = $(`<div class="toast align-items-center ${cls} border-0" role="status" aria-live="polite"><div class="d-flex"><div class="toast-body"></div><button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast" aria-label="Close"></button></div></div>`);
  el.find('.toast-body').text(message);
  c.append(el);
  const t = new window.bootstrap.Toast(el[0], { delay });
  el.on('hidden.bs.toast', () => el.remove());
  t.show();
}

export function errorMessage(e) {
  if (!e) return 'Unknown error';
  const conflicts = e.details?.conflicts;
  if (conflicts?.length) return `${e.message} (at ${conflicts[0].videoMs !== null ? fmtClock(conflicts[0].videoMs) : 'setup'})`;
  return e.message || String(e);
}

function fmtClock(ms) {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** Bootstrap confirmation dialog → Promise<boolean>. */
export function confirmDialog({ title = 'Confirm', body = '', confirmLabel = 'Confirm', danger = false } = {}) {
  return new Promise((resolve) => {
    const el = $(`
      <div class="modal fade" tabindex="-1" role="dialog" aria-modal="true">
        <div class="modal-dialog"><div class="modal-content">
          <div class="modal-header"><h5 class="modal-title"></h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>
          <div class="modal-body"></div>
          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
            <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'} confirm-btn"></button>
          </div>
        </div></div>
      </div>`).appendTo('body');
    el.find('.modal-title').text(title);
    el.find('.modal-body').text(body);
    el.find('.confirm-btn').text(confirmLabel);
    let result = false;
    const modal = new window.bootstrap.Modal(el[0]);
    el.find('.confirm-btn').on('click', () => { result = true; modal.hide(); });
    el.on('shown.bs.modal', () => el.find('.confirm-btn').trigger('focus'));
    el.on('hidden.bs.modal', () => { el.remove(); resolve(result); });
    modal.show();
  });
}

export function mediaStatusBadge(media) {
  if (!media) return '<span class="badge text-bg-secondary">No video</span>';
  const map = { ready: 'success', queued: 'secondary', downloading: 'info', validating: 'info', failed: 'danger', canceled: 'warning', removed: 'warning' };
  let label = media.status;
  if (media.status === 'downloading') label = media.sourceType === 'upload' ? 'uploading' : `downloading${media.progress !== null ? ` ${Math.round(media.progress * 100)}%` : ''}`;
  if (media.status === 'removed') label = 'cache removed';
  return `<span class="badge text-bg-${map[media.status] || 'secondary'}">${esc(label)}</span>`;
}

/** Bootstrap single-field input dialog → Promise<string|null>. */
export function promptDialog({ title, label, value = '', maxLength = 120, confirmLabel = 'Save' }) {
  return new Promise((resolve) => {
    const el = $(`
      <div class="modal fade" tabindex="-1" role="dialog" aria-modal="true">
        <div class="modal-dialog"><form class="modal-content">
          <div class="modal-header"><h5 class="modal-title"></h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>
          <div class="modal-body"><label class="form-label" for="prompt-input"></label><input class="form-control" id="prompt-input" required></div>
          <div class="modal-footer"><button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button><button type="submit" class="btn btn-primary"></button></div>
        </form></div>
      </div>`).appendTo('body');
    el.find('.modal-title').text(title);
    el.find('label').text(label);
    el.find('input').val(value).attr('maxlength', maxLength);
    el.find('button[type=submit]').text(confirmLabel);
    let result = null;
    const modal = new window.bootstrap.Modal(el[0]);
    el.find('form').on('submit', (e) => { e.preventDefault(); result = el.find('input').val().trim() || null; modal.hide(); });
    el.on('shown.bs.modal', () => el.find('input').trigger('select'));
    el.on('hidden.bs.modal', () => { el.remove(); resolve(result); });
    modal.show();
  });
}
