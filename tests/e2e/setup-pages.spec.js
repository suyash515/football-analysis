// UI walkthrough: team + players → actions page → match setup with upload → workspace → home list.
import { test, expect } from '@playwright/test';
import { ensureFixtures } from '../fixtures.js';

const fx = ensureFixtures();

test('create a team, players and a 5-a-side match entirely through the UI', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await page.goto('/teams.html');
  await page.fill('#team-name', 'Meadow United');
  await page.click('#team-form button[type=submit]');
  await expect(page.locator('#players-title')).toHaveText('Players — Meadow United');
  for (const [i, n] of ['Olu', 'Pia', 'Quinn', 'Rae', 'Sol', 'Tao', 'Uma'].entries()) {
    await page.fill('#p-number', String(i + 1));
    await page.fill('#p-name', n);
    await page.click('#player-form button[type=submit]');
    await expect(page.locator('#player-rows tr')).toHaveCount(i + 1);
  }

  await page.goto('/actions.html');
  await expect(page.locator('#action-rows tr')).toHaveCount(26);
  await expect(page.locator('#shortcut-map')).toContainText('Toggle zone A ↔ B');

  await page.goto('/match-setup.html');
  await page.fill('#title', 'Meadow United vs Brookside');
  await page.selectOption('#team', { label: 'Meadow United' });
  await page.fill('#opponent', 'Brookside');
  await page.selectOption('#format', '5');
  await expect(page.locator('#lineup-slots select')).toHaveCount(5);
  for (let i = 0; i < 5; i += 1) await page.locator('#lineup-slots select').nth(i).selectOption({ index: i + 1 });
  await page.locator('#subs-list label').first().click();
  await page.click('[data-bs-target="#tab-upload"]');
  await page.setInputFiles('#upload-file', fx.mp4);
  await page.click('#upload-btn');
  await expect(page.locator('#media-status')).toContainText('ready', { timeout: 30000 });
  await page.click('#save-btn');
  await page.waitForURL(/\/match\.html\?id=/);
  await expect(page.locator('#h-title')).toHaveText('Meadow United vs Brookside');
  await expect(page.locator('.slot-btn')).toHaveCount(0); // no period yet
  await page.click('#b-start-period');
  await expect(page.locator('.pm-slot')).toHaveCount(5);
  await page.click('#pm-save');
  await expect(page.locator('.slot-btn')).toHaveCount(5);
  await expect(page.locator('.action-btn').first()).toContainText('Goal'); // Shooting category first

  await page.goto('/');
  await expect(page.locator('#match-rows')).toContainText('Meadow United vs Brookside');
  await expect(page.locator('#match-rows')).toContainText('ready');
  expect(errors).toEqual([]);
});
