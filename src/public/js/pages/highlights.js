// Player highlights page: pick a player, play the clips of every event they were explicitly recorded in.
// Read-only: nothing here mutates the match. video.currentTime is the only clock.
import { api } from '../api.js';
import { initPage, esc, param, toast, errorMessage, mediaStatusBadge } from '../common.js';
import { Player } from '../workspace/player.js';
import { PLAYBACK_RATES, formatMs } from '/domain/time.js';
import { PLAYER_ROLES, ROLE_LABELS } from '/domain/actions.js';
import { playerEventCounts, playerHighlightEvents, buildHighlightClips, clipAt, totalClipMs, DEFAULT_LEAD_MS, DEFAULT_TRAIL_MS } from '/domain/highlights.js';

const $ = window.jQuery;
const matchId = param('id');
// stop: { endMs, eventId|null } while one event (or one clip) chosen from the list plays on its own.
const S = { match: null, playerId: null, events: [], clips: [], cur: -1, raf: 0, sig: '', stop: null };
let player;

const t = (ms) => formatMs(ms);
const nameOf = (id) => S.match.roster.find((p) => p.playerId === id)?.name ?? '?';
const dirText = (d) => ({ F: S.match.teamName, A: S.match.opponent || 'Opponent', unknown: 'Unknown', none: '' })[d] ?? d;
const dirBadge = (d) => (d && d !== 'none' ? `<span class="badge badge-dir-${esc(d)}">${esc(dirText(d))}</span>` : '');
const roleText = (roles) => roles.map((r) => ROLE_LABELS[r] || r).join(', ');
const secs = (sel, def) => {
  const v = Number($(sel).val());
  return Number.isFinite(v) && v >= 0 ? Math.round(Math.min(60, v) * 1000) : def;
};

function setUrl() {
  const u = new URL(window.location.href);
  if (S.playerId) u.searchParams.set('player', S.playerId);
  else u.searchParams.delete('player');
  window.history.replaceState(null, '', u);
}

// ---- Building the reel -----------------------------------------------------------------------
function renderPlayerSelect() {
  const counts = playerEventCounts(S.match);
  const label = (p) => `${p.shirtNumber !== null && p.shirtNumber !== undefined ? `${p.shirtNumber}. ` : ''}${p.name} — ${counts.get(p.playerId) || 0} event${counts.get(p.playerId) === 1 ? '' : 's'}`;
  $('#hl-player').html(`<option value="">Choose a player…</option>${S.match.roster.map((p) => `<option value="${esc(p.playerId)}">${esc(label(p))}</option>`).join('')}`);
  const wanted = param('player');
  if (wanted && S.match.roster.some((p) => p.playerId === wanted)) S.playerId = wanted;
  $('#hl-player').val(S.playerId || '');
}

function renderActionFilter() {
  const seen = new Map();
  for (const e of playerHighlightEvents(S.match, S.playerId)) seen.set(e.actionCode, e.actionLabel);
  const keep = $('#hl-action').val();
  $('#hl-action').html(`<option value="">All actions</option>${[...seen].sort((a, b) => a[1].localeCompare(b[1])).map(([code, l]) => `<option value="${esc(code)}">${esc(l)}</option>`).join('')}`);
  $('#hl-action').val(seen.has(keep) ? keep : '');
}

function rebuild({ keepPosition = false } = {}) {
  const at = player.currentMs;
  if (!S.playerId) {
    S.events = [];
    S.clips = [];
  } else {
    const action = $('#hl-action').val();
    const role = $('#hl-role').val();
    S.events = playerHighlightEvents(S.match, S.playerId, { roles: role ? [role] : null, actionCodes: action ? [action] : null });
    S.clips = buildHighlightClips(S.events, S.match.periods, {
      leadMs: secs('#hl-lead', DEFAULT_LEAD_MS),
      trailMs: secs('#hl-trail', DEFAULT_TRAIL_MS),
      mediaDurationMs: S.match.media?.durationMs ?? player.durationMs,
    });
  }
  S.cur = keepPosition ? clipAt(S.clips, at) : -1;
  // Re-render only when the reel changed: an input's change fires on blur, i.e. on the mousedown of a
  // click on a clip, and replacing the list then would swallow that click.
  const sig = JSON.stringify([S.playerId, S.events.length, S.clips.map((c) => [c.startMs, c.endMs, c.events.map((e) => e.id)])]);
  if (sig !== S.sig) {
    S.sig = sig;
    renderReel();
    renderList();
  }
  renderNow();
  if (!keepPosition) {
    player.pause();
    if (S.clips.length) player.seekMs(S.clips[0].startMs);
  }
}

function renderReel() {
  const total = totalClipMs(S.clips);
  $('#t-total').text(S.clips.length ? `${S.clips.length} clip${S.clips.length === 1 ? '' : 's'} · ${t(total)} total` : '');
  if (!S.clips.length) {
    $('#hl-reel').html('<div class="hl-reel-empty small text-muted">No clips</div>');
    return;
  }
  $('#hl-reel').html(S.clips.map((c, i) => `<button type="button" class="hl-seg" data-i="${i}" data-w="${(((c.endMs - c.startMs) / total) * 100).toFixed(3)}" title="#${i + 1} ${esc(c.events.map((e) => e.actionLabel).join(', '))}" aria-label="Play clip ${i + 1}"><span class="hl-seg-fill"></span><span class="hl-seg-n">${i + 1}</span></button>`).join(''));
  $('#hl-reel .hl-seg').each((_, el) => { el.style.flexGrow = el.dataset.w; });
}

function renderList() {
  $('#hl-count').text(S.playerId ? `${nameOf(S.playerId)} — ${S.events.length} event${S.events.length === 1 ? '' : 's'}, ${S.clips.length} clip${S.clips.length === 1 ? '' : 's'}` : 'Clips');
  if (!S.playerId) {
    $('#hl-list').html('<div class="empty-state">Choose a player to build their highlight reel.</div>');
    return;
  }
  if (!S.clips.length) {
    const any = playerEventCounts(S.match).get(S.playerId);
    $('#hl-list').html(`<div class="empty-state">${any ? 'No events match these filters.' : `No events record ${esc(nameOf(S.playerId))}'s involvement yet. Tag actions with this player in the workspace.`}</div>`);
    return;
  }
  $('#hl-list').html(S.clips.map((c, i) => `
    <div class="hl-clip" data-i="${i}" role="button" tabindex="0" aria-label="Play clip ${i + 1}">
      <div class="d-flex align-items-center gap-2 small">
        <span class="hl-clip-n">${i + 1}</span>
        <span class="font-monospace">${t(c.startMs)}–${t(c.endMs)}</span>
        <span class="text-muted ms-auto">${t(c.endMs - c.startMs)}</span>
        <a href="/match.html?id=${esc(matchId)}&t=${c.events[0].videoMs}" class="btn btn-sm btn-outline-light py-0 px-1 hl-open" title="Open this moment in the tagging workspace" aria-label="Open clip ${i + 1} in the workspace"><i class="bi bi-box-arrow-up-right"></i></a>
      </div>
      ${c.events.map((e) => `<div class="hl-ev" data-ev="${esc(e.id)}" role="button" tabindex="0" title="Play this event only" aria-label="Play ${esc(e.actionLabel)} at ${t(e.videoMs)}">
        <div><strong>${esc(e.actionLabel)}</strong> ${dirBadge(e.direction)} <span class="text-muted small">${esc(roleText(e.roles))}</span></div>
        <div class="small text-muted">${esc(e.periodName)} ${t(e.periodElapsedMs)} · match ${t(e.matchElapsedMs)} · <span class="font-monospace">video ${t(e.videoMs)}</span></div>
        ${e.notes ? `<div class="small hl-note">${esc(e.notes)}</div>` : ''}
      </div>`).join('')}
    </div>`).join(''));
}

/** Highlight the current clip, overlay, clip clock and reel progress. Cheap: runs on every frame. */
function renderNow() {
  const ms = player.currentMs;
  const c = S.clips[S.cur];
  $('#hl-list .hl-clip').removeClass('current').filter(`[data-i="${S.cur}"]`).addClass('current');
  $('#hl-list .hl-ev').removeClass('current').filter((_, el) => el.dataset.ev === S.stop?.eventId).addClass('current');
  $('#hl-reel .hl-seg').each((i, el) => {
    const clip = S.clips[i];
    let pct = 0;
    if (i < S.cur) pct = 100;
    else if (i === S.cur) pct = Math.max(0, Math.min(100, ((ms - clip.startMs) / (clip.endMs - clip.startMs)) * 100));
    el.firstElementChild.style.width = `${pct}%`;
    el.classList.toggle('current', i === S.cur);
  });
  if (!c) {
    $('#t-clip').text(S.clips.length ? `video ${t(ms)}` : '—');
    $('#hl-overlay').empty();
    return;
  }
  $('#t-clip').text(`Clip ${S.cur + 1}/${S.clips.length} · ${t(Math.max(0, ms - c.startMs))} / ${t(c.endMs - c.startMs)}`);
  const sig = `${S.playerId}:${S.cur}:${c.startMs}:${c.events.length}`;
  if ($('#hl-overlay').data('sig') !== sig) {
    $('#hl-overlay').data('sig', sig).html(`<span class="badge text-bg-dark">${esc(nameOf(S.playerId))}</span>${c.events.map((e) => `<span class="badge text-bg-light">${esc(e.actionLabel)} · ${esc(e.periodName)} ${t(e.periodElapsedMs)}</span>`).join('')}`);
  }
}

function scrollToCurrent() {
  const el = $(`#hl-list .hl-clip[data-i="${S.cur}"]`)[0];
  el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// ---- Playback --------------------------------------------------------------------------------
function seekAndPlay(ms) {
  player.seekMs(ms);
  if (player.metadataReady) player.play();
  else player.video.addEventListener('loadedmetadata', () => player.play(), { once: true });
}

/** Reel playback: play clip i; at its end, auto-advance (if on) to the next clip. */
function playClip(i) {
  if (i < 0 || i >= S.clips.length) return;
  S.cur = i;
  S.stop = null;
  seekAndPlay(S.clips[i].startMs);
  renderNow();
  scrollToCurrent();
}

/** List playback: play one whole clip, then stop (no auto-advance). */
function playClipOnly(i) {
  playClip(i);
  if (S.clips[i]) S.stop = { endMs: S.clips[i].endMs, eventId: null };
}

/** Play only the window around one event (Before/After seconds, kept inside its period), then stop. */
function playEventOnly(eventId) {
  const e = S.events.find((x) => x.id === eventId);
  if (!e) return;
  const [w] = buildHighlightClips([e], S.match.periods, {
    leadMs: secs('#hl-lead', DEFAULT_LEAD_MS),
    trailMs: secs('#hl-trail', DEFAULT_TRAIL_MS),
    mediaDurationMs: S.match.media?.durationMs ?? player.durationMs,
  });
  if (!w) return;
  S.cur = clipAt(S.clips, e.videoMs);
  S.stop = { endMs: w.endMs, eventId };
  seekAndPlay(w.startMs);
  renderNow();
}

/** Pause at the end of a single event/clip, or move along the reel. Returns true when it acted. */
function checkBoundary() {
  if (player.paused) return false;
  const ms = player.currentMs;
  if (S.stop) {
    if (ms < S.stop.endMs) return false;
    player.pause();
    return true;
  }
  const c = S.clips[S.cur];
  if (!c || ms < c.endMs) return false;
  if ($('#hl-auto').is(':checked') && S.cur + 1 < S.clips.length) playClip(S.cur + 1);
  else player.pause();
  return true;
}

function togglePlay() {
  if (!S.clips.length) return player.toggle();
  if (!player.paused) return player.pause();
  if (S.stop) {
    if (player.currentMs < S.stop.endMs - 50) return player.play(); // paused mid-event: finish it
    S.stop = null; // finished: Play carries on with the reel
    return playClip(S.cur + 1 < S.clips.length ? S.cur + 1 : 0);
  }
  const ms = player.currentMs;
  const c = S.clips[S.cur];
  if (!c) {
    const inside = clipAt(S.clips, ms);
    if (inside < 0) return playClip(0);
    S.cur = inside;
    return player.play();
  }
  if (ms >= c.endMs - 50) return playClip(S.cur + 1 < S.clips.length ? S.cur + 1 : 0); // finished: go on
  return player.play();
}

/** Clip boundary check on every animation frame while playing (timeupdate is only ~4 Hz). */
function tick() {
  S.raf = 0;
  checkBoundary();
  renderNow();
  if (!player.paused) S.raf = requestAnimationFrame(tick);
}

function onSeekedManually() {
  // A manual seek outside the current clip leaves reel mode until a clip is chosen again.
  const c = S.clips[S.cur];
  const ms = player.currentMs;
  if (S.stop && !S.clips[S.cur]) S.stop = null;
  if (!c || ms < c.startMs || ms > c.endMs) {
    S.cur = clipAt(S.clips, ms);
    S.stop = null;
  }
  renderNow();
}

function replay() {
  if (S.stop?.eventId) playEventOnly(S.stop.eventId);
  else if (S.stop) playClipOnly(S.cur);
  else playClip(Math.max(0, S.cur));
}

function isEditable(el) {
  const tag = el?.tagName;
  return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || el?.isContentEditable;
}

function onKeyDown(e) {
  if (e.ctrlKey || e.metaKey || e.altKey || isEditable(e.target)) return;
  const k = e.key;
  let handled = true;
  if (k === ' ') togglePlay();
  else if (k === 'n' || k === 'N') playClip(Math.min(S.clips.length - 1, S.cur + 1));
  else if (k === 'p' || k === 'P') playClip(Math.max(0, S.cur - 1));
  else if (k === 'r' || k === 'R') replay();
  else if (k === 'ArrowLeft') player.seekBy(-2000);
  else if (k === 'ArrowRight') player.seekBy(2000);
  else if (k === 'ArrowUp') player.stepRate(1);
  else if (k === 'ArrowDown') player.stepRate(-1);
  else handled = false;
  if (handled) {
    e.preventDefault();
    if (e.target?.tagName === 'BUTTON') e.target.blur();
  }
}

function setupMedia() {
  const m = S.match.media;
  const status = $('#video-status');
  if (!m || m.status !== 'ready') {
    status.removeClass('hidden').html(m
      ? `<p>${mediaStatusBadge(m)}</p><p class="small">The video is not ready yet.</p>`
      : `<p>No video linked to this match.</p><a class="btn btn-primary btn-sm" href="/match-setup.html?id=${esc(matchId)}">Add a video</a>`);
    return false;
  }
  status.addClass('hidden');
  player.load(`/api/media/${m._id}/content`, S.clips[0]?.startMs ?? 0);
  return true;
}

// ---- Bootstrapping ---------------------------------------------------------------------------
$(async () => {
  await initPage(null);
  if (!matchId) {
    window.location.href = '/';
    return;
  }
  try {
    S.match = await api('GET', `/api/matches/${matchId}`);
  } catch (e) {
    $('#h-title').text('Match not found');
    toast(errorMessage(e), 'error');
    return;
  }
  document.title = `${S.match.title} — Player highlights · Football Analysis`;
  $('#h-title').text(S.match.title);
  $('#h-sub').text(`${S.match.teamName} vs ${S.match.opponent || 'Opponent'}${S.match.date ? ` · ${S.match.date}` : ''}`);
  $('#link-workspace').attr('href', `/match.html?id=${matchId}`);
  $('#link-report').attr('href', `/report.html?id=${matchId}`);
  $('#hl-role').append(PLAYER_ROLES.map((r) => `<option value="${esc(r)}">${esc(ROLE_LABELS[r])}</option>`).join(''));
  $('#rate-group').html(PLAYBACK_RATES.map((r) => `<button type="button" class="btn btn-outline-light ${r === 1 ? 'active' : ''}" data-rate="${r}">${r}×</button>`).join(''));

  player = new Player(document.getElementById('video'), {
    onTime: () => { if (checkBoundary() || player.paused) renderNow(); }, // backup for throttled rAF
    onSeeked: onSeekedManually,
    onRate: (r) => $('#rate-group .btn').removeClass('active').filter(`[data-rate="${r}"]`).addClass('active'),
    onPlayState: (playing) => {
      $('#b-play').html(playing ? '<i class="bi bi-pause-fill"></i>' : '<i class="bi bi-play-fill"></i>').attr('aria-label', playing ? 'Pause' : 'Play');
      if (playing && !S.raf) S.raf = requestAnimationFrame(tick);
    },
    onError: () => toast('The video could not be played.', 'error'),
  });

  renderPlayerSelect();
  renderActionFilter();
  rebuild();
  setupMedia();
  player.video.addEventListener('loadedmetadata', () => {
    // Clamp clips to the real media length when the server did not know it.
    if (!S.match.media?.durationMs) rebuild({ keepPosition: true });
  }, { once: true });

  $('#hl-player').on('change', function onPlayer() {
    S.playerId = $(this).val() || null;
    setUrl();
    renderActionFilter();
    rebuild();
  });
  $('#hl-action, #hl-role').on('change', () => rebuild());
  $('#hl-lead, #hl-trail').on('change', () => rebuild({ keepPosition: true }));
  $('#hl-reel').on('click', '.hl-seg', function seg() { playClip(Number(this.dataset.i)); });
  // Clicking an event plays just that event; clicking the clip header plays that clip. Both then stop.
  const listPlay = (target) => {
    const ev = target.closest('.hl-ev');
    if (ev) playEventOnly(ev.dataset.ev);
    else playClipOnly(Number(target.closest('.hl-clip').dataset.i));
  };
  $('#hl-list').on('click', '.hl-clip', (e) => { if (!e.target.closest('a')) listPlay(e.target); });
  $('#hl-list').on('keydown', '.hl-clip', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); listPlay(e.target); }
  });
  $('#b-play').on('click', togglePlay);
  $('#b-next').on('click', () => playClip(Math.min(S.clips.length - 1, S.cur + 1)));
  $('#b-prev').on('click', () => playClip(Math.max(0, S.cur - 1)));
  $('#b-replay').on('click', replay);
  $('#rate-group').on('click', '[data-rate]', function rate() { player.setRate(Number($(this).data('rate'))); });
  $('#b-mute').on('click', () => {
    player.video.muted = !player.video.muted;
    $('#b-mute').html(player.video.muted ? '<i class="bi bi-volume-mute"></i>' : '<i class="bi bi-volume-up"></i>');
  });
  document.addEventListener('keydown', onKeyDown);
  window.__faHighlights = { state: () => ({ playerId: S.playerId, cur: S.cur, clips: S.clips.map((c) => ({ startMs: c.startMs, endMs: c.endMs, events: c.events.length })) }) };
});
