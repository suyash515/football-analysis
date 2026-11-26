// Browser tests: keyboard + video workflows (K01–K04, T02, T04, V05, Z/M, L, undo, reports).
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { ensureFixtures } from '../fixtures.js';

const fx = ensureFixtures();
let csrf;
let matchId;
let mediaId;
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
  mediaId = (await up.json()).media._id;
  const team = await apiCall(request, 'POST', '/api/teams', { name: 'Harbour Athletic' });
  players = [];
  for (const [i, n] of ['Ava', 'Ben', 'Cleo', 'Dan', 'Eli', 'Fay', 'Gus', 'Hana'].entries()) {
    players.push(await apiCall(request, 'POST', '/api/players', { teamId: team._id, displayName: n, shirtNumber: i + 1 }));
  }
  const match = await apiCall(request, 'POST', '/api/matches', {
    title: 'Harbour Athletic vs Rivals', teamId: team._id, opponent: 'Rivals', date: '2026-11-22', playersOnPitch: 6,
    startingLineup: players.slice(0, 6).map((p) => p._id), substitutes: players.slice(6).map((p) => p._id), mediaId,
  });
  matchId = match._id;
});

const ws = (page) => page.evaluate(() => window.__faWorkspace.state());
const video = (page) => page.evaluate(() => { const v = document.getElementById('video'); return { t: v.currentTime, paused: v.paused, rate: v.playbackRate, ready: v.readyState }; });
async function seekTo(page, seconds) {
  await page.evaluate((s) => new Promise((resolve) => {
    const v = document.getElementById('video');
    v.pause();
    v.addEventListener('seeked', () => resolve(), { once: true });
    v.currentTime = s;
  }), seconds);
}
async function settled(page) {
  await expect.poll(async () => (await ws(page)).queue, { timeout: 10000 }).toBe(0);
}
async function openWorkspace(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`/match.html?id=${matchId}`);
  await expect.poll(async () => (await video(page)).ready, { timeout: 20000 }).toBeGreaterThanOrEqual(1);
  await page.locator('body').click({ position: { x: 5, y: 5 } }); // focus document, not an input
  return errors;
}

test('V05/K01: video loads, Space toggles, all six speeds, arrow seeking; speed survives seeking', async ({ page }) => {
  const errors = await openWorkspace(page);
  await page.keyboard.press('Space');
  await expect.poll(async () => (await video(page)).paused).toBe(false);
  await page.keyboard.press('Space');
  await expect.poll(async () => (await video(page)).paused).toBe(true);

  // Up/Down step through exactly 0.25, 0.5, 1, 1.25, 1.5, 2.
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowDown');
  expect((await video(page)).rate).toBe(0.25);
  const seen = [0.25];
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('ArrowUp');
    seen.push((await video(page)).rate);
  }
  expect(seen).toEqual([0.25, 0.5, 1, 1.25, 1.5, 2, 2]);
  await expect(page.locator('#rate-display')).toHaveText('2×');
  for (const r of [0.25, 0.5, 1, 1.25, 1.5, 2]) {
    await page.click(`#rate-group [data-rate="${r}"]`);
    expect((await video(page)).rate).toBe(r);
  }
  await page.locator('body').click({ position: { x: 5, y: 5 } });

  // Far seek ahead and back (V05) and arrow keys; speed preserved after seeking.
  await seekTo(page, 800);
  expect(Math.round((await video(page)).t)).toBe(800);
  await seekTo(page, 30);
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => Math.round((await video(page)).t)).toBe(35);
  await page.keyboard.press('Shift+ArrowLeft');
  await expect.poll(async () => Math.round((await video(page)).t)).toBe(34);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => Math.round((await video(page)).t)).toBe(29);
  expect((await video(page)).rate).toBe(2);
  // Plays at 2x for real.
  await page.keyboard.press('Space');
  await page.waitForTimeout(1000);
  await page.keyboard.press('Space');
  const t = (await video(page)).t;
  expect(t).toBeGreaterThan(30);
  expect(errors).toEqual([]);
});

test('Period start, T02/K03 letter = F, Shift = A, shared pause timestamp; inputs, repeats and modifiers ignored', async ({ page }) => {
  const errors = await openWorkspace(page);
  await seekTo(page, 10);
  await page.click('#b-start-period');
  await page.selectOption('#pm-zone', 'A');
  await page.click('#pm-save');
  await expect(page.locator('#period-modal')).toBeHidden();
  await settled(page);
  expect((await ws(page)).periods[0].startVideoMs).toBe(10000);

  // Pause at 01:27 (87 s) → corrected 01:26.
  await seekTo(page, 87);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('KeyS'); // shot on target, F → player chooser
  await expect(page.locator('#pick-modal')).toBeVisible();
  await expect(page.locator('#pick-title')).toContainText('Shot on target · F');
  await page.keyboard.press('Digit3'); // slot 3 = Cleo, saved as performer
  await expect(page.locator('#pick-modal')).toBeHidden();
  await page.keyboard.press('Shift+KeyW'); // shot off target, A → opponent attempt, no chooser
  await expect(page.locator('#pick-modal')).toBeHidden();
  // Esc in the chooser cancels the tag entirely.
  await page.keyboard.press('KeyT');
  await expect(page.locator('#pick-modal')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#pick-modal')).toBeHidden();
  await settled(page);
  let s = await ws(page);
  const ev = s.timeline.filter((r) => r.kind === 'event');
  expect(ev.map((r) => [r.actionCode, r.direction, r.rawVideoMs, r.videoMs])).toEqual([['shot_on_target', 'F', 87000, 86000], ['shot_off_target', 'A', 87000, 86000]]);
  expect(ev[0].players).toEqual([{ playerId: players[2]._id, role: 'performer' }]);
  expect(ev[1].players).toEqual([]);

  // Auto-repeat ignored; Ctrl/Alt combos ignored; typing in an input does not tag.
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyT', key: 't', repeat: true, bubbles: true })));
  await page.keyboard.press('Control+KeyT').catch(() => {});
  await page.keyboard.press('Alt+KeyR');
  await page.click('#f-lineup'); // a checkbox: still not editable text
  await page.locator('#seek').focus();
  await page.click('#b-note');
  await expect(page.locator('#note-text')).toBeFocused();
  await page.fill('#note-text', 'Press high G S W'); // letters typed in the note must not tag
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('#note-modal')).toBeHidden();
  await settled(page);
  s = await ws(page);
  expect(s.timeline.filter((r) => r.kind === 'event').map((r) => r.actionCode)).toEqual(['shot_on_target', 'shot_off_target', 'tactical_note']);
  expect(s.timeline.find((r) => r.actionCode === 'tactical_note').notes).toBe('Press high G S W');
  expect(errors).toEqual([]);
});

test('K02/L01: numpad selects slot occupant incl. after substitution and backward seek; Numpad0 clears; selection attaches only to F actions', async ({ page }) => {
  await openWorkspace(page);
  await seekTo(page, 120);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Numpad2');
  expect((await ws(page)).selectedPlayerId).toBe(players[1]._id);
  await page.keyboard.press('KeyP'); // bad pass F → chooser with Ben highlighted; Enter keeps him
  await expect(page.locator('#pick-slots .slot-btn.selected')).toContainText('Ben');
  await page.keyboard.press('Enter');
  await expect(page.locator('#pick-modal')).toBeHidden();
  await page.keyboard.press('Shift+KeyP'); // bad pass A → no player
  await settled(page);
  let tl = (await ws(page)).timeline.filter((r) => r.actionCode === 'pass_bad');
  expect(tl[0].players).toEqual([{ playerId: players[1]._id, role: 'performer' }]);
  expect(tl[1].players).toEqual([]);

  // Substitution at 02:30: slot 2 Ben → Gus (dialog shows lineup at the tagging time).
  await seekTo(page, 151);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('KeyU');
  await expect(page.locator('#sub-modal')).toBeVisible();
  await page.selectOption('.sub-in[data-slot="2"]', players[6]._id);
  await page.click('#sub-save');
  await settled(page);
  tl = (await ws(page)).timeline;
  const sub = tl.find((r) => r.kind === 'substitution');
  expect(sub.videoMs).toBe(150000);
  expect(sub.changes).toEqual([{ slot: 2, outPlayerId: players[1]._id, inPlayerId: players[6]._id }]);

  // Ben was selected: no longer on the pitch after the sub → selection cleared, not transferred.
  await seekTo(page, 200);
  await expect.poll(async () => (await ws(page)).selectedPlayerId).toBe(null);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Numpad2');
  expect((await ws(page)).selectedPlayerId).toBe(players[6]._id);
  await seekTo(page, 100); // backward seek → historical lineup
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Numpad2');
  expect((await ws(page)).selectedPlayerId).toBe(players[1]._id);
  await page.keyboard.press('Numpad0');
  expect((await ws(page)).selectedPlayerId).toBe(null);
  await expect(page.locator('.slot-btn').nth(1)).toContainText('Ben');
});

test('Z/M/K04: backquote toggles zone, Shift+backquote = Unknown; restart; Tab keeps focus navigation; focus mode Tab toggles zone', async ({ page }) => {
  await openWorkspace(page);
  await seekTo(page, 300);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Backquote'); // A → B
  await settled(page);
  await page.keyboard.press('Shift+Backquote'); // → unknown (same time → appears later in sequence)
  await settled(page);
  let zones = (await ws(page)).timeline.filter((r) => r.kind === 'zone');
  expect(zones.map((z) => z.zone)).toEqual(['B', 'unknown']);
  // From Unknown the toggle asks for an explicit zone.
  await seekTo(page, 320);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Backquote');
  await expect(page.locator('#zone-modal')).toBeVisible();
  await page.keyboard.press('KeyA');
  await settled(page);
  zones = (await ws(page)).timeline.filter((r) => r.kind === 'zone');
  expect(zones.at(-1).zone).toBe('A');
  await expect(page.locator('#ov-zone')).toHaveText('Zone A');

  // Goal stops match state; video play does not restart it; A = play restart.
  await seekTo(page, 341);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Shift+KeyG');
  await settled(page);
  await seekTo(page, 345);
  await expect(page.locator('#ov-state')).toHaveText('Stopped');
  await page.keyboard.press('Space');
  await page.waitForTimeout(400);
  await page.keyboard.press('Space');
  await expect(page.locator('#ov-state')).toHaveText('Stopped');
  await page.keyboard.press('KeyA');
  await settled(page);
  await expect(page.locator('#ov-state')).toHaveText('In play');

  // Tab moves focus normally (not intercepted).
  await page.locator('#b-play').focus();
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement.id)).toBe('b-fwd1');
  // Focus mode: Tab toggles zone; Esc exits.
  await page.check('#focus-mode');
  await seekTo(page, 360);
  const before = (await ws(page)).timeline.filter((r) => r.kind === 'zone').length;
  await page.keyboard.press('Tab');
  await settled(page);
  expect((await ws(page)).timeline.filter((r) => r.kind === 'zone').length).toBe(before + 1);
  await page.keyboard.press('Escape');
  await expect(page.locator('#focus-banner')).toBeHidden();
});

test('T04: clicking a record pauses and seeks to its corrected time without creating a tag; exact mode avoids double correction; Backspace undo', async ({ page }) => {
  await openWorkspace(page);
  const count = (await ws(page)).timeline.length;
  const target = (await ws(page)).timeline.find((r) => r.actionCode === 'shot_on_target');
  await page.locator(`#log-rows tr[data-id="${target.id}"] td`).first().click();
  await expect.poll(async () => Math.round((await video(page)).t * 1000)).toBe(target.videoMs);
  expect((await video(page)).paused).toBe(true);
  expect((await ws(page)).timeline.length).toBe(count);

  await page.check('#exact-mode');
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('KeyR'); // ball recovered, exact at the reviewed frame
  await page.keyboard.press('Numpad0'); // chooser: no player
  await settled(page);
  const rec = (await ws(page)).timeline.find((r) => r.actionCode === 'ball_recovered');
  expect(rec.videoMs).toBe(target.videoMs);
  expect(rec.timestampMode).toBe('exact');
  await page.uncheck('#exact-mode');

  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Backspace');
  await settled(page);
  expect((await ws(page)).timeline.some((r) => r.actionCode === 'ball_recovered')).toBe(false);
  await expect(page.locator('#h-reviewing')).toBeVisible(); // tagging before the latest record
});

test('Edit dialog updates direction/roles/notes and survives reload; period end via Z; reports render', async ({ page }) => {
  await openWorkspace(page);
  const goal = (await ws(page)).timeline.find((r) => r.actionCode === 'goal');
  await page.locator(`#log-rows tr[data-id="${goal.id}"] .edit-rec`).click();
  await expect(page.locator('#edit-modal')).toBeVisible();
  await page.click('#edit-body .add-role');
  await page.selectOption('#er-roles .role-row >> nth=0 >> .er-player', players[2]._id);
  await page.selectOption('#er-roles .role-row >> nth=0 >> .er-role', 'direct_contributor');
  await page.fill('#er-notes', 'Lost marking at the back post, café "x", 1,2');
  await page.click('#edit-save');
  await expect(page.locator('#edit-modal')).toBeHidden();
  await settled(page);

  await seekTo(page, 600);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('KeyZ');
  await expect(page.locator('#end-modal')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.locator('#end-modal')).toBeHidden();
  await settled(page);
  expect((await ws(page)).periods[0].endVideoMs).toBe(600000);

  await page.reload();
  await expect.poll(async () => (await video(page)).ready, { timeout: 20000 }).toBeGreaterThanOrEqual(1);
  const g = (await ws(page)).timeline.find((r) => r.id === goal.id);
  expect(g.players).toEqual([{ playerId: players[2]._id, role: 'direct_contributor' }]);
  expect(g.notes).toBe('Lost marking at the back post, café "x", 1,2');

  await page.goto(`/report.html?id=${matchId}`);
  await expect(page.locator('.big-score')).toHaveText('0 – 1');
  await expect(page.getByText('Player exposure')).toBeVisible();
  await expect(page.locator('.matrix td.on')).toHaveCount(6);
});

test('P03: network/server failure keeps the tag visibly unsaved; retry saves exactly once', async ({ page }) => {
  await openWorkspace(page);
  const before = (await ws(page)).timeline.filter((r) => r.actionCode === 'interception').length;
  await page.route('**/api/matches/*/events', (route) => route.abort('connectionfailed'));
  await seekTo(page, 500);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('KeyI');
  await page.keyboard.press('Digit0'); // chooser: no player
  await expect(page.locator('#failed-bar')).toBeVisible();
  await expect(page.locator('#failed-bar')).toContainText('Interception');
  await expect(page.locator('#h-save')).toContainText('1 unsaved');
  await expect(page.locator('#log-rows tr.failed')).toHaveCount(1);
  // A server error (500) is also kept for retry.
  await page.unroute('**/api/matches/*/events');
  await page.route('**/api/matches/*/events', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"INTERNAL_ERROR","message":"Database unavailable"}}' }));
  await page.click('#q-retry');
  await expect(page.locator('#failed-bar')).toContainText('Database unavailable');
  await page.unroute('**/api/matches/*/events');
  await page.click('#q-retry');
  await settled(page);
  await expect(page.locator('#failed-bar')).toBeHidden();
  await expect(page.locator('#h-save')).toContainText('Saved');
  expect((await ws(page)).timeline.filter((r) => r.actionCode === 'interception').length).toBe(before + 1);
  // Reload: persisted exactly once.
  await page.reload();
  await expect.poll(async () => (await video(page)).ready, { timeout: 20000 }).toBeGreaterThanOrEqual(1);
  expect((await ws(page)).timeline.filter((r) => r.actionCode === 'interception').length).toBe(before + 1);
});
