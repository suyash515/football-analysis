import { api } from '../api.js';
import { initPage, esc, param, fmtPct, fmtNum, toast, errorMessage } from '../common.js';
import { formatMs, parseTime } from '/domain/time.js';
import { buildClock, clockAt, coveredEvents, intervalsOnClock, rollingTerritory, activityBuckets, scoreSteps, headToHead, involvementRows, INVOLVEMENT_ROLES } from '/domain/chartData.js';
import * as charts from '../report/charts.js';

const $ = window.jQuery;
const matchId = param('id');
let match;
let view = null; // { a, clock, events, ... } for redraw on resize

const t = (ms) => formatMs(ms);
const card = (title, body, cols = 'col-12', sub = '') => `<div class="${cols}"><div class="card h-100"><div class="card-header"><strong>${title}</strong>${sub ? ` <span class="text-muted small">${sub}</span>` : ''}</div><div class="card-body">${body}</div></div></div>`;
const seek = (ms) => `<a href="/match.html?id=${esc(matchId)}&t=${ms}" class="font-monospace" title="Open in workspace at this time">${t(ms)}</a>`;

function stackBar(parts, labels) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (!total) return '<div class="text-muted small">No covered time.</div>';
  return `<div class="stack-bar" role="img" aria-label="${esc(parts.map((p) => `${labels[p.key]} ${Math.round((p.value / total) * 100)}%`).join(', '))}">${parts.filter((p) => p.value > 0).map((p) => `<div class="seg-${p.key}" data-w="${((p.value / total) * 100).toFixed(2)}">${Math.round((p.value / total) * 100)}%</div>`).join('')}</div>`;
}

function render(a) {
  const team = match.teamName;
  const opp = match.opponent || 'Opponent';
  $('#r-warnings').html(a.warnings.map((w) => `<div class="alert alert-${w.code === 'PROVISIONAL' ? 'warning' : 'secondary'} py-1 small mb-2">${esc(w.message)}${w.videoMs !== undefined ? ` (${seek(w.videoMs)})` : ''}</div>`).join(''));
  const out = [];
  const clock = buildClock(a);
  const events = coveredEvents(clock, match.timeline);
  a._clockZones = intervalsOnClock(clock, a.zoneIntervals);
  a._clockStates = intervalsOnClock(clock, a.matchStateIntervals);
  a._clockStints = intervalsOnClock(clock, a.stints);
  a._goalClock = new Map(a.goals.map((g) => [g.eventId, clockAt(clock, g.videoMs, g.periodId)]).filter(([, c]) => c !== null));
  const windowMs = match.settings.precedingWindowMs ?? 15000;
  const trend = rollingTerritory(clock, a.zoneIntervals);
  const buckets = activityBuckets(clock, events);
  view = { a, clock, events, team, opp, trend, buckets, windowMs };

  // 11. Summary tiles.
  const tile = (label, value, sub = '') => `<div class="col-6 col-md-4 col-xl"><div class="stat-tile"><div class="stat-label">${esc(label)}</div><div class="stat-value">${value}</div>${sub ? `<div class="stat-sub">${sub}</div>` : ''}</div></div>`;
  out.push(`<div class="col-12"><div class="row g-3">${[
    tile('Score', `${a.score.for}–${a.score.against}`, `${esc(team)} vs ${esc(opp)}`),
    tile('Shots (on target)', `${a.shots.F.attempts}–${a.shots.A.attempts}`, `on target ${a.shots.F.onTarget}–${a.shots.A.onTarget}`),
    tile('Time in opponent half', fmtPct(a.territory.overall.pctB), `of known zone time · not possession`),
    tile('Effective time', fmtPct(a.matchState.effectiveShare), `${t(a.matchState.in_play)} in play of ${t(a.coveredMs)}`),
    tile('Recorded pass accuracy', fmtPct(a.passes.F.accuracy), `${esc(team)} · ${a.passes.F.successful} ok / ${a.passes.F.bad} bad`),
  ].join('')}</div></div>`);

  const chartBox = (name) => `<div class="chart" data-chart="${name}"></div>`;
  out.push(card('Match timeline', chartBox('timeline'), 'col-12', 'match clock, half-time removed · click any mark to open the workspace there'));
  out.push(card('Head to head', chartBox('h2h'), 'col-lg-6', 'direction meaning follows each action'));
  out.push(card('Score progression', chartBox('score'), 'col-lg-6'));

  out.push(card('Score', `<div class="big-score">${a.score.for} – ${a.score.against}</div><div class="text-muted small">${esc(team)} vs ${esc(opp)}${a.provisional ? ' · <span class="badge text-bg-warning">provisional</span>' : ''}</div>
    <table class="table table-sm table-num mt-2 mb-0"><thead><tr><th>Period</th><th>Covered</th><th>Cutoff</th><th>GF</th><th>GA</th></tr></thead><tbody>
    ${a.periods.map((p) => `<tr><td>${esc(p.name)} ${p.provisional ? '<span class="badge text-bg-warning">open</span>' : ''}</td><td>${t(p.coveredMs)}</td><td>${seek(p.cutoffMs)}</td><td>${p.goalsFor}</td><td>${p.goalsAgainst}</td></tr>`).join('')}
    <tr class="fw-semibold"><td>Total</td><td>${t(a.coveredMs)}</td><td></td><td>${a.score.for}</td><td>${a.score.against}</td></tr></tbody></table>`, 'col-lg-4'));

  const sh = (d) => a.shots[d];
  out.push(card('Shooting', `<table class="table table-sm table-num mb-2"><thead><tr><th></th><th>${esc(team)} (F)</th><th>${esc(opp)} (A)</th></tr></thead><tbody>
    ${[['Attempts', 'attempts'], ['On target (incl. goals)', 'onTarget'], ['Off target', 'offTarget'], ['Blocked', 'blocked'], ['Outcome unknown', 'unknownOutcome'], ['Goals', 'goals']].map(([l, k]) => `<tr><td>${l}</td><td>${sh('F')[k]}</td><td>${sh('A')[k]}</td></tr>`).join('')}
    <tr><td>Accuracy (known outcomes)</td><td>${fmtPct(sh('F').accuracyKnown)}</td><td>${fmtPct(sh('A').accuracyKnown)}</td></tr>
    <tr><td>On target / all attempts</td><td>${fmtPct(sh('F').accuracyAll)}</td><td>${fmtPct(sh('A').accuracyAll)}</td></tr>
    <tr><td>Recorded pass accuracy</td><td>${fmtPct(a.passes.F.accuracy)}</td><td>${fmtPct(a.passes.A.accuracy)}</td></tr>
    </tbody></table><div class="small text-muted">Goals linked to a logged shot count as one attempt. Pass accuracy shown only when both successful and bad passes were recorded.</div>`, 'col-lg-4'));

  const s = a.summary;
  out.push(card('Restarts & discipline', `<table class="table table-sm table-num mb-0"><thead><tr><th></th><th>F</th><th>A</th><th>?</th></tr></thead><tbody>
    ${[['Fouls (decision for/against)', 'fouls'], ['Handballs', 'handballs'], ['Corners', 'corners'], ['Goal kicks', 'goalKicks'], ['Ball out (restart to)', 'outs'], ['Turnovers (ball lost, acting team)', 'turnovers']].map(([l, k]) => `<tr><td>${l}</td><td>${s[k].F}</td><td>${s[k].A}</td><td>${s[k].unknown}</td></tr>`).join('')}
    </tbody></table>`, 'col-lg-4'));

  const zl = { A: `Zone A (${team} half)`, B: 'Zone B (opp. half)', unknown: 'Unknown' };
  const terr = (x) => `${stackBar([{ key: 'A', value: x.A }, { key: 'B', value: x.B }, { key: 'unknown', value: x.unknown }], zl)}
    <table class="table table-sm table-num mt-2 mb-0"><tbody>
      <tr><td>${esc(zl.A)}</td><td>${t(x.A)}</td><td>${fmtPct(x.pctA)} of known</td></tr>
      <tr><td>${esc(zl.B)}</td><td>${t(x.B)}</td><td>${fmtPct(x.pctB)} of known</td></tr>
      <tr><td>Unknown</td><td>${t(x.unknown)}</td><td>${fmtPct(x.unknownShare)} of total</td></tr></tbody></table>`;
  out.push(card('Territory — elapsed time', terr(a.territory.overall), 'col-lg-4', 'not possession'));
  out.push(card('Territory — in-play time only', terr(a.territory.active), 'col-lg-4', 'valid only as far as stoppages were tagged'));
  const ms = a.matchState;
  out.push(card('Match state', `${stackBar([{ key: 'in_play', value: ms.in_play }, { key: 'stopped', value: ms.stopped }, { key: 'unknown', value: ms.unknown }], { in_play: 'In play', stopped: 'Stopped', unknown: 'Unknown' })}
    <table class="table table-sm table-num mt-2 mb-0"><tbody><tr><td>Effective (in play)</td><td>${t(ms.in_play)}</td><td>${fmtPct(ms.effectiveShare)}</td></tr><tr><td>Stopped</td><td>${t(ms.stopped)}</td><td></td></tr><tr><td>Unknown</td><td>${t(ms.unknown)}</td><td></td></tr></tbody></table>`, 'col-lg-4'));

  const trendRows = trend.flatMap((p) => p.points.filter((_, i) => i % 10 === 0 || _ === p.points.at(-1)).map((x) => `<tr><td>${esc(p.name)}</td><td>${t(x.clockMs)}</td><td>${fmtPct(x.shareB)}</td></tr>`)).join('');
  out.push(card('Territory over time', `${chartBox('trend')}<details class="small mt-1"><summary>Data</summary><table class="table table-sm table-num mb-0"><thead><tr><th>Period</th><th>Clock</th><th>Zone B share (last 5 min)</th></tr></thead><tbody>${trendRows}</tbody></table></details>`, 'col-lg-6', 'rolling 5-minute share of known zone time spent in Zone B'));
  out.push(card('Activity', `${chartBox('activity')}<details class="small mt-1"><summary>Data</summary><table class="table table-sm table-num mb-0"><thead><tr><th>Period</th><th>Period time</th><th>${esc(team)}</th><th>${esc(opp)}</th><th>Other</th></tr></thead><tbody>${buckets.map((b) => `<tr><td>${esc(b.periodName)}</td><td>${t(b.periodFromMs)}–${t(b.periodToMs)}</td><td>${b.F}</td><td>${b.A}</td><td>${b.other}</td></tr>`).join('')}</tbody></table></details>`, 'col-lg-6', 'logged events per 5 minutes, by acting/deciding direction'));

  const terrBar = (x) => stackBar([{ key: 'A', value: x.A }, { key: 'B', value: x.B }, { key: 'unknown', value: x.unknown }], zl);
  const stateBar = (x) => stackBar([{ key: 'in_play', value: x.in_play }, { key: 'stopped', value: x.stopped }, { key: 'unknown', value: x.unknown }], { in_play: 'In play', stopped: 'Stopped', unknown: 'Unknown' });
  out.push(card('By period', `<div class="table-responsive"><table class="table table-sm align-middle mb-1 period-bars"><thead><tr><th>Period</th><th>Territory (elapsed)</th><th>Territory (in play)</th><th>Match state</th></tr></thead><tbody>
    ${a.periods.map((p) => `<tr><td class="text-nowrap">${esc(p.name)}<div class="small text-muted">${t(p.coveredMs)} · ${p.goalsFor}–${p.goalsAgainst}</div></td><td>${terrBar(p.territory)}</td><td>${terrBar(p.activeTerritory)}</td><td>${stateBar(p.matchState)}</td></tr>`).join('')}
    </tbody></table></div><div class="d-flex flex-wrap gap-3 small text-muted"><span><i class="key key-rect zone-A"></i>Zone A</span><span><i class="key key-rect zone-B"></i>Zone B</span><span><i class="key key-rect state-in_play"></i>In play</span><span><i class="key key-rect state-stopped"></i>Stopped</span><span><i class="key key-rect zone-unknown"></i>Unknown</span></div>`, 'col-12'));

  out.push(card('Minutes on the pitch', chartBox('minutes'), 'col-12', 'each bar is a stint; ▼ goal conceded, ▲ goal scored'));

  out.push(card('Player exposure', `<div class="table-responsive"><table class="table table-sm table-hover table-num mb-1">
    <thead><tr><th>Player</th><th>On</th><th>Off</th><th>Stints</th><th>GF on</th><th>GA on</th><th>GA off</th><th>GD on</th><th>GA/10 on</th><th>GA/10 off</th><th>On−off</th><th>Direct GA</th><th>Indirect GA</th></tr></thead>
    <tbody>${a.players.map((p) => `<tr><td>${esc(p.name)}</td><td>${t(p.msOn)}</td><td>${t(p.msOff)}</td><td>${p.stints}</td><td>${p.goalsForOn}</td><td>${p.goalsAgainstOn}</td><td>${p.goalsAgainstOff}</td><td>${p.goalDifferenceOn}</td><td>${fmtNum(p.gaPer10On)}</td><td>${fmtNum(p.gaPer10Off)}</td><td>${fmtNum(p.onOffDifference)}</td><td>${p.directInvolvementGA}</td><td>${p.indirectInvolvementGA}</td></tr>`).join('')}</tbody></table></div>
    <div class="small text-muted">Exposure is observational correlation, not blame: on/off differences depend on teammates, opposition, game state and playing time (small samples are unreliable). Direct/indirect counts come only from explicitly recorded roles. N/A = zero denominator.</div>`, 'col-12'));

  const inv = involvementRows(a);
  out.push(card('Exposure: goals against per 10 min, on vs off', chartBox('exposure'), 'col-lg-6'));
  out.push(card('Recorded involvement roles', `${chartBox('involvement')}<details class="small mt-1"><summary>Data</summary><table class="table table-sm table-num mb-0"><thead><tr><th>Player</th>${INVOLVEMENT_ROLES.map((r) => `<th>${esc(r.replace(/_/g, ' '))}</th>`).join('')}<th>Total</th></tr></thead><tbody>${inv.map((r) => `<tr><td>${esc(r.name)}</td>${r.counts.map((c) => `<td>${c}</td>`).join('')}<td>${r.total}</td></tr>`).join('') || '<tr><td colspan="7" class="text-muted">None recorded.</td></tr>'}</tbody></table></details>`, 'col-lg-6', 'all logged events · roles are only what was explicitly recorded'));

  out.push(card(`Goals conceded (${a.goalsConceded.length})`, a.goalsConceded.length ? a.goalsConceded.map((g, i) => `
    <div class="border rounded p-2 mb-2">
      <div class="d-flex flex-wrap gap-3 align-items-center"><strong>#${i + 1}</strong>${seek(g.videoMs)}<span>${esc(g.periodName)} ${t(g.periodElapsedMs)}</span><span>Score after: ${g.scoreAfter.for}–${g.scoreAfter.against}</span><span class="badge badge-zone-${esc(g.zone)}">Zone ${g.zone === 'unknown' ? '?' : esc(g.zone)}</span></div>
      <div class="small mt-1"><strong>On the pitch:</strong> ${g.lineup.map((s) => `${s.slot}. ${esc(s.name)}`).join(', ')}</div>
      <div class="small"><strong>Explicit involvement:</strong> ${g.involvement.length ? g.involvement.map((x) => `${esc(x.name)} (${esc(x.role.replace(/_/g, ' '))})`).join(', ') : '<span class="text-muted">none recorded</span>'}</div>
      <div class="chart mt-1" data-chart="goal-strip" data-goal="${i}"></div>
      ${g.notes ? `<div class="small"><strong>Notes:</strong> ${esc(g.notes)}</div>` : ''}
      <div class="small"><strong>Logged events in the previous ${Math.round((match.settings.precedingWindowMs ?? 15000) / 1000)} s</strong> <span class="text-muted">(review targets, not causes)</span>: ${g.preceding.length ? g.preceding.map((p) => `${seek(p.videoMs)} ${esc(p.actionLabel)} ${esc(p.direction)}${p.players.length ? ` (${p.players.map((x) => esc(x.name)).join(', ')})` : ''}`).join('; ') : '<span class="text-muted">none</span>'}</div>
    </div>`).join('') : '<div class="text-muted">No goals conceded in the covered time.</div>', 'col-lg-7'));

  const pm = a.presenceMatrix;
  out.push(card('Player × goal-conceded presence', pm.goals.length ? `<div class="table-responsive"><table class="table table-sm matrix mb-1"><thead><tr><th>Player</th>${pm.goals.map((g, i) => `<th class="text-center">#${i + 1}<br>${seek(g.videoMs)}</th>`).join('')}<th>Total</th></tr></thead>
    <tbody>${pm.rows.map((r) => `<tr><td>${esc(r.name)}</td>${r.present.map((x) => (x ? '<td class="on">●</td>' : '<td class="off">·</td>')).join('')}<td>${r.present.filter(Boolean).length}</td></tr>`).join('')}
    <tr class="fw-semibold"><td>On pitch</td>${pm.goals.map((_, i) => `<td class="text-center">${pm.rows.filter((r) => r.present[i]).length}</td>`).join('')}<td></td></tr></tbody></table></div>
    <div class="small text-muted">● = on the pitch when the goal was conceded. Presence is not responsibility.</div>` : '<div class="text-muted">No goals conceded.</div>', 'col-lg-5'));

  const counts = [...a.actionCounts].sort((x, y) => y.total - x.total);
  out.push(card('Event counts', `<table class="table table-sm table-num mb-0"><thead><tr><th>Action</th><th>F</th><th>A</th><th>?</th><th>None</th><th>Total</th></tr></thead><tbody>${counts.map((c) => `<tr><td>${esc(c.label)}</td><td>${c.F}</td><td>${c.A}</td><td>${c.unknown}</td><td>${c.none}</td><td>${c.total}</td></tr>`).join('') || '<tr><td colspan="6" class="text-muted">No events.</td></tr>'}</tbody></table>`, 'col-lg-6'));
  out.push(card('Definitions', `<dl class="small mb-0">${a.definitions.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`, 'col-lg-6'));

  $('#r-content').html(out.join(''));
  $('.stack-bar > div').each((_, el) => $(el).css('width', `${el.dataset.w}%`));
  drawCharts();
}

// ---- Charts: drawn at each container's pixel width, redrawn on resize.
const tipEl = document.createElement('div');
tipEl.className = 'chart-tip';
tipEl.setAttribute('role', 'tooltip');
function showTip(lines, x, y) {
  tipEl.replaceChildren(...lines.map((line, i) => { const d = document.createElement('div'); d.textContent = line; if (i === 0) d.className = 'tip-value'; return d; }));
  tipEl.style.display = 'block';
  const r = tipEl.getBoundingClientRect();
  const left = Math.min(window.innerWidth - r.width - 8, x + 14);
  const top = y + 14 + r.height > window.innerHeight ? y - r.height - 10 : y + 14;
  tipEl.style.left = `${Math.max(8, left)}px`;
  tipEl.style.top = `${top}px`;
}
function hideTip() { tipEl.style.display = 'none'; }

function drawCharts() {
  if (!view) return;
  const { a, clock, events, team, opp, trend, buckets, windowMs } = view;
  $('[data-chart]').each((_, el) => {
    const width = Math.max(260, Math.floor(el.clientWidth));
    const name = el.dataset.chart;
    const base = { clock, team, opp, matchId, width };
    if (name === 'timeline') el.innerHTML = charts.timelineChart({ ...base, analytics: a, events });
    else if (name === 'h2h') el.innerHTML = charts.headToHeadChart({ rows: headToHead(a), team, opp, width });
    else if (name === 'score') { const r = charts.scoreChart({ ...base, steps: scoreSteps(clock, a.goals) }); el.innerHTML = r.html; charts.bindCrosshair(el, r.points, showTip, hideTip); }
    else if (name === 'trend') { const r = charts.territoryTrendChart({ clock, series: trend, width }); el.innerHTML = r.html; charts.bindCrosshair(el, r.points, showTip, hideTip); }
    else if (name === 'activity') el.innerHTML = charts.activityChart({ ...base, buckets });
    else if (name === 'minutes') el.innerHTML = charts.minutesChart({ ...base, analytics: a });
    else if (name === 'exposure') el.innerHTML = charts.exposureChart({ players: a.players, width });
    else if (name === 'involvement') el.innerHTML = charts.involvementChart({ rows: involvementRows(a), width });
    else if (name === 'goal-strip') el.innerHTML = charts.goalStrip({ goal: a.goalsConceded[Number(el.dataset.goal)], windowMs, matchId, width });
  });
}

function bindTooltips() {
  document.body.appendChild(tipEl);
  const root = document.getElementById('r-content');
  const at = (e) => e.target.closest?.('[data-tip]');
  root.addEventListener('pointermove', (e) => { const m = at(e); if (m) showTip(m.dataset.tip.split('\n'), e.clientX, e.clientY); });
  root.addEventListener('pointerout', (e) => { if (at(e) && !at({ target: e.relatedTarget || document.body })) hideTip(); });
  root.addEventListener('focusin', (e) => {
    const m = e.target.closest?.('[data-tip]') || e.target.querySelector?.('[data-tip]');
    if (!m) return;
    const r = m.getBoundingClientRect();
    showTip(m.dataset.tip.split('\n'), r.left + r.width / 2, r.bottom);
  });
  root.addEventListener('focusout', hideTip);
  let timer;
  window.addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(drawCharts, 150); });
}

async function load() {
  const cut = $('#r-cutoff').val().trim();
  let q = '';
  if (cut) {
    const ms = parseTime(cut);
    if (ms === null) return toast('Cutoff must be a video time like 45:00', 'warning');
    q = `?cutoffMs=${ms}`;
  }
  try {
    // Refetch the match too, so timeline-derived charts agree with the analytics revision.
    const [m, a] = await Promise.all([api('GET', `/api/matches/${matchId}`), api('GET', `/api/matches/${matchId}/analytics${q}`)]);
    match = m;
    render(a);
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
  return undefined;
}

$(async () => {
  await initPage('matches');
  match = await api('GET', `/api/matches/${matchId}`);
  document.title = `${match.title} — Report · Football Analysis`;
  $('#r-title').text(match.title);
  $('#r-sub').text(`${match.teamName} vs ${match.opponent || 'Opponent'}${match.date ? ` · ${match.date}` : ''} · ${match.settings.playersOnPitch} players on the pitch`);
  $('#r-open').attr('href', `/match.html?id=${matchId}`);
  $('#r-highlights').attr('href', `/highlights.html?id=${matchId}`);
  bindTooltips();
  await load();
  $('#r-apply').on('click', load);
  $('#r-cutoff').on('keydown', (e) => { if (e.key === 'Enter') load(); });
  $('.export').on('click', function exp(e) {
    e.preventDefault();
    const params = new URLSearchParams({ format: $(this).data('format') });
    const cut = parseTime($('#r-cutoff').val().trim());
    if (cut !== null) params.set('cutoffMs', String(cut));
    if ($('#r-media-src').is(':checked')) params.set('includeMediaSource', 'true');
    window.location.href = `/api/matches/${matchId}/export?${params}`;
  });
});
