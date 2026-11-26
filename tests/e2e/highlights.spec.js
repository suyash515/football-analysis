// Player highlights page: choose a player, see only their explicitly recorded events as clips,
// play a clip, auto-advance to the next one, filter, and deep-link with ?player=.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { ensureFixtures } from '../fixtures.js';

const fx = ensureFixtures();
const S = 1000;
let csrf;
let matchId;
let players;

async function apiCall(request, method, url, data) {
  const res = await request.fetch(url, { method, headers: { 'x-csrf-token': csrf }, ...(data !== undefined ? { data } : {}) });
  const body = await res.json().catch(() => null);
  if (!res.ok()) throw new Error(`${method} ${url} → ${res.status()} ${JSON.stringify(body)}`);
  return body;
}

test.beforeAll(async ({ request }) => {
  csrf = (await (await request.get('/api/auth/session')).json()).csrfToken;
  const up = await request.post('/api/media/uploads', {
    headers: { 'x-csrf-token': csrf },
    multipart: { file: { name: 'long.mp4', mimeType: 'video/mp4', buffer: fs.readFileSync(fx.long) } },
  });
  expect(up.status()).toBe(201);
  const mediaId = (await up.json()).media._id;
  const team = await apiCall(request, 'POST', '/api/teams', { name: 'Reel Town' });
  players = [];
  for (const [i, n] of ['Ava', 'Ben', 'Cleo', 'Dan', 'Eli', 'Fay'].entries()) {
    players.push(await apiCall(request, 'POST', '/api/players', { teamId: team._id, displayName: n, shirtNumber: i + 1 }));
  }
  const match = await apiCall(request, 'POST', '/api/matches', {
    title: 'Reel Town vs Rovers', teamId: team._id, opponent: 'Rovers', playersOnPitch: 5, mediaId,
    startingLineup: players.slice(0, 5).map((p) => p._id), substitutes: [players[5]._id],
    firstPeriod: { name: 'First half', startVideoMs: 10 * S, initialZone: 'A', initialMatchState: 'in_play' },
  });
  matchId = match._id;
  const base = `/api/matches/${matchId}`;
  const p1 = (await apiCall(request, 'GET', base)).periods[0].id;
  const ev = (sec, actionCode, direction, involved = []) => apiCall(request, 'POST', `${base}/events`, { periodId: p1, rawVideoMs: sec * S, timestampMode: 'exact', actionCode, direction, players: involved });
  const ava = players[0]._id;
  await ev(30, 'pass_successful', 'F', [{ playerId: ava, role: 'performer' }]);
  await ev(60, 'shot_on_target', 'F', [{ playerId: ava, role: 'performer' }]);
  await ev(62, 'goal', 'F', [{ playerId: ava, role: 'performer' }, { playerId: players[1]._id, role: 'recipient' }]);
  await ev(120, 'foul', 'A'); // nobody recorded
  await ev(200, 'goal', 'A', [{ playerId: ava, role: 'indirect_contributor' }]);
});

const hl = (page) => page.evaluate(() => window.__faHighlights.state());
const vt = (page) => page.evaluate(() => document.getElementById('video').currentTime);

test('builds, plays and auto-advances a player highlight reel', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await page.goto(`/highlights.html?id=${matchId}`);
  await expect(page.locator('#hl-list')).toContainText('Choose a player');
  await expect(page.locator('#hl-player option', { hasText: 'Ava' })).toHaveText('1. Ava — 4 events');
  await expect(page.locator('#hl-player option', { hasText: 'Cleo' })).toHaveText('3. Cleo — 0 events');

  await page.selectOption('#hl-player', players[0]._id);
  await expect(page).toHaveURL(new RegExp(`player=${players[0]._id}`));
  // 4 events, shot + goal merged into one clip → 3 clips; default 5 s before / 5 s after.
  expect((await hl(page)).clips).toEqual([
    { startMs: 25000, endMs: 35000, events: 1 },
    { startMs: 55000, endMs: 67000, events: 2 },
    { startMs: 195000, endMs: 205000, events: 1 },
  ]);

  // Clicking one event plays only event ±5 s, then pauses: no run-on into later footage or clips.
  await page.locator('video').evaluate((v) => { v.muted = true; });
  await page.locator('.hl-ev', { hasText: 'Successful pass' }).click();
  await expect.poll(() => vt(page), { timeout: 10000 }).toBeGreaterThanOrEqual(25);
  await expect(page.locator('.hl-ev.current')).toContainText('Successful pass');
  await expect.poll(() => page.evaluate(() => document.getElementById('video').paused), { timeout: 20000 }).toBe(true);
  let t = await vt(page);
  expect(t).toBeGreaterThanOrEqual(34.9);
  expect(t).toBeLessThan(35.6);
  expect((await hl(page)).cur).toBe(0);
  // The goal inside the merged shot+goal clip: plays 57–67 s only (goal at 62 s), not the clip's 55 s start.
  await page.locator('.hl-ev', { hasText: 'Goal' }).first().click();
  await expect.poll(() => vt(page), { timeout: 10000 }).toBeGreaterThanOrEqual(57);
  expect(await vt(page)).toBeLessThan(60);
  await expect.poll(() => page.evaluate(() => document.getElementById('video').paused), { timeout: 20000 }).toBe(true);
  t = await vt(page);
  expect(t).toBeGreaterThanOrEqual(66.9);
  expect(t).toBeLessThan(67.6);
  expect((await hl(page)).cur).toBe(1);
  await expect(page.locator('.hl-clip')).toHaveCount(3);
  await expect(page.locator('.hl-seg')).toHaveCount(3);
  await expect(page.locator('.hl-clip').nth(1)).toContainText('Shot on target');
  await expect(page.locator('.hl-clip').nth(1)).toContainText('Goal');
  await expect(page.locator('.hl-clip').nth(2)).toContainText('Indirect contributor');

  // Shorter clips so auto-advance happens quickly: 1 s before, 1 s after.
  await page.fill('#hl-lead', '1');
  await page.locator('#hl-lead').dispatchEvent('change');
  await page.fill('#hl-trail', '1');
  await page.locator('#hl-trail').dispatchEvent('change');
  expect((await hl(page)).clips[0]).toEqual({ startMs: 29000, endMs: 31000, events: 1 });

  await page.locator('#hl-reel .hl-seg').first().click(); // the reel bar auto-advances
  await expect.poll(async () => (await hl(page)).cur).toBe(0);
  await expect.poll(() => vt(page), { timeout: 10000 }).toBeGreaterThanOrEqual(29);
  // Plays past the end of clip 1 and jumps to clip 2 (59–63 s), skipping the footage in between.
  await expect.poll(async () => (await hl(page)).cur, { timeout: 15000 }).toBe(1);
  const t2 = await vt(page);
  expect(t2).toBeGreaterThanOrEqual(59);
  expect(t2).toBeLessThan(64);
  await expect(page.locator('.hl-clip.current')).toHaveAttribute('data-i', '1');

  // Keyboard: N = next clip, Space = pause.
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('n');
  await expect.poll(async () => (await hl(page)).cur).toBe(2);
  await expect.poll(() => vt(page)).toBeGreaterThanOrEqual(199);
  await page.keyboard.press(' ');
  await expect.poll(() => page.evaluate(() => document.getElementById('video').paused)).toBe(true);

  // Role filter: only the recipient event for Ben, only indirect for Ava.
  await page.selectOption('#hl-role', 'indirect_contributor');
  expect((await hl(page)).clips).toEqual([{ startMs: 199000, endMs: 201000, events: 1 }]);
  await page.selectOption('#hl-role', '');
  await page.selectOption('#hl-action', 'goal');
  expect((await hl(page)).clips.length).toBe(2);

  // A player with no recorded involvement gets an explanation, not on-pitch footage.
  await page.selectOption('#hl-action', '');
  await page.selectOption('#hl-player', players[2]._id);
  await expect(page.locator('#hl-list')).toContainText('No events record');
  expect((await hl(page)).clips).toEqual([]);

  expect(errors).toEqual([]);
});

test('deep link opens the chosen player directly; report and workspace link to the page', async ({ page }) => {
  await page.goto(`/highlights.html?id=${matchId}&player=${players[1]._id}`);
  await expect(page.locator('#hl-player')).toHaveValue(players[1]._id);
  await expect(page.locator('.hl-clip')).toHaveCount(1);
  await expect(page.locator('.hl-clip')).toContainText('Recipient');
  await page.goto(`/report.html?id=${matchId}`);
  await expect(page.locator('#r-highlights')).toHaveAttribute('href', `/highlights.html?id=${matchId}`);
  await page.goto(`/match.html?id=${matchId}`);
  await expect(page.locator('#link-highlights')).toHaveAttribute('href', `/highlights.html?id=${matchId}`);
});
