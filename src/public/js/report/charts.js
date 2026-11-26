// Report charts: hand-built SVG, rendered as strings at the container's pixel width.
// Every mark carries a `data-tip` (hover/focus tooltip); the report's tables remain the exact-number view.
// All user text (names, labels) goes through esc(); the tooltip itself is filled with textContent.
import { formatMs } from '/domain/time.js';
import { INVOLVEMENT_ROLES } from '/domain/chartData.js';
import { esc } from '../common.js';

const PERIOD_GAP = 8;
const t = (ms) => formatMs(ms);
const tip = (...lines) => `data-tip="${esc(lines.filter(Boolean).join('\n'))}"`;
const pct = (v) => (v === null || v === undefined ? 'N/A' : `${Math.round(v * 100)}%`);
const seekHref = (matchId, ms) => `/match.html?id=${encodeURIComponent(matchId)}&t=${ms}`;
const svgOpen = (w, h, label) => `<svg class="chart-svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">`;

/** Clock → x for laid-end-to-end periods with a small gap between them. Always pass the periodId. */
function clockScale(clock, x0, x1) {
  const n = clock.segments.length;
  const usable = Math.max(1, x1 - x0 - PERIOD_GAP * Math.max(0, n - 1));
  const k = clock.totalMs > 0 ? usable / clock.totalMs : 0;
  const idx = new Map(clock.segments.map((s, i) => [s.periodId, i]));
  const x = (clockMs, periodId) => x0 + (idx.get(periodId) ?? 0) * PERIOD_GAP + clockMs * k;
  return { x, k };
}

/** Rounded data-end bar: square at the baseline, 4px rounded far end. dir: 'up' | 'down' | 'right' | 'left'. */
function bar(x, y, w, h, dir, attrs = '') {
  const r = Math.min(4, (dir === 'up' || dir === 'down' ? h : w) / 2, (dir === 'up' || dir === 'down' ? w : h) / 2);
  if (w <= 0 || h <= 0) return '';
  let d;
  if (dir === 'up') d = `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  else if (dir === 'down') d = `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`;
  else if (dir === 'right') d = `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
  else d = `M${x + w},${y}H${x + r}Q${x},${y} ${x},${y + r}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w}Z`;
  return `<path d="${d}" ${attrs}/>`;
}

/** Minute ticks + period labels along the clock. */
function clockAxis(clock, sc, y, h, { labels = true } = {}) {
  const stepMin = clock.totalMs <= 30 * 60000 ? 5 : 15;
  const out = [];
  clock.segments.forEach((s, i) => {
    const isLast = i === clock.segments.length - 1;
    const xa = sc.x(s.offsetMs, s.periodId);
    const xb = sc.x(s.offsetMs + s.durationMs, s.periodId);
    out.push(`<line class="axis" x1="${xa}" x2="${xb}" y1="${y + h}" y2="${y + h}"/>`);
    // A tick exactly at a period join belongs to the next period (avoids a doubled label).
    for (let m = Math.ceil(s.offsetMs / 60000 / stepMin) * stepMin; m * 60000 < s.offsetMs + s.durationMs || (isLast && m * 60000 === s.offsetMs + s.durationMs); m += stepMin) {
      const xx = sc.x(m * 60000, s.periodId);
      out.push(`<line class="grid" x1="${xx}" x2="${xx}" y1="${y}" y2="${y + h}"/>`);
      if (labels) out.push(`<text class="tick" x="${xx}" y="${y + h + 13}" text-anchor="middle">${m}'</text>`);
    }
    if (labels) out.push(`<text class="tick strong" x="${xa}" y="${y - 6}">${esc(s.name)}${s.provisional ? ' (open)' : ''}</text>`);
  });
  return out.join('');
}

function legend(items) {
  return `<div class="chart-legend">${items.map(([cls, label, shape = 'rect']) => `<span><i class="key key-${shape} ${cls}"></i>${esc(label)}</span>`).join('')}</div>`;
}

const emptyMsg = (msg) => `<div class="text-muted small py-3">${esc(msg)}</div>`;

// ---------------------------------------------------------------- 1. Match timeline strip
export function timelineChart({ clock, analytics, events, team, opp, matchId, width }) {
  if (!clock.totalMs) return emptyMsg('No covered time yet.');
  const L = 118;
  const R = 12;
  const sc = clockScale(clock, L, width - R);
  const lanes = [
    { key: 'F', label: team, h: 30 },
    { key: 'zone', label: 'Territory', h: 16 },
    { key: 'state', label: 'Match state', h: 16 },
    { key: 'A', label: opp, h: 30 },
  ];
  const top = 26;
  const laneGap = 6;
  let y = top;
  for (const l of lanes) { l.y = y; y += l.h + laneGap; }
  const plotH = y - laneGap - top;
  const H = y + 18;
  const out = [svgOpen(width, H, `Match timeline: ${team} ${analytics.score.for}, ${opp} ${analytics.score.against}`)];
  out.push(clockAxis(clock, sc, top, plotH));
  for (const l of lanes) out.push(`<text class="lane-label" x="${L - 8}" y="${l.y + l.h / 2 + 4}" text-anchor="end">${esc(l.label)}</text>`);

  const band = (lane, ivs, key, labelFor) => {
    for (const iv of ivs) {
      const xa = sc.x(iv.startClockMs, iv.periodId);
      const xb = sc.x(iv.endClockMs, iv.periodId);
      out.push(`<a href="${seekHref(matchId, iv.startMs)}"><rect class="${key}-${esc(iv[key])} mark" x="${xa}" y="${lane.y}" width="${Math.max(0.5, xb - xa)}" height="${lane.h}" ${tip(labelFor(iv[key]), `${t(iv.startClockMs)}–${t(iv.endClockMs)} match clock (${t(iv.endClockMs - iv.startClockMs)})`, 'Click to open in workspace')}/></a>`);
    }
  };
  const zl = { A: `Zone A (${team} half)`, B: 'Zone B (opponent half)', unknown: 'Zone unknown' };
  const sl = { in_play: 'In play', stopped: 'Stopped', unknown: 'State unknown' };
  band(lanes[1], analytics._clockZones, 'zone', (z) => zl[z] || z);
  band(lanes[2], analytics._clockStates, 'state', (s) => sl[s] || s);

  const goalsByEvent = new Map(analytics.goals.map((g) => [g.eventId, g]));
  for (const dir of ['F', 'A']) {
    const lane = lanes.find((l) => l.key === dir);
    const mid = lane.y + lane.h / 2;
    out.push(`<line class="grid" x1="${L}" x2="${width - R}" y1="${mid}" y2="${mid}"/>`);
    const mine = events.filter((e) => e.direction === dir);
    // Draw small ticks first, then shots, then goals on top.
    const rank = (e) => (e.actionCode === 'goal' ? 2 : e.actionCode.startsWith('shot_') ? 1 : 0);
    for (const e of [...mine].sort((a, b) => rank(a) - rank(b))) {
      const xx = sc.x(e.clockMs, e.periodId);
      const tipText = tip(e.actionLabel, `${t(e.clockMs)} match clock · video ${t(e.videoMs)}`, 'Click to open in workspace');
      const r = rank(e);
      let mark;
      if (r === 2) {
        const g = goalsByEvent.get(e.id);
        mark = `<circle class="dir-${dir} ring" cx="${xx}" cy="${mid}" r="6"/>${g ? `<text class="tick strong" x="${xx + 9}" y="${mid + 4}">${g.scoreAfter.for}–${g.scoreAfter.against}</text>` : ''}`;
      } else if (r === 1) {
        mark = `<rect class="dir-${dir}" x="${xx - 1}" y="${mid - 8}" width="2" height="16" rx="1"/>`;
      } else {
        mark = `<rect class="ev-other" x="${xx - 0.75}" y="${mid - 4}" width="1.5" height="8"/>`;
      }
      out.push(`<a href="${seekHref(matchId, e.videoMs)}" class="mark-link"><rect class="hit" x="${xx - 5}" y="${lane.y}" width="10" height="${lane.h}" ${tipText}/>${mark}</a>`);
    }
  }
  out.push('</svg>');
  return out.join('') + legend([
    ['dir-F', `${team} goal`, 'dot'], ['dir-F', `${team} shot`, 'tick'], ['dir-A', `${opp} goal`, 'dot'], ['dir-A', `${opp} shot`, 'tick'], ['ev-other', 'Other event', 'tick'],
    ['zone-A', 'Zone A'], ['zone-B', 'Zone B'], ['zone-unknown', 'Zone unknown'], ['state-in_play', 'In play'], ['state-stopped', 'Stopped'], ['state-unknown', 'State unknown'],
  ]);
}

// ---------------------------------------------------------------- 2. Player minutes (Gantt)
export function minutesChart({ clock, analytics, matchId, width }) {
  if (!clock.totalMs) return emptyMsg('No covered time yet.');
  const played = analytics.players.filter((p) => p.msOn > 0);
  if (!played.length) return emptyMsg('No lineup time recorded.');
  const stints = analytics._clockStints;
  const firstOn = (id) => Math.min(...stints.filter((s) => s.playerId === id).map((s) => s.startClockMs));
  const rows = [...played].sort((a, b) => firstOn(a.playerId) - firstOn(b.playerId) || b.msOn - a.msOn);
  const L = 130;
  const R = 58;
  const rowH = 22;
  const top = 34;
  const sc = clockScale(clock, L, width - R);
  const H = top + rows.length * rowH + 20;
  const out = [svgOpen(width, H, `Minutes on the pitch for ${rows.length} players with goal markers`)];
  out.push(clockAxis(clock, sc, top, rows.length * rowH));
  rows.forEach((p, i) => {
    const yy = top + i * rowH;
    out.push(`<text class="lane-label" x="${L - 8}" y="${yy + rowH / 2 + 4}" text-anchor="end">${esc(p.name)}</text>`);
    out.push(`<text class="tick" x="${width - R + 8}" y="${yy + rowH / 2 + 4}">${t(p.msOn)}</text>`);
    for (const s of stints.filter((x) => x.playerId === p.playerId)) {
      const xa = sc.x(s.startClockMs, s.periodId);
      const xb = sc.x(s.endClockMs, s.periodId);
      out.push(`<rect class="stint mark" x="${xa + 1}" y="${yy + 5}" width="${Math.max(1, xb - xa - 2)}" height="${rowH - 10}" rx="3" ${tip(`${t(s.endClockMs - s.startClockMs)} on`, `${p.name} · slot ${s.slot}`, `${t(s.startClockMs)}–${t(s.endClockMs)} match clock`)} tabindex="0"/>`);
    }
  });
  for (const g of analytics.goals) {
    const c = analytics._goalClock.get(g.eventId);
    if (c === undefined) continue;
    const xx = sc.x(c, g.periodId);
    out.push(`<a href="${seekHref(matchId, g.videoMs)}"><line class="goal-line dir-${g.direction}" x1="${xx}" x2="${xx}" y1="${top - 2}" y2="${top + rows.length * rowH}"/><rect class="hit" x="${xx - 5}" y="${top - 14}" width="10" height="${rows.length * rowH + 14}" ${tip(`${g.direction === 'A' ? 'Goal conceded' : 'Goal scored'} → ${g.scoreAfter.for}–${g.scoreAfter.against}`, `${t(c)} match clock`, 'Click to open in workspace')}/><text class="tick strong" x="${xx}" y="${top - 16}" text-anchor="middle">${g.direction === 'A' ? '▼' : '▲'}</text></a>`);
  }
  out.push('</svg>');
  const unused = analytics.players.filter((p) => p.msOn === 0);
  return out.join('') + legend([['stint', 'On the pitch'], ['dir-F', 'Goal scored (▲)', 'line'], ['dir-A', 'Goal conceded (▼)', 'line']])
    + (unused.length ? `<div class="small text-muted mt-1">Did not play in covered time: ${unused.map((p) => esc(p.name)).join(', ')}</div>` : '');
}

// ---------------------------------------------------------------- 3. Head-to-head mirrored bars
export function headToHeadChart({ rows, team, opp, width }) {
  const labelW = Math.min(190, Math.max(130, width * 0.34));
  const half = (width - labelW) / 2;
  const valW = 26;
  const barMax = half - valW - 6;
  const rowH = 28;
  const top = 22;
  const H = top + rows.length * rowH + 4;
  const cx0 = half;
  const cx1 = half + labelW;
  const out = [svgOpen(width, H, `Head-to-head: ${rows.map((r) => `${r.label} ${r.F}–${r.A}`).join(', ')}`)];
  out.push(`<text class="tick strong" x="${cx0 - 4}" y="12" text-anchor="end">${esc(team)} ◀</text><text class="tick strong" x="${cx1 + 4}" y="12">▶ ${esc(opp)}</text>`);
  rows.forEach((r, i) => {
    const yy = top + i * rowH;
    const max = Math.max(r.F, r.A);
    const wF = max ? (r.F / max) * barMax : 0;
    const wA = max ? (r.A / max) * barMax : 0;
    const by = yy + (rowH - 12) / 2 - 2;
    out.push(`<g ${tip(`${r.F} – ${r.A}${r.unknown ? ` (+${r.unknown} unknown direction)` : ''}`, r.label, r.note)} tabindex="0" class="mark-row"><rect class="hit" x="0" y="${yy}" width="${width}" height="${rowH}"/>`);
    out.push(`<text class="lane-label" x="${(cx0 + cx1) / 2}" y="${by + 10}" text-anchor="middle">${esc(r.label)}${r.unknown ? ` <tspan class="tick">+${r.unknown}?</tspan>` : ''}</text>`);
    out.push(bar(cx0 - wF, by, wF, 12, 'left', 'class="dir-F"'));
    out.push(bar(cx1, by, wA, 12, 'right', 'class="dir-A"'));
    out.push(`<text class="val" x="${cx0 - wF - 5}" y="${by + 10}" text-anchor="end">${r.F}</text><text class="val" x="${cx1 + wA + 5}" y="${by + 10}">${r.A}</text></g>`);
  });
  out.push('</svg>');
  return out.join('') + '<div class="small text-muted">Each row is scaled to its larger value. “+n?” = events with unknown direction (not counted for either side).</div>';
}

// ---------------------------------------------------------------- Shared crosshair for line charts
/** `points`: [{ x, y?: px, lines: [...] }]. Binds a crosshair + tooltip to the svg overlay inside `el`. */
export function bindCrosshair(el, points, showTip, hideTip) {
  const svg = el.querySelector('svg');
  const hair = el.querySelector('.crosshair');
  const dot = el.querySelector('.crosshair-dot');
  const overlay = el.querySelector('.overlay');
  if (!svg || !overlay || !points.length) return;
  const move = (clientX, clientY) => {
    const box = svg.getBoundingClientRect();
    const px = clientX - box.left;
    let best = points[0];
    for (const p of points) if (Math.abs(p.x - px) < Math.abs(best.x - px)) best = p;
    hair.setAttribute('x1', best.x); hair.setAttribute('x2', best.x); hair.classList.remove('hidden');
    if (dot) {
      if (best.y !== undefined && best.y !== null) { dot.setAttribute('cx', best.x); dot.setAttribute('cy', best.y); dot.classList.remove('hidden'); } else dot.classList.add('hidden');
    }
    showTip(best.lines, clientX, clientY);
  };
  overlay.addEventListener('pointermove', (e) => move(e.clientX, e.clientY));
  overlay.addEventListener('pointerleave', () => { hair.classList.add('hidden'); if (dot) dot.classList.add('hidden'); hideTip(); });
}

// ---------------------------------------------------------------- 4. Territory over time
export function territoryTrendChart({ clock, series, width }) {
  if (!clock.totalMs) return { html: emptyMsg('No covered time yet.'), points: [] };
  const L = 44;
  const R = 12;
  const top = 22;
  const h = 150;
  const sc = clockScale(clock, L, width - R);
  const y = (v) => top + (1 - v) * h;
  const out = [svgOpen(width, top + h + 22, 'Rolling 5-minute share of known territory time in Zone B (opponent half)')];
  out.push(clockAxis(clock, sc, top, h));
  for (const v of [0, 0.5, 1]) out.push(`<line class="${v === 0.5 ? 'ref' : 'grid'}" x1="${L}" x2="${width - R}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v * 100}%</text>`);
  const points = [];
  for (const s of series) {
    let run = [];
    const flush = () => {
      if (run.length > 1) {
        const d = run.map((p, i) => `${i ? 'L' : 'M'}${p[0]},${p[1]}`).join('');
        out.push(`<path class="area-B" d="${d}L${run[run.length - 1][0]},${y(0)}L${run[0][0]},${y(0)}Z"/><path class="line-B" d="${d}"/>`);
      } else if (run.length === 1) out.push(`<circle class="line-B-dot" cx="${run[0][0]}" cy="${run[0][1]}" r="2"/>`);
      run = [];
    };
    for (const p of s.points) {
      const xx = sc.x(p.clockMs, s.periodId);
      if (p.shareB === null) { flush(); points.push({ x: xx, y: null, lines: ['No known zone time', `${s.name} · ${t(p.clockMs)} match clock`] }); continue; }
      run.push([xx, y(p.shareB)]);
      points.push({ x: xx, y: y(p.shareB), lines: [`${pct(p.shareB)} in Zone B`, `${pct(1 - p.shareB)} in Zone A`, `5 min to ${t(p.clockMs)} · ${s.name}`] });
    }
    flush();
  }
  out.push(`<line class="crosshair hidden" y1="${top}" y2="${top + h}" /><circle class="crosshair-dot line-B-dot ring hidden" r="4" /><rect class="overlay" x="${L}" y="${top}" width="${width - L - R}" height="${h}"/></svg>`);
  return { html: out.join(''), points };
}

// ---------------------------------------------------------------- 6. Activity histogram
export function activityChart({ clock, buckets, team, opp, width }) {
  if (!clock.totalMs) return emptyMsg('No covered time yet.');
  const L = 44;
  const R = 12;
  const top = 22;
  const halfH = 70;
  const sc = clockScale(clock, L, width - R);
  const max = Math.max(1, ...buckets.map((b) => Math.max(b.F, b.A)));
  const mid = top + halfH;
  const out = [svgOpen(width, top + halfH * 2 + 22, `Logged events per 5 minutes: ${team} above, ${opp} below`)];
  out.push(clockAxis(clock, sc, top, halfH * 2));
  out.push(`<line class="axis" x1="${L}" x2="${width - R}" y1="${mid}" y2="${mid}"/>`);
  out.push(`<text class="tick" x="${L - 6}" y="${top + 4}" text-anchor="end">${max}</text><text class="tick" x="${L - 6}" y="${top + halfH * 2 + 4}" text-anchor="end">${max}</text>`);
  out.push(`<text class="tick strong" x="${L + 4}" y="${top + 10}">▲ ${esc(team)}</text><text class="tick strong" x="${L + 4}" y="${top + halfH * 2 - 3}">▼ ${esc(opp)}</text>`);
  for (const b of buckets) {
    const xa = sc.x(b.startClockMs, b.periodId);
    const xb = sc.x(b.endClockMs, b.periodId);
    const w = Math.min(24, Math.max(2, xb - xa - 4));
    const bx = (xa + xb) / 2 - w / 2;
    const hF = (b.F / max) * (halfH - 4);
    const hA = (b.A / max) * (halfH - 4);
    out.push(`<g ${tip(`${b.F} ${team} · ${b.A} ${opp}${b.other ? ` · ${b.other} other` : ''}`, `${b.periodName} ${t(b.periodFromMs)}–${t(b.periodToMs)}`, `${t(b.startClockMs)}–${t(b.endClockMs)} match clock`)} tabindex="0" class="mark-row"><rect class="hit" x="${xa}" y="${top}" width="${Math.max(1, xb - xa)}" height="${halfH * 2}"/>`);
    out.push(bar(bx, mid - 1 - hF, w, hF, 'up', 'class="dir-F"'));
    out.push(bar(bx, mid + 1, w, hA, 'down', 'class="dir-A"'));
    out.push('</g>');
  }
  out.push('</svg>');
  return out.join('');
}

// ---------------------------------------------------------------- 7. Pre-goal mini strip
export function goalStrip({ goal, windowMs, matchId, width }) {
  if (!goal.preceding.length) return '';
  const L = 22;
  const R = 34;
  const y0 = 30;
  const span = width - L - R;
  const x = (ms) => L + ((ms - (goal.videoMs - windowMs)) / windowMs) * span;
  const out = [svgOpen(width, 52, `Logged events in the ${Math.round(windowMs / 1000)} s before the goal`)];
  out.push(`<line class="axis" x1="${L}" x2="${width - R + 6}" y1="${y0}" y2="${y0}"/>`);
  for (let s = 0; s <= windowMs; s += 5000) {
    const xx = x(goal.videoMs - windowMs + s);
    out.push(`<line class="grid" x1="${xx}" x2="${xx}" y1="${y0 - 3}" y2="${y0 + 3}"/><text class="tick" x="${xx}" y="${y0 + 16}" text-anchor="middle">${s === windowMs ? 'goal' : `−${(windowMs - s) / 1000}s`}</text>`);
  }
  let lastLabelX = -Infinity;
  for (const p of goal.preceding) {
    const xx = x(p.videoMs);
    const cls = p.direction === 'F' || p.direction === 'A' ? `dir-${p.direction}` : 'ev-other';
    const label = p.actionLabel.length > 14 ? `${p.actionLabel.slice(0, 13)}…` : p.actionLabel;
    const showLabel = xx - lastLabelX > 78;
    if (showLabel) lastLabelX = xx;
    out.push(`<a href="${seekHref(matchId, p.videoMs)}"><rect class="hit" x="${xx - 6}" y="0" width="12" height="${y0 + 4}" ${tip(p.actionLabel, `${p.direction} · ${((goal.videoMs - p.videoMs) / 1000).toFixed(1)} s before`, p.players.length ? p.players.map((q) => q.name).join(', ') : '')}/><rect class="${cls}" x="${xx - 1}" y="${y0 - 12}" width="2" height="12" rx="1"/>${showLabel ? `<text class="tick" x="${xx}" y="${y0 - 16}" text-anchor="middle">${esc(label)}</text>` : ''}</a>`);
  }
  out.push(`<circle class="dir-A ring" cx="${x(goal.videoMs)}" cy="${y0}" r="6"/></svg>`);
  return out.join('');
}

// ---------------------------------------------------------------- 8. Score progression
export function scoreChart({ clock, steps, team, opp, matchId, width }) {
  if (!clock.totalMs) return { html: emptyMsg('No covered time yet.'), points: [] };
  const L = 34;
  const R = 12;
  const top = 18;
  const h = 190;
  const sc = clockScale(clock, L, width - R);
  const maxG = Math.max(1, ...steps.map((s) => Math.max(s.for, s.against)));
  const y = (v) => top + h - (v / maxG) * h;
  const out = [svgOpen(width, top + h + 22, `Score progression, final ${team} ${steps.at(-1).for}–${steps.at(-1).against} ${opp}`)];
  out.push(clockAxis(clock, sc, top, h, { labels: true }));
  const tickStep = Math.max(1, Math.ceil(maxG / 4));
  for (let v = 0; v <= maxG; v += tickStep) out.push(`<line class="grid" x1="${L}" x2="${width - R}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`);
  const last = clock.segments.at(-1);
  const xEnd = sc.x(clock.totalMs, last.periodId);
  for (const [key, cls] of [['against', 'A'], ['for', 'F']]) {
    let d = `M${L},${y(0)}`;
    let prev = 0;
    for (const s of steps.slice(1)) {
      const xx = sc.x(s.clockMs, s.goal.periodId);
      d += `H${xx}`;
      if (s[key] !== prev) d += `V${y(s[key])}`;
      prev = s[key];
    }
    d += `H${xEnd}`;
    out.push(`<path class="step dir-${cls}" d="${d}"/>`);
  }
  for (const s of steps.slice(1)) {
    const xx = sc.x(s.clockMs, s.goal.periodId);
    const v = s.goal.direction === 'F' ? s.for : s.against;
    out.push(`<a href="${seekHref(matchId, s.goal.videoMs)}"><circle class="dir-${s.goal.direction} ring" cx="${xx}" cy="${y(v)}" r="4.5"/></a>`);
  }
  const points = [];
  for (const seg of clock.segments) {
    for (let c = seg.offsetMs; c <= seg.offsetMs + seg.durationMs; c += 60000) {
      const st = [...steps].reverse().find((s) => s.clockMs <= c) || steps[0];
      points.push({ x: sc.x(c, seg.periodId), lines: [`${st.for}–${st.against}`, `${team} – ${opp}`, `${t(c)} match clock`] });
    }
  }
  out.push(`<line class="crosshair hidden" y1="${top}" y2="${top + h}" /><rect class="overlay" x="${L}" y="${top}" width="${width - L - R}" height="${h}"/></svg>`);
  return { html: out.join('') + legend([['dir-F', team, 'line'], ['dir-A', opp, 'line']]), points };
}

// ---------------------------------------------------------------- 9. Exposure dot plot (GA per 10 on vs off)
export function exposureChart({ players, width }) {
  const rows = players.filter((p) => p.msOn > 0);
  if (!rows.length) return emptyMsg('No lineup time recorded.');
  const SMALL = 15 * 60000;
  const L = 130;
  const R = 70;
  const rowH = 24;
  const top = 18;
  const vals = rows.flatMap((p) => [p.gaPer10On, p.gaPer10Off]).filter((v) => v !== null);
  const rawMax = Math.max(0.5, ...vals);
  const step = rawMax <= 1 ? 0.25 : rawMax <= 2 ? 0.5 : 1;
  const max = Math.ceil(rawMax / step) * step;
  const x = (v) => L + (v / max) * (width - L - R);
  const H = top + rows.length * rowH + 22;
  const out = [svgOpen(width, H, 'Goals against per 10 minutes, on the pitch versus off, per player')];
  for (let v = 0; v <= max + 1e-9; v += step) out.push(`<line class="grid" x1="${x(v)}" x2="${x(v)}" y1="${top}" y2="${top + rows.length * rowH}"/><text class="tick" x="${x(v)}" y="${top + rows.length * rowH + 14}" text-anchor="middle">${+v.toFixed(2)}</text>`);
  rows.forEach((p, i) => {
    const yy = top + i * rowH + rowH / 2;
    const small = p.msOn < SMALL || p.msOff < SMALL;
    const f = (v) => (v === null ? 'N/A' : v.toFixed(2));
    out.push(`<g class="${small ? 'faded' : ''} mark-row" ${tip(`on ${f(p.gaPer10On)} · off ${f(p.gaPer10Off)} GA/10`, p.name, `${t(p.msOn)} on · ${t(p.msOff)} off${small ? ' · small sample' : ''}`, 'Correlation, not blame')} tabindex="0"><rect class="hit" x="0" y="${yy - rowH / 2}" width="${width}" height="${rowH}"/>`);
    out.push(`<text class="lane-label" x="${L - 8}" y="${yy + 4}" text-anchor="end">${esc(p.name)}</text>`);
    if (p.gaPer10On !== null && p.gaPer10Off !== null) out.push(`<line class="connector" x1="${x(p.gaPer10On)}" x2="${x(p.gaPer10Off)}" y1="${yy}" y2="${yy}"/>`);
    if (p.gaPer10Off !== null) out.push(`<circle class="dot-off" cx="${x(p.gaPer10Off)}" cy="${yy}" r="4.5"/>`);
    if (p.gaPer10On !== null) out.push(`<circle class="dot-on ring" cx="${x(p.gaPer10On)}" cy="${yy}" r="5"/>`);
    const na = [p.gaPer10On === null && 'on N/A', p.gaPer10Off === null && 'off N/A'].filter(Boolean).join(' · ');
    out.push(`<text class="tick" x="${width - R + 6}" y="${yy + 4}">${na || (small ? 'small sample' : '')}</text></g>`);
  });
  out.push('</svg>');
  return out.join('') + legend([['dot-on', 'GA/10 while on', 'dot'], ['dot-off', 'GA/10 while off', 'ring']])
    + '<div class="small text-muted">Observational correlation, not blame. Faded rows have under 15 minutes on or off — too little time to read anything into. N/A = zero denominator.</div>';
}

// ---------------------------------------------------------------- 10. Involvement stacked bars
const ROLE_LABEL = { performer: 'Performer', recipient: 'Recipient', direct_contributor: 'Direct contributor', indirect_contributor: 'Indirect contributor', involved_unspecified: 'Involved (unspecified)' };
export function involvementChart({ rows, width }) {
  if (!rows.length) return emptyMsg('No player involvement recorded.');
  const L = 130;
  const R = 40;
  const rowH = 24;
  const max = Math.max(...rows.map((r) => r.total));
  const k = (width - L - R) / max;
  const H = rows.length * rowH + 4;
  const out = [svgOpen(width, H, 'Recorded involvement roles per player')];
  rows.forEach((r, i) => {
    const yy = i * rowH + 6;
    out.push(`<text class="lane-label" x="${L - 8}" y="${yy + 10}" text-anchor="end">${esc(r.name)}</text>`);
    let xx = L;
    const segs = r.counts.map((c, j) => ({ c, j })).filter((s) => s.c > 0);
    segs.forEach((s, n) => {
      const w = s.c * k - (n < segs.length - 1 ? 2 : 0);
      const attrs = `class="role-${s.j} mark" ${tip(`${s.c}`, `${r.name} · ${ROLE_LABEL[INVOLVEMENT_ROLES[s.j]]}`)} tabindex="0"`;
      out.push(n === segs.length - 1 ? bar(xx, yy, Math.max(1, w), 12, 'right', attrs) : `<rect x="${xx}" y="${yy}" width="${Math.max(1, w)}" height="12" ${attrs}/>`);
      xx += s.c * k;
    });
    out.push(`<text class="val" x="${xx + 6}" y="${yy + 10}">${r.total}</text>`);
  });
  out.push('</svg>');
  return out.join('') + legend(INVOLVEMENT_ROLES.map((role, j) => [`role-${j}`, ROLE_LABEL[role]]));
}
