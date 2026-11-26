// Report charts: a two-half match built through the API renders every chart, tooltips work, no console errors.
import { test, expect } from '@playwright/test';

const MIN = 60000;
let csrf;
let matchId;

async function apiCall(request, method, url, data) {
  const res = await request.fetch(url, { method, headers: { 'x-csrf-token': csrf }, ...(data !== undefined ? { data } : {}) });
  const body = await res.json().catch(() => null);
  if (!res.ok()) throw new Error(`${method} ${url} → ${res.status()} ${JSON.stringify(body)}`);
  return body;
}

test.beforeAll(async ({ request }) => {
  csrf = (await (await request.get('/api/auth/session')).json()).csrfToken;
  const team = await apiCall(request, 'POST', '/api/teams', { name: 'Chart City' });
  const players = [];
  for (const [i, n] of ['Ava', 'Ben', 'Cleo', 'Dan', 'Eli', 'Fay', 'Gus', 'Hana'].entries()) {
    players.push(await apiCall(request, 'POST', '/api/players', { teamId: team._id, displayName: n, shirtNumber: i + 1 }));
  }
  const match = await apiCall(request, 'POST', '/api/matches', {
    title: 'Chart City vs Rovers', teamId: team._id, opponent: 'Rovers', playersOnPitch: 6,
    startingLineup: players.slice(0, 6).map((p) => p._id), substitutes: players.slice(6).map((p) => p._id),
    firstPeriod: { name: 'First half', startVideoMs: 0, initialZone: 'A', initialMatchState: 'in_play' },
  });
  matchId = match._id;
  const base = `/api/matches/${matchId}`;
  const p1 = (await apiCall(request, 'GET', base)).periods[0].id;
  const ev = (periodId, min, actionCode, direction, extra = {}) => apiCall(request, 'POST', `${base}/events`, { periodId, rawVideoMs: Math.round(min * MIN), timestampMode: 'exact', actionCode, direction, players: [], ...extra });
  const zone = (periodId, min, z) => apiCall(request, 'POST', `${base}/zones`, { periodId, rawVideoMs: Math.round(min * MIN), timestampMode: 'exact', zone: z });
  const state = (periodId, min, s) => apiCall(request, 'POST', `${base}/match-state`, { periodId, rawVideoMs: Math.round(min * MIN), timestampMode: 'exact', state: s });

  for (const [m, z] of [[4, 'B'], [9, 'A'], [14, 'B'], [22, 'unknown'], [24, 'A'], [33, 'B'], [40, 'A']]) await zone(p1, m, z);
  await ev(p1, 3, 'pass_successful', 'F', { players: [{ playerId: players[1]._id, role: 'performer' }] });
  await ev(p1, 6, 'shot_off_target', 'F', { players: [{ playerId: players[4]._id, role: 'performer' }] });
  const shot = await ev(p1, 11.5, 'shot_on_target', 'F', { players: [{ playerId: players[4]._id, role: 'performer' }] });
  await ev(p1, 12, 'goal', 'F', { relatedEventId: shot.record?.id ?? null, players: [{ playerId: players[4]._id, role: 'performer' }, { playerId: players[2]._id, role: 'recipient' }] });
  await state(p1, 12.8, 'in_play');
  await ev(p1, 17, 'foul', 'A');
  await ev(p1, 19, 'corner', 'F');
  await ev(p1, 26, 'ball_lost', 'F', { players: [{ playerId: players[0]._id, role: 'performer' }] });
  await ev(p1, 29.7, 'shot_blocked', 'A');
  await ev(p1, 29.85, 'interception', 'F', { players: [{ playerId: players[3]._id, role: 'performer' }] });
  await ev(p1, 30, 'goal', 'A', { players: [{ playerId: players[0]._id, role: 'indirect_contributor' }] });
  await state(p1, 31, 'in_play');
  await ev(p1, 36, 'pass_bad', 'F');
  await ev(p1, 38, 'foul', 'unknown');
  await apiCall(request, 'POST', `${base}/periods/${p1}/end`, { rawVideoMs: 45 * MIN, timestampMode: 'exact' });

  const p2 = (await apiCall(request, 'POST', `${base}/periods`, { name: 'Second half', startVideoMs: 50 * MIN, initialZone: 'B', initialMatchState: 'in_play' })).period?.id
    ?? (await apiCall(request, 'GET', base)).periods[1].id;
  for (const [m, z] of [[56, 'A'], [63, 'B'], [72, 'A'], [85, 'B']]) await zone(p2, m, z);
  await ev(p2, 58, 'shot_off_target', 'A');
  await ev(p2, 66, 'corner', 'A');
  await apiCall(request, 'POST', `${base}/substitutions`, { periodId: p2, rawVideoMs: 70 * MIN, timestampMode: 'exact', changes: [{ slot: 3, outPlayerId: players[2]._id, inPlayerId: players[6]._id }] });
  await ev(p2, 78, 'ball_lost', 'F');
  await ev(p2, 79.6, 'shot_on_target', 'A');
  await ev(p2, 79.9, 'shot_on_target', 'A');
  await ev(p2, 80, 'goal', 'A', { players: [{ playerId: players[1]._id, role: 'direct_contributor' }] });
  await state(p2, 81, 'in_play');
  await ev(p2, 87.5, 'goal', 'F', { players: [{ playerId: players[6]._id, role: 'performer' }] });
  await state(p2, 88.2, 'in_play');
  await apiCall(request, 'POST', `${base}/periods/${p2}/end`, { rawVideoMs: 95 * MIN, timestampMode: 'exact' });
});

test('report renders every chart with tooltips and no errors', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`/report.html?id=${matchId}`);
  await expect(page.locator('.big-score')).toHaveText('2 – 2');
  for (const name of ['timeline', 'h2h', 'score', 'trend', 'activity', 'minutes', 'exposure', 'involvement']) {
    await expect(page.locator(`[data-chart="${name}"] svg`), name).toHaveCount(1);
  }
  // Pre-goal strips only where events were logged in the window (both goals here).
  await expect(page.locator('[data-chart="goal-strip"] svg')).toHaveCount(2);
  await expect(page.locator('.stat-tile')).toHaveCount(5);
  // Timeline: 4 goals, one link per mark back into the workspace.
  await expect(page.locator('[data-chart="timeline"] circle.ring')).toHaveCount(4);
  // Minutes Gantt: stints are per period — 6 in H1, 5 unchanged + Cleo off + Gus on in H2. Hana never came on.
  await expect(page.locator('[data-chart="minutes"] rect.stint')).toHaveCount(13);
  await expect(page.locator('[data-chart="minutes"]')).toContainText('Did not play in covered time: Hana');

  await page.locator('[data-chart="h2h"] .mark-row').first().hover();
  await expect(page.locator('.chart-tip')).toBeVisible();
  await expect(page.locator('.chart-tip .tip-value')).toHaveText('2 – 2');
  await page.locator('[data-chart="trend"]').scrollIntoViewIfNeeded();
  const box = await page.locator('[data-chart="trend"] .overlay').boundingBox();
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2);
  await expect(page.locator('.chart-tip .tip-value')).toContainText('% in Zone B');

  if (process.env.REPORT_SCREENSHOT) await page.screenshot({ path: process.env.REPORT_SCREENSHOT, fullPage: true });
  expect(errors).toEqual([]);
});
