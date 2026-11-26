import { api, loadSession, setCsrf } from '../api.js';

const $ = window.jQuery;
$(async () => {
  const s = await loadSession();
  const next = new URLSearchParams(window.location.search).get('next') || '/';
  const safeNext = next.startsWith('/') && !next.startsWith('//') ? next : '/';
  if (!s.authEnabled || s.authenticated) window.location.href = safeNext;
  $('#login-form').on('submit', async (e) => {
    e.preventDefault();
    $('#login-error').addClass('hidden');
    try {
      const r = await api('POST', '/api/auth/login', { password: $('#password').val() });
      setCsrf(r.csrfToken);
      window.location.href = safeNext;
    } catch (err) {
      $('#login-error').text(err.message).removeClass('hidden');
    }
  });
});
