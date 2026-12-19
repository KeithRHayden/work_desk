import { type Locator, type Page } from '@playwright/test';
import { test, expect } from './fixtures';

const DESK_URL = '/work-desk.html';
const WORK_KEY = 'work-desk-data-work';

/** Prefer Continue offline; fall back to hiding the modal for older builds. */
async function dismissAuthModal(page: Page) {
  const modal = page.locator('#auth-modal');
  if (!(await modal.isVisible().catch(() => false))) return;
  const offline = page.locator('#auth-offline-btn');
  if (await offline.isVisible().catch(() => false)) {
    await offline.click();
  } else {
    await page.evaluate(() => {
      document.getElementById('auth-modal')?.classList.add('hidden');
    });
  }
  await expect(modal).toBeHidden();
}

/** Answers the in-app confirm / name dialog and returns its message. */
async function answerAppDialog(page: Page, { accept = true, value }: { accept?: boolean; value?: string } = {}) {
  const dialog = page.locator('#app-dialog');
  await expect(dialog).toBeVisible();
  const message = await dialog.locator('#app-dialog-message').innerText();
  if (value !== undefined) await dialog.locator('#app-dialog-input').fill(value);
  await dialog.locator(accept ? '#app-dialog-ok' : '#app-dialog-cancel').click();
  await expect(dialog).toBeHidden();
  return message;
}

/** Options settings sit behind summary rows; open the section holding `selector` (Options must already be open). */
async function openOptionsSectionFor(page: Page, selector: string) {
  const info = await page.locator(selector).first().evaluate(el => {
    const s = el.closest('.options-section');
    return s ? { id: s.getAttribute('data-options-section')!, pane: s.closest('.options-pane')!.id, open: !s.hasAttribute('hidden') } : null;
  });
  if (!info) return;
  const pane = page.locator(`#${info.pane}`);
  if (!(await pane.isVisible())) await page.locator(`.options-nav-btn[data-options-tab="${info.pane.replace('options-pane-', '')}"]`).click();
  if (info.open) return;
  const back = pane.locator('.options-section:not([hidden]) [data-options-back]');
  if (await back.count() && await back.first().isVisible()) await back.click();
  await pane.locator(`[data-options-open="${info.id}"]`).click();
  await expect(page.locator(selector).first()).toBeAttached();
  await expect(pane.locator(`[data-options-section="${info.id}"]`)).toBeVisible();
}

// Two-column Options (>=1024px) has no back button; the list stays beside the open section.
async function backToOptionsList(page: Page) {
  const back = page.locator('.options-pane:not(.hidden) .options-section:not([hidden]) [data-options-back]');
  if (await back.count() && await back.first().isVisible()) await back.first().click();
}

async function openAccountMenu(page: Page) {
  if (await page.locator('#account-menu').isVisible()) return;
  await page.locator('#account-menu-btn').click();
  await expect(page.locator('#account-menu')).toBeVisible();
}

async function openDesk(page: Page) {
  // Seed only once per browser context — init scripts also run on reload,
  // so never clear localStorage here or persistence tests will fail.
  await page.addInitScript(() => {
    if (!localStorage.getItem('work-desk-list-context')) {
      localStorage.setItem('work-desk-list-context', 'work');
    }
    if (!localStorage.getItem('work-desk-data-work')) {
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: {}, deletedIds: {} }));
    }
    if (!localStorage.getItem('work-desk-data-personal')) {
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    }
  });
  await page.goto(DESK_URL);
  await dismissAuthModal(page);
  await expect(page.locator('#add-form')).toBeVisible();
}

// ── App updates & search matching ───────────────────────────────────────
test.describe('App update prompt', { tag: ['@app'] }, () => {
  const serveIndexVersion = (page: Page, version: string) =>
    page.route('**/work_desk/index.html', (route) =>
      route.fulfill({ contentType: 'text/html', body: `<script>const APP_VERSION = '${version}';</script>` }));
  const returnToApp = (page: Page) =>
    page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

  test('offers a Reload when a newer version is deployed', async ({ page }) => {
    await serveIndexVersion(page, '99.0.0');
    await openDesk(page);
    await returnToApp(page);
    const toast = page.locator('#toast');
    await expect(toast).toContainText('Work Desk 99.0.0 is available');
    const reload = toast.locator('button', { hasText: 'Reload' });
    await expect(reload).toBeVisible();
    await Promise.all([page.waitForEvent('load'), reload.click()]);
    await dismissAuthModal(page);
    await expect(page.locator('#add-form')).toBeVisible();
  });

  test('stays quiet when already on the latest version', async ({ page }) => {
    await openDesk(page);
    const current = await page.evaluate(() => (window as any).eval('APP_VERSION'));
    await serveIndexVersion(page, current);
    await returnToApp(page);
    await page.waitForTimeout(500);
    await expect(page.locator('#toast')).not.toContainText('is available');
  });
});

test.describe('Search matching', { tag: ['@search'] }, () => {
  test('matches across non-breaking spaces and line breaks', async ({ page }) => {
    await page.addInitScript(() => {
      if (localStorage.getItem('work-desk-data-work')) return;
      const d = new Date();
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      localStorage.setItem('work-desk-data-work', JSON.stringify({
        days: { [key]: { date: key, items: [{
          id: 'nbsp-1', type: 'task', completed: true, createdAt: d.toISOString(),
          content: 'Call&nbsp;vendor<div>about the renewal</div>',
        }] } },
        deletedIds: {},
      }));
    });
    await openDesk(page);
    const search = page.locator('#search-input');
    const count = page.locator('#search-overlay-count');

    await search.fill('call vendor');
    await expect(count).toHaveText('1 result');
    await search.fill('vendor about');
    await expect(count).toHaveText('1 result');
    await search.fill('vendorabout');
    await expect(count).toHaveText('No matches');
  });
});

// ── Desktop must not change when phone layouts do ─────────────────────────────
async function seedLayout(page: Page, extra: Record<string, string> = {}) {
  await page.clock.setFixedTime(new Date('2026-09-30T10:00:00'));
  await page.addInitScript((extraKeys) => {
    if (localStorage.getItem('layout-seeded')) return;
    localStorage.setItem('layout-seeded', '1');
    const t = (id: string, content: string, more = {}) => ({
      id, type: 'task', content, completed: false, shelved: false, boardColumn: 'new',
      comments: [], tags: ['ace'], createdAt: '2026-09-28T09:00:00Z', ...more,
    });
    const days = {
      '2026-09-28': { date: '2026-09-28', items: [t('done1', 'Renew vendor contract', { completed: true })] },
      '2026-09-30': { date: '2026-09-30', items: [
        t('open1', 'Review PR for IDS batching'),
        t('open2', 'Call vendor about the renewal', { boardColumn: 'active' }),
        t('done2', 'Send sprint notes', { completed: true }),
      ] },
    };
    localStorage.setItem('work-desk-list-context', 'work');
    localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
    localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    for (const [k, v] of Object.entries(extraKeys)) localStorage.setItem(k, v);
  }, extra);
  await page.goto(DESK_URL);
  await dismissAuthModal(page);
  await expect(page.locator('#add-form')).toBeVisible();
}

test.describe('Desktop layout baselines', { tag: ['@visual'] }, () => {
  // Re-captured at 1.13.3 (page scroll on .main with a reserved scrollbar gutter). Version text is masked so bumps don't count as changes.
  const shot = (page: Page, name: string) =>
    expect(page).toHaveScreenshot(name, {
      fullPage: true,
      mask: [page.locator('#version-btn'), page.locator('#version-new-dot'), page.locator('#toast')],
    });

  for (const width of [1440, 1024, 820]) {
    test(`desk at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await seedLayout(page);
      await shot(page, `desk-${width}.png`);
    });
  }

  test('insights at 1440px', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedLayout(page);
    await page.locator('#tab-insights').click();
    await page.locator('.period-tab', { hasText: 'Week' }).click();
    await shot(page, 'insights-1440.png');
  });

  test('insights at 1920px (two columns)', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await seedLayout(page);
    await page.locator('#tab-insights').click();
    await page.locator('.period-tab', { hasText: 'Week' }).click();
    await shot(page, 'insights-1920.png');
  });

  test('collapsed sidebar at 1440px', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedLayout(page, { 'work-desk-sidebar-collapsed': '1' });
    await shot(page, 'desk-collapsed-1440.png');
  });

  test('options panel at 1440px', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedLayout(page);
    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await shot(page, 'options-1440.png');
  });

  test('export menu at 1440px', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedLayout(page);
    await openAccountMenu(page);
    await page.locator('#export-btn').click();
    await expect(page.locator('#export-menu')).toBeVisible();
    await shot(page, 'export-1440.png');
  });
});

test.describe('Phone layout baselines', { tag: ['@visual', '@phone'] }, () => {
  const shot = (page: Page, name: string) =>
    expect(page).toHaveScreenshot(name, {
      mask: [page.locator('#mobile-menu-version'), page.locator('#mobile-menu-new-dot'), page.locator('#toast')],
    });

  test('phone desk and menu at 390px', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedLayout(page);
    await shot(page, 'phone-desk-390.png');
    await page.locator('#mobile-menu-btn').click();
    await expect(page.locator('#mobile-menu-sheet')).toBeVisible();
    await shot(page, 'phone-menu-390.png');
  });
});

test.describe('Phone menu (1.13.0)', { tag: ['@phone', '@sidebar'] }, () => {
  const sheet = (page: Page) => page.locator('#mobile-menu-sheet');
  const menuBtn = (page: Page) => page.locator('#mobile-menu-btn');

  async function openPhone(page: Page, width = 390, extra: Record<string, string> = {}) {
    await page.setViewportSize({ width, height: 844 });
    await seedLayout(page, extra);
  }

  async function openMenu(page: Page) {
    await menuBtn(page).click();
    await expect(sheet(page)).toBeVisible();
    await expect(menuBtn(page)).toHaveAttribute('aria-expanded', 'true');
  }

  async function expectMenuClosed(page: Page) {
    await expect(sheet(page)).toBeHidden();
    await expect(page.locator('#mobile-menu-backdrop')).toBeHidden();
    await expect(menuBtn(page)).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate(() => document.body.classList.contains('mobile-menu-open'))).toBe(false);
    // Account and backup are back in the sidebar, not left in the sheet
    await expect(page.locator('.sidebar #sidebar-account')).toHaveCount(1);
    await expect(page.locator('.sidebar .sidebar-backup')).toHaveCount(1);
    await expect(page.locator('#mobile-menu-moved > *')).toHaveCount(0);
  }

  const singleIds = ['export-btn', 'import-btn', 'repair-btn', 'sb-signin-btn', 'sb-signout-btn', 'density-popout', 'density-toggle', 'version-btn'];
  const expectNoDuplicates = async (page: Page) => {
    const counts = await page.evaluate((ids) => ids.map((id) => document.querySelectorAll(`#${id}`).length), singleIds);
    expect(counts).toEqual(singleIds.map(() => 1));
  };

  test('phone shows tabs, search, and a menu button; rarely used rows are tucked away', async ({ page }) => {
    await openPhone(page);
    for (const sel of ['#tab-desk', '#tab-insights', '#tab-work', '#tab-personal', '#tab-projects', '#search-input', '#help-btn', '#mobile-menu-btn', '#mobile-sync-dot']) {
      await expect(page.locator(sel)).toBeVisible();
    }
    for (const sel of ['#sidebar-account', '.sidebar-backup', '#sidebar-today-glance', '#version-btn', '#density-toggle', '#mobile-menu-sheet']) {
      await expect(page.locator(sel)).toBeHidden();
    }
    const box = await menuBtn(page).boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(36);
    expect(box!.height).toBeGreaterThanOrEqual(36);
    // Tasks start well above where they did when the whole sidebar was stacked on top (~430px of sidebar)
    const firstTask = await page.locator('.item-card').first().evaluate((el) => el.getBoundingClientRect().top + scrollY);
    expect(firstTask).toBeLessThan(470);
  });

  test('menu opens over the desk with account, backup, Options, and What\'s new', async ({ page }) => {
    await openPhone(page);
    await openMenu(page);
    for (const sel of ['#account-email', '#sb-signin-btn', '#export-btn', '#import-btn', '#repair-btn', '#mobile-menu-options', '#mobile-menu-whatsnew']) {
      await expect(sheet(page).locator(sel)).toBeVisible();
    }
    const version = await page.evaluate(() => (window as any).eval('APP_VERSION'));
    await expect(page.locator('#mobile-menu-version')).toHaveText(`v${version}`);
    // Sits above the pinned add-task dock
    const hit = await page.locator('#import-btn').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.id;
    });
    expect(hit).toBe('import-btn');
    await expectNoDuplicates(page);
  });

  test('menu closes with the close button, a tap outside, Esc, and the menu button', async ({ page }) => {
    await openPhone(page);
    await openMenu(page);
    await page.locator('#mobile-menu-close').click();
    await expectMenuClosed(page);

    await openMenu(page);
    await page.mouse.click(195, 60);
    await expectMenuClosed(page);

    await openMenu(page);
    await page.keyboard.press('Escape');
    await expectMenuClosed(page);

    await openMenu(page);
    await menuBtn(page).click({ force: true });
    await expectMenuClosed(page);
    await expectNoDuplicates(page);
  });

  test('swiping the sheet handle down closes it', async ({ page }) => {
    await openPhone(page);
    await openMenu(page);
    await page.locator('.mobile-menu-grab').evaluate((el) => {
      const r = el.getBoundingClientRect();
      const touch = (y: number) => new Touch({ identifier: 1, target: el, clientX: r.left + 20, clientY: y });
      el.dispatchEvent(new TouchEvent('touchstart', { touches: [touch(r.top + 4)], bubbles: true }));
      el.dispatchEvent(new TouchEvent('touchend', { changedTouches: [touch(r.top + 90)], bubbles: true }));
    });
    await expectMenuClosed(page);
  });

  test('Export and Import work from the menu and keep it open', async ({ page }) => {
    await openPhone(page);
    await openMenu(page);
    await page.locator('#export-btn').click();
    await expect(page.locator('#export-menu')).toBeVisible();
    await expect(sheet(page)).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-desk-opt').click()]);
    expect(download.suggestedFilename()).toMatch(/\.json$/);
    await expect(sheet(page)).toBeVisible();

    await page.locator('#import-btn').click();
    await expect(page.locator('#import-menu')).toBeVisible();
    await expect(page.locator('#export-menu')).toBeHidden();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#import-desk-opt').click()]);
    expect(chooser).toBeTruthy();

    await page.locator('#export-btn').click();
    await page.locator('#mobile-menu-close').click();
    await expectMenuClosed(page);
    await expect(page.locator('#export-menu')).toBeHidden();
  });

  test('Help fits the phone: search and chips stay on screen and a chip opens its section', async ({ page }) => {
    await openPhone(page);
    await page.locator('#help-btn').click();
    const search = (await page.locator('#help-search').boundingBox())!;
    expect(search.x).toBeGreaterThanOrEqual(0);
    expect(search.x + search.width).toBeLessThanOrEqual(390);
    const chips = page.locator('#help-index button');
    for (const box of await chips.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().right))) expect(box).toBeLessThanOrEqual(390);
    const columns = await chips.evaluateAll((els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().left))).size);
    expect(columns).toBe(3);
    expect(await chips.evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth).length)).toBe(0);
    await chips.filter({ hasText: 'Phone' }).click();
    await expect(page.locator('#help-phone li').first()).toBeInViewport();
    await expect(page.locator('#help-search')).toBeInViewport();
  });

  test('Repair duplicates and Sign in work from the menu', async ({ page }) => {
    await openPhone(page);
    await openMenu(page);
    await page.locator('#repair-btn').click();
    await expect(page.locator('#toast')).toBeVisible();
    await page.locator('#sb-signin-btn').click();
    await expect(page.locator('#auth-modal')).toBeVisible();
  });

  test('Options opens the settings sheet from any tab and closes on a tap outside', async ({ page }) => {
    await openPhone(page);
    await openMenu(page);
    await page.locator('#mobile-menu-options').click();
    await expect(sheet(page)).toBeHidden();
    const popout = page.locator('#density-popout');
    await expect(popout).toBeVisible();
    await expect(page.locator('#mobile-menu-backdrop')).toBeVisible();
    const box = await popout.boundingBox();
    expect(Math.round(box!.y + box!.height)).toBeLessThanOrEqual(844);
    expect(Math.round(box!.width)).toBe(390);

    // Switching tabs inside replaces content; the sheet must stay open
    for (const tab of ['appearance', 'behavior', 'themes']) {
      await page.locator(`.options-nav-btn[data-options-tab="${tab}"]`).click();
      await expect(popout).toBeVisible();
    }

    await page.mouse.click(195, 40);
    await expect(popout).toBeHidden();
    await expect(page.locator('#mobile-menu-backdrop')).toBeHidden();
    expect(await popout.evaluate((el) => el.parentElement!.classList.contains('density-wrap'))).toBe(true);

    await page.locator('#tab-insights').click();
    await openMenu(page);
    await page.locator('#mobile-menu-options').click();
    await expect(popout).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popout).toBeHidden();
    await expect(page.locator('#mobile-menu-backdrop')).toBeHidden();
    await expectNoDuplicates(page);
  });

  test('What\'s new opens the changelog and closes the menu', async ({ page }) => {
    await openPhone(page);
    await openMenu(page);
    await page.locator('#mobile-menu-whatsnew').click();
    await expect(page.locator('#changelog-modal')).toBeVisible();
    await expectMenuClosed(page);
  });

  test('sync dot and menu alert follow sign-in and sync status', async ({ page }) => {
    await openPhone(page);
    const dot = page.locator('#mobile-sync-dot');
    await expect(dot).toHaveAttribute('data-state', 'off');
    await expect(page.locator('#mobile-menu-alert')).toBeVisible();

    await page.evaluate(() => (window as any).updateAccountChrome('signed-in', 'keith@example.com'));
    await expect(dot).toHaveAttribute('data-state', 'synced');
    await expect(page.locator('#mobile-menu-alert')).toBeHidden();

    await page.evaluate(() => (window as any).sbSetStatus('syncing'));
    await expect(dot).toHaveAttribute('data-state', 'syncing');
    await page.evaluate(() => (window as any).sbSetStatus('error'));
    await expect(dot).toHaveAttribute('data-state', 'error');

    await openMenu(page);
    await expect(sheet(page).locator('#sb-signout-btn')).toBeVisible();
    await expect(sheet(page).locator('#account-email')).toHaveText('keith@example.com');
  });

  test('768px gets the phone menu; 769px keeps the desktop sidebar', async ({ page }) => {
    await openPhone(page, 768);
    await expect(menuBtn(page)).toBeVisible();
    await expect(page.locator('.sidebar-backup')).toBeHidden();

    await page.setViewportSize({ width: 769, height: 844 });
    await expect(menuBtn(page)).toBeHidden();
    await expect(page.locator('#account-menu-btn')).toBeVisible();
    await openAccountMenu(page);
    await expect(page.locator('#account-menu .sidebar-backup')).toBeVisible();
    await expect(page.locator('#sidebar-account')).toBeVisible();
    await expect(page.locator('#density-toggle')).toBeVisible();
  });

  test('widening the window with the menu or Options open restores the desktop layout', async ({ page }) => {
    await openPhone(page);
    await openMenu(page);
    await page.setViewportSize({ width: 1024, height: 844 });
    await expectMenuClosed(page);
    await expect(page.locator('#account-menu .sidebar-backup #export-btn')).toHaveCount(1);
    await expect(page.locator('#account-menu-btn')).toBeVisible();
    await expect(page.locator('#account-menu')).toBeHidden();

    await page.setViewportSize({ width: 390, height: 844 });
    await openMenu(page);
    await page.locator('#mobile-menu-options').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.setViewportSize({ width: 1024, height: 844 });
    await expect(page.locator('#density-popout')).toBeHidden();
    await expect(page.locator('#mobile-menu-backdrop')).toBeHidden();
    expect(await page.locator('#density-popout').evaluate((el) => el.parentElement!.classList.contains('density-wrap'))).toBe(true);
    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('#mobile-menu-backdrop')).toBeHidden();
    await expectNoDuplicates(page);
  });

  test('a sidebar collapsed on desktop stays usable on a phone and collapsed again on desktop', async ({ page }) => {
    await openPhone(page, 390, { 'work-desk-sidebar-collapsed': '1' });
    await expect(page.locator('#tab-desk')).toBeVisible();
    const width = await page.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().width);
    expect(width).toBeGreaterThan(300);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(() => page.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().width)).toBe(0);
    await expect(page.locator('#sidebar-toggle')).toBeVisible();
  });

  for (const width of [1440, 1024]) {
    test(`desktop at ${width}px has no phone menu and the sidebar works as before`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await seedLayout(page);
      for (const sel of ['#mobile-menu-btn', '#mobile-sync-dot', '#mobile-menu-sheet', '#mobile-menu-backdrop']) {
        await expect(page.locator(sel)).toBeHidden();
      }
      await expect(page.locator('#sidebar-today-glance')).toBeVisible();
      await openAccountMenu(page);
      await expect(page.locator('#version-btn')).toBeVisible();
      await page.locator('#export-btn').click();
      await expect(page.locator('.sidebar #export-menu')).toBeVisible();
      await page.locator('#density-toggle').click();
      await expect(page.locator('#density-popout')).toBeVisible();
      await expect(page.locator('#mobile-menu-backdrop')).toBeHidden();
      expect(await page.evaluate(() => document.body.classList.contains('mobile-menu-open'))).toBe(false);
      await page.keyboard.press('Escape');
      await page.locator('#sidebar-toggle').click();
      await expect.poll(() => page.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().width)).toBe(0);
    });
  }
});

test.describe('UI audit fixes (1.12.1)', { tag: ['@board'] }, () => {
  // Wed Sep 30, 2026. One task carried from Tuesday (this week), none last week.
  async function seedAudit(page: Page) {
    await page.clock.setFixedTime(new Date('2026-09-30T10:00:00'));
    await page.addInitScript(() => {
      if (localStorage.getItem('audit-seeded')) return;
      localStorage.setItem('audit-seeded', '1');
      const t = (id: string, content: string, extra = {}) => ({
        id, type: 'task', content, completed: false, shelved: false, boardColumn: 'new',
        comments: [], tags: ['ace'], createdAt: '2026-09-28T09:00:00Z', ...extra,
      });
      const days = {
        '2026-09-28': { date: '2026-09-28', items: [t('done1', 'Renew vendor contract', { completed: true })] },
        '2026-09-30': { date: '2026-09-30', items: [
          t('open1', 'Review PR for IDS batching'),
          t('open2', 'Call vendor about the renewal', { boardColumn: 'active' }),
          t('carry1', 'Carried from Tuesday', { completed: true, carriedFrom: '2026-09-29' }),
        ] },
      };
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    });
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await expect(page.locator('#add-form')).toBeVisible();
  }

  const columnWidths = (page: Page) =>
    page.locator('.sprint-board > .board-column').evaluateAll(cols => cols.map(c => Math.round(c.getBoundingClientRect().width)));

  test('opening the tag box does not change desktop column widths', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedAudit(page);
    const before = await columnWidths(page);
    const card = page.locator('.item-card', { hasText: 'Call vendor about the renewal' });
    await card.getByRole('button', { name: 'tag', exact: true }).click();
    await expect(card.locator('.tag-input-inline')).toBeVisible();
    expect(await columnWidths(page)).toEqual(before);
  });

  test('opening the tag box on a phone keeps cards inside the screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedAudit(page);
    const card = page.locator('.item-card', { hasText: 'Call vendor about the renewal' });
    await card.getByRole('button', { name: 'tag', exact: true }).click();
    await expect(card.locator('.tag-input-inline')).toBeVisible();
    const overflow = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      return [...document.querySelectorAll('.item-card, .item-card .tag-chip')]
        .filter(el => el.getBoundingClientRect().right > vw + 1).length;
    });
    expect(overflow).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });

  test('week-over-week shows a carry-over increase in red and completions in green', async ({ page }) => {
    await seedAudit(page);
    await page.locator('#tab-insights').click();
    await page.locator('.period-tab', { hasText: 'Week' }).click();
    const carried = page.locator('.comparison-row', { hasText: 'Carried Over' });
    await expect(carried.locator('.change-bad')).toHaveText('+1 ↑');
    await expect(carried.locator('.change-good')).toHaveCount(0);
    const red = await carried.locator('.change-bad').evaluate(el => getComputedStyle(el).color);
    expect(red).toBe('rgb(239, 68, 68)');
  });

  test('stat tiles: 8 tiles in complete rows at desktop, tablet, and phone widths', async ({ page }) => {
    await seedAudit(page);
    await page.locator('#tab-insights').click();
    for (const [width, perRow] of [[1440, 8], [1024, 4], [390, 2]] as const) {
      await page.setViewportSize({ width, height: 900 });
      const tops = await page.locator('.stat-grid .stat-card').evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().top)));
      expect(tops).toHaveLength(8);
      const rows = new Map<number, number>();
      for (const t of tops) rows.set(t, (rows.get(t) || 0) + 1);
      expect([...rows.values()].every(n => n === perRow), `width ${width}: ${[...rows.values()]}`).toBe(true);
    }
    await expect(page.locator('.stat-grid .stat-card-label', { hasText: 'Completion rate' })).toHaveCount(0);
  });

  test('year carry-over stops at the current month; streak bar has labels', async ({ page }) => {
    await seedAudit(page);
    await page.locator('#tab-insights').click();
    await page.locator('.period-tab', { hasText: 'Year' }).click();
    const months = page.locator('.carryover-trend[data-carry-trend="month"] .carryover-day-label');
    await expect(months).toHaveText(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep']);
    await expect(page.locator('.streak-heatmap-labels span', { hasText: 'Sep' })).toHaveCount(1);
    await expect(page.locator('.streak-hint')).toHaveText('Each block is a day — darker means more tasks');

    await page.locator('.period-tab', { hasText: 'Week' }).click();
    await expect(page.locator('.streak-heatmap-labels span')).toHaveText(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    await page.locator('.period-tab', { hasText: 'Month' }).click();
    await expect(page.locator('.streak-heatmap-labels span').filter({ hasText: /\d/ })).toHaveText(['1', '8', '15', '22', '29']);
  });

  test('search results mark finished tasks as done', async ({ page }) => {
    await seedAudit(page);
    await page.locator('#search-input').click();
    await page.locator('#search-input').fill('vendor');
    const done = page.locator('.search-result', { hasText: 'Renew vendor contract' });
    await expect(done.locator('.search-result-status')).toHaveText('✓ Done');
    await expect(done).toHaveClass(/is-done/);
    const open = page.locator('.search-result', { hasText: 'Call vendor about the renewal' });
    await expect(open.locator('.search-result-status')).toHaveCount(0);
    await done.click();
    await expect(page.locator('#search-overlay')).toBeHidden();
  });

  test('no theme name is cut off in any filter', async ({ page }) => {
    await seedAudit(page);
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="themes"]').click();
    for (const filter of ['light', 'medium', 'dark']) {
      await page.locator(`[data-theme-filter="${filter}"]`).click();
      await expect(page.locator('#density-popout')).toBeVisible();
      const clipped = await page.locator('.theme-swatch-name').evaluateAll(els =>
        els.filter(e => (e as HTMLElement).offsetParent && e.scrollWidth > e.clientWidth + 1).map(e => e.textContent));
      expect(clipped, filter).toEqual([]);
    }
  });

  test('progress bar: Done is the accent and all three segments differ', async ({ page }) => {
    await seedAudit(page);
    const colors = await page.evaluate(() => {
      const bg = (id: string) => getComputedStyle(document.getElementById(id)!).backgroundColor;
      const probe = document.createElement('div');
      probe.style.color = 'var(--accent)';
      document.body.appendChild(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      return { accent, done: bg('progress-done'), active: bg('progress-active'), fresh: bg('progress-new') };
    });
    expect(colors.done).toBe(colors.accent);
    expect(new Set([colors.done, colors.active, colors.fresh]).size).toBe(3);
  });

  test('recurring button shows a theme-colored icon and opens the recurring dialog', async ({ page }) => {
    await seedAudit(page);
    const btn = page.locator('#recurring-btn');
    const [iconColor, textColor] = await btn.evaluate(b => [getComputedStyle(b.querySelector('svg')!).stroke, getComputedStyle(b).color]);
    expect(iconColor).toBe(textColor);
    await btn.click();
    await expect(page.locator('#recurring-modal')).toBeVisible();
    await expect(page.locator('#recurring-modal .modal-title svg.icon-repeat')).toBeVisible();
  });

  test('calendar badges for unfinished past days are amber', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-30T10:00:00'));
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: {
        '2026-09-22': { date: '2026-09-22', items: [{ id: 'old', type: 'task', content: 'Left open', completed: false, shelved: false, boardColumn: 'new', comments: [] }] },
      }, deletedIds: {} }));
    });
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    const badge = page.locator('.cal-day-badge').first();
    await expect(badge).toBeVisible();
    expect(await badge.evaluate(el => getComputedStyle(el).color)).toBe('rgb(251, 191, 36)');
  });

  test('done edge: 28px on a touch screen with the desktop layout, 40px on a phone, 18px with a mouse', async ({ page, context }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await seedAudit(page);
    const edge = page.locator('.item-card', { hasText: 'Review PR for IDS batching' }).locator('.complete-edge');
    const width = async () => Math.round((await edge.boundingBox())!.width);
    await expect.poll(width).toBe(18);

    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'pointer', value: 'coarse' }, { name: 'hover', value: 'none' }] });
    await expect.poll(width).toBe(28);
    const card = page.locator('.item-card', { hasText: 'Review PR for IDS batching' });
    const text = (await card.locator('.item-content').boundingBox())!;
    const edgeBox = (await edge.boundingBox())!;
    expect(text.x).toBeGreaterThanOrEqual(edgeBox.x + edgeBox.width);

    await page.setViewportSize({ width: 800, height: 1280 });
    await expect.poll(width).toBe(28);
    await page.setViewportSize({ width: 600, height: 960 });
    await expect.poll(width).toBe(40);
  });

  test('touch screens: bigger controls and a tap halo around small icons', async ({ page, context }) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'pointer', value: 'coarse' }, { name: 'hover', value: 'none' }] });
    await page.setViewportSize({ width: 390, height: 844 });
    await seedAudit(page);
    const card = page.locator('.item-card', { hasText: 'Review PR for IDS batching' });
    await card.scrollIntoViewIfNeeded();
    expect((await card.locator('.complete-edge').boundingBox())!.width).toBeGreaterThanOrEqual(40);
    expect((await card.locator('.card-action').first().boundingBox())!.height).toBeGreaterThanOrEqual(32);
    const remove = card.locator('.tag-chip-remove').first();
    const box = (await remove.boundingBox())!;
    // Tap 7px to the left of the tiny ×; the halo should still remove the tag
    await page.mouse.click(box.x - 7, box.y + box.height / 2);
    await expect(card.locator('.tag-chip')).toHaveCount(0);
  });
});

test.describe('Delete and undo sync records', { tag: ['@sync'] }, () => {
  const stored = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-work') || '{}'));

  test('delete saves a purge record; undo swaps it for a restore record', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Purge me');
    const card = page.locator('.item-card', { hasText: 'Purge me' });
    const id = await page.evaluate(() => {
      const days = JSON.parse(localStorage.getItem('work-desk-data-work') || '{}').days || {};
      return Object.values<any>(days).flatMap(d => d.items).find(i => i.content.includes('Purge me'))?.id as string;
    });
    expect(id).toBeTruthy();

    await card.locator('.card-overflow-btn').click();
    await card.locator('.card-overflow-menu button', { hasText: 'Delete' }).click();
    await expect(page.locator('.item-card', { hasText: 'Purge me' })).toHaveCount(0);
    let data = await stored(page);
    expect(data.purgedIds?.[id!]).toBeTruthy();
    expect(data.deletedIds?.[id!]).toBe(data.purgedIds[id!]);

    await page.locator('.toast-undo-btn').click();
    await expect(page.locator('.item-card', { hasText: 'Purge me' })).toHaveCount(1);
    data = await stored(page);
    expect(data.purgedIds?.[id!]).toBeUndefined();
    expect(data.deletedIds?.[id!]).toBeUndefined();
    expect(data.restoredIds?.[id!]).toBeTruthy();

    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('.item-card', { hasText: 'Purge me' })).toHaveCount(1);
    expect((await stored(page)).restoredIds?.[id!]).toBeTruthy();
  });
});

async function addTask(page: Page, text: string) {
  const editor = page.locator('#add-editor-host .rich-editor');
  await editor.click();
  await editor.pressSequentially(text, { delay: 15 });
  await expect(page.locator('#add-btn')).toBeEnabled();
  await page.locator('#add-btn').click();
  // #hashtags get extracted into tag chips and stripped from the visible card
  // text — a lone hashtag (no other content) is the one exception, kept as-is.
  const visibleText = text.replace(/#[a-zA-Z0-9_-]+/g, '').replace(/\s+/g, ' ').trim() || text;
  await expect(page.locator('.item-card', { hasText: visibleText }).first()).toBeVisible();
}

test.describe('Work Desk smoke', { tag: ['@board', '@smoke'] }, () => {
  test('adds a task to New column', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'E2E smoke task');

    const card = page.locator('.board-column.new .item-card', { hasText: 'E2E smoke task' });
    await expect(card).toBeVisible();
  });

  test('add-form placeholder reflects the day being viewed, not always "today"', async ({ page }) => {
    await openDesk(page);
    const editor = page.locator('#add-editor-host .rich-editor');

    await expect(editor).toHaveAttribute('data-placeholder', 'Add a task for today…');

    await page.locator('#next-day').click();
    await expect(editor).toHaveAttribute('data-placeholder', 'Add a task for tomorrow…');

    await page.locator('#next-day').click();
    // Two days out is no longer "tomorrow" — falls back to a short date, not "today".
    await expect(editor).not.toHaveAttribute('data-placeholder', 'Add a task for today…');
    await expect(editor).not.toHaveAttribute('data-placeholder', 'Add a task for tomorrow…');

    await page.locator('#header-today-btn').click();
    await expect(editor).toHaveAttribute('data-placeholder', 'Add a task for today…');

    await page.locator('#prev-day').click();
    await expect(editor).toHaveAttribute('data-placeholder', 'Add a task for yesterday…');
  });

  test('complete then uncomplete keeps task recoverable', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Complete me');

    const card = page.locator('.item-card', { hasText: 'Complete me' }).first();
    await card.locator('.complete-edge').click();
    await expect(page.locator('.board-column.done .item.completed', { hasText: 'Complete me' })).toBeVisible();

    await page.locator('.board-column.done .item-card', { hasText: 'Complete me' }).locator('.complete-edge').click();
    await expect(page.locator('.item.completed', { hasText: 'Complete me' })).toHaveCount(0);
    await expect(page.locator('.board-column.new .item-card', { hasText: 'Complete me' })).toBeVisible();
  });

  test('task survives reload via localStorage', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Persist across refresh');

    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('.item-card', { hasText: 'Persist across refresh' })).toBeVisible();
  });

  test('export backup includes deletedIds field', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Export probe');

    // Export lives in the account menu and opens a dropdown; click the single-desk export option
    await openAccountMenu(page);
    await page.locator('#export-btn').click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#export-desk-opt').click(),
    ]);
    const path = await download.path();
    expect(path).toBeTruthy();
    const fs = await import('node:fs');
    const raw = fs.readFileSync(path!, 'utf8');
    const json = JSON.parse(raw);
    expect(json).toHaveProperty('days');
    expect(json).toHaveProperty('deletedIds');
  });

  test('the move calendar steps between months with ‹ and › and moves to a day next month', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-11-10T10:00:00'));
    await openDesk(page);
    await addTask(page, 'Move me next month');
    await page.locator('.item-card', { hasText: 'Move me next month' }).first().locator('button.card-action', { hasText: /^move$/i }).click();
    const title = page.locator('#move-calendar .cal-title');
    await expect(title).toHaveText('November 2026');
    await page.locator('#move-calendar .cal-nav-btn[aria-label="Next month"]').click();
    await expect(page.locator('#move-modal:not(.hidden)')).toBeVisible();
    await expect(title).toHaveText('December 2026');
    await page.locator('#move-calendar .cal-nav-btn[aria-label="Previous month"]').click();
    await page.locator('#move-calendar .cal-nav-btn[aria-label="Previous month"]').click();
    await expect(title).toHaveText('October 2026');
    await page.locator('#move-calendar .cal-nav-btn[aria-label="Next month"]').click();
    await page.locator('#move-calendar .cal-nav-btn[aria-label="Next month"]').click();
    await page.locator('#move-calendar .cal-day:not(.other-month)', { hasText: /^3$/ }).click();
    await page.locator('#move-confirm').click();
    await expect(page.locator('.item-card', { hasText: 'Move me next month' })).toHaveCount(0);
    const data = JSON.parse((await page.evaluate((key) => localStorage.getItem(key), WORK_KEY))!);
    expect(data.days['2026-12-03'].items.map((i: { content: string }) => i.content).join(' ')).toContain('Move me next month');
  });

  test('move task to another day strips dual-day copies', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Move me elsewhere');

    const card = page.locator('.item-card', { hasText: 'Move me elsewhere' }).first();
    await card.locator('button.card-action', { hasText: /^move$/i }).click();
    await expect(page.locator('#move-modal:not(.hidden)')).toBeVisible();

    // The move modal uses a custom calendar (not a native date input) so it can
    // honor the week-start-day setting; pick tomorrow by clicking its day cell.
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const dayNum = String(tomorrow.getDate());
    await page.locator('#move-calendar .cal-day:not(.other-month)', { hasText: new RegExp(`^${dayNum}$`) }).click();
    await page.locator('#move-confirm').click();

    await expect(page.locator('.item-card', { hasText: 'Move me elsewhere' })).toHaveCount(0);

    const stored = await page.evaluate((key) => localStorage.getItem(key), WORK_KEY);
    const data = JSON.parse(stored || '{"days":{}}');
    const idCounts = new Map<string, number>();
    for (const day of Object.values(data.days || {}) as { items?: { id: string }[] }[]) {
      for (const item of day.items || []) {
        idCounts.set(item.id, (idCounts.get(item.id) || 0) + 1);
      }
    }
    for (const count of idCounts.values()) {
      expect(count).toBe(1);
    }
  });

  test('the move-to-date calendar honors the Monday week-start setting', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-week-start', 'monday');
    });
    await openDesk(page);
    await addTask(page, 'Move me with Monday-first calendar');

    const card = page.locator('.item-card', { hasText: 'Move me with Monday-first calendar' }).first();
    await card.locator('button.card-action', { hasText: /^move$/i }).click();
    await expect(page.locator('#move-modal:not(.hidden)')).toBeVisible();

    const weekdayLabels = await page.locator('#move-calendar .cal-weekday').allTextContents();
    expect(weekdayLabels).toEqual(['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']);
  });
});

test.describe('Tags', { tag: ['@tags'] }, () => {
  test('typing #hashtag in the add form extracts a tag chip and strips it from content', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Follow up with vendor #ace');

    const card = page.locator('.item-card', { hasText: 'Follow up with vendor' }).first();
    await expect(card).toBeVisible();
    await expect(card.locator('.item-content')).not.toContainText('#ace');
    await expect(card.locator('.tag-chip')).toContainText('ace');
  });

  test('#ACE and #ace collapse into the same tag (case-insensitive)', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Task one #ACE');
    await addTask(page, 'Task two #ace');

    const card1 = page.locator('.item-card', { hasText: 'Task one' }).first();
    const card2 = page.locator('.item-card', { hasText: 'Task two' }).first();
    await expect(card1.locator('.tag-chip')).toContainText('ace');
    await expect(card2.locator('.tag-chip')).toContainText('ace');
  });

  test('a lone hashtag with no other content is left as visible text, not silently dropped', async ({ page }) => {
    await openDesk(page);
    await addTask(page, '#ace');

    const card = page.locator('.item-card', { hasText: '#ace' }).first();
    await expect(card).toBeVisible();
    await expect(card.locator('.tag-chip')).toHaveCount(0);
  });

  test('the action-bar "tag" button adds a tag without touching task text', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Plain task, no hashtag');

    const card = page.locator('.item-card', { hasText: 'Plain task, no hashtag' }).first();
    await card.locator('button.card-action', { hasText: /^tag$/i }).click();
    await card.locator('.tag-input-inline').fill('vendor');
    await card.locator('.tag-input-inline').press('Enter');

    await expect(card.locator('.tag-chip')).toContainText('vendor');
    await expect(card.locator('.item-content')).toHaveText('Plain task, no hashtag');
  });

  async function seedTagUsage(page: Page) {
    await openDesk(page);
    await addTask(page, 'First #ace');
    await addTask(page, 'Second #ace');
    await addTask(page, 'Third #ace');
    await addTask(page, 'Fourth #workdesk');
    await addTask(page, 'Fifth #workdesk');
    await addTask(page, 'Sixth #admin');
    await addTask(page, 'Target task');
    const card = page.locator('.item-card', { hasText: 'Target task' }).first();
    await card.locator('button.card-action', { hasText: /^tag$/i }).click();
    await expect(card.locator('.tag-input-inline')).toBeFocused();
    return card;
  }

  test('tag input offers the two most-used tags as one-click picks', async ({ page }) => {
    const card = await seedTagUsage(page);
    const picks = card.locator('.tag-suggestion');
    await expect(picks).toHaveText(['ace', 'workdesk']);
    await picks.filter({ hasText: 'workdesk' }).click();
    await expect(card.locator('.tag-input-inline')).toHaveCount(0);
    await expect(card.locator('.tag-chip-row .tag-chip-label')).toHaveText(['workdesk']);
    await expect(card.locator('.item-content')).toHaveText('Target task');

    // Reopen: the tag already on the card is skipped and the next most-used fills in
    await card.locator('button.card-action', { hasText: /^tag$/i }).click();
    await expect(card.locator('.tag-suggestion')).toHaveText(['ace', 'admin']);
    await card.locator('.tag-suggestion', { hasText: 'ace' }).click();
    await expect(card.locator('.tag-chip-row .tag-chip-label')).toHaveText(['workdesk', 'ace']);

    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('.item-card', { hasText: 'Target task' }).first().locator('.tag-chip-row .tag-chip-label')).toHaveText(['workdesk', 'ace']);
  });

  test('tag picks narrow as you type, and typing a new tag still works', async ({ page }) => {
    const card = await seedTagUsage(page);
    const input = card.locator('.tag-input-inline');
    await input.pressSequentially('a');
    await expect(card.locator('.tag-suggestion')).toHaveText(['ace', 'admin']);
    await input.pressSequentially('d');
    await expect(card.locator('.tag-suggestion')).toHaveText(['admin']);
    await input.pressSequentially('z');
    await expect(card.locator('.tag-suggestion')).toHaveCount(0);
    await expect(input).toBeFocused();

    await input.fill('brandnew');
    await input.press('Enter');
    await expect(card.locator('.tag-chip-row .tag-chip-label')).toHaveText(['brandnew']);
  });

  test('tag picks are hidden when there are no used tags, and Escape closes the input', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Lonely task');
    const card = page.locator('.item-card', { hasText: 'Lonely task' }).first();
    await card.locator('button.card-action', { hasText: /^tag$/i }).click();
    await expect(card.locator('.tag-input-inline')).toBeVisible();
    await expect(card.locator('.tag-suggestion')).toHaveCount(0);
    await expect(card.locator('.tag-suggestions')).toBeHidden();
    await card.locator('.tag-input-inline').press('Escape');
    await expect(card.locator('.tag-input-inline')).toHaveCount(0);
  });

  async function expectTagBoxStaysOpen(page, card) {
    await card.locator('button.card-action', { hasText: /^tag$/i }).click();
    const input = card.locator('.tag-input-inline');
    await page.waitForTimeout(600);
    await expect(input).toBeVisible();
    await expect(input).toBeFocused();
    await expect(card.locator('.tag-suggestion').first()).toBeVisible();
    await page.keyboard.type('kept');
    await expect(input).toHaveValue('kept');
  }

  test('tag box stays open and focused while another card has an unsent comment draft', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Draft holder #ace');
    await addTask(page, 'Tag target');
    const holder = page.locator('.item-card', { hasText: 'Draft holder' }).first();
    await holder.locator('.card-action').filter({ hasText: /comment/ }).first().click();
    const trigger = holder.locator('.add-comment-trigger');
    if (await trigger.count()) await trigger.click();
    await holder.locator('.add-comment-form .comment-input').click();
    await page.keyboard.type('unsent draft');

    await expectTagBoxStaysOpen(page, page.locator('.item-card', { hasText: 'Tag target' }).first());
    await expect(holder.locator('.add-comment-form .comment-input')).toHaveText('unsent draft');
  });

  test('tag box stays open and focused while a column add box is open', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Seed #ace');
    await addTask(page, 'Tag target');
    await page.locator('.board-column button').filter({ hasText: /add/i }).first().click();
    await expect(page.locator('.col-inline-input')).toBeVisible();

    await expectTagBoxStaysOpen(page, page.locator('.item-card', { hasText: 'Tag target' }).first());
  });

  test('tag box closes on an outside click and moves when tagging another card', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Card one #ace');
    await addTask(page, 'Card two');
    const one = page.locator('.item-card', { hasText: 'Card one' }).first();
    const two = page.locator('.item-card', { hasText: 'Card two' }).first();

    await two.locator('button.card-action', { hasText: /^tag$/i }).click();
    await two.locator('.tag-input-inline').click();
    await expect(two.locator('.tag-input-inline')).toBeVisible();

    await one.locator('button.card-action', { hasText: /^tag$/i }).click();
    await expect(page.locator('.tag-input-inline')).toHaveCount(1);
    await expect(one.locator('.tag-input-inline')).toBeFocused();

    await page.locator('#date-title').click();
    await expect(page.locator('.tag-input-inline')).toHaveCount(0);
    await expect(two.locator('button.card-action', { hasText: /^tag$/i })).toBeVisible();
  });

  test('tag picks work on notes too', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Tagged #ace');
    await page.locator('.type-btn[data-type="note"]').click();
    await addTask(page, 'Meeting note');
    const card = page.locator('.item-card', { hasText: 'Meeting note' }).first();
    await card.locator('button.card-action', { hasText: /^tag$/i }).click();
    await card.locator('.tag-suggestion', { hasText: 'ace' }).click();
    await expect(card.locator('.tag-chip-row .tag-chip-label')).toHaveText(['ace']);
  });

  test('removing a tag chip clears it from the card', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Task with tag #vendor');

    const card = page.locator('.item-card', { hasText: 'Task with tag' }).first();
    await expect(card.locator('.tag-chip')).toHaveCount(1);
    await card.locator('.tag-chip-remove').click();
    await expect(card.locator('.tag-chip')).toHaveCount(0);
  });
});

// ── Font family persistence ────────────────────────────────────────────
test.describe('Font family persistence', { tag: ['@options'] }, () => {
  const bodyFont = (page: Page) => page.evaluate(() => getComputedStyle(document.body).fontFamily);

  async function pickThemeAndFont(page: Page) {
    await openDesk(page);
    await page.locator('#density-toggle').click();
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="monokai"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'monokai');
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await openOptionsSectionFor(page, '#font-family-select');
    await page.locator('#font-family-select').selectOption('jetbrains');
    await expect.poll(() => bodyFont(page)).toContain('JetBrains Mono');
  }

  test('chosen font survives a reload when a theme is saved', async ({ page }) => {
    await pickThemeAndFont(page);
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'monokai');
    // applyTheme clears inline vars two animation frames after load; give it time
    await page.waitForTimeout(700);
    expect(await bodyFont(page)).toContain('JetBrains Mono');
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(page.locator('#font-family-select')).toHaveValue('jetbrains');
  });

  test('switching themes keeps the chosen font', async ({ page }) => {
    await pickThemeAndFont(page);
    await page.locator('.options-nav-btn[data-options-tab="themes"]').click();
    await page.locator('.theme-filter-btn[data-theme-filter="light"]').click();
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="retro"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'retro');
    await page.waitForTimeout(700);
    expect(await bodyFont(page)).toContain('JetBrains Mono');
  });

  test('a light preset after a theme switch has no leftover inline color-scheme', async ({ page }) => {
    await pickThemeAndFont(page);
    await page.evaluate(() => document.documentElement.style.setProperty('color-scheme', 'dark'));
    await page.locator('.options-nav-btn[data-options-tab="themes"]').click();
    await page.locator('.theme-filter-btn[data-theme-filter="light"]').click();
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="retro"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'retro');
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('color-scheme'))).toBe('');
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('light');
  });
});

// ── Tag colors ─────────────────────────────────────────────────────────
test.describe('Tag colors', { tag: ['@tags', '@options'] }, () => {
  const slot = (tag: string) => {
    let h = 0;
    for (const ch of tag) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
    return h % 8;
  };
  // Two tags guaranteed to land on different palette slots
  const TAG_A = 'ace';
  const TAG_B = ['urgent', 'ids', 'oms', 'bug', 'ops', 'kt', 'p1'].find((t) => slot(t) !== slot(TAG_A))!;

  const chipOn = (page: Page, text: string) => page.locator('.item-card', { hasText: text }).first().locator('.tag-chip');
  const colorOf = (loc: ReturnType<Page['locator']>) => loc.evaluate((el) => getComputedStyle(el).color);
  const accentColor = (page: Page) => page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent)';
    document.body.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  });

  async function setupTwoTaggedTasks(page: Page) {
    await openDesk(page);
    await addTask(page, `Alpha task #${TAG_A}`);
    await addTask(page, `Bravo task #${TAG_B}`);
    await expect(chipOn(page, 'Alpha task')).toHaveCount(1);
    await expect(chipOn(page, 'Bravo task')).toHaveCount(1);
  }

  async function openAppearance(page: Page) {
    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await openOptionsSectionFor(page, '#tag-color-mode-select');
    await expect(page.locator('#tag-color-mode-select')).toBeVisible();
  }

  test('defaults to Theme color: every chip uses the accent', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    await expect(page.locator('html')).toHaveAttribute('data-tag-colors', 'theme');
    const accent = await accentColor(page);
    await expect.poll(() => colorOf(chipOn(page, 'Alpha task'))).toBe(accent);
    await expect.poll(() => colorOf(chipOn(page, 'Bravo task'))).toBe(accent);
    await openAppearance(page);
    await expect(page.locator('#tag-color-mode-select')).toHaveValue('theme');
  });

  test('Palette gives tags different on-theme colors, persists, and switches back', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    await openAppearance(page);
    await page.locator('#tag-color-mode-select').selectOption('palette');
    await expect(page.locator('html')).toHaveAttribute('data-tag-colors', 'palette');
    await expect(page.locator('#density-popout')).toBeVisible();

    const accent = await accentColor(page);
    const a = await colorOf(chipOn(page, 'Alpha task'));
    const b = await colorOf(chipOn(page, 'Bravo task'));
    expect(a).not.toBe(b);
    expect([a, b].some((c) => c !== accent)).toBe(true);

    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('html')).toHaveAttribute('data-tag-colors', 'palette');
    expect(await page.evaluate(() => localStorage.getItem('work-desk-tag-color-mode'))).toBe('palette');

    await openAppearance(page);
    await page.locator('#tag-color-mode-select').selectOption('theme');
    await expect.poll(() => colorOf(chipOn(page, 'Alpha task'))).toBe(accent);
    await expect.poll(() => colorOf(chipOn(page, 'Bravo task'))).toBe(accent);
  });

  test('clicking a card chip opens the color popover; picking a swatch pins the color and persists', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    const chip = chipOn(page, 'Alpha task');
    const before = await colorOf(chip);
    await chip.click();
    const pop = page.locator('#tag-color-popover');
    await expect(pop).toBeVisible();
    await expect(pop.locator('.tag-color-swatch')).toHaveCount(12);
    await expect(pop.locator('.tag-color-reset')).toBeDisabled();

    // Clicking inside the popover (non-control) keeps it open
    await pop.locator('.tag-color-popover-title').click();
    await expect(pop).toBeVisible();

    await pop.locator('.tag-color-swatch[data-color="#ef4444"]').click();
    await expect(pop).toHaveCount(0);
    await expect(chip).toHaveClass(/tag-custom/);
    await expect.poll(() => colorOf(chip)).not.toBe(before);
    await expect(chipOn(page, 'Bravo task')).not.toHaveClass(/tag-custom/);

    await page.reload();
    await dismissAuthModal(page);
    await expect(chipOn(page, 'Alpha task')).toHaveClass(/tag-custom/);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-tag-colors') || '{}'))).toEqual({ [TAG_A]: '#ef4444' });

    // Reopen: the chosen swatch is marked, and Reset to auto clears it
    await chipOn(page, 'Alpha task').click();
    await expect(page.locator('#tag-color-popover .tag-color-swatch[data-color="#ef4444"]')).toHaveAttribute('aria-pressed', 'true');
    await page.locator('#tag-color-popover .tag-color-reset').click();
    await expect(page.locator('#tag-color-popover')).toHaveCount(0);
    await expect(chipOn(page, 'Alpha task')).not.toHaveClass(/tag-custom/);
    expect(await page.evaluate(() => localStorage.getItem('work-desk-tag-colors'))).toBe('{}');
  });

  test('custom picker in the popover applies live and keeps the popover open', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    await chipOn(page, 'Bravo task').click();
    const pop = page.locator('#tag-color-popover');
    await pop.locator('.tag-color-custom-input').fill('#123abc');
    await expect(pop).toBeVisible();
    await expect(chipOn(page, 'Bravo task')).toHaveClass(/tag-custom/);
    expect(await chipOn(page, 'Bravo task').evaluate((el) => (el as HTMLElement).style.getPropertyValue('--tag-custom'))).toBe('#123abc');
    await expect(pop.locator('.tag-color-popover-title .tag-chip')).toHaveClass(/tag-custom/);
  });

  test("a browser that can't read colors back opens both color pickers on the tag's palette color", async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(() => {
      const real = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, opts?: any) {
        return opts?.willReadFrequently ? null : real.call(this, type, opts);
      } as typeof real;
    });
    await setupTwoTaggedTasks(page);
    const palette: string[] = await page.evaluate(() => (window as any).eval('TAG_PRESET_COLORS'));
    const expected = palette[slot(TAG_A) % palette.length];

    await chipOn(page, 'Alpha task').click();
    const pop = page.locator('#tag-color-popover');
    await expect(pop).toBeVisible();
    await expect(pop.locator('.tag-color-custom-input')).toHaveValue(expected);
    await page.keyboard.press('Escape');
    await expect(pop).toHaveCount(0);

    await openAppearance(page);
    await openOptionsSectionFor(page, '#tag-color-list');
    await expect(page.locator(`#tag-color-list .tag-color-row[data-tag-row="${TAG_A}"] .tag-color-input`)).toHaveValue(expected);
    await expect(page.locator(`#tag-color-list .tag-color-row[data-tag-row="${TAG_B}"] .tag-color-input`)).toHaveValue(palette[slot(TAG_B) % palette.length]);
    await expect(page.locator('.board-column.new .item-card')).toHaveCount(2);
    expect(errors).toEqual([]);
  });

  test('popover closes on outside click, Escape, and re-clicking the same chip', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    const chip = chipOn(page, 'Alpha task');
    const pop = page.locator('#tag-color-popover');

    await chip.click();
    await expect(pop).toBeVisible();
    await page.locator('#desk-view').click({ position: { x: 5, y: 5 } });
    await expect(pop).toHaveCount(0);

    await chip.click();
    await expect(pop).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(pop).toHaveCount(0);

    await chip.click();
    await expect(pop).toBeVisible();
    await chip.click();
    await expect(pop).toHaveCount(0);

    // Each chip opens the popover for its own tag
    await chipOn(page, 'Bravo task').click();
    await expect(pop).toBeVisible();
    await expect(pop.locator('.tag-color-popover-title .tag-chip')).toHaveText(TAG_B);
  });

  // Resolve any CSS color in the page to [r, g, b] and hue (0–360)
  const rgbOf = (page: Page, color: string) => page.evaluate((c) => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.fillStyle = '#000';
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b];
  }, color);
  const hueOf = ([r, g, b]: number[]) => {
    const [R, G, B] = [r / 255, g / 255, b / 255];
    const max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min;
    if (d === 0) return 0;
    const h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
    return (h * 60 + 360) % 360;
  };
  const hueGap = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
  const toHex = ([r, g, b]: number[]) => '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('');

  // Blank space between the chip's letters (text-colored pixels) and the pill's edges, in CSS pixels.
  // Corners are squared off for the capture so the pill's rounded ends aren't mistaken for text, and
  // gaps are measured against the pill itself because element screenshots round out to whole pixels.
  async function inkGaps(page: Page, chip: ReturnType<Page['locator']>) {
    await chip.evaluate((el: HTMLElement) => { el.style.borderRadius = '0'; el.scrollIntoView({ block: 'center' }); });
    await page.waitForTimeout(300);
    const png = (await chip.screenshot({ animations: 'disabled' })).toString('base64');
    await chip.evaluate((el: HTMLElement) => { el.style.borderRadius = ''; });
    const box = (await chip.boundingBox())!;
    const labelBox = (await chip.locator('.tag-chip-label').boundingBox())!;
    const fg = await rgbOf(page, await colorOf(chip));
    return page.evaluate(async ({ png, fg, labelEnd }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, img.width, img.height);
      const px = (x: number, y: number) => [0, 1, 2].map((i) => data[(y * img.width + x) * 4 + i]);
      const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      const scale = devicePixelRatio;
      const probeX = Math.round(4 * scale);
      const pill = px(probeX, Math.floor(img.height / 2));
      const isPill = (x: number, y: number) => dist(px(x, y), pill) < 16;
      let pillTop = 0, pillBottom = img.height - 1;
      while (pillTop < img.height && !isPill(probeX, pillTop)) pillTop++;
      while (pillBottom > 0 && !isPill(probeX, pillBottom)) pillBottom--;
      const probeY = pillTop + Math.round(scale);
      let pillLeft = 0, pillRight = img.width - 1;
      while (pillLeft < img.width && !isPill(pillLeft, probeY)) pillLeft++;
      while (pillRight > 0 && !isPill(pillRight, probeY)) pillRight--;
      const limit = Math.min(pillRight, Math.round(labelEnd * scale));
      const rowInk = new Array(img.height).fill(0);
      const colInk = new Array(img.width).fill(0);
      for (let y = pillTop; y <= pillBottom; y++) {
        for (let x = pillLeft; x <= limit; x++) {
          const p = px(x, y);
          if (dist(p, pill) > dist(pill, fg) * 0.3 && dist(p, fg) < dist(pill, fg)) { rowInk[y]++; colInk[x]++; }
        }
      }
      // Skip faint anti-aliased fringe rows/columns
      const span = (counts: number[]) => {
        const min = Math.max(...counts) * 0.15;
        return [counts.findIndex((n) => n > min), counts.length - 1 - [...counts].reverse().findIndex((n) => n > min)];
      };
      const [top, bottom] = span(rowInk);
      const [left, right] = span(colInk);
      const r = (n: number) => Math.round((n / scale) * 10) / 10;
      return { top: r(top - pillTop), bottom: r(pillBottom - bottom), left: r(left - pillLeft), right: r(pillRight - right) };
    }, { png, fg, labelEnd: labelBox.x + labelBox.width - Math.floor(box.x) + 1 });
  }

  test.describe('pill text centering', () => {
    test.use({ deviceScaleFactor: 4 });

    test('tag text is centered in the pill for every font', async ({ page }) => {
      await setupTwoTaggedTasks(page);
      for (const font of ['system', 'inter', 'nunito', 'jetbrains', 'merriweather']) {
        await openAppearance(page);
        await openOptionsSectionFor(page, '#font-family-select');
        await page.locator('#font-family-select').selectOption(font);
        await openOptionsSectionFor(page, '#tag-color-list');
        await page.evaluate(() => document.fonts.ready);
        const g = await inkGaps(page, page.locator(`#tag-color-list .tag-color-row[data-tag-row="${TAG_A}"] .tag-chip`));
        expect.soft(Math.abs(g.top - g.bottom), `${font}: vertical ${JSON.stringify(g)}`).toBeLessThanOrEqual(1.5);
        expect.soft(Math.abs(g.left - g.right), `${font}: horizontal ${JSON.stringify(g)}`).toBeLessThanOrEqual(1.5);
        await page.locator('#density-toggle').click();
        await expect(page.locator('#density-popout')).toBeHidden();
        const card = await inkGaps(page, chipOn(page, 'Alpha task'));        expect.soft(Math.abs(card.top - card.bottom), `${font}: card chip ${JSON.stringify(card)}`).toBeLessThanOrEqual(1.5);
      }
    });
  });

  test('Shades of accent gives tags clearly different colors, most-used tag first, and survives reload', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    await addTask(page, `Charlie task #${TAG_A}`);
    await openAppearance(page);
    await page.locator('#tag-color-mode-select').selectOption('analogous');
    await expect(page.locator('html')).toHaveAttribute('data-tag-colors', 'analogous');
    await expect(page.locator('#density-popout')).toBeVisible();

    // TAG_A has two uses, so it gets slot 0 (the accent) and TAG_B the next, most distinct color
    await expect(chipOn(page, 'Alpha task')).toHaveAttribute('data-shade-slot', '0');
    await expect(chipOn(page, 'Bravo task')).toHaveAttribute('data-shade-slot', '1');
    const accent = toHex(await rgbOf(page, await accentColor(page)));
    await expect.poll(async () => toHex(await rgbOf(page, await colorOf(chipOn(page, 'Alpha task'))))).toBe(accent);
    const a = await rgbOf(page, await colorOf(chipOn(page, 'Alpha task')));
    const b = await rgbOf(page, await colorOf(chipOn(page, 'Bravo task')));
    expect(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])).toBeGreaterThan(60);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-tag-shade-slots') || '{}')))
      .toEqual({ [TAG_A]: 0, [TAG_B]: 1 });

    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('html')).toHaveAttribute('data-tag-colors', 'analogous');
    await expect(chipOn(page, 'Bravo task')).toHaveAttribute('data-shade-slot', '1');
  });

  test('Shades of accent matches the screen, Multi-color uses the theme\'s wider set, both follow the theme', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    await openAppearance(page);
    const modeSelect = page.locator('#tag-color-mode-select');
    await modeSelect.selectOption('analogous');
    const shades = () => page.evaluate(() => Array.from({ length: 8 }, (_, i) =>
      getComputedStyle(document.documentElement).getPropertyValue(`--tag-shade-${i}`).trim()));
    const spread = async () => {
      const hues = (await Promise.all((await shades()).map((c) => rgbOf(page, c)))).map(hueOf);
      return Math.max(...hues.map((h) => hueGap(h, hues[0])));
    };
    const ensureOpen = async () => {
      if (!(await page.locator('#density-popout').isVisible())) await page.locator('#density-toggle').click();
      await expect(page.locator('#density-popout')).toBeVisible();
    };
    const pickTheme = async (filter: string, id: string) => {
      await ensureOpen();
      await page.locator('.options-nav-btn[data-options-tab="themes"]').click();
      await page.locator(`.theme-filter-btn[data-theme-filter="${filter}"]`).click();
      await page.locator(`#customize-theme-grid .theme-swatch[data-theme-id="${id}"]`).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', id);
    };
    const pickMode = async (mode: string) => {
      await ensureOpen();
      await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
      await openOptionsSectionFor(page, '#tag-color-mode-select');
      await modeSelect.selectOption(mode);
    };

    // Monokai: the pink accent plus at most two colors from the olive background family
    await pickTheme('dark', 'monokai');
    await expect.poll(async () => (await shades())[1]).toBe('#b5d76c');
    expect(await shades()).toEqual(['#f92672', '#b5d76c', '#f4a1ff', '#ff8008', '#d652e9', '#ffaba7', '#fbba53', '#ff6cb4']);
    await expect.poll(async () => toHex(await rgbOf(page, await colorOf(chipOn(page, 'Bravo task'))))).toBe('#b5d76c');
    await expect(page.locator('#tag-shade-vars')).toHaveCount(1);

    await pickMode('palette');
    await expect.poll(async () => (await shades())[1]).toBe('#a6e22e');
    expect((await shades()).slice(0, 4)).toEqual(['#f92672', '#a6e22e', '#66d9ef', '#fd971f']);
    await expect.poll(async () => toHex(await rgbOf(page, await colorOf(chipOn(page, 'Bravo task'))))).toBe('#a6e22e');

    // Seafoam: Multi-color spreads wide; Shades of accent keeps more of its colors near the teal
    const nearAccent = async () => {
      const hues = (await Promise.all((await shades()).map((c) => rgbOf(page, c)))).map(hueOf);
      return hues.filter((h) => hueGap(h, hues[0]) <= 30).length;
    };
    await pickTheme('light', 'seafoam');
    await expect.poll(async () => (await shades())[0]).toBe('#0d9488');
    const multiSet = await shades();
    const multiNear = await nearAccent();
    expect(await spread()).toBeGreaterThan(60);
    expect(new Set(multiSet).size).toBe(8);
    await pickMode('analogous');
    await expect.poll(shades).not.toEqual(multiSet);
    expect(await nearAccent()).toBeGreaterThan(multiNear);
    expect((await shades())[0]).toBe('#0d9488');
    expect(new Set(await shades()).size).toBe(8);
    await expect(page.locator('#tag-shade-vars')).toHaveCount(1);
  });

  test('Shades of accent works with a custom theme and updates when it is edited', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-custom-themes', JSON.stringify([
        { id: 'custom-test1', name: 'Mine', dark: true, bg: '#101418', surface: '#1c2228', sidebar: '#0a0e12', accent: '#e0b040', text: '#e8ecf3' },
      ]));
      localStorage.setItem('work-desk-theme', 'custom-test1');
      localStorage.setItem('work-desk-tag-color-mode', 'analogous');
    });
    await setupTwoTaggedTasks(page);
    const shade0 = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tag-shade-0').trim());
    await expect.poll(shade0).toBe('#e0b040');
    await page.evaluate(() => document.documentElement.style.setProperty('--accent', '#40a0e0'));
    await expect.poll(shade0).toBe('#40a0e0');
  });

  test('a pinned color still beats Shades of accent on every slot', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    await openAppearance(page);
    await page.locator('#tag-color-mode-select').selectOption('analogous');
    await page.keyboard.press('Escape');
    await page.locator('#desk-view').click({ position: { x: 5, y: 5 } });
    const chip = chipOn(page, 'Bravo task');
    await expect(chip).toHaveAttribute('data-shade-slot', /[1-7]/);
    await chip.click();
    await page.locator('#tag-color-popover .tag-color-swatch[data-color="#ef4444"]').click();
    await expect(chip).toHaveClass(/tag-custom/);
    const pinned = await rgbOf(page, await colorOf(chip));
    expect(pinned[0]).toBeGreaterThan(pinned[1] + 60);
  });

  test('Shades of accent and Multi-color share a tag\'s slot, Single color has none', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    const chip = chipOn(page, 'Alpha task');
    await expect(chip).not.toHaveAttribute('data-shade-slot');
    await openAppearance(page);
    await page.locator('#tag-color-mode-select').selectOption('analogous');
    await expect(chip).toHaveAttribute('data-shade-slot', /\d/);
    const slot = await chip.getAttribute('data-shade-slot');
    await page.locator('#tag-color-mode-select').selectOption('palette');
    await expect(chip).toHaveAttribute('data-shade-slot', slot!);
    await expect(chip).not.toHaveAttribute('data-tag-slot');
    await page.locator('#tag-color-mode-select').selectOption('theme');
    await expect(chip).not.toHaveAttribute('data-shade-slot');
  });

  test('Options color boxes show each tag\'s displayed color in every mode', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    await openAppearance(page);
    const rowA = page.locator(`#tag-color-list .tag-color-row[data-tag-row="${TAG_A}"]`);
    const rowB = page.locator(`#tag-color-list .tag-color-row[data-tag-row="${TAG_B}"]`);

    const accentHex = toHex(await rgbOf(page, await accentColor(page)));
    await expect(rowA.locator('.tag-color-input')).toHaveValue(accentHex);
    await expect(rowB.locator('.tag-color-input')).toHaveValue(accentHex);

    for (const mode of ['analogous', 'palette']) {
      await page.locator('#tag-color-mode-select').selectOption(mode);
      for (const tag of [TAG_A, TAG_B]) {
        const row = page.locator(`#tag-color-list .tag-color-row[data-tag-row="${tag}"]`);
        const shown = toHex(await rgbOf(page, await colorOf(row.locator('.tag-chip'))));
        await expect(row.locator('.tag-color-input')).toHaveValue(shown);
      }
    }
    await expect(page.locator('#tag-color-mode-select option')).toHaveText([
      'Single color (accent)', 'Shades of accent', 'Multi-color',
    ]);
  });

  test('custom color overrides Palette mode', async ({ page }) => {
    await setupTwoTaggedTasks(page);
    await openAppearance(page);
    await page.locator('#tag-color-mode-select').selectOption('palette');
    await page.keyboard.press('Escape');
    await page.locator('#desk-view').click({ position: { x: 5, y: 5 } });
    const chip = chipOn(page, 'Alpha task');
    const paletteColor = await colorOf(chip);
    await chip.click();
    await page.locator('#tag-color-popover .tag-color-swatch[data-color="#22c55e"]').click();
    await expect.poll(() => colorOf(chip)).not.toBe(paletteColor);
    await expect(chip).toHaveClass(/tag-custom/);
  });

  test('Options tag list: empty state, then rows with counts, live picker, and auto reset', async ({ page }) => {
    await openDesk(page);
    await openAppearance(page);
    await expect(page.locator('#tag-color-list .tag-color-empty')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.locator('#desk-view').click({ position: { x: 5, y: 5 } });

    await addTask(page, `Alpha task #${TAG_A}`);
    await addTask(page, `Charlie task #${TAG_A}`);
    await addTask(page, `Bravo task #${TAG_B}`);
    await openAppearance(page);

    const rows = page.locator('#tag-color-list .tag-color-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.first().locator('.tag-chip')).toHaveText(TAG_A);
    await expect(rows.first().locator('.tag-color-count')).toHaveText('2 uses');
    await expect(rows.nth(1).locator('.tag-color-count')).toHaveText('1 use');

    const rowB = page.locator(`#tag-color-list .tag-color-row[data-tag-row="${TAG_B}"]`);
    await expect(rowB.locator('.tag-color-row-reset')).toBeDisabled();
    await rowB.locator('.tag-color-input').fill('#8b5cf6');
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(rowB).toHaveClass(/has-custom/);
    await expect(rowB.locator('.tag-color-row-reset')).toBeEnabled();
    await expect(chipOn(page, 'Bravo task')).toHaveClass(/tag-custom/);

    await rowB.locator('.tag-color-row-reset').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(rowB).not.toHaveClass(/has-custom/);
    await expect(rowB.locator('.tag-color-row-reset')).toBeDisabled();
    await expect(chipOn(page, 'Bravo task')).not.toHaveClass(/tag-custom/);
  });
});

test.describe('Search overlay', { tag: ['@search'] }, () => {
  test('typing in the sidebar search shows a floating overlay with a result count', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Findable search target');

    await page.locator('#search-input').fill('Findable');
    const overlay = page.locator('#search-overlay');
    await expect(overlay).toBeVisible();
    await expect(overlay).not.toHaveClass(/hidden/);
    await expect(page.locator('#search-overlay-count')).toContainText('1 result');
    await expect(page.locator('.search-result')).toContainText('Findable search target');
  });

  test('#tagname search filters to tagged items only', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Tagged item #urgent');
    await addTask(page, 'Untagged item');

    await page.locator('#search-input').fill('#urgent');
    await expect(page.locator('.search-result')).toHaveCount(1);
    await expect(page.locator('.search-result')).toContainText('Tagged item');
  });

  test('the #tag token can appear anywhere in the query, and extra words narrow by text regardless of order', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Set up another backlog grooming #ace');
    await addTask(page, 'Update the ACE dashboard #ace');
    await addTask(page, 'Unrelated task, no tag here');

    // "#ace" alone: both tagged items match.
    await page.locator('#search-input').fill('#ace');
    await expect(page.locator('.search-result')).toHaveCount(2);

    // Tag first, text after — must keep matching, not fall back to
    // "No items with that tag" just because the query now has more words.
    await page.locator('#search-input').fill('#ace set up');
    await expect(page.locator('.search-result')).toHaveCount(1);
    await expect(page.locator('.search-result')).toContainText('Set up another backlog grooming');

    // Text first, tag at the end — same result, tag position shouldn't matter.
    await page.locator('#search-input').fill('set up #ace');
    await expect(page.locator('.search-result')).toHaveCount(1);
    await expect(page.locator('.search-result')).toContainText('Set up another backlog grooming');

    // Tag in the middle, with words out of order relative to the task text
    // ("dashboard" appears after "ACE" in the content, not before).
    await page.locator('#search-input').fill('dashboard #ace update');
    await expect(page.locator('.search-result')).toHaveCount(1);
    await expect(page.locator('.search-result')).toContainText('Update the ACE dashboard');

    // Text that matches no tagged item narrows to zero, not an error state.
    await page.locator('#search-input').fill('#ace nonexistent-phrase');
    await expect(page.locator('.search-empty')).toContainText('No items with that tag');
  });

  test('the close button clears the query and hides the overlay', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Closable search result');

    await page.locator('#search-input').fill('Closable');
    await expect(page.locator('#search-overlay')).toBeVisible();

    await page.locator('#search-overlay-close').click();
    await expect(page.locator('#search-overlay')).toBeHidden();
    await expect(page.locator('#search-input')).toHaveValue('');
  });

  test('clicking outside the overlay closes it', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Outside click target');

    await page.locator('#search-input').fill('Outside');
    await expect(page.locator('#search-overlay')).toBeVisible();

    await page.locator('#desk-view').click({ position: { x: 5, y: 5 } });
    await expect(page.locator('#search-overlay')).toBeHidden();
  });
});

test.describe('Projects', { tag: ['@projects'] }, () => {
  async function openNewProject(page: Page, name: string) {
    await openDesk(page);
    await page.locator('#tab-projects').click();
    await page.locator('#new-project-btn').click();
    await answerAppDialog(page, { value: name });
    await expect(page.locator('#project-title')).toHaveText(name);
    // Projects default to Notes tab; switch to Tasks for task-focused tests
    await page.locator('.project-tab-btn[data-project-tab="tasks"]').click();
  }

  test('typing a new task is preserved if an unrelated render fires mid-edit', async ({ page }) => {
    await openNewProject(page, 'Regression Project A');

    // Bystander task, saved first, used only to trigger a fresh
    // renderProjectDetail() call while the *other* task below is mid-edit.
    await page.locator('#project-add-task-btn').click();
    await page.locator('#project-tasks-list .project-item-editor').click();
    await page.locator('#project-tasks-list .project-item-editor').pressSequentially('Bystander task', { delay: 15 });
    await page.locator('#project-tasks-list button', { hasText: 'Save' }).click();

    // Start a second task and type into it, but don't save yet.
    await page.locator('#project-add-task-btn').click();
    const editor = page.locator('#project-tasks-list .project-item-editor');
    await editor.click();
    await editor.pressSequentially('Do the important thing', { delay: 15 });

    // Trigger renderProjectDetail() while the editor is active, without
    // archiving the bystander (completing moves it to the archive section
    // which is collapsed/hidden). Re-clicking the Tasks tab re-renders.
    await page.locator('.project-tab-btn[data-project-tab="tasks"]').click();

    await expect(page.locator('#project-tasks-list .project-item-editor')).toHaveText('Do the important thing');

    await page.locator('#project-tasks-list button', { hasText: 'Save' }).click();
    await expect(page.locator('.project-item-card', { hasText: 'Do the important thing' })).toBeVisible();
  });

  test('saving a task with no text removes the empty shell instead of leaving a blank card', async ({ page }) => {
    await openNewProject(page, 'Regression Project B');

    await page.locator('#project-add-task-btn').click();
    await page.locator('#project-tasks-list button', { hasText: 'Save' }).click();

    await expect(page.locator('#project-tasks-list .project-items-empty')).toBeVisible();
    await expect(page.locator('#project-tasks-list .project-item-card')).toHaveCount(0);
  });

  test('cancelling an edit reverts to the saved content, discarding any in-progress typing', async ({ page }) => {
    await openNewProject(page, 'Regression Project C');

    await page.locator('#project-add-task-btn').click();
    const editor = page.locator('#project-tasks-list .project-item-editor');
    await editor.click();
    await editor.pressSequentially('Original saved text', { delay: 15 });
    await page.locator('#project-tasks-list button', { hasText: 'Save' }).click();
    await expect(page.locator('.project-task-text')).toHaveText('Original saved text');

    await page.locator('#project-tasks-list button', { hasText: 'edit' }).click();
    const editEditor = page.locator('#project-tasks-list .project-item-editor');
    await editEditor.click();
    await editEditor.pressSequentially(' plus more', { delay: 15 });
    await page.locator('#project-tasks-list button', { hasText: 'Cancel' }).click();

    await expect(page.locator('.project-task-text')).toHaveText('Original saved text');
  });

  test('deleting a task records a tombstone, so a later cloud sync cannot resurrect it', async ({ page }) => {
    await openNewProject(page, 'Regression Project D');

    await page.locator('#project-add-task-btn').click();
    const editor = page.locator('#project-tasks-list .project-item-editor');
    await editor.click();
    await editor.pressSequentially('Task to be deleted', { delay: 15 });
    await page.locator('#project-tasks-list button', { hasText: 'Save' }).click();
    await expect(page.locator('.project-task-text')).toHaveText('Task to be deleted');

    await page.locator('#project-tasks-list button', { hasText: 'delete' }).click();
    expect(await answerAppDialog(page)).toBe('Delete this task?');
    await expect(page.locator('#project-tasks-list .project-items-empty')).toBeVisible();

    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-projects') || '{}'));
    expect(stored.projects[0].tasks).toHaveLength(0);
    expect(Object.keys(stored.deletedIds || {}).length).toBeGreaterThan(0);
  });

  test('a numbered/bulleted list inside a note stays within the card, not flush against the border', async ({ page }) => {
    // A real <ol>/<li> list only ends up in note.content when pasted from a
    // source that already has list markup (Word/Docs/Confluence/etc — see
    // sanitizeHtml's LIST_ALLOWED handling); typing "1) " manually stays
    // plain text. Seed that shape directly so this test exercises the real
    // render path (createProjectNoteCard → .project-item-content) without
    // depending on flaky synthetic-clipboard paste emulation.
    await openDesk(page);
    await page.evaluate(() => {
      localStorage.setItem('work-desk-projects', JSON.stringify({
        projects: [{
          id: 'proj-list-test',
          name: 'List Regression Project',
          notes: [{
            id: 'note-list-test',
            type: 'note',
            content: '<p>Report Management will be split into 6 phases.</p><ol><li>First step</li><li>Second step</li></ol>',
            createdAt: new Date().toISOString(),
            comments: [],
          }],
          tasks: [],
        }],
        deletedIds: {},
      }));
    });
    await page.reload();
    await dismissAuthModal(page);
    await page.locator('#tab-projects').click();
    await page.locator('.projects-list li', { hasText: 'List Regression Project' }).click();
    await expect(page.locator('#project-title')).toHaveText('List Regression Project');

    const list = page.locator('#project-notes-list .project-item-content ol');
    await expect(list).toBeVisible();
    await expect(list.locator('li')).toHaveCount(2);

    // The global `* { margin:0; padding:0 }` reset used to leave this at 0,
    // which pushed the outside list marker past the card's left edge.
    const paddingLeft = await list.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
    expect(paddingLeft).toBeGreaterThan(8);

    // The list's left edge should stay within the card's padded content
    // area, not bleed out to (or past) the card's own border.
    const cardBox = await page.locator('#project-notes-list .project-item-card').boundingBox();
    const listBox = await list.boundingBox();
    expect(listBox!.x).toBeGreaterThanOrEqual(cardBox!.x);
  });

  test('double-clicking a task\'s text opens the editor', async ({ page }) => {
    await openNewProject(page, 'Regression Project E');

    await page.locator('#project-add-task-btn').click();
    const editor = page.locator('#project-tasks-list .project-item-editor');
    await editor.click();
    await editor.pressSequentially('Double-click me', { delay: 15 });
    await page.locator('#project-tasks-list button', { hasText: 'Save' }).click();
    await expect(page.locator('.project-task-text')).toHaveText('Double-click me');
    await expect(page.locator('#project-tasks-list .project-item-editor')).toHaveCount(0);

    await page.locator('.project-task-text').dblclick();

    await expect(page.locator('#project-tasks-list .project-item-editor')).toHaveText('Double-click me');
    await expect(page.locator('#project-tasks-list button', { hasText: 'Save' })).toBeVisible();
  });
});

// ── Settings popout — 3-tab split ──────────────────────────────────────
test.describe('Settings popout tabs', { tag: ['@options'] }, () => {
  async function openSettings(page: Page) {
    await openDesk(page);
    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeVisible();
  }

  test('settings popout opens with three nav tabs visible', async ({ page }) => {
    await openSettings(page);
    const tabs = page.locator('.options-nav-btn');
    await expect(tabs).toHaveCount(3);
    await expect(tabs.nth(0)).toHaveText('Themes');
    await expect(tabs.nth(1)).toHaveText('Appearance');
    await expect(tabs.nth(2)).toHaveText('Behavior');
  });

  test('Themes tab is active by default and its pane is visible', async ({ page }) => {
    await openSettings(page);
    const themesBtn = page.locator('.options-nav-btn[data-options-tab="themes"]');
    await expect(themesBtn).toHaveClass(/active/);
    await expect(page.locator('#options-pane-themes')).toBeVisible();
    await expect(page.locator('#options-pane-appearance')).toBeHidden();
    await expect(page.locator('#options-pane-behavior')).toBeHidden();
  });

  test('clicking Appearance tab shows appearance pane and hides themes pane', async ({ page }) => {
    await openSettings(page);
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(page.locator('#options-pane-appearance')).toBeVisible();
    await expect(page.locator('#options-pane-themes')).toBeHidden();
    await expect(page.locator('#options-pane-behavior')).toBeHidden();
    await expect(page.locator('.options-nav-btn[data-options-tab="appearance"]')).toHaveClass(/active/);
    await expect(page.locator('.options-nav-btn[data-options-tab="themes"]')).not.toHaveClass(/active/);
  });

  test('clicking Behavior tab shows behavior pane', async ({ page }) => {
    await openSettings(page);
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await expect(page.locator('#options-pane-behavior')).toBeVisible();
    await expect(page.locator('#options-pane-themes')).toBeHidden();
    await expect(page.locator('#options-pane-appearance')).toBeHidden();
    await expect(page.locator('.options-nav-btn[data-options-tab="behavior"]')).toHaveClass(/active/);
  });

  test('switching from Behavior back to Themes re-shows theme grid', async ({ page }) => {
    await openSettings(page);
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await expect(page.locator('#options-pane-themes')).toBeHidden();

    await page.locator('.options-nav-btn[data-options-tab="themes"]').click();
    await expect(page.locator('#options-pane-themes')).toBeVisible();
    await expect(page.locator('#customize-theme-grid')).toBeVisible();
  });

  test('themes pane contains theme filter buttons and grid', async ({ page }) => {
    await openSettings(page);
    await expect(page.locator('#options-pane-themes .theme-filter-btn')).toHaveText(['Light', 'Dim', 'Dark', 'Season', 'Custom']);
    await expect(page.locator('#options-pane-themes .theme-filter-btn').first()).toHaveAttribute('role', 'tab');
    await expect(page.locator('#options-pane-themes #theme-search')).toBeVisible();
    await expect(page.locator('#options-pane-themes #customize-theme-grid')).toBeVisible();
  });

  test('appearance pane contains card layout and typography controls', async ({ page }) => {
    await openSettings(page);
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(page.locator('#options-pane-appearance .density-option')).not.toHaveCount(0);
  });

  test('behavior pane contains auto-carry toggle', async ({ page }) => {
    await openSettings(page);
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await page.locator('#options-pane-behavior [data-options-open="tasks"]').click();
    await expect(page.locator('#options-pane-behavior #auto-carry-toggle-popout')).toBeVisible();
  });

  test('settings popout does NOT close when clicking inside it', async ({ page }) => {
    await openSettings(page);
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await page.locator('.options-nav-btn[data-options-tab="themes"]').click();
    await expect(page.locator('#density-popout')).toBeVisible();
  });
});

// ── Theme filter buttons ───────────────────────────────────────────────
test.describe('Theme filter buttons', { tag: ['@options', '@themes'] }, () => {
  async function openThemesTab(page: Page) {
    await openDesk(page);
    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('#options-pane-themes')).toBeVisible();
  }

  test('Light filter is active by default and shows theme swatches', async ({ page }) => {
    await openThemesTab(page);
    await expect(page.locator('.theme-filter-btn[data-theme-filter="light"]')).toHaveClass(/active/);
    const swatches = page.locator('#customize-theme-grid .theme-swatch');
    await expect(swatches.first()).toBeVisible();
    const count = await swatches.count();
    expect(count).toBeGreaterThan(0);
  });

  test('clicking Dark filter shows only dark themes', async ({ page }) => {
    await openThemesTab(page);
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="dark"]')).toHaveClass(/active/);
    await expect(page.locator('.theme-filter-btn[data-theme-filter="light"]')).not.toHaveClass(/active/);
    await expect(page.locator('#customize-theme-grid .theme-swatch').first()).toBeVisible();
  });

  test('clicking Med filter shows medium theme swatches', async ({ page }) => {
    await openThemesTab(page);
    await page.locator('.theme-filter-btn[data-theme-filter="medium"]').click();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="medium"]')).toHaveClass(/active/);
    await expect(page.locator('.theme-filter-btn[data-theme-filter="light"]')).not.toHaveClass(/active/);
    const swatches = page.locator('#customize-theme-grid .theme-swatch');
    await expect(swatches.first()).toBeVisible();
    const count = await swatches.count();
    expect(count).toBe(44);
  });

  test('Light and Dark filters each show 44 swatches, the same as Medium, filling the 4-column grid', async ({ page }) => {
    await openThemesTab(page);
    await expect(page.locator('#customize-theme-grid .theme-swatch')).toHaveCount(44);
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await expect(page.locator('#customize-theme-grid .theme-swatch')).toHaveCount(44);
  });

  test('each new v1.21.0 theme swatch applies, persists across reload, and reads well', async ({ page }) => {
    await openDesk(page);
    const NEW_121: Array<[string, 'light' | 'medium' | 'dark', string]> = [
      ['gruvbox-light', 'light', 'Gruvbox Light'], ['rose-pine-dawn', 'light', 'Rosé Pine Dawn'], ['catppuccin-latte', 'light', 'Catppuccin Latte'], ['everforest-light', 'light', 'Everforest'],
      ['catppuccin-frappe', 'medium', 'Catppuccin Frappé'], ['gruvbox-mid', 'medium', 'Gruvbox Mid'], ['solarized-mid', 'medium', 'Solarized Mid'], ['rosewood', 'medium', 'Rosewood'],
      ['kanagawa', 'dark', 'Kanagawa'], ['monokai-pro', 'dark', 'Monokai Pro'], ['rose-pine-moon', 'dark', 'Rosé Pine Moon'], ['everforest-dark', 'dark', 'Everforest'],
    ];
    for (const [id, tier, name] of NEW_121) {
      await page.locator('#density-toggle').click();
      await expect(page.locator('#options-pane-themes')).toBeVisible();
      await page.locator(`.theme-filter-btn[data-theme-filter="${tier}"]`).click();
      const swatch = page.locator(`#customize-theme-grid .theme-swatch[data-theme-id="${id}"]`);
      await expect(swatch).toBeVisible();
      await expect(swatch).toContainText(name);
      await swatch.click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', id);
      await expect(page.locator('#density-popout')).toBeHidden();
      expect(await page.evaluate(() => localStorage.getItem('work-desk-theme'))).toBe(id);
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(tier === 'light' ? 'light' : 'dark');
    }
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'everforest-dark');
    // Light-accent themes put dark text on the Add button
    const addBtn = page.locator('.add-btn').first();
    await expect.poll(() => addBtn.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(45, 53, 59)');
  });

  test('each new 1.30.0 theme swatch applies, persists, and keeps the Add button label readable', async ({ page }) => {
    await openDesk(page);
    const NEW_130: Record<'light' | 'medium' | 'dark', string[]> = {
      light: ['porcelain', 'lagoon', 'matcha', 'apricot', 'linen', 'peony', 'wisteria', 'miami'],
      medium: ['harbor', 'slate-blue', 'eucalyptus', 'juniper', 'cocoa', 'copper', 'orchid', 'smoke'],
      dark: ['abyss', 'obsidian', 'aurora', 'jungle', 'espresso', 'crimson', 'amethyst', 'grid'],
    };
    const ratio = (page: Page) => page.locator('.add-btn').first().evaluate((el) => {
      const rgb = (s: string) => (s.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
      const lum = (c: number[]) => {
        const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const s = getComputedStyle(el);
      const [a, b] = [lum(rgb(s.color)), lum(rgb(s.backgroundColor))].sort((x, y) => y - x);
      return (a + 0.05) / (b + 0.05);
    });
    for (const [tier, ids] of Object.entries(NEW_130)) {
      for (const id of ids) {
        await page.locator('#density-toggle').click();
        await expect(page.locator('#options-pane-themes')).toBeVisible();
        await page.locator(`.theme-filter-btn[data-theme-filter="${tier}"]`).click();
        const swatch = page.locator(`#customize-theme-grid .theme-swatch[data-theme-id="${id}"]`);
        await expect(swatch).toBeVisible();
        await swatch.click();
        await expect(page.locator('html')).toHaveAttribute('data-theme', id);
        await expect(page.locator('#density-popout')).toBeHidden();
        expect(await page.evaluate(() => localStorage.getItem('work-desk-theme'))).toBe(id);
        await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(tier === 'light' ? 'light' : 'dark');
        await expect.poll(() => ratio(page), id).toBeGreaterThanOrEqual(4.5);
      }
    }
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'grid');
  });

  const NEW_THEMES: Array<[string, 'light' | 'medium' | 'dark']> = [
    ['retro', 'light'], ['seafoam', 'light'], ['mediterranean', 'light'], ['citrus', 'light'],
    ['dot-matrix', 'medium'], ['denim', 'medium'], ['terracotta', 'medium'], ['merlot', 'medium'],
    ['monokai', 'dark'], ['one-dark', 'dark'], ['phosphor', 'dark'], ['rose-pine', 'dark'],
  ];

  test('each new v1.8.0 theme swatch applies and persists its theme', async ({ page }) => {
    await openDesk(page);
    for (const [id, tier] of NEW_THEMES) {
      await page.locator('#density-toggle').click();
      await expect(page.locator('#options-pane-themes')).toBeVisible();
      await page.locator(`.theme-filter-btn[data-theme-filter="${tier}"]`).click();
      const swatch = page.locator(`#customize-theme-grid .theme-swatch[data-theme-id="${id}"]`);
      await expect(swatch).toBeVisible();
      await swatch.click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', id);
      await expect(page.locator('#density-popout')).toBeHidden();
      expect(await page.evaluate(() => localStorage.getItem('work-desk-theme'))).toBe(id);
    }
  });

  test('active swatch is highlighted in the tier the new theme belongs to', async ({ page }) => {
    await openThemesTab(page);
    await page.locator('.theme-filter-btn[data-theme-filter="medium"]').click();
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="dot-matrix"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dot-matrix');
    await page.locator('#density-toggle').click();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="medium"]')).toHaveClass(/active/);
    await expect(page.locator('#customize-theme-grid .theme-swatch[data-theme-id="dot-matrix"]')).toHaveClass(/active/);
  });

  const SEASONAL: Array<[string, string, string, 'light' | 'dark']> = [
    ['frost', 'Frost', '#1e2a3a', 'light'], ['winter-dusk', 'Winter Dusk', '#1f2633', 'dark'], ['evergreen-night', 'Evergreen Night', '#0d171b', 'dark'],
    ['blossom', 'Blossom', '#34463a', 'light'], ['spring-rain', 'Spring Rain', '#1d2925', 'dark'], ['orchard-night', 'Orchard Night', '#111016', 'dark'],
    ['sunlit', 'Sunlit', '#1f3b4d', 'light'], ['sea-glass', 'Sea Glass', '#1d2e2d', 'dark'], ['midsummer-night', 'Midsummer Night', '#09121e', 'dark'],
    ['harvest', 'Harvest', '#7c2a0e', 'light'], ['red-maple', 'Red Maple', '#2e1009', 'dark'], ['bonfire', 'Bonfire', '#2b1008', 'dark'],
  ];
  const themeColor = (page: Page) => page.locator('meta[name="theme-color"]').getAttribute('content');

  test('Season tab shows the four seasons, three themes each, and the other tabs keep 44', async ({ page }) => {
    await openThemesTab(page);
    await page.locator('.theme-filter-btn[data-theme-filter="seasonal"]').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="seasonal"]')).toHaveClass(/active/);
    await expect(page.locator('.theme-filter-btn.active')).toHaveCount(1);
    await expect(page.locator('#customize-theme-grid .theme-family-label')).toHaveText(['Winter', 'Spring', 'Summer', 'Autumn'].map((s) => new RegExp(s)));
    const grids = page.locator('#customize-theme-grid .theme-picker-grid');
    await expect(grids).toHaveCount(4);
    for (let i = 0; i < 4; i++) {
      await expect(grids.nth(i).locator('.theme-swatch')).toHaveCount(3);
      await expect(grids.nth(i)).toHaveAttribute('role', 'radiogroup');
      // Three columns that fill the row, with no empty fourth column
      expect(await grids.nth(i).evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(3);
      const row = (await grids.nth(i).boundingBox())!;
      const last = (await grids.nth(i).locator('.theme-tile-wrap').last().boundingBox())!;
      expect(Math.abs(row.x + row.width - (last.x + last.width))).toBeLessThan(2);
    }
    expect(await page.locator('#customize-theme-grid .theme-swatch').evaluateAll((els) => els.map((el) => el.getAttribute('data-theme-id'))))
      .toEqual(SEASONAL.map(([id]) => id));
    for (const tier of ['light', 'medium', 'dark']) {
      await page.locator(`.theme-filter-btn[data-theme-filter="${tier}"]`).click();
      await expect(page.locator('#customize-theme-grid .theme-swatch')).toHaveCount(44);
      await expect(page.locator('#customize-theme-grid .theme-family-label', { hasText: 'Winter' })).toHaveCount(0);
      for (const [id] of SEASONAL) await expect(page.locator(`#customize-theme-grid [data-theme-id="${id}"]`)).toHaveCount(0);
    }
  });

  test('each seasonal swatch applies, persists, and recolors the status bar to its sidebar', async ({ page }) => {
    await openDesk(page);
    await expect.poll(() => themeColor(page)).toBe('#1e2433');
    for (const [id, name, sidebar, scheme] of SEASONAL) {
      await page.locator('#density-toggle').click();
      await expect(page.locator('#options-pane-themes')).toBeVisible();
      await page.locator('.theme-filter-btn[data-theme-filter="seasonal"]').click();
      const swatch = page.locator(`#customize-theme-grid .theme-swatch[data-theme-id="${id}"]`);
      await expect(swatch).toContainText(name);
      await swatch.click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', id);
      await expect(page.locator('#density-popout')).toBeHidden();
      expect(await page.evaluate(() => localStorage.getItem('work-desk-theme'))).toBe(id);
      await expect.poll(() => themeColor(page)).toBe(sidebar);
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(scheme);
    }
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'bonfire');
    await expect.poll(() => themeColor(page)).toBe('#2b1008');
    await expect.poll(() => page.locator('.add-btn').first().evaluate((el) => getComputedStyle(el).color)).toBe('rgb(23, 23, 26)');
  });

  test('reopening Options lands on Season with the theme marked; the pinned row still offers it from another tab', async ({ page }) => {
    await page.addInitScript(() => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('work-desk-theme', 'harvest'); sessionStorage.setItem('seeded', '1'); } });
    await openThemesTab(page);
    await expect(page.locator('.theme-filter-btn[data-theme-filter="seasonal"]')).toHaveClass(/active/);
    await expect(page.locator('.theme-filter-btn[data-theme-filter="seasonal"]')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#customize-theme-grid .theme-swatch[data-theme-id="harvest"]')).toHaveClass(/active/);
    await expect(page.locator('#customize-theme-grid .theme-swatch[data-theme-id="harvest"]')).toHaveAttribute('aria-checked', 'true');
    await page.locator('.theme-filter-btn[data-theme-filter="light"]').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('#theme-pins .theme-pin[data-theme-id="harvest"]')).toHaveAttribute('aria-current', 'true');
  });

  test('a custom theme also sets the status bar color', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-custom-themes', JSON.stringify([{ id: 'custom-1', name: 'Mine', bg: '#f0f0f0', surface: '#ffffff', sidebar: '#123456', accent: '#3366cc', text: '#111111' }]));
      localStorage.setItem('work-desk-theme', 'custom-1');
    });
    await openDesk(page);
    await expect.poll(() => themeColor(page)).toBe('#123456');
  });

  test('Retro theme shows the SNES controller stripe and survives reload', async ({ page }) => {
    await openThemesTab(page);
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="retro"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'retro');
    const stripe = await page.locator('.desk-sticky').first().evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(stripe).toContain('linear-gradient');
    expect(stripe).toContain('rgb(208, 43, 43)');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'retro');
  });

  test('Phosphor theme uses dark text on the Add button', async ({ page }) => {
    await openThemesTab(page);
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="phosphor"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'phosphor');
    const addBtn = page.locator('.add-btn').first();
    await expect.poll(() => addBtn.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(3, 20, 10)');
  });

  const UNIT_STRIPE_LEAD: Record<string, string> = {
    zero: 'rgb(47, 111, 184)', one: 'rgb(107, 63, 160)', two: 'rgb(215, 38, 61)', eight: 'rgb(232, 85, 154)',
  };
  const UNIT_TIERS: Array<['light' | 'medium' | 'dark', string]> = [['light', '-light'], ['medium', '-mid'], ['dark', '']];

  test('every Unit swatch in every tier applies its theme, draws the header stripe, and persists', async ({ page }) => {
    await openDesk(page);
    for (const [tier, suffix] of UNIT_TIERS) {
      for (const unit of Object.keys(UNIT_STRIPE_LEAD)) {
        const id = `unit-${unit}${suffix}`;
        await page.locator('#density-toggle').click();
        await expect(page.locator('#options-pane-themes')).toBeVisible();
        await page.locator(`.theme-filter-btn[data-theme-filter="${tier}"]`).click();
        await expect(page.locator('#density-popout')).toBeVisible();
        const swatch = page.locator(`#customize-theme-grid .theme-swatch[data-theme-id="${id}"]`);
        await swatch.scrollIntoViewIfNeeded();
        await expect(swatch).toBeVisible();
        await swatch.click();
        await expect(page.locator('html')).toHaveAttribute('data-theme', id);
        await expect(page.locator('#density-popout')).toBeHidden();
        expect(await page.evaluate(() => localStorage.getItem('work-desk-theme'))).toBe(id);
        const stripe = await page.locator('.desk-sticky').first().evaluate((el) => getComputedStyle(el).backgroundImage);
        expect(stripe, id).toContain(UNIT_STRIPE_LEAD[unit]);
      }
    }
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'unit-eight');
  });

  test('Unit themes keep the same names in each tier and show as active when reopened', async ({ page }) => {
    await openThemesTab(page);
    for (const [tier, suffix] of UNIT_TIERS) {
      await page.locator(`.theme-filter-btn[data-theme-filter="${tier}"]`).click();
      for (const [unit, name] of [['zero', 'Unit Zero'], ['one', 'Unit One'], ['two', 'Unit Two'], ['eight', 'Unit Eight']]) {
        await expect(page.locator(`#customize-theme-grid .theme-swatch[data-theme-id="unit-${unit}${suffix}"]`)).toContainText(name);
      }
    }
    await page.locator('.theme-filter-btn[data-theme-filter="medium"]').click();
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="unit-one-mid"]').click();
    await page.locator('#density-toggle').click();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="medium"]')).toHaveClass(/active/);
    await expect(page.locator('#customize-theme-grid .theme-swatch[data-theme-id="unit-one-mid"]')).toHaveClass(/active/);
  });

  test('bright Unit accents use dark text on the Add button', async ({ page }) => {
    await openThemesTab(page);
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="unit-one"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'unit-one');
    const addBtn = page.locator('.add-btn').first();
    await expect.poll(() => addBtn.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(16, 10, 28)');
  });

  test('a saved gameboy theme loads as Dot Matrix and is rewritten in storage', async ({ page }) => {
    await page.addInitScript(() => {
      if (!localStorage.getItem('rename-seeded')) {
        localStorage.setItem('rename-seeded', '1');
        localStorage.setItem('work-desk-theme', 'gameboy');
      }
    });
    await openDesk(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dot-matrix');
    expect(await page.evaluate(() => localStorage.getItem('work-desk-theme'))).toBe('dot-matrix');
    await page.locator('#density-toggle').click();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="medium"]')).toHaveClass(/active/);
    const swatch = page.locator('#customize-theme-grid .theme-swatch[data-theme-id="dot-matrix"]');
    await expect(swatch).toHaveClass(/active/);
    await expect(swatch).toContainText('Dot Matrix');
    await expect(page.locator('#customize-theme-grid')).not.toContainText('Game Boy');
  });

  test('theme grid fits without sideways scrolling, even with JetBrains Mono at Large text', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-font-family', 'jetbrains');
      localStorage.setItem('work-desk-font-size', 'large');
    });
    await openThemesTab(page);
    const grid = page.locator('#customize-theme-grid');
    for (const tier of ['light', 'medium', 'dark']) {
      await page.locator(`.theme-filter-btn[data-theme-filter="${tier}"]`).click();
      await expect.poll(() => grid.evaluate((host) => {
        const names = [...host.querySelectorAll<HTMLElement>('.theme-swatch-name')];
        const cut = names.filter((n) => n.scrollWidth > n.clientWidth + 0.5).map((n) => n.textContent);
        return { sideways: host.scrollWidth > host.clientWidth, cut };
      }), { message: tier }).toEqual({ sideways: false, cut: [] });
    }
  });

  test('switching between all four filters keeps popout open', async ({ page }) => {
    await openThemesTab(page);
    await page.locator('.theme-filter-btn[data-theme-filter="medium"]').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.locator('.theme-filter-btn[data-theme-filter="custom"]').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.locator('.theme-filter-btn[data-theme-filter="light"]').click();
    await expect(page.locator('#density-popout')).toBeVisible();
  });

  test('clicking a theme swatch applies the theme', async ({ page }) => {
    await openThemesTab(page);
    const secondSwatch = page.locator('#customize-theme-grid .theme-swatch').nth(1);
    const themeId = await secondSwatch.getAttribute('data-theme-id');
    expect(themeId).toBeTruthy();
    await secondSwatch.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', themeId!);
  });

  test('clicking Custom filter hides preset grid and shows custom panel', async ({ page }) => {
    await openThemesTab(page);
    await page.locator('.theme-filter-btn[data-theme-filter="custom"]').click();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="custom"]')).toHaveClass(/active/);
    await expect(page.locator('#custom-theme-panel')).toBeVisible();
  });

  test('switching from Custom back to Light restores the preset grid', async ({ page }) => {
    await openThemesTab(page);
    await page.locator('.theme-filter-btn[data-theme-filter="custom"]').click();
    await expect(page.locator('#custom-theme-panel')).toBeVisible();

    await page.locator('.theme-filter-btn[data-theme-filter="light"]').click();
    await expect(page.locator('#customize-theme-grid .theme-swatch').first()).toBeVisible();
  });
});

// ── Custom theme builder (E2E) ─────────────────────────────────────────
test.describe('Custom theme builder', { tag: ['@themes'] }, () => {
  async function openCustomPanel(page: Page) {
    await openDesk(page);
    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.locator('.theme-filter-btn[data-theme-filter="custom"]').click();
    await expect(page.locator('#custom-theme-panel')).toBeVisible();
  }

  test('custom panel shows add-tile when no custom themes exist', async ({ page }) => {
    await openCustomPanel(page);
    await expect(page.locator('.custom-add-tile')).toBeVisible();
  });

  test('clicking add-tile does NOT close settings popout (DOM detach guard)', async ({ page }) => {
    await openCustomPanel(page);
    await page.locator('.custom-add-tile').click();
    await expect(page.locator('#density-popout')).toBeVisible();
  });

  test('clicking add-tile opens the custom theme editor', async ({ page }) => {
    await openCustomPanel(page);
    await page.locator('.custom-add-tile').click();
    await expect(page.locator('.custom-editor')).toBeVisible();
  });

  test('custom editor has 5 color pickers and a light/dark mode toggle', async ({ page }) => {
    await openCustomPanel(page);
    await page.locator('.custom-add-tile').click();
    await expect(page.locator('.custom-editor')).toBeVisible();

    const colorInputs = page.locator('.custom-editor input[type="color"]');
    await expect(colorInputs).toHaveCount(5);

    const modeButtons = page.locator('.custom-mode-btn');
    await expect(modeButtons).toHaveCount(2);
    await expect(modeButtons.nth(0)).toHaveText('Light');
    await expect(modeButtons.nth(1)).toHaveText('Dark');
    await expect(modeButtons.nth(0)).toHaveClass(/active/);
  });

  test('the editor previews on the desk itself, and Cancel puts the theme back', async ({ page }) => {
    await openCustomPanel(page);
    await expect(page.locator('.custom-add-tile')).toHaveText('+ New theme');
    await page.locator('.custom-add-tile').click();
    await expect(page.locator('.custom-editor-title')).toHaveText('New custom theme');
    await expect(page.locator('.custom-preview-app')).toHaveCount(0);
    await expect(page.locator('#theme-pins .theme-pin')).toHaveCount(0);
    const bg = page.locator('.custom-editor input[aria-label="Background hex"]');
    await bg.fill('#203040');
    await bg.press('Enter');
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--bg').trim())).toBe('#203040');
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.locator('.custom-btn-secondary', { hasText: 'Cancel' }).click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('.custom-editor')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--bg').trim())).toBe('');
    expect(await page.evaluate(() => localStorage.getItem('work-desk-custom-themes') || '[]')).toBe('[]');
  });

  test('Esc in the editor cancels it first, then closes Options', async ({ page }) => {
    await openCustomPanel(page);
    await page.locator('.custom-add-tile').click();
    await expect(page.locator('.custom-editor')).toBeVisible();
    await page.locator('.custom-editor-name').press('Escape');
    await expect(page.locator('.custom-editor')).toHaveCount(0);
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#density-popout')).toBeHidden();
  });

  test('saving a custom theme creates a tile in the browse view and applies it', async ({ page }) => {
    await openCustomPanel(page);
    await page.locator('.custom-add-tile').click();
    await expect(page.locator('.custom-editor')).toBeVisible();
    await expect(page.locator('.custom-editor-name')).toHaveValue('My Default');
    await page.locator('.custom-editor-name').fill('   ');
    await page.locator('.custom-btn-primary').click();
    await expect(page.locator('.custom-editor-name')).toBeFocused();
    await page.locator('.custom-editor-name').fill('Test Theme');
    await expect(page.locator('.custom-btn-primary')).toHaveText('Create');
    await page.locator('.custom-btn-primary').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('.custom-swatch-wrap')).toHaveCount(1);
    await expect(page.locator('.custom-swatch-wrap .theme-swatch')).toContainText('Test Theme');
    await expect(page.locator('.custom-count')).toHaveText('1 / 5');
    await page.waitForFunction(() => (localStorage.getItem('work-desk-theme') || '').startsWith('custom-'));
  });

  test('full round-trip: create → apply → edit → delete', async ({ page }) => {
    await openCustomPanel(page);

    // Create
    await page.locator('.custom-add-tile').click();
    await page.locator('.custom-editor-name').fill('Round Trip Theme');
    await page.locator('.custom-btn-primary').click();
    await expect(page.locator('.custom-swatch-wrap')).toHaveCount(1);
    const id = await page.evaluate(() => localStorage.getItem('work-desk-theme'));
    expect(id).toMatch(/^custom-/);

    // Apply from another theme: a mouse click picks it and closes Options
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="monokai"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'monokai');
    await page.locator('#density-toggle').click();
    await page.locator('.theme-filter-btn[data-theme-filter="custom"]').click();
    await page.locator('.custom-swatch-wrap .theme-swatch').first().click();
    await expect(page.locator('#density-popout')).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('work-desk-theme'))).toBe(id);

    // Edit: reopening lands on Custom; the Edit link opens the editor (DOM replacement keeps Options open)
    await page.locator('#density-toggle').click();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="custom"]')).toHaveClass(/active/);
    await page.locator('.custom-theme-edit').first().click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('.custom-editor-title')).toHaveText('Edit theme');
    await expect(page.locator('.custom-editor-name')).toHaveValue('Round Trip Theme');
    await page.locator('.custom-editor-name').fill('Renamed Theme');
    await expect(page.locator('.custom-btn-primary')).toHaveText('Save');
    await page.locator('.custom-btn-primary').click();
    await expect(page.locator('.custom-swatch-wrap .theme-swatch')).toContainText('Renamed Theme');
    await expect(page.locator('.custom-swatch-wrap')).toHaveCount(1);

    // Delete from the editor: Cancel in the dialog keeps it
    await page.locator('.custom-theme-edit').first().click();
    await page.locator('.custom-btn-danger').click();
    await answerAppDialog(page, { accept: false });
    await expect(page.locator('.custom-editor')).toBeVisible();

    // Delete link on the tile: confirm removes it, Options stays open
    await page.locator('.custom-btn-secondary', { hasText: 'Cancel' }).click();
    await expect(page.locator('.custom-theme-delete')).toHaveText('Delete');
    await page.locator('.custom-theme-delete').first().click();
    await answerAppDialog(page);
    await expect(page.locator('.custom-swatch-wrap')).toHaveCount(0);
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('.custom-count')).toHaveText('0 / 5');
    expect(await page.evaluate(() => localStorage.getItem('work-desk-theme') || '')).toBe('');
  });

  test('custom theme persists across page reload', async ({ page }) => {
    await openCustomPanel(page);
    await page.locator('.custom-add-tile').click();
    await page.locator('.custom-editor-name').fill('Persistent Theme');
    await page.locator('.custom-btn-primary').click();
    await expect(page.locator('.custom-swatch-wrap')).toHaveCount(1);
    await page.waitForFunction(() => (localStorage.getItem('work-desk-theme') || '').startsWith('custom-'));
    const themeId = await page.evaluate(() => localStorage.getItem('work-desk-theme'));

    await page.reload();
    await dismissAuthModal(page);
    expect(await page.evaluate(() => localStorage.getItem('work-desk-theme'))).toBe(themeId);
    await page.locator('#density-toggle').click();
    await expect(page.locator('.custom-swatch-wrap .theme-swatch.active')).toContainText('Persistent Theme');
  });

  test('max 5 custom themes enforced — add tile disappears at limit and a note explains', async ({ page }) => {
    await openCustomPanel(page);

    for (let i = 1; i <= 5; i++) {
      await page.locator('.custom-add-tile').click();
      await page.locator('.custom-editor-name').fill(`Theme ${i}`);
      await page.locator('.custom-btn-primary').click();
      await expect(page.locator('#density-popout')).toBeVisible();
    }

    await expect(page.locator('.custom-add-tile')).toHaveCount(0);
    await expect(page.locator('.custom-swatch-wrap')).toHaveCount(5);
    await expect(page.locator('.custom-count')).toHaveText('5 / 5');
    await expect(page.locator('#custom-theme-panel .theme-picker-note')).toContainText('Delete one to make room');
  });
});

// ── Comments system ────────────────────────────────────────────────────
test.describe('Comments', { tag: ['@board'] }, () => {
  async function addCommentToTask(page: Page, taskText: string, commentText: string) {
    const card = page.locator('.item-card', { hasText: taskText }).first();
    await card.locator('.card-action', { hasText: /^comment/i }).click();
    await expect(card.locator('.comments-panel')).toBeVisible();

    const trigger = card.locator('.add-comment-trigger');
    if (await trigger.isVisible()) await trigger.click();

    const editor = card.locator('.add-comment-form .comment-input');
    await expect(editor).toBeVisible();
    await editor.click();
    await editor.pressSequentially(commentText, { delay: 15 });

    await card.locator('.comment-add-btn').click();
  }

  test('adding a comment shows it in the comments panel', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Commentable task');
    await addCommentToTask(page, 'Commentable task', 'First comment here');
    await expect(page.locator('.comment', { hasText: 'First comment here' })).toBeVisible();
  });

  async function openCommentEditor(page: Page, taskText: string, action: RegExp = /^comment/i) {
    const card = page.locator('.item-card', { hasText: taskText }).first();
    await card.locator('.card-action', { hasText: action }).click();
    const trigger = card.locator('.add-comment-trigger');
    if (await trigger.isVisible()) await trigger.click();
    const editor = card.locator('.add-comment-form .comment-input');
    await expect(editor).toBeVisible();
    await editor.click();
    return { card, editor };
  }

  test('Ctrl+Enter adds a comment without clicking Add', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Shortcut task');
    const { card, editor } = await openCommentEditor(page, 'Shortcut task');
    await editor.pressSequentially('Via keyboard', { delay: 15 });
    await editor.press('Control+Enter');
    await expect(card.locator('.comment', { hasText: 'Via keyboard' })).toHaveCount(1);
    await expect(card.locator('.card-action.has-comments')).toContainText('comments (1)');
    await expect(page.locator('.item-card', { hasText: 'Shortcut task' })).toHaveCount(1);
  });

  test('Cmd+Enter adds a comment too, and adds the next one after it', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Mac shortcut task');
    const { card, editor } = await openCommentEditor(page, 'Mac shortcut task');
    await editor.pressSequentially('First', { delay: 15 });
    await editor.press('Meta+Enter');
    await expect(card.locator('.comment', { hasText: 'First' })).toBeVisible();
    const trigger = card.locator('.add-comment-trigger');
    if (await trigger.isVisible()) await trigger.click();
    const next = card.locator('.add-comment-form .comment-input');
    await next.click();
    await next.pressSequentially('Second', { delay: 15 });
    await next.press('Control+Enter');
    await expect(card.locator('.comment')).toHaveCount(2);
  });

  test('Ctrl+Enter in an empty comment box adds nothing and keeps the box open', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Empty shortcut task');
    const { card, editor } = await openCommentEditor(page, 'Empty shortcut task');
    await expect(card.locator('.comment-add-btn')).toBeDisabled();
    await editor.press('Control+Enter');
    await expect(card.locator('.comment')).toHaveCount(0);
    await expect(card.locator('.add-comment-form .comment-input')).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Empty shortcut task' })).toHaveCount(1);
  });

  test('Ctrl+Enter adds an update to a note', async ({ page }) => {
    await openDesk(page);
    await page.locator('.type-btn[data-type="note"]').click();
    await addTask(page, 'Shortcut note');
    const { card, editor } = await openCommentEditor(page, 'Shortcut note', /add update/i);
    await editor.pressSequentially('Note update', { delay: 15 });
    await editor.press('Control+Enter');
    await expect(card.locator('.comment', { hasText: 'Note update' })).toBeVisible();
    await expect(card.locator('.card-action', { hasText: 'updates (1)' })).toBeVisible();
  });

  test('comment count badge increments after adding a comment', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Badge counter task');
    await addCommentToTask(page, 'Badge counter task', 'Badge test');
    const card = page.locator('.item-card', { hasText: 'Badge counter task' }).first();
    await expect(card.locator('.card-action.has-comments')).toContainText('comments (1)');
  });

  test('deleting a comment removes it and shows undo toast', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Delete comment task');
    await addCommentToTask(page, 'Delete comment task', 'Will be deleted');
    await expect(page.locator('.comment', { hasText: 'Will be deleted' })).toBeVisible();

    const comment = page.locator('.comment', { hasText: 'Will be deleted' });
    await comment.hover();
    await comment.locator('.comment-action-delete').click();
    await expect(page.locator('.comment', { hasText: 'Will be deleted' })).toHaveCount(0);
    await expect(page.locator('#toast')).toBeVisible();
  });

  test('editing a comment updates its content', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Edit comment task');
    await addCommentToTask(page, 'Edit comment task', 'Original comment');
    await expect(page.locator('.comment', { hasText: 'Original comment' })).toBeVisible();

    const comment = page.locator('.comment', { hasText: 'Original comment' });
    await comment.hover();
    await comment.locator('.comment-action-edit').click();
    const editEditor = page.locator('.comment-edit-wrap .comment-input');
    await expect(editEditor).toBeVisible();
    await editEditor.click();
    await editEditor.press('Control+a');
    await editEditor.pressSequentially('Updated comment', { delay: 15 });
    await page.locator('.comment-edit-wrap .edit-save-btn').click();

    await expect(page.locator('.comment', { hasText: 'Updated comment' })).toBeVisible();
  });

  test('collapsing and re-expanding comments preserves the thread', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Toggle comments task');
    await addCommentToTask(page, 'Toggle comments task', 'Persistent comment');
    await expect(page.locator('.comment', { hasText: 'Persistent comment' })).toBeVisible();

    const card = page.locator('.item-card', { hasText: 'Toggle comments task' }).first();
    await card.locator('.card-action', { hasText: /^comment/i }).click();
    await expect(card.locator('.comments-panel')).toHaveCount(0);

    await card.locator('.card-action', { hasText: /^comment/i }).click();
    await expect(page.locator('.comment', { hasText: 'Persistent comment' })).toBeVisible();
  });

  test('splitting a comment to a task creates a new task card on the same day', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Split source task');
    await addCommentToTask(page, 'Split source task', 'This should become its own task');

    const comment = page.locator('.comment', { hasText: 'This should become its own task' });
    await expect(comment).toBeVisible();
    await comment.hover();

    const splitBtn = comment.locator('.comment-split-btn.split-task');
    await expect(splitBtn).toBeVisible();
    await splitBtn.click();

    await expect(page.locator('.item-card', { hasText: 'This should become its own task' })).toHaveCount(2);

    const newCard = page.locator('.item-card', { hasText: 'This should become its own task' }).last();
    await expect(newCard).toBeVisible();
  });

  test('split task gets a breadcrumb comment linking back to the source', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Breadcrumb parent');
    await addCommentToTask(page, 'Breadcrumb parent', 'Spin this off');

    const comment = page.locator('.comment', { hasText: 'Spin this off' });
    await comment.hover();
    await comment.locator('.comment-split-btn.split-task').click();

    const newCard = page.locator('.item-card', { hasText: 'Spin this off' }).last();
    await newCard.hover();
    await newCard.locator('.card-action', { hasText: /^comment/i }).click();
    await expect(newCard.locator('.comment', { hasText: 'Split from: Breadcrumb parent' })).toBeVisible();
  });

  test('original comment is annotated after split', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Annotate test');
    await addCommentToTask(page, 'Annotate test', 'Will be annotated');

    const comment = page.locator('.comment', { hasText: 'Will be annotated' });
    await comment.hover();
    await comment.locator('.comment-split-btn.split-task').click();

    await expect(page.locator('.comment-text', { hasText: 'moved to task' })).toBeVisible();
  });

  test('splitting a comment to a note creates a note card', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Note split source');
    await addCommentToTask(page, 'Note split source', 'Becomes a note');

    const comment = page.locator('.comment', { hasText: 'Becomes a note' });
    await expect(comment).toBeVisible();
    await comment.hover();

    const splitBtn = comment.locator('.comment-split-btn.split-note');
    await expect(splitBtn).toBeVisible();
    await splitBtn.click();

    const noteCards = page.locator('.item-card', { hasText: 'Becomes a note' });
    await expect(noteCards).toHaveCount(2);
  });

  test('undo toast reverses the split', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Undo split test');
    await addCommentToTask(page, 'Undo split test', 'Undo me');

    const comment = page.locator('.comment', { hasText: 'Undo me' });
    await comment.hover();
    await comment.locator('.comment-split-btn.split-task').click();

    await expect(page.locator('.item-card', { hasText: 'Undo me' })).toHaveCount(2);

    const undoBtn = page.locator('.toast-undo-btn');
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();

    await expect(page.locator('.item-card', { hasText: 'Undo me' })).toHaveCount(1);
  });

  test('comment hover actions are plain text links in a single consistent style', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Action label task');
    await addCommentToTask(page, 'Action label task', 'Label check');

    const comment = page.locator('.comment', { hasText: 'Label check' });
    await comment.hover();
    const actions = comment.locator('.comment-actions .comment-split-btn');
    await expect(actions).toHaveText(['edit', 'delete', '→ task', '→ note']);
    await expect(comment.locator('.comment-actions svg')).toHaveCount(0);

    // Neither split link should be highlighted at rest
    const colors = await actions.evaluateAll(els => els.map(el => getComputedStyle(el).color));
    expect(colors[2]).toBe(colors[3]);
  });
});

// ── Recurring templates ────────────────────────────────────────────────
test.describe('Recurring templates', { tag: ['@recurring'] }, () => {
  test('recurring button opens the modal', async ({ page }) => {
    await openDesk(page);
    await page.locator('#recurring-btn').click();
    await expect(page.locator('#recurring-modal')).not.toHaveClass(/hidden/);
    await expect(page.locator('.recurring-modal-header')).toBeVisible();
  });

  test('close button dismisses the recurring modal', async ({ page }) => {
    await openDesk(page);
    await page.locator('#recurring-btn').click();
    await expect(page.locator('#recurring-modal')).not.toHaveClass(/hidden/);
    await page.locator('#recurring-close').click();
    await expect(page.locator('#recurring-modal')).toHaveClass(/hidden/);
  });

  test('adding a recurring template shows it in the list', async ({ page }) => {
    await openDesk(page);
    await page.locator('#recurring-btn').click();
    await expect(page.locator('#recurring-modal')).not.toHaveClass(/hidden/);

    const editor = page.locator('#recurring-modal .rich-editor');
    await editor.click();
    await editor.pressSequentially('Daily standup', { delay: 15 });

    await page.locator('#recurring-modal .modal-btn.primary').click();

    await expect(page.locator('.recurring-template-item', { hasText: 'Daily standup' })).toBeVisible();
    await expect(page.locator('.recurring-rule-badge')).toBeVisible();
  });

  test('editing a recurring template updates its content', async ({ page }) => {
    await openDesk(page);
    await page.locator('#recurring-btn').click();

    const editor = page.locator('#recurring-modal .rich-editor').first();
    await editor.click();
    await editor.pressSequentially('Original recurring', { delay: 15 });
    await page.locator('#recurring-modal .modal-btn.primary').click();
    await expect(page.locator('.recurring-template-item', { hasText: 'Original recurring' })).toBeVisible();

    await page.locator('.recurring-template-item').first().locator('.recurring-more-btn').click();
    await page.locator('.recurring-template-item').first().locator('.recurring-action-link', { hasText: 'edit' }).click();
    const editEditor = page.locator('.recurring-template-item .rich-editor').first();
    await expect(editEditor).toBeVisible();
    await editEditor.click();
    await editEditor.press('Control+a');
    await editEditor.pressSequentially('Updated recurring', { delay: 15 });
    await page.locator('.recurring-template-item .modal-btn.primary').first().click();

    await expect(page.locator('.recurring-template-item', { hasText: 'Updated recurring' })).toBeVisible();
  });

  test('deleting a recurring template removes it from the list', async ({ page }) => {
    await openDesk(page);
    await page.locator('#recurring-btn').click();

    const editor = page.locator('#recurring-modal .rich-editor').first();
    await editor.click();
    await editor.pressSequentially('To be deleted', { delay: 15 });
    await page.locator('#recurring-modal .modal-btn.primary').click();
    await expect(page.locator('.recurring-template-item', { hasText: 'To be deleted' })).toBeVisible();

    await page.locator('.recurring-template-item').first().locator('.recurring-more-btn').click();
    await page.locator('.recurring-template-item').first().locator('.recurring-action-link.danger', { hasText: 'delete' }).click();
    await expect(page.locator('.recurring-template-item', { hasText: 'To be deleted' })).toHaveCount(0);
  });

  test('recurring templates persist across modal close/reopen', async ({ page }) => {
    await openDesk(page);
    await page.locator('#recurring-btn').click();

    const editor = page.locator('#recurring-modal .rich-editor').first();
    await editor.click();
    await editor.pressSequentially('Persistent template', { delay: 15 });
    await page.locator('#recurring-modal .modal-btn.primary').click();
    await expect(page.locator('.recurring-template-item', { hasText: 'Persistent template' })).toBeVisible();

    await page.locator('#recurring-close').click();
    await page.locator('#recurring-btn').click();

    await expect(page.locator('.recurring-template-item', { hasText: 'Persistent template' })).toBeVisible();
  });
});

test.describe('Recurring schedules 1.21.0', { tag: ['@recurring'] }, () => {
  const modal = (page: Page) => page.locator('#recurring-modal');
  const addForm = (page: Page) => page.locator('#recurring-modal .recurring-add-form');
  const storedTemplates = (page: Page) =>
    page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-recurring-work') || '{"templates":[]}').templates);

  async function openRecurring(page: Page, text: string) {
    await openDesk(page);
    await page.locator('#recurring-btn').click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    const editor = addForm(page).locator('.rich-editor');
    await editor.click();
    await editor.pressSequentially(text, { delay: 10 });
  }

  test('every Repeats choice selects, and its options stay inside the open modal', async ({ page }) => {
    await openRecurring(page, 'Rule tour');
    const form = addForm(page);
    const select = form.locator('.recurring-rule-select');
    await expect(select).toHaveValue('weekdays');
    await expect(select.locator('option')).toHaveText(['Daily', 'Weekdays', 'Weekly', 'Custom', 'Every 2 weeks', 'Monthly', 'Quarterly']);
    for (const rule of ['daily', 'weekdays', 'weekly', 'custom', 'biweekly', 'monthly', 'quarterly']) {
      await select.selectOption(rule);
      await expect(select).toHaveValue(rule);
      await expect(modal(page)).not.toHaveClass(/hidden/);
    }
    await expect(form.locator('.recurring-quarter-months .quarter-btn')).toHaveCount(3);
    await form.locator('.recurring-rule-select').selectOption('weekly');
    await expect(form.locator('.day-picker .day-btn')).toHaveCount(7);
    await form.locator('.recurring-rule-select').selectOption('daily');
    await expect(form.locator('.day-picker')).toHaveCount(0);
  });

  test('monthly on the 3rd Thursday: weekday mode, adds with a readable label, and every option click keeps the modal open', async ({ page }) => {
    await openRecurring(page, '1-1 with Laura');
    const form = addForm(page);
    await form.locator('.recurring-rule-select').selectOption('monthly');
    await form.locator('.month-by-btn', { hasText: 'Day of week' }).click();
    await expect(form.locator('.month-by-btn', { hasText: 'Day of week' })).toHaveClass(/active/);
    await expect(modal(page)).not.toHaveClass(/hidden/);

    await form.locator('.modal-btn.primary').click();
    await expect(page.locator('#toast')).toContainText('Please choose a week and a day');
    expect(await storedTemplates(page)).toHaveLength(0);

    await form.locator('.month-week-btn', { hasText: '3rd' }).click();
    await expect(form.locator('.month-week-btn', { hasText: '3rd' })).toHaveClass(/active/);
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await form.locator('.day-picker .day-btn[title="Thursday"], .day-picker .day-btn[title="Thu"]').click();
    await expect(form.locator('.day-picker .day-btn.active')).toHaveCount(1);
    await expect(modal(page)).not.toHaveClass(/hidden/);

    await form.locator('.modal-btn.primary').click();
    const item = page.locator('.recurring-template-item', { hasText: '1-1 with Laura' });
    await expect(item.locator('.recurring-rule-badge').first()).toHaveText('Monthly on the 3rd Thu');
    const [t] = await storedTemplates(page);
    expect(t).toMatchObject({ rule: 'monthly', monthBy: 'weekday', weeks: [3], days: [4] });
  });

  test('twice a month by date (1st and 15th), Last day, and the empty-date guard', async ({ page }) => {
    await openRecurring(page, 'Twice monthly by date');
    const form = addForm(page);
    await form.locator('.recurring-rule-select').selectOption('monthly');
    await expect(form.locator('.month-by-btn', { hasText: 'Day of month' })).toHaveClass(/active/);
    await expect(form.locator('.month-day-grid .month-day-btn')).toHaveCount(32);
    await form.locator('.modal-btn.primary').click();
    await expect(page.locator('#toast')).toContainText('Please choose at least one day of the month');

    const day = (label: string) => form.locator('.month-day-grid .month-day-btn').getByText(label, { exact: true });
    await day('15').click();
    await day('1').click();
    await day('Last').click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await day('Last').click();
    await expect(form.locator('.month-day-btn.active')).toHaveCount(2);
    await form.locator('.modal-btn.primary').click();
    await expect(page.locator('.recurring-template-item', { hasText: 'Twice monthly by date' }).locator('.recurring-rule-badge').first())
      .toHaveText('Monthly on the 1st & 15th');
    expect((await storedTemplates(page))[0]).toMatchObject({ rule: 'monthly', monthBy: 'date', monthDays: [1, 15] });
  });

  test('every 2 weeks takes its weekday from the start date', async ({ page }) => {
    await openRecurring(page, '1-1 with Sara');
    const form = addForm(page);
    await form.locator('.recurring-rule-select').selectOption('biweekly');
    const input = form.locator('.recurring-start-date');
    await expect(input).toBeVisible();
    await input.fill('2026-10-06');
    await expect(form.locator('.recurring-schedule-hint')).toContainText('Every other Tuesday, starting Oct 6');
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await form.locator('.modal-btn.primary').click();
    await expect(page.locator('.recurring-template-item', { hasText: '1-1 with Sara' }).locator('.recurring-rule-badge').first())
      .toHaveText('Every other Tue');
    expect((await storedTemplates(page))[0]).toMatchObject({ rule: 'biweekly', startDate: '2026-10-06', days: [2] });
  });

  test('quarterly: pick a month set; edit round trip switches to monthly and back, then delete', async ({ page }) => {
    await openRecurring(page, 'Quarterly review');
    let form = addForm(page);
    await form.locator('.recurring-rule-select').selectOption('quarterly');
    await form.locator('.month-day-grid .month-day-btn').getByText('1', { exact: true }).click();
    for (const label of ['Jan · Apr · Jul · Oct', 'Mar · Jun · Sep · Dec', 'Feb · May · Aug · Nov']) {
      await form.locator('.quarter-btn', { hasText: label }).click();
      await expect(form.locator('.quarter-btn.active')).toHaveText(label);
      await expect(modal(page)).not.toHaveClass(/hidden/);
    }
    await form.locator('.modal-btn.primary').click();
    const item = () => page.locator('.recurring-template-item', { hasText: 'Quarterly review' });
    await expect(item().locator('.recurring-rule-badge').first()).toHaveText('Quarterly on the 1st (Feb, May, Aug, Nov)');

    // Edit: the picker opens on the saved schedule
    await item().locator('.recurring-more-btn').click();
    await item().locator('.recurring-action-link', { hasText: 'edit' }).click();
    form = page.locator('.recurring-template-item').first();
    await expect(form.locator('.recurring-rule-select')).toHaveValue('quarterly');
    await expect(form.locator('.quarter-btn.active')).toHaveText('Feb · May · Aug · Nov');
    await expect(form.locator('.month-day-btn.active')).toHaveText('1');
    // Monthly keeps the picked dates; switch to weekday mode, 1st and 3rd Tuesday
    await form.locator('.recurring-rule-select').selectOption('monthly');
    await expect(form.locator('.month-day-btn.active')).toHaveText('1');
    await form.locator('.month-by-btn', { hasText: 'Day of week' }).click();
    await form.locator('.month-week-btn', { hasText: '1st' }).click();
    await form.locator('.month-week-btn', { hasText: '3rd' }).click();
    await form.locator('.day-picker .day-btn[title="Tuesday"], .day-picker .day-btn[title="Tue"]').click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await form.locator('.modal-btn.primary').click();
    await expect(item().locator('.recurring-rule-badge').first()).toHaveText('Monthly on the 1st & 3rd Tue');
    const [t] = await storedTemplates(page);
    expect(t).toMatchObject({ rule: 'monthly', monthBy: 'weekday', weeks: [1, 3], days: [2] });
    expect(t.startMonth).toBeUndefined();
    expect(t.monthDays).toBeUndefined();

    // Cancel leaves it alone
    await item().locator('.recurring-more-btn').click();
    await item().locator('.recurring-action-link', { hasText: 'edit' }).click();
    await page.locator('.recurring-template-item').first().locator('.recurring-rule-select').selectOption('daily');
    await page.locator('.recurring-template-item').first().locator('.modal-btn', { hasText: 'Cancel' }).click();
    await expect(item().locator('.recurring-rule-badge').first()).toHaveText('Monthly on the 1st & 3rd Tue');

    await item().locator('.recurring-more-btn').click();
    await item().locator('.recurring-action-link.danger', { hasText: 'delete' }).click();
    await expect(item()).toHaveCount(0);
    expect(await storedTemplates(page)).toHaveLength(0);
  });

  test('a monthly template due today lands on the desk; one in another quarter does not', async ({ page }) => {
    await page.addInitScript(() => {
      if (localStorage.getItem('work-desk-recurring-work')) return;
      const now = new Date();
      localStorage.setItem('work-desk-recurring-work', JSON.stringify({
        templates: [
          { id: 'tpl-due', content: 'Due on this date', rule: 'monthly', monthBy: 'date', monthDays: [now.getDate()], days: null, createdAt: now.toISOString(), lastInjectedDate: null },
          { id: 'tpl-later', content: 'Due next quarter month', rule: 'quarterly', monthBy: 'date', monthDays: [now.getDate()], startMonth: (now.getMonth() + 1) % 3, createdAt: now.toISOString(), lastInjectedDate: null },
        ],
        deletedIds: {},
      }));
    });
    await openDesk(page);
    await expect(page.locator('.item-card', { hasText: 'Due on this date' })).toHaveCount(1);
    await expect(page.locator('.item-card', { hasText: 'Due next quarter month' })).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.item-card', { hasText: 'Due on this date' })).toHaveCount(1);
  });

  test('Ctrl+Enter adds a recurring task and saves an edit', async ({ page }) => {
    await openRecurring(page, 'Keyboard template');
    await page.keyboard.press('Control+Enter');
    const item = () => page.locator('.recurring-template-item', { hasText: 'Keyboard' });
    await expect(item()).toHaveCount(1);
    await item().locator('.recurring-more-btn').click();
    await item().locator('.recurring-action-link', { hasText: 'edit' }).click();
    const editor = page.locator('.recurring-template-item .rich-editor').first();
    await editor.click();
    await editor.press('Control+a');
    await editor.pressSequentially('Keyboard edited', { delay: 10 });
    await editor.press('Control+Enter');
    await expect(page.locator('.recurring-template-item', { hasText: 'Keyboard edited' }).locator('.recurring-rule-badge').first()).toBeVisible();
    expect((await storedTemplates(page))[0].content).toContain('Keyboard edited');
  });
});

test.describe('Your recurring tasks section 1.30.1', { tag: ['@recurring'] }, () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  const modal = (page: Page) => page.locator('#recurring-modal');
  const section = (page: Page) => page.locator('#recurring-modal .recurring-section');
  const toggle = (page: Page) => section(page).locator('.recurring-section-toggle');
  const viewBtn = (page: Page, view: string) => section(page).locator(`.recurring-view-btn[data-view="${view}"]`);
  const tpl = (id: string, content: string, extra: object = {}) =>
    ({ id, content, rule: 'weekdays', days: null, createdAt: '2026-10-01T09:00:00', lastInjectedDate: '2026-10-22', ...extra });

  async function openWith(page: Page, templates: object[], listOpen: string | null = 'false', view: string | null = null) {
    await page.clock.setFixedTime(new Date('2026-10-22T10:00:00'));
    await page.addInitScript(([list, open, v]) => {
      if (localStorage.getItem('rec-seeded')) return;
      localStorage.setItem('rec-seeded', '1');
      localStorage.setItem('work-desk-recurring-work', JSON.stringify({ templates: list, deletedIds: {} }));
      if (open !== null) localStorage.setItem('work-desk-recurring-list-open', open);
      if (v) localStorage.setItem('work-desk-recurring-view', v);
    }, [templates, listOpen, view] as const);
    await openDesk(page);
    await page.locator('#recurring-btn').click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
  }

  const three = [
    tpl('a', 'Update the ACE Dashboard', { skipHolidays: true }),
    tpl('b', 'Submit timesheet', { rule: 'weekly', days: [5] }),
    tpl('c', 'Roadmap review', { rule: 'monthly', monthBy: 'weekday', weeks: [1], days: [3] }),
  ];

  test('starts closed with a count and a peek, opens and closes on click, and remembers it after a reload', async ({ page }) => {
    await openWith(page, three);
    await expect(section(page)).not.toHaveClass(/open/);
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(section(page).locator('.recurring-section-count')).toHaveText('3');
    await expect(section(page).locator('.recurring-section-peek')).toHaveText('next: 2 tomorrow');
    await expect(section(page).locator('.recurring-template-item').first()).toBeHidden();
    await expect(section(page).locator('.recurring-view-toggle')).toBeHidden();

    await toggle(page).click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await expect(section(page)).toHaveClass(/open/);
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(section(page).locator('.recurring-template-item')).toHaveCount(3);
    await expect(section(page).locator('.recurring-section-peek')).toBeHidden();
    await expect(section(page).locator('.recurring-view-toggle')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('work-desk-recurring-list-open'))).toBe('true');

    await page.reload();
    await page.locator('#recurring-btn').click();
    await expect(section(page)).toHaveClass(/open/);
    await toggle(page).click();
    await expect(section(page)).not.toHaveClass(/open/);
    await expect(modal(page)).not.toHaveClass(/hidden/);
    expect(await page.evaluate(() => localStorage.getItem('work-desk-recurring-list-open'))).toBe('false');
  });

  test('a first-time user (nothing saved) sees it closed', async ({ page }) => {
    await page.addInitScript(() => localStorage.removeItem('work-desk-recurring-list-open'));
    await openWith(page, three, null);
    await expect(section(page)).not.toHaveClass(/open/);
    await expect(section(page).locator('.recurring-section-body')).toBeHidden();
  });

  test('Lines and Tiles switch the layout, stay open, and are remembered', async ({ page }) => {
    await openWith(page, three, 'true');
    await expect(section(page)).toHaveAttribute('data-view', 'lines');
    await expect(viewBtn(page, 'lines')).toHaveAttribute('aria-pressed', 'true');
    const lineXs = await section(page).locator('.recurring-template-item').evaluateAll((els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().left))).size);
    expect(lineXs).toBe(1);

    await viewBtn(page, 'tiles').click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await expect(section(page)).toHaveClass(/open/);
    await expect(section(page)).toHaveAttribute('data-view', 'tiles');
    await expect(viewBtn(page, 'tiles')).toHaveAttribute('aria-pressed', 'true');
    await expect(viewBtn(page, 'lines')).toHaveAttribute('aria-pressed', 'false');
    const tileXs = await section(page).locator('.recurring-template-item').evaluateAll((els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().left))).size);
    expect(tileXs).toBe(2);
    expect(await page.evaluate(() => localStorage.getItem('work-desk-recurring-view'))).toBe('tiles');

    await page.reload();
    await page.locator('#recurring-btn').click();
    await expect(section(page)).toHaveAttribute('data-view', 'tiles');
    await viewBtn(page, 'lines').click();
    await expect(section(page)).toHaveAttribute('data-view', 'lines');
    expect(await page.evaluate(() => localStorage.getItem('work-desk-recurring-view'))).toBe('lines');
  });

  test('editing a tile spans the full width and the ⋮ menu still opens in Tiles', async ({ page }) => {
    await openWith(page, three, 'true', 'tiles');
    const item = section(page).locator('.recurring-template-item', { hasText: 'Submit timesheet' });
    await item.locator('.recurring-more-btn').click();
    await expect(item.locator('.recurring-more-menu')).toBeVisible();
    await item.locator('.recurring-more-menu').getByText('Edit', { exact: true }).click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    const editing = section(page).locator('.recurring-template-item.editing');
    await expect(editing).toHaveCount(1);
    const list = (await section(page).locator('.recurring-template-list').boundingBox())!;
    const box = (await editing.boundingBox())!;
    expect(box.width).toBeGreaterThan(list.width * 0.9);
  });

  test('each row shows a weekday strip, a badge for monthly, a dashed day for every-2-weeks, and an umbrella for skips', async ({ page }) => {
    await openWith(page, [...three, tpl('d', 'Sprint prep', { rule: 'biweekly', startDate: '2026-10-13', days: [2] })], 'true');
    const strip = (text: string) => section(page).locator('.recurring-template-item', { hasText: text }).locator('.recurring-strip');
    await expect(strip('Update the ACE').locator('.recurring-strip-day')).toHaveText(['M', 'T', 'W', 'T', 'F']);
    await expect(strip('Update the ACE').locator('.recurring-strip-day.on')).toHaveCount(5);
    await expect(strip('Submit timesheet').locator('.recurring-strip-day.on')).toHaveText(['F']);
    await expect(strip('Sprint prep').locator('.recurring-strip-day.alt')).toHaveText(['T']);
    await expect(strip('Roadmap review').locator('.recurring-strip-badge')).toHaveText('1st Wed');
    await expect(strip('Roadmap review').locator('.recurring-strip-day')).toHaveCount(0);
    const textXs = await section(page).locator('.recurring-template-content').evaluateAll((els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().left))).size);
    expect(textXs, 'a badge row lines its text up with the strip rows').toBe(1);
    await expect(section(page).locator('.recurring-template-item', { hasText: 'Update the ACE' }).locator('.recurring-skip-mark .icon-umbrella')).toBeVisible();
    await expect(section(page).locator('.recurring-template-item', { hasText: 'Submit timesheet' }).locator('.recurring-skip-mark')).toHaveCount(0);
  });

  test('weekend columns appear only when a task runs on a weekend', async ({ page }) => {
    await openWith(page, [...three, tpl('e', 'Water the plants', { rule: 'weekly', days: [6] })], 'true');
    await expect(section(page).locator('.recurring-template-item', { hasText: 'Update the ACE' }).locator('.recurring-strip-day')).toHaveCount(7);
    await expect(section(page).locator('.recurring-template-item', { hasText: 'Water the plants' }).locator('.recurring-strip-day.on')).toHaveText(['S']);
  });

  test('adding while it is closed offers Show, which opens the list and keeps the modal open', async ({ page }) => {
    await openWith(page, three);
    const editor = modal(page).locator('.recurring-add-form .rich-editor');
    await editor.click();
    await page.keyboard.type('Brand new chore');
    await modal(page).locator('.recurring-add-btn').click();
    const show = page.locator('#toast').getByRole('button', { name: 'Show' });
    await expect(show).toBeVisible();
    await expect(section(page)).not.toHaveClass(/open/);
    await expect(section(page).locator('.recurring-section-count')).toHaveText('4');
    await show.click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await expect(section(page)).toHaveClass(/open/);
    await expect(section(page).locator('.recurring-template-item', { hasText: 'Brand new chore' })).toBeVisible();
  });

  test('with only ended tasks, the open section says none are running and still holds Ended', async ({ page }) => {
    await openWith(page, [tpl('x', 'Old reminder', { endDate: '2026-10-01' })], 'true');
    await expect(section(page).locator('.recurring-section-count')).toHaveText('0');
    await expect(section(page).locator('.recurring-section-empty')).toHaveText('None running right now. Ended ones are below.');
    await expect(section(page).locator('details.recurring-ended summary')).toHaveText('Ended (1)');
  });

  test('the footer line is 2px', async ({ page }) => {
    await openWith(page, three);
    await expect(modal(page).locator('.recurring-modal-footer')).toHaveCSS('border-top-width', '2px');
  });

  test('phone, JetBrains Mono Large: header, toggles, and tiles fit without overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-font-family', 'jetbrains');
      localStorage.setItem('work-desk-font-size', 'large');
    });
    await openWith(page, three);
    const overflow = () => section(page).evaluate((root) => {
      const r = root.getBoundingClientRect();
      return [...root.querySelectorAll('*')].filter((el) => {
        const b = el.getBoundingClientRect();
        if (!b.width || (el as HTMLElement).closest('[hidden]')) return false;
        return b.right > r.right + 1 || b.left < r.left - 1;
      }).map((el) => el.className);
    });
    expect(await overflow()).toEqual([]);
    await toggle(page).click();
    expect(await overflow()).toEqual([]);
    await viewBtn(page, 'tiles').click();
    await expect(section(page)).toHaveAttribute('data-view', 'tiles');
    const tileXs = await section(page).locator('.recurring-template-item').evaluateAll((els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().left))).size);
    expect(tileXs).toBe(1);
    expect(await overflow()).toEqual([]);
    const title = section(page).locator('.recurring-section-title');
    const count = section(page).locator('.recurring-section-count');
    const [tb, cb] = [(await title.boundingBox())!, (await count.boundingBox())!];
    expect(Math.abs((tb.y + tb.height / 2) - (cb.y + cb.height / 2))).toBeLessThan(4);
  });
});

test.describe('Recurring Tasks layout 1.22.0', { tag: ['@recurring'] }, () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  const modal = (page: Page) => page.locator('#recurring-modal');
  const row = (page: Page, text: string) => page.locator('.recurring-template-item', { hasText: text });
  const stored = (page: Page) =>
    page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-recurring-work') || '{"templates":[]}').templates);

  async function openWith(page: Page, templates: object[]) {
    await page.clock.setFixedTime(new Date('2026-10-22T10:00:00'));
    await page.addInitScript((list) => {
      if (localStorage.getItem('rec-seeded')) return;
      localStorage.setItem('rec-seeded', '1');
      localStorage.setItem('work-desk-recurring-work', JSON.stringify({ templates: list, deletedIds: {} }));
    }, templates);
    await openDesk(page);
    await page.locator('#recurring-btn').click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
  }
  const tpl = (id: string, content: string, extra: object = {}) =>
    ({ id, content, rule: 'weekdays', days: null, createdAt: '2026-10-01T09:00:00', lastInjectedDate: '2026-10-22', ...extra });

  test('quick-add bar: description, Repeats, and Add sit on one line with no formatting toolbar', async ({ page }) => {
    await openWith(page, []);
    const bar = modal(page).locator('.recurring-quick-row');
    const boxes = await Promise.all(['.rich-editor', '.recurring-rule-select', '.recurring-add-btn'].map((s) => bar.locator(s).boundingBox()));
    const mids = boxes.map((b) => Math.round(b!.y + b!.height / 2));
    expect(Math.max(...mids) - Math.min(...mids)).toBeLessThanOrEqual(2);
    expect(boxes[0]!.x).toBeLessThan(boxes[1]!.x);
    expect(boxes[1]!.x).toBeLessThan(boxes[2]!.x);
    await expect(modal(page).locator('.recurring-add-form .format-toolbar')).toHaveCount(0);
    await expect(modal(page).locator('.recurring-schedule-options')).toBeHidden();
    await bar.locator('.recurring-rule-select').selectOption('custom');
    await expect(modal(page).locator('.recurring-add-form .day-picker')).toBeVisible();

    await page.locator('label:has(#recurring-skip-holidays)').click();
    await expect(page.locator('#recurring-skip-holidays')).toBeChecked();
    await modal(page).locator('.recurring-add-form .day-btn[title="Tuesday"], .recurring-add-form .day-btn[title="Tue"]').click();
    await bar.locator('.rich-editor').click();
    await page.keyboard.type('Team sync #ace');
    await bar.locator('.recurring-add-btn').click();
    await expect(row(page, 'Team sync').locator('.recurring-rule-badge')).toHaveText('Tue');
    await expect(row(page, 'Team sync').locator('.recurring-skip-mark .icon-umbrella')).toBeVisible();
    await expect(row(page, 'Team sync').locator('.recurring-template-tags .tag-chip')).toHaveText(/ACE/);
    await expect(modal(page).locator('.recurring-footnote')).toHaveCount(0);
  });

  test('each row shows its schedule and next due date in columns', async ({ page }) => {
    await openWith(page, [
      tpl('a', 'Update the ACE Dashboard', { skipHolidays: true, tags: ['ace'] }),
      tpl('b', 'Submit timesheet', { rule: 'weekly', days: [5] }),
      tpl('c', 'Sprint planning prep', { rule: 'biweekly', startDate: '2026-10-13', days: [2] }),
      tpl('d', 'Due today, not on the desk yet', { rule: 'daily', lastInjectedDate: null }),
    ]);
    await expect(row(page, 'Update the ACE').locator('.recurring-next-due')).toHaveText('Tomorrow');
    await expect(row(page, 'Submit timesheet').locator('.recurring-next-due')).toHaveText('Tomorrow');
    await expect(row(page, 'Sprint planning').locator('.recurring-next-due')).toHaveText('Tue, Oct 27');
    await expect(row(page, 'Sprint planning').locator('.recurring-next-due')).toHaveAttribute('title', 'Next on Tuesday, October 27, 2026');
    await expect(modal(page).locator('.recurring-next-due').last()).toHaveText(/Today|Tomorrow/);
    const sched = await modal(page).locator('.recurring-schedule-cell').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
    expect(new Set(sched).size).toBe(1);
    const label = (await row(page, 'Submit timesheet').locator('.recurring-rule-badge').boundingBox())!;
    const due = (await row(page, 'Submit timesheet').locator('.recurring-next-due').boundingBox())!;
    expect(due.x).toBeGreaterThan(label.x + label.width);
    expect(Math.abs(due.y - label.y)).toBeLessThan(6);
    await expect(row(page, 'Update the ACE').locator('.recurring-skip-mark')).toHaveAttribute('title', 'Skips holidays and vacations');
    await expect(row(page, 'Submit timesheet').locator('.recurring-skip-mark')).toHaveCount(0);
  });

  test('the ⋮ menu opens, closes on an outside click and on Esc, and Esc again closes the modal', async ({ page }) => {
    await openWith(page, [tpl('a', 'Menu row'), tpl('b', 'Other row')]);
    const more = row(page, 'Menu row').locator('.recurring-more-btn');
    const menu = row(page, 'Menu row').locator('.recurring-more-menu');
    await expect(menu).toBeHidden();
    await more.click();
    await expect(menu).toBeVisible();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(menu.locator('.recurring-action-link')).toHaveText(['Edit', 'Add tag', 'Delete']);

    const scrollTop = () => modal(page).locator('.recurring-modal-body').evaluate((el) => el.scrollTop);
    expect(await scrollTop()).toBe(0);
    await modal(page).locator('.recurring-modal-header').click();
    await expect(menu).toBeHidden();

    // The last row's menu opens upward so it doesn't push the list into a scroll
    const otherMenu = row(page, 'Other row').locator('.recurring-more-menu');
    await row(page, 'Other row').locator('.recurring-more-btn').click();
    await expect(otherMenu).toBeVisible();
    await expect(otherMenu).toHaveClass(/up/);
    expect(await scrollTop()).toBe(0);
    await modal(page).locator('.recurring-template-content', { hasText: 'Other row' }).click();
    await expect(page.locator('.recurring-more-menu:not([hidden])')).toHaveCount(0);

    await more.click();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await expect(more).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(modal(page)).toHaveClass(/hidden/);
  });

  test('Edit replaces the row with a form and the modal stays open; Save and Cancel bring the row back', async ({ page }) => {
    await openWith(page, [tpl('a', 'Editable row')]);
    await row(page, 'Editable row').locator('.recurring-more-btn').click();
    await row(page, 'Editable row').locator('.recurring-action-link', { hasText: 'Edit' }).click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    const form = page.locator('.recurring-template-item.editing');
    await expect(form).toBeVisible();
    await expect(form.locator('.format-toolbar')).toHaveCount(0);
    await expect(form.locator('.recurring-rule-select')).toHaveValue('weekdays');
    await form.locator('.recurring-rule-select').selectOption('daily');
    await form.locator('label.recurring-skip-toggle').click();
    await form.locator('.modal-btn.primary').click();
    await expect(row(page, 'Editable row').locator('.recurring-rule-badge')).toHaveText('Every day');
    expect((await stored(page))[0]).toMatchObject({ rule: 'daily', skipHolidays: true });

    await row(page, 'Editable row').locator('.recurring-more-btn').click();
    await row(page, 'Editable row').locator('.recurring-action-link', { hasText: 'Edit' }).click();
    await page.locator('.recurring-template-item.editing .modal-btn', { hasText: 'Cancel' }).click();
    await expect(page.locator('.recurring-template-item.editing')).toHaveCount(0);
    await expect(row(page, 'Editable row').locator('.recurring-next-due')).toBeVisible();
  });

  test('Edit form tags: × removes, + tag adds on Enter or click-away, Esc cancels, #tag in the text becomes a tag', async ({ page }) => {
    await openWith(page, [tpl('a', 'Tagged row', { tags: ['ace', 'dco'] })]);
    await row(page, 'Tagged row').locator('.recurring-more-btn').click();
    await row(page, 'Tagged row').locator('.recurring-action-link', { hasText: 'Edit' }).click();
    const form = page.locator('.recurring-template-item.editing');
    const chips = form.locator('.tag-chip');
    const addTag = form.locator('.recurring-action-link', { hasText: '+ tag' });
    const tagInput = form.locator('input[placeholder="tag name"]');
    await expect(chips).toHaveText([/ACE/, /DCO/]);

    await chips.filter({ hasText: 'DCO' }).locator('.tag-chip-remove').click();
    await expect(chips).toHaveText([/ACE/]);
    await expect(form).toBeVisible();
    await expect(modal(page)).not.toHaveClass(/hidden/);

    await addTag.click();
    await expect(tagInput).toBeFocused();
    await tagInput.fill('gsar');
    await tagInput.press('Enter');
    await expect(chips).toHaveText([/ACE/, /GSAR/]);
    await expect(modal(page)).not.toHaveClass(/hidden/);

    await addTag.click();
    await tagInput.fill('nope');
    await tagInput.press('Escape');
    await expect(tagInput).toHaveCount(0);
    await page.waitForTimeout(300);
    await expect(chips).toHaveText([/ACE/, /GSAR/]);
    await expect(modal(page)).not.toHaveClass(/hidden/);

    await addTag.click();
    await tagInput.fill('ace');
    await tagInput.press('Enter');
    await expect(chips).toHaveText([/ACE/, /GSAR/]);

    await addTag.click();
    await tagInput.fill('blurred');
    await form.locator('.recurring-add-title').click();
    await expect(chips).toHaveText([/ACE/, /GSAR/, /BLURRED/]);

    const editor = form.locator('.rich-editor');
    await editor.click();
    await editor.press('Control+a');
    await editor.pressSequentially('Tagged row renamed #weekly', { delay: 10 });
    await form.locator('.modal-btn.primary').click();
    await expect(page.locator('.recurring-template-item.editing')).toHaveCount(0);
    await expect(row(page, 'Tagged row renamed').locator('.recurring-template-tags .tag-chip')).toHaveText([/ACE/, /GSAR/, /BLURRED/, /WEEKLY/]);
    const [t] = await stored(page);
    expect(t.tags).toEqual(['ace', 'gsar', 'blurred', 'weekly']);
    expect(t.content).toContain('Tagged row renamed');
    expect(t.content).not.toContain('#weekly');
  });

  test('Edit form: removing every tag saves none; an empty description or missing day is refused and the form stays open', async ({ page }) => {
    await openWith(page, [tpl('a', 'Guarded row', { tags: ['ace'] })]);
    await row(page, 'Guarded row').locator('.recurring-more-btn').click();
    await row(page, 'Guarded row').locator('.recurring-action-link', { hasText: 'Edit' }).click();
    const form = page.locator('.recurring-template-item.editing');
    const save = form.locator('.modal-btn.primary');

    const editor = form.locator('.rich-editor');
    await editor.click();
    await editor.press('Control+a');
    await editor.press('Delete');
    await save.click();
    await expect(page.locator('#toast')).toContainText('Please enter a task description');
    await expect(form).toBeVisible();

    await editor.pressSequentially('Guarded row', { delay: 10 });
    await form.locator('.recurring-rule-select').selectOption('weekly');
    await save.click();
    await expect(page.locator('#toast')).toContainText('Please choose at least one day');
    await expect(form).toBeVisible();
    expect((await stored(page))[0]).toMatchObject({ rule: 'weekdays', tags: ['ace'] });

    await form.locator('.day-picker .day-btn[title="Friday"], .day-picker .day-btn[title="Fri"]').click();
    await form.locator('.tag-chip', { hasText: 'ACE' }).locator('.tag-chip-remove').click();
    await expect(form.locator('.tag-chip')).toHaveCount(0);
    await save.click();
    await expect(row(page, 'Guarded row').locator('.recurring-rule-badge')).toHaveText('Every Fri');
    await expect(row(page, 'Guarded row').locator('.recurring-template-tags .tag-chip')).toHaveCount(0);
    const [t] = await stored(page);
    expect(t).toMatchObject({ rule: 'weekly', days: [5] });
    expect(t.tags).toBeUndefined();
  });

  test('Add tag uses the tag picker: type and Enter, pick a suggestion, Esc cancels, × removes', async ({ page }) => {
    await page.addInitScript(() => {
      if (localStorage.getItem('work-desk-data-work-seeded')) return;
      localStorage.setItem('work-desk-data-work-seeded', '1');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: { '2026-10-20': { date: '2026-10-20', items: [
        { id: 'x1', type: 'task', content: 'Old', completed: false, shelved: false, boardColumn: 'new', comments: [], tags: ['dco'], createdAt: '2026-10-20T09:00:00' },
      ] } }, deletedIds: {} }));
    });
    await openWith(page, [tpl('a', 'Taggable row')]);
    const r = () => row(page, 'Taggable row');

    await r().locator('.recurring-more-btn').click();
    await r().locator('.recurring-action-link', { hasText: 'Add tag' }).click();
    const input = r().locator('.tag-input-inline');
    await expect(input).toBeFocused();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await input.fill('gsar');
    await input.press('Enter');
    await expect(r().locator('.recurring-template-tags .tag-chip')).toHaveText([/GSAR/]);

    await r().locator('.recurring-more-btn').click();
    await r().locator('.recurring-action-link', { hasText: 'Add tag' }).click();
    await r().locator('.tag-suggestion', { hasText: /dco/i }).click();
    await expect(r().locator('.recurring-template-tags .tag-chip')).toHaveCount(2);
    await expect(modal(page)).not.toHaveClass(/hidden/);

    await r().locator('.recurring-more-btn').click();
    await r().locator('.recurring-action-link', { hasText: 'Add tag' }).click();
    await r().locator('.tag-input-inline').press('Escape');
    await expect(r().locator('.tag-input-inline')).toHaveCount(0);
    await expect(modal(page)).not.toHaveClass(/hidden/);

    await r().locator('.recurring-more-btn').click();
    await r().locator('.recurring-action-link', { hasText: 'Add tag' }).click();
    await modal(page).locator('.recurring-modal-header').click();
    await expect(r().locator('.tag-input-inline')).toHaveCount(0);

    await r().locator('.tag-chip', { hasText: /GSAR/ }).locator('.tag-chip-remove').click();
    await expect(r().locator('.recurring-template-tags .tag-chip')).toHaveText([/DCO/]);
    expect((await stored(page))[0].tags).toEqual(['dco']);
    await expect(page.locator('#app-dialog')).toBeHidden();
  });

  test('Delete from the menu removes the row', async ({ page }) => {
    await openWith(page, [tpl('a', 'Doomed row'), tpl('b', 'Kept row')]);
    await row(page, 'Doomed row').locator('.recurring-more-btn').click();
    await row(page, 'Doomed row').locator('.recurring-action-link.danger', { hasText: 'Delete' }).click();
    await expect(row(page, 'Doomed row')).toHaveCount(0);
    await expect(row(page, 'Kept row')).toBeVisible();
    await expect(page.locator('#toast')).toContainText('Recurring task removed');
  });

  test('phone: the schedule and next due drop under the text, and the add bar wraps', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openWith(page, [tpl('a', 'A fairly long recurring task name for a phone')]);
    const r = row(page, 'A fairly long');
    const text = (await r.locator('.recurring-template-content').boundingBox())!;
    const next = (await r.locator('.recurring-next-due').boundingBox())!;
    const more = (await r.locator('.recurring-more-btn').boundingBox())!;
    expect(next.y).toBeGreaterThan(text.y + text.height - 2);
    expect(more.y).toBeLessThan(text.y + text.height);
    const scroll = await modal(page).locator('.recurring-modal-body').evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(scroll).toBeLessThanOrEqual(0);
    const editor = (await modal(page).locator('.recurring-quick-row .rich-editor').boundingBox())!;
    const select = (await modal(page).locator('.recurring-quick-row .recurring-rule-select').boundingBox())!;
    expect(select.y).toBeGreaterThan(editor.y + editor.height - 2);
  });

  test('Edit recurring from a card\'s ⋮ menu still opens the edit form', async ({ page }) => {
    await openWith(page, [tpl('a', 'From the card', { lastInjectedDate: null, rule: 'daily' })]);
    await page.locator('#recurring-close').click();
    const card = page.locator('.item-card', { hasText: 'From the card' });
    await expect(card).toBeVisible();
    await card.locator('.card-overflow-btn').click();
    await card.locator('.card-overflow-menu button', { hasText: 'Edit recurring' }).click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await expect(page.locator('.recurring-template-item.editing .recurring-rule-select')).toHaveValue('daily');
    await page.locator('.recurring-template-item.editing .modal-btn', { hasText: 'Cancel' }).click();
    await expect(modal(page)).toHaveClass(/hidden/);
  });
});

test.describe('Ctrl+Enter saves desk edits 1.21.0', { tag: ['@board'] }, () => {
  test('editing a task: Ctrl+Enter saves, Esc still cancels', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Ctrl enter task');
    const card = () => page.locator('.item-card', { hasText: 'Ctrl enter task' }).first();
    await card().locator('.item-content').dblclick();
    const editor = page.locator('.edit-input');
    await expect(editor).toBeFocused();
    await page.keyboard.press('End');
    await page.keyboard.type(' saved');
    await page.keyboard.press('Control+Enter');
    await expect(page.locator('.edit-input')).toHaveCount(0);
    await expect(page.locator('.item-card', { hasText: 'Ctrl enter task saved' })).toHaveCount(1);

    await page.locator('.item-card', { hasText: 'Ctrl enter task saved' }).locator('.item-content').dblclick();
    await expect(page.locator('.edit-input')).toBeFocused();
    await page.keyboard.type(' nope');
    await page.keyboard.press('Escape');
    await expect(page.locator('.edit-input')).toHaveCount(0);
    await expect(page.locator('.item-card', { hasText: 'nope' })).toHaveCount(0);
  });

  test('editing a comment: Ctrl+Enter saves it', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Comment ctrl task');
    const card = page.locator('.item-card', { hasText: 'Comment ctrl task' }).first();
    await card.locator('.card-action', { hasText: /^comment/i }).click();
    const trigger = card.locator('.add-comment-trigger');
    if (await trigger.isVisible()) await trigger.click();
    await card.locator('.add-comment-form .comment-input').click();
    await page.keyboard.type('First words');
    await card.locator('.comment-add-btn').click();
    const comment = page.locator('.comment', { hasText: 'First words' });
    await comment.hover();
    await comment.locator('.comment-action-edit').click();
    const editor = page.locator('.comment-edit-wrap .comment-input');
    await expect(editor).toBeFocused();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Second words');
    await page.keyboard.press('Control+Enter');
    await expect(page.locator('.comment-edit-wrap')).toHaveCount(0);
    await expect(page.locator('.comment', { hasText: 'Second words' })).toBeVisible();
  });
});

// ── Insights tab ───────────────────────────────────────────────────────
test.describe('Insights tab', { tag: ['@insights'] }, () => {
  async function seedAndOpenInsights(page: Page) {
    await page.addInitScript(() => {
      const today = new Date();
      const days: Record<string, { items: any[] }> = {};
      for (let i = 0; i < 7; i++) {
        const d = new Date(today);
        d.setDate(d.getDate() - i);
        const key = d.toISOString().slice(0, 10);
        days[key] = {
          items: [
            { id: `task-${i}-1`, type: 'task', content: `Task A day ${i}`, completed: true, shelved: false, boardColumn: 'active', comments: [], createdAt: d.toISOString() },
            { id: `task-${i}-2`, type: 'task', content: `Task B day ${i}`, completed: false, shelved: false, boardColumn: 'new', comments: [], createdAt: d.toISOString() },
            { id: `note-${i}`, type: 'note', content: `Note day ${i}`, comments: [], createdAt: d.toISOString() },
          ],
        };
      }
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    });
    await page.goto('/work-desk.html');
    await dismissAuthModal(page);
    await page.locator('#tab-insights').click();
    await expect(page.locator('#insights-view')).toBeVisible();
  }

  test('clicking the Insights tab shows the insights view', async ({ page }) => {
    await seedAndOpenInsights(page);
    await expect(page.locator('#insights-view')).not.toHaveClass(/hidden/);
  });

  test('insights view shows period selector (Week/Month/Year)', async ({ page }) => {
    await seedAndOpenInsights(page);
    await expect(page.locator('.period-tab', { hasText: 'Week' })).toBeVisible();
    await expect(page.locator('.period-tab', { hasText: 'Month' })).toBeVisible();
    await expect(page.locator('.period-tab', { hasText: 'Year' })).toBeVisible();
  });

  test('insights view renders productivity summary card', async ({ page }) => {
    await seedAndOpenInsights(page);
    await expect(page.locator('.productivity-metrics-card')).toBeVisible();
  });

  test('switching to Month period re-renders insights', async ({ page }) => {
    await seedAndOpenInsights(page);
    await page.locator('.period-tab', { hasText: 'Month' }).click();
    await expect(page.locator('.period-tab.active', { hasText: 'Month' })).toBeVisible();
    await expect(page.locator('.productivity-metrics-card')).toBeVisible();
  });

  test('switching to Year period re-renders insights', async ({ page }) => {
    await seedAndOpenInsights(page);
    await page.locator('.period-tab', { hasText: 'Year' }).click();
    await expect(page.locator('.period-tab.active', { hasText: 'Year' })).toBeVisible();
  });

  test('navigation arrows exist and prev arrow updates the stored anchor', async ({ page }) => {
    await seedAndOpenInsights(page);
    const insightsNav = page.locator('#insights-view .insights-nav');
    await expect(insightsNav.locator('.nav-arrow').first()).toBeVisible();
    await expect(insightsNav.locator('.nav-arrow').last()).toBeVisible();

    const anchorBefore = await page.evaluate(() => localStorage.getItem('work-desk-insights-anchor'));
    await insightsNav.locator('.nav-arrow').first().click();
    const anchorAfter = await page.evaluate(() => localStorage.getItem('work-desk-insights-anchor'));
    expect(anchorAfter).not.toBe(anchorBefore);
  });

  test('insights chart container is rendered', async ({ page }) => {
    await seedAndOpenInsights(page);
    const chart = page.locator('#insights-view').locator('.insight-bars, .line-chart-wrap, .stacked-chart-wrap, .pie-chart-wrap');
    await expect(chart.first()).toBeVisible();
  });

  test('returning to Desk tab hides insights view', async ({ page }) => {
    await seedAndOpenInsights(page);
    await page.locator('.app-tab', { hasText: 'Desk' }).click();
    await expect(page.locator('#insights-view')).toBeHidden();
  });

  test('day-by-day table labels rows with real dates and marks today as "(Today)"', async ({ page }) => {
    await seedAndOpenInsights(page);
    await page.locator('.period-tab', { hasText: 'Month' }).click();
    const firstCells = page.locator('.insight-table tbody tr td:first-child');
    await expect(firstCells.first()).toBeVisible();

    const expectedToday = await page.evaluate(() =>
      new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) + ' (Today)');
    const labels = await firstCells.allTextContents();
    expect(labels).toContain(expectedToday);
    expect(labels).not.toContain('Today');
    expect(labels).not.toContain('Yesterday');
  });
});

// ── Local-date seeding helpers (browser side) ──────────────────────────
function seedWorkDays(page: Page, build: string) {
  // `build` is a function body that receives (localKey, today) and returns a days map
  return page.addInitScript((body) => {
    const localKey = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const days = new Function('localKey', 'today', body)(localKey, new Date());
    localStorage.setItem('work-desk-list-context', 'work');
    localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
    localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
  }, build);
}

async function openSettingsBehavior(page: Page) {
  await page.locator('#density-toggle').click();
  await expect(page.locator('#density-popout')).toBeVisible();
  await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
}

// ── Carry-Over Analysis ────────────────────────────────────────────────
test.describe('Carry-Over Analysis', { tag: ['@insights'] }, () => {
  // Left unfinished Wed Mar 5, Wed Sep 10 (x2), and Wed Sep 24, 2025; each lands the next day
  async function openCarryInsights(page: Page, period: 'week' | 'month' | 'year', anchor: string) {
    // Pin "today" so the fixed 2025 dates stay inside the 12-month retention window
    await page.clock.setFixedTime(new Date('2025-12-15T10:00:00'));
    await page.addInitScript(([p, a]) => {
      const carried = (id: string, from: string) => ({
        // Completed so startup auto-carry leaves them where they landed
        id, type: 'task', content: `Carried ${id}`, completed: true, shelved: false,
        boardColumn: 'active', comments: [], createdAt: `${from}T09:00:00Z`, carriedFrom: from,
      });
      const days = {
        '2025-03-06': { items: [carried('m', '2025-03-05')] },
        '2025-09-11': { items: [carried('a', '2025-09-10'), carried('b', '2025-09-10')] },
        '2025-09-25': { items: [carried('c', '2025-09-24')] },
      };
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-insights-period', p);
      localStorage.setItem('work-desk-insights-anchor', a);
    }, [period, anchor]);
    await page.goto('/work-desk.html');
    await dismissAuthModal(page);
    await page.locator('#tab-insights').click();
    await expect(page.locator('.carryover-card')).toBeVisible();
  }

  const row = (page: Page, scope: string, label: string) =>
    page.locator(`${scope} .carryover-day-row`).filter({ has: page.locator('.carryover-day-label', { hasText: new RegExp(`^${label}$`) }) });

  test('Month view shows a by-week trend and the dates behind each weekday', async ({ page }) => {
    await openCarryInsights(page, 'month', '2025-09-15');
    const card = page.locator('.carryover-card');
    await expect(card.locator('.carryover-summary')).toHaveText('3 tasks left unfinished and carried forward this period');

    const trend = card.locator('.carryover-trend[data-carry-trend="week"]');
    await expect(trend.locator('.carryover-subtitle')).toHaveText('Carry-Over by Week');
    await expect(trend.locator('.carryover-day-label')).toHaveText(['Sep 1–7', 'Sep 8–14', 'Sep 15–21', 'Sep 22–28', 'Sep 29–30']);
    await expect(trend.locator('.carryover-day-count')).toHaveText(['0', '2', '0', '1', '0']);

    await expect(row(page, '.carryover-by-day', 'Wed').locator('.carryover-day-count')).toHaveText('3');
    await expect(row(page, '.carryover-by-day', 'Thu').locator('.carryover-day-count')).toHaveText('0');
    await expect(card.locator('.carryover-day-dates[data-weekday="Wed"]')).toHaveText('Sep 10 (2) · Sep 24 (1)');
    await expect(card.locator('.carryover-day-dates')).toHaveCount(1);

    // Dates sit inside their bar's track, and the full list is in the row's tooltip
    const wed = row(page, '.carryover-by-day', 'Wed');
    await expect(wed.locator('.carryover-day-bar .carryover-day-dates')).toHaveCount(1);
    await expect(wed).toHaveAttribute('title', 'Sep 10 (2), Sep 24 (1)');
    const rowBox = (await wed.boundingBox())!;
    const barBox = (await wed.locator('.carryover-day-bar').boundingBox())!;
    const datesBox = (await wed.locator('.carryover-day-dates').boundingBox())!;
    expect(rowBox.height).toBeLessThan(24);
    expect(datesBox.y).toBeGreaterThanOrEqual(barBox.y);
    expect(datesBox.y + datesBox.height).toBeLessThanOrEqual(barBox.y + barBox.height + 0.5);
    expect(datesBox.x + datesBox.width).toBeLessThanOrEqual(barBox.x + barBox.width);

    // Wed holds every carry-over (100% fill), so its dates go inside the fill
    await expect(wed.locator('.carryover-day-dates')).toHaveClass(/inside/);

    // Weekday bars stretch to the same width as the by-week bars
    const weekBar = (await trend.locator('.carryover-day-bar').first().boundingBox())!;
    const monBar = (await row(page, '.carryover-by-day', 'Mon').locator('.carryover-day-bar').boundingBox())!;
    expect(Math.abs(monBar.x - weekBar.x)).toBeLessThan(1);
    expect(Math.abs(monBar.width - weekBar.width)).toBeLessThan(1);
    expect(Math.abs(barBox.width - weekBar.width)).toBeLessThan(1);
  });

  test('Year view shows a 12-month trend and dates across the year', async ({ page }) => {
    await openCarryInsights(page, 'year', '2025-06-01');
    const card = page.locator('.carryover-card');
    await expect(card.locator('.carryover-summary')).toContainText('4 tasks');
    const trend = card.locator('.carryover-trend[data-carry-trend="month"]');
    await expect(trend.locator('.carryover-subtitle')).toHaveText('Carry-Over by Month');
    await expect(trend.locator('.carryover-day-row')).toHaveCount(12);
    await expect(row(page, '.carryover-trend', 'Mar').locator('.carryover-day-count')).toHaveText('1');
    await expect(row(page, '.carryover-trend', 'Sep').locator('.carryover-day-count')).toHaveText('3');
    await expect(card.locator('.carryover-day-dates[data-weekday="Wed"]')).toHaveText('Mar 5 (1) · Sep 10 (2) · Sep 24 (1)');
  });

  test('Week view keeps the weekday chart only (no trend, no date lists)', async ({ page }) => {
    await openCarryInsights(page, 'week', '2025-09-10');
    const card = page.locator('.carryover-card');
    await expect(card.locator('.carryover-trend')).toHaveCount(0);
    await expect(card.locator('.carryover-day-dates')).toHaveCount(0);
    await expect(row(page, '.carryover-by-day', 'Wed').locator('.carryover-day-count')).toHaveText('2');
  });

  test('period arrows re-render the card: hidden for a month with no carry-overs, back on return', async ({ page }) => {
    await openCarryInsights(page, 'month', '2025-09-15');
    const nav = page.locator('#insights-view .insights-nav');
    await nav.locator('.nav-arrow').first().click();
    await expect(nav.locator('.insights-nav-label')).toHaveText('August 2025');
    await expect(page.locator('.carryover-card')).toHaveCount(0);
    await nav.locator('.nav-arrow').last().click();
    await expect(nav.locator('.insights-nav-label')).toHaveText('September 2025');
    await expect(page.locator('.carryover-trend .carryover-day-row')).toHaveCount(5);
  });
});

async function readStreaks(page: Page) {
  await page.locator('#tab-insights').click();
  const values = page.locator('.streak-card .streak-value');
  await expect(values.first()).toBeVisible();
  const [current, longest] = (await values.allTextContents()).map(Number);
  await page.locator('#tab-desk').click();
  return { current, longest };
}

// ── Streaks: weekend handling ──────────────────────────────────────────
test.describe('Streak weekend handling', { tag: ['@insights'] }, () => {
  // Weekdays only across the last 11 calendar days (always spans at least one weekend)
  const WEEKDAYS_ONLY = `
    const days = {};
    for (let i = 0; i <= 10; i++) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      if (d.getDay() === 0 || d.getDay() === 6) continue;
      const key = localKey(d);
      days[key] = { date: key, items: [{ id: 'streak-' + i, type: 'task', content: 'Streak ' + i, completed: true, shelved: false, boardColumn: 'active', createdAt: d.toISOString() }] };
    }
    return days;
  `;

  test('toggle is on by default in Behavior settings', async ({ page }) => {
    await openDesk(page);
    await openSettingsBehavior(page);
    await expect(page.locator('#streak-skip-weekends-toggle')).toBeChecked();
  });

  test('with the toggle on, an idle weekend does not break the streak; turning it off does', async ({ page }) => {
    await seedWorkDays(page, WEEKDAYS_ONLY);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);

    const on = await readStreaks(page);
    expect(on.current).toBeGreaterThanOrEqual(6);
    expect(on.longest).toBe(on.current);

    await openSettingsBehavior(page);
    await openOptionsSectionFor(page, '#streak-skip-weekends-toggle');
    await page.locator('#streak-skip-weekends-toggle').click();
    await expect(page.locator('#streak-skip-weekends-toggle')).not.toBeChecked();

    const off = await readStreaks(page);
    expect(off.longest).toBeLessThanOrEqual(5);
    expect(off.longest).toBeLessThan(on.longest);
  });

  test('toggle choice persists across reload', async ({ page }) => {
    await openDesk(page);
    await openSettingsBehavior(page);
    await openOptionsSectionFor(page, '#streak-skip-weekends-toggle');
    await page.locator('#streak-skip-weekends-toggle').click();
    expect(await page.evaluate(() => localStorage.getItem('work-desk-streak-skip-weekends'))).toBe('false');

    await page.reload();
    await dismissAuthModal(page);
    await openSettingsBehavior(page);
    await expect(page.locator('#streak-skip-weekends-toggle')).not.toBeChecked();
  });

  test('planned tasks: Still open shows them as planned, rates ignore them, finishing one early counts (1.26.3)', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-11-18T10:00:00'));
    await page.addInitScript(() => {
      if (localStorage.getItem('planned-seeded')) return;
      localStorage.setItem('planned-seeded', '1');
      const t = (id: string, day: string, extra: Record<string, unknown> = {}) => ({
        id, type: 'task', content: id, completed: false, shelved: false, boardColumn: 'new', comments: [], tags: [], createdAt: `${day}T09:00:00`, ...extra,
      });
      const days = {
        '2026-11-16': { date: '2026-11-16', items: [t('mon1', '2026-11-16', { completed: true }), t('mon2', '2026-11-16', { completed: true })] },
        '2026-11-17': { date: '2026-11-17', items: [t('tue1', '2026-11-17', { completed: true }), t('Still to do', '2026-11-17', { tags: ['ace'] })] },
        '2026-11-20': { date: '2026-11-20', items: [t('Plan A', '2026-11-18', { tags: ['ace'] }), t('Plan B', '2026-11-18', { tags: ['ace'] })] },
      };
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-auto-carry-forward', 'false');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-insights-period', 'week');
      localStorage.setItem('work-desk-insights-anchor', '2026-11-18');
    });
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    const tile = (label: string) => page.locator('.stat-card', { has: page.locator('.stat-card-label', { hasText: new RegExp(`^${label}$`, 'i') }) });
    const aceCounts = page.locator('.tags-card .tag-breakdown-row[data-tag="ace"] .tag-breakdown-counts');

    await page.locator('#tab-insights').click();
    await expect(tile('Still open').locator('.stat-card-value')).toHaveText('1');
    await expect(tile('Still open').locator('.stat-card-sub')).toHaveText('+ 2 planned');
    await expect(tile('Active days').locator('.stat-card-value')).toHaveText('2');
    await expect(page.locator('.productivity-metrics-card .metrics-small')).toContainText('Completion rate 75%');
    await expect(aceCounts).toHaveText('0 done · 1 open · 2 planned');
    await expect(page.locator('.stat-card-sub')).toHaveCount(1);

    // Finish Plan A early on its own day: it counts as done, and one stays planned
    await page.locator('#tab-desk').click();
    await page.locator('#next-day').click();
    await page.locator('#next-day').click();
    await page.locator('.item-card', { hasText: 'Plan A' }).locator('.complete-edge').click();
    await expect(page.locator('.item.completed', { hasText: 'Plan A' })).toBeVisible();
    await page.locator('#tab-insights').click();
    await expect(tile('Completed').locator('.stat-card-value')).toHaveText('4');
    await expect(tile('Still open').locator('.stat-card-sub')).toHaveText('+ 1 planned');
    await expect(tile('Active days').locator('.stat-card-value')).toHaveText('2');
    await expect(page.locator('.productivity-metrics-card .metrics-small')).toContainText('Completion rate 80%');
    await expect(aceCounts).toHaveText('1 done · 1 open · 1 planned');

    // Next week holds only planned tasks: Insights still opens, with nothing open yet
    await page.locator('#tab-desk').click();
    for (let i = 0; i < 5; i++) await page.locator('#next-day').click();
    await addTask(page, 'Next week task');
    await page.locator('#tab-insights').click();
    await page.locator('.insights-nav .nav-arrow').last().click();
    await expect(page.locator('.insight-empty')).toHaveCount(0);
    await expect(tile('Still open').locator('.stat-card-sub')).toHaveText('+ 1 planned');
    await expect(tile('Active days').locator('.stat-card-value')).toHaveText('0');
  });

  test('tasks added for tomorrow and for next week leave the current streak alone (1.26.3)', async ({ page }) => {
    await seedWorkDays(page, WEEKDAYS_ONLY);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    const before = await readStreaks(page);
    expect(before.current).toBeGreaterThanOrEqual(6);

    await page.locator('#next-day').click();
    await addTask(page, 'Planned for tomorrow');
    await page.locator('#header-today-btn').click();
    expect(await readStreaks(page)).toEqual(before);

    for (let i = 0; i < 9; i++) await page.locator('#next-day').click();
    await addTask(page, 'Planned for next week');
    await page.locator('#header-today-btn').click();
    expect(await readStreaks(page)).toEqual(before);
  });
});

// ── Desk vs Projects separation ────────────────────────────────────────
test.describe('Desk vs Projects separation', { tag: ['@projects'] }, () => {
  async function createProject(page: Page, name: string) {
    await page.locator('#new-project-btn').click();
    await answerAppDialog(page, { value: name });
    await expect(page.locator('#project-title')).toHaveText(name);
  }

  test('switching to Projects hides the daily desk and shows the projects view', async ({ page }) => {
    await openDesk(page);
    await page.locator('#tab-projects').click();
    await expect(page.locator('#desk-view')).toBeHidden();
    await expect(page.locator('#add-form')).toBeHidden();
    await expect(page.locator('#date-title')).toBeHidden();
    await expect(page.locator('#projects-view')).toBeVisible();
  });

  test('clicking between projects keeps the daily desk hidden', async ({ page }) => {
    await openDesk(page);
    await page.locator('#tab-projects').click();
    await createProject(page, 'Separation Alpha');
    await createProject(page, 'Separation Beta');

    for (const name of ['Separation Alpha', 'Separation Beta', 'Separation Alpha']) {
      await page.locator('.project-list-item', { hasText: name }).click();
      await expect(page.locator('#project-title')).toHaveText(name);
      await expect(page.locator('#desk-view')).toBeHidden();
    }
  });

  test('returning to Work from Projects shows the desk again', async ({ page }) => {
    await openDesk(page);
    await page.locator('#tab-projects').click();
    await expect(page.locator('#desk-view')).toBeHidden();
    await page.locator('#tab-work').click();
    await expect(page.locator('#desk-view')).toBeVisible();
    await expect(page.locator('#projects-view')).toBeHidden();
  });

  test('Insights hides the desk and the projects view', async ({ page }) => {
    await openDesk(page);
    await page.locator('#tab-insights').click();
    await expect(page.locator('#desk-view')).toBeHidden();
    await expect(page.locator('#projects-view')).toBeHidden();
    await expect(page.locator('#insights-view')).toBeVisible();
  });
});

// ── Project lifecycle ──────────────────────────────────────────────────
test.describe('Project lifecycle', { tag: ['@projects'] }, () => {
  async function openProjects(page: Page, name: string) {
    await openDesk(page);
    await page.locator('#tab-projects').click();
    await page.locator('#new-project-btn').click();
    await answerAppDialog(page, { value: name });
    await expect(page.locator('#project-title')).toHaveText(name);
  }

  test('empty state prompts to select or create a project', async ({ page }) => {
    await openDesk(page);
    await page.locator('#tab-projects').click();
    await expect(page.locator('#project-empty')).toBeVisible();
    await expect(page.locator('.project-list-empty')).toHaveText('No projects yet');
  });

  test('rename updates the title and the sidebar list', async ({ page }) => {
    await openProjects(page, 'Before Rename');
    await page.locator('#project-rename-btn').click();
    await expect(page.locator('#app-dialog-input')).toHaveValue('Before Rename');
    await answerAppDialog(page, { value: 'After Rename' });
    await expect(page.locator('#project-title')).toHaveText('After Rename');
    await expect(page.locator('.project-list-item', { hasText: 'After Rename' })).toBeVisible();
    await expect(page.locator('.project-list-item', { hasText: 'Before Rename' })).toHaveCount(0);
  });

  test('dismissing the delete confirm keeps the project', async ({ page }) => {
    await openProjects(page, 'Keep Me');
    await page.locator('#project-delete-btn').click();
    expect(await answerAppDialog(page, { accept: false })).toBe('Delete project "Keep Me" and all its contents?');
    await expect(page.locator('#project-title')).toHaveText('Keep Me');
  });

  test('confirming delete removes the project and returns to the empty state', async ({ page }) => {
    await openProjects(page, 'Delete Me');
    await page.locator('#project-delete-btn').click();
    await answerAppDialog(page);
    await expect(page.locator('.project-list-item', { hasText: 'Delete Me' })).toHaveCount(0);
    await expect(page.locator('#project-empty')).toBeVisible();
  });

  test('adding a project note shows it in the Notes tab and updates the sidebar count', async ({ page }) => {
    await openProjects(page, 'Notes Project');
    await page.locator('#project-add-note-btn').click();
    const editor = page.locator('#project-notes-list .project-item-editor');
    await editor.click();
    await editor.pressSequentially('A project note', { delay: 15 });
    await page.locator('#project-notes-list button', { hasText: 'Save' }).click();

    await expect(page.locator('#project-notes-list .project-item-card', { hasText: 'A project note' })).toBeVisible();
    await expect(page.locator('.project-list-item', { hasText: 'Notes Project' })).toContainText('1 note');
  });

  test('Notes and Tasks tabs switch panes', async ({ page }) => {
    await openProjects(page, 'Tabs Project');
    await page.locator('.project-tab-btn[data-project-tab="tasks"]').click();
    await expect(page.locator('#project-pane-tasks')).toBeVisible();
    await expect(page.locator('#project-pane-notes')).toBeHidden();
    await page.locator('.project-tab-btn[data-project-tab="notes"]').click();
    await expect(page.locator('#project-pane-notes')).toBeVisible();
  });

  test('projects persist across reload', async ({ page }) => {
    await openProjects(page, 'Persistent Project');
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('.project-list-item', { hasText: 'Persistent Project' })).toBeVisible();
  });
});

// ── Work / Personal contexts ───────────────────────────────────────────
test.describe('Work / Personal contexts', { tag: ['@sidebar'] }, () => {
  test('tasks stay in their own context and the badge follows the tab', async ({ page }) => {
    await openDesk(page);
    await addTask(page, 'Work-only task');
    await expect(page.locator('#context-badge')).toHaveText('Work');

    await page.locator('#tab-personal').click();
    await expect(page.locator('#context-badge')).toHaveText('Personal');
    await expect(page.locator('.item-card', { hasText: 'Work-only task' })).toHaveCount(0);

    await addTask(page, 'Personal-only task');
    await page.locator('#tab-work').click();
    await expect(page.locator('.item-card', { hasText: 'Work-only task' })).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Personal-only task' })).toHaveCount(0);
  });
});

// ── Day navigation & notes ─────────────────────────────────────────────
test.describe('Day navigation', { tag: ['@calendar'] }, () => {
  test('next arrow leaves today and "Back to today" returns', async ({ page }) => {
    await openDesk(page);
    const todayTitle = await page.locator('#date-title').textContent();
    await expect(page.locator('#header-today-btn')).toBeHidden();

    await page.locator('#next-day').click();
    await expect(page.locator('#date-title')).not.toHaveText(todayTitle || '');
    await expect(page.locator('#header-today-btn')).toBeVisible();

    await page.locator('#header-today-btn').click();
    await expect(page.locator('#date-title')).toHaveText(todayTitle || '');
    await expect(page.locator('#header-today-btn')).toBeHidden();
  });

  test('prev arrow moves back one day', async ({ page }) => {
    await openDesk(page);
    const expected = await page.evaluate(() => {
      const d = new Date();
      d.setDate(d.getDate() - 1);
      return d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    });
    await page.locator('#prev-day').click();
    await expect(page.locator('#date-title')).toHaveText(expected);
  });
});

test.describe('Notes on the desk', { tag: ['@board'] }, () => {
  test('Note type adds a note item, not a task', async ({ page }) => {
    await openDesk(page);
    await page.locator('.type-btn[data-type="note"]').click();
    await expect(page.locator('.type-btn[data-type="note"]')).toHaveClass(/active/);
    await addTask(page, 'Desk note entry');

    const types = await page.evaluate(() => {
      const data = JSON.parse(localStorage.getItem('work-desk-data-work') || '{}');
      return Object.values<any>(data.days || {}).flatMap((d: any) => d.items)
        .filter((i: any) => i.content.includes('Desk note entry')).map((i: any) => i.type);
    });
    expect(types).toEqual(['note']);
  });
});

// ── Carry forward ──────────────────────────────────────────────────────
test.describe('Carry forward', { tag: ['@board'] }, () => {
  test('button moves yesterday\'s unfinished task to today and stamps carriedFrom', async ({ page }) => {
    await seedWorkDays(page, `
      const y = new Date(today); y.setDate(y.getDate() - 1);
      const key = localKey(y);
      return { [key]: { date: key, items: [
        { id: 'carry-me', type: 'task', content: 'Carry me forward', completed: false, shelved: false, boardColumn: 'active', createdAt: y.toISOString() },
        { id: 'done-stays', type: 'task', content: 'Done stays put', completed: true, shelved: false, boardColumn: 'active', createdAt: y.toISOString() },
      ] } };
    `);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);

    await expect(page.locator('#carry-forward-btn')).toBeVisible();
    await page.locator('#carry-forward-btn').click();
    await expect(page.locator('.item-card', { hasText: 'Carry me forward' })).toBeVisible();

    const result = await page.evaluate(() => {
      const d = new Date();
      const key = (x: Date) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
      const y = new Date(d); y.setDate(y.getDate() - 1);
      const data = JSON.parse(localStorage.getItem('work-desk-data-work') || '{}');
      const todayItems = data.days[key(d)]?.items || [];
      const yItems = data.days[key(y)]?.items || [];
      return {
        carried: todayItems.find((i: any) => i.id === 'carry-me')?.carriedFrom,
        yesterdayKey: key(y),
        leftBehind: yItems.map((i: any) => i.id),
      };
    });
    expect(result.carried).toBe(result.yesterdayKey);
    expect(result.leftBehind).toEqual(['done-stays']);
  });
});

test.describe('Auto carry toggle', { tag: ['@board', '@options'] }, () => {
  const YESTERDAY_UNFINISHED = `
    const y = new Date(today); y.setDate(y.getDate() - 1);
    const key = localKey(y);
    return { [key]: { date: key, items: [
      { id: 'left-open', type: 'task', content: 'Left open yesterday', completed: false, shelved: false, boardColumn: 'active', createdAt: y.toISOString() },
    ] } };
  `;

  async function itemLocation(page: Page) {
    return page.evaluate(() => {
      const key = (x: Date) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
      const t = new Date();
      const y = new Date(); y.setDate(y.getDate() - 1);
      const data = JSON.parse(localStorage.getItem('work-desk-data-work') || '{}');
      const has = (k: string) => (data.days[k]?.items || []).some((i: any) => i.id === 'left-open');
      return { onToday: has(key(t)), onYesterday: has(key(y)) };
    });
  }

  test('with Auto carry off, yesterday\'s unfinished tasks stay put and the manual button is offered', async ({ page }) => {
    await seedWorkDays(page, YESTERDAY_UNFINISHED);
    await page.addInitScript(() => localStorage.setItem('work-desk-auto-carry-forward', 'false'));
    await page.goto(DESK_URL);
    await dismissAuthModal(page);

    await expect(page.locator('#carry-forward-btn')).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Left open yesterday' })).toHaveCount(0);
    expect(await itemLocation(page)).toEqual({ onToday: false, onYesterday: true });

    await page.reload();
    await dismissAuthModal(page);
    expect(await itemLocation(page)).toEqual({ onToday: false, onYesterday: true });
  });

  test('with Auto carry on, yesterday\'s unfinished tasks move to today on load', async ({ page }) => {
    await seedWorkDays(page, YESTERDAY_UNFINISHED);
    await page.addInitScript(() => localStorage.setItem('work-desk-auto-carry-forward', 'true'));
    await page.goto(DESK_URL);
    await dismissAuthModal(page);

    await expect(page.locator('.item-card', { hasText: 'Left open yesterday' })).toBeVisible();
    expect(await itemLocation(page)).toEqual({ onToday: true, onYesterday: false });
  });

  test('turning Auto carry off in Behavior settings persists', async ({ page }) => {
    await openDesk(page);
    await openSettingsBehavior(page);
    await openOptionsSectionFor(page, '#auto-carry-toggle-popout');
    const toggle = page.locator('#auto-carry-toggle-popout');
    if (!(await toggle.isChecked())) await toggle.click();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect(await page.evaluate(() => localStorage.getItem('work-desk-auto-carry-forward'))).toBe('false');
  });
});

// ── Character encoding ─────────────────────────────────────────────────
test.describe('Rendered text has no mojibake', { tag: ['@docs'] }, () => {
  const MOJIBAKE = /â€|â†|Ã[\u0080-\u00BF\u0152-\u2122]|Â[\u00A0-\u00BF]|ðŸ|ï¸|\uFFFD/;

  async function expectClean(page: Page, selector: string) {
    const text = await page.locator(selector).innerText();
    const m = text.match(MOJIBAKE);
    expect(m, m ? `${selector}: …${text.slice(Math.max(0, m.index! - 30), m.index! + 30)}…` : '').toBeNull();
  }

  test('What\'s New, Help, Options, and the desk render real characters', async ({ page }) => {
    await openDesk(page);
    await expectClean(page, 'body');

    await openAccountMenu(page);
    await expectClean(page, '#account-menu');
    await page.locator('#version-btn').click();
    await expect(page.locator('#changelog-modal')).toBeVisible();
    // The newest entries render word for word, non-ASCII characters (→ ‹ ⋮ — ’) included, whatever the release
    const newest = await page.evaluate(() => {
      const items = (vs: { sections: { items: string[] }[] }[]) => vs.flatMap((v) => v.sections.flatMap((s) => s.items));
      const recent = items(CHANGELOG.slice(0, 3));
      const nonAscii = /[^\x00-\x7f]/;
      return recent.some((t) => nonAscii.test(t)) ? recent : [...recent, items(CHANGELOG).find((t) => nonAscii.test(t))];
    });
    expect(newest.join('')).toMatch(/[^\x00-\x7f]/);
    for (const item of newest) await expect(page.locator('#changelog-body')).toContainText(item);
    await expectClean(page, '#changelog-body');
    await page.locator('#changelog-modal-dismiss').click();

    await page.locator('#help-btn').click();
    await expect(page.locator('#help-modal')).toBeVisible();
    await expect(page.locator('#help-modal')).toContainText('→');
    await expect(page.locator('#help-modal')).toContainText('Sep 9 (2) · Sep 23 (1)');
    await expectClean(page, '#help-modal');
    await page.locator('#help-modal-close').click();

    await page.locator('#density-toggle').click();
    for (const tab of ['themes', 'appearance', 'behavior']) {
      await page.locator(`.options-nav-btn[data-options-tab="${tab}"]`).click();
      await expectClean(page, '#density-popout');
    }
    await page.locator('.options-nav-btn[data-options-tab="themes"]').click();
    for (const tier of ['light', 'medium', 'dark']) {
      await page.locator(`.theme-filter-btn[data-theme-filter="${tier}"]`).click();
      await expectClean(page, '#customize-theme-grid');
    }
    await expect(page.locator('#customize-theme-grid')).toContainText('Rosé Pine');
  });
});

// ── Help & What's New modals ───────────────────────────────────────────
test.describe('Help and What\'s New modals', { tag: ['@docs'] }, () => {
  test('help button opens the help modal and the close button dismisses it', async ({ page }) => {
    await openDesk(page);
    await page.locator('#help-btn').click();
    await expect(page.locator('#help-modal')).toBeVisible();
    await expect(page.locator('#help-modal')).toContainText('Weekends don\'t break streaks');
    await page.locator('#help-modal-close').click();
    await expect(page.locator('#help-modal')).toBeHidden();
  });

  test('Help opens with Quick start and Keyboard shortcuts unfolded and an index chip per section', async ({ page }) => {
    await openDesk(page);
    await page.locator('#help-btn').click();
    const modal = page.locator('#help-modal');
    const sections = modal.locator('.help-section');
    const chips = page.locator('#help-index button');
    await expect(chips).toHaveCount(await sections.count());
    await expect(chips).toHaveText(['Quick start', 'Cards', 'Tags', 'Comments', 'Recurring', 'Projects', 'Navigation', 'Insights', 'Options', 'Sync & data', 'Phone', 'Shortcuts']);
    await expect(chips.filter({ hasText: 'Sync & data' })).toHaveAttribute('title', 'Sync, backup & storage');
    const grid = await chips.evaluateAll((els) => {
      const boxes = els.map((e) => e.getBoundingClientRect());
      return {
        rows: new Set(boxes.map((b) => Math.round(b.top))).size,
        columns: new Set(boxes.map((b) => Math.round(b.left))).size,
        widths: new Set(boxes.map((b) => Math.round(b.width))).size,
        clipped: els.filter((e) => e.scrollWidth > e.clientWidth).length,
      };
    });
    expect(grid).toEqual({ rows: 3, columns: 4, widths: 1, clipped: 0 });
    await expect(modal.locator('.help-section:not([open])')).toHaveCount(0);
    await expect(modal.locator('.help-section[open]')).toHaveCount(12);

    const insights = modal.locator('#help-insights');
    await expect(insights.locator('li').first()).not.toBeInViewport();
    await chips.filter({ hasText: 'Insights' }).click();
    await expect(insights).toHaveAttribute('open', '');
    await expect(insights.locator('li').first()).toBeInViewport();
    await expect(modal).toBeVisible();

    await insights.locator('summary').click();
    await expect(insights).not.toHaveAttribute('open', '');
    await expect(insights.locator('li').first()).toBeHidden();
    await chips.filter({ hasText: 'Insights' }).click();
    await expect(insights).toHaveAttribute('open', '', { timeout: 2000 });
    await expect(modal.locator('#help-projects li', { hasText: 'Copy as Markdown' })).toBeVisible();
  });

  test('Help search narrows to matching lines, says when nothing matches, and Esc clears before closing', async ({ page }) => {
    await openDesk(page);
    await page.locator('#help-btn').click();
    const modal = page.locator('#help-modal');
    const search = page.locator('#help-search');

    await search.fill('quarterly');
    const visible = modal.locator('.help-section:not([hidden])');
    await expect(visible.locator('> summary')).toHaveText(['Recurring tasks']);
    await expect(modal.locator('#help-recurring')).toHaveAttribute('open', '');
    const shown = modal.locator('#help-recurring li:not([hidden])');
    await expect(shown).toHaveCount(2);
    for (const text of await shown.allTextContents()) expect(text.toLowerCase()).toContain('quarterly');
    await expect(page.locator('#help-index button:not(.hidden)')).toHaveText(['Recurring']);

    await search.fill('  OPTIONS  ');
    await expect(modal.locator('#help-options li:not([hidden])')).toHaveCount(7);
    await expect(modal.locator('#help-options')).toHaveAttribute('open', '');

    await search.fill('zzqx');
    await expect(page.locator('#help-no-results')).toBeVisible();
    await expect(visible).toHaveCount(0);

    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(modal).toBeVisible();
    await expect(page.locator('#help-no-results')).toBeHidden();
    await expect(modal.locator('.help-section:not([open])')).toHaveCount(0);
    await expect(modal.locator('.help-section:not([hidden])')).toHaveCount(await modal.locator('.help-section').count());
    await search.press('Escape');
    await expect(modal).toBeHidden();
  });

  test('Help resets its search and sections each time it opens, with every section open', async ({ page }) => {
    await openDesk(page);
    await page.locator('#help-btn').click();
    await page.locator('#help-search').fill('tags');
    await page.locator('#help-modal-dismiss').click();
    await page.locator('#help-btn').click();
    await expect(page.locator('#help-search')).toHaveValue('');
    await expect(page.locator('#help-modal .help-section:not([open])')).toHaveCount(0);
    await page.locator('#help-cards > summary').click();
    await expect(page.locator('#help-cards')).not.toHaveAttribute('open', '');
    await page.locator('#help-modal-dismiss').click();
    await page.locator('#help-btn').click();
    await expect(page.locator('#help-cards')).toHaveAttribute('open', '');
    await expect(page.locator('#help-index button.hidden')).toHaveCount(0);
  });

  test('clicking the help backdrop closes it', async ({ page }) => {
    await openDesk(page);
    await page.locator('#help-btn').click();
    await page.locator('#help-modal').click({ position: { x: 5, y: 5 } });
    await expect(page.locator('#help-modal')).toBeHidden();
  });

  test('version button opens What\'s New for the current version and marks it seen', async ({ page }) => {
    await openDesk(page);
    const label = (await page.locator('#version-btn').textContent())?.trim() || '';
    expect(label).toMatch(/^v\d+\.\d+\.\d+$/);

    await openAccountMenu(page);
    await page.locator('#version-btn').click();
    await expect(page.locator('#account-menu')).toBeHidden();
    await expect(page.locator('#changelog-modal')).toBeVisible();
    await expect(page.locator('#changelog-body')).toContainText(label.slice(1));

    await page.locator('#changelog-modal-dismiss').click();
    await expect(page.locator('#changelog-modal')).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('work-desk-last-seen-version'))).toBe(label.slice(1));
    await expect(page.locator('#whats-new-link')).toBeHidden();
    await expect(page.locator('#version-new-dot')).toBeHidden();
  });
});

// ── What's new link + version footer (1.13.2) ──────────────────────────
test.describe('What\'s new link and version footer (1.13.2)', { tag: ['@docs', '@sidebar'] }, () => {
  const headerHeight = (page: Page) =>
    page.evaluate(() => Math.round(document.querySelector('.sidebar-header')!.getBoundingClientRect().height));
  const box = async (page: Page, sel: string) => (await page.locator(sel).boundingBox())!;

  test('unseen update: link sits under the subtitle; opening keeps it, closing removes it and restores the header height', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedLayout(page);
    const link = page.locator('#whats-new-link');
    await expect(link).toBeVisible();
    await expect(link).toHaveText("What's new");
    await expect(page.locator('#version-new-dot')).toBeVisible();
    const sub = await box(page, '#logo-sub');
    const linkBox = await box(page, '#whats-new-link');
    expect(linkBox.y).toBeGreaterThanOrEqual(sub.y + sub.height - 1);
    expect(Math.abs(linkBox.x - sub.x)).toBeLessThan(2);
    await expect(page.locator('#logo-sub #version-btn')).toHaveCount(0);
    const tallHeader = await headerHeight(page);

    await link.click();
    await expect(page.locator('#changelog-modal')).toBeVisible();
    await expect(link).toBeVisible();

    await page.locator('#changelog-modal-close').click();
    await expect(page.locator('#changelog-modal')).toBeHidden();
    await expect(link).toBeHidden();
    const normalHeader = await headerHeight(page);
    expect(normalHeader).toBeLessThan(tallHeader);
    expect(normalHeader).toBe(50);
    await expect(page.locator('#sidebar-today-glance')).toBeVisible();

    await page.reload();
    await dismissAuthModal(page);
    await expect(link).toBeHidden();
    expect(await headerHeight(page)).toBe(normalHeader);
  });

  for (const how of ['Got it', 'backdrop', 'Escape'] as const) {
    test(`closing the changelog with ${how} also removes the link`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await seedLayout(page);
      await page.locator('#whats-new-link').click();
      await expect(page.locator('#changelog-modal')).toBeVisible();
      if (how === 'Got it') await page.locator('#changelog-modal-dismiss').click();
      else if (how === 'backdrop') await page.locator('#changelog-modal').click({ position: { x: 5, y: 5 } });
      else await page.keyboard.press('Escape');
      await expect(page.locator('#changelog-modal')).toBeHidden();
      await expect(page.locator('#whats-new-link')).toBeHidden();
    });
  }

  test('version button sits at the bottom of the account menu and opens the changelog any time', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedLayout(page);
    const ver = page.locator('#account-menu > .sidebar-version > #version-btn');
    await expect(ver).toBeHidden();
    await openAccountMenu(page);
    await expect(ver).toBeVisible();
    await expect(ver).toHaveText(/^v\d+\.\d+\.\d+$/);
    const verBox = await box(page, '#version-btn');
    const signIn = await box(page, '#sb-signin-btn');
    expect(verBox.y).toBeGreaterThanOrEqual(signIn.y + signIn.height - 1);
    const menu = await box(page, '#account-menu');
    const btn = await box(page, '#account-menu-btn');
    expect(menu.y + menu.height).toBeLessThanOrEqual(btn.y);

    // Version click while the link is showing: closing still clears the link
    await ver.click();
    await expect(page.locator('#changelog-modal')).toBeVisible();
    await page.locator('#changelog-modal-dismiss').click();
    await expect(page.locator('#whats-new-link')).toBeHidden();

    // Already seen: it still opens the changelog, link never comes back
    await openAccountMenu(page);
    await ver.click();
    await expect(page.locator('#changelog-modal')).toBeVisible();
    await expect(page.locator('#changelog-body')).toContainText((await ver.textContent())!.slice(1));
    await page.locator('#changelog-modal-close').click();
    await expect(page.locator('#whats-new-link')).toBeHidden();
  });

  test('when the current version was already seen, no link shows and the header is normal height', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedLayout(page);
    const version = (await page.locator('#version-btn').textContent())!.slice(1);
    await page.evaluate((v) => localStorage.setItem('work-desk-last-seen-version', v), version);
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('#whats-new-link')).toBeHidden();
    expect(await headerHeight(page)).toBe(50);
    await expect(page.locator('#account-menu-btn-dot')).toBeHidden();
    await openAccountMenu(page);
    await expect(page.locator('#version-btn')).toBeVisible();
    await expect(page.locator('#account-menu-new-dot')).toBeHidden();
  });

  test('collapsed sidebar hides both; expanding brings them back', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedLayout(page);
    await page.locator('#sidebar-toggle').click();
    await expect.poll(() => page.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().width)).toBe(0);
    await expect(page.locator('#whats-new-link')).not.toBeInViewport();
    await expect(page.locator('#account-menu-btn')).not.toBeInViewport();
    await page.locator('#sidebar-toggle').click();
    await expect(page.locator('#whats-new-link')).toBeInViewport();
    await expect(page.locator('#account-menu-btn')).toBeInViewport();
    await page.locator('#whats-new-link').click();
    await expect(page.locator('#changelog-modal')).toBeVisible();
  });

  test('phone: link and footer stay hidden; the menu dot clears after closing What\'s new', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedLayout(page);
    await expect(page.locator('#whats-new-link')).toBeHidden();
    await expect(page.locator('.sidebar-version')).toBeHidden();
    await page.locator('#mobile-menu-btn').click();
    await expect(page.locator('#mobile-menu-new-dot')).toBeVisible();
    await page.locator('#mobile-menu-whatsnew').click();
    await expect(page.locator('#changelog-modal')).toBeVisible();
    await page.locator('#changelog-modal-dismiss').click();
    await page.locator('#mobile-menu-btn').click();
    await expect(page.locator('#mobile-menu-sheet')).toBeVisible();
    await expect(page.locator('#mobile-menu-new-dot')).toBeHidden();
    await expect(page.locator('#whats-new-link')).toBeHidden();
  });
});

// ── Insights 1.15.0 additions ──────────────────────────────────────────
// Fixed "today" of Tue Oct 6, 2026 (week Mon Oct 5 – Sun Oct 11)
test.describe('Insights 1.15.0 additions', { tag: ['@insights'] }, () => {
  async function openInsights(page: Page, period: 'week' | 'month' | 'year' = 'week', anchor = '2026-10-06') {
    await page.clock.setFixedTime(new Date('2026-10-06T10:00:00'));
    await page.addInitScript(([p, a]) => {
      if (localStorage.getItem('qol-seeded')) return;
      localStorage.setItem('qol-seeded', '1');
      const t = (id: string, content: string, extra: Record<string, unknown> = {}) => ({
        id, type: 'task', content, completed: false, shelved: false, boardColumn: 'new',
        comments: [], tags: [], createdAt: '2026-10-06T09:00:00', ...extra,
      });
      const days: Record<string, { date: string; items: any[] }> = {
        '2026-09-02': { date: '2026-09-02', items: [t('sep1', 'Early September win', { completed: true, createdAt: '2026-09-02T09:00:00' })] },
        '2026-09-14': { date: '2026-09-14', items: [t('s-old', 'Old cache spike', { shelved: true, tags: ['ids'], createdAt: '2026-09-14T09:00:00' })] },
        '2026-10-01': { date: '2026-10-01', items: [
          t('d1', 'Renew vendor contract', { completed: true, tags: ['ace'] }),
          t('d2', 'Review IDS batching', { completed: true, tags: ['ids'] }),
          t('s1', 'Draft Postgres migration plan', { shelved: true, tags: ['ace', 'postgres'], createdAt: '2026-10-01T09:00:00' }),
        ] },
        '2026-10-02': { date: '2026-10-02', items: Array.from({ length: 8 }, (_, i) =>
          t(`tg${i}`, `Tagged ${i}`, { completed: true, tags: [`tag${i}`] })) },
        '2026-10-03': { date: '2026-10-03', items: Array.from({ length: 8 }, (_, i) =>
          t(`sh${i}`, `Parked ${i}`, { shelved: true, createdAt: '2026-10-03T09:00:00' })) },
        '2026-10-05': { date: '2026-10-05', items: [
          t('s2', 'Look into flaky test', { shelved: true, createdAt: '2026-10-05T09:00:00' }),
          t('d3', 'Send sprint notes', { completed: true }),
        ] },
        '2026-10-06': { date: '2026-10-06', items: [
          t('o1', 'Follow up on silver layer', { tags: ['databricks'], carriedFrom: '2026-10-05', createdAt: '2026-09-17T09:00:00' }),
          t('o2', 'Write KT notes', { boardColumn: 'active', carriedFrom: '2026-10-05', createdAt: '2026-09-28T09:00:00' }),
          t('d4', 'Standup', { completed: true, tags: ['ace'] }),
        ] },
      };
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-auto-carry-forward', 'false');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-insights-period', p);
      localStorage.setItem('work-desk-insights-anchor', a);
    }, [period, anchor]);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await page.locator('#tab-insights').click();
    await expect(page.locator('#insights-view')).toBeVisible();
  }

  const expectDeskOn = async (page: Page, title: string, key: string) => {
    await expect(page.locator('#insights-view')).toBeHidden();
    await expect(page.locator('#date-title')).toHaveText(title);
    expect(await page.evaluate(() => localStorage.getItem('work-desk-selected-date'))).toBe(key);
  };
  const workDay = (page: Page, key: string) =>
    page.evaluate((k) => JSON.parse(localStorage.getItem('work-desk-data-work')!).days[k]?.items ?? null, key);

  test('clicking a Day-by-day row opens that day on the desk', async ({ page }) => {
    await openInsights(page, 'month');
    await page.locator('.insight-table .insight-day-link[data-open-day="2026-10-01"]').click();
    await expectDeskOn(page, 'Thursday, October 1, 2026', '2026-10-01');
    await expect(page.locator('#item-d1')).toBeVisible();
  });

  test('clicking a breakdown bar opens that day; Enter on a focused bar does too', async ({ page }) => {
    await openInsights(page, 'week');
    const bar = page.locator('.insight-bar-row[data-open-day="2026-10-05"]');
    await expect(bar).toHaveAttribute('role', 'button');
    await bar.click();
    await expectDeskOn(page, 'Monday, October 5, 2026', '2026-10-05');

    await page.locator('#tab-insights').click();
    await page.locator('.insight-bar-row[data-open-day="2026-10-06"]').focus();
    await page.keyboard.press('Enter');
    await expectDeskOn(page, 'Tuesday, October 6, 2026', '2026-10-06');
  });

  test('clicking a streak-strip square opens that day', async ({ page }) => {
    await openInsights(page, 'month');
    await page.locator('.streak-heatmap .heatmap-cell[data-open-day="2026-10-03"]').click();
    await expectDeskOn(page, 'Saturday, October 3, 2026', '2026-10-03');
  });

  test('Year view: a month bar opens that month in Insights, and a heatmap square opens the day', async ({ page }) => {
    await openInsights(page, 'year');
    await page.locator('.insight-bar-row[data-open-month="2026-09-01"]').click();
    await expect(page.locator('#insights-view')).toBeVisible();
    await expect(page.locator('.period-tab.active')).toHaveText('Month');
    await expect(page.locator('.insights-nav-label')).toHaveText('September 2026');
    expect(await page.evaluate(() => localStorage.getItem('work-desk-insights-period'))).toBe('month');

    await page.locator('.period-tab', { hasText: 'Year' }).click();
    await page.locator('.heatmap-wrap .heatmap-cell[data-open-day="2026-09-14"]').click();
    await expectDeskOn(page, 'Monday, September 14, 2026', '2026-09-14');
    await expect(page.locator('.heatmap-wrap .heatmap-cell.out-of-range[data-open-day]')).toHaveCount(0);
  });

  test('"This week" appears only away from the current week and returns to it, even from an empty week', async ({ page }) => {
    await openInsights(page, 'week');
    const btn = page.locator('.insights-current-btn');
    await expect(btn).toHaveCount(0);
    const label = page.locator('.insights-nav-label');
    const current = await label.textContent();

    for (let i = 0; i < 6; i++) await page.locator('.insights-nav .nav-arrow').first().click();
    await expect(page.locator('.insight-empty')).toBeVisible();
    await expect(btn).toHaveText('This week');
    await btn.click();
    await expect(page.locator('#insights-view')).toBeVisible();
    await expect(label).toHaveText(current!);
    await expect(btn).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('work-desk-insights-anchor'))).toBe('2026-10-06');

    await page.locator('.insights-nav .nav-arrow').last().click();
    await btn.click();
    await expect(label).toHaveText(current!);
  });

  test('"This month" and "This year" follow the period', async ({ page }) => {
    await openInsights(page, 'month');
    await page.locator('.insights-nav .nav-arrow').first().click();
    await expect(page.locator('.insights-current-btn')).toHaveText('This month');
    await page.locator('.insights-current-btn').click();
    await expect(page.locator('.insights-nav-label')).toHaveText('October 2026');
    await page.locator('.period-tab', { hasText: 'Year' }).click();
    await page.locator('.insights-nav .nav-arrow').first().click();
    await expect(page.locator('.insights-current-btn')).toHaveText('This year');
    await page.locator('.insights-current-btn').click();
    await expect(page.locator('.insights-nav-label')).toHaveText('2026');
  });

  test('comparison card: Week, Month to date, a finished Month, and Year', async ({ page }) => {
    await openInsights(page, 'week');
    const week = page.locator('.comparison-card[data-comparison="week"]');
    await expect(week.locator('.comparison-title')).toHaveText('Week-over-Week');
    // A week in progress is compared with the same days last week, as Month and Year are (1.26.3)
    await expect(week.locator('.comparison-hint')).toHaveText('So far this week, compared with Sep 28 – Sep 29');
    await expect(week.locator('.comparison-row').first().locator('.comp-previous')).toHaveText('(0 by this point last week)');
    await page.locator('.insights-nav .nav-arrow').first().click();
    await expect(page.locator('.comparison-card[data-comparison="week"] .comparison-hint')).toHaveCount(0);
    await page.locator('.insights-current-btn').click();

    await page.locator('.period-tab', { hasText: 'Month' }).click();
    const month = page.locator('.comparison-card[data-comparison="month"]');
    await expect(month.locator('.comparison-title')).toHaveText('Month-over-Month');
    await expect(month.locator('.comparison-hint')).toHaveText('So far this month, compared with Sep 1 – Sep 6');
    await expect(month.locator('.comparison-row').first().locator('.comp-current')).toHaveText('12');
    await expect(month.locator('.comparison-row').first().locator('.comp-previous')).toHaveText('(1 by this point last month)');
    await expect(month.locator('.comparison-row').first().locator('.change-good')).toHaveText('+11 ↑');

    await page.locator('.insights-nav .nav-arrow').first().click();
    const sept = page.locator('.comparison-card[data-comparison="month"]');
    await expect(sept.locator('.comparison-hint')).toHaveCount(0);
    await expect(sept.locator('.comparison-row').first().locator('.comp-previous')).toHaveText('(0 last month)');

    await page.locator('.period-tab', { hasText: 'Year' }).click();
    await expect(page.locator('.comparison-card[data-comparison="year"] .comparison-title')).toHaveText('Year-over-Year');
  });

  test('Tasks by Tag: counts per tag, No tag row, and Show all / Show fewer keep Insights open', async ({ page }) => {
    await openInsights(page, 'month');
    const card = page.locator('.tags-card');
    await expect(card.locator('.insight-card-title')).toHaveText('Tasks by Tag');
    const rows = card.locator('.tag-breakdown-row');
    await expect(rows).toHaveCount(9);
    await expect(rows.first()).toHaveAttribute('data-tag', 'ace');
    await expect(rows.first().locator('.tag-breakdown-counts')).toHaveText('2 done · 0 open · 1 shelved');
    await expect(card.locator('.tag-breakdown-row[data-tag=""] .tag-breakdown-name')).toHaveText('No tag');
    await expect(card.locator('.tag-breakdown-row[data-tag="databricks"] .tag-breakdown-counts')).toHaveText('0 done · 1 open · 1 carried');

    const toggle = card.locator('.insight-show-all');
    await expect(toggle).toHaveText('Show all (12)');
    await toggle.click();
    await expect(page.locator('#insights-view')).toBeVisible();
    await expect(page.locator('.tags-card .tag-breakdown-row')).toHaveCount(13);
    await expect(page.locator('.tags-card .insight-show-all')).toHaveText('Show fewer');
    await expect(page.locator('.tags-card .insight-show-all')).toHaveAttribute('aria-expanded', 'true');
    await page.locator('.tags-card .insight-show-all').click();
    await expect(page.locator('.tags-card .tag-breakdown-row')).toHaveCount(9);
  });

  test('Tasks by Tag hides the Show all link when there are 8 tags or fewer', async ({ page }) => {
    await openInsights(page, 'week');
    await expect(page.locator('.tags-card .tag-breakdown-row[data-tag="ace"]')).toBeVisible();
    await expect(page.locator('.tags-card .insight-show-all')).toHaveCount(0);
  });

  test('Lingering Tasks lists the oldest open tasks and Open jumps to the highlighted card', async ({ page }) => {
    await openInsights(page, 'week');
    const card = page.locator('.lingering-card');
    const rows = card.locator('.insight-task-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toHaveAttribute('data-item-id', 'o1');
    await expect(rows.first().locator('.insight-task-meta')).toHaveText('Open 19 days · created Sep 17 · last carried from Oct 5');
    await expect(rows.nth(1).locator('.insight-task-text')).toHaveText('Write KT notes');
    await rows.first().locator('.insight-task-btn.open').click();
    await expectDeskOn(page, 'Tuesday, October 6, 2026', '2026-10-06');
    await expect(page.locator('#item-o1')).toHaveClass(/search-highlight/);
  });

  test('Lingering Tasks ignores the period; Shelved Review hides when the period has no shelved tasks', async ({ page }) => {
    await openInsights(page, 'week', '2026-09-02');
    await expect(page.locator('.lingering-card .insight-task-row')).toHaveCount(2);
    await expect(page.locator('.shelved-card')).toHaveCount(0);
  });

  test('Shelved Review: list, Show all, footer, and Open', async ({ page }) => {
    await openInsights(page, 'month');
    const card = page.locator('.shelved-card');
    await expect(card.locator('.carryover-hint')).toHaveText('10 shelved tasks sitting on days in this period');
    await expect(card.locator('.insight-task-row')).toHaveCount(8);
    await expect(card.locator('.insight-task-row').first()).toHaveAttribute('data-item-id', 's1');
    await expect(card.locator('.insight-task-row').first().locator('.insight-task-meta')).toHaveText('On Oct 1 · 5 days ago');
    await expect(card.locator('.insight-card-foot')).toHaveText('All time: 11 shelved, oldest from Sep 14, 2026');

    await card.locator('.insight-show-all').click();
    await expect(page.locator('#insights-view')).toBeVisible();
    await expect(page.locator('.shelved-card .insight-task-row')).toHaveCount(10);
    await page.locator('.shelved-card .insight-show-all').click();
    await expect(page.locator('.shelved-card .insight-task-row')).toHaveCount(8);

    await page.locator('.shelved-card .insight-show-all').click();
    await page.locator('.shelved-card .insight-task-row[data-item-id="s2"] .insight-task-btn.open').click();
    await expectDeskOn(page, 'Monday, October 5, 2026', '2026-10-05');
    await expect(page.locator('#item-s2')).toHaveClass(/search-highlight/);
  });

  test('Bring back moves a shelved task to today\'s Active column and keeps Insights open', async ({ page }) => {
    await openInsights(page, 'month');
    const row = page.locator('.shelved-card .insight-task-row[data-item-id="s1"]');
    await row.locator('.insight-task-btn.bring-back').click();
    await expect(page.locator('#toast')).toContainText('Task brought back to today');
    await expect(page.locator('#insights-view')).toBeVisible();
    await expect(page.locator('.shelved-card .insight-task-row[data-item-id="s1"]')).toHaveCount(0);
    await expect(page.locator('.shelved-card .carryover-hint')).toHaveText('9 shelved tasks sitting on days in this period');
    await expect(page.locator('.lingering-card')).toBeVisible();

    const oct1 = await workDay(page, '2026-10-01');
    expect(oct1.map((i: any) => i.id)).not.toContain('s1');
    const today = await workDay(page, '2026-10-06');
    const s1 = today.find((i: any) => i.id === 's1');
    expect(s1).toMatchObject({ shelved: false, boardColumn: 'active', tags: ['ace', 'postgres'] });
    expect(s1.carriedFrom).toBeUndefined();

    await page.locator('#tab-desk').click();
    await expect(page.locator('#date-title')).toHaveText('Tuesday, October 6, 2026');
    await expect(page.locator('.board-column.active #item-s1')).toBeVisible();
  });

  test('bringing back the last shelved task in a period hides the card', async ({ page }) => {
    await openInsights(page, 'week', '2026-09-14');
    await expect(page.locator('.shelved-card .insight-task-row')).toHaveCount(1);
    await page.locator('.shelved-card .insight-task-btn.bring-back').click();
    await expect(page.locator('.shelved-card')).toHaveCount(0);
    await expect(page.locator('.insight-empty')).toBeVisible();
    await expect(page.locator('.insights-current-btn')).toHaveText('This week');
  });
});

// ── Options menu 1.15.1 polish ──────────────────────────────────────────
test.describe('Options menu 1.15.1 polish', { tag: ['@options'] }, () => {
  type Seed = { theme?: string; holidays?: { date: string; label: string }[]; tags?: boolean };
  const DEFAULT_HOLIDAYS = [
    { date: '2026-10-06', label: 'National Taco Day' },
    { date: '2026-10-31', label: 'Halloween' },
    { date: '2026-12-24', label: '<b>Eve</b>' },
  ];

  async function openOptions(page: Page, tab: 'themes' | 'appearance' | 'behavior', seed: Seed = {}, section?: string) {
    await page.clock.setFixedTime(new Date('2026-10-13T10:00:00'));
    await page.addInitScript((s) => {
      if (localStorage.getItem('opts-seeded')) return;
      localStorage.setItem('opts-seeded', '1');
      const items: any[] = [];
      if (s.tags) {
        for (let i = 0; i < 10; i++) {
          for (let n = 0; n < 10 - i; n++) {
            items.push({ id: `k${i}-${n}`, type: 'task', content: `Tagged ${i}.${n}`, completed: false, shelved: false,
              boardColumn: 'new', comments: [], tags: [`k${i}`], createdAt: '2026-10-13T09:00:00' });
          }
        }
      }
      const days = items.length ? { '2026-10-13': { date: '2026-10-13', items } } : {};
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      if (s.theme) localStorage.setItem('work-desk-theme', s.theme);
      if (s.holidays) localStorage.setItem('work-desk-custom-holidays', JSON.stringify(s.holidays));
    }, seed);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.locator(`.options-nav-btn[data-options-tab="${tab}"]`).click();
    if (section) await page.locator(`#options-pane-${tab} [data-options-open="${section}"]`).click();
  }
  const backToList = (page: Page) => backToOptionsList(page);

  const popout = (page: Page) => page.locator('#density-popout');
  const holidayRows = (page: Page) => page.locator('#custom-holidays-list .custom-holiday-item');

  const controlSnapshot = (page: Page) => page.evaluate(() => {
    const out: Record<string, string | boolean> = {};
    document.querySelectorAll<HTMLInputElement>('#options-pane-appearance input[type=checkbox], #options-pane-behavior input[type=checkbox]')
      .forEach(el => { out[el.id] = el.checked; });
    document.querySelectorAll<HTMLSelectElement>('#options-pane-appearance select, #options-pane-behavior select')
      .forEach(el => { out[el.id] = el.value; });
    out.density = document.getElementById('desk-view')!.dataset.density || 'comfortable';
    return out;
  });

  test('Themes: the pinned row leads with the current theme, on its own tier, from any tab', async ({ page }) => {
    await openOptions(page, 'themes', { theme: 'monokai' });
    await expect(page.locator('.theme-filter-btn[data-theme-filter="dark"]')).toHaveClass(/active/);
    await expect(page.locator('.theme-swatch.active')).toHaveAttribute('data-theme-id', 'monokai');
    const pin = page.locator('#theme-pins .theme-pin[data-theme-id="monokai"]');
    await expect(page.locator('#theme-pins .theme-pins-label')).toHaveText('Current · starred · recent');
    await expect(pin).toHaveAttribute('aria-current', 'true');
    await expect(pin).toHaveAttribute('title', 'Monokai (current)');

    await page.locator('.theme-filter-btn[data-theme-filter="light"]').click();
    await expect(popout(page)).toBeVisible();
    await expect(pin).toBeVisible();
    await pin.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'monokai');
  });

  test('Themes: a new install pins Default, and a picked Dim theme takes over the pinned row', async ({ page }) => {
    await openOptions(page, 'themes');
    await expect(page.locator('#theme-pins .theme-pin:not(.theme-pin-more)')).toHaveCount(1);
    await expect(page.locator('#theme-pins .theme-pin.active')).toHaveText('Default');
    await page.locator('.theme-filter-btn[data-theme-filter="medium"]').click();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="medium"]')).toHaveText('Dim');
    const first = page.locator('#customize-theme-grid .theme-swatch').first();
    const id = (await first.getAttribute('data-theme-id'))!;
    await first.click();
    await expect(popout(page)).toBeHidden();
    await page.locator('#density-toggle').click();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="medium"]')).toHaveClass(/active/);
    await expect(page.locator('#theme-pins .theme-pin').first()).toHaveAttribute('data-theme-id', id);
    await expect(page.locator('#theme-pins .theme-pin').first()).toHaveAttribute('aria-current', 'true');
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-theme-recent') || '[]'))).toEqual([id]);
  });

  test('Appearance: tag list shows 8 tags, Show all / Show fewer keep the menu open', async ({ page }) => {
    await openOptions(page, 'appearance', { tags: true }, 'tags');
    const rows = page.locator('#tag-color-list .tag-color-row');
    await expect(rows).toHaveCount(10);
    await expect(page.locator('#tag-color-list .tag-color-row:visible')).toHaveCount(8);
    await expect(rows.first()).toHaveAttribute('data-tag-row', 'k0');
    await expect(page.locator('#tag-color-list .tag-color-row[data-tag-row="k8"]')).toBeHidden();

    const more = page.locator('#tag-color-list .tag-color-more-btn');
    await expect(more).toHaveText('Show all (10)');
    await more.click();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('#tag-color-list .tag-color-row:visible')).toHaveCount(10);
    await expect(more).toHaveText('Show fewer');
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await more.click();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('#tag-color-list .tag-color-row:visible')).toHaveCount(8);
    expect(await page.locator('#tag-color-list').evaluate(el => getComputedStyle(el).overflowY)).toBe('visible');
  });

  test('Appearance: Reset only shows on a tag with a pinned color', async ({ page }) => {
    await openOptions(page, 'appearance', { tags: true }, 'tags');
    const row = page.locator('#tag-color-list .tag-color-row[data-tag-row="k1"]');
    const reset = row.locator('.tag-color-row-reset');
    await expect(reset).toBeHidden();
    await row.locator('.tag-color-input').fill('#22c55e');
    await expect(reset).toBeVisible();
    await expect(reset).toHaveText('Reset');
    await reset.click();
    await expect(popout(page)).toBeVisible();
    await expect(reset).toBeHidden();
    await expect(row).not.toHaveClass(/has-custom/);
  });

  test('Appearance: no Show all link with 8 tags or fewer', async ({ page }) => {
    await openOptions(page, 'appearance', {}, 'tags');
    await expect(page.locator('#tag-color-list .tag-color-empty')).toBeVisible();
    await expect(page.locator('#tag-color-list .tag-color-more-btn')).toHaveCount(0);
  });

  test('Behavior: Confirm before delete lives under Tasks and still saves', async ({ page }) => {
    await openOptions(page, 'behavior', {}, 'tasks');
    await expect(page.locator('[data-options-section="tasks"] #confirm-delete-toggle')).toBeVisible();
    await page.locator('label:has(#confirm-delete-toggle)').click();
    await expect(page.locator('#confirm-delete-toggle')).toBeChecked();
    expect(await page.evaluate(() => localStorage.getItem('work-desk-confirm-delete'))).toBe('true');
  });

  test('Behavior: holidays list readable dates, plain-text labels, and Show past / Hide past', async ({ page }) => {
    await openOptions(page, 'behavior', { holidays: DEFAULT_HOLIDAYS }, 'holidays');
    await expect(holidayRows(page)).toHaveCount(2);
    await expect(holidayRows(page).first().locator('.holiday-date')).toHaveText('Sat, Oct 31, 2026');
    await expect(holidayRows(page).first().locator('.holiday-label')).toHaveText('Halloween');
    await expect(holidayRows(page).nth(1).locator('.holiday-label')).toHaveText('<b>Eve</b>');
    await expect(holidayRows(page).nth(1).locator('.holiday-label')).toHaveAttribute('title', '<b>Eve</b>');
    await expect(holidayRows(page).nth(1).locator('b')).toHaveCount(0);

    const past = page.locator('#custom-holidays-list .custom-holidays-past-btn');
    await expect(past).toHaveText('Show past (1)');
    await past.click();
    await expect(popout(page)).toBeVisible();
    await expect(holidayRows(page)).toHaveCount(3);
    await expect(holidayRows(page).first()).toHaveClass(/is-past/);
    await expect(holidayRows(page).first().locator('.holiday-label')).toHaveText('National Taco Day');
    await expect(page.locator('#custom-holidays-list .custom-holidays-past-btn')).toHaveText('Hide past');
    await page.locator('#custom-holidays-list .custom-holidays-past-btn').click();
    await expect(popout(page)).toBeVisible();
    await expect(holidayRows(page)).toHaveCount(2);
  });

  test('Behavior: removing a past holiday and adding past and upcoming ones keep the menu open', async ({ page }) => {
    await openOptions(page, 'behavior', { holidays: DEFAULT_HOLIDAYS }, 'holidays');
    await page.locator('#custom-holidays-list .custom-holidays-past-btn').click();
    await holidayRows(page).first().locator('.holiday-remove').click();
    await expect(popout(page)).toBeVisible();
    await expect(holidayRows(page)).toHaveCount(2);
    await expect(page.locator('#custom-holidays-list .custom-holidays-past-btn')).toHaveCount(0);

    await page.locator('#custom-holiday-label').fill('Team offsite');
    await page.locator('#custom-holiday-date').fill('2026-10-01');
    await page.locator('#custom-holiday-add-btn').click();
    await expect(popout(page)).toBeVisible();
    await expect(holidayRows(page)).toHaveCount(3);
    await expect(holidayRows(page).first().locator('.holiday-label')).toHaveText('Team offsite');
    await expect(holidayRows(page).first()).toHaveClass(/is-past/);

    await page.locator('#custom-holiday-date').fill('2026-11-27');
    await page.locator('#custom-holiday-add-btn').click();
    await expect(holidayRows(page)).toHaveCount(4);
    await expect(holidayRows(page).nth(2).locator('.holiday-label')).toHaveText('(no label)');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-custom-holidays')!).map((h: any) => h.date));
    expect(saved).toEqual(['2026-10-01', '2026-10-31', '2026-11-27', '2026-12-24']);
  });

  test('Behavior: only past holidays shows "No upcoming holidays" with Show past', async ({ page }) => {
    await openOptions(page, 'behavior', { holidays: [{ date: '2026-10-06', label: 'National Taco Day' }] }, 'holidays');
    await expect(page.locator('#custom-holidays-list .custom-holidays-empty')).toHaveText('No upcoming holidays');
    await expect(holidayRows(page)).toHaveCount(0);
    await page.locator('#custom-holidays-list .custom-holidays-past-btn').click();
    await expect(holidayRows(page)).toHaveCount(1);
    await expect(page.locator('#custom-holidays-list .custom-holidays-empty')).toHaveCount(0);
  });

  test('Behavior: the label box gets its own full-width line', async ({ page }) => {
    await openOptions(page, 'behavior', {}, 'holidays');
    const label = await page.locator('#custom-holiday-label').boundingBox();
    const date = await page.locator('#custom-holiday-date').boundingBox();
    const row = await page.locator('#custom-holidays-section .custom-holiday-add-row').boundingBox();
    expect(label!.width).toBeGreaterThan(row!.width - 2);
    expect(date!.y).toBeGreaterThan(label!.y + label!.height - 1);

    const vacRow = await page.locator('#vacations-section .vacation-add-row').boundingBox();
    const [vLabel, vStart, vEnd, vAdd] = await Promise.all(['#vacation-label', '#vacation-start', '#vacation-end', '#vacation-add-btn']
      .map((s) => page.locator(s).boundingBox()));
    expect(vLabel!.width).toBeGreaterThan(vacRow!.width - 2);
    expect(vStart!.y).toBeGreaterThan(vLabel!.y + vLabel!.height - 1);
    expect(Math.abs(vStart!.y - vEnd!.y)).toBeLessThanOrEqual(1);
    expect(vStart!.x + vStart!.width).toBeLessThanOrEqual(vEnd!.x);
    expect(vEnd!.x + vEnd!.width).toBeLessThanOrEqual(vAdd!.x);
    expect(vAdd!.x + vAdd!.width).toBeLessThanOrEqual(vacRow!.x + vacRow!.width + 1);
  });

  test('Reset Behavior: cancel changes nothing; confirm restores defaults and keeps custom holidays', async ({ page }) => {
    await openOptions(page, 'behavior', { holidays: DEFAULT_HOLIDAYS });
    const fresh = await controlSnapshot(page);
    for (const sel of ['#confirm-delete-toggle', '#confetti-toggle', '#us-federal-holidays-toggle']) {
      await openOptionsSectionFor(page, sel);
      await page.locator(`label:has(${sel})`).click();
    }
    await openOptionsSectionFor(page, '#week-start-select');
    await page.locator('#week-start-select').selectOption('monday');
    await page.locator('#startup-view-select').selectOption('today');
    await page.locator('#quiet-weekends-select').selectOption('both');
    await openOptionsSectionFor(page, '#auto-collapse-completed-at');
    await page.locator('#auto-collapse-completed-at').selectOption('10');
    await backToList(page);
    const changed = await controlSnapshot(page);
    expect(changed).not.toEqual(fresh);

    await page.locator('[data-options-reset="behavior"]').click();
    await answerAppDialog(page, { accept: false });
    await expect(popout(page)).toBeVisible();
    expect(await controlSnapshot(page)).toEqual(changed);

    await page.locator('[data-options-reset="behavior"]').click();
    expect(await answerAppDialog(page)).toContain('Custom holidays and vacations are kept');
    await expect(page.locator('#toast')).toContainText('Behavior reset to defaults');
    await expect(popout(page)).toBeVisible();
    expect(await controlSnapshot(page)).toEqual(fresh);
    const stored = await page.evaluate(() => ({
      confirm: localStorage.getItem('work-desk-confirm-delete'),
      week: localStorage.getItem('work-desk-week-start'),
      holidays: JSON.parse(localStorage.getItem('work-desk-custom-holidays')!).length,
    }));
    expect(stored).toEqual({ confirm: 'false', week: 'sunday', holidays: 3 });

    await page.locator('[data-options-reset="behavior"]').click();
    await answerAppDialog(page);
    await expect(page.locator('#toast')).toContainText('Behavior is already on the defaults');
  });

  test('Reset Appearance: restores defaults, survives reload, keeps theme and pinned tag colors', async ({ page }) => {
    await openOptions(page, 'appearance', { theme: 'monokai', tags: true });
    const fresh = await controlSnapshot(page);
    await openOptionsSectionFor(page, '#font-size-select');
    await page.locator('#font-size-select').selectOption('large');
    await page.locator('#font-family-select').selectOption('jetbrains');
    await openOptionsSectionFor(page, '#sidebar-position-select');
    await page.locator('#sidebar-position-select').selectOption('right');
    await openOptionsSectionFor(page, '#tag-color-mode-select');
    await page.locator('#tag-color-mode-select').selectOption('palette');
    await page.locator('#tag-color-list .tag-color-row[data-tag-row="k0"] .tag-color-input').fill('#22c55e');
    await openOptionsSectionFor(page, '#card-glow-toggle');
    await page.locator('label:has(#card-glow-toggle)').click();
    await openOptionsSectionFor(page, '.density-option[data-density="compact"]');
    await page.locator('.density-option[data-density="compact"]').click();
    await expect(popout(page)).toBeVisible();
    await backToList(page);
    expect((await controlSnapshot(page)).density).toBe('compact');

    await page.locator('[data-options-reset="appearance"]').click();
    expect(await answerAppDialog(page)).toContain('Pinned tag colors are kept');
    await expect(page.locator('#toast')).toContainText('Appearance reset to defaults');
    await expect(popout(page)).toBeVisible();
    expect(await controlSnapshot(page)).toEqual(fresh);
    const kept = await page.evaluate(() => ({
      theme: localStorage.getItem('work-desk-theme'),
      pinned: JSON.parse(localStorage.getItem('work-desk-tag-colors') || '{}').k0,
    }));
    expect(kept).toEqual({ theme: 'monokai', pinned: '#22c55e' });

    await page.reload();
    await dismissAuthModal(page);
    expect(await controlSnapshot(page)).toEqual(fresh);
  });
});

// ── Board lanes 1.16.0: drop below a column ─────────────────────────────
test.describe('Board lanes 1.16.0', { tag: ['@board'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  async function openBoard(page: Page, opts: { newCount?: number; activeCount?: number; note?: boolean } = {}) {
    const { newCount = 12, activeCount = 1, note = false } = opts;
    await page.clock.setFixedTime(new Date('2026-10-13T10:00:00'));
    await page.addInitScript(([n, a, withNote]) => {
      if (localStorage.getItem('lane-seeded')) return;
      localStorage.setItem('lane-seeded', '1');
      const t = (id: string, content: string, extra: Record<string, unknown> = {}) => ({
        id, type: 'task', content, completed: false, shelved: false, boardColumn: 'new',
        comments: [], tags: [], createdAt: '2026-10-13T09:00:00', ...extra,
      });
      const items: any[] = [];
      for (let i = 0; i < n; i++) items.push(t(`n${i}`, `New task ${i + 1}`));
      for (let i = 0; i < a; i++) items.push(t(`a${i}`, `Active task ${i + 1}`, { boardColumn: 'active' }));
      items.push(t('c0', 'Finished already', { completed: true }));
      if (withNote) items.push({ id: 'note1', type: 'note', content: 'Meeting notes', comments: [], createdAt: '2026-10-13T09:00:00' });
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-auto-carry-forward', 'false');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: { '2026-10-13': { date: '2026-10-13', items } }, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    }, [newCount, activeCount, note] as const);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await expect(page.locator('.sprint-board')).toBeVisible();
  }

  // Starts a real mouse drag on a card and moves to (x, y) in viewport coordinates
  async function dragCardTo(page: Page, cardId: string, point: (page: Page) => Promise<{ x: number; y: number }>) {
    const card = page.locator(`#item-${cardId}`);
    await card.scrollIntoViewIfNeeded();
    const cb = (await card.boundingBox())!;
    const sx = cb.x + cb.width * 0.4;
    const sy = cb.y + cb.height / 2;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx + 15, sy + 10, { steps: 4 });
    const p = await point(page);
    await page.mouse.move(p.x, p.y, { steps: 10 });
    await page.mouse.move(p.x, p.y + 2, { steps: 2 });
  }

  const box = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!;
  const ghost = (page: Page) => page.locator('#board-lane-ghost');
  const columnIds = (page: Page, cls: string) =>
    page.locator(`.board-column.${cls} .item-card`).evaluateAll(els => els.map(e => e.id.replace(/^item-/, '')));

  test('dragging into the space under Active shows the lane and drops into Active', async ({ page }) => {
    await openBoard(page);
    await dragCardTo(page, 'n10', async (p) => {
      const a = await box(p, '.board-column.active');
      const card = await box(p, '#item-n10');
      return { x: a.x + a.width / 2, y: card.y + card.height / 2 };
    });
    await expect(ghost(page)).toBeVisible();
    await expect(ghost(page)).toHaveAttribute('data-target', 'active');
    await expect(page.locator('.board-lane-label')).toHaveText('Drop in Active');
    await expect(page.locator('.board-column.active .active-section')).toHaveClass(/drag-over/);
    await expect(page.locator('.board-column.new')).not.toHaveClass(/drag-over/);
    const g = (await ghost(page).boundingBox())!;
    const a = await box(page, '.board-column.active');
    expect(Math.abs(g.x - a.x)).toBeLessThan(2);
    expect(Math.abs(g.width - a.width)).toBeLessThan(2);

    await page.mouse.up();
    await expect(page.locator('#toast')).toContainText('Moved to Active');
    expect(await columnIds(page, 'active')).toContain('n10');
    expect(await columnIds(page, 'new')).not.toContain('n10');
    await expect(ghost(page)).toBeHidden();
    await expect(page.locator('.drag-over')).toHaveCount(0);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-work')!).days['2026-10-13'].items.find((i: any) => i.id === 'n10'));
    expect(saved.boardColumn).toBe('active');
  });

  test('the lane under Completed / Shelved marks the task done and highlights Completed only', async ({ page }) => {
    await openBoard(page);
    await dragCardTo(page, 'n8', async (p) => {
      const d = await box(p, '.board-column.done');
      const card = await box(p, '#item-n8');
      return { x: d.x + d.width / 2, y: card.y + card.height / 2 };
    });
    await expect(page.locator('.board-lane-label')).toHaveText('Drop in Completed');
    await expect(page.locator('.board-column.done .col-subsection[data-drop-target="completed"]')).toHaveClass(/drag-over/);
    await expect(page.locator('.board-column.done .col-subsection[data-drop-target="shelved"]')).not.toHaveClass(/drag-over/);
    await page.mouse.up();
    await expect(page.locator('#toast')).toContainText('Task completed');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-work')!).days['2026-10-13'].items.find((i: any) => i.id === 'n8'));
    expect(saved.completed).toBe(true);
    expect(saved.shelved).toBe(false);
  });

  test('when Active is the long column, the space under New drops into New', async ({ page }) => {
    await openBoard(page, { newCount: 1, activeCount: 10 });
    await dragCardTo(page, 'a8', async (p) => {
      const n = await box(p, '.board-column.new');
      const card = await box(p, '#item-a8');
      return { x: n.x + n.width / 2, y: card.y + card.height / 2 };
    });
    await expect(page.locator('.board-lane-label')).toHaveText('Drop in New');
    await page.mouse.up();
    await expect(page.locator('#toast')).toContainText('Moved to New');
    expect(await columnIds(page, 'new')).toContain('a8');
  });

  test('the gap between columns does not accept a drop', async ({ page }) => {
    await openBoard(page);
    await dragCardTo(page, 'n10', async (p) => {
      const n = await box(p, '.board-column.new');
      const a = await box(p, '.board-column.active');
      const card = await box(p, '#item-n10');
      return { x: (n.x + n.width + a.x) / 2, y: card.y + card.height / 2 };
    });
    await expect(ghost(page)).toBeHidden();
    await expect(page.locator('.board-column.active .active-section')).not.toHaveClass(/drag-over/);
    await page.mouse.up();
    expect(await columnIds(page, 'new')).toContain('n10');
    await expect(page.locator('.drag-over')).toHaveCount(0);
  });

  test('the Notes area below the board does not accept a drop', async ({ page }) => {
    await openBoard(page, { note: true });
    await dragCardTo(page, 'n11', async (p) => {
      const a = await box(p, '.board-column.active');
      const notes = await box(p, '.item-section');
      return { x: a.x + a.width / 2, y: notes.y + Math.min(notes.height / 2, 40) };
    });
    await expect(ghost(page)).toBeHidden();
    await page.mouse.up();
    expect(await columnIds(page, 'new')).toContain('n11');
  });

  test('moving from the lane back over New clears the lane; moving into the Active box keeps its own highlight', async ({ page }) => {
    await openBoard(page, { newCount: 6 });
    await dragCardTo(page, 'n5', async (p) => {
      const a = await box(p, '.board-column.active');
      return { x: a.x + a.width / 2, y: a.y + a.height + 60 };
    });
    await expect(ghost(page)).toBeVisible();
    await expect(page.locator('.board-column.active .active-section')).toHaveClass(/drag-over/);

    const n = await box(page, '.board-column.new');
    await page.mouse.move(n.x + n.width / 2, n.y + n.height - 30, { steps: 8 });
    await page.mouse.move(n.x + n.width / 2, n.y + n.height - 28, { steps: 2 });
    await expect(ghost(page)).toBeHidden();
    await expect(page.locator('.board-column.active .active-section')).not.toHaveClass(/drag-over/);

    const a = await box(page, '.board-column.active');
    await page.mouse.move(a.x + a.width / 2, a.y + 70, { steps: 8 });
    await page.mouse.move(a.x + a.width / 2, a.y + 72, { steps: 2 });
    await expect(ghost(page)).toBeHidden();
    await expect(page.locator('.board-column.active .active-section')).toHaveClass(/drag-over/);
    await expect(page.locator('.awaiting-section')).not.toHaveClass(/drag-over/);
    await page.mouse.up();
    await expect(page.locator('#toast')).toContainText('Moved to Active');
    expect(await columnIds(page, 'active')).toContain('n5');
    await expect(page.locator('.drag-over')).toHaveCount(0);
  });

  test('1.16.1: on a short board, the bottom of the page under Active still drops into Active', async ({ page }) => {
    await openBoard(page, { newCount: 3, activeCount: 1 });
    const boardBottom = (await box(page, '.sprint-board')).y + (await box(page, '.sprint-board')).height;
    await dragCardTo(page, 'n2', async (p) => {
      const a = await box(p, '.board-column.active');
      return { x: a.x + a.width / 2, y: 870 };
    });
    expect(870).toBeGreaterThan(boardBottom + 100);
    await expect(ghost(page)).toBeVisible();
    await expect(page.locator('.board-lane-label')).toHaveText('Drop in Active');
    await expect(page.locator('.board-column.active .active-section')).toHaveClass(/drag-over/);
    await page.mouse.up();
    await expect(page.locator('#toast')).toContainText('Moved to Active');
    expect(await columnIds(page, 'active')).toContain('n2');
    await expect(page.locator('.drag-over')).toHaveCount(0);
  });

  test('1.16.1: the far right margin drops into Completed; the far left margin is New', async ({ page }) => {
    await openBoard(page, { newCount: 3, activeCount: 1 });
    await dragCardTo(page, 'n1', async (p) => {
      const d = await box(p, '.board-column.done');
      return { x: d.x + d.width + 12, y: d.y + 40 };
    });
    await expect(page.locator('.board-column.done .col-subsection[data-drop-target="completed"]')).toHaveClass(/drag-over/);
    await expect(ghost(page)).toBeHidden();
    const n = await box(page, '.board-column.new');
    await page.mouse.move(n.x - 10, 860, { steps: 8 });
    await page.mouse.move(n.x - 10, 862, { steps: 2 });
    await expect(ghost(page)).toBeVisible();
    await expect(page.locator('.board-lane-label')).toHaveText('Drop in New');
    await expect(page.locator('.board-column.done .drag-over')).toHaveCount(0);
    const d = await box(page, '.board-column.done');
    await page.mouse.move(d.x + d.width + 12, d.y + 40, { steps: 8 });
    await page.mouse.move(d.x + d.width + 12, d.y + 42, { steps: 2 });
    await page.mouse.up();
    await expect(page.locator('#toast')).toContainText('Task completed');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-work')!).days['2026-10-13'].items.find((i: any) => i.id === 'n1'));
    expect(saved.completed).toBe(true);
  });

  test('1.16.1: dragging over the sidebar or the header above the board is not a lane', async ({ page }) => {
    await openBoard(page, { newCount: 3, activeCount: 1 });
    await dragCardTo(page, 'n0', async (p) => {
      const s = await box(p, '.sidebar');
      return { x: s.x + s.width / 2, y: 700 };
    });
    await expect(ghost(page)).toBeHidden();
    const a = await box(page, '.board-column.active');
    await page.mouse.move(a.x + a.width / 2, a.y - 30, { steps: 8 });
    await page.mouse.move(a.x + a.width / 2, a.y - 28, { steps: 2 });
    await expect(ghost(page)).toBeHidden();
    await page.mouse.up();
    expect(await columnIds(page, 'new')).toContain('n0');
  });

  test('stacked columns (1000px wide) have no lanes', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 900 });
    await openBoard(page, { newCount: 3 });
    await dragCardTo(page, 'n1', async (p) => {
      const d = await box(p, '.board-column.done');
      return { x: d.x + d.width / 2, y: d.y + d.height + 10 };
    });
    await expect(ghost(page)).toHaveCount(0);
    await page.mouse.up();
    expect(await columnIds(page, 'new')).toContain('n1');
  });
});

// ── Patterned background 1.16.1 ─────────────────────────────────────────
test.describe('Patterned background 1.16.1', { tag: ['@options'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  async function openAppearance(page: Page, stored?: Record<string, string>) {
    await page.clock.setFixedTime(new Date('2026-10-13T10:00:00'));
    await page.addInitScript((s) => {
      if (localStorage.getItem('bgp-seeded')) return;
      localStorage.setItem('bgp-seeded', '1');
      const items = [{ id: 'n1', type: 'task', content: 'Review PR', completed: false, shelved: false, boardColumn: 'new', comments: [], tags: [], createdAt: '2026-10-13T09:00:00' }];
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: { '2026-10-13': { date: '2026-10-13', items } }, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      for (const [k, v] of Object.entries(s || {})) localStorage.setItem(k, v);
    }, stored);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    if ((page.viewportSize()?.width ?? 1440) <= 768) {
      await page.locator('#mobile-menu-btn').click();
      await page.locator('#mobile-menu-options').click();
    } else {
      await page.locator('#density-toggle').click();
    }
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(page.locator('#options-pane-appearance')).toBeVisible();
    await page.locator('#options-pane-appearance [data-options-open="background"]').click();
    await expect(page.locator('[data-options-section="background"]')).toBeVisible();
  }

  const popout = (page: Page) => page.locator('#density-popout');
  const tiles = (page: Page) => page.locator('#bg-pattern-grid .bg-pattern-tile');
  // Theme switches cross-fade the background; read it once the fade settles
  const mainTile = async (page: Page) => {
    const raw = () => page.locator('.main').evaluate(el => getComputedStyle(el).backgroundImage);
    let settled = '';
    await expect.poll(async () => (settled = await raw()).startsWith('cross-fade')).toBe(false);
    return decodeURIComponent(settled);
  };

  test('off by default: just the toggle, no pattern on the page', async ({ page }) => {
    await openAppearance(page);
    await expect(page.locator('#bg-pattern-toggle')).not.toBeChecked();
    await expect(page.locator('#bg-pattern-controls')).toBeHidden();
    expect(await mainTile(page)).toBe('none');
  });

  test('turning it on shows 20 patterns four across and the slider, applies Graph paper at 10%, and keeps Options open', async ({ page }) => {
    await openAppearance(page);
    await page.locator('label:has(#bg-pattern-toggle)').click();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('#bg-pattern-controls')).toBeVisible();
    await expect(tiles(page)).toHaveCount(20);
    expect(await tiles(page).evaluateAll(els => els.map(el => el.getAttribute('aria-label')))).toEqual(['Graph paper', 'Plus grid', 'Isometric',
      'Diagonal', 'Pinstripe', 'Crosshatch', 'Hexagon', 'Herringbone', 'Basketweave', 'Chevron', 'Greek key', 'Dot grid',
      'Brick', 'Windowpane', 'Circuit', 'Starfield', 'Snow crystals', 'Cherry petals', 'Water ripples', 'Maple leaves']);
    const tops = await tiles(page).evaluateAll(els => els.map(el => Math.round(el.getBoundingClientRect().top)));
    expect(new Set(tops).size).toBe(5);
    for (let r = 0; r < 5; r++) expect(new Set(tops.slice(r * 4, r * 4 + 4)).size).toBe(1);
    await expect(page.locator('.bg-pattern-tile.active')).toHaveAttribute('data-bg-pattern', 'graph');
    await expect(page.locator('#bg-pattern-name')).toHaveText('Graph paper');
    await expect(page.locator('#bg-pattern-strength-val')).toHaveText('10%');
    const tile = await mainTile(page);
    expect(tile).toContain('data:image/svg+xml');
    expect(tile).toContain("<g opacity='0.1'>");
    expect(tile).toContain("width='60'");
  });

  test('clicking every pattern applies it, marks it checked, and never closes Options', async ({ page }) => {
    await openAppearance(page, { 'work-desk-bg-pattern-on': 'true' });
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const tile = tiles(page).nth(i);
      const id = (await tile.getAttribute('data-bg-pattern'))!;
      await tile.click();
      await expect(popout(page)).toBeVisible();
      await expect(tile).toHaveClass(/active/);
      await expect(tile).toHaveAttribute('aria-checked', 'true');
      await expect(page.locator('.bg-pattern-tile.active')).toHaveCount(1);
      await expect(page.locator('#bg-pattern-name')).toHaveText((await tile.getAttribute('aria-label'))!);
      expect(await page.evaluate(() => localStorage.getItem('work-desk-bg-pattern'))).toBe(id);
      seen.add(await mainTile(page));
    }
    expect(seen.size).toBe(20);
  });

  test('the seasonal patterns survive a reload and draw in the theme ink', async ({ page }) => {
    await openAppearance(page, { 'work-desk-bg-pattern-on': 'true' });
    const ink = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--text').trim());
    for (const [id, name] of [['snow-crystals', 'Snow crystals'], ['cherry-petals', 'Cherry petals'], ['ripples', 'Water ripples'], ['maple-leaves', 'Maple leaves']]) {
      await page.locator(`.bg-pattern-tile[data-bg-pattern="${id}"]`).click();
      await expect(popout(page)).toBeVisible();
      await expect(page.locator('#bg-pattern-name')).toHaveText(name);
      expect(await mainTile(page)).toContain(ink);
    }
    await page.reload();
    await dismissAuthModal(page);
    expect(await page.evaluate(() => localStorage.getItem('work-desk-bg-pattern'))).toBe('maple-leaves');
    expect(await mainTile(page)).toContain('data:image/svg+xml');
  });

  test('Strength slider changes the pattern opacity live and the label follows', async ({ page }) => {
    await openAppearance(page, { 'work-desk-bg-pattern-on': 'true' });
    await page.locator('#bg-pattern-strength').fill('25');
    await expect(page.locator('#bg-pattern-strength-val')).toHaveText('25%');
    expect(await mainTile(page)).toContain("<g opacity='0.25'>");
    await page.locator('#bg-pattern-strength').fill('2');
    await expect(page.locator('#bg-pattern-strength-val')).toHaveText('2%');
    expect(await mainTile(page)).toContain("<g opacity='0.02'>");
    await expect(popout(page)).toBeVisible();
  });

  test('choices survive a reload; turning off hides the controls but remembers the pattern and strength', async ({ page }) => {
    await openAppearance(page, { 'work-desk-bg-pattern-on': 'true' });
    await page.locator('.bg-pattern-tile[data-bg-pattern="herringbone"]').click();
    await page.locator('#bg-pattern-strength').fill('18');
    await page.reload();
    await dismissAuthModal(page);
    expect(await mainTile(page)).toContain("<g opacity='0.18'>");
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(page.locator('#options-pane-appearance [data-options-open="background"]')).toHaveAttribute('title', 'Current: Herringbone · 18%');
    await page.locator('#options-pane-appearance [data-options-open="background"]').click();
    await expect(page.locator('.bg-pattern-tile.active')).toHaveAttribute('data-bg-pattern', 'herringbone');

    await page.locator('label:has(#bg-pattern-toggle)').click();
    await expect(page.locator('#bg-pattern-controls')).toBeHidden();
    expect(await mainTile(page)).toBe('none');
    await page.locator('label:has(#bg-pattern-toggle)').click();
    await expect(page.locator('.bg-pattern-tile.active')).toHaveAttribute('data-bg-pattern', 'herringbone');
    await expect(page.locator('#bg-pattern-strength-val')).toHaveText('18%');
  });

  test('switching to a dark theme recolors the pattern with the theme text color', async ({ page }) => {
    await openAppearance(page, { 'work-desk-bg-pattern-on': 'true' });
    const lightInk = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--text').trim());
    expect(await mainTile(page)).toContain(`stroke='${lightInk}'`);
    await page.locator('.options-nav-btn[data-options-tab="themes"]').click();
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await page.locator('#customize-theme-grid .theme-swatch').first().click();
    const textColor = () => page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--text').trim());
    await expect.poll(textColor).not.toBe(lightInk);
    const darkInk = await textColor();
    await expect.poll(() => mainTile(page)).toContain(`stroke='${darkInk}'`);
    if (!(await popout(page).isVisible())) await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await page.locator('#options-pane-appearance [data-options-open="background"]').click();
    const swatch = await page.locator('.bg-pattern-tile.active .bg-pattern-swatch').evaluate(el => decodeURIComponent(getComputedStyle(el).backgroundImage));
    expect(swatch).toContain(`stroke='${darkInk}'`);
  });

  test('arrow keys move between patterns', async ({ page }) => {
    await openAppearance(page, { 'work-desk-bg-pattern-on': 'true' });
    await page.locator('.bg-pattern-tile[data-bg-pattern="graph"]').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.bg-pattern-tile.active')).toHaveAttribute('data-bg-pattern', 'plus');
    await expect(page.locator('.bg-pattern-tile[data-bg-pattern="plus"]')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('.bg-pattern-tile.active')).toHaveAttribute('data-bg-pattern', 'crosshatch');
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.bg-pattern-tile.active')).toHaveAttribute('data-bg-pattern', 'pinstripe');
    await page.keyboard.press('ArrowUp');
    await expect(page.locator('.bg-pattern-tile.active')).toHaveAttribute('data-bg-pattern', 'graph');
    await page.locator('.bg-pattern-tile[data-bg-pattern="dot-grid"]').click();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('.bg-pattern-tile.active')).toHaveAttribute('data-bg-pattern', 'starfield');
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('.bg-pattern-tile.active')).toHaveAttribute('data-bg-pattern', 'maple-leaves');
    await expect(page.locator('.bg-pattern-tile[data-bg-pattern="maple-leaves"]')).toBeFocused();
    await expect(popout(page)).toBeVisible();
  });

  test('Reset Appearance turns the pattern off and restores Graph paper at 10%', async ({ page }) => {
    await openAppearance(page, { 'work-desk-bg-pattern-on': 'true', 'work-desk-bg-pattern': 'greek-key', 'work-desk-bg-pattern-strength': '30' });
    expect(await mainTile(page)).toContain("<g opacity='0.3'>");
    await backToOptionsList(page);
    await page.locator('[data-options-reset="appearance"]').click();
    await answerAppDialog(page);
    await expect(page.locator('#toast')).toContainText('Appearance reset to defaults');
    await expect(page.locator('#bg-pattern-toggle')).not.toBeChecked();
    expect(await mainTile(page)).toBe('none');
    const stored = await page.evaluate(() => [localStorage.getItem('work-desk-bg-pattern'), localStorage.getItem('work-desk-bg-pattern-strength')]);
    expect(stored).toEqual(['graph', '10']);
  });

  test('phone: the pattern grid fits the Options sheet and the pattern shows behind the board', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await openAppearance(page, { 'work-desk-bg-pattern-on': 'true' });
    const grid = page.locator('#bg-pattern-grid');
    await grid.scrollIntoViewIfNeeded();
    const g = (await grid.boundingBox())!;
    expect(g.x).toBeGreaterThanOrEqual(0);
    expect(g.x + g.width).toBeLessThanOrEqual(390);
    await page.locator('.bg-pattern-tile[data-bg-pattern="isometric"]').click();
    await expect(popout(page)).toBeVisible();
    expect(await mainTile(page)).toContain("height='41.57'");
  });
});

// ── Sidebar top / bottom 1.16.0 ─────────────────────────────────────────
test.describe('Card tags 1.16.0', { tag: ['@tags', '@board'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  const LONG = 'Sometimes if there are too many items under new, it becomes a chore to drag the item under the active card. Let us add the ability to drop in the middle of the page.';

  async function openTagged(page: Page) {
    await page.clock.setFixedTime(new Date('2026-10-13T10:00:00'));
    await page.addInitScript((long) => {
      if (localStorage.getItem('cardtags-seeded')) return;
      localStorage.setItem('cardtags-seeded', '1');
      const t = (id: string, extra: Record<string, unknown> = {}) => ({
        id, type: 'task', content: long, completed: false, shelved: false, boardColumn: 'new',
        comments: [], createdAt: '2026-10-13T09:00:00', ...extra,
      });
      const n = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'note', content: long, comments: [], createdAt: '2026-10-13T09:00:00', ...extra });
      const items = [
        t('tagged', { tags: ['workdesk'] }),
        t('plain'),
        t('many', { tags: ['workdesk', 'averyveryverylongtagnamethatkeepsgoing', 'eoyreview', 'ops'] }),
        t('later'),
        n('note-tagged', { tags: ['notes'] }),
        n('note-plain'),
      ];
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-auto-carry-forward', 'false');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: { '2026-10-13': { date: '2026-10-13', items } }, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    }, LONG);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await expect(page.locator('#item-plain')).toBeVisible();
  }

  // Width actually available to the text (content box minus padding) plus its rendered height
  const textBox = (page: Page, id: string) => page.locator(`#item-${id} .item-content`).evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      width: el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
      height: el.getBoundingClientRect().height,
    };
  });

  async function expectSameText(page: Page, a: string, b: string) {
    const [x, y] = [await textBox(page, a), await textBox(page, b)];
    expect(Math.abs(x.width - y.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(x.height - y.height)).toBeLessThanOrEqual(2);
  }

  async function expectChipsClearOfText(page: Page, id: string) {
    const chips = (await page.locator(`#item-${id} .tag-chip-row`).boundingBox())!;
    const text = (await page.locator(`#item-${id} .item-content`).boundingBox())!;
    const card = (await page.locator(`#item-${id}`).boundingBox())!;
    expect(chips.y + chips.height).toBeLessThanOrEqual(text.y + 1);
    expect(chips.x + chips.width).toBeLessThanOrEqual(card.x + card.width);
  }

  test('a tagged card wraps its text exactly like an untagged one', async ({ page }) => {
    await openTagged(page);
    await expectSameText(page, 'tagged', 'plain');
    await expectSameText(page, 'many', 'plain');
    await expectSameText(page, 'note-tagged', 'note-plain');
    for (const id of ['tagged', 'many', 'note-tagged']) await expectChipsClearOfText(page, id);
    await expect(page.locator('#item-many .tag-chip')).toHaveCount(4);
  });

  test('adding a tag through the tag button leaves the text width unchanged', async ({ page }) => {
    await openTagged(page);
    const card = page.locator('#item-later');
    const before = await textBox(page, 'later');
    await card.locator('button.card-action', { hasText: /^tag$/i }).click();
    await card.locator('.tag-input-inline').fill('fresh');
    await card.locator('.tag-input-inline').press('Enter');
    await expect(card.locator('.tag-chip-row .tag-chip-label')).toHaveText(['fresh']);
    const after = await textBox(page, 'later');
    expect(Math.abs(after.width - before.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(2);
    await expectChipsClearOfText(page, 'later');
    await card.locator('.tag-chip-remove').click();
    await expect(card.locator('.tag-chip')).toHaveCount(0);
    expect(Math.abs((await textBox(page, 'later')).width - before.width)).toBeLessThanOrEqual(2);
  });

  test('compact layout keeps the one-line text the same width with tags', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('work-desk-density', 'compact'));
    await openTagged(page);
    await expect(page.locator('#desk-view')).toHaveAttribute('data-density', 'compact');
    await expectSameText(page, 'tagged', 'plain');
    await expectSameText(page, 'many', 'plain');
    await expectChipsClearOfText(page, 'many');
  });

  test('phone width keeps tagged and untagged text the same', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openTagged(page);
    await expectSameText(page, 'tagged', 'plain');
    await expectSameText(page, 'many', 'plain');
    await expectSameText(page, 'note-tagged', 'note-plain');
    for (const id of ['tagged', 'many', 'note-tagged']) await expectChipsClearOfText(page, id);
  });
});

test.describe('Sidebar top and bottom 1.16.0', { tag: ['@sidebar'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  async function openDesk(page: Page, position?: string) {
    await page.clock.setFixedTime(new Date('2026-10-13T10:00:00'));
    await page.addInitScript((pos) => {
      if (localStorage.getItem('bar-seeded')) return;
      localStorage.setItem('bar-seeded', '1');
      const t = (id: string, content: string, extra: Record<string, unknown> = {}) => ({
        id, type: 'task', content, completed: false, shelved: false, boardColumn: 'new',
        comments: [], tags: [], createdAt: '2026-10-13T09:00:00', ...extra,
      });
      const items = [t('n1', 'Review PR for IDS batching'), t('a1', 'Call vendor about the renewal', { boardColumn: 'active' })];
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-auto-carry-forward', 'false');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: { '2026-10-13': { date: '2026-10-13', items } }, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-projects', JSON.stringify({ deletedIds: {}, projects: [
        { id: 'p1', name: 'EoY Review', createdAt: '2026-10-13T09:00:00', notes: [], tasks: [] },
        { id: 'p2', name: 'Databricks Silver Layer', createdAt: '2026-10-13T09:00:00', notes: [], tasks: [] },
      ] }));
      if (pos) localStorage.setItem('work-desk-sidebar-position', pos);
    }, position);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await expect(page.locator('.sprint-board')).toBeVisible();
  }

  async function pickPosition(page: Page, pos: string) {
    if (!(await page.locator('#density-popout').isVisible())) await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await openOptionsSectionFor(page, '#sidebar-position-select');
    await page.locator('#sidebar-position-select').selectOption(pos);
    await expect(page.locator('#density-popout')).toBeVisible();
  }

  const box = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!;

  test('Options: Top, Bottom, Right, and Left each move the sidebar', async ({ page }) => {
    await openDesk(page);
    const sel = page.locator('#sidebar-position-select');
    await expect(sel.locator('option')).toHaveText(['Left', 'Right', 'Top', 'Bottom']);

    await pickPosition(page, 'top');
    await expect(page.locator('html')).toHaveAttribute('data-sidebar-bar', 'true');
    let s = await box(page, '.sidebar');
    expect(s.y).toBe(0);
    expect(s.width).toBe(1440);
    expect((await box(page, '.main')).y).toBeGreaterThanOrEqual(s.height - 1);

    await pickPosition(page, 'bottom');
    s = await box(page, '.sidebar');
    expect(s.width).toBe(1440);
    expect(Math.round(s.y + s.height)).toBe(900);
    expect((await box(page, '.main')).y).toBe(0);

    await pickPosition(page, 'right');
    await expect(page.locator('html')).not.toHaveAttribute('data-sidebar-bar', /.*/);
    s = await box(page, '.sidebar');
    expect(s.height).toBe(900);
    expect(Math.round(s.x + s.width)).toBe(1440);

    await pickPosition(page, 'left');
    s = await box(page, '.sidebar');
    expect(s.x).toBe(0);
    expect(s.height).toBe(900);
    expect(s.width).toBeLessThan(400);
    await expect(page.locator('#sidebar-toggle')).toBeVisible();
    await expect(page.locator('.date-nav')).toBeVisible();
  });

  test('top bar: one row at 1440, collapse and calendar hidden, week strip shown, survives reload', async ({ page }) => {
    await openDesk(page);
    await pickPosition(page, 'top');
    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeHidden();
    expect((await box(page, '.sidebar')).height).toBeLessThan(80);
    await expect(page.locator('#sidebar-toggle')).toBeHidden();
    await expect(page.locator('.date-nav')).toBeHidden();
    await expect(page.locator('#week-strip-row')).toBeVisible();
    await expect(page.locator('#logo-sub-text')).toBeHidden();
    const barH = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--sidebar-bar-h'));
    expect(parseFloat(barH)).toBeGreaterThan(40);

    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('html')).toHaveAttribute('data-sidebar-position', 'top');
    expect((await box(page, '.sidebar')).y).toBe(0);
    expect((await box(page, '.sidebar')).width).toBe(1440);
  });

  test('top bar: tabs, Projects list, account menu Export, and Repair all work', async ({ page }) => {
    await openDesk(page, 'top');
    await page.locator('#tab-insights').click();
    await expect(page.locator('#tab-insights')).toHaveClass(/active/);
    await page.locator('#tab-desk').click();
    await expect(page.locator('.sprint-board')).toBeVisible();

    await openAccountMenu(page);
    const acct = await box(page, '#account-menu');
    const acctBtn = await box(page, '#account-menu-btn');
    expect(acct.y).toBeGreaterThanOrEqual(acctBtn.y + acctBtn.height);
    expect(Math.round(acct.x + acct.width)).toBeLessThanOrEqual(1440);
    await page.locator('#export-btn').click();
    const menu = page.locator('#export-menu');
    await expect(menu).toBeVisible();
    const m = await box(page, '#export-menu');
    const b = await box(page, '#export-btn');
    expect(m.y).toBeGreaterThanOrEqual(b.y + b.height);
    expect(m.y + m.height).toBeLessThanOrEqual(900);
    await page.locator('#export-btn').click();
    await expect(menu).toBeHidden();

    await page.locator('#repair-btn').click();
    await expect(page.locator('#toast')).toContainText('No duplicates found');

    await page.locator('#tab-projects').click();
    const projects = page.locator('#projects-list li');
    await expect(projects).toHaveCount(2);
    const p0 = await projects.nth(0).boundingBox();
    const p1 = await projects.nth(1).boundingBox();
    expect(Math.abs(p0!.y - p1!.y)).toBeLessThan(4);
    expect(p1!.x).toBeGreaterThan(p0!.x);
    expect((await box(page, '.sidebar')).height).toBeLessThan(80);
    await page.locator('#tab-work').click();
    await expect(page.locator('.sprint-board')).toBeVisible();
  });

  test('bottom bar: search results and toasts open above it', async ({ page }) => {
    await openDesk(page, 'bottom');
    const bar = await box(page, '.sidebar');
    await page.locator('#search-input').fill('vendor');
    const overlay = page.locator('#search-overlay');
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText('Call vendor');
    const o = await box(page, '#search-overlay');
    const input = await box(page, '#search-input');
    expect(o.y).toBeGreaterThanOrEqual(0);
    expect(o.y + o.height).toBeLessThanOrEqual(input.y);
    expect(o.y + o.height).toBeLessThan(bar.y + 12);
    await page.locator('#search-overlay-close').click();
    await expect(overlay).toBeHidden();

    await openAccountMenu(page);
    const acct = await box(page, '#account-menu');
    expect(acct.y + acct.height).toBeLessThanOrEqual((await box(page, '#account-menu-btn')).y);
    expect(acct.y).toBeGreaterThanOrEqual(0);
    await page.locator('#repair-btn').click();
    await expect(page.locator('#account-menu')).toBeHidden();
    const toast = page.locator('#toast');
    await expect(toast).toContainText('No duplicates found');
    await expect.poll(async () => {
      const t = await box(page, '#toast');
      return t.y + t.height;
    }).toBeLessThanOrEqual(bar.y);
  });

  test('1024px: the top bar wraps but stays full width above the board', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await openDesk(page, 'top');
    const s = await box(page, '.sidebar');
    expect(s.y).toBe(0);
    expect(s.width).toBe(1024);
    expect((await box(page, '.main')).y).toBeGreaterThanOrEqual(s.height - 1);
    await expect(page.locator('#week-strip-row')).toBeVisible();
  });

  test('phones ignore Top and Bottom and keep the normal phone header', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await openDesk(page, 'left');
    const phone = await box(page, '.sidebar');
    await page.evaluate(() => localStorage.setItem('work-desk-sidebar-position', 'bottom'));
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('html')).toHaveAttribute('data-sidebar-position', 'bottom');
    const s = await box(page, '.sidebar');
    expect(s.y).toBe(0);
    expect(s.height).toBe(phone.height);
    await expect(page.locator('#mobile-menu-btn')).toBeVisible();
    const barH = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--sidebar-bar-h'));
    expect(barH.trim()).toBe('0px');
  });

  test('Reset Appearance returns a bar to the left sidebar', async ({ page }) => {
    await openDesk(page, 'bottom');
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(page.locator('#sidebar-position-select')).toHaveValue('bottom');
    await page.locator('[data-options-reset="appearance"]').click();
    await answerAppDialog(page);
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('#sidebar-position-select')).toHaveValue('left');
    await expect(page.locator('html')).not.toHaveAttribute('data-sidebar-bar', /.*/);
    expect((await box(page, '.sidebar')).x).toBe(0);
    expect((await box(page, '.sidebar')).height).toBe(900);
  });
});

// ── 1.17.0: Options summary list, account menu, calendar polish, quieter weekends ──
async function open117(page: Page, stored: Record<string, string> = {}) {
  await page.clock.setFixedTime(new Date('2026-10-13T10:00:00'));
  await page.addInitScript((s) => {
    if (localStorage.getItem('v117-seeded')) return;
    localStorage.setItem('v117-seeded', '1');
    const task = (id: string, content: string) => ({ id, type: 'task', content, completed: false, shelved: false, boardColumn: 'new', comments: [], tags: [], createdAt: '2026-10-05T09:00:00' });
    localStorage.setItem('work-desk-list-context', 'work');
    localStorage.setItem('work-desk-auto-carry-forward', 'false');
    localStorage.setItem('work-desk-data-work', JSON.stringify({ deletedIds: {}, days: {
      '2026-10-05': { date: '2026-10-05', items: [task('w1', 'Left open on Monday'), task('w2', 'Also left open')] },
      '2026-10-13': { date: '2026-10-13', items: [task('w3', 'Today task')] },
    } }));
    localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v);
  }, stored);
  await page.goto(DESK_URL);
  await dismissAuthModal(page);
  await expect(page.locator('.sprint-board')).toBeVisible();
}

test.describe('Options summary list 1.17.0', { tag: ['@options'] }, () => {
  // Single-column list flow (below the 1024px two-column split)
  test.use({ viewport: { width: 900, height: 900 } });
  const popout = (page: Page) => page.locator('#density-popout');
  const ROWS = {
    appearance: ['card-layout', 'board', 'typography', 'layout', 'effects', 'background', 'tags'],
    behavior: ['general', 'tasks', 'projects', 'insights', 'holidays'],
  } as const;

  async function openTab(page: Page, tab: 'appearance' | 'behavior') {
    if (!(await popout(page).isVisible())) await page.locator('#density-toggle').click();
    await page.locator(`.options-nav-btn[data-options-tab="${tab}"]`).click();
    await expect(page.locator(`#options-pane-${tab} .options-summary`)).toBeVisible();
  }

  for (const tab of ['appearance', 'behavior'] as const) {
    test(`${tab}: every row opens its section and the back button returns to the list`, async ({ page }) => {
      await open117(page);
      await openTab(page, tab);
      const pane = page.locator(`#options-pane-${tab}`);
      await expect(pane.locator('[data-options-open]')).toHaveCount(ROWS[tab].length);
      for (const id of ROWS[tab]) {
        await expect(pane.locator(`[data-options-open="${id}"] .options-row-desc`)).toBeVisible();
        await expect(pane.locator(`[data-options-open="${id}"]`)).toHaveAttribute('title', /^Current: .+/);
        await pane.locator(`[data-options-open="${id}"]`).click();
        // The clicked row is hidden by the click; Options must stay open
        await expect(popout(page)).toBeVisible();
        const section = pane.locator(`[data-options-section="${id}"]`);
        await expect(section).toBeVisible();
        await expect(pane.locator('.options-section:visible')).toHaveCount(1);
        await expect(pane.locator('.options-summary')).toBeHidden();
        await expect(pane.locator(`[data-options-reset="${tab}"]`)).toBeHidden();
        const back = section.locator('[data-options-back]');
        await expect(back).toHaveText('‹ Back');
        await expect(back).toBeFocused();
        await back.click();
        await expect(popout(page)).toBeVisible();
        await expect(section).toBeHidden();
        await expect(pane.locator('.options-summary')).toBeVisible();
        await expect(pane.locator(`[data-options-reset="${tab}"]`)).toBeVisible();
        await expect(pane.locator(`[data-options-open="${id}"]`)).toBeFocused();
      }
    });
  }

  test('Esc goes back to the list first, then closes Options', async ({ page }) => {
    await open117(page);
    await openTab(page, 'behavior');
    await page.locator('#options-pane-behavior [data-options-open="tasks"]').click();
    await page.keyboard.press('Escape');
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('#options-pane-behavior .options-summary')).toBeVisible();
    await expect(page.locator('[data-options-section="tasks"]')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(popout(page)).toBeHidden();
  });

  test('switching tabs or reopening Options always lands on the list', async ({ page }) => {
    await open117(page);
    await openTab(page, 'appearance');
    await page.locator('#options-pane-appearance [data-options-open="effects"]').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(page.locator('#options-pane-appearance .options-summary')).toBeVisible();
    await expect(page.locator('[data-options-section="effects"]')).toBeHidden();

    await page.locator('#options-pane-appearance [data-options-open="effects"]').click();
    await page.locator('#density-toggle').click();
    await expect(popout(page)).toBeHidden();
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(page.locator('#options-pane-appearance .options-summary')).toBeVisible();
  });

  test('the panel keeps its height between the list and a short section', async ({ page }) => {
    await open117(page);
    await openTab(page, 'appearance');
    const listH = (await popout(page).boundingBox())!.height;
    await page.locator('#options-pane-appearance [data-options-open="typography"]').click();
    const sectionH = (await popout(page).boundingBox())!.height;
    expect(Math.abs(sectionH - listH)).toBeLessThanOrEqual(2);
  });

  for (const tab of ['appearance', 'behavior'] as const) {
    test(`${tab}: the panel hugs the list with no empty space below Reset`, async ({ page }) => {
      await open117(page);
      await openTab(page, tab);
      const pop = (await popout(page).boundingBox())!;
      const reset = (await page.locator(`[data-options-reset="${tab}"]`).boundingBox())!;
      expect(pop.y + pop.height - (reset.y + reset.height)).toBeLessThanOrEqual(24);

      // A tall section can grow the panel; going back returns it to the list's size
      await page.locator(`#options-pane-${tab} [data-options-open="${tab === 'appearance' ? 'tags' : 'tasks'}"]`).click();
      await page.keyboard.press('Escape');
      await expect(page.locator(`#options-pane-${tab}`)).toHaveAttribute('style', /^(?!.*min-height)/);
      await expect.poll(async () => Math.round((await popout(page).boundingBox())!.height)).toBe(Math.round(pop.height));
    });
  }

  test('summary values follow changes made inside a section (round trip)', async ({ page }) => {
    await open117(page);
    await openTab(page, 'appearance');
    const value = (id: string) => page.locator(`.options-row[data-options-open="${id}"]`);
    await expect(value('typography')).toHaveAttribute('title', 'Current: Default · System font');
    await page.locator('[data-options-open="typography"]').click();
    await page.locator('#font-size-select').selectOption('large');
    await page.locator('#font-family-select').selectOption('jetbrains');
    await page.locator('[data-options-section="typography"] [data-options-back]').click();
    await expect(value('typography')).toHaveAttribute('title', 'Current: Large · JetBrains Mono');

    await expect(value('card-layout')).toHaveAttribute('title', 'Current: Comfortable · Done label');
    await page.locator('[data-options-open="card-layout"]').click();
    await page.locator('.density-option[data-density="compact"]').click();
    await expect(popout(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(value('card-layout')).toHaveAttribute('title', 'Current: Compact · Done label');

    await expect(value('effects')).toHaveAttribute('title', 'Current: Off');
    await page.locator('[data-options-open="effects"]').click();
    await page.locator('label:has(#card-glow-toggle)').click();
    await page.keyboard.press('Escape');
    await expect(value('effects')).toHaveAttribute('title', 'Current: Glow');

    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    const before = (await value('tasks').getAttribute('title'))!;
    const on = Number(before.split(' ')[1]);
    await page.locator('[data-options-open="tasks"]').click();
    await page.locator('label:has(#confetti-toggle)').click();
    await page.keyboard.press('Escape');
    await expect(value('tasks')).not.toHaveAttribute('title', before);
    expect(Math.abs(Number((await value('tasks').getAttribute('title'))!.split(' ')[1]) - on)).toBe(1);

    await page.locator('[data-options-open="general"]').click();
    await page.locator('#startup-view-select').selectOption('today');
    await page.locator('#week-start-select').selectOption('monday');
    await page.keyboard.press('Escape');
    await expect(value('general')).toHaveAttribute('title', 'Current: Today · Mon');
  });

  test('settings switches flip on click and persist', async ({ page }) => {
    await open117(page);
    await openTab(page, 'appearance');
    await page.locator('[data-options-open="effects"]').click();
    const glow = page.locator('#card-glow-toggle');
    expect(await glow.evaluate(el => getComputedStyle(el).appearance)).toBe('none');
    const offBg = await glow.evaluate(el => getComputedStyle(el).backgroundColor);
    await glow.click();
    await expect(glow).toBeChecked();
    await expect.poll(() => glow.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(offBg);
    await page.reload();
    await dismissAuthModal(page);
    await openTab(page, 'appearance');
    await page.locator('[data-options-open="effects"]').click();
    await expect(page.locator('#card-glow-toggle')).toBeChecked();
    await page.locator('#card-glow-toggle').click();
    await expect(page.locator('#card-glow-toggle')).not.toBeChecked();
  });

  test('New tags from an earlier minor release (1.22.0 Full screen, 1.18.0 Card layout) no longer show', async ({ page }) => {
    await open117(page);
    const minor = await page.evaluate(() => APP_VERSION.split('.').slice(0, 2).join('.'));
    test.skip(minor === '1.22', 'Full screen is still new in 1.22.x');
    await openTab(page, 'appearance');
    await expect(page.locator('[data-options-open="card-layout"] .options-new-tag')).toBeHidden();
    await page.locator('[data-options-open="card-layout"]').click();
    for (const id of ['complete-style-select', 'tag-position-select']) {
      await expect(page.locator(`label[for="${id}"] .options-new-tag`)).toBeHidden();
    }
    await openTab(page, 'behavior');
    await expect(page.locator('#options-pane-behavior [data-options-open="general"] .options-new-tag')).toBeHidden();
    await page.locator('#options-pane-behavior [data-options-open="general"]').click();
    await expect(page.locator('label:has(#fullscreen-toggle) .options-new-tag')).toBeHidden();
    await expect(page.locator(`#density-popout .options-new-tag:not([hidden]):not([data-new-in^="${minor}."])`)).toHaveCount(0);
  });

  test('every New tag in the running release shows until its section is opened, then stays gone', async ({ page }) => {
    await open117(page);
    const { minor, sections } = await page.evaluate(() => {
      const minorOf = (v: string) => v.split('.').slice(0, 2).join('.');
      const now = minorOf(APP_VERSION);
      const found = new Map<string, { tab: string; section: string }>();
      document.querySelectorAll<HTMLElement>('#density-popout [data-new-in]').forEach(el => {
        if (minorOf(el.dataset.newIn!) !== now) return;
        const tab = el.closest('.options-pane')!.id.replace('options-pane-', '');
        const section = el.closest<HTMLElement>('[data-options-section]')?.dataset.optionsSection
          || el.closest<HTMLElement>('[data-options-open]')!.dataset.optionsOpen!;
        found.set(`${tab}/${section}`, { tab, section });
      });
      return { minor: now, sections: [...found.values()] };
    });
    test.info().annotations.push({ type: 'New tags', description: sections.map(s => `${s.tab}/${s.section}`).join(', ') || `none in ${minor}.x` });

    const current = `[data-new-in^="${minor}."]`;
    for (const { tab, section } of sections) {
      await openTab(page, tab as 'appearance' | 'behavior');
      const row = page.locator(`#options-pane-${tab} [data-options-open="${section}"]`);
      if (await row.locator(current).count()) await expect(row.locator(current)).toBeVisible();
      await row.click();
      const inSection = page.locator(`[data-options-section="${section}"] ${current}`);
      for (let i = 0; i < await inSection.count(); i++) await expect(inSection.nth(i)).toBeVisible();

      while (await popout(page).isVisible()) await page.keyboard.press('Escape');
      await openTab(page, tab as 'appearance' | 'behavior');
      await expect(row.locator(`${current}:not([hidden])`)).toHaveCount(0);
      const seen = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-seen-new-tags') || '[]'));
      expect(seen.some((k: string) => k.startsWith(`${section}@${minor}.`))).toBe(true);
      while (await popout(page).isVisible()) await page.keyboard.press('Escape');
    }

    await page.reload();
    await dismissAuthModal(page);
    for (const { tab, section } of sections) {
      await openTab(page, tab as 'appearance' | 'behavior');
      await expect(page.locator(`#options-pane-${tab} [data-options-open="${section}"] ${current}:not([hidden])`)).toHaveCount(0);
    }
  });
  test('phone: sections and back work in the Options sheet', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open117(page);
    await page.locator('#mobile-menu-btn').click();
    await page.locator('#mobile-menu-options').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await page.locator('#options-pane-behavior [data-options-open="holidays"]').click();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('#custom-holiday-label')).toBeVisible();
    // The section slides in 14px; measure once it settles
    await expect.poll(async () => {
      const box = (await page.locator('[data-options-section="holidays"]').boundingBox())!;
      return box.x + box.width;
    }).toBeLessThanOrEqual(390);
    await page.locator('[data-options-section="holidays"] [data-options-back]').click();
    await expect(page.locator('#options-pane-behavior .options-summary')).toBeVisible();
    await expect(popout(page)).toBeVisible();
  });
});

test.describe('Options polish 1.17.2', { tag: ['@options'] }, () => {
  // Single-column list flow (below the 1024px two-column split)
  test.use({ viewport: { width: 900, height: 900 } });
  const popout = (page: Page) => page.locator('#density-popout');
  const value = (page: Page, id: string) => page.locator(`.options-row[data-options-open="${id}"]`);

  async function openSection(page: Page, tab: 'appearance' | 'behavior', id: string) {
    if (!(await popout(page).isVisible())) await page.locator('#density-toggle').click();
    await page.locator(`.options-nav-btn[data-options-tab="${tab}"]`).click();
    await page.locator(`#options-pane-${tab} [data-options-open="${id}"]`).click();
    await expect(page.locator(`[data-options-section="${id}"]`)).toBeVisible();
  }

  // Release-independent: treat the Card layout tags as new in whatever version is running
  const markCardLayoutNew = (page: Page) => page.evaluate(() => {
    document.querySelectorAll('[data-new-in="1.18.0"]').forEach(el => { (el as HTMLElement).dataset.newIn = APP_VERSION; });
    syncNewTags();
  });

  test('New tags stay up while a section is open, then are gone for good (per section)', async ({ page }) => {
    await open117(page);
    await markCardLayoutNew(page);
    const rowTag = page.locator('[data-options-open="card-layout"] .options-new-tag');
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(rowTag).toBeVisible();

    await page.locator('[data-options-open="card-layout"]').click();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('[data-options-section="card-layout"] .options-new-tag:not([hidden])')).toHaveCount(3);
    await page.locator('[data-options-section="card-layout"] [data-options-back]').click();
    await expect(page.locator('#options-pane-appearance .options-summary')).toBeVisible();
    await expect(rowTag).toBeHidden();

    await page.locator('[data-options-open="card-layout"]').click();
    await expect(page.locator('[data-options-section="card-layout"] .options-new-tag:not([hidden])')).toHaveCount(0);
    await page.keyboard.press('Escape');

    await page.reload();
    await dismissAuthModal(page);
    await markCardLayoutNew(page);
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(rowTag).toBeHidden();
    const version = await page.evaluate(() => APP_VERSION);
    const seen: string[] = JSON.parse((await page.evaluate(() => localStorage.getItem('work-desk-seen-new-tags')))!);
    expect(seen).toContain(`card-layout@${version}`);
    expect(seen.every((k) => k.startsWith('card-layout@')), 'only the opened section is marked seen').toBe(true);
  });

  test('Complete button name stays on one line with its New tag inline', async ({ page }) => {
    await open117(page);
    await markCardLayoutNew(page);
    await openSection(page, 'appearance', 'card-layout');
    const name = page.locator('label[for="complete-style-select"] > span:first-child');
    const tag = name.locator('.options-new-tag');
    const nameBox = (await name.boundingBox())!;
    const tagBox = (await tag.boundingBox())!;
    const lineH = await name.evaluate(el => parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.3);
    expect(nameBox.height).toBeLessThanOrEqual(lineH + 4);
    expect(tagBox.y).toBeGreaterThanOrEqual(nameBox.y - 1);
    await expect(page.locator('label[for="complete-style-select"] .customize-toggle-sub')).toHaveText("Click a task's left edge to finish it");
  });
  test('row descriptions wrap instead of being cut off, and tooltips carry the current settings', async ({ page }) => {
    await open117(page, { 'work-desk-launch-desk': 'work', 'work-desk-startup-view': 'today', 'work-desk-show-cal-legend': 'false', 'work-desk-show-today-progress': 'false' });
    await page.locator('#density-toggle').click();
    for (const tab of ['appearance', 'behavior'] as const) {
      await page.locator(`.options-nav-btn[data-options-tab="${tab}"]`).click();
      for (const el of await page.locator(`#options-pane-${tab} .options-row-desc`).all()) {
        const clipped = await el.evaluate(e => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1 || getComputedStyle(e).textOverflow === 'ellipsis');
        expect(clipped, (await el.textContent()) ?? '').toBe(false);
      }
    }
    await expect(value(page, 'general')).toHaveAttribute('title', 'Current: Work · Today · Sun');
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(value(page, 'layout')).toHaveAttribute('title', 'Current: Sidebar left · No legend · No progress');
  });

  test('calendar legend switch hides and restores the legend (round trip + reset)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open117(page);
    const legend = page.locator('.sidebar-calendar .cal-legend');
    await expect(legend).toBeVisible();
    await openSection(page, 'appearance', 'layout');
    const toggle = page.locator('#show-cal-legend-toggle');
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(popout(page)).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await expect(legend).toBeHidden();
    // The calendar redraws when the month changes; the legend stays hidden
    await page.locator('.sidebar-calendar .cal-nav-btn').last().click();
    await expect(page.locator('.sidebar-calendar .cal-legend')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(value(page, 'layout')).toHaveAttribute('title', 'Current: Sidebar left · No legend');

    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('.sidebar-calendar .cal-legend')).toBeHidden();
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await page.locator('[data-options-reset="appearance"]').click();
    await answerAppDialog(page);
    await expect(page.locator('.sidebar-calendar .cal-legend')).toBeVisible();
    await expect(page.locator('#show-cal-legend-toggle')).toBeChecked();
    await expect(value(page, 'layout')).toHaveAttribute('title', 'Current: Sidebar left');
  });

  test("Today's Progress switch hides and restores the sidebar card (round trip)", async ({ page }) => {
    await open117(page);
    const card = page.locator('#sidebar-today-glance');
    await expect(card).toBeVisible();
    await openSection(page, 'appearance', 'layout');
    const toggle = page.locator('#show-today-progress-toggle');
    await toggle.click();
    await expect(popout(page)).toBeVisible();
    await expect(card).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(value(page, 'layout')).toHaveAttribute('title', 'Current: Sidebar left · No progress');

    await page.reload();
    await dismissAuthModal(page);
    await expect(card).toBeHidden();
    await openSection(page, 'appearance', 'layout');
    await page.locator('#show-today-progress-toggle').click();
    await expect(card).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('work-desk-show-today-progress'))).toBe('true');
  });

  test('Open desk picks the desk on launch; Last used follows the last one (round trip + reset)', async ({ page }) => {
    await open117(page);
    await expect(page.locator('#context-badge')).toHaveText('Work');
    await openSection(page, 'behavior', 'general');
    const select = page.locator('#launch-desk-select');
    await expect(select).toHaveValue('last');
    await select.selectOption('personal');
    await expect(popout(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(value(page, 'general')).toHaveAttribute('title', 'Current: Personal · Last viewed · Sun');
    await page.keyboard.press('Escape');

    // Still on Work now; next launch opens Personal even after using Work last
    await expect(page.locator('#context-badge')).toHaveText('Work');
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('#context-badge')).toHaveText('Personal');

    await openSection(page, 'behavior', 'general');
    await page.locator('#launch-desk-select').selectOption('work');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('#context-badge')).toHaveText('Work');

    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await page.locator('[data-options-reset="behavior"]').click();
    await answerAppDialog(page);
    await expect(page.locator('#launch-desk-select')).toHaveValue('last');
    await page.keyboard.press('Escape');
    await page.locator('#tab-personal').click();
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('#context-badge')).toHaveText('Personal');
  });

  test('notes have no 📝 icon and their text starts at the card edge, with or without tags', { tag: '@board' }, async ({ page }) => {
    const note = (id: string, content: string, tags: string[] = []) => ({ id, type: 'note', content, completed: false, shelved: false, boardColumn: 'notes', comments: [], tags, createdAt: '2026-10-13T09:00:00' });
    const task = { ...note('t1', 'A task'), type: 'task', boardColumn: 'new' };
    const items = [task, note('n1', 'Plain note'), note('n2', 'Tagged note', ['ops'])];
    await open117(page, { 'work-desk-data-work': JSON.stringify({ deletedIds: {}, days: { '2026-10-13': { date: '2026-10-13', items } } }) });
    const plain = page.locator('.item-card', { hasText: 'Plain note' });
    const tagged = page.locator('.item-card', { hasText: 'Tagged note' });
    await expect(plain).toBeVisible();
    await expect(page.locator('.note-icon')).toHaveCount(0);
    for (const n of await page.locator('.item.note').all()) await expect(n).not.toContainText('📝');
    for (const card of [plain, tagged]) {
      const row = (await card.locator('.item').boundingBox())!;
      const text = (await card.locator('.item-content').boundingBox())!;
      const padLeft = await card.locator('.item').evaluate(el => parseFloat(getComputedStyle(el).paddingLeft));
      expect(text.x - row.x).toBeLessThanOrEqual(padLeft + 2);
      // No empty checkbox row above the text
      const padTop = await card.locator('.item').evaluate(el => parseFloat(getComputedStyle(el).paddingTop));
      if (card === plain) expect(text.y - row.y).toBeLessThanOrEqual(padTop + 2);
    }
    await expect(tagged.locator('.tag-chip-row')).toBeVisible();
    // The action row still sits under the text
    const text = (await plain.locator('.item-content').boundingBox())!;
    const edit = (await plain.getByRole('button', { name: 'edit' }).first().boundingBox())!;
    expect(edit.y).toBeGreaterThan(text.y);
  });
});

test.describe('Account menu 1.17.0', { tag: ['@sidebar'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const menu = (page: Page) => page.locator('#account-menu');
  const btn = (page: Page) => page.locator('#account-menu-btn');

  test('the button opens and closes the menu: click, click outside, and Esc', async ({ page }) => {
    await open117(page);
    await expect(menu(page)).toBeHidden();
    await expect(btn(page)).toHaveAttribute('aria-expanded', 'false');
    await btn(page).click();
    await expect(menu(page)).toBeVisible();
    await expect(btn(page)).toHaveAttribute('aria-expanded', 'true');
    for (const id of ['account-menu-options', 'account-menu-help', 'account-menu-whatsnew', 'export-btn', 'import-btn', 'repair-btn', 'version-btn']) {
      await expect(page.locator(`#account-menu #${id}`)).toBeVisible();
    }
    const m = (await menu(page).boundingBox())!;
    expect(m.y).toBeGreaterThanOrEqual(0);
    await btn(page).click();
    await expect(menu(page)).toBeHidden();

    await btn(page).click();
    await page.locator('.date-title').click();
    await expect(menu(page)).toBeHidden();

    await btn(page).click();
    await page.keyboard.press('Escape');
    await expect(menu(page)).toBeHidden();
    await expect(btn(page)).toBeFocused();
    await expect(btn(page)).toHaveAttribute('aria-expanded', 'false');
  });

  test('Options opens next to the gear on the Desk and stays open', async ({ page }) => {
    await open117(page);
    await openAccountMenu(page);
    await page.locator('#account-menu-options').click();
    await expect(menu(page)).toBeHidden();
    const popout = page.locator('#density-popout');
    await expect(popout).toBeVisible();
    await expect(popout).not.toHaveClass(/options-floating/);
    expect(await popout.evaluate(el => el.parentElement!.classList.contains('density-wrap'))).toBe(true);
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await expect(popout).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popout).toBeHidden();
  });

  for (const tab of ['insights', 'projects'] as const) {
    test(`Options opens from the menu on ${tab} and returns home when closed`, async ({ page }) => {
      await open117(page);
      await page.locator(`#tab-${tab}`).click();
      await openAccountMenu(page);
      await page.locator('#account-menu-options').click();
      const popout = page.locator('#density-popout');
      await expect(popout).toBeVisible();
      const b = (await popout.boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(1440);
      expect(b.y).toBeGreaterThanOrEqual(0);
      await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
      await page.locator('#options-pane-appearance [data-options-open="typography"]').click();
      await expect(popout).toBeVisible();
      await page.locator('#font-size-select').selectOption('large');
      await expect(popout).toBeVisible();
      await page.mouse.click(700, 600);
      await expect(popout).toBeHidden();
      await expect(popout).not.toHaveClass(/options-floating/);
      expect(await popout.evaluate(el => el.parentElement!.classList.contains('density-wrap'))).toBe(true);
    });
  }

  test('Help opens the help modal; What\'s new opens the changelog and clears both dots', async ({ page }) => {
    await open117(page);
    await expect(page.locator('#account-menu-btn-dot')).toBeVisible();
    await openAccountMenu(page);
    await expect(page.locator('#account-menu-new-dot')).toBeVisible();
    await page.locator('#account-menu-help').click();
    await expect(menu(page)).toBeHidden();
    await expect(page.locator('#help-modal')).toBeVisible();
    await expect(page.locator('#help-modal')).toContainText('Today chip');
    await page.locator('#help-modal-close').click();

    await openAccountMenu(page);
    await page.locator('#account-menu-whatsnew').click();
    await expect(menu(page)).toBeHidden();
    await expect(page.locator('#changelog-modal')).toBeVisible();
    const version = await page.evaluate(() => APP_VERSION);
    await expect(page.locator('#changelog-body')).toContainText(`v${version}`);
    await page.locator('#changelog-modal-dismiss').click();
    await expect(page.locator('#account-menu-btn-dot')).toBeHidden();
    await openAccountMenu(page);
    await expect(page.locator('#account-menu-new-dot')).toBeHidden();
  });

  test('Export and Import open inline, keep the menu open, and choosing an option closes it', async ({ page }) => {
    await open117(page);
    await openAccountMenu(page);
    await page.locator('#export-btn').click();
    await expect(page.locator('#export-menu')).toBeVisible();
    await expect(menu(page)).toBeVisible();
    const exp = (await page.locator('#export-menu').boundingBox())!;
    const m = (await menu(page).boundingBox())!;
    expect(exp.y + exp.height).toBeLessThanOrEqual(m.y + m.height);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-all-opt').click()]);
    expect(download.suggestedFilename()).toMatch(/\.json$/);
    await expect(menu(page)).toBeHidden();

    await openAccountMenu(page);
    await page.locator('#import-btn').click();
    await expect(page.locator('#import-menu')).toBeVisible();
    await expect(page.locator('#export-menu')).toBeHidden();
    await expect(menu(page)).toBeVisible();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#import-desk-opt').click()]);
    expect(chooser).toBeTruthy();
    await expect(menu(page)).toBeHidden();

    // Reopening starts with the dropdowns closed
    await openAccountMenu(page);
    await expect(page.locator('#import-menu')).toBeHidden();
  });

  test('Repair and Sign in close the menu and do their job', async ({ page }) => {
    await open117(page);
    await openAccountMenu(page);
    await page.locator('#repair-btn').click();
    await expect(menu(page)).toBeHidden();
    await expect(page.locator('#toast')).toBeVisible();
    await openAccountMenu(page);
    await expect(page.locator('#sb-signin-btn')).toHaveText('Sign in to sync');
    await page.locator('#sb-signin-btn').click();
    await expect(menu(page)).toBeHidden();
    await expect(page.locator('#auth-modal')).toBeVisible();
  });

  test('the button shows who you are and sync status in words', async ({ page }) => {
    await open117(page);
    await expect(page.locator('#account-email')).toHaveText('Offline Mode');
    await expect(page.locator('#account-sync-text')).toHaveText('This browser only');
    await page.evaluate(() => (window as any).updateAccountChrome('signed-in', 'keith@example.com'));
    await expect(page.locator('#account-email')).toHaveText('keith@example.com');
    for (const [status, text] of [['syncing', 'Syncing…'], ['ok', 'Synced'], ['error', 'Sync error']]) {
      await page.evaluate((s) => (window as any).sbSetStatus(s), status);
      await expect(page.locator('#account-sync-text')).toHaveText(text);
    }
    await openAccountMenu(page);
    await expect(page.locator('#sb-signout-btn')).toBeVisible();
    await expect(page.locator('#sb-signin-btn')).toBeHidden();
  });

  test('collapsed sidebar hides the button; expanding brings it back working', async ({ page }) => {
    await open117(page);
    await page.locator('#sidebar-toggle').click();
    await expect(btn(page)).not.toBeInViewport();
    await page.locator('#sidebar-toggle').click();
    await expect(btn(page)).toBeInViewport();
    await openAccountMenu(page);
    await expect(page.locator('#version-btn')).toBeInViewport();
  });

  test('phone: the sheet shows the account and sign in inline, without the desktop menu items', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open117(page);
    await expect(btn(page)).toBeHidden();
    await page.locator('#mobile-menu-btn').click();
    const sheet = page.locator('#mobile-menu-sheet');
    await expect(sheet.locator('#account-email')).toBeVisible();
    await expect(sheet.locator('#sb-signin-btn')).toBeVisible();
    await expect(sheet.locator('#export-btn')).toBeVisible();
    await expect(sheet.locator('#account-menu-options')).toBeHidden();
    await expect(sheet.locator('#version-btn')).toBeHidden();
    await page.locator('#mobile-menu-close').click();
    await expect(page.locator('#account-menu .sidebar-backup')).toHaveCount(1);
  });
});

test.describe('Calendar 1.17.0', { tag: ['@calendar'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const cal = (page: Page) => page.locator('#sidebar-calendar');
  const chip = (page: Page) => page.locator('#cal-today-chip');
  const next = (page: Page) => cal(page).locator('.cal-nav-btn[aria-label="Next month"]');
  const prev = (page: Page) => cal(page).locator('.cal-nav-btn[aria-label="Previous month"]');
  const colorOf = (loc: ReturnType<Page['locator']>) => loc.evaluate(el => getComputedStyle(el).color);

  test('Today chip appears away from this month and jumps back (DOM replaced on click)', async ({ page }) => {
    await open117(page);
    await expect(chip(page)).toHaveCount(0);
    for (let i = 0; i < 14; i++) await next(page).click();
    await expect(cal(page).locator('.cal-title')).toHaveText('December 2027');
    await expect(chip(page)).toBeVisible();
    await expect(chip(page)).toHaveText('Today');
    await chip(page).click();
    await expect(cal(page).locator('.cal-title')).toHaveText('October 2026');
    await expect(chip(page)).toHaveCount(0);
    await expect(cal(page).locator('.cal-day.selected')).toHaveText('13');
    await expect(cal(page)).toBeVisible();

    await prev(page).click();
    await expect(chip(page)).toBeVisible();
    await next(page).click();
    await expect(chip(page)).toHaveCount(0);
  });

  test('the legend explains the marks and the calendar stays compact', async ({ page }) => {
    await open117(page);
    const legend = cal(page).locator('.cal-legend');
    await expect(legend).toBeVisible();
    await expect(legend.locator('.cal-legend-item')).toHaveText([/Has items/, /Left open/, /Holiday/]);
    // The sample is a swatch, not a count; real counts only sit on past days with open tasks
    await expect(legend.locator('.cal-legend-badge')).toHaveText('');
    const dot = await legend.locator('.cal-legend-dot').first().boundingBox();
    const sample = await legend.locator('.cal-legend-badge').boundingBox();
    expect(sample!.width).toBeCloseTo(dot!.width, 0);
    expect(sample!.height).toBeCloseTo(dot!.height, 0);
    const realInk = await cal(page).locator('.cal-day-badge').first().evaluate(el => getComputedStyle(el).color);
    expect(await legend.locator('.cal-legend-badge').evaluate(el => getComputedStyle(el).backgroundColor)).toBe(realInk);
    await expect(cal(page).locator('.cal-day-badge')).toHaveText(['2']);
    await expect(cal(page).locator('.cal-day', { has: page.locator('.cal-day-badge') })).toContainText('5');
    const h = (await cal(page).boundingBox())!.height;
    expect(h).toBeLessThan(300);
  });

  test('with nothing left open the calendar shows no counts, only the legend swatch', async ({ page }) => {
    await open117(page, { 'work-desk-data-work': JSON.stringify({ deletedIds: {}, days: {
      '2026-10-05': { date: '2026-10-05', items: [{ id: 'd1', type: 'task', content: 'Finished Monday', completed: true, completedAt: '2026-10-05T12:00:00', shelved: false, boardColumn: 'done', comments: [], tags: [], createdAt: '2026-10-05T09:00:00' }] },
      '2026-10-13': { date: '2026-10-13', items: [{ id: 't1', type: 'task', content: 'Today task', completed: false, shelved: false, boardColumn: 'new', comments: [], tags: [], createdAt: '2026-10-13T09:00:00' }] },
    } }) });
    await expect(cal(page).locator('.cal-legend')).toBeVisible();
    await expect(cal(page).locator('.cal-day-badge')).toHaveCount(0);
    await expect(cal(page).locator('.cal-legend-badge')).toHaveText('');
  });

  test('selected day is a solid theme fill with readable text on light and amber themes', async ({ page }) => {
    await open117(page);
    const sel = cal(page).locator('.cal-day.selected');
    // Relative colors compute to color(srgb …) / lch(…), so resolve them to RGBA through a canvas pixel
    const read = () => sel.evaluate(el => {
      const cs = getComputedStyle(el);
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      const rgba = (c: string) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = c;
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data];
      };
      const lum = (c: string) => {
        const [r, g, b] = rgba(c).slice(0, 3).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const [a, b] = [lum(cs.backgroundColor), lum(cs.color)].sort((x, y) => y - x);
      return { alpha: rgba(cs.backgroundColor)[3] / 255, contrast: (a + 0.05) / (b + 0.05) };
    });
    const light = await read();
    expect(light.alpha).toBe(1);
    expect(light.contrast).toBeGreaterThanOrEqual(3);

    await page.evaluate(() => localStorage.setItem('work-desk-theme', 'flint'));
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'flint');
    await expect.poll(async () => (await read()).contrast).toBeGreaterThanOrEqual(3);
    expect((await read()).alpha).toBe(1);
  });

  test('left-open badges are amber by default and rose on amber-accent themes', async ({ page }) => {
    await open117(page);
    const badge = cal(page).locator('.cal-day-badge').first();
    await expect(badge).toHaveText('2');
    expect(await colorOf(badge)).toBe('rgb(251, 191, 36)');
    await page.evaluate(() => localStorage.setItem('work-desk-theme', 'flint'));
    await page.reload();
    await dismissAuthModal(page);
    await expect.poll(() => colorOf(cal(page).locator('.cal-day-badge').first())).toBe('rgb(253, 164, 175)');
  });

  test('quieter weekends: Off, Work desk only, and Both desks across Work and Personal', async ({ page }) => {
    await open117(page);
    const sat = () => cal(page).locator('.cal-day.weekend:not(.other-month):not(.selected)').first();
    const weekday = () => cal(page).locator('.cal-day:not(.weekend):not(.other-month):not(.selected):not(.today):not(.holiday)').first();
    const quiet = async () => (await colorOf(sat())) !== (await colorOf(weekday()));
    expect(await quiet()).toBe(false);

    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await page.locator('[data-options-open="general"]').click();
    await page.locator('#quiet-weekends-select').selectOption('work');
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect.poll(quiet).toBe(true);
    // Two-column Options: the list is already beside the section, so Esc closes
    await page.keyboard.press('Escape');
    await expect(page.locator('#density-popout')).toBeHidden();

    await page.locator('#tab-personal').click();
    await expect.poll(quiet).toBe(false);
    await page.locator('#tab-work').click();
    await expect.poll(quiet).toBe(true);

    await page.reload();
    await dismissAuthModal(page);
    await expect.poll(quiet).toBe(true);

    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await page.locator('[data-options-open="general"]').click();
    await page.locator('#quiet-weekends-select').selectOption('both');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.locator('#tab-personal').click();
    await expect.poll(quiet).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem('work-desk-quiet-weekends'))).toBe('both');

    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await page.locator('[data-options-open="general"]').click();
    await page.locator('#quiet-weekends-select').selectOption('off');
    await expect.poll(quiet).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 1.18.0 complete edge + tag position
// ═══════════════════════════════════════════════════════════════════════
async function open118(page: Page, stored: Record<string, string> = {}) {
  await page.clock.setFixedTime(new Date('2026-10-13T10:00:00'));
  await page.addInitScript((s) => {
    if (localStorage.getItem('v118-seeded')) return;
    localStorage.setItem('v118-seeded', '1');
    const t = (id: string, content: string, extra: Record<string, unknown> = {}) => ({ id, type: 'task', content, completed: false, shelved: false, boardColumn: 'new', comments: [], tags: [], createdAt: '2026-10-13T09:00:00', ...extra });
    localStorage.setItem('work-desk-list-context', 'work');
    localStorage.setItem('work-desk-auto-carry-forward', 'false');
    localStorage.setItem('work-desk-data-work', JSON.stringify({ deletedIds: {}, days: {
      '2026-10-13': { date: '2026-10-13', items: [t('k1', 'Plain task'), t('k2', 'Tagged task', { tags: ['dco', 'q4'] }), t('k3', 'Done task', { completed: true })] },
    } }));
    localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v);
  }, stored);
  await page.goto(DESK_URL);
  await dismissAuthModal(page);
  await expect(page.locator('.sprint-board')).toBeVisible();
}
const beforeContent = (loc: ReturnType<Page['locator']>) => loc.evaluate(el => getComputedStyle(el, '::before').content);
const taskCard = (page: Page, text: string) => page.locator('.item-card', { hasText: text });

test.describe('Complete edge 1.18.0', { tag: ['@board'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('the edge completes and reopens a task: DONE, DONE? on hover, DONE!, UNDO?', async ({ page }) => {
    await open118(page);
    const card = taskCard(page, 'Plain task');
    const edge = card.locator('.complete-edge');
    await expect(edge).toBeVisible();
    await expect(card.locator('.item > .checkbox')).toBeHidden();
    await expect(edge).toHaveAttribute('aria-label', 'Mark complete');
    expect(await beforeContent(edge)).toBe('"done"');
    await edge.hover();
    expect(await beforeContent(edge)).toBe('"done?"');
    await edge.click();
    const done = page.locator('.board-column.done .item-card', { hasText: 'Plain task' });
    await expect(done.locator('.item.completed')).toBeVisible();
    const doneEdge = done.locator('.complete-edge');
    await expect(doneEdge).toHaveClass(/is-done/);
    await expect(doneEdge).toHaveAttribute('aria-label', 'Mark incomplete');
    await page.mouse.move(5, 5);
    expect(await beforeContent(doneEdge)).toBe('"done!"');
    await doneEdge.hover();
    expect(await beforeContent(doneEdge)).toBe('"undo?"');
    await doneEdge.click();
    await expect(page.locator('.board-column.new .item-card', { hasText: 'Plain task' })).toBeVisible();
    await expect(page.locator('.item.completed', { hasText: 'Plain task' })).toHaveCount(0);
  });

  test('keyboard: Enter on the focused edge completes the task', async ({ page }) => {
    await open118(page);
    await taskCard(page, 'Plain task').locator('.complete-edge').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.board-column.done .item.completed', { hasText: 'Plain task' })).toBeVisible();
  });

  test('reads DOING while the card is dragged', async ({ page }) => {
    await open118(page);
    const card = taskCard(page, 'Plain task');
    const dt = await page.evaluateHandle(() => new DataTransfer());
    await card.locator('.item-content').dispatchEvent('dragstart', { dataTransfer: dt });
    await expect(card).toHaveClass(/dragging/);
    expect(await beforeContent(card.locator('.complete-edge'))).toBe('"doing"');
    await card.dispatchEvent('dragend');
    await expect(card).not.toHaveClass(/dragging/);
    expect(await beforeContent(card.locator('.complete-edge'))).toBe('"done"');
  });

  test('a press that moves like a drag does not complete the task', async ({ page }) => {
    await open118(page);
    const card = taskCard(page, 'Plain task');
    const box = (await card.locator('.complete-edge').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + 40, { steps: 5 });
    await page.mouse.up();
    await expect(card.locator('.item.completed')).toHaveCount(0);
    await expect(page.locator('.board-column.new .item-card', { hasText: 'Plain task' })).toBeVisible();
  });

  test('the edge covers the task and action bar, stopping above open comments', async ({ page }) => {
    await open118(page);
    const card = taskCard(page, 'Plain task');
    await card.locator('.card-action', { hasText: /^comment/ }).click();
    await expect(card.locator('.comments-panel')).toBeVisible();
    const edge = (await card.locator('.complete-edge').boundingBox())!;
    const bar = (await card.locator('.card-action-bar').boundingBox())!;
    const panel = (await card.locator('.comments-panel').boundingBox())!;
    const cardBox = (await card.boundingBox())!;
    expect(edge.y - cardBox.y).toBeLessThanOrEqual(2);
    expect(Math.abs(edge.y + edge.height - (bar.y + bar.height))).toBeLessThanOrEqual(1);
    expect(edge.y + edge.height).toBeLessThanOrEqual(panel.y + 1);
    // Text sits clear of the edge
    const text = (await card.locator('.item-content').boundingBox())!;
    expect(text.x).toBeGreaterThanOrEqual(edge.x + edge.width + 6);
  });

  test('compact cards show a bar instead of the label', async ({ page }) => {
    await open118(page, { 'work-desk-density': 'compact' });
    const edge = taskCard(page, 'Plain task').locator('.complete-edge');
    await expect(edge).toBeVisible();
    expect(await beforeContent(edge)).not.toContain('done');
    await edge.click();
    await expect(page.locator('.board-column.done .item.completed', { hasText: 'Plain task' })).toBeVisible();
  });
});

test.describe('Complete edge and tag position on phones 1.18.0', { tag: ['@phone', '@board'] }, () => {
  test.use({ viewport: { width: 390, height: 1200 }, isMobile: true, hasTouch: true });

  test('the edge is 40px wide and a tap completes the task', async ({ page }) => {
    await open118(page);
    const edge = taskCard(page, 'Plain task').locator('.complete-edge');
    expect((await edge.boundingBox())!.width).toBeGreaterThanOrEqual(40);
    await edge.tap();
    await expect(page.locator('.board-column.done .item.completed', { hasText: 'Plain task' })).toBeVisible();
  });

  test('action-bar tags share a right-aligned line with ⋮ when the bar wraps', async ({ page }) => {
    await open118(page, { 'work-desk-tag-position': 'actions' });
    const card = taskCard(page, 'Tagged task');
    const chips = card.locator('.card-action-end > .tag-chip-row');
    await expect(chips).toBeVisible();
    await expect(card.locator('.item .tag-chip-row')).toHaveCount(0);
    const c = (await chips.boundingBox())!;
    const dots = (await card.locator('.card-overflow-btn').boundingBox())!;
    const bar = (await card.locator('.card-action-bar').boundingBox())!;
    const edit = (await card.getByRole('button', { name: 'edit' }).boundingBox())!;
    expect(Math.abs((c.y + c.height / 2) - (dots.y + dots.height / 2))).toBeLessThanOrEqual(4);
    expect(bar.x + bar.width - (dots.x + dots.width)).toBeLessThanOrEqual(16);
    expect(dots.x - (c.x + c.width)).toBeLessThanOrEqual(16);
    expect(c.y).toBeGreaterThan(edit.y + edit.height - 2);
  });
});

test.describe('Card layout options 1.18.0', { tag: ['@options'] }, () => {
  // Single-column list flow (below the 1024px two-column split)
  test.use({ viewport: { width: 900, height: 900 } });
  const popout = (page: Page) => page.locator('#density-popout');
  const html = (page: Page) => page.locator('html');
  async function openCardLayout(page: Page) {
    if (!(await popout(page).isVisible())) await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await page.locator('#options-pane-appearance [data-options-open="card-layout"]').click();
    await expect(page.locator('[data-options-section="card-layout"]')).toBeVisible();
  }
  async function closeOptions(page: Page) {
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(popout(page)).toBeHidden();
  }

  test('Complete button: every style applies, Checkbox brings back the checkbox, and it persists', async ({ page }) => {
    await open118(page);
    await openCardLayout(page);
    await expect(page.locator('[data-options-section="card-layout"] .options-new-tag')).toHaveCount(3);
    const sel = page.locator('#complete-style-select');
    await expect(sel).toHaveValue('label');
    await sel.click();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-options-section="card-layout"]')).toBeVisible();
    for (const v of ['bar', 'raised', 'switch', 'circle', 'square', 'diamond', 'check', 'none', 'label']) {
      await sel.selectOption(v);
      await expect(html(page)).toHaveAttribute('data-complete-style', v);
      await expect(html(page)).toHaveAttribute('data-complete-edge', 'on');
      await expect(popout(page)).toBeVisible();
    }
    await sel.selectOption('checkbox');
    await expect(html(page)).toHaveAttribute('data-complete-edge', 'off');
    await page.keyboard.press('Escape');
    await expect(page.locator('.options-row[data-options-open="card-layout"]')).toBeVisible();
    await expect(page.locator('.options-row[data-options-open="card-layout"]')).toHaveAttribute('title', 'Current: Comfortable · Checkbox');
    await page.keyboard.press('Escape');
    await expect(popout(page)).toBeHidden();
    const card = taskCard(page, 'Plain task');
    await expect(card.locator('.complete-edge')).toBeHidden();
    await expect(card.locator('.item > .checkbox')).toBeVisible();
    await card.locator('.item > .checkbox').click();
    await expect(page.locator('.board-column.done .item.completed', { hasText: 'Plain task' })).toBeVisible();
    await page.reload();
    await dismissAuthModal(page);
    await expect(html(page)).toHaveAttribute('data-complete-style', 'checkbox');
    await expect(page.locator('#complete-style-select')).toHaveValue('checkbox');
  });

  test('Tag position: slim keeps text level, action bar moves chips next to ⋮, own row puts them back', async ({ page }) => {
    await open118(page);
    await openCardLayout(page);
    const sel = page.locator('#tag-position-select');
    await expect(sel).toHaveValue('row');
    await sel.click();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-options-section="card-layout"]')).toBeVisible();
    const textTop = (text: string) => taskCard(page, text).evaluate(c => Math.round(c.querySelector('.item-content')!.getBoundingClientRect().top - c.getBoundingClientRect().top));

    await sel.selectOption('slim');
    await expect(html(page)).toHaveAttribute('data-tag-position', 'slim');
    expect(await textTop('Plain task')).toBe(await textTop('Tagged task'));
    for (const chip of await taskCard(page, 'Tagged task').locator('.tag-chip').all()) {
      expect((await chip.boundingBox())!.height).toBeLessThanOrEqual(14.5);
    }

    await sel.selectOption('actions');
    await expect(popout(page)).toBeVisible();
    await expect(taskCard(page, 'Tagged task').locator('.card-action-end .tag-chip')).toHaveCount(2);
    await expect(taskCard(page, 'Tagged task').locator('.item .tag-chip')).toHaveCount(0);
    expect(await textTop('Plain task')).toBe(await textTop('Tagged task'));
    await page.keyboard.press('Escape');
    await expect(page.locator('.options-row[data-options-open="card-layout"]')).toBeVisible();
    await expect(page.locator('.options-row[data-options-open="card-layout"]')).toHaveAttribute('title', 'Current: Comfortable · Done label · Tags in bar');
    await page.locator('#options-pane-appearance [data-options-open="card-layout"]').click();

    await page.locator('#tag-position-select').selectOption('row');
    await expect(taskCard(page, 'Tagged task').locator('.item .tag-chip')).toHaveCount(2);
    await expect(taskCard(page, 'Tagged task').locator('.card-action-end .tag-chip')).toHaveCount(0);
    expect(await textTop('Tagged task')).toBeGreaterThan(await textTop('Plain task'));

    // Chips in the action bar keep working: × removes the tag
    await page.locator('#tag-position-select').selectOption('actions');
    await closeOptions(page);
    await taskCard(page, 'Tagged task').locator('.card-action-end .tag-chip-remove').first().click();
    await expect(taskCard(page, 'Tagged task').locator('.tag-chip')).toHaveCount(1);
    await page.reload();
    await dismissAuthModal(page);
    await expect(html(page)).toHaveAttribute('data-tag-position', 'actions');
    await expect(taskCard(page, 'Tagged task').locator('.card-action-end .tag-chip')).toHaveCount(1);
  });

  test('Reset Appearance restores the "Done" label and tags on their own row', async ({ page }) => {
    await open118(page, { 'work-desk-complete-style': 'switch', 'work-desk-tag-position': 'actions' });
    await expect(html(page)).toHaveAttribute('data-complete-style', 'switch');
    await expect(taskCard(page, 'Tagged task').locator('.card-action-end .tag-chip')).toHaveCount(2);
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await page.locator('[data-options-reset="appearance"]').click();
    await answerAppDialog(page);
    await expect(page.locator('#complete-style-select')).toHaveValue('label');
    await expect(page.locator('#tag-position-select')).toHaveValue('row');
    await expect(html(page)).toHaveAttribute('data-complete-style', 'label');
    await expect(html(page)).toHaveAttribute('data-tag-position', 'row');
    await expect(taskCard(page, 'Tagged task').locator('.item .tag-chip')).toHaveCount(2);
    await expect(page.locator('.options-row[data-options-open="card-layout"]')).toHaveAttribute('title', 'Current: Comfortable · Done label');
  });
});

test.describe('Options list 1.18.2', { tag: ['@options'] }, () => {
  // Single-column list flow (below the 1024px two-column split)
  test.use({ viewport: { width: 900, height: 900 } });
  const popout = (page: Page) => page.locator('#density-popout');
  const SECTIONS = {
    appearance: ['card-layout', 'board', 'typography', 'layout', 'effects', 'background', 'tags'],
    behavior: ['general', 'tasks', 'projects', 'insights', 'holidays'],
  } as const;

  test('every section says ‹ Back and the title never runs into it', async ({ page }) => {
    await open117(page);
    await page.locator('#density-toggle').click();
    for (const tab of ['appearance', 'behavior'] as const) {
      await page.locator(`.options-nav-btn[data-options-tab="${tab}"]`).click();
      for (const id of SECTIONS[tab]) {
        await page.locator(`#options-pane-${tab} [data-options-open="${id}"]`).click();
        const section = page.locator(`[data-options-section="${id}"]`);
        const back = section.locator('[data-options-back]');
        await expect(back).toHaveText('‹ Back');
        const backRight = (await back.boundingBox())!.x + (await back.boundingBox())!.width;
        const titleLeft = await section.locator('.options-section-title').evaluate(el => {
          const r = document.createRange(); r.selectNodeContents(el); return r.getBoundingClientRect().left;
        });
        expect(titleLeft - backRight, id).toBeGreaterThanOrEqual(8);
        await back.click();
        await expect(popout(page)).toBeVisible();
        await expect(page.locator(`#options-pane-${tab} .options-summary`)).toBeVisible();
      }
    }
  });

  test('settings inside a section get space and a faint divider, except the first one', async ({ page }) => {
    await open117(page);
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await page.locator('[data-options-open="card-layout"]').click();
    const rows = page.locator('[data-options-section="card-layout"] > .customize-select-row');
    await expect(rows).toHaveCount(3);
    for (let i = 0; i < 3; i++) expect(await rows.nth(i).evaluate(el => getComputedStyle(el, '::before').height)).toBe('1px');
    expect(await page.locator('[data-options-section="card-layout"] > .customize-toggle:has(#strike-completed-toggle)').evaluate(el => getComputedStyle(el, '::before').height), 'Strike-through gets a divider too').toBe('1px');
    const group = (await page.locator('[data-options-section="card-layout"] .density-option-group').boundingBox())!;
    const first = (await rows.nth(0).boundingBox())!;
    expect(first.y - (group.y + group.height)).toBeGreaterThanOrEqual(8);

    await page.keyboard.press('Escape');
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await page.locator('[data-options-open="tasks"]').click();
    const toggles = page.locator('[data-options-section="tasks"] > .customize-toggle');
    expect(await toggles.nth(0).evaluate(el => getComputedStyle(el, '::before').content)).toBe('none');
    expect(await toggles.nth(1).evaluate(el => getComputedStyle(el, '::before').height)).toBe('1px');
    // Collapse after belongs to Auto-collapse, so no divider splits them
    expect(await page.locator('[data-options-section="tasks"] > .customize-threshold-row').evaluate(el => getComputedStyle(el, '::before').content)).toBe('none');
  });

  test('rows describe what is inside; the tooltip follows a change (round trip)', async ({ page }) => {
    await open117(page);
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    const row = page.locator('.options-row[data-options-open="card-layout"]');
    await expect(row.locator('.options-row-desc')).toHaveText('Density, complete button, tags, comments');
    await expect(row.locator('.options-row-value')).toHaveCount(0);
    await expect(row).toHaveAttribute('title', 'Current: Comfortable · Done label');
    await row.click();
    await page.locator('#tag-position-select').selectOption('slim');
    await page.locator('[data-options-section="card-layout"] [data-options-back]').click();
    await expect(row).toHaveAttribute('title', 'Current: Comfortable · Done label · Slim tags');
    await row.click();
    await page.locator('#tag-position-select').selectOption('row');
    await page.locator('[data-options-section="card-layout"] [data-options-back]').click();
    await expect(row).toHaveAttribute('title', 'Current: Comfortable · Done label');

    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await expect(page.locator('.options-row[data-options-open="tasks"] .options-row-desc')).toHaveText('Delete, carry-forward, collapse, confetti');
  });

  test('phone: descriptions and ‹ Back fit the Options sheet', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open117(page);
    await page.locator('#mobile-menu-btn').click();
    await page.locator('#mobile-menu-options').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    const desc = page.locator('.options-row[data-options-open="general"] .options-row-desc');
    await expect(desc).toBeVisible();
    expect((await desc.boundingBox())!.x + (await desc.boundingBox())!.width).toBeLessThanOrEqual(390);
    await page.locator('[data-options-open="general"]').click();
    await expect(page.locator('[data-options-section="general"] [data-options-back]')).toHaveText('‹ Back');
    await page.locator('[data-options-section="general"] [data-options-back]').click();
    await expect(page.locator('#options-pane-behavior .options-summary')).toBeVisible();
    await expect(popout(page)).toBeVisible();
  });
});

test.describe('Expanded Completed list scrolling 1.18.2', { tag: ['@board'] }, () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('the board scrolls on its own layer and expanded completed cards stay in place', async ({ page }) => {
    const today = '2026-10-15';
    const task = (id: string, content: string, extra: Record<string, unknown> = {}) => ({ id, type: 'task', content, completed: false, shelved: false, boardColumn: 'new', comments: [], tags: [], createdAt: `${today}T09:00:00`, ...extra });
    const items = [
      ...Array.from({ length: 6 }, (_, i) => task(`n${i}`, `New task ${i}`)),
      ...Array.from({ length: 7 }, (_, i) => task(`d${i}`, i % 2 ? `Done task ${i} with a longer title that wraps to two lines` : `Done task ${i}`, { completed: true, completedAt: `${today}T1${i}:00:00`, boardColumn: 'done' })),
    ];
    await page.clock.setFixedTime(new Date(`${today}T12:00:00`));
    await page.addInitScript((d) => {
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-auto-carry-forward', 'false');
      localStorage.setItem('work-desk-bg-pattern-on', 'true');
      localStorage.setItem('work-desk-bg-pattern', 'basketweave');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ deletedIds: {}, days: { [d.today]: { date: d.today, items: d.items } } }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    }, { today, items });
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await expect(page.locator('main.main')).toHaveCSS('will-change', 'scroll-position');

    const label = page.locator('.board-column.done .col-subsection-label.collapsible');
    await expect(label).toHaveAttribute('aria-expanded', 'false');
    await label.click();
    await expect(label).toHaveAttribute('aria-expanded', 'true');
    const cards = page.locator('.board-column.done .item-card');
    await expect(cards).toHaveCount(7);

    const read = () => page.evaluate(() => ({
      st: document.querySelector('main.main')!.scrollTop,
      tops: [...document.querySelectorAll('.board-column.done .item-card')].map(el => { const r = el.getBoundingClientRect(); return [r.top, r.bottom]; }),
    }));
    let prev = await read();
    await page.mouse.move(1100, 400);
    for (let i = 0; i < 12; i++) {
      await page.mouse.wheel(0, 40);
      await page.waitForTimeout(30);
      const now = await read();
      const d = now.st - prev.st;
      now.tops.forEach(([top], k) => expect(Math.abs(prev.tops[k][0] - top - d)).toBeLessThan(0.6));
      now.tops.slice(1).forEach(([top], k) => expect(top).toBeGreaterThanOrEqual(now.tops[k][1] - 0.5));
      prev = now;
    }
    expect(prev.st).toBeGreaterThan(0);
  });
});

test.describe('Complete edge on project tasks 1.18.4', { tag: ['@projects', '@board'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  async function openProjectTasks(page: Page, stored: Record<string, string> = {}) {
    await page.addInitScript((s) => {
      if (localStorage.getItem('v1184-seeded')) return;
      localStorage.setItem('v1184-seeded', '1');
      const t = (id: string, content: string, extra: Record<string, unknown> = {}) => ({ id, type: 'task', content, completed: false, archived: false, comments: [], createdAt: '2026-10-13T09:00:00', ...extra });
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-projects', JSON.stringify({ deletedIds: {}, projects: [
        { id: 'p1', name: 'Edge Project', createdAt: '2026-10-13T09:00:00', notes: [], tasks: [
          t('pt1', 'Open project task'),
          t('pt2', 'Commented project task', { comments: [{ id: 'c1', text: 'Waiting on vendor', createdAt: '2026-10-13T09:30:00' }] }),
        ] },
      ] }));
      for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v);
    }, stored);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await page.locator('#tab-projects').click();
    await page.locator('.project-list-item', { hasText: 'Edge Project' }).click();
    await page.locator('.project-tab-btn[data-project-tab="tasks"]').click();
    await expect(page.locator('#project-detail')).toBeVisible();
  }
  const projectTask = (page: Page, text: string) => page.locator('.project-task-card', { hasText: text });

  test('the edge completes a project task into Archived, and reopens it there', async ({ page }) => {
    await openProjectTasks(page);
    const card = projectTask(page, 'Open project task');
    const edge = card.locator('.complete-edge');
    await expect(edge).toBeVisible();
    await expect(card.locator('.project-task-check')).toBeHidden();
    await expect(edge).toHaveAttribute('aria-label', 'Mark complete');
    expect(await beforeContent(edge)).toBe('"done"');
    await edge.hover();
    expect(await beforeContent(edge)).toBe('"done?"');
    await edge.click();

    await expect(page.locator('#project-detail')).toBeVisible();
    await expect(page.locator('#project-tasks-list .project-task-card', { hasText: 'Open project task' })).toHaveCount(0);
    await page.locator('.project-archive-toggle').click();
    const archived = page.locator('#project-tasks-archive-wrap .project-task-card', { hasText: 'Open project task' });
    await expect(archived).toBeVisible();
    await expect(archived.locator('.project-task-text')).toHaveClass(/completed/);
    const doneEdge = archived.locator('.complete-edge');
    await expect(doneEdge).toHaveClass(/is-done/);
    await expect(doneEdge).toHaveAttribute('aria-label', 'Mark incomplete');

    await doneEdge.click();
    await expect(page.locator('#project-detail')).toBeVisible();
    const reopened = page.locator('#project-tasks-list .project-task-card', { hasText: 'Open project task' });
    await expect(reopened.locator('.project-task-text')).not.toHaveClass(/completed/);
    await expect(reopened.locator('.complete-edge')).not.toHaveClass(/is-done/);
    await expect(page.locator('#project-tasks-archive-wrap .project-task-card', { hasText: 'Open project task' })).toHaveCount(0);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-projects')!).projects[0].tasks.find((t: { id: string }) => t.id === 'pt1'));
    expect(saved.completed).toBe(false);
    expect(saved.archived).toBe(false);
  });

  test('keyboard: Enter on the focused edge completes the project task', async ({ page }) => {
    await openProjectTasks(page);
    await projectTask(page, 'Open project task').locator('.complete-edge').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#project-tasks-list .project-task-card', { hasText: 'Open project task' })).toHaveCount(0);
    await expect(page.locator('.project-archive-toggle')).toContainText('Archived (1)');
  });

  test('a press that moves like a drag does not complete the project task', async ({ page }) => {
    await openProjectTasks(page);
    const card = projectTask(page, 'Open project task');
    const box = (await card.locator('.complete-edge').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + 40, { steps: 5 });
    await page.mouse.up();
    await expect(page.locator('#project-tasks-list .project-task-card', { hasText: 'Open project task' })).toBeVisible();
    await expect(card.locator('.project-task-text')).not.toHaveClass(/completed/);
  });

  test('the edge spans the whole card, comments included, and text clears it', async ({ page }) => {
    await openProjectTasks(page);
    const card = projectTask(page, 'Commented project task');
    const cardBox = (await card.boundingBox())!;
    const edgeBox = (await card.locator('.complete-edge').boundingBox())!;
    expect(Math.abs(edgeBox.y - (cardBox.y + 1))).toBeLessThan(1.5);
    expect(Math.abs(edgeBox.y + edgeBox.height - (cardBox.y + cardBox.height - 1))).toBeLessThan(1.5);
    expect(edgeBox.width).toBe(18);
    const textBox = (await card.locator('.project-task-text').boundingBox())!;
    expect(textBox.x).toBeGreaterThan(edgeBox.x + edgeBox.width + 6);
  });

  test('Checkbox style keeps the project checkbox, which still completes the task', async ({ page }) => {
    await openProjectTasks(page, { 'work-desk-complete-style': 'checkbox' });
    const card = projectTask(page, 'Open project task');
    await expect(card.locator('.complete-edge')).toBeHidden();
    const check = card.locator('.project-task-check');
    await expect(check).toBeVisible();
    await check.click();
    await expect(page.locator('#project-tasks-list .project-task-card', { hasText: 'Open project task' })).toHaveCount(0);
    await expect(page.locator('.project-archive-toggle')).toContainText('Archived (1)');
  });

  test('switching the Complete button style in Options updates project cards live', async ({ page }) => {
    await openProjectTasks(page);
    const card = projectTask(page, 'Open project task');
    await openAccountMenu(page);
    await page.locator('#account-menu-options').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await openOptionsSectionFor(page, '#complete-style-select');
    await page.locator('#complete-style-select').selectOption('checkbox');
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(card.locator('.project-task-check')).toBeVisible();
    await expect(card.locator('.complete-edge')).toBeHidden();
    await page.locator('#complete-style-select').selectOption('circle');
    await expect(card.locator('.complete-edge')).toBeVisible();
    await expect(card.locator('.project-task-check')).toBeHidden();
  });
});

test.describe('Project header and backup import 1.18.4', { tag: ['@projects'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  async function openSeededProject(page: Page) {
    await page.addInitScript(() => {
      if (localStorage.getItem('v1184h-seeded')) return;
      localStorage.setItem('v1184h-seeded', '1');
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-projects', JSON.stringify({ deletedIds: {}, projects: [
        { id: 'p1', name: 'Header Project', createdAt: '2026-10-13T09:00:00', notes: [], tasks: [] },
      ] }));
    });
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await page.locator('#tab-projects').click();
    await page.locator('.project-list-item', { hasText: 'Header Project' }).click();
    await expect(page.locator('#project-title')).toHaveText('Header Project');
  }

  const backup = JSON.stringify({ type: 'projects', context: 'projects', projects: [
    { id: 'imp1', name: 'Imported Project', createdAt: '2026-10-01T09:00:00', notes: [
      { id: 'in1', type: 'note', content: 'Live note', createdAt: '2026-10-01T09:00:00', comments: [] },
      { id: 'in2', type: 'note', content: 'Archived note', createdAt: '2026-10-01T09:00:00', archived: true, comments: [] },
    ], tasks: [
      { id: 'it1', type: 'task', content: 'Open imported task', completed: false, createdAt: '2026-10-01T09:00:00', comments: [] },
      { id: 'it2', type: 'task', content: 'Finished imported task', completed: true, archived: true, createdAt: '2026-10-01T09:00:00', comments: [] },
    ] },
  ] });

  test('Rename and Delete are text buttons that still rename and delete the project', async ({ page }) => {
    await openSeededProject(page);
    const rename = page.locator('#project-rename-btn');
    const del = page.locator('#project-delete-btn');
    await expect(rename).toHaveText('Rename');
    await expect(del).toHaveText('Delete');
    const gear = (await page.locator('#project-customize-btn').boundingBox())!;
    for (const btn of [rename, del]) expect((await btn.boundingBox())!.height).toBeCloseTo(gear.height, 0);

    await rename.click();
    await answerAppDialog(page, { value: 'Renamed Project' });
    await expect(page.locator('#project-title')).toHaveText('Renamed Project');

    await del.hover();
    await expect(del).toHaveCSS('color', 'rgb(239, 68, 68)');
    await del.click();
    await answerAppDialog(page);
    await expect(page.locator('.project-list-item', { hasText: 'Renamed Project' })).toHaveCount(0);
  });

  for (const mode of ['replace', 'merge'] as const) {
    test(`importing a projects backup (${mode}) keeps archived notes and tasks in Archived`, async ({ page }) => {
      await openSeededProject(page);
      await page.locator('#import-file').setInputFiles({ name: 'work-desk-backup-projects.json', mimeType: 'application/json', buffer: Buffer.from(backup) });
      await expect(page.locator('#import-modal')).toBeVisible();
      await page.locator(`#import-${mode}`).click();
      if (mode === 'replace') expect(await answerAppDialog(page)).toBe('This will permanently replace all your current tasks and notes. Continue?');
      await expect(page.locator('#import-modal')).toBeHidden();

      await page.locator('.project-list-item', { hasText: 'Imported Project' }).click();
      await expect(page.locator('#project-notes-list .project-item-card', { hasText: 'Live note' })).toBeVisible();
      await expect(page.locator('#project-notes-list .project-item-card', { hasText: 'Archived note' })).toHaveCount(0);
      await expect(page.locator('#project-notes-archive-wrap .project-archive-toggle')).toContainText('Archived (1)');

      await page.locator('.project-tab-btn[data-project-tab="tasks"]').click();
      await expect(page.locator('#project-tasks-list .project-task-card', { hasText: 'Open imported task' })).toBeVisible();
      await expect(page.locator('#project-tasks-list .project-task-card', { hasText: 'Finished imported task' })).toHaveCount(0);
      await page.locator('#project-tasks-archive-wrap .project-archive-toggle').click();
      const finished = page.locator('#project-tasks-archive-wrap .project-task-card', { hasText: 'Finished imported task' });
      await expect(finished).toBeVisible();
      await expect(finished.locator('.complete-edge')).toHaveClass(/is-done/);
    });
  }
});

test.describe('Complete edge on project tasks, touch 1.18.4', { tag: ['@projects', '@phone'] }, () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the edge is wider on touch screens and a tap completes the task', async ({ page }) => {
    await page.addInitScript(() => {
      if (localStorage.getItem('v1184t-seeded')) return;
      localStorage.setItem('v1184t-seeded', '1');
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-projects', JSON.stringify({ deletedIds: {}, projects: [
        { id: 'p1', name: 'Phone Project', createdAt: '2026-10-13T09:00:00', notes: [], tasks: [
          { id: 'pt1', type: 'task', content: 'Tap me done', completed: false, archived: false, comments: [], createdAt: '2026-10-13T09:00:00' },
        ] },
      ] }));
    });
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await page.locator('#tab-projects').click();
    await page.locator('.project-list-item', { hasText: 'Phone Project' }).click();
    await page.locator('.project-tab-btn[data-project-tab="tasks"]').click();
    const edge = page.locator('.project-task-card', { hasText: 'Tap me done' }).locator('.complete-edge');
    expect((await edge.boundingBox())!.width).toBe(40);
    await edge.tap();
    await expect(page.locator('#project-tasks-list .project-task-card', { hasText: 'Tap me done' })).toHaveCount(0);
    await expect(page.locator('.project-archive-toggle')).toContainText('Archived (1)');
  });
});

async function seedProjectSpace(page: Page) {
  await page.addInitScript(() => {
    if (localStorage.getItem('v119-seeded')) return;
    localStorage.setItem('v119-seeded', '1');
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const at = `${today}T09:00:00.000Z`;
    localStorage.setItem('work-desk-list-context', 'work');
    localStorage.setItem('work-desk-data-work', JSON.stringify({ deletedIds: {}, days: { [today]: { date: today, items: [
      { id: 'd1', type: 'task', content: 'Desk task to send', completed: false, shelved: false, boardColumn: 'new', createdAt: at, tags: ['q4'],
        comments: [{ id: 'dc1', content: 'desk <b>comment</b>', createdAt: at }] },
      { id: 'd2', type: 'note', content: 'Desk note to send', completed: false, createdAt: at },
    ] } } }));
    localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    localStorage.setItem('work-desk-projects', JSON.stringify({ deletedIds: {}, projects: [
      { id: 'p1', name: 'Alpha Project', createdAt: '2026-10-01T09:00:00', notes: [
        { id: 'pn1', type: 'note', content: 'Alpha note', createdAt: '2026-10-02T09:00:00', tags: ['ops'], comments: [{ id: 'pc1', text: 'note comment', createdAt: '2026-10-02T10:00:00' }] },
      ], tasks: [
        { id: 'pt1', type: 'task', content: 'Alpha task', completed: false, createdAt: '2026-10-03T09:00:00', comments: [{ id: 'pc2', text: 'line one\nline two', createdAt: '2026-10-03T10:00:00' }] },
        { id: 'pt2', type: 'task', content: 'Finished alpha task', completed: true, archived: true, createdAt: '2026-10-04T09:00:00', comments: [] },
      ] },
      { id: 'p2', name: 'Beta Project', createdAt: '2026-10-01T09:00:00', notes: [
        { id: 'pn2', type: 'note', content: 'Shelved beta note', archived: true, createdAt: '2026-10-01T09:00:00', comments: [] },
      ], tasks: [] },
      { id: 'p3', name: 'Gamma Project', createdAt: '2026-10-01T09:00:00', notes: [], tasks: [] },
    ] }));
  });
  await page.goto(DESK_URL);
  await dismissAuthModal(page);
}

async function openSeededProjectTab(page: Page, name: string, tab: 'notes' | 'tasks') {
  await page.locator('#tab-projects').click();
  await page.locator('.project-list-item', { hasText: name }).click();
  await expect(page.locator('#project-title')).toHaveText(name);
  await page.locator(`.project-tab-btn[data-project-tab="${tab}"]`).click();
}

const storedProjects = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-projects')!));
const projectCard = (page: Page, text: string) => page.locator(':is(#project-notes-list, #project-tasks-list) .project-item-card', { hasText: text });
const cardButton = (card: Locator, name: string) => card.locator('.project-item-actions').getByRole('button', { name, exact: true });

test.describe('Project list counts 1.18.4', { tag: ['@projects'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('each project shows open tasks and active notes, or archived / empty', async ({ page }) => {
    await seedProjectSpace(page);
    await page.locator('#tab-projects').click();
    const meta = (name: string) => page.locator('.project-list-item', { hasText: name }).locator('.project-list-meta');
    await expect(meta('Alpha Project')).toHaveText('1 open task · 1 note');
    await expect(meta('Beta Project')).toHaveText('1 archived');
    await expect(meta('Gamma Project')).toHaveText('Empty');

    await page.locator('.project-list-item', { hasText: 'Alpha Project' }).click();
    await page.locator('.project-tab-btn[data-project-tab="tasks"]').click();
    await projectCard(page, 'Alpha task').locator('.complete-edge').click();
    await expect(meta('Alpha Project')).toHaveText('1 note');
  });
});

test.describe('Project fixes 1.18.4', { tag: ['@projects'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('comment edit/delete appear on hover with a mouse', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    const row = projectCard(page, 'Alpha note').locator('.project-comment-row');
    const actions = row.locator('.project-comment-actions');
    await expect(actions).toHaveCSS('opacity', '0');
    await row.hover();
    await expect(actions).toHaveCSS('opacity', '1');
    await actions.getByRole('button', { name: 'edit', exact: true }).click();
    await expect(projectCard(page, 'Alpha note').locator('.project-comment-row')).toHaveCount(0);
  });

  test('a deleted project is not brought back by a Replace import of an older backup', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Gamma Project', 'notes');
    await page.locator('#project-delete-btn').click();
    await answerAppDialog(page);
    await expect(page.locator('.project-list-item', { hasText: 'Gamma Project' })).toHaveCount(0);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    await cardButton(projectCard(page, 'Alpha note'), 'delete').click();
    expect(await answerAppDialog(page)).toBe('Delete this note?');
    await expect(projectCard(page, 'Alpha note')).toHaveCount(0);

    const before = await storedProjects(page);
    const old = JSON.stringify({ type: 'projects', context: 'projects', projects: [
      { id: 'p1', name: 'Alpha Project', createdAt: '2026-10-01T09:00:00', notes: [
        { id: 'pn1', type: 'note', content: 'Alpha note', createdAt: '2026-10-02T09:00:00', comments: [] },
      ], tasks: [] },
      { id: 'p3', name: 'Gamma Project', createdAt: '2026-10-01T09:00:00', notes: [], tasks: [] },
    ] });
    await page.locator('#import-file').setInputFiles({ name: 'work-desk-backup-projects.json', mimeType: 'application/json', buffer: Buffer.from(old) });
    await page.locator('#import-replace').click();
    await answerAppDialog(page);
    await expect(page.locator('#import-modal')).toBeHidden();
    await expect(page.locator('.project-list-item', { hasText: 'Gamma Project' })).toHaveCount(0);
    await page.locator('.project-list-item', { hasText: 'Alpha Project' }).click();
    await expect(projectCard(page, 'Alpha note')).toHaveCount(0);
    const after = await storedProjects(page);
    expect(after.projects.map((p: { id: string }) => p.id)).toEqual(['p1']);
    expect(Object.keys(after.deletedIds)).toEqual(expect.arrayContaining(Object.keys(before.deletedIds)));
  });
});

test.describe('Project comment actions, touch 1.18.4', { tag: ['@projects', '@phone'] }, () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('comment edit/delete are visible without hovering', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    const actions = projectCard(page, 'Alpha note').locator('.project-comment-actions');
    await expect(actions).toHaveCSS('opacity', '1');
    await actions.getByRole('button', { name: 'delete', exact: true }).tap();
    expect(await answerAppDialog(page)).toBe('Delete this comment?');
    await expect(projectCard(page, 'Alpha note').locator('.project-comment-row')).toHaveCount(0);
  });
});

test.describe('Project tags 1.19.0', { tag: ['@projects', '@tags'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('tag button: suggestion, typed tag, Escape, outside click, remove ×, and reload', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    const card = projectCard(page, 'Alpha note');
    const chips = card.locator('.project-tag-row .tag-chip');
    await expect(chips).toHaveCount(1);
    await expect(chips.first()).toContainText(/ops/i);

    await cardButton(card, 'tag').click();
    const input = card.locator('.tag-input-inline');
    await expect(input).toBeFocused();
    const pick = card.locator('.tag-suggestion', { hasText: 'q4' });
    await expect(pick).toBeVisible();
    await expect(card.locator('.tag-suggestion', { hasText: 'ops' })).toHaveCount(0);
    await pick.click();
    await expect(page.locator('#project-detail')).toBeVisible();
    await expect(card.locator('.tag-input-inline')).toHaveCount(0);
    await expect(chips).toHaveCount(2);

    await cardButton(card, 'tag').click();
    await card.locator('.tag-input-inline').fill('Launch');
    await card.locator('.tag-input-inline').press('Enter');
    await expect(chips).toHaveCount(3);
    await expect(card.locator('.tag-input-inline')).toHaveCount(0);

    await cardButton(card, 'tag').click();
    await card.locator('.tag-input-inline').press('Escape');
    await expect(card.locator('.tag-input-inline')).toHaveCount(0);

    await cardButton(card, 'tag').click();
    await expect(card.locator('.tag-input-inline')).toBeVisible();
    await page.locator('#project-title').click();
    await expect(card.locator('.tag-input-inline')).toHaveCount(0);

    await card.locator('.project-tag-row .tag-chip', { hasText: /ops/i }).locator('.tag-chip-remove').click();
    await expect(chips).toHaveCount(2);

    await page.reload();
    await dismissAuthModal(page);
    const saved = (await storedProjects(page)).projects[0].notes[0];
    expect(saved.tags).toEqual(['q4', 'launch']);
  });

  test('typing #word while editing a project task turns it into a tag', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'tasks');
    const card = projectCard(page, 'Alpha task');
    await cardButton(card, 'edit').click();
    const editor = page.locator('#project-tasks-list .project-item-editor');
    await editor.click();
    await page.keyboard.press('End');
    await editor.pressSequentially(' #urgent', { delay: 10 });
    await page.locator('#project-tasks-list button', { hasText: 'Save' }).click();
    await expect(card.locator('.project-task-text')).toHaveText('Alpha task');
    await expect(card.locator('.project-tag-row .tag-chip')).toContainText(/urgent/i);
  });
});

test.describe('Send between desk and projects 1.19.0', { tag: ['@projects', '@board'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const deskCard = (page: Page, text: string) => page.locator('.item-card', { hasText: text });
  const sendOption = (page: Page, name: string) => page.locator('#send-modal .send-option', { hasText: name });

  async function openSendToProject(page: Page, text: string) {
    const card = deskCard(page, text);
    await card.locator('.card-overflow-btn').click();
    await card.locator('.card-overflow-menu button', { hasText: 'Send to project…' }).click();
    await expect(page.locator('#send-modal')).toBeVisible();
  }

  test('desk ⋮ Send to project… lists projects; Cancel and Escape change nothing', async ({ page }) => {
    await seedProjectSpace(page);
    await openSendToProject(page, 'Desk task to send');
    await expect(page.locator('#send-modal-text')).toContainText('Move this task to a project: "Desk task to send"');
    await expect(page.locator('#send-modal .send-option-name')).toHaveText(['Alpha Project', 'Beta Project', 'Gamma Project', '+ New project…']);
    await expect(sendOption(page, 'Alpha Project').locator('.send-option-sub')).toHaveText('1 open task · 1 note');
    await page.locator('#send-modal-cancel').click();
    await expect(page.locator('#send-modal')).toBeHidden();

    await openSendToProject(page, 'Desk task to send');
    await page.keyboard.press('Escape');
    await expect(page.locator('#send-modal')).toBeHidden();
    await expect(deskCard(page, 'Desk task to send')).toBeVisible();
  });

  test('sending a desk task to a project moves it with comments and tags; Undo brings it back', async ({ page }) => {
    await seedProjectSpace(page);
    await openSendToProject(page, 'Desk task to send');
    await sendOption(page, 'Alpha Project').click();
    await expect(page.locator('#send-modal')).toBeHidden();
    await expect(deskCard(page, 'Desk task to send')).toHaveCount(0);
    await expect(page.getByText('Sent to Alpha Project')).toBeVisible();
    await page.locator('.toast-undo-btn').click();
    await expect(deskCard(page, 'Desk task to send')).toBeVisible();
    let projects = await storedProjects(page);
    expect(projects.projects[0].tasks.map((t: { content: string }) => t.content)).not.toContain('Desk task to send');

    await openSendToProject(page, 'Desk task to send');
    await sendOption(page, 'Alpha Project').click();
    await expect(deskCard(page, 'Desk task to send')).toHaveCount(0);
    const work = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-work')!));
    expect(work.deletedIds.d1).toBeTruthy();

    await openSeededProjectTab(page, 'Alpha Project', 'tasks');
    const moved = projectCard(page, 'Desk task to send');
    await expect(moved).toBeVisible();
    await expect(moved.locator('.project-tag-row .tag-chip')).toContainText(/q4/i);
    await expect(moved).toContainText('desk comment');
    projects = await storedProjects(page);
    const task = projects.projects[0].tasks.find((t: { content: string }) => t.content === 'Desk task to send');
    expect(task.comments[0].text).toBe('desk comment');
  });

  test('+ New project… creates the project and sends the note there', async ({ page }) => {
    await seedProjectSpace(page);
    await openSendToProject(page, 'Desk note to send');
    await expect(page.locator('#send-modal-text')).toContainText('Move this note to a project');
    await sendOption(page, '+ New project…').click();
    await answerAppDialog(page, { value: 'Fresh Project' });
    await expect(page.locator('#send-modal')).toBeHidden();
    await expect(deskCard(page, 'Desk note to send')).toHaveCount(0);
    await openSeededProjectTab(page, 'Fresh Project', 'notes');
    await expect(projectCard(page, 'Desk note to send')).toBeVisible();
  });

  test('to desk on a project task moves it to today on the chosen desk; Undo puts it back', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'tasks');
    await cardButton(projectCard(page, 'Alpha task'), 'to desk').click();
    await expect(page.locator('#send-modal')).toBeVisible();
    await expect(page.locator('#send-modal-text')).toContainText('Move this task to a desk: "Alpha task"');
    await expect(page.locator('#send-modal-date')).toBeVisible();
    await expect(page.locator('#send-modal .send-option-sub')).toHaveText(['Today', 'Today']);
    await expect(page.locator('#send-modal .send-option-name')).toHaveText(['Work desk', 'Personal desk']);
    await page.locator('#send-modal-cancel').click();
    await expect(page.locator('#send-modal')).toBeHidden();

    await cardButton(projectCard(page, 'Alpha task'), 'to desk').click();
    await sendOption(page, 'Personal desk').click();
    await expect(page.locator('#send-modal')).toBeHidden();
    await expect(projectCard(page, 'Alpha task')).toHaveCount(0);
    await expect(page.getByText('Sent to Personal desk · today')).toBeVisible();
    await page.locator('.toast-undo-btn').click();
    await expect(projectCard(page, 'Alpha task')).toBeVisible();
    const personal = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-personal')!));
    expect(Object.values(personal.days).flatMap((d: any) => d.items)).toHaveLength(0);

    await cardButton(projectCard(page, 'Alpha task'), 'to desk').click();
    await sendOption(page, 'Work desk').click();
    await expect(projectCard(page, 'Alpha task')).toHaveCount(0);
    expect((await storedProjects(page)).deletedIds.pt1).toBeTruthy();
    await page.locator('#tab-work').click();
    const card = deskCard(page, 'Alpha task');
    await expect(card).toBeVisible();
    const work = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-work')!));
    const item = Object.values(work.days).flatMap((d: any) => d.items).find((i: any) => i.content === 'Alpha task');
    expect(item.boardColumn).toBe('new');
    expect(item.comments[0].content).toBe('line one<br>line two');
  });

  test('to desk on a project note works from the Notes tab', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    await cardButton(projectCard(page, 'Alpha note'), 'to desk').click();
    await expect(page.locator('#send-modal-text')).toContainText('Move this note to a desk');
    await sendOption(page, 'Work desk').click();
    await expect(projectCard(page, 'Alpha note')).toHaveCount(0);
    await page.locator('#tab-work').click();
    const card = deskCard(page, 'Alpha note');
    await expect(card).toBeVisible();
    await expect(card.locator('.tag-chip')).toContainText(/ops/i);
  });
});

test.describe('Pin and reorder projects 1.19.0', { tag: ['@projects', '@sidebar'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const names = (page: Page) => page.locator('#projects-list .project-list-name');
  const item = (page: Page, name: string) => page.locator('.project-list-item', { hasText: name });
  const order = async (page: Page) => (await storedProjects(page)).projects.map((p: { id: string }) => p.id);

  test('the list pin toggles a pin without opening the project, and the divider follows the pins', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    await expect(names(page)).toHaveText(['Alpha Project', 'Beta Project', 'Gamma Project']);
    const pin = item(page, 'Gamma Project').locator('.project-list-pin');
    await expect(pin).toHaveCSS('opacity', '0');
    await item(page, 'Gamma Project').hover();
    await expect(pin).toHaveCSS('opacity', '1');
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await pin.click();

    await expect(names(page)).toHaveText(['Gamma Project', 'Alpha Project', 'Beta Project']);
    await expect(page.locator('#project-title')).toHaveText('Alpha Project');
    await expect(page.locator('#project-detail')).toBeVisible();
    const pinned = item(page, 'Gamma Project');
    await expect(pinned).toHaveClass(/pinned/);
    await expect(pinned).toHaveClass(/pinned-last/);
    await expect(pinned.locator('.project-list-pin')).toHaveAttribute('aria-pressed', 'true');
    await page.mouse.move(900, 600);
    await expect(pinned.locator('.project-list-pin')).toHaveCSS('opacity', '1');
    expect(await order(page)).toEqual(['p3', 'p1', 'p2']);

    await pinned.locator('.project-list-pin').click();
    await expect(names(page)).toHaveText(['Gamma Project', 'Alpha Project', 'Beta Project']);
    await expect(page.locator('.project-list-item.pinned')).toHaveCount(0);
    await expect(page.locator('.project-list-item.pinned-last')).toHaveCount(0);
  });

  test('Pin / Unpin in the project header, kept after a reload, and the send dialog follows the order', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Beta Project', 'notes');
    const btn = page.locator('#project-pin-btn');
    await expect(btn).toHaveText('Pin');
    await btn.click();
    await expect(btn).toHaveText('Unpin');
    await expect(btn).toHaveAttribute('aria-pressed', 'true');
    await expect(names(page)).toHaveText(['Beta Project', 'Alpha Project', 'Gamma Project']);

    await page.reload();
    await dismissAuthModal(page);
    await page.locator('#tab-projects').click();
    await expect(names(page)).toHaveText(['Beta Project', 'Alpha Project', 'Gamma Project']);
    await item(page, 'Beta Project').click();
    await expect(page.locator('#project-pin-btn')).toHaveText('Unpin');

    await page.locator('#tab-work').click();
    const card = page.locator('.item-card', { hasText: 'Desk task to send' });
    await card.locator('.card-overflow-btn').click();
    await card.locator('.card-overflow-menu button', { hasText: 'Send to project…' }).click();
    await expect(page.locator('#send-modal .send-option-name')).toHaveText(['Beta Project', 'Alpha Project', 'Gamma Project', '+ New project…']);
    await page.locator('#send-modal-cancel').click();

    await page.locator('#tab-projects').click();
    await item(page, 'Beta Project').click();
    await page.locator('#project-pin-btn').click();
    await expect(page.locator('#project-pin-btn')).toHaveText('Pin');
    await expect(page.locator('.project-list-item.pinned')).toHaveCount(0);
  });

  test('dragging reorders projects, but not across the pinned divider', async ({ page }) => {
    await seedProjectSpace(page);
    await page.locator('#tab-projects').click();
    await item(page, 'Gamma Project').dragTo(item(page, 'Alpha Project'), { targetPosition: { x: 20, y: 4 } });
    await expect(names(page)).toHaveText(['Gamma Project', 'Alpha Project', 'Beta Project']);
    const beta = (await item(page, 'Beta Project').boundingBox())!;
    await item(page, 'Gamma Project').dragTo(item(page, 'Beta Project'), { targetPosition: { x: 20, y: beta.height - 4 } });
    await expect(names(page)).toHaveText(['Alpha Project', 'Beta Project', 'Gamma Project']);
    expect(await order(page)).toEqual(['p1', 'p2', 'p3']);

    await item(page, 'Beta Project').hover();
    await item(page, 'Beta Project').locator('.project-list-pin').click();
    await expect(names(page)).toHaveText(['Beta Project', 'Alpha Project', 'Gamma Project']);
    await item(page, 'Gamma Project').dragTo(item(page, 'Beta Project'), { targetPosition: { x: 20, y: 4 } });
    await expect(names(page)).toHaveText(['Beta Project', 'Alpha Project', 'Gamma Project']);
    await expect(page.locator('.project-list-item.drop-before, .project-list-item.drop-after')).toHaveCount(0);
  });

  test('keyboard: Enter opens a project, Alt+↑ / Alt+↓ move it and keep focus', async ({ page }) => {
    await seedProjectSpace(page);
    await page.locator('#tab-projects').click();
    await item(page, 'Gamma Project').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#project-title')).toHaveText('Gamma Project');
    await item(page, 'Gamma Project').focus();
    await page.keyboard.press('Alt+ArrowUp');
    await expect(names(page)).toHaveText(['Alpha Project', 'Gamma Project', 'Beta Project']);
    await expect(item(page, 'Gamma Project')).toBeFocused();
    await page.keyboard.press('Alt+ArrowUp');
    await page.keyboard.press('Alt+ArrowUp');
    await expect(names(page)).toHaveText(['Gamma Project', 'Alpha Project', 'Beta Project']);
    await page.keyboard.press('Alt+ArrowDown');
    await expect(names(page)).toHaveText(['Alpha Project', 'Gamma Project', 'Beta Project']);
    expect(await order(page)).toEqual(['p1', 'p3', 'p2']);
  });

  test('top bar: projects drag left and right', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('work-desk-sidebar-position', 'top'));
    await seedProjectSpace(page);
    await page.locator('#tab-projects').click();
    const alpha = (await item(page, 'Alpha Project').boundingBox())!;
    const gamma = (await item(page, 'Gamma Project').boundingBox())!;
    expect(Math.abs(alpha.y - gamma.y)).toBeLessThan(2);
    await item(page, 'Gamma Project').dragTo(item(page, 'Alpha Project'), { targetPosition: { x: 4, y: alpha.height / 2 } });
    await expect(names(page)).toHaveText(['Gamma Project', 'Alpha Project', 'Beta Project']);
  });
});

test.describe('Project More menu, archive, progress, Markdown 1.19.0', { tag: ['@projects', '@sidebar'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const names = (page: Page) => page.locator('#projects-list .project-list-name');
  const menu = (page: Page) => page.locator('#project-more-menu');
  const menuItem = (page: Page, name: string) => menu(page).getByRole('menuitem', { name, exact: true });
  async function openMore(page: Page) {
    await page.locator('#project-more-btn').click();
    await expect(menu(page)).toBeVisible();
    await expect(page.locator('#project-more-btn')).toHaveAttribute('aria-expanded', 'true');
  }

  test('More opens and closes with a second click, an outside click, and Escape; arrows move focus', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    await openMore(page);
    await expect(menu(page).getByRole('menuitem')).toHaveText(['Copy as Markdown', 'Archive project', 'Move up', 'Move down']);
    await expect(menuItem(page, 'Copy as Markdown')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(menuItem(page, 'Archive project')).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await expect(menuItem(page, 'Move down')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu(page)).toBeHidden();
    await expect(page.locator('#project-more-btn')).toBeFocused();
    await expect(page.locator('#project-detail')).toBeVisible();

    await openMore(page);
    await page.locator('#project-more-btn').click();
    await expect(menu(page)).toBeHidden();
    await openMore(page);
    await page.locator('#project-title').click();
    await expect(menu(page)).toBeHidden();
  });

  test('Move up / Move down reorder the project and are disabled at the ends of its group', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    await openMore(page);
    await expect(menuItem(page, 'Move up')).toBeDisabled();
    await menuItem(page, 'Move down').click();
    await expect(menu(page)).toBeHidden();
    await expect(names(page)).toHaveText(['Beta Project', 'Alpha Project', 'Gamma Project']);
    await openMore(page);
    await menuItem(page, 'Move down').click();
    await expect(names(page)).toHaveText(['Beta Project', 'Gamma Project', 'Alpha Project']);
    await openMore(page);
    await expect(menuItem(page, 'Move down')).toBeDisabled();
    await menuItem(page, 'Move up').click();
    await expect(names(page)).toHaveText(['Beta Project', 'Alpha Project', 'Gamma Project']);
    await expect(page.locator('#project-title')).toHaveText('Alpha Project');
  });

  test('Archive moves the project into a collapsed group; the toggle, send dialog, and Unarchive all follow', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    await openMore(page);
    await menuItem(page, 'Archive project').click();
    await expect(page.getByText('Archived Alpha Project')).toBeVisible();
    const toggle = page.locator('.project-list-archive-toggle');
    await expect(toggle).toHaveText(/Archived projects \(1\)/);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(names(page)).toHaveText(['Beta Project', 'Gamma Project', 'Alpha Project']);
    await expect(page.locator('.project-list-item.archived')).toHaveText(/Alpha Project/);
    await expect(page.locator('#project-progress-text')).toHaveText('1 of 2 tasks done · Archived');

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(names(page)).toHaveText(['Beta Project', 'Gamma Project']);
    await expect(page.locator('#project-detail')).toBeVisible();
    await toggle.click();
    await expect(names(page)).toHaveText(['Beta Project', 'Gamma Project', 'Alpha Project']);

    await page.locator('#tab-work').click();
    const card = page.locator('.item-card', { hasText: 'Desk task to send' });
    await card.locator('.card-overflow-btn').click();
    await card.locator('.card-overflow-menu button', { hasText: 'Send to project…' }).click();
    await expect(page.locator('#send-modal .send-option-name')).toHaveText(['Beta Project', 'Gamma Project', '+ New project…']);
    await page.keyboard.press('Escape');

    await page.locator('#tab-projects').click();
    await page.locator('.project-list-item', { hasText: 'Alpha Project' }).click();
    await openMore(page);
    await menuItem(page, 'Unarchive project').click();
    await expect(page.locator('.project-list-archive-toggle')).toHaveCount(0);
    await expect(names(page)).toHaveText(['Alpha Project', 'Beta Project', 'Gamma Project']);
    await expect(page.locator('#project-progress-text')).toHaveText('1 of 2 tasks done');
  });

  test('progress shows in the header and the list, and updates as tasks finish', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'tasks');
    await expect(page.locator('#project-progress-text')).toHaveText('1 of 2 tasks done');
    await expect(page.locator('#project-progress-fill')).toHaveAttribute('style', /width: 50%/);
    const listBar = page.locator('.project-list-item', { hasText: 'Alpha Project' }).locator('.project-list-progress');
    await expect(listBar).toHaveAttribute('title', '1 of 2 tasks done');
    await expect(page.locator('.project-list-item', { hasText: 'Gamma Project' }).locator('.project-list-progress')).toHaveCount(0);
    await projectCard(page, 'Alpha task').locator('.complete-edge').click();
    await expect(page.locator('#project-progress-text')).toHaveText('2 of 2 tasks done');
    await expect(listBar.locator('span')).toHaveAttribute('style', /width: 100%/);
    await page.locator('.project-list-item', { hasText: 'Gamma Project' }).click();
    await expect(page.locator('#project-progress')).toBeHidden();
  });

  test('Copy as Markdown puts open tasks, notes, comments, and tags on the clipboard', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    await openMore(page);
    await menuItem(page, 'Copy as Markdown').click();
    await expect(page.getByText('Copied Alpha Project as Markdown')).toBeVisible();
    const md = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
    expect(md).toBe([
      '# Alpha Project', '', '1 of 2 tasks done', '',
      '## Tasks', '- [ ] Alpha task', '  - Oct 3: line one', '    line two', '',
      '## Notes', '- Alpha note #ops', '  - Oct 2: note comment', '',
    ].join('\n'));
  });
});

test.describe('Reorder project notes and tasks 1.19.0', { tag: ['@projects', '@board'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const texts = (page: Page) => page.locator('#project-tasks-list .project-task-text');

  async function openThreeTasks(page: Page) {
    await page.addInitScript(() => {
      if (localStorage.getItem('v119r-seeded')) return;
      localStorage.setItem('v119r-seeded', '1');
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-projects', JSON.stringify({ deletedIds: {}, projects: [
        { id: 'p1', name: 'Order Project', createdAt: '2026-10-01T09:00:00', notes: [
          { id: 'n1', type: 'note', content: 'First note', createdAt: '2026-10-01T09:00:00', comments: [] },
          { id: 'n2', type: 'note', content: 'Second note', createdAt: '2026-10-01T09:00:00', comments: [] },
        ], tasks: [
          { id: 't1', type: 'task', content: 'One', completed: false, createdAt: '2026-10-01T09:00:00', comments: [] },
          { id: 't2', type: 'task', content: 'Two', completed: false, createdAt: '2026-10-01T09:00:00', comments: [] },
          { id: 't3', type: 'task', content: 'Three', completed: false, createdAt: '2026-10-01T09:00:00', comments: [] },
        ] },
      ] }));
    });
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await openSeededProjectTab(page, 'Order Project', 'tasks');
  }
  const taskCard = (page: Page, text: string) => page.locator('#project-tasks-list .project-item-card', { has: page.locator('.project-task-text', { hasText: new RegExp(`^${text}$`) }) });

  test('dragging a task card reorders tasks and persists', async ({ page }) => {
    await openThreeTasks(page);
    await expect(texts(page)).toHaveText(['One', 'Two', 'Three']);
    await taskCard(page, 'Three').dragTo(taskCard(page, 'One'), { targetPosition: { x: 200, y: 4 } });
    await expect(texts(page)).toHaveText(['Three', 'One', 'Two']);
    await expect(page.locator('#project-detail')).toBeVisible();
    await page.reload();
    await dismissAuthModal(page);
    await page.locator('#tab-projects').click();
    await page.locator('.project-tab-btn[data-project-tab="tasks"]').click();
    await expect(texts(page)).toHaveText(['Three', 'One', 'Two']);
  });

  test('Alt+↑ / Alt+↓ on a focused card move it and keep focus; notes reorder too', async ({ page }) => {
    await openThreeTasks(page);
    await taskCard(page, 'One').focus();
    await page.keyboard.press('Alt+ArrowDown');
    await expect(texts(page)).toHaveText(['Two', 'One', 'Three']);
    await expect(taskCard(page, 'One')).toBeFocused();
    await page.keyboard.press('Alt+ArrowDown');
    await page.keyboard.press('Alt+ArrowDown');
    await expect(texts(page)).toHaveText(['Two', 'Three', 'One']);

    await page.locator('.project-tab-btn[data-project-tab="notes"]').click();
    const notes = page.locator('#project-notes-list .project-item-card');
    await notes.filter({ hasText: 'Second note' }).dragTo(notes.filter({ hasText: 'First note' }), { targetPosition: { x: 200, y: 4 } });
    await expect(notes.first()).toContainText('Second note');
  });

  test('a card being edited is not draggable', async ({ page }) => {
    await openThreeTasks(page);
    await taskCard(page, 'Two').locator('.project-item-actions').getByRole('button', { name: 'edit', exact: true }).click();
    await expect(page.locator('#project-tasks-list .project-item-editor')).toBeVisible();
    await expect(page.locator('#project-tasks-list .project-item-card').nth(1)).not.toHaveAttribute('draggable', 'true');
    await expect(taskCard(page, 'One')).toHaveAttribute('draggable', 'true');
  });
});

test.describe('to desk day picker 1.19.0', { tag: ['@projects', '@calendar'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('pick a later day: labels follow, the item lands on that day, and Today resets', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'tasks');
    await projectCard(page, 'Alpha task').locator('.project-item-actions').getByRole('button', { name: 'to desk', exact: true }).click();
    const date = page.locator('#send-modal-date');
    const today = await page.evaluate(() => todayKey());
    await expect(date).toHaveValue(today);
    const later = await page.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 3); return formatDateKey(d); });
    const laterLabel = await page.evaluate((k) => formatSidebarLabel(k), later);
    await date.fill(later);
    await expect(page.locator('#send-modal .send-option-sub')).toHaveText([laterLabel, laterLabel]);
    await page.locator('#send-modal-today').click();
    await expect(date).toHaveValue(today);
    await expect(page.locator('#send-modal .send-option-sub')).toHaveText(['Today', 'Today']);
    await expect(page.locator('#send-modal')).toBeVisible();

    await date.fill(later);
    await page.locator('#send-modal .send-option', { hasText: 'Work desk' }).click();
    await expect(page.getByText(`Sent to Work desk · ${laterLabel}`)).toBeVisible();
    const work = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-work')!));
    expect(work.days[later].items.map((i: { content: string }) => i.content)).toContain('Alpha task');
  });

  test('the desk → project dialog has no day picker', async ({ page }) => {
    await seedProjectSpace(page);
    const card = page.locator('.item-card', { hasText: 'Desk task to send' });
    await card.locator('.card-overflow-btn').click();
    await card.locator('.card-overflow-menu button', { hasText: 'Send to project…' }).click();
    await expect(page.locator('#send-modal')).toBeVisible();
    await expect(page.locator('#send-modal-date-row')).toBeHidden();
  });
});

test.describe('Pin projects, touch 1.19.0', { tag: ['@projects', '@phone'] }, () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the pin shows without hovering and a tap pins the project', async ({ page }) => {
    await seedProjectSpace(page);
    await page.locator('#tab-projects').click();
    const pin = page.locator('.project-list-item', { hasText: 'Beta Project' }).locator('.project-list-pin');
    await expect(pin).toHaveCSS('opacity', '1');
    await pin.tap();
    await expect(page.locator('#projects-list .project-list-name').first()).toHaveText('Beta Project');
  });

  test('More → Move down reorders projects by tap', async ({ page }) => {
    await seedProjectSpace(page);
    await page.locator('#tab-projects').click();
    await page.locator('.project-list-item', { hasText: 'Alpha Project' }).tap();
    await page.locator('#project-more-btn').tap();
    await page.locator('#project-more-menu').getByRole('menuitem', { name: 'Move down', exact: true }).tap();
    await expect(page.locator('#projects-list .project-list-name')).toHaveText(['Beta Project', 'Alpha Project', 'Gamma Project']);
  });
});

test.describe('Search covers projects 1.19.0', { tag: ['@search', '@projects'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  async function searchAll(page: Page, q: string) {
    const chip = page.locator('#search-scope-chip');
    await expect(chip).toHaveText('Work');
    await page.locator('#search-input').click();
    await chip.click();
    await expect(chip).toHaveText('All');
    await expect(page.locator('#search-input')).toHaveAttribute('placeholder', 'Search Work, Personal & Projects…');
    await page.locator('#search-input').fill(q);
  }

  test('All scope finds project items; a click opens the project with the item outlined', async ({ page }) => {
    await seedProjectSpace(page);
    await searchAll(page, 'alpha');
    const result = page.locator('.search-result', { hasText: 'Finished alpha task' });
    await expect(result).toBeVisible();
    await expect(result.locator('.search-result-date')).toHaveText('Alpha Project');
    await expect(page.locator('.search-result', { hasText: 'Alpha note' })).toBeVisible();
    await result.click();
    await expect(page.locator('#project-title')).toHaveText('Alpha Project');
    await expect(page.locator('.project-tab-btn[data-project-tab="tasks"]')).toHaveClass(/active/);
    const card = page.locator('#project-tasks-archive-wrap .project-item-card', { hasText: 'Finished alpha task' });
    await expect(card).toBeVisible();
    await expect(card).toHaveClass(/search-highlight/);
  });

  test('#tag and comment searches reach project notes', async ({ page }) => {
    await seedProjectSpace(page);
    await searchAll(page, '#ops');
    await expect(page.locator('.search-result')).toHaveCount(1);
    await page.locator('.search-result', { hasText: 'Alpha note' }).click();
    await expect(page.locator('.project-tab-btn[data-project-tab="notes"]')).toHaveClass(/active/);
    await expect(projectCard(page, 'Alpha note')).toHaveClass(/search-highlight/);

    await page.locator('#tab-work').click();
    await page.locator('#search-input').fill('note comment');
    await expect(page.locator('.search-result')).toHaveCount(1);
    await expect(page.locator('.search-result')).toContainText('note comment');
  });

  test('the current-list scope leaves projects out', async ({ page }) => {
    await seedProjectSpace(page);
    await page.locator('#search-input').fill('alpha');
    await expect(page.locator('#search-overlay-count')).toHaveText('No matches');
  });
});

test.describe('Formatting in projects 1.19.1', { tag: ['@projects', '@board'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  const formatBtn = (scope: Locator, cmd: string) => scope.locator(`.format-btn[data-cmd="${cmd}"]`);

  test('note editor toolbar: B, I, U, and bullets apply, keep the editor open, and save', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    const card = projectCard(page, 'Alpha note');
    await cardButton(card, 'edit').click();
    const editor = page.locator('#project-notes-list .project-item-editor');
    await expect(editor).toBeFocused();
    const toolbar = page.locator('#project-notes-list .format-toolbar');
    await expect(toolbar.locator('.format-btn')).toHaveCount(4);

    await page.keyboard.press('Control+A');
    for (const cmd of ['bold', 'italic', 'underline']) {
      await formatBtn(toolbar, cmd).click();
      await expect(editor).toBeVisible();
    }
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await formatBtn(toolbar, 'insertUnorderedList').click();
    await expect(editor).toBeVisible();
    await page.keyboard.type('first point');

    await page.locator('#project-notes-list .project-add-btn', { hasText: 'Save' }).click();
    await expect(editor).toHaveCount(0);
    const content = projectCard(page, 'Alpha note').locator('.project-item-content');
    await expect(content.locator('b, strong').first()).toContainText('Alpha note');
    await expect(content.locator('i, em').first()).toContainText('Alpha note');
    await expect(content.locator('u').first()).toContainText('Alpha note');
    await expect(content.locator('ul li')).toHaveText('first point');
    const stored = (await storedProjects(page)).projects[0].notes[0].content;
    expect(stored).toMatch(/<(b|strong)>/);
    expect(stored).toMatch(/<ul><li>.*first point.*<\/li><\/ul>/);
  });

  test('task editor: Ctrl+B formats, Ctrl+Enter saves, Esc cancels and keeps the old text', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'tasks');
    await cardButton(projectCard(page, 'Alpha task'), 'edit').click();
    const editor = page.locator('#project-tasks-list .project-item-editor');
    await expect(page.locator('#project-tasks-list .format-toolbar .format-btn')).toHaveCount(4);
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Control+B');
    await page.keyboard.press('Control+Enter');
    await expect(editor).toHaveCount(0);
    await expect(projectCard(page, 'Alpha task').locator('.project-task-text b, .project-task-text strong')).toHaveText('Alpha task');

    await projectCard(page, 'Alpha task').locator('.project-task-text').dblclick();
    await expect(editor).toBeFocused();
    await page.keyboard.type(' changed');
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);
    await expect(projectCard(page, 'Alpha task').locator('.project-task-text')).toHaveText('Alpha task');
    expect((await storedProjects(page)).projects[0].tasks[0].content).toMatch(/^<(b|strong)>Alpha task<\/(b|strong)>$/);
  });

  test('add a formatted comment with the toolbar; Ctrl+Enter adds it, Esc closes the box', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'tasks');
    const card = projectCard(page, 'Alpha task');
    await cardButton(card, 'comments (1)').click();
    const box = card.locator('.project-comment-editor-wrap');
    const editor = box.locator('.project-comment-editor');
    await expect(editor).toBeFocused();
    await expect(box.locator('.format-btn')).toHaveCount(4);
    await formatBtn(box, 'bold').click();
    await expect(box).toBeVisible();
    await page.keyboard.type('Bold update');
    await formatBtn(box, 'bold').click();
    await page.keyboard.press('Enter');
    await formatBtn(box, 'insertUnorderedList').click();
    await page.keyboard.type('item one');
    await page.keyboard.press('Control+Enter');

    await expect(card.locator('.project-comment-editor-wrap')).toHaveCount(0);
    const body = projectCard(page, 'Alpha task').locator('.project-comment-body').last();
    await expect(body.locator('b, strong')).toHaveText('Bold update');
    await expect(body.locator('ul li')).toHaveText('item one');
    const comment = (await storedProjects(page)).projects[0].tasks[0].comments[1];
    expect(comment.html).toMatch(/<(b|strong)>Bold update<\/(b|strong)>/);
    expect(comment.text).toBe('Bold update\nitem one');

    await cardButton(projectCard(page, 'Alpha task'), 'comments (2)').click();
    await expect(projectCard(page, 'Alpha task').locator('.project-comment-editor')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(projectCard(page, 'Alpha task').locator('.project-comment-editor-wrap')).toHaveCount(0);
  });

  test('a blank comment is not added', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'notes');
    const card = projectCard(page, 'Alpha note');
    await cardButton(card, 'add update').click();
    await card.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(card.locator('.project-comment-editor-wrap')).toBeVisible();
    expect((await storedProjects(page)).projects[0].notes[0].comments).toHaveLength(1);
  });

  test('edit a comment: starts with its text, bullets apply, save keeps it; cancel and Esc leave it alone', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'tasks');
    const row = () => projectCard(page, 'Alpha task').locator('.project-comment-row');
    await expect(row().locator('.project-comment-body br')).toHaveCount(1);
    await row().hover();
    await row().getByRole('button', { name: 'edit', exact: true }).click();
    const card = projectCard(page, 'Alpha task');
    const editor = card.locator('.project-comment-editor');
    await expect(editor).toBeFocused();
    await expect(editor).toContainText('line one');
    await expect(editor).toContainText('line two');

    await page.keyboard.press('Control+A');
    await formatBtn(card, 'insertUnorderedList').click();
    await expect(editor).toBeVisible();
    await card.getByRole('button', { name: 'save', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(row().locator('.project-comment-body ul li').first()).toContainText('line one');
    await expect(row().locator('.project-comment-body ul')).toContainText('line two');
    const saved = (await storedProjects(page)).projects[0].tasks[0].comments[0];
    expect(saved.html).toMatch(/<ul><li>line one/);
    expect(saved.text).toMatch(/^line one\s+line two$/);

    await row().locator('.project-comment-body').dblclick();
    await expect(editor).toBeFocused();
    await page.keyboard.type('zzz');
    await card.getByRole('button', { name: 'cancel', exact: true }).click();
    await expect(row().locator('.project-comment-body')).not.toContainText('zzz');

    await row().hover();
    await row().getByRole('button', { name: 'edit', exact: true }).click();
    await expect(editor).toBeFocused();
    await page.keyboard.type('yyy');
    await page.keyboard.press('Escape');
    await expect(row().locator('.project-comment-body')).not.toContainText('yyy');
    expect((await storedProjects(page)).projects[0].tasks[0].comments[0].html).toBe(saved.html);
  });

  test('comment formatting survives desk → project → desk', async ({ page }) => {
    await seedProjectSpace(page);
    const deskCard = page.locator('.item-card', { hasText: 'Desk task to send' });
    await deskCard.locator('.card-overflow-btn').click();
    await deskCard.locator('.card-overflow-menu button', { hasText: 'Send to project…' }).click();
    await page.locator('#send-modal .send-option', { hasText: 'Gamma Project' }).click();

    await openSeededProjectTab(page, 'Gamma Project', 'tasks');
    const body = projectCard(page, 'Desk task to send').locator('.project-comment-body');
    await expect(body.locator('b')).toHaveText('comment');

    await cardButton(projectCard(page, 'Desk task to send'), 'to desk').click();
    await page.locator('#send-modal .send-option', { hasText: 'Work desk' }).click();
    const work = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-work')!));
    const items = Object.values(work.days as Record<string, { items: { content: string; comments?: { content: string }[] }[] }>).flatMap(d => d.items);
    const back = items.find(i => i.content === 'Desk task to send')!;
    expect(back.comments![0].content).toBe('desk <b>comment</b>');
  });

  test('a comment edited by an older version shows its plain text, not stale formatting', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-projects', JSON.stringify({ deletedIds: {}, projects: [
        { id: 'p1', name: 'Old Client Project', createdAt: '2026-10-01T09:00:00', notes: [], tasks: [
          { id: 't1', type: 'task', content: 'Task', createdAt: '2026-10-03T09:00:00', comments: [
            { id: 'c1', text: 'edited on 1.19.0', html: '<b>original</b>', createdAt: '2026-10-03T10:00:00' },
            { id: 'c2', text: 'kept', html: '<i>kept</i>', createdAt: '2026-10-03T11:00:00' },
          ] },
        ] },
      ] }));
    });
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await openSeededProjectTab(page, 'Old Client Project', 'tasks');
    const bodies = projectCard(page, 'Task').locator('.project-comment-body');
    await expect(bodies.nth(0)).toHaveText('edited on 1.19.0');
    await expect(bodies.nth(0).locator('b')).toHaveCount(0);
    await expect(bodies.nth(1).locator('i')).toHaveText('kept');
  });
});

// ── Coverage gaps closed in 1.21.0 ───────────────────────────────────────
type SeedItem = Record<string, unknown> & { id: string; content: string };
async function seedToday(page: Page, work: SeedItem[], extra: Record<string, unknown> = {}) {
  await page.addInitScript(({ work, extra }) => {
    if (localStorage.getItem('gap-seeded')) return;
    localStorage.setItem('gap-seeded', '1');
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const at = `${today}T09:00:00.000Z`;
    const items = work.map((i) => ({ type: 'task', completed: false, shelved: false, boardColumn: 'new', comments: [], createdAt: at, ...i }));
    localStorage.setItem('work-desk-list-context', 'work');
    localStorage.setItem('work-desk-data-work', JSON.stringify({ deletedIds: {}, days: items.length ? { [today]: { date: today, items } } : {} }));
    localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    for (const [k, v] of Object.entries(extra)) {
      localStorage.setItem(k, (typeof v === 'string' ? v : JSON.stringify(v)).replace(/__TODAY__/g, today).replace(/__YESTERDAY__/g,
        (() => { const y = new Date(d); y.setDate(y.getDate() - 1); return `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`; })()));
    }
  }, { work, extra });
  await page.goto(DESK_URL);
  await dismissAuthModal(page);
}

const storedDesk = (page: Page, ctx: 'work' | 'personal' = 'work') =>
  page.evaluate((c) => JSON.parse(localStorage.getItem(`work-desk-data-${c}`) || '{}'), ctx);
const storedItems = async (page: Page, ctx: 'work' | 'personal' = 'work') =>
  Object.values<any>((await storedDesk(page, ctx)).days || {}).flatMap((d) => d.items);

async function openCardMenu(page: Page, text: string) {
  const card = page.locator('.item-card', { hasText: text });
  await card.locator('.card-overflow-btn').click();
  const menu = card.locator('.card-overflow-menu');
  await expect(menu).toBeVisible();
  return menu;
}

test.describe('Card ⋮ menu actions', { tag: ['@board'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('lists the right actions, closes on outside click, and only one menu is open at a time', async ({ page }) => {
    await seedToday(page, [{ id: 'm1', content: 'Menu task' }, { id: 'm2', content: 'Other task' }, { id: 'n1', type: 'note', content: 'Menu note' }]);
    const menu = await openCardMenu(page, 'Menu task');
    await expect(menu.locator('button')).toHaveText(['Start', 'Awaiting reply…', 'Shelve', 'Send to Personal', 'Send to project…', 'Convert to note', 'Delete']);
    const other = await openCardMenu(page, 'Other task');
    await expect(menu).toBeHidden();
    await page.locator('#add-form').click({ position: { x: 5, y: 5 } });
    await expect(other).toBeHidden();
    const noteMenu = await openCardMenu(page, 'Menu note');
    await expect(noteMenu.locator('button')).toHaveText(['Send to Personal', 'Send to project…', 'Convert to task', 'Delete']);
  });

  test('Start moves a new task to Active and leaves the menu', async ({ page }) => {
    await seedToday(page, [{ id: 'm1', content: 'Menu task' }]);
    await (await openCardMenu(page, 'Menu task')).locator('button', { hasText: 'Start' }).click();
    await expect(page.locator('.board-column.active .item-card', { hasText: 'Menu task' })).toBeVisible();
    const menu = await openCardMenu(page, 'Menu task');
    await expect(menu.locator('button', { hasText: 'Start' })).toHaveCount(0);
    expect((await storedItems(page))[0].boardColumn).toBe('active');
  });

  test('Shelve moves a task to Shelved and Unshelve brings it back to Active', async ({ page }) => {
    await seedToday(page, [{ id: 'm1', content: 'Menu task' }]);
    await (await openCardMenu(page, 'Menu task')).locator('button', { hasText: 'Shelve' }).click();
    await expect(page.locator('#toast')).toContainText('Task shelved');
    await expect(page.locator('.board-column.done .shelved-card', { hasText: 'Menu task' })).toBeVisible();
    await expect(page.locator('.board-column.done .shelved-sub')).toHaveText('Shelved (1)');
    expect((await storedItems(page))[0].shelved).toBe(true);

    const menu = await openCardMenu(page, 'Menu task');
    await expect(menu.locator('button', { hasText: 'Start' })).toHaveCount(0);
    await menu.locator('button', { hasText: 'Unshelve' }).click();
    await expect(page.locator('#toast')).toContainText('Task moved to Active');
    await expect(page.locator('.board-column.active .item-card', { hasText: 'Menu task' })).toBeVisible();
    expect((await storedItems(page))[0]).toMatchObject({ shelved: false, boardColumn: 'active' });
  });

  test('completed tasks offer no Shelve', async ({ page }) => {
    await seedToday(page, [{ id: 'm1', content: 'Done task', completed: true }]);
    const menu = await openCardMenu(page, 'Done task');
    await expect(menu.locator('button')).toHaveText(['Send to Personal', 'Send to project…', 'Convert to note', 'Delete']);
  });

  test('Send to Personal moves the card to the other desk and back, dropping carried-from', async ({ page }) => {
    await seedToday(page, [{ id: 'm1', content: 'Menu task', carriedFrom: '2026-01-01', tags: ['ace'] }]);
    await (await openCardMenu(page, 'Menu task')).locator('button', { hasText: 'Send to Personal' }).click();
    await expect(page.locator('#toast')).toContainText('Sent to Personal list');
    await expect(page.locator('.item-card', { hasText: 'Menu task' })).toHaveCount(0);
    expect(await storedItems(page)).toHaveLength(0);
    const sent = (await storedItems(page, 'personal'))[0];
    expect(sent).toMatchObject({ id: 'm1', tags: ['ace'] });
    expect(sent.carriedFrom).toBeUndefined();

    await page.locator('#tab-personal').click();
    const menu = await openCardMenu(page, 'Menu task');
    await menu.locator('button', { hasText: 'Send to Work' }).click();
    await expect(page.locator('#toast')).toContainText('Sent to Work list');
    await page.locator('#tab-work').click();
    await expect(page.locator('.item-card', { hasText: 'Menu task' })).toBeVisible();
    expect(await storedItems(page, 'personal')).toHaveLength(0);
  });

  test('Convert to note drops task-only fields; Convert to task puts it back in New', async ({ page }) => {
    await seedToday(page, [{ id: 'm1', content: 'Menu task', boardColumn: 'active', comments: [{ id: 'c1', content: 'hi', createdAt: '2026-10-01T09:00:00Z' }] }]);
    await (await openCardMenu(page, 'Menu task')).locator('button', { hasText: 'Convert to note' }).click();
    await expect(page.locator('#toast')).toContainText('Task converted to note');
    await expect(page.locator('.item-card.note-card', { hasText: 'Menu task' })).toBeVisible();
    const note = (await storedItems(page))[0];
    expect(note.type).toBe('note');
    expect(note.boardColumn).toBeUndefined();
    expect(note.comments).toBeUndefined();

    await (await openCardMenu(page, 'Menu task')).locator('button', { hasText: 'Convert to task' }).click();
    await expect(page.locator('#toast')).toContainText('Note converted to task');
    await expect(page.locator('.board-column.new .item-card', { hasText: 'Menu task' })).toBeVisible();
    expect((await storedItems(page))[0]).toMatchObject({ type: 'task', boardColumn: 'new', completed: false, shelved: false });
  });

  test('deleting a task from a recurring template warns and it does not come back after reload', async ({ page }) => {
    await seedToday(page, [{ id: 'r1', content: 'Daily standup notes', recurringTemplateId: 't1', comments: [{ id: 'c1', content: 'x', createdAt: '2026-10-01T09:00:00Z' }] }], {
      'work-desk-confirm-delete': 'true',
      'work-desk-recurring-work': { deletedIds: {}, templates: [
        { id: 't1', content: 'Daily standup notes', rule: 'daily', createdAt: '2026-01-01T09:00:00Z', lastInjectedDate: '__YESTERDAY__' },
      ] },
    });
    await (await openCardMenu(page, 'Daily standup notes')).locator('button', { hasText: 'Delete' }).click();
    await expect(page.locator('#app-dialog-ok')).toHaveText('Delete');
    await expect(page.locator('#app-dialog-ok')).toHaveClass(/danger/);
    expect(await answerAppDialog(page, { accept: false })).toBe('Delete this task? It has 1 comment. It came from a recurring template.');
    await expect(page.locator('.item-card', { hasText: 'Daily standup notes' })).toHaveCount(1);

    await (await openCardMenu(page, 'Daily standup notes')).locator('button', { hasText: 'Delete' }).click();
    await answerAppDialog(page);
    await expect(page.locator('.item-card', { hasText: 'Daily standup notes' })).toHaveCount(0);
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('#add-form')).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Daily standup notes' })).toHaveCount(0);
  });
});

test.describe('Backup export and import', { tag: ['@sync'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  async function pickImport(page: Page, opt: 'desk' | 'all', file: { name: string; body: unknown }) {
    await openAccountMenu(page);
    await page.locator('#import-btn').click();
    await expect(page.locator('#import-menu')).toBeVisible();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator(`#import-${opt}-opt`).click()]);
    const body = typeof file.body === 'string' ? file.body : JSON.stringify(file.body);
    await chooser.setFiles({ name: file.name, mimeType: 'application/json', buffer: Buffer.from(body) });
  }

  test('Export All downloads every desk, and Import All → Replace restores it', async ({ page }) => {
    await seedToday(page, [{ id: 'w1', content: 'Work backup task' }], {
      'work-desk-data-personal': { deletedIds: {}, days: { __TODAY__: { date: '__TODAY__', items: [
        { id: 'h1', type: 'task', content: 'Home backup task', completed: false, boardColumn: 'new', createdAt: '2026-10-01T09:00:00Z', comments: [] },
      ] } } },
      'work-desk-projects': { deletedIds: {}, projects: [{ id: 'p1', name: 'Backup Project', createdAt: '2026-10-01T09:00:00Z', notes: [], tasks: [] }] },
    });
    await openAccountMenu(page);
    await page.locator('#export-btn').click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-all-opt').click()]);
    expect(download.suggestedFilename()).toMatch(/^work-desk-backup-all-\d{4}-\d{2}-\d{2}\.json$/);
    await expect(page.locator('#toast')).toContainText('Exported all — Work: 1 items, Personal: 1 items, 1 project');
    const { readFileSync } = await import('node:fs');
    const backup = JSON.parse(readFileSync((await download.path())!, 'utf8'));
    expect(backup).toMatchObject({ type: 'all', app: 'work-desk' });
    expect(JSON.stringify(backup.work.days)).toContain('Work backup task');
    expect(JSON.stringify(backup.personal.days)).toContain('Home backup task');
    expect(backup.projects.map((p: { name: string }) => p.name)).toEqual(['Backup Project']);

    await page.keyboard.press('Escape');
    await addTask(page, 'Added after backup');
    await pickImport(page, 'all', { name: 'work-desk-backup-all.json', body: backup });
    await expect(page.locator('#import-modal')).toBeVisible();
    await expect(page.locator('#import-modal-text')).toHaveText(
      'Import All backup: Work (1 items, 1 days), Personal (1 items, 1 days), 1 project. Merge adds new items alongside yours. Replace overwrites all desks.');
    await page.locator('#import-replace').click();
    expect(await answerAppDialog(page)).toContain('replace ALL your Work, Personal, and Projects data');
    await expect(page.locator('#import-modal')).toBeHidden();
    await expect(page.locator('#toast')).toContainText('Replaced all desks from backup');
    await expect(page.locator('.item-card', { hasText: 'Work backup task' })).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Added after backup' })).toHaveCount(0);
    await page.locator('#tab-personal').click();
    await expect(page.locator('.item-card', { hasText: 'Home backup task' })).toBeVisible();
  });

  test('Import All → Merge keeps both sides, the more finished copy, all comments, and respects deletions', async ({ page }) => {
    const recent = new Date(Date.now() - 86400000).toISOString();
    await seedToday(page, [
      { id: 'w1', content: 'Shared task', comments: [{ id: 'c-local', content: 'local note', createdAt: recent }] },
      { id: 'w3', content: 'Only on this device' },
    ], {
      'work-desk-data-work': { deletedIds: { w4: recent }, days: { __TODAY__: { date: '__TODAY__', items: [
        { id: 'w1', type: 'task', content: 'Shared task', completed: false, boardColumn: 'new', createdAt: recent, comments: [{ id: 'c-local', content: 'local note', createdAt: recent }] },
        { id: 'w3', type: 'task', content: 'Only on this device', completed: false, boardColumn: 'new', createdAt: recent, comments: [] },
      ] } } },
      'work-desk-projects': { deletedIds: {}, projects: [{ id: 'p1', name: 'Local Project', createdAt: recent, notes: [], tasks: [] }] },
    });
    const today = await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('work-desk-data-work')!).days)[0]);
    const backup = {
      version: 1, type: 'all', app: 'work-desk',
      work: { deletedIds: {}, days: { [today]: { date: today, items: [
        { id: 'w1', type: 'task', content: 'Shared task', completed: true, createdAt: recent, comments: [{ id: 'c-backup', content: 'backup note', createdAt: recent }] },
        { id: 'w2', type: 'task', content: 'Only in the backup', completed: false, createdAt: recent, comments: [] },
        { id: 'w4', type: 'task', content: 'Deleted here already', completed: false, createdAt: recent, comments: [] },
      ] } } },
      personal: { deletedIds: {}, days: {} },
      projects: [{ id: 'p1', name: 'Local Project', notes: [], tasks: [] }, { id: 'p2', name: 'Backup Project', notes: [], tasks: [] }],
    };
    await pickImport(page, 'all', { name: 'backup-all.json', body: backup });
    await page.locator('#import-merge').click();
    await expect(page.locator('#toast')).toContainText('Merged backup into all desks');

    await expect(page.locator('.board-column.done .item-card', { hasText: 'Shared task' })).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Only in the backup' })).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Only on this device' })).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Deleted here already' })).toHaveCount(0);
    const shared = (await storedItems(page)).find((i) => i.id === 'w1');
    expect(shared.comments.map((c: { id: string }) => c.id).sort()).toEqual(['c-backup', 'c-local']);
    const projects = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-projects')!).projects.map((p: { name: string }) => p.name));
    expect(projects.sort()).toEqual(['Backup Project', 'Local Project']);
  });

  test('Import Desk → Merge adds to the current desk; a different desk\'s file asks first', async ({ page }) => {
    await seedToday(page, [{ id: 'w1', content: 'Existing task' }]);
    const today = await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('work-desk-data-work')!).days)[0]);
    const deskFile = (context: string) => ({ version: 1, app: 'work-desk', context, deletedIds: {}, days: { [today]: { date: today, items: [
      { id: 'i1', type: 'task', content: 'Imported desk task', completed: false, createdAt: '2026-10-01T09:00:00Z', comments: [] },
      { id: 'bad', type: 'mystery', content: 'Skipped item' },
    ] } } });

    await pickImport(page, 'desk', { name: 'personal.json', body: deskFile('personal') });
    expect(await answerAppDialog(page, { accept: false })).toContain('This backup is from your Personal desk, but you\'re on the Work tab');
    await expect(page.locator('#import-modal')).toBeHidden();

    await pickImport(page, 'desk', { name: 'work.json', body: deskFile('work') });
    await expect(page.locator('#import-modal-text')).toContainText('1 items');
    await page.locator('#import-merge').click();
    await expect(page.locator('#toast')).toContainText('Merged backup — now 2 items across 1 days');
    await expect(page.locator('.item-card', { hasText: 'Imported desk task' })).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Existing task' })).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Skipped item' })).toHaveCount(0);
  });

  test('the wrong kind of file, or a broken one, is refused with a clear message', async ({ page }) => {
    await seedToday(page, [{ id: 'w1', content: 'Existing task' }]);
    await pickImport(page, 'all', { name: 'desk.json', body: { context: 'work', days: {} } });
    await expect(page.locator('#toast')).toContainText('This is not an Export All backup — use Import Desk for single-desk files');
    await pickImport(page, 'desk', { name: 'all.json', body: { type: 'all', work: {}, personal: {} } });
    await expect(page.locator('#toast')).toContainText('This is an Export All backup — use Import All instead');
    await pickImport(page, 'desk', { name: 'empty.json', body: { context: 'work', days: { '2026-10-01': { items: [] } } } });
    await expect(page.locator('#toast')).toContainText('Invalid backup file');
    await pickImport(page, 'all', { name: 'broken.json', body: '{ not json' });
    await expect(page.locator('#toast')).toContainText('Could not read backup file');
    await expect(page.locator('#import-modal')).toBeHidden();
    await expect(page.locator('.item-card', { hasText: 'Existing task' })).toBeVisible();
  });

  // Weekly on a day three days off, so nothing lands on today's board unless a test wants it to
  const notToday = (new Date().getDay() + 3) % 7;
  const tpl = (id: string, content: string, extra: Record<string, unknown> = {}) =>
    ({ id, content, rule: 'weekly', days: [notToday], createdAt: '2026-10-01T09:00:00.000Z', lastInjectedDate: null, ...extra });
  const storedRecurring = (page: Page, ctx: 'work' | 'personal' = 'work') =>
    page.evaluate((c) => JSON.parse(localStorage.getItem(`work-desk-recurring-${c}`) || '{"templates":[],"deletedIds":{}}'), ctx);

  test('1.31.2: Export Desk and Export All include recurring tasks, and Import Desk → Replace brings them back', async ({ page }) => {
    const recent = new Date(Date.now() - 86400000).toISOString();
    await seedToday(page, [{ id: 'w1', content: 'Work backup task' }], {
      'work-desk-recurring-work': { templates: [tpl('t1', 'Update the ACE Dashboard', { tags: ['ace'] }), tpl('t2', 'Pull the latest repos', { rule: 'biweekly', startDate: '2027-01-07' })], deletedIds: { gone: recent } },
      'work-desk-recurring-personal': { templates: [tpl('t3', 'Water the plants')], deletedIds: {} },
    });

    await openAccountMenu(page);
    await page.locator('#export-btn').click();
    const [deskDl] = await Promise.all([page.waitForEvent('download'), page.locator('#export-desk-opt').click()]);
    await expect(page.locator('#toast')).toContainText('Exported work list — 1 items from 1 days, 2 recurring tasks');
    const { readFileSync } = await import('node:fs');
    const deskFile = JSON.parse(readFileSync((await deskDl.path())!, 'utf8'));
    expect(deskFile.recurring.templates.map((t: { id: string }) => t.id)).toEqual(['t1', 't2']);
    expect(deskFile.recurring.templates[1]).toMatchObject({ rule: 'biweekly', startDate: '2027-01-07' });
    expect(deskFile.recurring.deletedIds).toEqual({ gone: recent });

    await openAccountMenu(page);
    await page.locator('#export-btn').click();
    const [allDl] = await Promise.all([page.waitForEvent('download'), page.locator('#export-all-opt').click()]);
    await expect(page.locator('#toast')).toContainText('Work: 1 items, 2 recurring tasks, Personal: 0 items, 1 recurring task,');
    const allFile = JSON.parse(readFileSync((await allDl.path())!, 'utf8'));
    expect(allFile.work.recurring.templates).toHaveLength(2);
    expect(allFile.personal.recurring.templates.map((t: { content: string }) => t.content)).toEqual(['Water the plants']);

    // Lose them, then restore from the desk file
    await page.evaluate(() => localStorage.setItem('work-desk-recurring-work', JSON.stringify({ templates: [{ id: 'x1', content: 'Added after backup', rule: 'weekly', days: [0], createdAt: '2026-10-01T09:00:00.000Z' }], deletedIds: {} })));
    await pickImport(page, 'desk', { name: 'work.json', body: deskFile });
    await expect(page.locator('#import-modal-text')).toContainText('This backup has 1 items across 1 days and 2 recurring tasks.');
    await page.locator('#import-replace').click();
    await answerAppDialog(page);
    await expect(page.locator('#import-modal')).toBeHidden();
    const restored = await storedRecurring(page);
    expect(restored.templates.map((t: { id: string }) => t.id)).toEqual(['t1', 't2']);
    expect(restored.templates[0].tags).toEqual(['ace']);
    expect(restored.deletedIds).toEqual({ gone: recent });

    await page.locator('#recurring-btn').click();
    await expect(page.locator('#recurring-modal')).not.toHaveClass(/hidden/);
    await expect(page.locator('.recurring-template-item', { hasText: 'Pull the latest repos' })).toContainText('Every other Thu');
    await expect(page.locator('.recurring-template-item', { hasText: 'Added after backup' })).toHaveCount(0);
  });

  test('1.31.2: Merge keeps your version, adds new ones (today\'s lands on the board), respects deletions; older backups leave recurring alone', async ({ page }) => {
    const recent = new Date(Date.now() - 86400000).toISOString();
    await seedToday(page, [{ id: 'w1', content: 'Existing task' }], {
      'work-desk-recurring-work': { templates: [tpl('t1', 'Local version')], deletedIds: { t9: recent } },
      'work-desk-recurring-personal': { templates: [tpl('p1', 'Home local')], deletedIds: {} },
    });
    const today = await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('work-desk-data-work')!).days)[0]);
    const deskFile = { version: 1, app: 'work-desk', context: 'work', deletedIds: {}, days: { [today]: { date: today, items: [] } },
      recurring: { deletedIds: {}, templates: [
        tpl('t1', 'Backup version'),
        tpl('t2', 'Backup daily', { rule: 'daily', days: undefined }),
        tpl('t9', 'Deleted here already'),
        { id: 'broken', content: 'No rule' },
      ] } };
    await pickImport(page, 'desk', { name: 'work.json', body: deskFile });
    await expect(page.locator('#import-modal-text')).toContainText('and 3 recurring tasks.');
    await page.locator('#import-merge').click();
    await expect(page.locator('#import-modal')).toBeHidden();
    const merged = await storedRecurring(page);
    expect(merged.templates.map((t: { id: string; content: string }) => [t.id, t.content])).toEqual([['t1', 'Local version'], ['t2', 'Backup daily']]);
    expect(merged.deletedIds).toEqual({ t9: recent });
    await expect(page.locator('.board-column.new .item-card', { hasText: 'Backup daily' })).toHaveCount(1);

    // An older desk backup with no recurring field leaves them as they are, even on Replace
    await pickImport(page, 'desk', { name: 'old.json', body: { version: 1, app: 'work-desk', context: 'work', deletedIds: {}, days: { [today]: { date: today, items: [
      { id: 'o1', type: 'task', content: 'Old backup task', completed: false, createdAt: recent, comments: [] },
    ] } } } });
    await expect(page.locator('#import-modal-text')).not.toContainText('recurring');
    await page.locator('#import-replace').click();
    await answerAppDialog(page);
    await expect(page.locator('.item-card', { hasText: 'Old backup task' })).toBeVisible();
    expect((await storedRecurring(page)).templates.map((t: { id: string }) => t.id)).toEqual(['t1', 't2']);

    // Import All → Merge restores the Personal desk's recurring tasks too
    await pickImport(page, 'all', { name: 'all.json', body: { version: 1, type: 'all', app: 'work-desk',
      work: { deletedIds: {}, days: {} },
      personal: { deletedIds: {}, days: {}, recurring: { deletedIds: {}, templates: [tpl('p2', 'Home from backup')] } },
      projects: [] } });
    await expect(page.locator('#import-modal-text')).toContainText('Personal (0 items, 0 days, 1 recurring task)');
    await page.locator('#import-merge').click();
    await expect(page.locator('#toast')).toContainText('Merged backup into all desks');
    expect((await storedRecurring(page, 'personal')).templates.map((t: { id: string }) => t.id)).toEqual(['p1', 'p2']);
    expect((await storedRecurring(page)).templates.map((t: { id: string }) => t.id)).toEqual(['t1', 't2']);
  });
});

test.describe('Insights chart types', { tag: ['@insights'] }, () => {
  test('Bar, Line, Stacked, and Pie each draw their chart; Pie shows a tooltip on hover', async ({ page }) => {
    const items: SeedItem[] = [];
    for (let i = 0; i < 4; i++) items.push({ id: `c${i}`, content: `Done ${i}`, completed: true, boardColumn: 'active' });
    items.push({ id: 's1', content: 'Shelved one', shelved: true }, { id: 'o1', content: 'Open one' });
    await seedToday(page, items);
    await page.locator('#tab-insights').click();
    const view = page.locator('#insights-view');
    const btn = (name: string) => view.locator('.chart-type-btn', { hasText: name });
    await expect(btn('Bar')).toHaveClass(/active/);
    await expect(view.locator('.insight-bars')).toBeVisible();

    for (const [name, wrap] of [['Line', '.line-chart-wrap'], ['Stacked', '.stacked-chart-wrap'], ['Pie', '.pie-chart-wrap']] as const) {
      await btn(name).click();
      await expect(btn(name)).toHaveClass(/active/);
      await expect(view.locator('.chart-type-btn.active')).toHaveCount(1);
      const canvas = view.locator(`${wrap} canvas`);
      await expect(canvas).toBeVisible();
      expect((await canvas.boundingBox())!.width).toBeGreaterThan(100);
    }

    const pie = (await view.locator('.pie-chart-canvas').boundingBox())!;
    // The first slice (Completed, 4 of 6) starts at 12 o'clock and runs clockwise
    await page.mouse.move(pie.x + pie.width * 0.62, pie.y + pie.height * 0.3);
    const tip = page.locator('.pie-chart-tooltip').last();
    await expect(tip).toHaveCSS('opacity', '1');
    await expect(tip).toContainText('Completed');
    await page.mouse.move(pie.x - 20, pie.y - 20);
    await expect(tip).toHaveCSS('opacity', '0');

    await btn('Bar').click();
    await expect(view.locator('.insight-bars')).toBeVisible();
  });
});

test.describe('Daily breakdown trimming 1.22.1', { tag: ['@insights', '@options'] }, () => {
  // Today is Wed Oct 14, 2026. Weekends so far: Sat 3, Sun 4, Sat 10, Sun 11 (busy on Work)
  async function openMonth(page: Page, quiet: 'off' | 'work' | 'both', viewport = { width: 1280, height: 900 }) {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date('2026-10-14T10:00:00'));
    await page.addInitScript((q) => {
      if (localStorage.getItem('trim-seeded')) return;
      localStorage.setItem('trim-seeded', '1');
      const done = (id: string, day: string) => ({
        id, type: 'task', content: `Done ${id}`, completed: true, shelved: false,
        boardColumn: 'active', comments: [], createdAt: `${day}T09:00:00`,
      });
      const days = (list: string[], prefix: string) =>
        Object.fromEntries(list.map((d, i) => [d, { date: d, items: [done(`${prefix}${i}`, d)] }]));
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({
        days: days(['2026-09-15', '2026-10-01', '2026-10-05', '2026-10-07', '2026-10-11', '2026-10-14'], 'w'), deletedIds: {},
      }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: days(['2026-10-02'], 'p'), deletedIds: {} }));
      localStorage.setItem('work-desk-insights-period', 'month');
      localStorage.setItem('work-desk-insights-anchor', '2026-10-14');
      localStorage.setItem('work-desk-quiet-weekends', q);
    }, quiet);
    await page.goto('/work-desk.html');
    await dismissAuthModal(page);
    await page.locator('#tab-insights').click();
    await expect(page.locator('#insights-view .insight-bars')).toBeVisible();
  }
  const view = (page: Page) => page.locator('#insights-view');
  const rows = (page: Page) => view(page).locator('.insight-bar-label');
  const note = (page: Page) => view(page).locator('.insight-hidden-note');
  const chartBtn = (page: Page, name: string) => view(page).locator('.chart-type-btn', { hasText: name });

  test('Quieter weekends off: the month stops at today and keeps every weekend, with no note', async ({ page }) => {
    await openMonth(page, 'off');
    await expect(rows(page)).toHaveCount(14);
    await expect(rows(page).first()).toHaveText('1 – Thu');
    await expect(rows(page).last()).toHaveText('14 – Wed');
    await expect(note(page)).toHaveCount(0);
  });

  test('Work only: empty weekends drop out on Work with a note on Bar, Line, and Stacked but not Pie; Personal keeps them', async ({ page }) => {
    await openMonth(page, 'work');
    await expect(rows(page)).toHaveCount(11);
    await expect(rows(page).filter({ hasText: /^(3|4|10) – / })).toHaveCount(0);
    await expect(rows(page).filter({ hasText: '11 – Sun' })).toHaveCount(1);
    await expect(note(page)).toHaveText('3 empty weekend days hidden · Quieter weekends is on for Work · Change');

    for (const [name, wrap] of [['Line', '.line-chart-wrap'], ['Stacked', '.stacked-chart-wrap']] as const) {
      await chartBtn(page, name).click();
      await expect(view(page).locator(`${wrap} canvas`)).toBeVisible();
      await expect(note(page)).toContainText('3 empty weekend days hidden');
    }
    await chartBtn(page, 'Pie').click();
    await expect(view(page).locator('.pie-chart-wrap canvas')).toBeVisible();
    await expect(note(page)).toHaveCount(0);
    await chartBtn(page, 'Bar').click();
    await expect(note(page)).toBeVisible();

    await page.locator('#tab-personal').click();
    await expect(rows(page)).toHaveCount(14);
    await expect(note(page)).toHaveCount(0);
  });

  test('a past month is not cut short, and Week view is never trimmed', async ({ page }) => {
    await openMonth(page, 'work');
    await view(page).getByRole('button', { name: 'Previous period' }).click();
    await expect(view(page).locator('.insights-subtitle')).toContainText('September 2026');
    await expect(rows(page)).toHaveCount(22);
    await expect(rows(page).last()).toHaveText('30 – Wed');
    await expect(note(page)).toHaveText('8 empty weekend days hidden · Quieter weekends is on for Work · Change');

    await view(page).locator('.period-tab', { hasText: 'Week' }).click();
    await expect(rows(page)).toHaveCount(7);
    await expect(note(page)).toHaveCount(0);
  });

  test('Change opens Options at Quieter weekends; switching it updates the chart while Options stays open', async ({ page }) => {
    await openMonth(page, 'work');
    await note(page).locator('.insight-hidden-change').click();
    const popout = page.locator('#density-popout');
    await expect(popout).toBeVisible();
    await expect(popout.locator('.options-nav-btn[data-options-tab="behavior"]')).toHaveClass(/active/);
    await expect(popout.locator('[data-options-section="general"]')).toBeVisible();
    const select = page.locator('#quiet-weekends-select');
    await expect(select).toBeFocused();
    await expect(select).toBeInViewport();
    const hint = popout.locator('label[for="quiet-weekends-select"] .customize-toggle-sub');
    await expect(hint).toHaveText('On the calendar and in Insights');
    expect(await hint.evaluate((el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))).toBeLessThan(1.5);

    await select.selectOption('off');
    await expect(popout).toBeVisible();
    await expect(note(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(14);

    await select.selectOption('both');
    await expect(popout).toBeVisible();
    await expect(note(page)).toHaveText('3 empty weekend days hidden · Quieter weekends is on for both desks · Change');

    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(popout).toBeHidden();
    await page.locator('#tab-personal').click();
    await expect(rows(page)).toHaveCount(10);
    await expect(note(page)).toHaveText('4 empty weekend days hidden · Quieter weekends is on for both desks · Change');
  });

  test('phone: Change opens the Options sheet at the setting', async ({ page }) => {
    await openMonth(page, 'work', { width: 390, height: 844 });
    await note(page).locator('.insight-hidden-change').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('#quiet-weekends-select')).toBeFocused();
    await expect(page.locator('#quiet-weekends-select')).toBeInViewport();
  });
});

test.describe('Insights two columns on wide screens 1.22.1', { tag: ['@insights', '@phone'] }, () => {
  const CARDS = ['productivity-metrics-card', 'workload-card', 'planning-card', 'comparison-card', 'streak-card', 'chart-card', 'carryover-card', 'tags-card', 'lingering-card', 'shelved-card'];
  async function openInsights(page: Page, viewport: { width: number; height: number }, touch = false) {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date('2026-10-27T10:00:00'));
    await page.addInitScript(() => {
      if (localStorage.getItem('cols-seeded')) return;
      localStorage.setItem('cols-seeded', '1');
      const days: Record<string, object> = {};
      let n = 0;
      for (let d = 1; d <= 27; d++) {
        const key = `2026-10-${String(d).padStart(2, '0')}`;
        const items = [];
        for (let i = 0; i < 4; i++) {
          n++;
          items.push({
            id: `t${n}`, type: 'task', content: `Task ${n}`, completed: n % 9 !== 0 && !(d < 20 && n % 31 === 0),
            shelved: n % 9 === 0, boardColumn: 'active', comments: [], tags: n % 3 ? ['ace'] : [],
            createdAt: `${key}T09:00:00`, ...(n % 13 === 0 ? { carriedFrom: '2026-10-01' } : {}),
          });
        }
        days[key] = { date: key, items };
      }
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-insights-period', 'month');
      localStorage.setItem('work-desk-insights-anchor', '2026-10-27');
    });
    await page.goto('/work-desk.html');
    await dismissAuthModal(page);
    if (touch && viewport.width <= 768) await page.locator('#tab-insights').evaluate((el: HTMLElement) => el.click());
    else await page.locator('#tab-insights').click();
    await expect(page.locator('.insights-panel .shelved-card')).toBeVisible();
  }
  const boxes = (page: Page) => page.evaluate((cards) => cards.map((c) => {
    const b = document.querySelector(`.insights-panel .${c}`)!.getBoundingClientRect();
    return { c, x: Math.round(b.left), y: Math.round(b.top), bottom: Math.round(b.bottom), w: Math.round(b.width) };
  }), CARDS);
  const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

  // Both columns: every card at one of two x positions, stacked without gaps, and the columns end close together
  async function expectBalanced(page: Page) {
    const cols = await page.evaluate(() => [...document.querySelectorAll('.insights-col')].map((col) => {
      const cards = [...col.children].map((c) => c.getBoundingClientRect());
      return { h: col.getBoundingClientRect().height, tallest: Math.max(...cards.map((r) => r.height)), gaps: cards.slice(1).map((r, i) => r.top - cards[i].bottom), xs: [...new Set(cards.map((r) => Math.round(r.left)))] };
    }));
    expect(cols).toHaveLength(2);
    for (const col of cols) {
      expect(col.xs).toHaveLength(1);
      for (const gap of col.gaps) expect(gap).toBeLessThan(40);
    }
    expect(cols[1].xs[0]).toBeGreaterThan(cols[0].xs[0]);
    expect(Math.abs(cols[0].h - cols[1].h)).toBeLessThanOrEqual(Math.max(cols[0].tallest, cols[1].tallest));
  }

  test('1920px: tiles across the top, Streak and the breakdown as half-width cards, balanced columns, Day-by-day full width', async ({ page }) => {
    await openInsights(page, { width: 1920, height: 1080 });
    const [summary, workload, planning, comparison, streak, chart] = await boxes(page);
    const tiles = (await page.locator('.insights-panel .stat-grid').boundingBox())!;
    const checkins = (await page.locator('.insights-panel > .checkins-card').boundingBox())!;
    expect(tiles.y + tiles.height).toBeLessThan(checkins.y);
    expect(checkins.y + checkins.height).toBeLessThan(summary.y);
    expect(checkins.width).toBeGreaterThan(summary.w * 2);
    expect(summary.y).toBe(workload.y);
    expect(workload.x).toBeGreaterThan(summary.x + summary.w);
    expect(summary.w).toBeGreaterThan(700);
    for (const card of [planning, comparison, streak, chart]) expect(card.w).toBe(summary.w);
    await expectBalanced(page);
    const table = (await page.locator('.insights-panel > .insight-section', { hasText: 'Day-by-day detail' }).boundingBox())!;
    const colsBox = (await page.locator('.insights-cols').boundingBox())!;
    expect(table.y).toBeGreaterThan(colsBox.y + colsBox.height);
    expect(table.width).toBeGreaterThan(summary.w * 2);
    expect(await noSideScroll(page)).toBe(true);
  });

  test('1920px: switching chart type and period re-renders into balanced columns with the breakdown still a card', async ({ page }) => {
    await openInsights(page, { width: 1920, height: 1080 });
    for (const type of ['Line', 'Stacked', 'Pie', 'Bar']) {
      await page.locator('.chart-card .chart-type-btn', { hasText: type }).click();
      await expect(page.locator('.chart-card .chart-type-btn.active')).toHaveText(type);
      await expect(page.locator('.insights-col > .chart-card')).toHaveCount(1);
      await expectBalanced(page);
    }
    for (const [period, title] of [['Week', 'Weekly breakdown'], ['Year', 'Monthly breakdown'], ['Month', 'Daily breakdown']]) {
      await page.locator('.period-tab', { hasText: period }).click();
      await expect(page.locator('.insights-col > .chart-card .insight-section-title')).toHaveText(title);
      await expect(page.locator('.insights-col > .streak-card')).toHaveCount(1);
      const tiles = (await page.locator('.insights-panel .stat-grid').boundingBox())!;
      const summary = (await page.locator('.insights-panel .productivity-metrics-card').boundingBox())!;
      expect(tiles.y + tiles.height).toBeLessThan(summary.y);
      await expectBalanced(page);
    }
  });

  test('one column below the breakpoint, in the classic order, and resizing switches live', async ({ page }) => {
    await openInsights(page, { width: 1440, height: 900 });
    let b = await boxes(page);
    expect(new Set(b.map((x) => x.x)).size).toBe(1);
    expect(b.map((x) => x.c)).toEqual([...b].sort((p, q) => p.y - q.y).map((x) => x.c));

    await page.setViewportSize({ width: 1920, height: 1080 });
    await expect.poll(async () => new Set((await boxes(page)).map((x) => x.x)).size).toBe(2);
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect.poll(async () => new Set((await boxes(page)).map((x) => x.x)).size).toBe(1);
  });

  for (const [label, viewport] of [['phone 390', { width: 390, height: 844 }], ['tablet portrait 820', { width: 820, height: 1180 }], ['tablet landscape 1366', { width: 1366, height: 1024 }]] as const) {
    test(`${label}: a single full-width column, nothing squeezed side by side`, async ({ page }) => {
      await openInsights(page, viewport, true);
      const b = await boxes(page);
      expect(new Set(b.map((x) => x.x)).size).toBe(1);
      const panel = (await page.locator('.insights-panel').boundingBox())!;
      for (const card of b) expect(card.w).toBe(Math.round(panel.width));
      const tiles = (await page.locator('.insights-panel .stat-grid').boundingBox())!;
      expect(tiles.y + tiles.height).toBeLessThan(b[0].y);
      expect(b.map((x) => x.c)).toEqual(CARDS);
      expect(b.map((x) => x.c)).toEqual([...b].sort((p, q) => p.y - q.y).map((x) => x.c));
      expect(await noSideScroll(page)).toBe(true);
    });
  }
});

test.describe('Phone Insights spacing 1.23.1', { tag: ['@insights', '@phone'] }, () => {
  test.use({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });

  async function openYear(page: Page) {
    await page.clock.setFixedTime(new Date('2026-10-27T10:00:00'));
    await page.addInitScript(() => {
      const days: Record<string, object> = {};
      let n = 0;
      for (let m = 1; m <= 10; m++) for (const d of m === 10 ? [5, 12, 19, 26] : [5, 12, 19]) {
        const key = `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        n++;
        days[key] = { date: key, items: [{ id: `y${n}`, type: 'task', content: `Task ${n}`, completed: true, boardColumn: 'completed', comments: [], createdAt: `${key}T09:00:00`, ...(n % 4 === 0 ? { carriedFrom: '2026-01-01' } : {}) }] };
      }
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-font-family', 'jetbrains');
      localStorage.setItem('work-desk-insights-period', 'month');
      localStorage.setItem('work-desk-insights-anchor', '2026-10-27');
    });
    await page.goto('/work-desk.html');
    await dismissAuthModal(page);
    await page.locator('#tab-insights').evaluate((el: HTMLElement) => el.click());
    await page.locator('.period-tab', { hasText: 'Year' }).click();
    await expect(page.locator('.comparison-title')).toHaveText('Year-over-Year');
  }
  const outside = (page: Page, card: string) => page.locator(card).evaluate((c) => {
    const box = c.getBoundingClientRect();
    return [...c.querySelectorAll('*')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && (r.left < box.left - 0.5 || r.right > box.right + 0.5);
    }).map((el) => el.textContent!.trim().slice(0, 20));
  });

  test('Year-over-Year: label and change on one line, the numbers below, nothing overlapping or past the card', async ({ page }) => {
    await openYear(page);
    expect(await outside(page, '.comparison-card')).toEqual([]);
    const rows = await page.locator('.comparison-row').evaluateAll((els) => els.map((row) => {
      const r = (sel: string) => row.querySelector(sel)!.getBoundingClientRect();
      const change = row.lastElementChild!.getBoundingClientRect();
      return { label: r('.comp-label'), current: r('.comp-current'), previous: r('.comp-previous'), change };
    }));
    expect(rows).toHaveLength(3);
    for (const { label, current, previous, change } of rows) {
      expect(current.top).toBeGreaterThanOrEqual(label.bottom - 1);
      expect(change.left).toBeGreaterThanOrEqual(label.right);
      expect(previous.left).toBeGreaterThanOrEqual(current.right);
    }
  });

  test('Streak Tracking in Year view: the days have width and every month label stays inside the card', async ({ page }) => {
    await openYear(page);
    expect(await outside(page, '.streak-card')).toEqual([]);
    const cellWidth = await page.locator('.streak-heatmap .heatmap-cell').first().evaluate((el) => el.getBoundingClientRect().width);
    expect(cellWidth).toBeGreaterThan(0.5);
    const labels = page.locator('.streak-heatmap-labels span');
    await expect(labels).toHaveCount(12);
    await expect(labels.last()).toHaveText('Dec');
    const strip = (await page.locator('.streak-heatmap').boundingBox())!;
    const dec = (await labels.last().boundingBox())!;
    expect(dec.x + dec.width).toBeLessThanOrEqual(strip.x + strip.width + 0.5);
    await page.locator('.period-tab', { hasText: 'Month' }).click();
    expect(await outside(page, '.streak-card')).toEqual([]);
    await page.locator('.period-tab', { hasText: 'Week' }).click();
    expect(await outside(page, '.streak-card')).toEqual([]);
  });
});

test.describe('In-app dialogs, full screen, and the Done edge 1.23.4', { tag: ['@app', '@board', '@options', '@projects'] }, () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  const dialog = (page: Page) => page.locator('#app-dialog');
  const ok = (page: Page) => page.locator('#app-dialog-ok');
  const cancel = (page: Page) => page.locator('#app-dialog-cancel');
  const input = (page: Page) => page.locator('#app-dialog-input');
  const cards = (page: Page, text: string) => page.locator('.item-card', { hasText: text });
  const isFull = (page: Page) => page.evaluate(() => !!document.fullscreenElement);
  const projectNames = (page: Page) => page.locator('.project-list-item').allInnerTexts().then((t) => t.map((x) => x.trim().split('\n')[0]));
  const openDelete = async (page: Page, text: string) => (await openCardMenu(page, text)).locator('button', { hasText: 'Delete' }).click();

  test('delete confirm: OK focused and red; Cancel, Escape, and a backdrop tap each keep the task; Enter deletes', async ({ page }) => {
    await seedToday(page, [{ id: 'a', content: 'Keep or delete me' }], { 'work-desk-confirm-delete': 'true' });
    await openDelete(page, 'Keep or delete me');
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator('#app-dialog-message')).toHaveText('Delete this task?');
    await expect(input(page)).toBeHidden();
    await expect(ok(page)).toBeFocused();
    await expect(ok(page)).toHaveText('Delete');
    await expect(ok(page)).toHaveClass(/danger/);
    await cancel(page).click();
    await expect(dialog(page)).toBeHidden();
    await expect(cards(page, 'Keep or delete me')).toHaveCount(1);

    await openDelete(page, 'Keep or delete me');
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    await expect(cards(page, 'Keep or delete me')).toHaveCount(1);

    await openDelete(page, 'Keep or delete me');
    await dialog(page).click({ position: { x: 8, y: 8 } });
    await expect(dialog(page)).toBeHidden();
    await expect(cards(page, 'Keep or delete me')).toHaveCount(1);

    await openDelete(page, 'Keep or delete me');
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeHidden();
    await expect(cards(page, 'Keep or delete me')).toHaveCount(0);
    await page.locator('.toast-undo-btn').click();
    await expect(cards(page, 'Keep or delete me')).toHaveCount(1);
  });

  test('with Confirm before delete off, Delete asks nothing', async ({ page }) => {
    await seedToday(page, [{ id: 'a', content: 'Quick delete' }]);
    await openDelete(page, 'Quick delete');
    await expect(cards(page, 'Quick delete')).toHaveCount(0);
    await expect(dialog(page)).toBeHidden();
  });

  test('while the dialog is open, desk shortcuts and Tab stay inside it', async ({ page }) => {
    await seedToday(page, [{ id: 'a', content: 'Shortcut guard' }], { 'work-desk-confirm-delete': 'true' });
    const title = await page.locator('#date-title').innerText();
    await openDelete(page, 'Shortcut guard');
    await page.keyboard.press(']');
    await page.keyboard.press('n');
    await expect(page.locator('#date-title')).toHaveText(title);
    await expect(ok(page)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(cancel(page)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(ok(page)).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(cancel(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeHidden();
    await expect(cards(page, 'Shortcut guard')).toHaveCount(1);
  });

  test('Reset in Options: the dialog sits above Options; Cancel and Escape leave Options open on the same page, and focus returns to Reset', async ({ page }) => {
    await openDesk(page);
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    const reset = page.locator('[data-options-reset="behavior"]');
    await reset.click();
    await expect(dialog(page)).toBeVisible();
    const box = (await ok(page).boundingBox())!;
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, { x: box.x + box.width / 2, y: box.y + box.height / 2 })).toBe('app-dialog-ok');
    await expect(ok(page)).toHaveText('Reset');
    await cancel(page).click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('#options-pane-behavior')).toBeVisible();
    await expect(reset).toBeFocused();
    await reset.click();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('#options-pane-behavior .options-summary')).toBeVisible();
    await reset.click();
    await ok(page).click();
    await expect(page.locator('#toast')).toContainText('Behavior is already on the defaults');
    await expect(page.locator('#density-popout')).toBeVisible();
  });

  test('new project name box: focused and empty; Escape and an empty name create nothing; Enter creates', async ({ page }) => {
    await openDesk(page);
    await page.locator('#tab-projects').click();
    await page.locator('#new-project-btn').click();
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator('#app-dialog-message')).toHaveText('Project name:');
    await expect(input(page)).toBeVisible();
    await expect(input(page)).toBeFocused();
    await expect(input(page)).toHaveValue('');
    await expect(ok(page)).toHaveText('Create');
    await page.keyboard.press('Tab');
    await expect(cancel(page)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(ok(page)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(input(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    expect(await projectNames(page)).toEqual([]);

    await page.locator('#new-project-btn').click();
    await ok(page).click();
    expect(await projectNames(page)).toEqual([]);

    await page.locator('#new-project-btn').click();
    await input(page).fill('Tablet project');
    await page.keyboard.press('Enter');
    await expect(page.locator('#project-title')).toHaveText('Tablet project');
    expect(await projectNames(page)).toEqual(['Tablet project']);
  });

  test('rename shows the current name selected; Cancel keeps it; typing replaces it', async ({ page }) => {
    await openDesk(page);
    await page.locator('#tab-projects').click();
    await page.locator('#new-project-btn').click();
    await answerAppDialog(page, { value: 'Old name' });
    await page.locator('#project-rename-btn').click();
    await expect(input(page)).toHaveValue('Old name');
    expect(await input(page).evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 8]);
    await cancel(page).click();
    await expect(page.locator('#project-title')).toHaveText('Old name');
    await page.locator('#project-rename-btn').click();
    await page.keyboard.type('New name');
    await page.keyboard.press('Enter');
    await expect(page.locator('#project-title')).toHaveText('New name');
  });

  test('phone: the dialog fits the screen above the Options sheet, with big buttons', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openDesk(page);
    await page.locator('#mobile-menu-btn').click();
    await page.locator('#mobile-menu-options').click();
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await page.locator('[data-options-reset="appearance"]').click();
    await expect(dialog(page)).toBeVisible();
    const box = (await dialog(page).locator('.modal-box').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    for (const b of [ok(page), cancel(page)]) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    await ok(page).click();
    await expect(page.locator('#toast')).toContainText('Appearance');
    await expect(page.locator('#density-popout')).toBeVisible();
  });

  test('full screen: deleting with a confirm stays full screen', async ({ page }) => {
    await seedToday(page, [{ id: 'a', content: 'Full screen delete' }], { 'work-desk-confirm-delete': 'true', 'work-desk-fullscreen': 'on' });
    await page.locator('#date-title').click();
    await expect.poll(() => isFull(page)).toBe(true);
    await openDelete(page, 'Full screen delete');
    await answerAppDialog(page);
    await expect(cards(page, 'Full screen delete')).toHaveCount(0);
    expect(await isFull(page)).toBe(true);
  });

  test('full screen: typing and Ctrl+Enter never re-enter it; the next tap does', async ({ page }) => {
    await seedToday(page, [], { 'work-desk-fullscreen': 'on' });
    await page.locator('#date-title').click();
    await expect.poll(() => isFull(page)).toBe(true);
    await page.evaluate(() => document.exitFullscreen());
    await expect.poll(() => isFull(page)).toBe(false);
    const requests = await page.evaluate(() => {
      (window as unknown as { __fsRequests: number }).__fsRequests = 0;
      const orig = Element.prototype.requestFullscreen;
      Element.prototype.requestFullscreen = function (this: Element, ...a: [FullscreenOptions?]) { (window as unknown as { __fsRequests: number }).__fsRequests++; return orig.apply(this, a); };
      return 0;
    });
    expect(requests).toBe(0);
    const editor = page.locator('#add-editor-host .rich-editor');
    await editor.focus();
    await page.keyboard.type('Typed on a tablet keyboard');
    await page.keyboard.press('Control+Enter');
    await expect(cards(page, 'Typed on a tablet keyboard')).toHaveCount(1);
    expect(await page.evaluate(() => (window as unknown as { __fsRequests: number }).__fsRequests)).toBe(0);
    expect(await isFull(page)).toBe(false);
    await page.locator('#date-title').click();
    await expect.poll(() => isFull(page)).toBe(true);
  });

  test('Done edge: a touch tap that drifts up to 12px completes the task; a mouse press that moves 8px does not', async ({ page }) => {
    await open118(page);
    const press = (id: string, pointerType: string, dx: number) => page.locator(`#item-${id} .complete-edge`).evaluate((el, { pointerType, dx }) => {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType, clientX: x, clientY: y }));
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: x + dx, clientY: y }));
    }, { pointerType, dx });
    await press('k2', 'mouse', 8);
    await expect(page.locator('.board-column.done .item-card', { hasText: 'Tagged task' })).toHaveCount(0);
    await press('k1', 'touch', 11);
    await expect(page.locator('.board-column.done .item-card', { hasText: 'Plain task' })).toHaveCount(1);
    await press('k2', 'mouse', 2);
    await expect(page.locator('.board-column.done .item-card', { hasText: 'Tagged task' })).toHaveCount(1);
  });

  test('Esc is always marked handled (Android would treat it as Back and close the app), and still closes each thing', async ({ page }) => {
    await open118(page);
    await page.evaluate(() => {
      const w = window as unknown as { __esc: boolean[] };
      w.__esc = [];
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') w.__esc.push(e.defaultPrevented); }, true);
    });
    const handled = () => page.evaluate(() => (window as unknown as { __esc: boolean[] }).__esc);

    await page.locator('#date-title').click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.sprint-board')).toBeVisible();

    const card = taskCard(page, 'Plain task');
    await card.getByRole('button', { name: 'edit', exact: true }).click();
    await expect(card.locator('.edit-input')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(taskCard(page, 'Plain task').locator('.edit-input')).toHaveCount(0);

    const menu = await openCardMenu(page, 'Plain task');
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    await page.locator('#add-editor-host .rich-editor').click();
    await page.keyboard.press('Escape');
    await expect(page.locator('#add-editor-host .rich-editor')).not.toBeFocused();

    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#density-popout')).toBeHidden();

    const search = page.locator('#search-input');
    await search.fill('Plain');
    await expect(page.locator('#search-overlay')).toBeVisible();
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(page.locator('#search-overlay')).toBeHidden();
    await expect(search).not.toBeFocused();
    await search.focus();
    await expect(page.locator('#search-overlay')).toBeHidden();

    const seen = await handled();
    expect(seen).toHaveLength(6);
    expect(seen.every(Boolean)).toBe(true);
  });

  test('DONE! has no gap before the "!" (and DONE? / UNDO? match)', async ({ page }) => {
    await open118(page);
    const done = page.locator('#item-k3 .complete-edge');
    expect(await beforeContent(done)).toBe('"done!"');
    const box = (await done.boundingBox())!;
    const text = await done.evaluate((el) => {
      const probe = document.createElement('span');
      const cs = getComputedStyle(el, '::before');
      probe.style.cssText = `position:absolute;visibility:hidden;font:${cs.font};letter-spacing:${cs.letterSpacing};text-transform:${cs.textTransform}`;
      probe.textContent = 'done!';
      document.body.appendChild(probe);
      const w = probe.getBoundingClientRect().width;
      probe.textContent = 'done\u200A!';
      const gapped = probe.getBoundingClientRect().width;
      probe.remove();
      return { w, gapped };
    });
    expect(text.gapped).toBeGreaterThan(text.w);
    expect(box.height).toBeGreaterThan(0);
    await page.locator('#item-k1 .complete-edge').hover();
    expect(await beforeContent(page.locator('#item-k1 .complete-edge'))).toBe('"done?"');
    await done.hover();
    expect(await beforeContent(done)).toBe('"undo?"');
  });
});

test.describe('Phone Options and week strip 1.23.3', { tag: ['@options', '@phone', '@sidebar', '@calendar'] }, () => {
  const PHONE = { width: 390, height: 844 };
  const SMALL_PHONE = { width: 360, height: 740 };
  const TABLET = { width: 820, height: 1180 };
  const LAPTOP = { width: 1024, height: 900 };
  const DESKTOP = { width: 1440, height: 900 };
  const NOTE = "Layout settings apply on tablets and computers. Phones always use the top bar, and the calendar legend and Today's Progress card only appear in the sidebar there.";
  const SECTIONS: Record<string, string[]> = {
    appearance: ['card-layout', 'board', 'typography', 'layout', 'effects', 'background', 'tags'],
    behavior: ['general', 'tasks', 'projects', 'insights', 'holidays'],
  };

  async function open(page: Page, viewport: { width: number; height: number }, prefs: Record<string, string> = {}) {
    await page.clock.setFixedTime(new Date('2026-10-28T10:00:00'));
    await page.setViewportSize(viewport);
    await page.addInitScript((extra) => {
      if (localStorage.getItem('phone-opts-seeded')) return;
      localStorage.setItem('phone-opts-seeded', '1');
      localStorage.setItem('work-desk-list-context', 'work');
      const task = (id: string, content: string) => ({ id, type: 'task', content, completed: false, shelved: false, boardColumn: 'new', comments: [], tags: ['ace'], createdAt: '2026-10-28T09:00:00Z' });
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: { '2026-10-28': { date: '2026-10-28', items: [task('a', 'Review PR for IDS batching'), task('b', 'Call vendor about the renewal')] } }, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-custom-holidays', JSON.stringify([{ date: '2026-12-24', label: 'Christmas Eve' }]));
      for (const [k, v] of Object.entries(extra)) localStorage.setItem(k, v);
    }, prefs);
    await page.goto('/work-desk.html');
    await dismissAuthModal(page);
    await expect(page.locator('#add-form')).toBeVisible();
  }
  const popout = (page: Page) => page.locator('#density-popout');
  const row = (page: Page, id: string) => page.locator(`.options-row[data-options-open="${id}"]`);
  const section = (page: Page, id: string) => page.locator(`[data-options-section="${id}"]`);
  async function closeOptions(page: Page) {
    for (let i = 0; i < 3 && await popout(page).isVisible(); i++) await page.keyboard.press('Escape');
    await expect(popout(page)).toBeHidden();
  }
  async function openOptions(page: Page, tab: 'appearance' | 'behavior') {
    if (await popout(page).isVisible()) {
      // already open
    } else if (await page.locator('#mobile-menu-btn').isVisible()) {
      await page.locator('#mobile-menu-btn').click();
      await page.locator('#mobile-menu-options').click();
    } else {
      await page.locator('#density-toggle').click();
    }
    await expect(popout(page)).toBeVisible();
    await page.locator(`.options-nav-btn[data-options-tab="${tab}"]`).click();
  }
  async function openSection(page: Page, tab: 'appearance' | 'behavior', id: string) {
    await openOptions(page, tab);
    await row(page, id).click();
    await expect(section(page, id)).toBeVisible();
  }
  const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  const height = (page: Page, sel: string) => page.locator(sel).evaluate((e) => e.getBoundingClientRect().height);
  const weekDay = (page: Page, key: string) => page.locator(`#week-strip .week-day[data-date-key="${key}"]`);
  const opacity = (l: Locator) => l.evaluate((e) => Number(getComputedStyle(e).opacity));

  // ── Phones ───────────────────────────────────────────────────────────────
  test('phone with Right synced from a computer: the top bar and the desk keep their normal layout', async ({ page }) => {
    await open(page, PHONE, { 'work-desk-sidebar-position': 'right' });
    const sidebar = (await page.locator('.sidebar').boundingBox())!;
    const main = (await page.locator('.main').boundingBox())!;
    expect(main.width).toBe(390);
    expect(main.x).toBe(0);
    expect(main.y).toBeGreaterThanOrEqual(sidebar.y + sidebar.height - 1);
    expect(await noSideScroll(page)).toBe(true);
  });

  for (const pos of ['top', 'bottom']) {
    test(`phone with ${pos} synced: same top bar, add bar still at the bottom, no sideways scroll`, async ({ page }) => {
      await open(page, PHONE, { 'work-desk-sidebar-position': pos });
      const main = (await page.locator('.main').boundingBox())!;
      expect(main.x).toBe(0);
      expect(main.width).toBe(390);
      await expect(page.locator('#mobile-menu-btn')).toBeVisible();
      const add = (await page.locator('#add-form').boundingBox())!;
      expect(add.y + add.height).toBeGreaterThan(PHONE.height - 120);
      expect(await noSideScroll(page)).toBe(true);
    });
  }

  test('phone: Layout shows only the note; the row and tooltip say tablets and computers; Back returns to the list', async ({ page }) => {
    await open(page, PHONE);
    await openOptions(page, 'appearance');
    await expect.poll(() => row(page, 'layout').locator('.options-row-desc').innerText()).toBe('Tablets and computers');
    await expect(row(page, 'layout')).toHaveAttribute('title', 'Current: Applies on tablets and computers');
    await row(page, 'layout').click();
    await expect(popout(page)).toBeVisible();
    await expect(section(page, 'layout').locator('.sidebar-position-note')).toBeVisible();
    await expect(section(page, 'layout').locator('.sidebar-position-note')).toHaveText(NOTE);
    for (const sel of ['#sidebar-position-select', '#show-cal-legend-toggle', '#show-today-progress-toggle']) await expect(page.locator(sel)).toBeHidden();
    expect(await section(page, 'layout').locator('.customize-toggle:visible, .customize-select-row:visible').count()).toBe(0);
    await section(page, 'layout').locator('[data-options-back]').click();
    await expect(popout(page)).toBeVisible();
    await expect(row(page, 'layout')).toBeVisible();
    await expect(row(page, 'effects')).toBeVisible();
  });

  test('phone: hiding the legend and progress on a computer leaves the phone desk unchanged', async ({ page }) => {
    await open(page, PHONE, { 'work-desk-show-cal-legend': 'false', 'work-desk-show-today-progress': 'false' });
    await expect(page.locator('#week-strip')).toBeVisible();
    await expect(page.locator('#progress-bar')).toBeVisible();
    await openSection(page, 'appearance', 'layout');
    await expect(section(page, 'layout').locator('.sidebar-position-note')).toBeVisible();
    await expect(page.locator('#show-cal-legend-toggle')).toBeHidden();
  });

  test('phone: Appearance Reset still works with the Layout settings hidden', async ({ page }) => {
    await open(page, PHONE, { 'work-desk-show-cal-legend': 'false', 'work-desk-sidebar-position': 'right' });
    await openOptions(page, 'appearance');
    await page.locator('[data-options-reset="appearance"]').click();
    await answerAppDialog(page);
    await expect.poll(() => page.evaluate(() => [localStorage.getItem('work-desk-show-cal-legend'), localStorage.getItem('work-desk-sidebar-position')])).toEqual(['true', 'left']);
    await expect(popout(page)).toBeVisible();
  });

  for (const vp of [PHONE, SMALL_PHONE]) {
    test(`phone ${vp.width}px: every Options page fits the screen and its dropdowns, Back, and holiday fields are at least 36px tall`, async ({ page }) => {
      await open(page, vp);
      for (const tab of ['appearance', 'behavior'] as const) {
        await openOptions(page, tab);
        for (const id of SECTIONS[tab]) {
          await row(page, id).click();
          const s = section(page, id);
          await expect(s).toBeVisible();
          await s.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((x) => x.finished)));
          const r = await s.evaluate((el) => {
            const pop = document.getElementById('density-popout')!.getBoundingClientRect();
            const out: string[] = [], short: string[] = [];
            for (const e of el.querySelectorAll<HTMLElement>('*')) {
              const b = e.getBoundingClientRect();
              if (!b.width || !b.height) continue;
              if (b.right > pop.right + 1 || b.left < pop.left - 1) out.push(e.id || e.className);
              if (e.matches('select, .options-back-btn, .custom-holiday-input, .custom-holiday-add-btn') && b.height < 35.5) short.push(`${e.id || e.className} ${b.height}`);
            }
            return { out, short, popRight: pop.right, popLeft: pop.left };
          });
          expect(r.out, id).toEqual([]);
          expect(r.short, id).toEqual([]);
          expect(r.popLeft, id).toBeGreaterThanOrEqual(0);
          expect(r.popRight, id).toBeLessThanOrEqual(vp.width);
          await s.locator('[data-options-back]').click();
          await expect(row(page, id)).toBeVisible();
        }
        await closeOptions(page);
      }
      expect(await noSideScroll(page)).toBe(true);
    });
  }

  test('phone: the taller dropdowns still change their settings, and the popout stays open', async ({ page }) => {
    await open(page, PHONE);
    await openSection(page, 'appearance', 'typography');
    await page.locator('#font-size-select').selectOption('large');
    await expect(page.locator('html')).toHaveAttribute('data-font-size', 'large');
    await expect(popout(page)).toBeVisible();
    await section(page, 'typography').locator('[data-options-back]').click();
    await row(page, 'card-layout').click();
    await page.locator('#tag-position-select').selectOption('slim');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('work-desk-tag-position'))).toBe('slim');
    await expect(popout(page)).toBeVisible();
    await section(page, 'card-layout').locator('[data-options-back]').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await row(page, 'holidays').click();
    await page.locator('#custom-holiday-label').fill('Team day');
    await page.locator('#custom-holiday-date').fill('2026-11-20');
    await page.locator('#custom-holiday-add-btn').click();
    await expect(page.locator('#custom-holidays-list')).toContainText('Team day');
    await expect(popout(page)).toBeVisible();
    expect(await noSideScroll(page)).toBe(true);
  });

  test('phone: Quieter weekends dims Saturday and Sunday on the week strip, follows the desk, and updates live', async ({ page }) => {
    await open(page, PHONE, { 'work-desk-quiet-weekends': 'work' });
    const sat = weekDay(page, '2026-10-31'), sun = weekDay(page, '2026-11-01'), thu = weekDay(page, '2026-10-29');
    await expect(sat).toHaveClass(/weekend/);
    await expect(thu).not.toHaveClass(/weekend/);
    await expect(page.locator('#week-strip')).toHaveClass(/quiet-weekends/);
    expect(await opacity(sat)).toBeCloseTo(0.55, 2);
    expect(await opacity(sun)).toBeCloseTo(0.55, 2);
    expect(await opacity(thu)).toBe(1);

    await page.locator('#tab-personal').click();
    await expect(page.locator('#week-strip')).not.toHaveClass(/quiet-weekends/);
    expect(await opacity(sat)).toBe(1);
    await page.locator('#tab-work').click();
    await expect(page.locator('#week-strip')).toHaveClass(/quiet-weekends/);

    await openSection(page, 'behavior', 'general');
    await expect(section(page, 'general').locator('label[for="quiet-weekends-select"] .customize-toggle-sub')).toHaveText('On the calendar and in Insights');
    await page.locator('#quiet-weekends-select').selectOption('off');
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('#week-strip')).not.toHaveClass(/quiet-weekends/);
    await page.locator('#quiet-weekends-select').selectOption('both');
    await expect(page.locator('#week-strip')).toHaveClass(/quiet-weekends/);
    await closeOptions(page);
    await page.locator('#tab-personal').click();
    await expect(page.locator('#week-strip')).toHaveClass(/quiet-weekends/);
  });

  test('phone: a selected weekend day is not dimmed, and today never is', async ({ page }) => {
    await open(page, PHONE, { 'work-desk-quiet-weekends': 'both' });
    const sat = weekDay(page, '2026-10-31');
    await sat.click();
    await expect(sat).toHaveClass(/selected/);
    expect(await opacity(sat)).toBe(1);
    expect(await opacity(weekDay(page, '2026-11-01'))).toBeCloseTo(0.55, 2);
    expect(await opacity(weekDay(page, '2026-10-28'))).toBe(1);
  });

  // ── The 768 / 769 boundary ───────────────────────────────────────────────
  test('768px gets the note; 769px gets the settings; resizing with Layout open switches between them', async ({ page }) => {
    await open(page, { width: 769, height: 900 });
    await openSection(page, 'appearance', 'layout');
    await expect(page.locator('#sidebar-position-select')).toBeVisible();
    await expect(page.locator('#show-cal-legend-toggle')).toBeVisible();
    await expect(section(page, 'layout').locator('.sidebar-position-note')).toBeHidden();
    await page.setViewportSize({ width: 768, height: 900 });
    await expect(section(page, 'layout').locator('.sidebar-position-note')).toBeVisible();
    await expect(page.locator('#sidebar-position-select')).toBeHidden();
    await expect(page.locator('#show-today-progress-toggle')).toBeHidden();
    await page.setViewportSize({ width: 769, height: 900 });
    await expect(page.locator('#sidebar-position-select')).toBeVisible();
    await expect(section(page, 'layout').locator('.sidebar-position-note')).toBeHidden();
  });

  // ── Tablets and computers ────────────────────────────────────────────────
  for (const [name, vp] of [['tablet 820', TABLET], ['laptop 1024', LAPTOP], ['desktop 1440', DESKTOP]] as const) {
    test(`${name}: Layout keeps all three settings, no note, and the controls keep their desktop size`, async ({ page }) => {
      await open(page, vp);
      await openOptions(page, 'appearance');
      await expect.poll(() => row(page, 'layout').locator('.options-row-desc').innerText()).toBe('Sidebar side, calendar, progress, Up next');
      await expect(row(page, 'layout')).toHaveAttribute('title', 'Current: Sidebar left');
      await row(page, 'layout').click();
      await expect(section(page, 'layout').locator('.sidebar-position-note')).toBeHidden();
      for (const sel of ['#sidebar-position-select', '#show-cal-legend-toggle', '#show-today-progress-toggle']) await expect(page.locator(sel)).toBeVisible();
      expect(await height(page, '#sidebar-position-select')).toBeLessThan(34);
      expect(await height(page, '[data-options-section="layout"] .options-back-btn')).toBeLessThan(34);
      await backToOptionsList(page);
      await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
      await row(page, 'holidays').click();
      expect(await height(page, '#custom-holiday-label')).toBeLessThan(34);
      expect(await height(page, '#custom-holiday-add-btn')).toBeLessThan(34);
      expect(await noSideScroll(page)).toBe(true);
    });
  }

  test('desktop: the legend and Today\'s Progress switches still hide and restore the sidebar pieces', async ({ page }) => {
    await open(page, DESKTOP);
    await expect(page.locator('.sidebar-calendar .cal-legend')).toBeVisible();
    await expect(page.locator('#sidebar-today-glance')).toBeVisible();
    await openSection(page, 'appearance', 'layout');
    await page.locator('#show-cal-legend-toggle').click();
    await page.locator('#show-today-progress-toggle').click();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('.sidebar-calendar .cal-legend')).toBeHidden();
    await expect(page.locator('#sidebar-today-glance')).toBeHidden();
    await closeOptions(page);
    await expect(row(page, 'layout')).toHaveAttribute('title', 'Current: Sidebar left · No legend · No progress');
    await openSection(page, 'appearance', 'layout');
    await page.locator('#show-cal-legend-toggle').click();
    await page.locator('#show-today-progress-toggle').click();
    await expect(page.locator('.sidebar-calendar .cal-legend')).toBeVisible();
    await expect(page.locator('#sidebar-today-glance')).toBeVisible();
  });

  for (const [name, vp] of [['tablet 820', TABLET], ['desktop 1440', DESKTOP]] as const) {
    test(`${name}: every sidebar position lays out without sideways scroll, and the desk stays usable`, async ({ page }) => {
      await open(page, vp);
      await openSection(page, 'appearance', 'layout');
      for (const pos of ['right', 'top', 'bottom', 'left']) {
        await page.locator('#sidebar-position-select').selectOption(pos);
        await expect(page.locator('html')).toHaveAttribute('data-sidebar-position', pos);
        await expect(popout(page)).toBeVisible();
        const measure = () => page.evaluate(() => {
          const s = document.querySelector('.sidebar')!.getBoundingClientRect(), m = document.querySelector('.main')!.getBoundingClientRect();
          return { sx: s.left, sy: s.top, sw: s.width, sh: s.height, mx: m.left, my: m.top, mw: m.width, mh: m.height };
        });
        // The grid can take a frame or two to reflow after the position flips
        await expect.poll(async () => (await measure()).mw, { message: pos }).toBeGreaterThan(vp.width * 0.55);
        const geo = await measure();
        if (pos === 'right') expect(geo.sx, pos).toBeGreaterThan(geo.mx);
        if (pos === 'left') expect(geo.sx, pos).toBeLessThan(geo.mx);
        if (pos === 'top') expect(geo.sy + geo.sh, pos).toBeLessThanOrEqual(geo.my + 1);
        if (pos === 'bottom') expect(geo.sy, pos).toBeGreaterThanOrEqual(geo.my + geo.mh - 1);
        expect(await noSideScroll(page), pos).toBe(true);
      }
      await closeOptions(page);
      await expect(page.locator('.item-card').first()).toBeVisible();
    });
  }

  test('top bar on a computer: the week strip dims weekends with Quieter weekends, and the sidebar calendar setting is unchanged on the left', async ({ page }) => {
    await open(page, LAPTOP, { 'work-desk-quiet-weekends': 'both', 'work-desk-sidebar-position': 'top' });
    await expect(page.locator('#week-strip')).toBeVisible();
    await expect(page.locator('#week-strip')).toHaveClass(/quiet-weekends/);
    expect(await opacity(weekDay(page, '2026-10-31'))).toBeCloseTo(0.55, 2);
    expect(await opacity(weekDay(page, '2026-10-29'))).toBe(1);
    await openSection(page, 'appearance', 'layout');
    await page.locator('#sidebar-position-select').selectOption('left');
    await closeOptions(page);
    await expect(page.locator('.sidebar-calendar')).toHaveClass(/quiet-weekends/);
  });
});

test.describe('Wide fonts and Large text 1.23.2', { tag: ['@insights', '@sidebar', '@docs', '@phone'] }, () => {
  async function open(page: Page, viewport: { width: number; height: number }, font: string, size: string) {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date('2026-10-28T10:00:00'));
    await page.addInitScript(([f, s]) => {
      if (localStorage.getItem('fonts-seeded')) return;
      localStorage.setItem('fonts-seeded', '1');
      const days: Record<string, object> = {};
      let n = 0;
      const t = (key: string, extra: Record<string, unknown> = {}) => ({ id: `f${++n}`, type: 'task', content: `Task ${n}`, completed: true, boardColumn: 'completed', comments: [], tags: [], createdAt: `${key}T09:00:00`, ...extra });
      for (let m = 9; m <= 10; m++) for (let d = 1; d <= 27; d++) {
        const key = `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const g = new Date(`${key}T12:00:00`).getDay();
        if (g === 0 || g === 6) continue;
        days[key] = { date: key, items: [
          t(key, { tags: ['ace'], completed: m === 10 }), t(key, { tags: ['workdesk'] }),
          t(key, { content: 'Update the ACE Dashboard', recurringTemplateId: 'r1' }),
          ...(m === 10 && d % 5 === 0 ? [t(key, { completed: false, shelved: true, boardColumn: 'shelved', content: 'Groom the 4 user stories and 1 feature for the Partial LPO VIN items' })] : []),
          ...(m === 10 && d % 7 === 0 ? [t(key, { completed: false, boardColumn: 'active', carriedFrom: '2026-10-01' })] : []),
        ] };
      }
      days['2026-10-12'].items.push(t('2026-10-12', { completed: false, boardColumn: 'active', content: 'Left open' }));
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-auto-carry-forward', 'false');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-recurring-work', JSON.stringify({ deletedIds: {}, templates: [{ id: 'r1', content: 'Update the ACE Dashboard', rule: 'weekdays', createdAt: '2026-09-01T12:00:00.000Z', lastInjectedDate: '2026-10-27' }] }));
      localStorage.setItem('work-desk-insights-anchor', '2026-10-28');
      localStorage.setItem('work-desk-font-family', f);
      localStorage.setItem('work-desk-font-size', s);
    }, [font, size]);
    await page.goto('/work-desk.html');
    await dismissAuthModal(page);
    await page.evaluate(() => document.fonts.ready);
  }
  const openInsights = async (page: Page, period: 'Week' | 'Month' | 'Year') => {
    await page.locator('#tab-insights').evaluate((el: HTMLElement) => el.click());
    await page.locator('.period-tab', { hasText: period }).click();
    await expect(page.locator('.insights-panel .productivity-metrics-card')).toBeVisible();
  };
  // Anything inside `sel` whose box pokes past the card's left or right edge
  const spills = (page: Page, sel: string) => page.locator(sel).first().evaluate((card) => {
    const box = card.getBoundingClientRect();
    return [...card.querySelectorAll('*')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && (r.left < box.left - 0.5 || r.right > box.right + 0.5);
    }).map((el) => el.textContent!.trim().slice(0, 24));
  });

  test('Year heatmap on a phone: every month label is whole and none run into the next', async ({ page }) => {
    await open(page, { width: 360, height: 780 }, 'jetbrains', 'large');
    await openInsights(page, 'Year');
    const labels = await page.locator('.heatmap-month-label').evaluateAll((els) => els.filter((e) => e.textContent).map((e) => {
      const range = document.createRange();
      range.selectNodeContents(e);
      const r = range.getBoundingClientRect();
      return { text: e.textContent, left: r.left, right: r.right };
    }));
    expect(labels.map((l) => l.text)).toEqual(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
    for (let i = 1; i < labels.length; i++) expect(labels[i].left).toBeGreaterThanOrEqual(labels[i - 1].right);
    const wrap = (await page.locator('.heatmap-wrap').boundingBox())!;
    expect(labels[labels.length - 1].right).toBeLessThanOrEqual(wrap.x + wrap.width + 0.5);
    const cell = (await page.locator('.heatmap-row .heatmap-cell').nth(20).boundingBox())!;
    expect(cell.width).toBeGreaterThan(2);
  });

  test('Month-over-Month on a tablet with JetBrains Mono, Large: the change stays inside the card', async ({ page }) => {
    await open(page, { width: 820, height: 1180 }, 'jetbrains', 'large');
    await openInsights(page, 'Month');
    expect(await spills(page, '.comparison-card')).toEqual([]);
    const row = page.locator('.comparison-row').first();
    const label = (await row.locator('.comp-label').boundingBox())!;
    const current = (await row.locator('.comp-current').boundingBox())!;
    expect(current.y).toBeGreaterThanOrEqual(label.y + label.height - 1);
  });

  test('phone, JetBrains Mono, Large: tag counts wrap inside Tasks by Tag; recurring and shelved names get two lines', async ({ page }) => {
    await open(page, { width: 360, height: 780 }, 'jetbrains', 'large');
    await openInsights(page, 'Month');
    for (const card of ['.tags-card', '.recurring-card', '.shelved-card']) expect(await spills(page, card), card).toEqual([]);
    for (const sel of ['.recurring-name', '.shelved-card .insight-task-text']) {
      const lines = await page.locator(sel).first().evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
      expect(lines, sel).toBe(2);
    }
  });

  test('sidebar at 1920 with JetBrains Mono, Large: Work, Personal and Projects all fit', async ({ page }) => {
    await open(page, { width: 1920, height: 1080 }, 'jetbrains', 'large');
    expect(await spills(page, '.sidebar-tabs')).toEqual([]);
    for (const id of ['#tab-work', '#tab-personal', '#tab-projects']) {
      const fits = await page.locator(id).evaluate((el) => el.scrollWidth <= el.clientWidth);
      expect(fits, id).toBe(true);
    }
    await page.locator('#tab-projects').click();
    await expect(page.locator('#tab-projects')).toHaveClass(/active/);
  });

  test('calendar at Large text: the left-open badge does not cover the date', async ({ page }) => {
    await open(page, { width: 1366, height: 900 }, 'nunito', 'large');
    const day = page.locator('#sidebar-calendar .cal-day', { has: page.locator('.cal-day-badge') }).first();
    await expect(day).toBeVisible();
    const [badge, date] = await day.evaluate((el) => {
      const b = el.querySelector('.cal-day-badge')!.getBoundingClientRect();
      const node = [...el.childNodes].find((c) => c.nodeType === Node.TEXT_NODE && c.textContent!.trim())!;
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      return [{ l: b.left, r: b.right, t: b.top, b: b.bottom }, { l: r.left, r: r.right, t: r.top, b: r.bottom }];
    });
    const overlapW = Math.min(badge.r, date.r) - Math.max(badge.l, date.l);
    const overlapH = Math.min(badge.b, date.b) - Math.max(badge.t, date.t);
    expect(overlapW <= 1 || overlapH <= 2).toBe(true);
  });

  test('Help index: whole labels on a phone with JetBrains Mono, Large; four across on desktop', async ({ page }) => {
    await open(page, { width: 360, height: 780 }, 'jetbrains', 'large');
    await page.evaluate(() => (window as unknown as { openHelpModal: () => void }).openHelpModal());
    const buttons = page.locator('#help-index button:not(.hidden)');
    await expect(buttons.first()).toBeVisible();
    expect(await buttons.evaluateAll((els) => els.filter((b) => b.scrollWidth > b.clientWidth).map((b) => b.textContent))).toEqual([]);
    await buttons.filter({ hasText: 'Navigation' }).click();
    await expect(page.locator('#help-modal')).toBeVisible();

    await page.setViewportSize({ width: 1366, height: 900 });
    await page.evaluate(() => localStorage.setItem('work-desk-font-size', 'default'));
    await page.reload();
    await dismissAuthModal(page);
    await page.evaluate(() => (window as unknown as { openHelpModal: () => void }).openHelpModal());
    const tops = await page.locator('#help-index button:not(.hidden)').evaluateAll((els) => els.slice(0, 5).map((b) => Math.round(b.getBoundingClientRect().top)));
    expect(new Set(tops.slice(0, 4)).size).toBe(1);
    expect(tops[4]).toBeGreaterThan(tops[0]);
  });
});

test.describe('Most productive day 1.23.1', { tag: ['@insights'] }, () => {
  test('one fully finished Saturday does not outrank a busy weekday in Month or Year view', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-10-27T10:00:00'));
    await page.addInitScript(() => {
      const days: Record<string, object> = {};
      let n = 0;
      const add = (key: string, tasks: number, done: number) => {
        const items = [];
        for (let i = 0; i < tasks; i++) {
          n++;
          items.push({ id: `p${n}`, type: 'task', content: `Task ${n}`, completed: i < done, boardColumn: i < done ? 'completed' : 'active', comments: [], createdAt: `${key}T09:00:00` });
        }
        days[key] = { date: key, items };
      };
      for (const d of [5, 7, 8, 9, 12, 14, 15, 16]) add(`2026-10-${String(d).padStart(2, '0')}`, 6, 5);
      for (const d of [6, 13]) add(`2026-10-${String(d).padStart(2, '0')}`, 9, 8);
      add('2026-10-10', 1, 1);
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-insights-period', 'month');
      localStorage.setItem('work-desk-insights-anchor', '2026-10-27');
    });
    await page.goto('/work-desk.html');
    await dismissAuthModal(page);
    await page.locator('#tab-insights').click();
    const best = page.locator('.productivity-metrics-card .metric-item', { hasText: 'Most Productive Day' }).locator('.metric-value');
    await expect(best).toHaveText('Tuesday');
    await page.locator('.period-tab', { hasText: 'Year' }).click();
    await expect(page.locator('.insights-subtitle')).toHaveText('2026');
    await expect(best).toHaveText('Tuesday');
  });
});

test.describe('Insights Recurring, Carry Chains, Tag Trend 1.23.0', { tag: ['@insights', '@recurring'] }, () => {
  type Seed = { chains?: boolean; manyTemplates?: boolean; manyTags?: boolean; septTasks?: boolean };
  // Today is Tue Oct 27, 2026. September leans IDS, October leans ACE.
  async function seed(page: Page, opts: Seed = {}, viewport = { width: 1280, height: 900 }) {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date('2026-10-27T10:00:00'));
    await page.addInitScript((o: Seed) => {
      if (localStorage.getItem('cards-seeded')) return;
      localStorage.setItem('cards-seeded', '1');
      const days: Record<string, { date: string; items: object[] }> = {};
      const add = (key: string, item: object) => { (days[key] ||= { date: key, items: [] }).items.push(item); };
      let n = 0;
      const task = (created: string, extra: object = {}) => ({ id: `t${++n}`, type: 'task', content: `Task ${n}`, completed: true,
        shelved: false, boardColumn: 'active', comments: [], createdAt: `${created}T15:00:00.000Z`, ...extra });
      const k = (m: number, d: number) => `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const weekday = (key: string) => { const w = new Date(`${key}T12:00:00`).getDay(); return w > 0 && w < 6; };
      if (o.septTasks !== false) {
        for (let d = 1; d <= 30; d++) if (weekday(k(9, d))) for (const t of ['ids', 'ids', 'ace', 'dco']) add(k(9, d), task(k(9, d), { tags: [t] }));
      }
      const octTags = o.manyTags ? ['ace', 'dco', 'ids', 'gsar', 'p1', 'oms', 'aic', 'psql', 'mq'] : ['ace', 'ace', 'dco', 'ids'];
      for (let d = 1; d <= 26; d++) {
        if (!weekday(k(10, d))) continue;
        for (const t of octTags) add(k(10, d), task(k(10, d), { tags: [t] }));
        add(k(10, d), task(k(10, d), { content: 'Update the ACE Dashboard', recurringTemplateId: 'r1', completed: d !== 14 }));
      }
      add(k(10, 2), task(k(10, 2), { content: 'Weekly status email to Laura', recurringTemplateId: 'r2' }));
      add(k(10, 7), task(k(10, 7), { content: 'Sprint planning prep', recurringTemplateId: 'r3' }));
      add(k(10, 27), task(k(10, 21), { content: 'Sprint planning prep', recurringTemplateId: 'r3', completed: false, carriedFrom: k(10, 26) }));
      if (o.chains !== false) {
        const chain = (content: string, count: number, start: string, extra: object) =>
          ({ content, carryCount: count, carryStart: start, carriedFrom: k(10, 26), completed: false, ...extra });
        add(k(10, 27), task(k(10, 5), { id: 'c-groom', ...chain('Groom the user stories', 8, k(10, 5), { tags: ['ace'] }) }));
        add(k(10, 27), task(k(10, 9), { id: 'c-share', ...chain('Share the markdown file', 6, k(10, 9), {}) }));
        add(k(10, 21), task(k(10, 12), { id: 'c-done', ...chain('Reach out to Marlene', 5, k(10, 12), { carriedFrom: k(10, 20), completed: true }) }));
        add(k(10, 27), task(k(10, 24), { id: 'c-two', ...chain('Only carried twice', 2, k(10, 24), {}) }));
      }
      const templates: object[] = [
        { id: 'r1', content: 'Update the ACE Dashboard', rule: 'weekdays', createdAt: '2026-09-01T12:00:00.000Z', lastInjectedDate: k(10, 26) },
        { id: 'r2', content: 'Weekly status email to Laura', rule: 'weekly', days: [5], createdAt: '2026-09-01T12:00:00.000Z', lastInjectedDate: k(10, 23) },
        { id: 'r3', content: 'Sprint planning prep', rule: 'biweekly', startDate: k(10, 7), createdAt: '2026-09-01T12:00:00.000Z', lastInjectedDate: k(10, 21) },
      ];
      if (o.manyTemplates) {
        for (let i = 1; i <= 7; i++) templates.push({ id: `x${i}`, content: `Extra daily ${i}`, rule: 'daily', createdAt: '2026-10-20T12:00:00.000Z', lastInjectedDate: k(10, 27) });
      }
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-auto-carry-forward', 'false');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days, deletedIds: {} }));
      localStorage.setItem('work-desk-recurring-work', JSON.stringify({ templates, deletedIds: {} }));
      localStorage.setItem('work-desk-insights-period', 'month');
      localStorage.setItem('work-desk-insights-anchor', k(10, 27));
    }, opts);
    await page.goto('/work-desk.html');
    await dismissAuthModal(page);
  }
  async function openInsights(page: Page, opts: Seed = {}, viewport?: { width: number; height: number }) {
    await seed(page, opts, viewport);
    await page.locator('#tab-insights').evaluate((el: HTMLElement) => el.click());
    await expect(page.locator('.insights-panel .trend-card')).toBeVisible();
  }
  const rowsText = (page: Page, card: string, row: string) =>
    page.locator(`.${card} ${row}`).evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText.replace(/\s+/g, ' ').trim()));

  test.describe('carried-over color 1.26.2', { tag: ['@themes', '@calendar'] }, () => {
    const withTheme = (page: Page, theme: string) => page.addInitScript((t) => localStorage.setItem('work-desk-theme', t), theme);
    const css = (page: Page, hex: string) => page.evaluate((h) => { const s = document.createElement('span'); s.style.color = h; document.body.append(s); const c = getComputedStyle(s).color; s.remove(); return c; }, hex);
    const chartColor = (page: Page) => page.evaluate(() => (window as unknown as { eval: (s: string) => () => string }).eval('insightCarriedColor')());
    const AMBER = 'rgb(245, 158, 11)';

    test('Everforest: Carry Chains dots, the carry bars, and the charts follow the calendar\'s Left open hue instead of amber; switching to Gruvbox brings amber back', async ({ page }) => {
      await withTheme(page, 'everforest-dark');
      await openInsights(page);
      const dot = page.locator('.chains-card .chain-dot:not(.done)').first();
      await expect(dot).toBeVisible();
      const insight = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--insight-carried').trim());
      expect(insight).toMatch(/^#[0-9a-f]{6}$/);
      await expect(dot).toHaveCSS('background-color', await css(page, insight));
      expect(await chartColor(page)).toBe(insight);
      const hues = await page.evaluate((h) => {
        const oklch = (window as unknown as { eval: (s: string) => (x: string) => { h: number } }).eval('hexToOklch');
        const open = getComputedStyle(document.getElementById('sidebar-calendar')!).getPropertyValue('--cal-open').trim();
        return { insight: oklch(h).h, open: oklch(open).h, open_hex: open };
      }, insight);
      expect(hues.open_hex).toBe('#e67e80');
      expect(Math.abs(hues.insight - hues.open)).toBeLessThan(3);

      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'gruvbox-dark'));
      await expect(dot).toHaveCSS('background-color', AMBER);
      expect(await chartColor(page)).toBe('#f59e0b');
    });

    test('Warm: the charts draw the theme\'s carried color, not amber', async ({ page }) => {
      await withTheme(page, 'warm');
      await openInsights(page);
      const dot = page.locator('.chains-card .chain-dot:not(.done)').first();
      await expect(dot).toBeVisible();
      const chart = await chartColor(page);
      expect(chart).not.toBe('#f59e0b');
      await expect(dot).toHaveCSS('background-color', await css(page, chart));
    });

    test('the default theme keeps amber for carried over', async ({ page }) => {
      await openInsights(page);
      await expect(page.locator('.chains-card .chain-dot:not(.done)').first()).toHaveCSS('background-color', AMBER);
      expect(await chartColor(page)).toBe('#f59e0b');
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--insight-carried').trim())).toBe('');
    });
  });

  test('Recurring Follow-through: lowest rate first, Rarely done flag, and Open Recurring tasks opens the list', async ({ page }) => {
    await openInsights(page);
    const card = page.locator('.recurring-card');
    await expect(card.locator('.insight-card-title')).toHaveText('Recurring Follow-through');
    await expect(card.locator('.legend-item')).toHaveText(['Done', 'Still open', 'Missed']);
    // Weekdays Oct 1–27 = 19 chances: 17 done; Oct 14's copy and today's fresh one still open
    expect(await rowsText(page, 'recurring-card', '.tag-breakdown-row')).toEqual([
      'Weekly status email to Laura 1 of 4 done · 25%Rarely done',
      'Sprint planning prep 1 of 2 done · 50%',
      'Update the ACE Dashboard 17 of 19 done · 89%',
    ]);
    await expect(card.locator('.tag-breakdown-row[data-template-id="r1"] .tag-breakdown-track')).toHaveAttribute('title', '17 done, 2 still open, 0 missed');
    await expect(card.locator('.recurring-flag')).toHaveCount(1);
    await card.locator('.recurring-open').click();
    await expect(page.locator('#recurring-modal')).toBeVisible();
    await expect(page.locator('#recurring-modal')).toContainText('Weekly status email to Laura');
  });

  test('Recurring in Week view hides templates with no chance that week and does not flag a single miss', async ({ page }) => {
    await openInsights(page);
    await page.locator('.period-tab', { hasText: 'Week' }).click();
    // Oct 26–27: the weekday template has 2 chances; the Friday and biweekly ones none
    expect(await rowsText(page, 'recurring-card', '.tag-breakdown-row')).toEqual(['Update the ACE Dashboard 1 of 2 done · 50%']);
    await page.locator('.insights-nav .nav-arrow[aria-label="Previous period"]').click();
    expect(await rowsText(page, 'recurring-card', '.tag-breakdown-row')).toEqual([
      'Sprint planning prep 0 of 1 done · 0%',
      'Weekly status email to Laura 0 of 1 done · 0%',
      'Update the ACE Dashboard 5 of 5 done · 100%',
    ]);
    await expect(page.locator('.recurring-card .recurring-flag')).toHaveCount(0);
  });

  test('Recurring with more than 8 templates: Show all and Show fewer', async ({ page }) => {
    await openInsights(page, { manyTemplates: true });
    const card = page.locator('.recurring-card');
    await expect(card.locator('.tag-breakdown-row')).toHaveCount(8);
    await card.locator('.insight-show-all', { hasText: 'Show all (10)' }).click();
    await expect(page.locator('.recurring-card .tag-breakdown-row')).toHaveCount(10);
    await page.locator('.recurring-card .insight-show-all', { hasText: 'Show fewer' }).click();
    await expect(page.locator('.recurring-card .tag-breakdown-row')).toHaveCount(8);
  });

  test('Carry Chains: totals, rows oldest first with dots, Shelve parks one, Open jumps to it', async ({ page }) => {
    await openInsights(page);
    const card = page.locator('.chains-card');
    await expect(card.locator('.chains-stat-value')).toHaveText(['3', '2', '6.3']);
    await expect(card.locator('.chains-stat-label')).toHaveText(['Slipped 3+ times', 'Still open', 'Average carries']);
    await expect(card.locator('.insight-task-meta')).toHaveText([
      'Carried 8 times · rolling since Oct 5 · still open',
      'Carried 6 times · rolling since Oct 9 · still open',
      'Carried 5 times · done Oct 21 after 9 days',
    ]);
    await expect(card.locator('.insight-task-row[data-item-id="c-groom"] .chain-dot')).toHaveCount(8);
    await expect(card.locator('.insight-task-row[data-item-id="c-done"] .chain-dot.done')).toHaveCount(1);
    await expect(card.locator('.insight-task-row[data-item-id="c-done"] .insight-task-btn.shelve')).toHaveCount(0);
    await expect(card.locator('.insight-task-row[data-item-id="c-two"]')).toHaveCount(0);

    await card.locator('.insight-task-row[data-item-id="c-share"] .insight-task-btn.shelve').click();
    await expect(page.locator('#toast')).toContainText('Task shelved');
    await expect(page.locator('#insights-view')).toBeVisible();
    const shared = page.locator('.chains-card .insight-task-row[data-item-id="c-share"]');
    await expect(shared).toHaveAttribute('data-chain-status', 'shelved');
    await expect(shared.locator('.insight-task-meta')).toHaveText('Carried 6 times · shelved Oct 27');
    await expect(page.locator('.chains-card .chains-stat-value').nth(1)).toHaveText('1');
    await expect(page.locator('.shelved-card .insight-task-row[data-item-id="c-share"]')).toBeVisible();
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-work')!).days['2026-10-27'].items.find((i: { id: string }) => i.id === 'c-share'));
    expect([stored.shelved, stored.carryCount]).toEqual([true, 6]);

    await page.locator('.chains-card .insight-task-row[data-item-id="c-groom"] .insight-task-btn.open').click();
    await expect(page.locator('#insights-view')).toBeHidden();
    await expect(page.locator('#item-c-groom')).toHaveClass(/search-highlight/);
  });

  test('Carry Chains with none in the period says so', async ({ page }) => {
    await openInsights(page, { chains: false });
    const card = page.locator('.chains-card');
    await expect(card.locator('.insight-card-empty')).toHaveText('Nothing slipped 3 or more times this month.');
    await expect(card.locator('.insight-card-foot')).toHaveText('Carries are counted from version 1.23.0 on.');
    await expect(card.locator('.chains-stats')).toHaveCount(0);
  });

  test('carrying forward adds to the count, keeps the start, and the chain shows up in Insights', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-10-27T10:00:00'));
    await page.addInitScript(() => {
      if (localStorage.getItem('carry-seeded')) return;
      localStorage.setItem('carry-seeded', '1');
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-auto-carry-forward', 'false');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ deletedIds: {}, days: { '2026-10-26': { date: '2026-10-26', items: [
        { id: 'roll', type: 'task', content: 'Keeps rolling', completed: false, shelved: false, boardColumn: 'active', comments: [],
          createdAt: '2026-10-20T15:00:00.000Z', carriedFrom: '2026-10-23', carryCount: 2, carryStart: '2026-10-20' },
      ] } } }));
    });
    await page.goto('/work-desk.html');
    await dismissAuthModal(page);
    await page.locator('#carry-forward-btn').click();
    await expect(page.locator('.item-card', { hasText: 'Keeps rolling' })).toBeVisible();
    const item = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-data-work')!).days['2026-10-27'].items[0]);
    expect([item.carryCount, item.carryStart, item.carriedFrom]).toEqual([3, '2026-10-20', '2026-10-26']);
    await page.locator('#tab-insights').click();
    await expect(page.locator('.chains-card .insight-task-meta')).toHaveText('Carried 3 times · rolling since Oct 20 · still open');
  });

  test('Tag Trend: October against September to the same day, arrows for 5+ points, and the biggest shift', async ({ page }) => {
    await openInsights(page);
    const card = page.locator('.trend-card');
    await expect(card).toHaveAttribute('data-trend-mode', 'compare');
    await expect(card.locator('.carryover-hint')).toHaveText("Each tag's share of your tasks, October compared with September");
    await expect(card.locator('.legend-item')).toHaveText(['October', 'September']);
    const rows = await rowsText(page, 'trend-card', '.tag-breakdown-row');
    // DCO and IDS tie on share now; the bigger share last month (IDS) goes first
    expect(rows.map((r) => r.split(' ')[0])).toEqual(['ACE', 'IDS', 'DCO', 'No']);
    expect(rows[0]).toMatch(/^ACE \d+% \(was 25%\)▲ \d+ pts$/);
    expect(rows[1]).toMatch(/^IDS \d+% \(was 50%\)▼ \d+ pts$/);
    await expect(card.locator('.tag-breakdown-row[data-tag="ace"] .trend-delta')).toHaveClass(/change-good/);
    await expect(card.locator('.tag-breakdown-row[data-tag="ids"] .trend-delta')).toHaveClass(/change-bad/);
    await expect(card.locator('.trend-fill.was')).toHaveCount(4);
    await expect(card.locator('.trend-foot')).toHaveText(/^Biggest shift: IDS dropped \d+ points while (ACE|Untagged tasks) rose \d+\.$/);
  });

  test('Tag Trend: Week compares with last week; a year with no last year shows shares only and says so', async ({ page }) => {
    await openInsights(page);
    await page.locator('.period-tab', { hasText: 'Week' }).click();
    // Oct 26–27 has 10 tasks, and so do the same two days last week
    const card = page.locator('.trend-card');
    await expect(card).toHaveAttribute('data-trend-mode', 'compare');
    await expect(card.locator('.legend-item')).toHaveText(['This week', 'Last week']);
    await page.locator('.period-tab', { hasText: 'Year' }).click();
    await expect(card).toHaveAttribute('data-trend-mode', 'no-previous');
    await expect(card.locator('.trend-foot')).toHaveText('No tasks in 2025 to compare with.');
    await expect(card.locator('.trend-fill.was')).toHaveCount(0);
    await expect(card.locator('.trend-delta')).toHaveCount(0);
  });

  test('Tag Trend: under 10 tasks on a side gives no arrows and explains why', async ({ page }) => {
    await openInsights(page, { septTasks: false });
    await page.locator('.period-tab', { hasText: 'Week' }).click();
    await page.locator('.insights-nav .nav-arrow[aria-label="Previous period"]').click();
    await page.locator('.insights-nav .nav-arrow[aria-label="Previous period"]').click();
    await page.locator('.insights-nav .nav-arrow[aria-label="Previous period"]').click();
    await page.locator('.insights-nav .nav-arrow[aria-label="Previous period"]').click();
    // Week of Sep 28: Oct 1–2 have tasks; the week before has none at all
    const card = page.locator('.trend-card');
    await expect(card).toHaveAttribute('data-trend-mode', 'no-previous');
    await expect(card.locator('.trend-foot')).toHaveText('No tasks in the week of Sep 21 to compare with.');
    // Week of Oct 5 against a trimmed week of Sep 28 (4 tasks)
    await page.locator('.insights-nav .nav-arrow[aria-label="Next period"]').click();
    await page.evaluate(() => {
      const data = JSON.parse(localStorage.getItem('work-desk-data-work')!);
      data.days['2026-10-01'].items = data.days['2026-10-01'].items.slice(0, 2);
      data.days['2026-10-02'].items = data.days['2026-10-02'].items.slice(0, 2);
      localStorage.setItem('work-desk-data-work', JSON.stringify(data));
    });
    await page.reload();
    await dismissAuthModal(page);
    await page.locator('#tab-insights').click();
    await expect(card).toHaveAttribute('data-trend-mode', 'too-few');
    await expect(card.locator('.trend-foot')).toHaveText(/^Not enough tasks to compare yet \(\d+ vs 4; needs 10 in each\)\.$/);
    await expect(card.locator('.trend-delta')).toHaveCount(0);
  });

  test('Tag Trend with more than 8 tags: Show all and Show fewer, No tag row stays', async ({ page }) => {
    await openInsights(page, { manyTags: true });
    const card = page.locator('.trend-card');
    // 9 tags: 8 shown plus No tag
    await expect(card.locator('.tag-breakdown-row')).toHaveCount(9);
    await card.locator('.insight-show-all', { hasText: /^Show all \(9\)$/ }).click();
    await expect(page.locator('.trend-card .tag-breakdown-row')).toHaveCount(10);
    await expect(page.locator('.trend-card .tag-breakdown-row').last()).toHaveAttribute('data-tag', '');
    await page.locator('.trend-card .insight-show-all', { hasText: 'Show fewer' }).click();
    await expect(page.locator('.trend-card .tag-breakdown-row')).toHaveCount(9);
  });

  test('wide: Recurring, Carry Chains and Tag Trend sit in the two columns; phone: one column after the older cards', async ({ page }) => {
    await openInsights(page, {}, { width: 1920, height: 1080 });
    const x = (cls: string) => page.locator(`.insights-panel .${cls}`).evaluate((e) => Math.round(e.getBoundingClientRect().left));
    const left = await x('productivity-metrics-card');
    const right = await x('comparison-card');
    expect(right).toBeGreaterThan(left);
    for (const card of ['recurring-card', 'chains-card', 'trend-card']) expect([left, right]).toContain(await x(card));

    await page.setViewportSize({ width: 390, height: 844 });
    const order = ['lingering-card', 'recurring-card', 'chains-card', 'trend-card'];
    await expect.poll(async () => new Set(await Promise.all(order.map(x))).size).toBe(1);
    const tops = await Promise.all(order.map((c) => page.locator(`.insights-panel .${c}`).evaluate((e) => e.getBoundingClientRect().top)));
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

test.describe('Touch drag', { tag: ['@phone', '@board'] }, () => {
  test.use({ viewport: { width: 1024, height: 900 }, hasTouch: true, isMobile: true });

  async function touchDrag(page: Page, from: Locator, to: Locator) {
    const a = (await from.boundingBox())!;
    const b = (await to.boundingBox())!;
    await from.evaluate((card, pts) => {
      const fire = (type: string, x: number, y: number) => card.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', clientX: x, clientY: y, isPrimary: true,
      }));
      fire('pointerdown', pts.ax, pts.ay);
      fire('pointermove', pts.ax + 20, pts.ay + 20);
      fire('pointermove', pts.bx, pts.by);
      fire('pointerup', pts.bx, pts.by);
    }, { ax: a.x + a.width / 2, ay: a.y + 12, bx: b.x + b.width / 2, by: b.y + b.height / 2 });
  }

  test('dragging a card onto Active moves it; dropping on a card in the same column reorders', async ({ page }) => {
    await seedToday(page, [{ id: 't1', content: 'First task' }, { id: 't2', content: 'Second task' }, { id: 't3', content: 'Third task' }]);
    const newCol = page.locator('.board-column.new');
    await expect(newCol.locator('.item-card')).toHaveCount(3);

    await touchDrag(page, newCol.locator('.item-card', { hasText: 'Third task' }), newCol.locator('.item-card', { hasText: 'First task' }));
    await expect(newCol.locator('.item-card .item-content')).toHaveText([/Third task/, /First task/, /Second task/]);

    await page.locator('.board-column.active').evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await touchDrag(page, newCol.locator('.item-card', { hasText: 'Second task' }), page.locator('.board-column.active .active-sub'));
    await expect(page.locator('.board-column.active .item-card', { hasText: 'Second task' })).toBeVisible();
    await expect(page.locator('body')).not.toHaveClass(/touch-drag-active/);
    expect((await storedItems(page)).find((i) => i.id === 't2').boardColumn).toBe('active');
  });

  test('a short touch that never passes the drag threshold moves nothing', async ({ page }) => {
    await seedToday(page, [{ id: 't1', content: 'First task' }]);
    const card = page.locator('.board-column.new .item-card', { hasText: 'First task' });
    const a = (await card.boundingBox())!;
    await card.evaluate((el, p) => {
      const fire = (type: string, dx: number) => el.dispatchEvent(new PointerEvent(type, {
        bubbles: true, pointerId: 3, pointerType: 'touch', clientX: p.x + dx, clientY: p.y,
      }));
      fire('pointerdown', 0); fire('pointermove', 5); fire('pointerup', 5);
    }, { x: a.x + a.width / 2, y: a.y + 12 });
    await expect(card).toBeVisible();
    await expect(card).not.toHaveClass(/dragging/);
  });
});

test.describe('Phone week strip', { tag: ['@phone', '@calendar'] }, () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('tapping a day opens it; the week arrows scroll the strip', async ({ page }) => {
    await seedToday(page, [{ id: 't1', content: 'Today task' }]);
    const strip = page.locator('#week-strip');
    await expect(strip).toBeVisible();
    const selected = strip.locator('.week-day.selected');
    await expect(selected).toHaveClass(/today/);

    const tomorrow = await page.evaluate(() => {
      const d = new Date(); d.setDate(d.getDate() + 1);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    });
    await strip.locator(`.week-day[data-date-key="${tomorrow}"]`).click();
    await expect(strip.locator(`.week-day[data-date-key="${tomorrow}"]`)).toHaveClass(/selected/);
    await expect(page.locator('#add-editor-host .rich-editor')).toHaveAttribute('data-placeholder', 'Add a task for tomorrow…');
    await expect(page.locator('.item-card', { hasText: 'Today task' })).toHaveCount(0);

    const scrollLeft = () => strip.evaluate((el) => el.scrollLeft);
    const before = await scrollLeft();
    await page.locator('#week-next-btn').click();
    await expect.poll(scrollLeft).toBeGreaterThan(before + 100);
    const afterNext = await scrollLeft();
    await page.locator('#week-prev-btn').click();
    await page.locator('#week-prev-btn').click();
    await expect.poll(scrollLeft).toBeLessThan(afterNext - 100);
  });
});

test.describe('Project item archive', { tag: ['@projects'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('archive moves a project task to Archived and unarchive brings it back', async ({ page }) => {
    await seedProjectSpace(page);
    await openSeededProjectTab(page, 'Alpha Project', 'tasks');
    const live = page.locator('#project-tasks-list .project-task-card', { hasText: 'Alpha task' });
    await cardButton(live, 'archive').click();
    await expect(live).toHaveCount(0);
    await expect(page.locator('#project-tasks-archive-wrap .project-archive-toggle')).toContainText('Archived (2)');
    expect((await storedProjects(page)).projects[0].tasks.find((t: { id: string }) => t.id === 'pt1').archived).toBe(true);

    await page.locator('#project-tasks-archive-wrap .project-archive-toggle').click();
    const archived = page.locator('#project-tasks-archive-wrap .project-task-card', { hasText: /^(?!.*Finished).*Alpha task/ });
    await cardButton(archived, 'unarchive').click();
    await expect(page.locator('#project-tasks-list .project-task-card', { hasText: 'Alpha task' }).first()).toBeVisible();
    await expect(page.locator('#project-tasks-archive-wrap .project-archive-toggle')).toContainText('Archived (1)');
    expect((await storedProjects(page)).projects[0].tasks.find((t: { id: string }) => t.id === 'pt1').archived).toBeFalsy();
  });
});

test.describe('Keyboard shortcuts 1.22.0', { tag: ['@board', '@calendar'] }, () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  const editor = (page: Page) => page.locator('#add-editor-host .rich-editor');
  const activeType = (page: Page) => page.locator('.type-btn.active[data-type]');
  const blur = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

  test('T starts a task and N a note, from the keyboard alone', async ({ page }) => {
    await openDesk(page);
    await blur(page);
    await page.keyboard.press('n');
    await expect(activeType(page)).toHaveAttribute('data-type', 'note');
    await expect(editor(page)).toBeFocused();
    await page.keyboard.type('Keyboard note');
    await page.keyboard.press('Control+Enter');
    await expect(page.locator('.item-card', { hasText: 'Keyboard note' })).toBeVisible();

    await blur(page);
    await page.keyboard.press('t');
    await expect(activeType(page)).toHaveAttribute('data-type', 'task');
    await expect(editor(page)).toBeFocused();
    await page.keyboard.type('Keyboard task with n and t');
    await expect(activeType(page)).toHaveAttribute('data-type', 'task');
    await page.keyboard.press('Control+Enter');
    await expect(page.locator('.task-card', { hasText: 'Keyboard task with n and t' })).toBeVisible();
  });

  test('[ and ] step through days, and Today comes back', async ({ page }) => {
    await openDesk(page);
    await blur(page);
    const title = page.locator('#date-title');
    const today = await title.textContent();
    await page.keyboard.press(']');
    await expect(editor(page)).toHaveAttribute('data-placeholder', 'Add a task for tomorrow…');
    await page.keyboard.press('[');
    await page.keyboard.press('[');
    await expect(editor(page)).toHaveAttribute('data-placeholder', 'Add a task for yesterday…');
    await page.keyboard.press(']');
    await expect(title).toHaveText(today || '');
  });

  test('shortcuts stay quiet while Options, Help, or a modifier is in play', async ({ page }) => {
    await openDesk(page);
    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.keyboard.press('n');
    await page.keyboard.press(']');
    await expect(activeType(page)).toHaveAttribute('data-type', 'task');
    await expect(editor(page)).toHaveAttribute('data-placeholder', 'Add a task for today…');
    await page.keyboard.press('Escape');
    await expect(page.locator('#density-popout')).toBeHidden();

    await page.locator('#help-btn').click();
    await page.locator('#help-modal-dismiss').focus();
    await page.keyboard.press('n');
    await expect(activeType(page)).toHaveAttribute('data-type', 'task');
    await page.keyboard.press('Escape');

    await blur(page);
    await page.keyboard.press('Alt+n');
    await page.keyboard.press('Control+]');
    await expect(activeType(page)).toHaveAttribute('data-type', 'task');
    await expect(editor(page)).toHaveAttribute('data-placeholder', 'Add a task for today…');
  });
});

test.describe('Shortcut hints and ? for Help 1.26.1', { tag: ['@board', '@docs', '@sidebar'] }, () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  const editor = (page: Page) => page.locator('#add-editor-host .rich-editor');
  const blur = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

  test('? opens Help scrolled to Keyboard shortcuts, and Esc closes it', async ({ page }) => {
    await openDesk(page);
    await blur(page);
    await page.keyboard.press('?');
    const help = page.locator('#help-modal');
    const section = page.locator('#help-shortcuts');
    await expect(help).toBeVisible();
    await expect(section).toHaveAttribute('open', '');
    await expect(section.locator('summary')).toBeFocused();
    await expect(section).toBeInViewport();
    await expect(section).toContainText('Open Help at this list');
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();

    await page.locator('#help-btn').click();
    await expect(help).toBeVisible();
    await expect(page.locator('#help-modal .help-modal-body')).toHaveJSProperty('scrollTop', 0);
    await page.locator('#help-modal-dismiss').click();
    await expect(help).toBeHidden();
  });

  test('? reopens the shortcuts section even after it was collapsed', async ({ page }) => {
    await openDesk(page);
    await page.locator('#help-btn').click();
    await page.locator('#help-shortcuts summary').click();
    await expect(page.locator('#help-shortcuts')).not.toHaveAttribute('open', '');
    await page.locator('#help-modal-dismiss').click();
    await blur(page);
    await page.keyboard.press('?');
    await expect(page.locator('#help-shortcuts')).toHaveAttribute('open', '');
  });

  test('? stays quiet while typing in the add box or with Options open', async ({ page }) => {
    await openDesk(page);
    await blur(page);
    await page.keyboard.press('t');
    await expect(editor(page)).toBeFocused();
    await page.keyboard.type('What?');
    await expect(editor(page)).toHaveText('What?');
    await expect(page.locator('#help-modal')).toBeHidden();
    await page.keyboard.press('Escape');

    await page.locator('#density-toggle').click();
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.keyboard.press('?');
    await expect(page.locator('#help-modal')).toBeHidden();
    await expect(page.locator('#density-popout')).toBeVisible();
  });

  test('the day arrows, Task, Note, and Add show their shortcut on hover and still work by click', async ({ page }) => {
    await openDesk(page);
    const prev = page.locator('#prev-day');
    const next = page.locator('#next-day');
    const task = page.locator('.type-btn[data-type="task"]');
    const note = page.locator('.type-btn[data-type="note"]');
    const add = page.locator('#add-btn');
    await expect(prev).toHaveAttribute('title', 'Previous day ( [ )');
    await expect(prev).toHaveAccessibleName('Previous day');
    await expect(next).toHaveAttribute('title', 'Next day ( ] )');
    await expect(task).toHaveAttribute('title', 'New task (T)');
    await expect(note).toHaveAttribute('title', 'New note (N)');
    await expect(add).toHaveAttribute('title', 'Add (Ctrl/Cmd + Enter)');
    await expect(page.locator('#help-btn')).toHaveAttribute('title', 'How to use this app (?)');

    await next.click();
    await expect(editor(page)).toHaveAttribute('data-placeholder', 'Add a task for tomorrow…');
    await prev.click();
    await expect(editor(page)).toHaveAttribute('data-placeholder', 'Add a task for today…');
    await note.click();
    await expect(page.locator('.type-btn.active[data-type]')).toHaveAttribute('data-type', 'note');
    await task.click();
    await expect(page.locator('.type-btn.active[data-type]')).toHaveAttribute('data-type', 'task');
    await editor(page).click();
    await page.keyboard.type('Hinted task');
    await add.click();
    await expect(page.locator('.task-card', { hasText: 'Hinted task' })).toBeVisible();
  });

  test('the account menu Help item shows the ? key and opens Help', async ({ page }) => {
    await openDesk(page);
    await page.locator('#account-menu-btn').click();
    const item = page.locator('#account-menu-help');
    await expect(item).toBeVisible();
    await expect(item.locator('kbd.account-menu-key')).toHaveText('?');
    await expect(item).toHaveAccessibleName('Help & shortcuts');
    await item.click();
    await expect(page.locator('#help-modal')).toBeVisible();
    await expect(page.locator('#account-menu')).toBeHidden();
  });
});

test.describe('Keyboard menus, add-box Esc, and phone toasts 1.22.0', { tag: ['@board', '@phone'] }, () => {
  const editor = (page: Page) => page.locator('#add-editor-host .rich-editor');
  const card = (page: Page) => page.locator('.item-card', { hasText: 'Keyboard menu task' });

  async function openSeeded(page: Page, viewport = { width: 1280, height: 800 }) {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date('2026-10-22T10:00:00'));
    await page.addInitScript(() => {
      if (localStorage.getItem('kb-seeded')) return;
      localStorage.setItem('kb-seeded', '1');
      const item = { id: 'k1', type: 'task', content: 'Keyboard menu task', completed: false, shelved: false, boardColumn: 'new', comments: [], tags: [], createdAt: '2026-10-22T09:00:00' };
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: { '2026-10-22': { date: '2026-10-22', items: [item] } }, deletedIds: {} }));
    });
    await openDesk(page);
  }

  test('the card ⋮ menu: Enter opens it on the first item, arrows move, Esc closes back to ⋮, and shortcuts work again', async ({ page }) => {
    await openSeeded(page);
    const more = card(page).locator('.card-overflow-btn');
    const menu = card(page).locator('.card-overflow-menu');
    await expect(more).toHaveAttribute('aria-haspopup', 'menu');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(menu).toBeVisible();
    await expect(menu).toHaveAttribute('role', 'menu');
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    const items = menu.getByRole('menuitem');
    await expect(items.first()).toBeFocused();
    await expect(items.first()).toHaveText('Start');
    await page.keyboard.press('ArrowDown');
    await expect(items.nth(1)).toBeFocused();
    await page.keyboard.press('End');
    await expect(items.last()).toBeFocused();
    await expect(items.last()).toHaveText('Delete');
    await page.keyboard.press('ArrowDown');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(items.last()).toBeFocused();
    await page.keyboard.press('Home');
    await expect(items.first()).toBeFocused();

    await page.keyboard.press('t');
    await expect(menu).toBeVisible();
    await expect(editor(page)).not.toBeFocused();

    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(card(page)).toBeVisible();

    await page.keyboard.press('n');
    await expect(editor(page)).toBeFocused();
    await expect(page.locator('.type-btn.active[data-type]')).toHaveAttribute('data-type', 'note');
  });

  test('the card ⋮ menu: picking an item with Enter runs it, and tabbing out closes the menu', async ({ page }) => {
    await openSeeded(page);
    const more = card(page).locator('.card-overflow-btn');
    const menu = card(page).locator('.card-overflow-menu');
    await more.focus();
    await page.keyboard.press('Enter');
    const count = await menu.getByRole('menuitem').count();
    for (let i = 0; i < count; i++) await page.keyboard.press('Tab');
    await expect(menu).toBeHidden();
    await expect(more).toHaveAttribute('aria-expanded', 'false');

    await more.focus();
    await page.keyboard.press('Enter');
    await expect(menu.getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('.board-column.active .item-card', { hasText: 'Keyboard menu task' })).toBeVisible();
    await expect(page.locator('.card-overflow-menu:not(.hidden)')).toHaveCount(0);
  });

  test('the card ⋮ menu still opens and closes with the mouse', async ({ page }) => {
    await openSeeded(page);
    const more = card(page).locator('.card-overflow-btn');
    const menu = card(page).locator('.card-overflow-menu');
    await more.click();
    await expect(menu).toBeVisible();
    await more.click();
    await expect(menu).toBeHidden();
    await more.click();
    await page.locator('#date-title').click();
    await expect(menu).toBeHidden();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
  });

  test('Esc leaves the add box and keeps the text, so ] changes the day', async ({ page }) => {
    await openSeeded(page);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('t');
    await expect(editor(page)).toBeFocused();
    await page.keyboard.type('Half typed');
    await page.keyboard.press('Escape');
    await expect(editor(page)).not.toBeFocused();
    await expect(editor(page)).toHaveText('Half typed');
    const title = page.locator('#date-title');
    const before = await title.textContent();
    await page.keyboard.press(']');
    await expect(title).not.toHaveText(before!);
    await expect(editor(page)).toHaveText('Half typed');
    await page.keyboard.press('[');
    await expect(title).toHaveText(before!);
    await page.keyboard.press('t');
    await expect(editor(page)).toBeFocused();
    await page.keyboard.press('Control+Enter');
    await expect(page.locator('.task-card', { hasText: 'Half typed' })).toBeVisible();
    await expect(editor(page)).toBeFocused();
  });

  test('on a phone, the offline message sits above the add bar instead of covering it', async ({ page }) => {
    await openSeeded(page, { width: 390, height: 844 });
    const toast = page.locator('#toast');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText('Working offline');
    const t = (await toast.boundingBox())!;
    const form = (await page.locator('#add-form').boundingBox())!;
    expect(t.y + t.height).toBeLessThanOrEqual(form.y);
  });

  test('on a phone (or a tablet in portrait), T, N, [ and ] work with the pinned add bar', async ({ page }) => {
    await openSeeded(page, { width: 700, height: 1000 });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('n');
    await expect(editor(page)).toBeFocused();
    await expect(page.locator('.type-btn.active[data-type]')).toHaveAttribute('data-type', 'note');
    await page.keyboard.press('Escape');
    await expect(editor(page)).not.toBeFocused();
    await page.keyboard.press('t');
    await expect(page.locator('.type-btn.active[data-type]')).toHaveAttribute('data-type', 'task');
    await page.keyboard.press('Escape');
    const title = page.locator('#date-title');
    const before = await title.textContent();
    await page.keyboard.press(']');
    await expect(title).not.toHaveText(before!);
    await page.keyboard.press('[');
    await expect(title).toHaveText(before!);
  });

  test('on a desktop, toasts keep their bottom corner spot', async ({ page }) => {
    await openSeeded(page);
    const toast = page.locator('#toast');
    await expect(toast).toBeVisible();
    const t = (await toast.boundingBox())!;
    expect(800 - (t.y + t.height)).toBeGreaterThanOrEqual(20);
    expect(800 - (t.y + t.height)).toBeLessThanOrEqual(28);
  });
});

test.describe('Account menu keyboard 1.22.0', { tag: ['@sidebar'] }, () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  const btn = (page: Page) => page.locator('#account-menu-btn');
  const menu = (page: Page) => page.locator('#account-menu');
  const visibleItems = (page: Page) => menu(page).locator('button:not(:disabled):visible');

  async function openWithKeyboard(page: Page) {
    await openDesk(page);
    await btn(page).focus();
    await page.keyboard.press('Enter');
    await expect(menu(page)).toBeVisible();
  }

  test('Enter opens it on Options; ↑ / ↓ / Home / End walk the visible items and wrap; Esc closes back to the button', async ({ page }) => {
    await openWithKeyboard(page);
    await expect(btn(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#account-menu-options')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#account-menu-help')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#account-menu-print')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#account-menu-whatsnew')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#export-btn')).toBeFocused();
    await page.keyboard.press('End');
    await expect(visibleItems(page).last()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#account-menu-options')).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(visibleItems(page).last()).toBeFocused();
    await page.keyboard.press('Home');
    await expect(page.locator('#account-menu-options')).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(menu(page)).toBeHidden();
    await expect(btn(page)).toBeFocused();
    await expect(btn(page)).toHaveAttribute('aria-expanded', 'false');
  });

  test('Esc closes an open Export list first, then the menu', async ({ page }) => {
    await openWithKeyboard(page);
    await page.locator('#export-btn').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#export-menu')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#export-desk-opt')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#export-all-opt')).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(page.locator('#export-menu')).toBeHidden();
    await expect(menu(page)).toBeVisible();
    await expect(page.locator('#export-btn')).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(menu(page)).toBeHidden();
    await expect(btn(page)).toBeFocused();
  });

  test('Enter on an item runs it, and tabbing out of the menu closes it', async ({ page }) => {
    await openWithKeyboard(page);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(menu(page)).toBeHidden();
    await expect(page.locator('#help-modal')).not.toHaveClass(/hidden/);
    await page.keyboard.press('Escape');
    await expect(page.locator('#help-modal')).toHaveClass(/hidden/);

    await btn(page).focus();
    await page.keyboard.press('Enter');
    await expect(menu(page)).toBeVisible();
    for (let i = 0; i < 20 && (await menu(page).isVisible()); i++) await page.keyboard.press('Tab');
    await expect(menu(page)).toBeHidden();
    await expect(btn(page)).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate(() => !!document.activeElement?.closest('#sidebar-account'))).toBe(false);
  });

  test('the mouse still opens it, and an outside click closes it', async ({ page }) => {
    await openDesk(page);
    await btn(page).click();
    await expect(menu(page)).toBeVisible();
    await btn(page).click();
    await expect(menu(page)).toBeHidden();
    await btn(page).click();
    await page.locator('#date-title').click();
    await expect(menu(page)).toBeHidden();
    await btn(page).click();
    await page.locator('#account-menu-options').click();
    await expect(page.locator('#density-popout')).toBeVisible();
  });
});

test.describe('Full screen option 1.22.0', { tag: ['@options'] }, () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  const isFull = (page: Page) => page.evaluate(() => !!document.fullscreenElement);
  const stored = (page: Page) => page.evaluate(() => localStorage.getItem('work-desk-fullscreen'));

  test('the toggle enters and leaves full screen and is remembered on this device', async ({ page }) => {
    await openDesk(page);
    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#fullscreen-toggle');
    const toggle = page.locator('#fullscreen-toggle');
    await expect(toggle).not.toBeChecked();
    await page.locator('label:has(#fullscreen-toggle)').click();
    await expect(toggle).toBeChecked();
    expect(await stored(page)).toBe('on');
    await expect.poll(() => isFull(page)).toBe(true);
    await expect(page.locator('#density-popout')).toBeVisible();

    await page.locator('label:has(#fullscreen-toggle)').click();
    await expect(toggle).not.toBeChecked();
    expect(await stored(page)).toBe('off');
    await expect.poll(() => isFull(page)).toBe(false);
  });

  test('when on, the first tap after launch goes full screen, and the next tap after leaving it goes back', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('work-desk-fullscreen', 'on'));
    await page.goto(DESK_URL);
    await expect(page.locator('#auth-offline-btn')).toBeVisible();
    expect(await isFull(page)).toBe(false);
    await page.locator('#auth-offline-btn').click();
    await expect.poll(() => isFull(page)).toBe(true);
    await page.evaluate(() => document.exitFullscreen());
    await expect.poll(() => isFull(page)).toBe(false);
    await page.locator('#date-title').click();
    await expect.poll(() => isFull(page)).toBe(true);
    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#fullscreen-toggle');
    await expect(page.locator('#fullscreen-toggle')).toBeChecked();
  });

  test('Reset Behavior turns it off', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('work-desk-fullscreen', 'on'));
    await openDesk(page);
    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#fullscreen-toggle');
    await backToOptionsList(page);
    await page.locator('[data-options-reset="behavior"]').click();
    await answerAppDialog(page);
    await expect.poll(() => stored(page)).toBe('off');
    await openOptionsSectionFor(page, '#fullscreen-toggle');
    await expect(page.locator('#fullscreen-toggle')).not.toBeChecked();
  });
});

test.describe('Column add box clears after Add 1.23.0', { tag: ['@board'] }, () => {
  const newColumn = (page: Page) => page.locator('.board-column.new');
  const cardsWith = (page: Page, text: string) => page.locator('.item-card', { hasText: text });
  const openDeskWithBoard = async (page: Page) => {
    await openDesk(page);
    await addTask(page, 'Board seed');
  };

  test('clicking Add clears the box and keeps it open; a second Add on the empty box adds nothing', async ({ page }) => {
    await openDeskWithBoard(page);
    await newColumn(page).locator('.col-add-btn').click();
    const input = newColumn(page).locator('.col-inline-input');
    await input.fill('Bug fixes from mobile');
    await newColumn(page).locator('.col-inline-btn.primary').click();
    await expect(cardsWith(page, 'Bug fixes from mobile')).toHaveCount(1);
    await expect(input).toBeVisible();
    await expect(input).toHaveValue('');

    await newColumn(page).locator('.col-inline-btn.primary').click();
    await expect(cardsWith(page, 'Bug fixes from mobile')).toHaveCount(1);
    await expect(input).toBeHidden();
  });

  test('Enter clears the box too, so two tasks in a row come out separately', async ({ page }) => {
    await openDeskWithBoard(page);
    await newColumn(page).locator('.col-add-btn').click();
    const input = newColumn(page).locator('.col-inline-input');
    await input.fill('First quick task');
    await input.press('Enter');
    await expect(input).toHaveValue('');
    await expect(input).toBeFocused();
    await input.fill('Second quick task');
    await input.press('Enter');
    await expect(cardsWith(page, 'First quick task')).toHaveCount(1);
    await expect(cardsWith(page, 'Second quick task')).toHaveCount(1);
    await expect(input).toHaveValue('');
  });

  test('Cancel closes the box without adding', async ({ page }) => {
    await openDeskWithBoard(page);
    await newColumn(page).locator('.col-add-btn').click();
    await newColumn(page).locator('.col-inline-input').fill('Never added');
    await newColumn(page).locator('.col-inline-btn.cancel').click();
    await expect(newColumn(page).locator('.col-inline-input')).toBeHidden();
    await expect(cardsWith(page, 'Never added')).toHaveCount(0);
  });
});

test.describe('Phone layout fixes 1.23.0', { tag: ['@phone', '@projects', '@sidebar'] }, () => {
  test.use({ viewport: { width: 390, height: 844 } });

  async function openProjectNote(page: Page) {
    await page.addInitScript(() => {
      if (localStorage.getItem('v1230-phone-seeded')) return;
      localStorage.setItem('v1230-phone-seeded', '1');
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      localStorage.setItem('work-desk-projects', JSON.stringify({ deletedIds: {}, projects: [
        { id: 'p1', name: 'RMA Processes', createdAt: '2026-10-13T09:00:00', tasks: [], notes: [
          { id: 'n1', type: 'note', content: '<p>Osight:</p><p>R1792279633438442</p>', archived: false, createdAt: '2026-10-17T09:00:00',
            comments: [{ id: 'c1', content: 'Called vendor', createdAt: '2026-10-18T09:00:00' }] },
        ] },
      ] }));
    });
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await page.locator('#tab-projects').click();
    await page.locator('.project-list-item', { hasText: 'RMA Processes' }).click();
    await expect(page.locator('#project-detail .project-item-card')).toBeVisible();
  }

  test('project note actions wrap inside the card, each on one line', async ({ page }) => {
    await openProjectNote(page);
    const card = page.locator('#project-detail .project-item-card').first();
    const box = (await card.boundingBox())!;
    const buttons = card.locator('.project-item-actions button');
    expect(await buttons.count()).toBeGreaterThanOrEqual(5);
    const rows = await buttons.evaluateAll((els) => els.map((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent, left: r.left, right: r.right, height: r.height, lineHeight: parseFloat(getComputedStyle(el).lineHeight) || r.height };
    }));
    for (const b of rows) {
      expect(b.right, `${b.text} stays inside the card`).toBeLessThanOrEqual(box.x + box.width + 0.5);
      expect(b.left, `${b.text} stays inside the card`).toBeGreaterThanOrEqual(box.x - 0.5);
      expect(b.height, `${b.text} is one line`).toBeLessThan(b.lineHeight * 1.8);
    }
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await card.locator('.project-item-actions button', { hasText: 'delete' }).click({ trial: true });
    await card.locator('.project-item-actions button', { hasText: /^archive$/ }).click();
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-projects')!).projects[0].notes[0].archived)).toBe(true);
  });

  test('desk tabs sit under Desk / Insights on a phone, and each still switches', async ({ page }) => {
    await openDesk(page);
    const desk = (await page.locator('#tab-desk').boundingBox())!;
    const insights = (await page.locator('#tab-insights').boundingBox())!;
    const work = (await page.locator('#tab-work').boundingBox())!;
    const projects = (await page.locator('#tab-projects').boundingBox())!;
    expect(Math.abs(desk.y - insights.y)).toBeLessThan(1);
    expect(work.y).toBeGreaterThanOrEqual(desk.y + desk.height);
    expect(Math.abs(work.y - projects.y)).toBeLessThan(1);
    expect(work.x).toBeLessThan(desk.x + desk.width);

    await page.locator('#tab-personal').click();
    await expect(page.locator('#tab-personal')).toHaveClass(/active/);
    await page.locator('#tab-insights').click();
    await expect(page.locator('#tab-insights')).toHaveClass(/active/);
    await page.locator('#tab-desk').click();
    await page.locator('#tab-projects').click();
    await expect(page.locator('#tab-projects')).toHaveClass(/active/);
    await page.locator('#tab-work').click();
    await expect(page.locator('#tab-work')).toHaveClass(/active/);
  });

  test.describe('on a touch screen 1.23.1', () => {
    test.use({ hasTouch: true, isMobile: true });

    test('the search box spans the sidebar, and the scope chip floats inside it and still toggles', async ({ page }) => {
      await openDesk(page);
      const tabs = (await page.locator('.sidebar-tabs').boundingBox())!;
      const input = page.locator('#search-input');
      const box = (await input.boundingBox())!;
      expect(Math.abs(box.x - tabs.x)).toBeLessThan(1);
      expect(Math.abs(box.x + box.width - (tabs.x + tabs.width))).toBeLessThan(1);

      await input.tap();
      await input.fill('invite');
      const chip = page.locator('#search-scope-chip');
      await expect(chip).toHaveCSS('opacity', '1');
      const chipBox = (await chip.boundingBox())!;
      expect(chipBox.x).toBeGreaterThan(box.x);
      expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(box.x + box.width);
      expect(Math.abs(chipBox.y + chipBox.height / 2 - (box.y + box.height / 2))).toBeLessThan(2);
      await chip.tap();
      await expect(chip).toHaveClass(/active/);
      await expect(page.locator('#search-wrap')).toHaveClass(/scope-both/);
      expect(Math.abs((await input.boundingBox())!.width - box.width)).toBeLessThan(1);
    });
  });

  test('on a tablet the tabs stay on one row', async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 1000 });
    await openDesk(page);
    const desk = (await page.locator('#tab-desk').boundingBox())!;
    const work = (await page.locator('#tab-work').boundingBox())!;
    expect(Math.abs(work.y - desk.y)).toBeLessThan(2);
    expect(work.x).toBeGreaterThan(desk.x + desk.width);
  });
});

test.describe('Tag chip labels are not clipped 1.24.1', { tag: ['@tags', '@board'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const LONG = 'averyveryverylongtagthatcannotpossiblyfitinonecolumn';
  const seed = () => JSON.stringify({ deletedIds: {}, days: { '2026-10-13': { date: '2026-10-13', items: [
    { id: 'g1', type: 'task', content: 'Look over the email for the DataStage migration meeting', completed: true, shelved: false, boardColumn: 'new', comments: [], tags: ['gsar'], createdAt: '2026-10-13T09:00:00' },
    { id: 'g2', type: 'task', content: 'Sprint demo prep', completed: false, shelved: false, boardColumn: 'active', comments: [], tags: ['ace', LONG], createdAt: '2026-10-13T09:00:00' },
  ] } } });

  for (const pos of ['row', 'actions', 'slim']) {
    test(`${pos}: the clip has room above and below the letters at a fractional offset, and the chip keeps its size`, async ({ page }) => {
      await open118(page, { 'work-desk-data-work': seed(), 'work-desk-tag-position': pos, 'work-desk-font-family': 'jetbrains', 'work-desk-theme': 'sea-glass' });
      await page.locator('.sprint-board').evaluate((el) => { (el as HTMLElement).style.marginTop = '0.55px'; });
      const labels = page.locator('.board-column .tag-chip .tag-chip-label');
      await expect(labels).toHaveCount(3);
      for (let i = 0; i < 3; i++) {
        const m = await labels.nth(i).evaluate((el) => {
          const chip = el.parentElement!;
          const cs = getComputedStyle(el);
          const before = chip.getBoundingClientRect();
          const labelBefore = el.getBoundingClientRect();
          el.style.padding = '0'; el.style.margin = '0';
          const after = chip.getBoundingClientRect();
          const textTop = el.getBoundingClientRect().top;
          el.style.padding = ''; el.style.margin = '';
          return { pad: parseFloat(cs.paddingTop), padBottom: parseFloat(cs.paddingBottom), overflow: cs.overflow,
            room: textTop - labelBefore.top, h: [before.height, after.height], y: [before.top, after.top] };
        });
        expect(m.overflow).toBe('hidden');
        expect(m.pad).toBeGreaterThanOrEqual(2);
        expect(m.padBottom).toBeGreaterThanOrEqual(2);
        expect(m.room).toBeGreaterThanOrEqual(2);
        expect(Math.abs(m.h[0] - m.h[1])).toBeLessThan(0.01);
        expect(Math.abs(m.y[0] - m.y[1])).toBeLessThan(0.01);
      }
    });
  }

  test('a tag too long for the card still ends in an ellipsis', async ({ page }) => {
    await open118(page, { 'work-desk-data-work': seed(), 'work-desk-tag-position': 'actions' });
    const label = page.locator('.tag-chip[data-tag="' + LONG + '"] .tag-chip-label');
    await expect(label).toBeVisible();
    const fit = await label.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, to: getComputedStyle(el).textOverflow }));
    expect(fit.to).toBe('ellipsis');
    expect(fit.sw).toBeGreaterThan(fit.cw);
  });
});

test.describe('Seasonal themes on a phone 1.24.0', { tag: ['@phone', '@themes'] }, () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the Season tab fits the sheet, three across, and a tap recolors the status bar', async ({ page }) => {
    await openDesk(page);
    await page.locator('#mobile-menu-btn').tap();
    await page.locator('#mobile-menu-options').tap();
    await expect(page.locator('#options-pane-themes')).toBeVisible();
    await page.locator('.theme-filter-btn[data-theme-filter="seasonal"]').tap();
    await expect(page.locator('.theme-filter-btn[data-theme-filter="seasonal"]')).toHaveClass(/active/);
    const pane = (await page.locator('#options-pane-themes').boundingBox())!;
    const swatches = page.locator('#customize-theme-grid .theme-swatch');
    await expect(swatches).toHaveCount(12);
    for (let i = 0; i < 12; i++) {
      const box = (await swatches.nth(i).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(pane.x - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
    }
    const firstRow = await swatches.evaluateAll((els) => els.slice(0, 3).map((el) => Math.round(el.getBoundingClientRect().top)));
    expect(new Set(firstRow).size).toBe(1);
    const red = page.locator('#customize-theme-grid .theme-swatch[data-theme-id="red-maple"]');
    await red.scrollIntoViewIfNeeded();
    await red.tap();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'red-maple');
    await expect.poll(() => page.locator('meta[name="theme-color"]').getAttribute('content')).toBe('#2e1009');
  });
});

// ── 1.25.0 theme picker and Options layout ─────────────────────────────
test.describe('Theme picker 1.25.0', { tag: ['@themes', '@options'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const popout = (page: Page) => page.locator('#density-popout');
  const tile = (page: Page, id: string) => page.locator(`#customize-theme-grid .theme-swatch[data-theme-id="${id}"]`);
  const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key);

  async function openThemes(page: Page, seed: Record<string, string> = {}) {
    await page.addInitScript((s) => {
      if (localStorage.getItem('tp-seeded')) return;
      localStorage.setItem('tp-seeded', '1');
      for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v);
    }, seed);
    await openDesk(page);
    await page.locator('#density-toggle').click();
    await expect(page.locator('#options-pane-themes')).toBeVisible();
  }

  test('search hides the tiers, groups results by tier and family, ignores accents, and Esc clears it before closing', async ({ page }) => {
    await openThemes(page);
    const search = page.locator('#theme-search');
    await search.click();
    await search.fill('rosé');
    await expect(page.locator('#theme-head')).toHaveClass(/searching/);
    await expect(page.locator('.theme-filter-group')).toBeHidden();
    await expect(page.locator('#theme-pins .theme-pin')).toHaveCount(0);
    for (const id of ['rose-pine-dawn', 'rose-pine', 'rose-pine-moon']) await expect(tile(page, id)).toBeVisible();
    await expect(page.locator('#customize-theme-grid .theme-family-label').first()).toHaveText(/^(Light|Dim|Dark|Season) · /);

    await search.fill('warm');
    await expect(page.locator('#customize-theme-grid .theme-family-label').first()).toContainText('Warm');
    await search.fill('zzzz');
    await expect(page.locator('#customize-theme-grid .theme-picker-note')).toHaveText('No themes match “zzzz”.');
    await expect(page.locator('#customize-theme-grid .theme-swatch')).toHaveCount(0);

    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('.theme-filter-group')).toBeVisible();
    await expect(page.locator('#customize-theme-grid .theme-swatch')).toHaveCount(44);
    await search.press('Escape');
    await expect(popout(page)).toBeHidden();
  });

  test('search finds custom themes and a tier word, and reopening Options starts with an empty search', async ({ page }) => {
    await openThemes(page, { 'work-desk-custom-themes': JSON.stringify([{ id: 'custom-1', name: 'Quayside', bg: '#f0f0f0', surface: '#ffffff', sidebar: '#123456', accent: '#3366cc', text: '#111111' }]) });
    await page.locator('#theme-search').fill('quay');
    await expect(page.locator('#customize-theme-grid .theme-swatch[data-theme-id="custom-1"]')).toBeVisible();
    await expect(page.locator('#customize-theme-grid .theme-family-label')).toHaveText('Custom · Your themes');
    await page.locator('#theme-search').fill('dim');
    await expect(page.locator('#customize-theme-grid .theme-swatch')).toHaveCount(44);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(popout(page)).toBeHidden();
    await page.locator('#theme-search').evaluate((el: HTMLInputElement) => { el.value = 'stale'; });
    await page.locator('#density-toggle').click();
    await expect(page.locator('#theme-search')).toHaveValue('');
  });

  test('family headings group each tier, and every tile is a labelled radio', async ({ page }) => {
    await openThemes(page);
    await expect(page.locator('#customize-theme-grid .theme-family-label').first()).toHaveText('Cool');
    const grid = page.locator('#customize-theme-grid .theme-picker-grid').first();
    await expect(grid).toHaveAttribute('role', 'radiogroup');
    await expect(grid).toHaveAttribute('aria-label', 'Cool');
    const current = tile(page, '');
    await expect(current).toHaveAttribute('role', 'radio');
    await expect(current).toHaveAttribute('aria-checked', 'true');
    await expect(current).toHaveAttribute('tabindex', '0');
    await expect(page.locator('#customize-theme-grid .theme-swatch[tabindex="0"]')).toHaveCount(1);
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await expect(page.locator('#customize-theme-grid .theme-swatch[tabindex="0"]')).toHaveCount(1);
  });

  test('the star pins a theme (round trip), survives reload, and keeps Options open', async ({ page }) => {
    await openThemes(page);
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    const wrap = page.locator('#customize-theme-grid .theme-tile-wrap', { has: page.locator('.theme-swatch[data-theme-id="nord"]') });
    const star = wrap.locator('.theme-star');
    await wrap.hover();
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    await expect(star).toHaveAttribute('aria-label', /Star Nord/);
    await star.click();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('#customize-theme-grid .theme-star[data-star-id="nord"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#theme-pins .theme-pin[data-theme-id="nord"]')).toBeVisible();
    expect(await stored(page, 'work-desk-theme'), 'starring previews but never picks').toBeNull();
    expect(JSON.parse((await stored(page, 'work-desk-theme-stars'))!)).toEqual(['nord']);

    await page.reload();
    await dismissAuthModal(page);
    await page.locator('#density-toggle').click();
    await expect(page.locator('#theme-pins .theme-pin[data-theme-id="nord"]')).toBeVisible();
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await page.locator('#customize-theme-grid .theme-star[data-star-id="nord"]').click();
    await expect(page.locator('#theme-pins .theme-pin[data-theme-id="nord"]')).toHaveCount(0);
    expect(JSON.parse((await stored(page, 'work-desk-theme-stars'))!)).toEqual([]);
  });

  test('picks fill the recent list (last 3), and a pinned chip applies its theme', async ({ page }) => {
    await openThemes(page);
    for (const [tier, id] of [['dark', 'nord'], ['dark', 'dracula'], ['light', 'retro'], ['dark', 'monokai']] as const) {
      if (!(await popout(page).isVisible())) await page.locator('#density-toggle').click();
      await page.locator(`.theme-filter-btn[data-theme-filter="${tier}"]`).click();
      await tile(page, id).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', id);
    }
    expect(JSON.parse((await stored(page, 'work-desk-theme-recent'))!)).toEqual(['monokai', 'retro', 'dracula']);
    await page.locator('#density-toggle').click();
    await expect(page.locator('#theme-pins .theme-pin:not(.theme-pin-more)')).toHaveText(['Monokai', 'Retro', 'Dracula']);
    await page.locator('#theme-pins .theme-pin[data-theme-id="retro"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'retro');
    await expect(popout(page)).toBeHidden();
  });

  test('a long pinned row stays on one line behind "+N more", which opens the Pinned view', async ({ page }) => {
    const stars = ['nord', 'dracula', 'monokai', 'one-dark', 'kanagawa', 'rose-pine', 'phosphor', 'everforest-dark', 'catppuccin-frappe', 'gruvbox-mid'];
    await openThemes(page, { 'work-desk-theme-stars': JSON.stringify(stars) });
    const more = page.locator('#theme-pins .theme-pin-more');
    await expect(more).toBeVisible();
    await expect(more).toHaveText(/^\+\d+ more$/);
    const tops = await page.locator('#theme-pins .theme-pin:visible').evaluateAll((els) => [...new Set(els.map((e) => (e as HTMLElement).offsetTop))]);
    expect(tops).toHaveLength(1);
    await more.click();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('#customize-theme-grid .theme-family-label')).toHaveText('Current, starred and recent');
    await expect(page.locator('#customize-theme-grid .theme-swatch')).toHaveCount(11);
    await expect(page.locator('#theme-pins .theme-pin')).toHaveCount(0);
    await expect(page.locator('.theme-filter-btn.active')).toHaveCount(0);
    await expect(page.locator('#customize-theme-grid .theme-picker-note')).toContainText('Star a theme');
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await expect(page.locator('#theme-pins .theme-pin-more')).toBeVisible();
  });

  test('hovering a tile previews it on the desk; leaving, Esc or closing puts the saved theme back', async ({ page }) => {
    await openThemes(page);
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await tile(page, 'monokai').hover();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'monokai');
    expect(await stored(page, 'work-desk-theme')).toBeNull();
    await page.locator('#theme-search').hover();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'monokai');

    await tile(page, 'dracula').hover();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dracula');
    await page.keyboard.press('Escape');
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dracula');
    await expect(popout(page)).toBeVisible();

    await tile(page, 'nord').hover();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
    await page.mouse.click(20, 880);
    await expect(popout(page)).toBeHidden();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'nord');
  });

  test('Options opening under a resting cursor does not start a preview, so one Esc closes it', async ({ page }) => {
    await openThemes(page);
    const saved = await page.locator('html').getAttribute('data-theme');
    await tile(page, 'paper').hover();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(popout(page)).toBeHidden();
    await page.locator('#density-toggle').focus();
    await page.keyboard.press('Enter');
    await expect(popout(page)).toBeVisible();
    await expect(tile(page, 'paper')).toBeVisible();
    await page.waitForTimeout(200);
    expect(await page.locator('html').getAttribute('data-theme')).toBe(saved);
    await page.keyboard.press('Escape');
    await expect(popout(page)).toBeHidden();
  });

  test('keyboard: ↓ from search reaches the tiles, arrows move, S stars, Enter picks', async ({ page }) => {
    await openThemes(page);
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await page.locator('#theme-search').focus();
    await page.keyboard.press('ArrowDown');
    const first = page.locator('#customize-theme-grid .theme-swatch').first();
    await expect(first).toBeFocused();
    const firstId = (await first.getAttribute('data-theme-id'))!;
    await expect(page.locator('html')).toHaveAttribute('data-theme', firstId);
    await page.keyboard.press('ArrowRight');
    const second = page.locator('#customize-theme-grid .theme-swatch').nth(1);
    await expect(second).toBeFocused();
    await expect(second).toHaveAttribute('tabindex', '0');
    await page.keyboard.press('End');
    await expect(page.locator('#customize-theme-grid .theme-swatch').last()).toBeFocused();
    await page.keyboard.press('Home');
    await expect(first).toBeFocused();
    await page.keyboard.press('ArrowDown');
    const below = page.locator('#customize-theme-grid .theme-swatch:focus');
    const id = (await below.getAttribute('data-theme-id'))!;
    expect(id).not.toBe(firstId);
    await page.keyboard.press('s');
    await expect(page.locator(`#customize-theme-grid .theme-star[data-star-id="${id}"]`)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(`#customize-theme-grid .theme-swatch[data-theme-id="${id}"]`)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme', id);
    expect(await stored(page, 'work-desk-theme')).toBe(id);
  });

  test('+ New theme starts from the current theme and the Custom tab names the count', async ({ page }) => {
    await openThemes(page, { 'work-desk-theme': 'nord' });
    await page.locator('.theme-filter-btn[data-theme-filter="custom"]').click();
    await expect(page.locator('.custom-count')).toHaveText('0 / 5');
    await expect(page.locator('#custom-theme-panel .theme-picker-note')).toContainText('New themes start from Nord');
    await page.locator('.custom-add-tile').click();
    await expect(page.locator('.custom-editor-name')).toHaveValue('My Nord');
    await expect(page.locator('.custom-editor input[aria-label="Background hex"]')).toHaveValue(/^#[0-9a-f]{6}$/i);
    await expect(page.locator('.custom-mode-btn.active')).toHaveText('Dark');
    await page.locator('.custom-mode-btn', { hasText: 'Light' }).click();
    await expect(page.locator('.custom-mode-btn.active')).toHaveText('Light');
    await expect(popout(page)).toBeVisible();
    await page.locator('.custom-btn-primary').click();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('.custom-swatch-wrap .theme-swatch.active')).toContainText('My Nord');
    await page.locator('.custom-add-tile').click();
    await expect(page.locator('.custom-editor-name')).toHaveValue('My Nord copy');
  });

  test('Options sits clear of a right-hand sidebar and below a top bar', async ({ page }) => {
    await openThemes(page, { 'work-desk-sidebar-position': 'right' });
    let box = (await popout(page).boundingBox())!;
    const sidebar = (await page.locator('.sidebar').boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(sidebar.x);
    expect(box.width).toBe(560);
    await page.keyboard.press('Escape');
    await page.evaluate(() => localStorage.setItem('work-desk-sidebar-position', 'top'));
    await page.reload();
    await dismissAuthModal(page);
    await page.locator('#density-toggle').click();
    box = (await popout(page).boundingBox())!;
    const bar = (await page.locator('.sidebar').boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(bar.y + bar.height);
    expect(box.y + box.height).toBeLessThanOrEqual(900);
    await page.keyboard.press('Escape');
    await page.evaluate(() => localStorage.setItem('work-desk-sidebar-position', 'bottom'));
    await page.reload();
    await dismissAuthModal(page);
    await page.locator('#density-toggle').click();
    box = (await popout(page).boundingBox())!;
    const bottomBar = (await page.locator('.sidebar').boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(bottomBar.y);
  });
});

test.describe('Options two-column layout 1.25.0', { tag: ['@options'] }, () => {
  const popout = (page: Page) => page.locator('#density-popout');
  const row = (page: Page, id: string) => page.locator(`.options-row[data-options-open="${id}"]`);
  const section = (page: Page, id: string) => page.locator(`[data-options-section="${id}"]`);

  for (const [name, vp, width, list] of [['desktop 1440', { width: 1440, height: 900 }, 560, 200], ['wide tablet 1180', { width: 1180, height: 820 }, 480, 172]] as const) {
    test(`${name}: the list and the open section sit side by side; rows switch sections in place`, async ({ page }) => {
      await page.setViewportSize(vp);
      await openDesk(page);
      await page.locator('#density-toggle').click();
      expect((await popout(page).boundingBox())!.width).toBe(width);
      await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
      const pane = page.locator('#options-pane-appearance');
      await expect(pane).toHaveClass(/options-split/);
      await expect(row(page, 'card-layout')).toHaveAttribute('aria-current', 'true');
      await expect(section(page, 'card-layout')).toBeVisible();
      await expect(section(page, 'card-layout').locator('[data-options-back]')).toBeHidden();
      expect(Math.round((await row(page, 'card-layout').boundingBox())!.width)).toBeLessThanOrEqual(list);
      const listBox = (await row(page, 'card-layout').boundingBox())!;
      const secBox = (await section(page, 'card-layout').boundingBox())!;
      expect(secBox.x).toBeGreaterThan(listBox.x + listBox.width - 1);

      await row(page, 'typography').click();
      await expect(popout(page)).toBeVisible();
      await expect(section(page, 'typography')).toBeVisible();
      await expect(section(page, 'card-layout')).toBeHidden();
      await expect(row(page, 'typography')).toHaveAttribute('aria-current', 'true');
      await expect(row(page, 'card-layout')).not.toHaveAttribute('aria-current', 'true');
      await expect(row(page, 'card-layout')).toBeVisible();

      await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
      await expect(row(page, 'general')).toHaveAttribute('aria-current', 'true');
      await row(page, 'holidays').click();
      await expect(section(page, 'holidays')).toBeVisible();
      await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
      await expect(section(page, 'typography')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(popout(page)).toBeHidden();
    });
  }

  test('below 1024px the list opens one section at a time with ‹ Back', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 900 });
    await openDesk(page);
    await page.locator('#density-toggle').click();
    expect((await popout(page).boundingBox())!.width).toBe(420);
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await expect(page.locator('#options-pane-appearance')).not.toHaveClass(/options-split/);
    await expect(page.locator('#options-pane-appearance .options-section:not([hidden])')).toHaveCount(0);
    await row(page, 'typography').click();
    await expect(row(page, 'card-layout')).toBeHidden();
    await section(page, 'typography').locator('[data-options-back]').click();
    await expect(row(page, 'card-layout')).toBeVisible();
  });

  test('resizing across 1024px switches between the two layouts while open', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await openDesk(page);
    await page.locator('#density-toggle').click();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await expect(page.locator('#options-pane-behavior')).toHaveClass(/options-split/);
    await page.setViewportSize({ width: 900, height: 860 });
    await expect(page.locator('#options-pane-behavior')).not.toHaveClass(/options-split/);
    await page.setViewportSize({ width: 1280, height: 860 });
    await expect(page.locator('#options-pane-behavior')).toHaveClass(/options-split/);
    await expect(page.locator('#options-pane-behavior .options-section:not([hidden])')).toHaveCount(1);
  });
});

test.describe('Phone Options sheet 1.25.0', { tag: ['@options', '@phone', '@themes'] }, () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const popout = (page: Page) => page.locator('#density-popout');

  async function openSheet(page: Page) {
    await openDesk(page);
    await page.locator('#mobile-menu-btn').click();
    await page.locator('#mobile-menu-options').click();
    await expect(popout(page)).toBeVisible();
  }

  test('tabs sit at the bottom; Themes fills 75%, Appearance and Behavior share one height', async ({ page }) => {
    await openSheet(page);
    const nav = (await page.locator('.options-nav').boundingBox())!;
    const pane = (await page.locator('#options-pane-themes').boundingBox())!;
    expect(nav.y).toBeGreaterThan(pane.y);
    expect(Math.abs((await popout(page).boundingBox())!.height - 844 * 0.75)).toBeLessThan(2);
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').tap();
    const a = (await popout(page).boundingBox())!.height;
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').tap();
    const b = (await popout(page).boundingBox())!.height;
    expect(Math.abs(a - b)).toBeLessThan(2);
    expect(a).toBeLessThanOrEqual(844 * 0.75 + 1);
    expect((await page.locator('.options-nav').boundingBox())!.y).toBeGreaterThan((await page.locator('#options-pane-behavior .options-row').last().boundingBox())!.y);
  });

  test('a tap picks the theme and keeps the sheet open to try another', async ({ page }) => {
    await openSheet(page);
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').tap();
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="nord"]').tap();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('#theme-pins .theme-pin.active')).toHaveText('Nord');
    await expect(page.locator('#customize-theme-grid .theme-star[data-star-id="nord"]')).toHaveCSS('opacity', '0.45');
  });

  test('Android Back steps back one level (section, then editor), then closes the sheet', async ({ page }) => {
    await openSheet(page);
    await page.locator('.options-nav-btn[data-options-tab="appearance"]').tap();
    await page.locator('.options-row[data-options-open="typography"]').tap();
    await expect(page.locator('[data-options-section="typography"]')).toBeVisible();
    await page.goBack();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('[data-options-section="typography"]')).toBeHidden();
    await expect(page.locator('.options-row[data-options-open="typography"]')).toBeVisible();

    await page.locator('.options-nav-btn[data-options-tab="themes"]').tap();
    await page.locator('.theme-filter-btn[data-theme-filter="custom"]').tap();
    await page.locator('.custom-add-tile').tap();
    await expect(page.locator('.custom-editor')).toBeVisible();
    await page.goBack();
    await expect(page.locator('.custom-editor')).toHaveCount(0);
    await expect(popout(page)).toBeVisible();

    await page.goBack();
    await expect(popout(page)).toBeHidden();
    await expect(page).toHaveURL(/work-desk/);
    await expect(page.locator('#add-form')).toBeVisible();
  });

  test('closing the sheet with ✕ or Esc leaves no extra history entry behind', async ({ page }) => {
    await openSheet(page);
    const before = await page.evaluate(() => history.length);
    await page.keyboard.press('Escape');
    await expect(popout(page)).toBeHidden();
    await expect.poll(() => page.evaluate(() => history.state?.workDeskOptions ?? false)).toBe(false);
    expect(await page.evaluate(() => history.length)).toBeLessThanOrEqual(before);
  });

  test('the add box grows to about 4 lines, then scrolls, and the dock follows the keyboard inset', async ({ page }) => {
    await openDesk(page);
    const editor = page.locator('#desk-view .add-form .rich-editor.add-input');
    await editor.tap();
    await page.keyboard.type('one\ntwo\nthree\nfour\nfive\nsix\nseven');
    const box = await editor.evaluate((el) => ({ h: el.clientHeight, sh: el.scrollHeight, oy: getComputedStyle(el).overflowY, lh: parseFloat(getComputedStyle(el).lineHeight) }));
    expect(box.oy).toBe('auto');
    expect(box.sh).toBeGreaterThan(box.h);
    expect(box.h).toBeLessThan(box.lh * 5 + 20);
    await page.evaluate(() => document.documentElement.style.setProperty('--keyboard-inset', '300px'));
    const dock = page.locator('#desk-view .add-form');
    await expect.poll(async () => Math.round(844 - ((await dock.boundingBox())!.y + (await dock.boundingBox())!.height))).toBeGreaterThanOrEqual(299);
  });
});

// ── Vacations 1.26.0 ────────────────────────────────────────────────────
test.describe('Calendar marks told apart on every theme 1.26.1', { tag: ['@calendar', '@themes'] }, () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  async function openCal(page: Page, theme = '') {
    await page.clock.setFixedTime(new Date('2026-11-18T10:00:00'));
    await page.addInitScript((t) => {
      if (localStorage.getItem('marks-seeded')) return;
      localStorage.setItem('marks-seeded', '1');
      if (t) localStorage.setItem('work-desk-theme', t);
      localStorage.setItem('work-desk-auto-carry-forward', 'false');
      localStorage.setItem('work-desk-vacations', JSON.stringify([{ start: '2026-11-26', end: '2026-11-30', label: 'Trip' }]));
      const task = (id: string) => ({ id, type: 'task', content: id, completed: false, boardColumn: 'new', comments: [], tags: [] });
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: {
        '2026-11-10': { date: '2026-11-10', items: [task('left open')] },
        '2026-11-19': { date: '2026-11-19', items: [task('upcoming')] },
      }, deletedIds: {} }));
    }, theme);
    await openDesk(page);
    await expect(page.locator('#sidebar-calendar .cal-legend')).toBeVisible();
  }

  const marks = (page: Page) => page.evaluate(() => {
    const cs = getComputedStyle(document.getElementById('sidebar-calendar')!);
    const v = (n: string) => cs.getPropertyValue(n).trim();
    return { items: v('--cal-items'), open: v('--cal-open'), holiday: v('--cal-holiday'), vacation: v('--cal-vacation'), vacationDate: v('--cal-vacation-date') };
  });

  test('every theme: Has items, Left open, and Holiday read on the sidebar, look different, and dates on the vacation band read', async ({ page }) => {
    await openCal(page);
    const failures = await page.evaluate(async () => {
      const w = window as unknown as { eval: (s: string) => any };
      const themes: Array<{ id: string }> = w.eval('THEMES');
      const contrast = w.eval('contrastRatio'), distance = w.eval('tagShadeDistance'), toHex = w.eval('cssColorToHex');
      const cal = document.getElementById('sidebar-calendar')!;
      const out: string[] = [];
      for (const { id } of themes) {
        document.documentElement.setAttribute('data-theme', id);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const cs = getComputedStyle(cal);
        const m = Object.fromEntries(['items', 'open', 'holiday', 'vacation', 'vacation-date'].map(k => [k, cs.getPropertyValue(`--cal-${k}`).trim()]));
        const side = toHex(getComputedStyle(document.querySelector('.sidebar')!).backgroundColor);
        if (Object.values(m).some(x => !/^#[0-9a-f]{6}$/.test(x))) { out.push(`${id}: missing marks`); continue; }
        for (const k of ['items', 'open', 'holiday']) if (contrast(m[k], side) < 3) out.push(`${id}: ${k} ${contrast(m[k], side).toFixed(2)}:1`);
        if (contrast(m['vacation-date'], m.vacation) < 3) out.push(`${id}: dates on the band`);
        if (contrast(m.holiday, m.vacation) < 3) out.push(`${id}: holiday on the band`);
        const gap = Math.min(distance(m.items, m.open), distance(m.items, m.holiday), distance(m.open, m.holiday));
        if (gap < 0.1) out.push(`${id}: two marks alike (${gap.toFixed(3)})`);
        const legend = (sel: string) => toHex(getComputedStyle(cal.querySelector(sel)!).backgroundColor);
        if (legend('.cal-legend-dot:not(.holiday)') !== m.items || legend('.cal-legend-badge') !== m.open || legend('.cal-legend-dot.holiday') !== m.holiday) out.push(`${id}: legend doesn't use the marks`);
      }
      return out;
    });
    expect(failures).toEqual([]);
  });

  test('Everforest, picked in Options: Left open switches to Everforest red on the legend and the day badge', async ({ page }) => {
    await openCal(page);
    await page.locator('#density-toggle').click();
    await page.locator('.theme-filter-btn[data-theme-filter="dark"]').click();
    await page.locator('#customize-theme-grid .theme-swatch[data-theme-id="everforest-dark"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'everforest-dark');
    await expect(page.locator('#density-popout')).toBeHidden();
    await expect(page.locator('#sidebar-calendar .cal-legend-badge')).toHaveCSS('background-color', 'rgb(230, 126, 128)');
    const badge = page.locator('#sidebar-calendar .cal-day-badge').first();
    await expect(badge).toHaveText('1');
    await expect(badge).toHaveCSS('color', 'rgb(230, 126, 128)');
    await expect(page.locator('#sidebar-calendar .cal-legend-dot.holiday')).toHaveCSS('background-color', 'rgb(167, 192, 128)');
  });

  test('Gruvbox keeps its amber Left open', async ({ page }) => {
    await openCal(page, 'gruvbox-dark');
    await expect(page.locator('#sidebar-calendar .cal-legend-badge')).toHaveCSS('background-color', 'rgb(251, 191, 36)');
    await expect(page.locator('#sidebar-calendar .cal-legend-dot.holiday')).toHaveCSS('background-color', 'rgb(254, 128, 25)');
  });

  test('Nord: sidebar text, calendar dates, and weekday labels are as readable as other themes (1.26.2)', async ({ page }) => {
    await openCal(page, 'nord');
    await expect(page.locator('#sidebar-calendar .cal-day:not(.other-month):not(.selected):not(.holiday):not(.vacation):not(.weekend)', { hasText: /^9$/ })).toHaveCSS('color', 'rgb(154, 164, 182)');
    await expect(page.locator('#sidebar-calendar .cal-weekday').first()).toHaveCSS('color', 'rgb(97, 110, 136)');
    const ratios = await page.evaluate(() => {
      const w = window as unknown as { eval: (s: string) => any };
      const contrast = w.eval('contrastRatio'), hex = w.eval('cssColorToHex');
      const side = hex(getComputedStyle(document.querySelector('.sidebar')!).backgroundColor);
      const of = (sel: string) => contrast(hex(getComputedStyle(document.querySelector(sel)!).color), side);
      return { weekday: of('#sidebar-calendar .cal-weekday'), legend: of('#sidebar-calendar .cal-legend') };
    });
    expect(ratios.weekday).toBeGreaterThanOrEqual(3);
    expect(ratios.legend).toBeGreaterThanOrEqual(3);
  });

  test('Nord keeps the calendar marks after a reload, and its vacation dates are readable', async ({ page }) => {
    await openCal(page, 'nord');
    const nord = await marks(page);
    expect(nord.open).toBe('#fbbf24');
    const weekend = page.locator('#sidebar-calendar .cal-day.vacation', { hasText: /^29/ });
    await expect(weekend).toHaveCSS('color', await page.evaluate((hex) => { const s = document.createElement('span'); s.style.color = hex; document.body.append(s); const c = getComputedStyle(s).color; s.remove(); return c; }, nord.vacationDate));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
    expect(await marks(page)).toEqual(nord);
  });

  test('a custom accent recomputes the marks: a gold accent moves Left open off amber, and clearing it brings amber back', async ({ page }) => {
    await openCal(page, 'nord');
    expect((await marks(page)).open).toBe('#fbbf24');
    await page.evaluate(() => document.documentElement.style.setProperty('--accent', '#f5c518'));
    await expect.poll(async () => (await marks(page)).open).not.toBe('#fbbf24');
    await page.evaluate(() => document.documentElement.style.removeProperty('--accent'));
    await expect.poll(async () => (await marks(page)).open).toBe('#fbbf24');
  });

  test('the marks stay on the sidebar calendar; the page root has none', async ({ page }) => {
    await openCal(page);
    const root = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--cal-holiday').trim());
    expect(root).toBe('');
    expect((await marks(page)).holiday).toMatch(/^#[0-9a-f]{6}$/);
  });
});

test.describe('Vacations 1.26.0', { tag: ['@options', '@calendar', '@recurring', '@insights'] }, () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  type Vac = { start: string; end: string; label: string };
  type Seed = { vacations?: Vac[]; templates?: object[]; days?: Record<string, unknown>; skipWeekends?: boolean };
  const TRIP: Vac = { start: '2026-12-21', end: '2027-01-04', label: 'Winter break' };

  async function openAt(page: Page, today: string, seed: Seed = {}) {
    await page.clock.setFixedTime(new Date(`${today}T10:00:00`));
    await page.addInitScript((s) => {
      if (localStorage.getItem('vac-seeded')) return;
      localStorage.setItem('vac-seeded', '1');
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: s.days || {}, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
      if (s.vacations) localStorage.setItem('work-desk-vacations', JSON.stringify(s.vacations));
      if (s.templates) localStorage.setItem('work-desk-recurring-work', JSON.stringify({ templates: s.templates, deletedIds: {} }));
      if (s.skipWeekends === false) localStorage.setItem('work-desk-streak-skip-weekends', 'false');
    }, seed);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
  }
  async function openHolidays(page: Page) {
    await page.locator('#density-toggle').click();
    await expect(popout(page)).toBeVisible();
    await page.locator('.options-nav-btn[data-options-tab="behavior"]').click();
    await page.locator('#options-pane-behavior [data-options-open="holidays"]').click();
    await expect(page.locator('#vacations-section')).toBeVisible();
  }
  const popout = (page: Page) => page.locator('#density-popout');
  const rows = (page: Page) => page.locator('#vacations-list .vacation-item');
  const stored = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-vacations') || '[]'));
  const calDay = (page: Page, longDate: string) => page.locator(`.sidebar-calendar .cal-day[title^="${longDate}"]`);

  test('add a range, get turned away for a blank, backward, or overlapping one, then remove it; the menu stays open', async ({ page }) => {
    await openAt(page, '2026-12-01');
    await openHolidays(page);
    await expect(page.locator('#vacations-list .custom-holidays-empty')).toHaveText('None added yet');
    await expect(page.locator('#vacations-section .options-new-tag')).toHaveText('New');

    await page.locator('#vacation-add-btn').click();
    await expect(page.locator('#toast')).toContainText('Pick the first and last day off');
    await expect(popout(page)).toBeVisible();

    await page.locator('#vacation-label').fill('Winter break');
    await page.locator('#vacation-start').fill('2026-12-21');
    await expect(page.locator('#vacation-end')).toHaveValue('2026-12-21');
    await expect(page.locator('#vacation-end')).toHaveAttribute('min', '2026-12-21');
    await page.locator('#vacation-end').fill('2027-01-04');
    await page.locator('#vacation-add-btn').click();
    await expect(popout(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).locator('.holiday-date')).toHaveText('Dec 21, 2026 – Jan 4, 2027');
    await expect(rows(page).locator('.vacation-days')).toHaveText('15 days');
    await expect(rows(page).locator('.holiday-label')).toHaveText('Winter break');
    for (const id of ['#vacation-label', '#vacation-start', '#vacation-end']) await expect(page.locator(id)).toHaveValue('');
    expect(await stored(page)).toEqual([TRIP]);
    await expect(page.locator('#options-pane-behavior [data-options-open="holidays"]')).toHaveAttribute('title', /1 vacation$/);

    await page.locator('#vacation-start').fill('2027-01-01');
    await page.locator('#vacation-end').fill('2027-01-10');
    await page.locator('#vacation-add-btn').click();
    await expect(page.locator('#toast')).toContainText('That overlaps Winter break (Dec 21, 2026 – Jan 4, 2027)');
    await expect(rows(page)).toHaveCount(1);

    await page.locator('#vacation-start').fill('2027-02-10');
    await page.locator('#vacation-end').fill('2027-02-01');
    await page.locator('#vacation-add-btn').click();
    await expect(page.locator('#toast')).toContainText('The last day off is before the first');
    await expect(rows(page)).toHaveCount(1);

    await page.locator('#vacation-label').fill('');
    await page.locator('#vacation-start').fill('2027-01-05');
    await page.locator('#vacation-end').fill('2027-01-05');
    await page.locator('#vacation-add-btn').click();
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).nth(1).locator('.vacation-days')).toHaveText('1 day');
    await expect(rows(page).nth(1).locator('.holiday-label')).toHaveText('(no label)');

    await rows(page).first().locator('.holiday-remove').click();
    await expect(popout(page)).toBeVisible();
    await rows(page).first().locator('.holiday-remove').click();
    await expect(popout(page)).toBeVisible();
    await expect(page.locator('#vacations-list .custom-holidays-empty')).toHaveText('None added yet');
    expect(await stored(page)).toEqual([]);
  });

  test('a past trip hides behind Show past; with only past trips it says No upcoming vacations', async ({ page }) => {
    await openAt(page, '2026-12-01', { vacations: [{ start: '2026-10-01', end: '2026-10-03', label: 'Fall trip' }, TRIP] });
    await openHolidays(page);
    await expect(rows(page)).toHaveCount(1);
    const past = page.locator('#vacations-list .custom-holidays-past-btn');
    await expect(past).toHaveText('Show past (1)');
    await past.click();
    await expect(popout(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).first()).toHaveClass(/is-past/);
    await expect(rows(page).first().locator('.holiday-date')).toHaveText('Oct 1 – 3, 2026');
    await page.locator('#vacations-list .custom-holidays-past-btn').click();
    await expect(page.locator('#vacations-list .custom-holidays-past-btn')).toHaveText('Show past (1)');
    await expect(rows(page)).toHaveCount(1);

    await rows(page).first().locator('.holiday-remove').click();
    await expect(page.locator('#vacations-list .custom-holidays-empty')).toHaveText('No upcoming vacations');
    await expect(rows(page)).toHaveCount(0);
    await page.locator('#vacations-list .custom-holidays-past-btn').click();
    await expect(rows(page)).toHaveCount(1);
  });

  test('adding a trip that already ended opens Show past so the new row is visible', async ({ page }) => {
    await openAt(page, '2026-12-01');
    await openHolidays(page);
    await page.locator('#vacation-start').fill('2026-11-02');
    await page.locator('#vacation-end').fill('2026-11-06');
    await page.locator('#vacation-add-btn').click();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toHaveClass(/is-past/);
    await expect(page.locator('#vacations-list .custom-holidays-past-btn')).toHaveText('Hide past');
  });

  test('Reset Behavior keeps vacations', async ({ page }) => {
    await openAt(page, '2026-12-01', { vacations: [TRIP] });
    await openHolidays(page);
    await page.locator('[data-options-reset="behavior"]').click();
    expect(await answerAppDialog(page)).toContain('Custom holidays and vacations are kept');
    expect(await stored(page)).toEqual([TRIP]);
    await expect(rows(page)).toHaveCount(1);
  });

  test('the calendar shades the trip as one band per week row, holidays keep their dot, and the legend adds Vacation', async ({ page }) => {
    await openAt(page, '2026-12-15', { vacations: [TRIP] });
    await expect(calDay(page, 'December 20, 2026')).not.toHaveClass(/vacation/);
    await expect(calDay(page, 'December 21, 2026')).toHaveClass(/vacation.*vac-start|vac-start.*vacation/);
    await expect(calDay(page, 'December 21, 2026')).toHaveAttribute('title', 'December 21, 2026 — Winter break');
    const xmas = calDay(page, 'December 25, 2026');
    await expect(xmas).toHaveClass(/holiday/);
    await expect(xmas).toHaveClass(/vacation/);
    await expect(xmas.locator('.cal-holiday-dot')).toHaveCount(1);
    await expect(xmas).toHaveAttribute('title', 'December 25, 2026 — Christmas Day · Winter break');
    await expect(page.locator('.sidebar-calendar .cal-legend .cal-legend-item').last()).toHaveText('Vacation');

    const shape = await page.evaluate(() => {
      const cells = [...document.querySelectorAll('.sidebar-calendar .cal-grid .cal-day')];
      const bad: string[] = [];
      cells.forEach((c, i) => {
        if (!c.classList.contains('vacation')) return;
        const prev = cells[i - 1], next = cells[i + 1];
        const startsRow = i % 7 === 0 || !prev?.classList.contains('vacation');
        const endsRow = i % 7 === 6 || !next?.classList.contains('vacation');
        if (startsRow !== c.classList.contains('vac-start') || endsRow !== c.classList.contains('vac-end')) bad.push(c.getAttribute('title')!);
      });
      const band = (t: string) => {
        const el = [...cells].find((c) => c.getAttribute('title')!.startsWith(t))!;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el, '::before');
        return { left: r.left, right: r.right, before: s.content, bg: s.backgroundColor, l: parseFloat(s.left), rt: parseFloat(s.right) };
      };
      return { bad, mid: band('December 23, 2026'), first: band('December 21, 2026') };
    });
    expect(shape.bad).toEqual([]);
    expect(shape.mid.before).toBe('""');
    expect(shape.mid.bg).not.toBe('rgba(0, 0, 0, 0)');
    expect(shape.mid.l).toBe(-1);
    expect(shape.mid.rt).toBe(-1);
    expect(shape.first.l).toBe(2);

    await calDay(page, 'December 23, 2026').click();
    await expect(calDay(page, 'December 23, 2026')).toHaveClass(/selected/);
    expect(await calDay(page, 'December 23, 2026').evaluate((el) => getComputedStyle(el, '::before').display)).toBe('none');

    await page.locator('.sidebar-calendar [aria-label="Previous month"]').click();
    await page.locator('.sidebar-calendar [aria-label="Previous month"]').click();
    await expect(page.locator('.sidebar-calendar .cal-legend')).not.toContainText('Vacation');
    await expect(page.locator('.sidebar-calendar .cal-day.vacation')).toHaveCount(0);
  });

  test('on a vacation day a Skip holidays template stays off the desk, and its next due is the day back', async ({ page }) => {
    const tpl = (id: string, content: string, extra: object = {}) =>
      ({ id, content, rule: 'daily', days: null, createdAt: '2026-12-01T09:00:00', lastInjectedDate: '2026-12-21', ...extra });
    await openAt(page, '2026-12-22', {
      vacations: [TRIP],
      templates: [tpl('skip', 'Standup notes', { skipHolidays: true }), tpl('keep', 'Water the plant')],
    });
    await expect(page.locator('.item-card', { hasText: 'Water the plant' })).toBeVisible();
    await expect(page.locator('.item-card', { hasText: 'Standup notes' })).toHaveCount(0);

    await page.locator('#recurring-btn').click();
    const modal = page.locator('#recurring-modal');
    await expect(modal).not.toHaveClass(/hidden/);
    const row = (text: string) => modal.locator('.recurring-template-item', { hasText: text });
    await expect(row('Standup notes').locator('.recurring-next-due')).toHaveText('Jan 5, 2027');
    await expect(row('Standup notes').locator('.recurring-skip-mark')).toHaveAttribute('title', 'Skips holidays and vacations');
    await expect(row('Water the plant').locator('.recurring-skip-mark')).toHaveCount(0);
  });

  test('Insights: weekdays on vacation keep the streak, even with weekend skipping off', async ({ page }) => {
    const done = (key: string) => ({ date: key, items: [{ id: `s-${key}`, type: 'task', content: `Done ${key}`, completed: true, shelved: false, boardColumn: 'active', createdAt: `${key}T09:00:00` }] });
    const days = Object.fromEntries(['2026-12-19', '2026-12-20', '2027-01-05', '2027-01-06'].map((k) => [k, done(k)]));
    await openAt(page, '2027-01-06', { vacations: [TRIP], days, skipWeekends: false });
    expect(await readStreaks(page)).toEqual({ current: 4, longest: 4 });
  });

  test('Insights: without the vacation, the same days break the streak', async ({ page }) => {
    const done = (key: string) => ({ date: key, items: [{ id: `s-${key}`, type: 'task', content: `Done ${key}`, completed: true, shelved: false, boardColumn: 'active', createdAt: `${key}T09:00:00` }] });
    const days = Object.fromEntries(['2026-12-19', '2026-12-20', '2027-01-05', '2027-01-06'].map((k) => [k, done(k)]));
    await openAt(page, '2027-01-06', { days, skipWeekends: false });
    expect(await readStreaks(page)).toEqual({ current: 2, longest: 2 });
  });

  test('Insights: Lingering Tasks leaves the trip out of how long a task has been open', async ({ page }) => {
    const days = {
      '2026-12-18': { date: '2026-12-18', items: [{ id: 'l1', type: 'task', content: 'Quarterly report', completed: false, shelved: false, boardColumn: 'active', createdAt: '2026-12-18T09:00:00' }] },
      '2027-01-06': { date: '2027-01-06', items: [{ id: 'd1', type: 'task', content: 'Inbox zero', completed: true, shelved: false, boardColumn: 'active', createdAt: '2027-01-06T09:00:00' }] },
    };
    await openAt(page, '2027-01-06', { vacations: [TRIP], days });
    await page.locator('#tab-insights').click();
    const card = page.locator('.lingering-card');
    await expect(card).toBeVisible();
    await expect(card.locator('.insight-task-row', { hasText: 'Quarterly report' })).toContainText('Open 4 days');
  });
});

// ── Awaiting reply 1.27.0 ──────────────────────────────────────────────
test.describe('Awaiting reply 1.27.0', { tag: ['@board', '@calendar', '@insights'] }, () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const TODAY = '2026-11-24';
  const t = (id: string, content: string, day: string, more: Record<string, unknown> = {}) => ({
    id, type: 'task', content, completed: false, shelved: false, boardColumn: 'new', comments: [], tags: [], createdAt: `${day}T09:00:00`, ...more,
  });
  const DAYS = {
    '2026-11-17': { date: '2026-11-17', items: [
      t('w-old', 'Budget approval', '2026-11-17', { boardColumn: 'active', awaiting: true, awaitingFrom: 'Priya', awaitingSince: '2026-11-17' }),
      t('o-old', 'Old open task', '2026-11-17'),
    ] },
    [TODAY]: { date: TODAY, items: [
      t('t1', 'Draft the IDS runbook', TODAY),
      t('t2', 'Ping vendor', TODAY, { boardColumn: 'active' }),
      t('w-now', 'Legal sign-off', TODAY, { boardColumn: 'active', awaiting: true, awaitingSince: TODAY }),
    ] },
  };

  async function openDesk(page: Page, days: Record<string, unknown> = DAYS) {
    await page.clock.setFixedTime(new Date(`${TODAY}T10:00:00`));
    await page.addInitScript((d) => {
      if (localStorage.getItem('await-seeded')) return;
      localStorage.setItem('await-seeded', '1');
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-data-work', JSON.stringify({ days: d, deletedIds: {} }));
      localStorage.setItem('work-desk-data-personal', JSON.stringify({ days: {}, deletedIds: {} }));
    }, days);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
  }
  const stored = (page: Page, id: string) => page.evaluate((itemId) => {
    const days = JSON.parse(localStorage.getItem('work-desk-data-work')!).days;
    for (const [key, day] of Object.entries(days) as [string, { items: { id: string }[] }][]) {
      const item = day.items.find((i) => i.id === itemId);
      if (item) return { key, ...item } as Record<string, unknown>;
    }
    return null;
  }, id);
  const section = (page: Page) => page.locator('.board-column.active .awaiting-section');
  const activeSection = (page: Page) => page.locator('.board-column.active .active-section');
  const calDay = (page: Page, label: string) => page.locator(`#sidebar-calendar .cal-day:not(.other-month)[aria-label^="${label}"]`);

  test('the Active column splits into Active and Awaiting reply sections like Completed / Shelved; awaiting cards are marked and named', async ({ page }) => {
    await openDesk(page);
    const active = page.locator('.board-column.active');
    await expect(active.locator('.board-column-header')).toHaveText(/^Active \/ Awaiting reply\s*1\s\/\s1$/i);
    await expect(active.locator('.col-subsection-label')).toHaveText(['Active (1)', 'Awaiting reply (1)']);
    await expect(activeSection(page).locator('.col-add-btn')).toBeVisible();
    const legal = section(page).locator('#item-w-now');
    await expect(legal).toHaveClass(/awaiting-card/);
    await expect(legal.locator('.awaiting-from')).toHaveCount(0);
    await expect(activeSection(page).locator('#item-t2')).toBeVisible();
    await expect(page.locator('#item-t2')).not.toHaveClass(/awaiting-card/);
    await expect(active).not.toHaveClass(/drop-zone/);
  });

  test('dragging over the Active list lights only the Active section; over Awaiting reply, only that section', async ({ page }) => {
    await openDesk(page);
    const cb = (await page.locator('#item-t1').boundingBox())!;
    await page.mouse.move(cb.x + cb.width * 0.4, cb.y + cb.height / 2);
    await page.mouse.down();
    await page.mouse.move(cb.x + cb.width * 0.4 + 15, cb.y + cb.height / 2 + 10, { steps: 4 });
    const over = async (sel: string) => {
      const b = (await page.locator(sel).boundingBox())!;
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 + 2, { steps: 2 });
    };
    await over('#item-t2');
    await expect(activeSection(page)).toHaveClass(/drag-over/);
    await expect(section(page)).not.toHaveClass(/drag-over/);
    await expect(page.locator('.board-column.active')).not.toHaveClass(/drag-over/);
    await over('.board-column.active .awaiting-section .awaiting-sub');
    await expect(section(page)).toHaveClass(/drag-over/);
    await expect(activeSection(page)).not.toHaveClass(/drag-over/);
    await over('#item-t2');
    await page.mouse.up();
    await expect(page.locator('#toast')).toContainText('Moved to Active');
    await expect(activeSection(page).locator('#item-t1')).toBeVisible();
    await expect(page.locator('.drag-over')).toHaveCount(0);
  });

  test('⋮ › Awaiting reply…: Cancel, Escape and an outside click change nothing; Mark awaiting moves the card with the name', async ({ page }) => {
    await openDesk(page);
    const entry = page.locator('#item-t1 .awaiting-entry');

    await (await openCardMenu(page, 'Draft the IDS runbook')).locator('button', { hasText: 'Awaiting reply…' }).click();
    await expect(entry).toBeVisible();
    await expect(entry.locator('.awaiting-entry-input')).toBeFocused();
    await expect(entry.locator('.awaiting-entry-input')).toHaveAttribute('placeholder', 'Who are you waiting on? (optional)');
    await expect(entry.getByRole('button', { name: 'Mark awaiting' })).toBeVisible();
    await entry.locator('.awaiting-entry-input').click();
    await expect(entry).toBeVisible();
    await entry.getByRole('button', { name: 'Cancel' }).click();
    await expect(entry).toHaveCount(0);
    expect((await stored(page, 't1'))!.awaiting).toBeUndefined();

    await (await openCardMenu(page, 'Draft the IDS runbook')).locator('button', { hasText: 'Awaiting reply…' }).click();
    await entry.locator('.awaiting-entry-input').fill('Nobody');
    await page.keyboard.press('Escape');
    await expect(entry).toHaveCount(0);
    await expect(page.locator('#item-t1')).toBeVisible();

    await (await openCardMenu(page, 'Draft the IDS runbook')).locator('button', { hasText: 'Awaiting reply…' }).click();
    await page.locator('.board-column.new .board-column-header').click();
    await expect(entry).toHaveCount(0);
    expect((await stored(page, 't1'))!.awaiting).toBeUndefined();

    await (await openCardMenu(page, 'Draft the IDS runbook')).locator('button', { hasText: 'Awaiting reply…' }).click();
    await entry.locator('.awaiting-entry-input').fill('  Laura  ');
    await entry.getByRole('button', { name: 'Mark awaiting' }).click();
    await expect(page.locator('#toast')).toContainText('Awaiting reply from Laura');
    const moved = section(page).locator('#item-t1');
    await expect(moved).toHaveClass(/awaiting-card/);
    await expect(moved.locator('.awaiting-from')).toHaveText('Waiting on Laura · since today');
    await expect(section(page).locator('.awaiting-sub')).toHaveText('Awaiting reply (2)');
    await expect(page.locator('.board-column.new .item-card')).toHaveCount(0);
    await expect(page.locator('.board-column.active .board-column-header .col-count')).toHaveText(/^1\s\/\s2$/);
    expect(await stored(page, 't1')).toMatchObject({ awaiting: true, awaitingFrom: 'Laura', awaitingSince: TODAY, boardColumn: 'active' });
    await expect(page.locator('#sidebar-calendar .cal-legend-awaiting')).toContainText('Awaiting reply · 3');
  });

  test('the who box lines up with the task text instead of running under the complete edge, in comfortable and compact', async ({ page }) => {
    await openDesk(page);
    const card = page.locator('#item-t1');
    const box = async (sel: string) => (await card.locator(sel).first().boundingBox())!;
    for (const density of ['comfortable', 'compact']) {
      await page.evaluate((d) => document.getElementById('desk-view')!.setAttribute('data-density', d), density);
      await (await openCardMenu(page, 'Draft the IDS runbook')).locator('button', { hasText: 'Awaiting reply…' }).click();
      const input = card.locator('.awaiting-entry-input');
      await expect(input).toBeFocused();
      await input.pressSequentially('Asif, John');
      const edge = await box('.complete-edge');
      const field = await box('.awaiting-entry-input');
      const text = await box('.item-content');
      expect(field.x, density).toBeGreaterThanOrEqual(edge.x + edge.width);
      expect(Math.abs(field.x - text.x), density).toBeLessThanOrEqual(1);
      await card.getByRole('button', { name: 'Cancel' }).click();
      await expect(card.locator('.awaiting-entry')).toHaveCount(0);
    }
  });

  test('⋮ on an awaiting card: no Start; Change who… edits the name, Enter saves, and Bring back returns it to Active', async ({ page }) => {
    await openDesk(page);
    let menu = await openCardMenu(page, 'Legal sign-off');
    await expect(menu.locator('button')).toHaveText(['Bring back', 'Add who…', 'Shelve', 'Send to Personal', 'Send to project…', 'Convert to note', 'Delete']);
    await menu.locator('button', { hasText: 'Add who…' }).click();
    const entry = page.locator('#item-w-now .awaiting-entry');
    await expect(entry.getByRole('button', { name: 'Save' })).toBeVisible();
    await entry.locator('.awaiting-entry-input').fill('Legal team');
    await entry.locator('.awaiting-entry-input').press('Enter');
    await expect(page.locator('#item-w-now .awaiting-from')).toHaveText('Waiting on Legal team · since today');
    await expect(page.locator('#toast')).not.toContainText('Awaiting reply from');

    menu = await openCardMenu(page, 'Legal sign-off');
    await menu.locator('button', { hasText: 'Change who…' }).click();
    await expect(entry.locator('.awaiting-entry-input')).toHaveValue('Legal team');
    await entry.locator('.awaiting-entry-input').fill('');
    await entry.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#item-w-now .awaiting-from')).toHaveCount(0);
    expect(await stored(page, 'w-now')).toMatchObject({ awaiting: true, awaitingSince: TODAY });
    expect((await stored(page, 'w-now'))!.awaitingFrom).toBeUndefined();

    menu = await openCardMenu(page, 'Legal sign-off');
    await menu.locator('button', { hasText: 'Bring back' }).click();
    await expect(page.locator('#toast')).toContainText('Moved to Active');
    await expect(activeSection(page).locator('#item-w-now')).toBeVisible();
    await expect(page.locator('#item-w-now')).not.toHaveClass(/awaiting-card/);
    await expect(section(page).locator('.column-empty-primary')).toHaveText('Nothing awaiting a reply');
    await expect(section(page).locator('.column-empty-hint')).toHaveText('Drop a task here while you wait on someone');
    await expect(section(page).locator('.awaiting-sub')).toHaveText('Awaiting reply (0)');
    expect((await stored(page, 'w-now'))!.awaiting).toBeUndefined();
  });

  test('dragging a card onto the Awaiting reply box marks it, without the Active column taking the drop', async ({ page }) => {
    await openDesk(page);
    const card = page.locator('#item-t1');
    const cb = (await card.boundingBox())!;
    await page.mouse.move(cb.x + cb.width * 0.4, cb.y + cb.height / 2);
    await page.mouse.down();
    await page.mouse.move(cb.x + cb.width * 0.4 + 15, cb.y + cb.height / 2 + 10, { steps: 4 });
    await section(page).scrollIntoViewIfNeeded();
    const sb = (await section(page).boundingBox())!;
    await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2, { steps: 10 });
    await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2 + 2, { steps: 2 });
    await expect(section(page)).toHaveClass(/drag-over/);
    await expect(page.locator('.board-column.active .active-section')).not.toHaveClass(/drag-over/);
    await page.mouse.up();
    await expect(page.locator('#toast')).toContainText('Awaiting reply');
    await expect(section(page).locator('#item-t1')).toBeVisible();
    expect(await stored(page, 't1')).toMatchObject({ awaiting: true, awaitingSince: TODAY });
    await expect(page.locator('.drag-over')).toHaveCount(0);
  });

  test('calendar: corner ticks and hover text on awaiting days; the legend count opens Insights at the card', async ({ page }) => {
    await openDesk(page);
    await expect(calDay(page, 'November 17, 2026').locator('.cal-day-await')).toHaveCount(1);
    await expect(calDay(page, 'November 17, 2026')).toHaveAttribute('aria-label', 'November 17, 2026, 1 left open, 1 awaiting reply');
    await expect(calDay(page, 'November 17, 2026')).toHaveAttribute('title', 'November 17, 2026 — 1 left open · 1 awaiting reply');
    await expect(calDay(page, 'November 24, 2026').locator('.cal-day-await')).toHaveCount(1);
    await expect(calDay(page, 'November 23, 2026').locator('.cal-day-await')).toHaveCount(0);
    const tick = await calDay(page, 'November 17, 2026').locator('.cal-day-await').evaluate((el) => getComputedStyle(el).borderTopColor);
    expect(tick).not.toBe('rgba(0, 0, 0, 0)');

    const count = page.locator('#sidebar-calendar .cal-legend-awaiting');
    await expect(count).toHaveText('Awaiting reply · 2');
    await expect(count).toHaveAttribute('aria-label', '2 tasks awaiting a reply. Open them in Insights');
    await count.click();
    await expect(page.locator('#insights-view')).toBeVisible();
    const card = page.locator('#insights-awaiting');
    await expect(card).toBeInViewport();
    await expect(card).toHaveClass(/insight-flash/);
    await expect(card.locator('.insight-card-title')).toHaveText('Awaiting a Reply');
    await expect(card.locator('.carryover-hint')).toHaveText("You can't close these until they get back to you");
    await expect(card.locator('.insight-task-meta')).toHaveText(['Since Nov 17 · 7 days ago · Priya', 'Since Nov 24 · today']);
  });

  test('Insights: Bring back keeps Insights open and updates the count; Open jumps to the day; the last one leaves no card or count', async ({ page }) => {
    await openDesk(page);
    await page.locator('#tab-insights').click();
    const card = page.locator('#insights-awaiting');
    await card.locator('.insight-task-row[data-item-id="w-now"] .insight-task-btn.bring-back').click();
    await expect(page.locator('#toast')).toContainText('Moved to Active');
    await expect(page.locator('#insights-view')).toBeVisible();
    await expect(card.locator('.insight-task-row')).toHaveCount(1);
    await expect(page.locator('#sidebar-calendar .cal-legend-awaiting')).toHaveText('Awaiting reply · 1');

    await card.locator('.insight-task-row[data-item-id="w-old"] .insight-task-btn.open').click();
    await expect(page.locator('#insights-view')).toBeHidden();
    await expect(page.locator('#item-w-old')).toHaveClass(/search-highlight/);
    await expect(calDay(page, 'November 17, 2026')).toHaveClass(/selected/);

    await page.locator('#tab-insights').click();
    await page.locator('#insights-awaiting .insight-task-row[data-item-id="w-old"] .insight-task-btn.bring-back').click();
    await expect(page.locator('#toast')).toContainText('Task brought back to today');
    await expect(page.locator('#insights-awaiting')).toHaveCount(0);
    await expect(page.locator('#sidebar-calendar .cal-legend-awaiting')).toHaveCount(0);
    expect(await stored(page, 'w-old')).toMatchObject({ key: TODAY, boardColumn: 'active' });
    expect((await stored(page, 'w-old'))!.awaitingFrom).toBeUndefined();
    expect(await stored(page, 'o-old')).toMatchObject({ key: '2026-11-17' });
  });

  test('Insights shows the card in a period with nothing else, caps it at 8, and Show all / Show fewer keep it open', async ({ page }) => {
    const items = Array.from({ length: 10 }, (_, i) => t(`w${i}`, `Waiting ${i + 1}`, '2026-10-02', {
      boardColumn: 'active', awaiting: true, awaitingSince: `2026-10-${String(i + 1).padStart(2, '0')}`,
    }));
    await openDesk(page, { '2026-10-02': { date: '2026-10-02', items } });
    await expect(page.locator('#sidebar-calendar .cal-legend-awaiting')).toHaveText('Awaiting reply · 10');
    await page.locator('#tab-insights').click();
    const card = page.locator('#insights-awaiting');
    await expect(card.locator('.insight-task-row')).toHaveCount(8);
    await expect(card.locator('.insight-task-meta').first()).toHaveText('Since Oct 1 · 54 days ago · on Oct 2');
    await card.locator('.insight-show-all').click();
    await expect(page.locator('#insights-awaiting')).toBeVisible();
    await expect(page.locator('#insights-awaiting .insight-task-row')).toHaveCount(10);
    await expect(page.locator('#insights-awaiting .insight-show-all')).toHaveText('Show fewer');
    await page.locator('#insights-awaiting .insight-show-all').click();
    await expect(page.locator('#insights-awaiting .insight-task-row')).toHaveCount(8);
  });

  test('with nothing awaiting: no legend count, no week-strip row, no Insights card, and the empty hint like Shelved', async ({ page }) => {
    await openDesk(page, { [TODAY]: { date: TODAY, items: [t('t1', 'Just a task', TODAY)] } });
    await expect(page.locator('#sidebar-calendar .cal-legend-item')).toHaveText([/Has items/, /Left open/, /Holiday/]);
    await expect(page.locator('#sidebar-calendar .cal-legend-awaiting')).toHaveCount(0);
    await expect(page.locator('#sidebar-calendar .cal-day-await')).toHaveCount(0);
    await expect(page.locator('#week-awaiting-row')).toBeHidden();
    await expect(section(page).locator('.awaiting-sub')).toHaveText('Awaiting reply (0)');
    await expect(section(page).locator('.column-empty-primary')).toHaveText('Nothing awaiting a reply');
    await expect(section(page).locator('.column-empty-hint')).toHaveText('Drop a task here while you wait on someone');
    await expect(section(page).locator('.column-empty-icon')).toHaveCount(1);
    await page.locator('#tab-insights').click();
    await expect(page.locator('#insights-awaiting')).toHaveCount(0);
  });

  test.describe('on a phone', { tag: ['@phone'] }, () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('the week strip ticks awaiting days, the count under it opens Insights, and the empty hint says how on touch', async ({ page }) => {
      await openDesk(page);
      const week = (key: string) => page.locator(`#week-strip .week-day[data-date-key="${key}"]`);
      await expect(week(TODAY)).toHaveClass(/has-awaiting/);
      await expect(week('2026-11-23')).not.toHaveClass(/has-awaiting/);
      const before = await week(TODAY).evaluate((el) => getComputedStyle(el, '::before').borderTopColor);
      expect(before).not.toBe('rgba(0, 0, 0, 0)');
      const btn = page.locator('#week-awaiting-row .week-awaiting-btn');
      await expect(btn).toHaveText('Awaiting reply · 2');
      const strip = (await page.locator('#week-strip').boundingBox())!;
      const b = (await btn.boundingBox())!;
      expect(b.y).toBeGreaterThan(strip.y + strip.height - 2);
      expect(b.x + b.width).toBeLessThanOrEqual(390);
      await btn.click();
      await expect(page.locator('#insights-view')).toBeVisible();
      await expect(page.locator('#insights-awaiting')).toBeInViewport();
    });

    test('touch: an empty section points to the ⋮ menu instead of dragging', async ({ page }) => {
      await openDesk(page, { [TODAY]: { date: TODAY, items: [t('t1', 'Just a task', TODAY)] } });
      await expect(section(page).locator('.column-empty-hint')).toHaveText('Use ⋮ › Awaiting reply on a task');
      await expect(page.locator('#week-awaiting-row')).toBeHidden();
    });
  });

  test.describe('color 1.27.1', { tag: ['@themes'] }, () => {
    const ink = (page: Page) => page.evaluate(() => {
      const cs = getComputedStyle(document.body);
      const hex = (n: string) => (window as any).cssColorToHex(cs.getPropertyValue(n).trim());
      return { ink: hex('--awaiting-ink'), active: hex('--accent-hover'), cal: (window as any).cssColorToHex(getComputedStyle(document.getElementById('sidebar-calendar')!).getPropertyValue('--cal-awaiting').trim()) };
    });
    const rgb = (page: Page, sel: string, prop: string) => page.locator(sel).first().evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);

    test('Monokai: the label, card edge and Waiting on line are a quieter pink beside Active, and the calendar tick keeps its own pick', async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem('work-desk-theme', 'monokai'));
      await openDesk(page);
      const c = await ink(page);
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.ink.slice(i, i + 2), 16));
      expect(r).toBeGreaterThan(g);
      expect(r).toBeGreaterThan(b);
      expect(c.ink).not.toBe(c.active);
      expect(c.cal).not.toBe(c.ink);
      const label = await rgb(page, '.awaiting-sub', 'color');
      expect(label).toBe(await rgb(page, '#item-w-now', 'border-left-color'));
      expect(label).not.toBe(await rgb(page, '.active-sub', 'color'));
      await page.evaluate(() => (window as any).applyTheme('everforest-light'));
      await expect.poll(async () => (await ink(page)).ink).not.toBe(c.ink);
      expect(await rgb(page, '.awaiting-sub', 'color')).not.toBe(label);
    });

    test('every theme: readable on the card, its tint and the column, and clearly apart from Active', async ({ page }) => {
      await openDesk(page);
      const bad = await page.evaluate(async () => {
        const w = window as any;
        const out: string[] = [];
        for (const t of w.eval('THEMES')) {
          w.paintTheme(t.id);
          w.refreshCalendarMarks();
          const cs = getComputedStyle(document.body);
          const v = (n: string) => w.cssColorToHex(cs.getPropertyValue(n).trim());
          const ink = v('--awaiting-ink'); const surface = v('--surface');
          const min = Math.min(4.5, Math.max(3, w.contrastRatio(v('--text'), surface) * 0.8));
          const worst = Math.min(...[surface, w.mixHex(ink, surface, 94), v('--panel-bg')].map((bg: string) => w.contrastRatio(ink, bg)));
          if (worst < min - 0.01 || w.tagShadeDistance(ink, v('--active-ink')) < 0.05) out.push(`${t.name}: ${ink} (${worst.toFixed(2)} / ${min.toFixed(2)})`);
        }
        return out;
      });
      expect(bad).toEqual([]);
    });

    test('every theme but Neon: the Active header reads on the column, in the theme\'s own hue', async ({ page }) => {
      await openDesk(page);
      await expect(page.locator('body')).not.toHaveClass(/theme-transitioning/);
      const result = await page.evaluate(() => {
        const w = window as any;
        const bad: string[] = [];
        const neonKept: string[] = [];
        const header = document.querySelector('.board-column.active .board-column-header')!;
        for (const t of w.eval('THEMES')) {
          w.paintTheme(t.id);
          w.refreshCalendarMarks();
          const ink = w.cssColorToHex(getComputedStyle(header).color);
          const panel = w.cssColorToHex(getComputedStyle(document.body).getPropertyValue('--panel-bg').trim());
          const hover = w.cssColorToHex(getComputedStyle(document.body).getPropertyValue('--accent-hover').trim());
          const text = w.cssColorToHex(getComputedStyle(document.body).getPropertyValue('--text').trim());
          if (t.family === 'Neon') { if (ink === hover) neonKept.push(t.id); continue; }
          const target = Math.min(4.5, Math.max(3, w.contrastRatio(text, panel) * 0.8));
          const hueGap = Math.abs(w.hexToOklch(ink).h - w.hexToOklch(hover).h) % 360;
          if (w.contrastRatio(ink, panel) < target - 0.01 || Math.min(hueGap, 360 - hueGap) > 12) bad.push(`${t.name}: ${ink} on ${panel}`);
        }
        return { bad, neonKept };
      });
      expect(result.bad).toEqual([]);
      expect(result.neonKept).toHaveLength(10);
    });

    test('Fog: the Active header, label and card edge brighten together, the Add button hover keeps the theme blue, and switching themes follows', async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem('work-desk-theme', 'fog'));
      await openDesk(page);
      const hex = (sel: string, prop: string) => page.locator(sel).first().evaluate((el, p) => (window as any).cssColorToHex(getComputedStyle(el).getPropertyValue(p)), prop);
      const vars = () => page.evaluate(() => {
        const cs = getComputedStyle(document.body);
        return { hover: (window as any).cssColorToHex(cs.getPropertyValue('--accent-hover').trim()), ink: (window as any).cssColorToHex(cs.getPropertyValue('--active-ink').trim()) };
      });
      const header = '.board-column.active .board-column-header';
      await expect(page.locator('body')).not.toHaveClass(/theme-transitioning/);

      const fog = await vars();
      expect(fog.hover).toBe('#3b82f6');
      expect(fog.ink).not.toBe(fog.hover);
      // The theme fade can still be easing for a moment after its class comes off
      await expect.poll(() => hex(header, 'color')).toBe(fog.ink);
      expect(await hex(header, 'border-bottom-color')).toBe(fog.ink);
      expect(await hex('.active-sub', 'color')).toBe(fog.ink);
      expect(await hex('#item-t2', 'border-left-color')).toBe(fog.ink);
      const panel = await hex('.board-column.active', 'background-color');
      expect(await page.evaluate(([a, b]) => (window as any).contrastRatio(a, b), [fog.ink, panel])).toBeGreaterThanOrEqual(3.85);

      await page.locator('#add-editor-host .rich-editor').click();
      await page.keyboard.type('Hover check');
      await page.locator('#add-btn').hover();
      await expect.poll(() => hex('#add-btn', 'background-color')).toBe(fog.hover);

      await page.evaluate(() => (window as any).applyTheme('synthwave-light'));
      await expect.poll(async () => (await vars()).hover).toBe('#01cdfe');
      await expect.poll(() => hex(header, 'color')).toBe('#01cdfe');

      await page.evaluate(() => (window as any).applyTheme(''));
      await expect.poll(async () => (await vars()).hover).toBe('#2f5bb8');
      await expect.poll(() => hex(header, 'color')).toBe('#2f5bb8');
      expect(await hex('.active-sub', 'color')).toBe('#2f5bb8');
    });
  });
});

// ── 1.28.0 Print tasks & upcoming recurring ──────────────────────────────────
test.describe('Print tasks', { tag: ['@print', '@board'] }, () => {
  // Wednesday Dec 2, 2026; Thursday Dec 3 has a planned task and two recurring ones due
  async function openSeeded(page: Page, { autoCarry = false } = {}) {
    await page.clock.setFixedTime(new Date('2026-12-02T10:00:00'));
    await page.addInitScript((carry) => {
      if (localStorage.getItem('print-seeded')) return;
      localStorage.setItem('print-seeded', '1');
      localStorage.setItem('work-desk-list-context', 'work');
      localStorage.setItem('work-desk-auto-carry-forward', carry ? 'true' : 'false');
      const at = '2026-12-01T09:00:00.000Z';
      const task = (id: string, content: string, extra = {}) => ({ id, type: 'task', content, completed: false, createdAt: at, boardColumn: 'new', ...extra });
      localStorage.setItem('work-desk-data-work', JSON.stringify({
        days: {
          '2026-11-30': { date: '2026-11-30', items: [
            task('p-reply', 'Reply to vendor', { completed: true, completedAt: at }),
            task('p-old', 'Old open task'),
          ] },
          '2026-12-02': { date: '2026-12-02', items: [
            task('p-draft', 'Draft Q1 plan', { boardColumn: 'active', tags: ['ace'], comments: [{ id: 'c1', content: 'Ask finance first', createdAt: at }] }),
            task('p-room', 'Book room'),
            task('p-sam', 'Wait on Sam', { awaiting: true, awaitingFrom: 'Sam', awaitingSince: '2026-12-02' }),
            task('p-standup', 'Standup notes', { completed: true, completedAt: at, recurringTemplateId: 'tpl-standup' }),
            { id: 'p-note', type: 'note', content: 'Remember parking', createdAt: at },
          ] },
          '2026-12-03': { date: '2026-12-03', items: [task('p-demo', 'Prep demo')] },
        },
        deletedIds: {},
      }));
      localStorage.setItem('work-desk-recurring-work', JSON.stringify({
        templates: [
          { id: 'tpl-standup', content: 'Standup notes', rule: 'weekdays', days: null, createdAt: at, lastInjectedDate: '2026-12-02' },
          { id: 'tpl-report', content: 'Weekly report', rule: 'weekly', days: [4], createdAt: at, lastInjectedDate: null },
        ],
        deletedIds: {},
      }));
    }, autoCarry);
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await expect(page.locator('#add-form')).toBeVisible();
  }

  const modal = (page: Page) => page.locator('#print-modal');
  const rangeLabel = (page: Page) => page.locator('#print-range-label');
  const count = (page: Page) => page.locator('#print-count');

  async function openPrint(page: Page) {
    await openAccountMenu(page);
    await page.locator('#account-menu-print').click();
    await expect(modal(page)).toBeVisible();
    await expect(page.locator('#account-menu')).toBeHidden();
  }

  async function copied(page: Page) {
    await page.locator('#print-copy').click();
    await expect(modal(page)).toBeHidden();
    return (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
  }

  test('Print… opens on the selected day; segments, arrows and both checkboxes update the range and count', async ({ page }) => {
    await openSeeded(page);
    await openPrint(page);
    await expect(rangeLabel(page)).toHaveText('Wednesday, Dec 2 (today)');
    await expect(page.locator('.print-period-btn[data-period="day"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.print-period-btn[data-period="day"]')).toBeFocused();
    await expect(count(page)).toHaveText('4 tasks · 1 note');

    await page.locator('#print-include-completed').click();
    await expect(count(page)).toHaveText('3 tasks · 1 note');
    await page.locator('#print-include-notes').click();
    await expect(count(page)).toHaveText('3 tasks');
    await page.locator('#print-include-completed').click();
    await page.locator('#print-include-notes').click();
    await expect(count(page)).toHaveText('4 tasks · 1 note');

    await page.locator('#print-next').click();
    await expect(rangeLabel(page)).toHaveText('Thursday, Dec 3');
    await expect(count(page)).toHaveText('7 tasks');
    await page.locator('#print-prev').click();
    await page.locator('#print-prev').click();
    await expect(rangeLabel(page)).toHaveText('Tuesday, Dec 1');
    await expect(count(page)).toHaveText('Nothing to print for this day');
    await expect(page.locator('#print-go')).toBeDisabled();
    await expect(page.locator('#print-copy')).toBeDisabled();

    await page.locator('.print-period-btn[data-period="week"]').click();
    await expect(rangeLabel(page)).toHaveText('Week of Nov 30 – Dec 6');
    await expect(page.locator('.print-period-btn[data-period="week"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.print-period-btn[data-period="day"]')).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('#print-go')).toBeEnabled();
    await page.locator('.print-period-btn[data-period="month"]').click();
    await expect(rangeLabel(page)).toHaveText('December 2026');
    await page.locator('#print-next').click();
    await expect(rangeLabel(page)).toHaveText('January 2027');
    await page.locator('#print-prev').click();
    await expect(rangeLabel(page)).toHaveText('December 2026');

    await page.locator('.print-period-btn[data-period="month"]').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.print-period-btn[data-period="week"]')).toBeFocused();
    await expect(page.locator('.print-period-btn[data-period="week"]')).toHaveAttribute('aria-checked', 'true');
    await expect(modal(page)).toBeVisible();
  });

  test('Copy as text puts a future day checklist on the clipboard, with recurring and still-open tasks', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openSeeded(page);
    await openPrint(page);
    await page.locator('#print-next').click();
    const text = await copied(page);
    await expect(page.locator('#toast')).toContainText('Copied Thursday, Dec 3 · 7 tasks');
    expect(text).toContain('Thursday, December 3 — Work');
    expect(text).toContain([
      'To do (3)',
      '☐ Prep demo',
      '☐ Standup notes ↻',
      '☐ Weekly report ↻',
      '',
      'Still open (not carried automatically) (3)',
      '☐ Old open task (from Nov 30)',
      '☐ Draft Q1 plan #ace (from Dec 2)',
      '    – Ask finance first',
      '☐ Book room (from Dec 2)',
      '',
      'Waiting on someone (1)',
      '☐ Wait on Sam (waiting on Sam, since Dec 2)',
    ].join('\n'));
    expect(text.trimEnd().endsWith("↻ repeats; it's added to the desk that day")).toBe(true);
  });

  test('with auto carry on, earlier open tasks are listed as still open from earlier', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openSeeded(page, { autoCarry: true });
    await openPrint(page);
    await page.locator('#print-next').click();
    const text = await copied(page);
    expect(text).toContain('Still open from earlier (3)');
    expect(text).toContain('☐ Old open task (from Nov 30)');
    expect(text).not.toContain('not carried automatically');
  });

  test('today copies as a checklist with done, waiting, and notes; the checkboxes trim it', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openSeeded(page);
    await openPrint(page);
    let text = await copied(page);
    expect(text).toContain('To do (2)\n☐ Draft Q1 plan #ace\n    – Ask finance first\n☐ Book room');
    expect(text).toContain('Done today (1)\n☑ Standup notes');
    expect(text).toContain('Notes (1)\n• Remember parking');
    expect(text).not.toContain('↻');

    await openPrint(page);
    await page.locator('#print-include-completed').click();
    await page.locator('#print-include-notes').click();
    text = await copied(page);
    expect(text).not.toContain('Standup notes');
    expect(text).not.toContain('Remember parking');
    expect(text).not.toContain('Ask finance first');
  });

  test('month copy groups by week and folds a repeating task into one line', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openSeeded(page);
    await openPrint(page);
    await page.locator('.print-period-btn[data-period="month"]').click();
    const text = await copied(page);
    expect(text).toContain('December 2026 — Work');
    expect(text).toContain('Week of Nov 30 — 1 done · 2 open');
    expect(text).toContain('☑ Wed 2 · Standup notes');
    expect(text).toContain('☐ Thu 3, Fri 4 · Standup notes ↻');
    expect(text).toContain('☐ Thu 3 · Weekly report ↻');
    expect(text).toContain('☐ Mon 7, Tue 8, Wed 9, Thu 10, Fri 11 · Standup notes ↻');
    expect(text).not.toContain('Old open task');
  });

  test('Print builds the page for print media, calls print, and cleans up afterwards', async ({ page }) => {
    await openSeeded(page);
    await page.evaluate(() => {
      (window as any).__printed = [];
      window.print = () => (window as any).__printed.push(document.getElementById('print-root')?.textContent || '');
    });
    await openPrint(page);
    await page.locator('.print-period-btn[data-period="week"]').click();
    await page.locator('#print-go').click();
    await expect(modal(page)).toBeHidden();
    const printed: string[] = await page.evaluate(() => (window as any).__printed);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain('Week of Nov 30 – Dec 6');
    expect(printed[0]).toContain('Mon, Nov 30');
    expect(printed[0]).toContain('Coming up');
    expect(printed[0]).toContain('Weekly report');
    expect(printed[0]).toContain('Work · printed Dec 2, 2026');

    await expect(page.locator('#print-root')).toBeHidden();
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('#print-root')).toBeVisible();
    await expect(page.locator('#print-root .print-section.future').first()).toBeVisible();
    await expect(page.locator('#add-form')).toBeHidden();
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    await expect(page.locator('#print-root')).toHaveCount(0);
    await expect(page.locator('body')).not.toHaveClass(/printing/);
    await page.emulateMedia({ media: 'screen' });
    await expect(page.locator('#add-form')).toBeVisible();
  });

  test('Cancel, Esc, and a click outside each close the dialog', async ({ page }) => {
    await openSeeded(page);
    await openPrint(page);
    await page.locator('#print-cancel').click();
    await expect(modal(page)).toBeHidden();
    await openPrint(page);
    await page.keyboard.press('Escape');
    await expect(modal(page)).toBeHidden();
    await openPrint(page);
    await page.locator('.print-period-btn[data-period="month"]').click();
    await expect(modal(page)).toBeVisible();
    await page.mouse.click(6, 6);
    await expect(modal(page)).toBeHidden();
  });

  test('the phone menu opens Print… too', { tag: '@phone' }, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openSeeded(page);
    await page.locator('#mobile-menu-btn').click();
    await expect(page.locator('#mobile-menu-sheet')).toBeVisible();
    await page.locator('#mobile-menu-print').click();
    await expect(page.locator('#mobile-menu-sheet')).toBeHidden();
    await expect(modal(page)).toBeVisible();
    await expect(rangeLabel(page)).toHaveText('Wednesday, Dec 2 (today)');
    await page.locator('#print-cancel').click();
    await expect(modal(page)).toBeHidden();
  });
});

test.describe('Upcoming recurring tasks', { tag: ['@recurring', '@calendar'] }, () => {
  async function openSeeded(page: Page) {
    await page.clock.setFixedTime(new Date('2026-12-02T10:00:00'));
    await page.addInitScript(() => {
      if (localStorage.getItem('upcoming-seeded')) return;
      localStorage.setItem('upcoming-seeded', '1');
      localStorage.setItem('work-desk-list-context', 'work');
      const at = '2026-12-01T09:00:00.000Z';
      localStorage.setItem('work-desk-data-work', JSON.stringify({
        days: {
          '2026-12-02': { date: '2026-12-02', items: [{ id: 'u-standup', type: 'task', content: 'Standup notes', completed: false, createdAt: at, boardColumn: 'new', recurringTemplateId: 'tpl-standup' }] },
          '2026-12-03': { date: '2026-12-03', items: [{ id: 'u-demo', type: 'task', content: 'Prep demo', completed: false, createdAt: at, boardColumn: 'new' }] },
        },
        deletedIds: {},
      }));
      localStorage.setItem('work-desk-recurring-work', JSON.stringify({
        templates: [
          { id: 'tpl-standup', content: 'Standup notes', rule: 'weekdays', days: null, createdAt: at, lastInjectedDate: '2026-12-02' },
          { id: 'tpl-report', content: 'Weekly report', rule: 'weekly', days: [4], createdAt: at, lastInjectedDate: null },
        ],
        deletedIds: {},
      }));
    });
    await page.goto(DESK_URL);
    await dismissAuthModal(page);
    await expect(page.locator('#add-form')).toBeVisible();
  }
  const calDay = (page: Page, label: string) => page.locator(`#sidebar-calendar .cal-day[aria-label^="${label}"]`);

  test('calendar hover counts recurring tasks on future days only', async ({ page }) => {
    await openSeeded(page);
    await expect(calDay(page, 'December 3, 2026')).toHaveAttribute('title', 'December 3, 2026 — 2 recurring');
    await expect(calDay(page, 'December 3, 2026')).toHaveAttribute('aria-label', /^December 3, 2026, 2 recurring/);
    await expect(calDay(page, 'December 4, 2026')).toHaveAttribute('title', 'December 4, 2026 — 1 recurring');
    await expect(calDay(page, 'December 5, 2026')).toHaveAttribute('title', 'December 5, 2026');
    await expect(calDay(page, 'December 2, 2026')).toHaveAttribute('title', 'December 2, 2026');
    await expect(calDay(page, 'December 1, 2026')).toHaveAttribute('title', 'December 1, 2026');
  });

  test('a future day shows Coming up in New; a row opens Recurring; empty days and today behave', async ({ page }) => {
    await openSeeded(page);
    await expect(page.locator('.upcoming-recurring')).toHaveCount(0);

    await calDay(page, 'December 3, 2026').click();
    const box = page.locator('.board-column.new .upcoming-recurring');
    await expect(box).toBeVisible();
    await expect(box.locator('.upcoming-head')).toContainText('Coming up (2)');
    await expect(box.locator('.upcoming-row')).toHaveCount(2);
    await expect(box.locator('.upcoming-row').nth(0)).toContainText('Standup notes');
    await expect(box.locator('.upcoming-row').nth(0).locator('.upcoming-rule')).toHaveText('Mon–Fri');
    await expect(box.locator('.upcoming-row').nth(1).locator('.upcoming-rule')).toHaveText('Every Thu');
    await expect(page.locator('.board-column.new .item-card')).toHaveCount(1);

    await box.locator('.upcoming-row').nth(1).click();
    await expect(page.locator('#recurring-modal')).not.toHaveClass(/hidden/);
    await page.locator('#recurring-close').click();
    await expect(page.locator('#recurring-modal')).toHaveClass(/hidden/);

    await calDay(page, 'December 4, 2026').click();
    const emptyDayBox = page.locator('.board-column.new .upcoming-recurring');
    await expect(emptyDayBox).toBeVisible();
    await expect(emptyDayBox.locator('.upcoming-head')).toContainText('Coming up (1)');
    await expect(page.locator('.board-column.active')).toBeVisible();
    await expect(page.locator('.board-column.done')).toBeVisible();
    await expect(page.locator('#item-lists .empty-state')).toHaveCount(0);

    await calDay(page, 'December 5, 2026').click();
    await expect(page.locator('.upcoming-recurring')).toHaveCount(0);
    await expect(page.locator('#item-lists .empty-state')).toBeVisible();
  });

  test('added while viewing a future day: it starts that day, skips today, and Coming up shows it without a reload', async ({ page }) => {
    await openSeeded(page);
    await calDay(page, 'December 9, 2026').click();
    const box = page.locator('.board-column.new .upcoming-recurring');
    await expect(box.locator('.upcoming-head')).toContainText('Coming up (1)');
    await box.locator('.upcoming-row').first().click();
    const form = page.locator('#recurring-modal .recurring-add-form');
    const hint = form.locator('.recurring-starts-hint');
    await expect(hint).toHaveText('Starts Wed, Dec 9');

    await form.locator('.recurring-editor').click();
    await page.keyboard.type('Team retro');
    await form.locator('.recurring-rule-select').selectOption('weekly');
    await form.locator('.day-picker .day-btn[title="Wed"]').click();
    await form.locator('.recurring-add-btn').click();
    await expect(page.locator('.recurring-template-item', { hasText: 'Team retro' }).locator('.recurring-starts-mark')).toHaveText('from Dec 9');
    await expect(box.locator('.upcoming-head')).toContainText('Coming up (2)');

    const addForm2 = page.locator('#recurring-modal .recurring-add-form');
    await addForm2.locator('.recurring-editor').click();
    await page.keyboard.type('Biweekly sync');
    await addForm2.locator('.recurring-rule-select').selectOption('biweekly');
    await expect(addForm2.locator('.recurring-start-date')).toHaveValue('2026-12-09');
    await expect(addForm2.locator('.recurring-starts-hint')).toBeHidden();
    await addForm2.locator('.recurring-rule-select').selectOption('weekdays');
    await expect(addForm2.locator('.recurring-starts-hint')).toBeVisible();
    await addForm2.locator('.recurring-rule-select').selectOption('biweekly');
    await addForm2.locator('.recurring-add-btn').click();
    await expect(page.locator('#recurring-modal')).not.toHaveClass(/hidden/);
    await page.locator('#recurring-close').click();
    await expect(box.locator('.upcoming-head')).toContainText('Coming up (3)');

    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-recurring-work')!).templates);
    expect(stored.find((t: { content: string }) => t.content.includes('Team retro'))).toMatchObject({ rule: 'weekly', startsOn: '2026-12-09' });
    expect(stored.find((t: { content: string }) => t.content.includes('Biweekly sync'))).toMatchObject({ rule: 'biweekly', startDate: '2026-12-09' });
    const today = await page.evaluate(() => (JSON.parse(localStorage.getItem('work-desk-data-work')!).days['2026-12-02']?.items || []).map((i: { content: string }) => i.content));
    expect(today.join(' ')).not.toMatch(/Team retro|Biweekly sync/);
  });
});

type SeedTask = { id: string; content: string; [k: string]: unknown };
type SeedDays = Record<string, SeedTask[]>;
/** Fixed at Tue Dec 8, 2026, auto carry off. Days map to task lists; createdAt defaults to the day itself. */
async function open129(page: Page, opts: { work?: SeedDays; personal?: SeedDays; templates?: object[]; ctx?: string } = {}) {
  await page.clock.setFixedTime(new Date('2026-12-08T10:00:00'));
  await page.addInitScript((o) => {
    if (localStorage.getItem('v129-seeded')) return;
    localStorage.setItem('v129-seeded', '1');
    const build = (map: Record<string, any[]> = {}) => {
      const days: Record<string, unknown> = {};
      for (const [k, list] of Object.entries(map)) {
        days[k] = { date: k, items: list.map((t) => ({ type: 'task', completed: false, shelved: false, boardColumn: 'new', comments: [], createdAt: `${k}T09:00:00`, ...t })) };
      }
      return { days, deletedIds: {} };
    };
    localStorage.setItem('work-desk-list-context', o.ctx || 'work');
    localStorage.setItem('work-desk-auto-carry-forward', 'false');
    localStorage.setItem('work-desk-data-work', JSON.stringify(build(o.work)));
    localStorage.setItem('work-desk-data-personal', JSON.stringify(build(o.personal)));
    localStorage.setItem('work-desk-recurring-work', JSON.stringify({ templates: o.templates || [], deletedIds: {} }));
  }, opts);
  await page.goto(DESK_URL);
  await dismissAuthModal(page);
  await expect(page.locator('#add-form')).toBeVisible();
}

test.describe('Other-desk tab badge', { tag: ['@sidebar', '@board'] }, () => {
  const personal: SeedDays = {
    '2026-12-04': [{ id: 'p-old', content: 'Renew registration' }],
    '2026-12-08': [
      { id: 'p-a', content: 'Pick up dry cleaning' },
      { id: 'p-b', content: 'Call the vet' },
      { id: 'p-done', content: 'Done already', completed: true },
      { id: 'p-wait', content: 'Waiting on plumber', awaiting: true, awaitingFrom: 'Plumber', awaitingSince: '2026-12-07', boardColumn: 'active' },
    ],
    '2026-12-09': [{ id: 'p-future', content: 'Tomorrow thing' }],
  };
  const work: SeedDays = {
    '2026-12-07': Array.from({ length: 6 }, (_, i) => ({ id: `w7-${i}`, content: `Monday task ${i}` })),
    '2026-12-08': Array.from({ length: 8 }, (_, i) => ({ id: `w8-${i}`, content: `Tuesday task ${i}` })),
  };

  test('on Work, the Personal tab counts open today plus left open, with the breakdown on hover; Work itself has none', async ({ page }) => {
    await open129(page, { work, personal });
    const badge = page.locator('#tab-personal .desk-tab-badge');
    await expect(badge).toHaveText('3');
    await expect(badge).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('#tab-personal')).toHaveAttribute('title', 'Personal: 2 open today · 1 left open since Fri, Dec 4');
    await expect(page.locator('#tab-personal')).toHaveAttribute('aria-label', 'Personal, 2 open today, 1 left open since Fri, Dec 4');
    await expect(page.locator('#tab-work .desk-tab-badge')).toHaveCount(0);
    await expect(page.locator('#tab-projects .desk-tab-badge')).toHaveCount(0);
  });

  test('it works the other way: on Personal the Work tab shows 9+ for 14 open; completing Personal tasks updates the count back on Work', async ({ page }) => {
    await open129(page, { work, personal });
    await page.locator('#tab-personal').click();
    await expect(page.locator('#tab-personal .desk-tab-badge')).toHaveCount(0);
    await expect(page.locator('#tab-personal')).not.toHaveAttribute('title', /.+/);
    await expect(page.locator('#tab-work .desk-tab-badge')).toHaveText('9+');
    await expect(page.locator('#tab-work')).toHaveAttribute('title', 'Work: 8 open today · 6 left open since Mon, Dec 7');

    for (const text of ['Pick up dry cleaning', 'Call the vet']) {
      await page.locator('.item-card', { hasText: text }).locator('.complete-edge').click();
    }
    await page.locator('#tab-work').click();
    await expect(page.locator('#tab-personal .desk-tab-badge')).toHaveText('1');
    await expect(page.locator('#tab-personal')).toHaveAttribute('title', 'Personal: 1 left open since Fri, Dec 4');
  });

  test('with a wide font the badge is a quiet number in the tab\'s top-right corner: no fill, no squeezing, and 9+ stays inside its own tab (1.29.2)', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-font-family', 'jetbrains');
      localStorage.setItem('work-desk-font-size', 'large');
    });
    await open129(page, { work, personal });
    const badge = page.locator('#tab-personal .desk-tab-badge');
    await expect(badge).toHaveText('3');
    const look = await badge.evaluate((el) => {
      const cs = getComputedStyle(el);
      const b = el.getBoundingClientRect();
      const box = el.parentElement!.getBoundingClientRect();
      return { position: cs.position, bg: cs.backgroundColor, inTopRight: b.right <= box.right && b.right > box.right - 4 && b.top >= box.top && b.top < box.top + 2 };
    });
    expect(look).toEqual({ position: 'absolute', bg: 'rgba(0, 0, 0, 0)', inTopRight: true });

    const layout = () => page.locator('.context-tabs .app-tab').evaluateAll((tabs) => {
      const badgeEl = document.querySelector('.desk-tab-badge')!;
      const b = badgeEl.getBoundingClientRect();
      return tabs.map((t) => {
        const label = t.firstChild as Text;
        const range = document.createRange();
        range.selectNodeContents(label);
        const text = range.getBoundingClientRect();
        const box = t.getBoundingClientRect();
        const touches = !t.contains(badgeEl) && b.right > text.left && b.left < text.right && b.bottom > text.top && b.top < text.bottom;
        return { label: label.textContent, clipped: text.left < box.left - 0.5 || text.right > box.right + 0.5, touches, badgeOutside: t.contains(badgeEl) && (b.left < box.left || b.right > box.right) };
      });
    });
    const clean = [
      { label: 'Work', clipped: false, touches: false, badgeOutside: false },
      { label: 'Personal', clipped: false, touches: false, badgeOutside: false },
      { label: 'Projects', clipped: false, touches: false, badgeOutside: false },
    ];
    expect(await layout()).toEqual(clean);

    await page.locator('#tab-personal').click();
    for (const text of ['Pick up dry cleaning', 'Call the vet']) await page.locator('.item-card', { hasText: text }).locator('.complete-edge').click();
    await page.locator('#tab-work').click();
    await page.evaluate(() => {
      const data = JSON.parse(localStorage.getItem('work-desk-data-personal')!);
      data.days['2026-12-08'].items.push(...Array.from({ length: 12 }, (_, i) => ({ id: `many${i}`, type: 'task', content: `Many ${i}`, completed: false, shelved: false, boardColumn: 'new', comments: [], createdAt: '2026-12-08T09:00:00' })));
      localStorage.setItem('work-desk-data-personal', JSON.stringify(data));
    });
    await page.locator('#tab-personal').click();
    await page.locator('#tab-work').click();
    await expect(badge).toHaveText('9+');
    expect(await layout()).toEqual(clean);
    await page.locator('#tab-projects').click({ trial: true });
  });

  test('nothing open on the other desk: no badge and no tooltip; the badge shows on the phone layout too', async ({ page }) => {
    await open129(page, { work, personal: { '2026-12-08': [{ id: 'x', content: 'Done', completed: true }], '2026-12-10': [{ id: 'y', content: 'Later' }] } });
    await expect(page.locator('#tab-personal .desk-tab-badge')).toHaveCount(0);
    await expect(page.locator('#tab-personal')).not.toHaveAttribute('title', /.+/);
    await expect(page.locator('#tab-personal')).not.toHaveAttribute('aria-label', /.+/);

    await page.locator('#tab-personal').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#tab-work .desk-tab-badge')).toBeVisible();
    await expect(page.locator('#tab-work .desk-tab-badge')).toHaveText('9+');
  });
});

test.describe('Recurring Ends on and the Ended group', { tag: ['@recurring'] }, () => {
  const modal = (page: Page) => page.locator('#recurring-modal');
  const row = (page: Page, text: string) => page.locator('.recurring-template-item', { hasText: text });
  const stored = (page: Page) =>
    page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-recurring-work') || '{"templates":[]}').templates);
  const templates = [
    { id: 'keep', content: 'Standup notes', rule: 'weekdays', days: null, createdAt: '2026-11-01T09:00:00', lastInjectedDate: '2026-12-08' },
    { id: 'old', content: 'Old reminder', rule: 'daily', days: null, endDate: '2026-12-01', createdAt: '2026-11-01T09:00:00', lastInjectedDate: null },
  ];
  async function openPanel(page: Page) {
    await open129(page, { templates });
    await page.locator('#recurring-btn').click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
  }

  test('an ended template is not added to the desk and starts collapsed under Ended (1)', async ({ page }) => {
    await open129(page, { templates });
    await expect(page.locator('.item-card', { hasText: 'Old reminder' })).toHaveCount(0);
    await page.locator('#recurring-btn').click();
    const group = modal(page).locator('details.recurring-ended');
    await expect(group.locator('summary')).toHaveText('Ended (1)');
    await expect(group).not.toHaveAttribute('open', '');
    await expect(row(page, 'Old reminder')).toBeHidden();
    await expect(modal(page).locator('.recurring-template-list').first().locator('.recurring-template-item')).toHaveCount(1);
    await group.locator('summary').click();
    await expect(row(page, 'Old reminder')).toBeVisible();
    await expect(row(page, 'Old reminder').locator('.recurring-ends-mark')).toHaveText('ended Dec 1');
    await expect(row(page, 'Old reminder').locator('.recurring-next-due')).toHaveText('—');
    await expect(row(page, 'Old reminder').locator('.recurring-next-due')).toHaveAttribute('title', 'Ended');
  });

  test('add: a past end date is refused, × clears the date, and a future one shows "until" on the row', async ({ page }) => {
    await openPanel(page);
    const form = modal(page).locator('.recurring-add-form');
    await form.locator('.rich-editor').click();
    await page.keyboard.type('GZW drop');
    const ends = page.locator('#recurring-ends-on');
    const clear = form.locator('.recurring-ends-clear');
    await expect(clear).toBeHidden();
    await ends.fill('2026-12-01');
    await expect(clear).toBeVisible();
    await form.locator('.recurring-add-btn').click();
    await expect(page.locator('#toast')).toContainText('Pick an end date of today or later');
    expect((await stored(page)).some((t: { content: string }) => t.content === 'GZW drop')).toBe(false);

    await clear.click();
    await expect(ends).toHaveValue('');
    await expect(clear).toBeHidden();
    await ends.fill('2026-12-24');
    await form.locator('.recurring-add-btn').click();
    await expect(row(page, 'GZW drop').locator('.recurring-ends-mark')).toHaveText('until Dec 24');
    expect((await stored(page)).find((t: { content: string }) => t.content === 'GZW drop')).toMatchObject({ endDate: '2026-12-24' });
  });

  test('edit: clearing stores null, a past date moves it to Ended with the modal still open, a later date brings it back', async ({ page }) => {
    await openPanel(page);
    const edit = async (text: string) => {
      await row(page, text).locator('.recurring-more-btn').click();
      await row(page, text).locator('.recurring-action-link', { hasText: 'Edit' }).click();
      const form = page.locator('.recurring-template-item.editing');
      await expect(form).toBeVisible();
      return form;
    };
    let form = await edit('Standup notes');
    await expect(form.locator('.recurring-ends-input')).toHaveValue('');
    await form.locator('.recurring-ends-input').fill('2026-12-05');
    await form.locator('.modal-btn.primary').click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await expect(modal(page).locator('.recurring-ended-summary')).toHaveText('Ended (2)');
    await modal(page).locator('.recurring-ended-summary').click();
    await expect(row(page, 'Standup notes').locator('.recurring-ends-mark')).toHaveText('ended Dec 5');

    form = await edit('Standup notes');
    await expect(form.locator('.recurring-ends-input')).toHaveValue('2026-12-05');
    await form.locator('.recurring-ends-clear').click();
    await form.locator('.modal-btn.primary').click();
    await expect(modal(page).locator('.recurring-ended-summary')).toHaveText('Ended (1)');
    await expect(row(page, 'Standup notes').locator('.recurring-ends-mark')).toHaveCount(0);
    expect((await stored(page)).find((t: { id: string }) => t.id === 'keep').endDate).toBeNull();

    form = await edit('Old reminder');
    await form.locator('.recurring-ends-input').fill('2026-12-31');
    await form.locator('.modal-btn.primary').click();
    await expect(modal(page).locator('.recurring-ended')).toHaveCount(0);
    await expect(row(page, 'Old reminder').locator('.recurring-ends-mark')).toHaveText('until Dec 31');
  });

  test('Delete all ended removes every ended template in one click and the modal stays open', async ({ page }) => {
    await openPanel(page);
    await row(page, 'Standup notes').locator('.recurring-more-btn').click();
    await row(page, 'Standup notes').locator('.recurring-action-link', { hasText: 'Edit' }).click();
    await page.locator('.recurring-template-item.editing .recurring-ends-input').fill('2026-12-02');
    await page.locator('.recurring-template-item.editing .modal-btn.primary').click();
    await modal(page).locator('.recurring-ended-summary').click();
    const clear = modal(page).locator('.recurring-ended-clear');
    await expect(clear).toHaveText('Delete all 2 ended');
    await clear.click();
    await expect(modal(page)).not.toHaveClass(/hidden/);
    await expect(modal(page).locator('.recurring-ended')).toHaveCount(0);
    await expect(page.locator('#toast')).toContainText('2 ended recurring tasks removed');
    expect(await stored(page)).toHaveLength(0);
  });
});

test.describe('Recurring suggestion for repeated tasks', { tag: ['@recurring', '@board'] }, () => {
  const work: SeedDays = {
    '2026-11-24': [{ id: 'g1', content: 'Check GZW drops', completed: true }, { id: 'w1', content: 'Water plants', completed: true }],
    '2026-12-01': [{ id: 'g2', content: 'Check GZW drops', completed: true }],
  };
  const toast = (page: Page) => page.locator('#toast');

  test('the third day offers it; Set up opens Recurring filled in with a weekly Tuesday guess and the tag', async ({ page }) => {
    await open129(page, { work });
    await addTask(page, 'Check GZW drops #gzw');
    await expect(toast(page)).toContainText('You\'ve added "Check GZW drops" on 2 other days. Make it recurring?');
    await expect(toast(page).locator('button')).toHaveText(['Set up', 'Not now']);
    await toast(page).locator('button', { hasText: 'Set up' }).click();
    await expect(toast(page)).toHaveClass(/hidden/);
    const modal = page.locator('#recurring-modal');
    await expect(modal).not.toHaveClass(/hidden/);
    const form = modal.locator('.recurring-add-form');
    await expect(form.locator('.rich-editor')).toHaveText('Check GZW drops #gzw');
    await expect(form.locator('.recurring-rule-select')).toHaveValue('weekly');
    await expect(form.locator('.day-btn.active')).toHaveAttribute('title', 'Tue');
    await expect(form.locator('.recurring-prefill-hint')).toHaveText('Filled in from your repeats (Nov 24, Dec 1, Dec 8). Check the schedule, then Add.');
    await form.locator('.recurring-add-btn').click();
    const templates = await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-recurring-work') || '{}').templates);
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({ content: 'Check GZW drops', rule: 'weekly', days: [2], tags: ['gzw'] });
    await expect(page.locator('.board-column .item-card', { hasText: 'Check GZW drops' })).toHaveCount(1);
  });

  test('Not now remembers the text and never asks again; one other day is not enough', async ({ page }) => {
    await open129(page, { work });
    await addTask(page, 'Water plants');
    await expect(toast(page)).toHaveClass(/hidden/);

    await addTask(page, 'Check GZW drops');
    await toast(page).locator('button', { hasText: 'Not now' }).click();
    await expect(toast(page)).toHaveClass(/hidden/);
    await expect(page.locator('#recurring-modal')).toHaveClass(/hidden/);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('work-desk-suggest-recurring-dismissed') || '[]'))).toEqual(['check gzw drops']);

    await page.locator('#sidebar-calendar .cal-day[aria-label^="December 9, 2026"]').click();
    await addTask(page, 'check GZW drops');
    await expect(toast(page)).toHaveClass(/hidden/);
  });
});

test.describe('Insights: workload, planning, and check-ins', { tag: ['@insights'] }, () => {
  const n = (day: string, count: number, prefix: string, extra: (i: number) => object = () => ({})) =>
    Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i}`, content: `${prefix} task ${i}`, completed: true, ...extra(i) }));
  const work: SeedDays = {
    '2026-11-30': n('2026-11-30', 4, 'a'),
    '2026-12-01': n('2026-12-01', 8, 'b'),
    '2026-12-04': n('2026-12-04', 2, 'c'),
    '2026-12-07': n('2026-12-07', 6, 'd'),
    '2026-12-08': n('2026-12-08', 8, 'e', (i) => (i < 2 ? { createdAt: '2026-12-06T09:00:00' } : i === 2 ? { createdAt: '2026-11-30T09:00:00' } : {})),
  };
  const personal: SeedDays = {
    '2026-12-04': [{ id: 'p1', content: 'Renew registration' }],
    '2026-12-08': [{ id: 'p2', content: 'Call the vet' }],
  };
  async function openInsights(page: Page, period = 'Month') {
    await open129(page, { work, personal });
    await page.locator('#tab-insights').click();
    await page.locator('.period-tab', { hasText: period }).click();
    await expect(page.locator('.insights-panel')).toBeVisible();
  }

  test('Summary leads with tasks per day and planned ahead; completion rate is the small line', async ({ page }) => {
    await openInsights(page);
    const card = page.locator('.productivity-metrics-card');
    await expect(card.locator('[data-metric="per-day"] .metric-value')).toHaveText('6');
    await expect(card.locator('[data-metric="planned-ahead"] .metric-value')).toHaveText('13%');
    await expect(card.locator('.metric-label')).toHaveText(['Tasks per Day', 'Planned Ahead', 'Carry-Over Rate', 'Most Productive Day']);
    await expect(card.locator('.metrics-small')).toContainText('Completion rate 100%');
  });

  test('Workload by Weekday: bars and average line; a bar lists its days, again closes, another switches, and a date opens the Desk', async ({ page }) => {
    await openInsights(page);
    const card = page.locator('.workload-card');
    const bars = card.locator('.workload-bar');
    await expect(bars.locator('.workload-bar-label')).toHaveText(['Mon', 'Tue', 'Fri']);
    await expect(bars.locator('.workload-bar-value')).toHaveText(['6', '8', '2']);
    await expect(card.locator('.workload-avg')).toHaveText('avg 6');
    await expect(card.locator('.insight-callout')).toHaveText("Tue is your heaviest day (8 tasks on average) and Fri your lightest (2). That's about 4× the load of Fri. Click a bar to list those days.");
    const list = card.locator('.workload-days');
    await expect(list).toBeHidden();

    await bars.nth(1).click();
    await expect(page.locator('.insights-panel')).toBeVisible();
    await expect(bars.nth(1)).toHaveAttribute('aria-expanded', 'true');
    await expect(list.locator('.workload-days-title')).toHaveText('Tue · 2 days, newest first');
    await expect(list.locator('.workload-day-chip')).toHaveText(['Dec 8 · 8', 'Dec 1 · 8']);
    await bars.nth(1).click();
    await expect(list).toBeHidden();
    await expect(bars.nth(1)).toHaveAttribute('aria-expanded', 'false');

    await bars.nth(2).click();
    await bars.nth(0).click();
    await expect(bars.nth(2)).toHaveAttribute('aria-expanded', 'false');
    await expect(list.locator('.workload-day-chip')).toHaveText(['Dec 7 · 6']);
    await list.locator('.workload-day-chip').click();
    await expect(page.locator('#date-title')).toHaveText('Monday, December 7, 2026');
  });

  test('Workload by Weekday on a phone with JetBrains Mono Large: the avg label sits right of the bars and covers no count', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-font-family', 'jetbrains');
      localStorage.setItem('work-desk-font-size', 'large');
    });
    await openInsights(page);
    const card = page.locator('.workload-card');
    await card.scrollIntoViewIfNeeded();
    const label = (await card.locator('.workload-avg span').boundingBox())!;
    const lastBar = (await card.locator('.workload-bar').last().boundingBox())!;
    const plot = (await card.locator('.workload-plot').boundingBox())!;
    expect(label.x).toBeGreaterThanOrEqual(lastBar.x + lastBar.width);
    expect(label.x + label.width).toBeLessThanOrEqual(plot.x + plot.width + 1);
    const values = await card.locator('.workload-bar-value').evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ x: r.x, y: r.y, w: r.width, h: r.height })));
    for (const v of values) {
      const overlap = v.x < label.x + label.width && label.x < v.x + v.w && v.y < label.y + label.height && label.y < v.y + v.h;
      expect(overlap).toBe(false);
    }
  });

  test('How You Plan splits same day, ahead, and after into a stacked bar with a legend', async ({ page }) => {
    await openInsights(page);
    const card = page.locator('.planning-card');
    await expect(card.locator('.planning-seg')).toHaveCount(3);
    await expect(card.locator('.planning-seg[data-plan="sameDay"]')).toHaveText('88%');
    await expect(card.locator('.planning-seg[data-plan="soon"]')).toHaveAttribute('title', '1–3 days ahead: 2 (8%)');
    await expect(card.locator('.planning-seg[data-plan="ahead"]')).toHaveAttribute('title', '4+ days ahead: 1 (4%)');
    await expect(card.locator('.legend-item')).toHaveText(['Same day · 21', '1–3 days ahead · 2', '4+ days ahead · 1', 'Logged after · 0']);
    await expect(card.locator('.insight-callout')).toContainText('88% of tasks are written the day you do them.');
  });

  test('Desk Check-ins: 90 days per desk with count, last active, and longest gap; stays in Week view; no cards with no data', async ({ page }) => {
    await openInsights(page, 'Week');
    const card = page.locator('.checkins-card');
    await expect(card.locator('.checkins-row')).toHaveCount(2);
    await expect(card.locator('.checkins-name')).toHaveText(['Work', 'Personal']);
    await expect(card.locator('.checkins-row[data-desk="work"] .checkins-strip i')).toHaveCount(90);
    await expect(card.locator('.checkins-row[data-desk="work"] .checkins-strip i.on')).toHaveCount(6);
    await expect(card.locator('.checkins-row[data-desk="work"] .checkins-stat')).toHaveText(/^6 of 90 days · last active today · longest gap 81 days \(Sep 10 – Nov 29\)$/);
    await expect(card.locator('.checkins-row[data-desk="personal"] .checkins-stat')).toHaveText('2 of 90 days · last active today · longest gap 85 days (Sep 10 – Dec 3)');
    await expect(card.locator('.insight-callout')).toContainText('Personal went 85 days without a check-in');
    await expect(page.locator('.workload-card .workload-bar-label')).toHaveText(['Mon', 'Tue']);
  });

  test('an empty desk shows no new cards', async ({ page }) => {
    await open129(page, {});
    await page.locator('#tab-insights').click();
    await expect(page.locator('.insights-panel')).toBeVisible();
    await expect(page.locator('.checkins-card, .workload-card, .planning-card')).toHaveCount(0);
  });
});

test.describe('Sidebar Up next, calendar rows, vacation look, desk tabs 1.30.0', { tag: ['@sidebar', '@options', '@calendar'] }, () => {
  const work: SeedDays = {
    '2026-12-01': [
      { id: 'w-old', content: 'Left open on Dec 1' },
      { id: 'w-wait', content: 'Dana: capacity numbers', awaiting: true, awaitingFrom: 'Dana', awaitingSince: '2026-12-01', boardColumn: 'active' },
    ],
    '2026-12-08': [{ id: 'w-today', content: 'Today task' }],
    '2026-12-09': ['IDS batch review', 'Scorecard draft', 'Parking permit', 'Book flights'].map((content, i) => ({ id: `w-tom${i}`, content })),
  };
  const templates = [{ id: 'r-fri', content: 'Weekly status email', rule: 'weekly', days: [5] }];
  const upNext = (page: Page) => page.locator('#sidebar-up-next');
  const group = (page: Page, section: string) => page.locator(`#sidebar-up-next .up-next-group[data-section="${section}"]`);
  const openLayout = async (page: Page) => {
    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#show-up-next-toggle');
    await expect(page.locator('#show-up-next-toggle')).toBeVisible();
  };
  const closeOptions = async (page: Page) => {
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('#density-popout')).toBeHidden();
  };

  test('Up next starts on with Awaiting reply and Tomorrow; rows jump to the task and +N more opens the next one', async ({ page }) => {
    await open129(page, { work, templates });
    await expect(upNext(page)).toBeVisible();
    await expect(page.locator('#sidebar-up-next .up-next-group')).toHaveCount(2);
    await expect(group(page, 'awaiting').locator('.up-next-head')).toContainText('Awaiting reply');
    await expect(group(page, 'awaiting').locator('.up-next-row')).toHaveCount(1);
    await expect(group(page, 'awaiting').locator('.up-next-row .up-next-text')).toHaveText('Dana: capacity numbers');
    await expect(group(page, 'awaiting').locator('.up-next-when')).toHaveText('7d');
    await expect(group(page, 'tomorrow').locator('.up-next-meta')).toHaveText('Wed, Dec 9');
    await expect(group(page, 'tomorrow').locator('.up-next-row')).toHaveCount(3);
    await expect(group(page, 'tomorrow').locator('.up-next-more')).toHaveText('+1 more');

    await group(page, 'awaiting').locator('.up-next-row').click();
    await expect(page.locator('#item-w-wait')).toBeVisible();
    await expect(page.locator('#item-w-wait')).toHaveClass(/search-highlight/);
    await expect(upNext(page)).toBeVisible();

    await group(page, 'tomorrow').locator('.up-next-row').first().click();
    await expect(page.locator('#item-w-tom0')).toBeVisible();
    await group(page, 'tomorrow').locator('.up-next-more').click();
    await expect(page.locator('#item-w-tom3')).toBeVisible();
    await expect(page.locator('#item-w-tom3')).toHaveClass(/search-highlight/);
  });

  test('Options: add Left open and Recurring soon, turn lists off, switch Up next off and on; it is saved and Reset restores the defaults', async ({ page }) => {
    await open129(page, { work, templates });
    await openLayout(page);
    await expect(page.locator('#up-next-awaiting')).toBeChecked();
    await expect(page.locator('#up-next-tomorrow')).toBeChecked();
    await expect(page.locator('#up-next-leftOpen')).not.toBeChecked();
    await expect(page.locator('#up-next-recurring')).not.toBeChecked();

    await page.locator('#up-next-leftOpen').click();
    await page.locator('#up-next-recurring').click();
    await expect(group(page, 'leftOpen').locator('.up-next-row .up-next-text')).toHaveText(['Left open on Dec 1']);
    await expect(group(page, 'leftOpen').locator('.up-next-when')).toHaveText('7d');
    await expect(group(page, 'recurring').locator('.up-next-row .up-next-text')).toHaveText(['Weekly status email']);
    await expect(group(page, 'recurring').locator('.up-next-when')).toHaveText('Fri');
    await expect(page.locator('#density-popout')).toBeVisible();

    await page.locator('#up-next-awaiting').click();
    await page.locator('#up-next-tomorrow').click();
    await expect(page.locator('#sidebar-up-next .up-next-group')).toHaveCount(2);
    await expect(group(page, 'awaiting')).toHaveCount(0);

    await page.locator('#show-up-next-toggle').click({ force: true });
    await expect(page.locator('#show-up-next-toggle')).not.toBeChecked();
    await expect(upNext(page)).toBeHidden();
    for (const id of ['awaiting', 'tomorrow', 'leftOpen', 'recurring']) await expect(page.locator(`#up-next-${id}`)).toBeDisabled();
    await expect(page.locator('#up-next-sections')).toHaveClass(/is-off/);
    await page.locator('#show-up-next-toggle').click({ force: true });
    await expect(upNext(page)).toBeVisible();
    await expect(page.locator('#up-next-leftOpen')).toBeEnabled();

    expect(JSON.parse((await page.evaluate(() => localStorage.getItem('work-desk-up-next')))!)).toEqual({ on: true, sections: ['leftOpen', 'recurring'] });
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('#sidebar-up-next .up-next-group')).toHaveCount(2);
    await expect(group(page, 'recurring')).toBeVisible();

    await openLayout(page);
    await page.locator('[data-options-reset="appearance"]').click();
    if (await page.locator('#app-dialog').isVisible()) await answerAppDialog(page);
    await expect(page.locator('#up-next-awaiting')).toBeChecked();
    await expect(page.locator('#up-next-recurring')).not.toBeChecked();
    await expect(group(page, 'awaiting')).toBeVisible();
    await expect(group(page, 'recurring')).toHaveCount(0);
  });

  test('a recurring row opens Recurring; an empty desk shows no Up next; Projects hides it', async ({ page }) => {
    await page.addInitScript(() => { if (!localStorage.getItem('v129-seeded')) localStorage.setItem('work-desk-up-next', JSON.stringify({ on: true, sections: ['recurring'] })); });
    await open129(page, { work, templates: [...templates, { id: 'r-daily', content: 'Daily standup notes', rule: 'daily' }] });
    await expect(group(page, 'recurring').locator('.up-next-text')).toHaveText(['Daily standup notes', 'Weekly status email']);
    await expect(group(page, 'recurring').locator('.up-next-when')).toHaveText(['Tomorrow', 'Fri']);
    await group(page, 'recurring').locator('.up-next-row').first().click();
    await expect(page.locator('#recurring-modal')).not.toHaveClass(/hidden/);
    await page.locator('#recurring-close').click();
    await page.locator('#tab-projects').click();
    await expect(upNext(page)).toBeHidden();
    await page.locator('#tab-personal').click();
    await expect(upNext(page)).toBeHidden();
    await expect(page.locator('#sidebar-up-next .up-next-group')).toHaveCount(0);
  });

  test('Calendar rows: Comfortable and Tall make weeks taller, not wider; Vacation look switches between band, soft tint, and outline', async ({ page }) => {
    await page.addInitScript(() => { if (!localStorage.getItem('v129-seeded')) localStorage.setItem('work-desk-vacations', JSON.stringify([{ start: '2026-12-21', end: '2026-12-31', label: 'Break' }])); });
    await open129(page, { work });
    const day = page.locator('#sidebar-calendar .cal-day:not(.other-month)').first();
    const box = async () => (await day.boundingBox())!;
    const compact = await box();
    expect(compact.height).toBeLessThanOrEqual(32.5);
    await openLayout(page);
    await page.locator('#cal-rows-select').selectOption('comfortable');
    await expect.poll(async () => Math.round((await box()).height)).toBe(36);
    await page.locator('#cal-rows-select').selectOption('tall');
    await expect.poll(async () => Math.round((await box()).height)).toBe(40);
    expect(Math.round((await box()).width)).toBe(Math.round(compact.width));
    await expect(page.locator('html')).toHaveAttribute('data-cal-rows', 'tall');

    const vac = page.locator('#sidebar-calendar .cal-day.vacation').first();
    const look = () => vac.evaluate((el) => { const cs = getComputedStyle(el, '::before'); return { bg: cs.backgroundColor, border: cs.borderTopWidth }; });
    const band = await look();
    expect(band.bg).not.toBe('rgba(0, 0, 0, 0)');
    await page.locator('#vacation-style-select').selectOption('tint');
    await expect.poll(async () => (await look()).bg).not.toBe(band.bg);
    await page.locator('#vacation-style-select').selectOption('outline');
    await expect.poll(look).toEqual({ bg: 'rgba(0, 0, 0, 0)', border: '1px' });
    await expect(page.locator('#density-popout')).toBeVisible();
    const ends = () => page.locator('#sidebar-calendar .cal-day.vacation').evaluateAll((els) => {
      const side = (el: Element, pseudo: string, prop: 'left' | 'right') => getComputedStyle(el, pseudo)[prop];
      const start = els.filter(el => el.classList.contains('vac-start')).map(el => side(el, '::before', 'left'));
      const end = els.filter(el => el.classList.contains('vac-end')).map(el => side(el, '::before', 'right'));
      return { start: [...new Set(start)], end: [...new Set(end)] };
    });
    for (const rows of ['tall', 'comfortable']) {
      await page.locator('#cal-rows-select').selectOption(rows);
      await expect.poll(ends).toEqual({ start: ['2px'], end: ['2px'] });
    }
    await page.locator('#cal-rows-select').selectOption('tall');

    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('html')).toHaveAttribute('data-vacation-style', 'outline');
    await expect(page.locator('html')).toHaveAttribute('data-cal-rows', 'tall');
    await openLayout(page);
    await page.locator('#cal-rows-select').selectOption('compact');
    await page.locator('#vacation-style-select').selectOption('band');
    await expect.poll(async () => (await box()).height).toBeLessThanOrEqual(32.5);
    await expect.poll(async () => (await look()).bg).toBe(band.bg);
  });

  test('desk tabs: the current desk is underlined text, Desk / Insights keeps its pill, and the underline follows a click', async ({ page }) => {
    await open129(page, { work });
    const tabLook = (sel: string) => page.locator(sel).evaluate((el) => {
      const after = getComputedStyle(el, '::after');
      return { bg: getComputedStyle(el).backgroundColor, underline: after.content !== 'none' && parseFloat(after.width) > 4 };
    });
    expect(await tabLook('#tab-work')).toEqual({ bg: 'rgba(0, 0, 0, 0)', underline: true });
    expect((await tabLook('#tab-personal')).underline).toBe(false);
    expect((await tabLook('#tab-desk')).bg).not.toBe('rgba(0, 0, 0, 0)');
    await page.locator('#tab-personal').click();
    expect((await tabLook('#tab-personal')).underline).toBe(true);
    expect((await tabLook('#tab-work')).underline).toBe(false);
  });

  test('JetBrains Mono at Large: long Up next rows cut off with an ellipsis inside the sidebar; no list in the top bar or on a phone', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-font-family', 'jetbrains');
      localStorage.setItem('work-desk-font-size', 'large');
    });
    const long: SeedDays = { ...work, '2026-12-09': [{ id: 'w-long', content: 'A very long task name that will never fit in the narrow sidebar column at all' }] };
    await open129(page, { work: long });
    const fit = await page.locator('#sidebar-up-next .up-next-row').evaluateAll((rows) => {
      const side = document.querySelector('.sidebar')!.getBoundingClientRect();
      return rows.map((r) => {
        const b = r.getBoundingClientRect();
        const text = r.querySelector('.up-next-text') as HTMLElement;
        const when = r.querySelector('.up-next-when') as HTMLElement;
        return { inside: b.left >= side.left && b.right <= side.right, rowFits: r.scrollWidth <= r.clientWidth + 1, whenShown: !when.textContent || when.getBoundingClientRect().right <= b.right + 0.5, ellipsis: getComputedStyle(text).textOverflow };
      });
    });
    expect(fit.length).toBe(2);
    for (const r of fit) expect(r).toEqual({ inside: true, rowFits: true, whenShown: true, ellipsis: 'ellipsis' });

    await page.evaluate(() => document.documentElement.setAttribute('data-sidebar-bar', ''));
    await expect(upNext(page)).toBeHidden();
    await page.evaluate(() => document.documentElement.removeAttribute('data-sidebar-bar'));
    await expect(upNext(page)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(upNext(page)).toBeHidden();
  });

  test('1.31.1: Up next is one soft card, quieter than Today\'s Progress, with a line between lists; rows still work and no empty card shows', async ({ page }) => {
    await open129(page, { work, templates });
    const look = (sel: string) => page.locator(sel).evaluate((el) => {
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, border: s.borderTopWidth, borderColor: s.borderTopColor, radius: s.borderTopLeftRadius };
    });
    const card = await look('#sidebar-up-next');
    const progress = await look('#sidebar-today-glance');
    expect(card.border).toBe('1px');
    expect(card.radius).toBe('8px');
    expect(card.bg).not.toBe('rgba(0, 0, 0, 0)');
    const alpha = (c: string) => Number(/[\d.]+(?=\)$)/.exec(c.replace(/^rgb\([^)]*\)$/, 'a 1)'))?.[0] ?? 1);
    expect(alpha(card.bg), 'fainter fill than Today\'s Progress').toBeLessThan(alpha(progress.bg));
    expect(alpha(card.borderColor), 'fainter outline than Today\'s Progress').toBeLessThan(alpha(progress.borderColor));
    expect(await group(page, 'awaiting').evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe('0px');
    expect(await group(page, 'tomorrow').evaluate((el) => getComputedStyle(el).borderTopWidth), 'a hairline above the second list').toBe('1px');
    const inside = await page.evaluate(() => {
      const c = document.getElementById('sidebar-up-next')!.getBoundingClientRect();
      return [...document.querySelectorAll('#sidebar-up-next .up-next-row')].every((r) => {
        const b = r.getBoundingClientRect();
        return b.left >= c.left && b.right <= c.right;
      });
    });
    expect(inside, 'rows sit inside the card').toBe(true);

    await group(page, 'awaiting').locator('.up-next-row').click();
    await expect(page.locator('#item-w-wait')).toBeVisible();

    await openLayout(page);
    await page.locator('#show-up-next-toggle').click();
    await closeOptions(page);
    await expect(upNext(page), 'Up next off leaves no empty card').toBeHidden();
  });
});

test.describe('Board options, status line, slim add bar, awaiting line 1.30.0', { tag: ['@board', '@options'] }, () => {
  const work: SeedDays = {
    '2026-12-07': [{ id: 'b-left', content: 'Left open yesterday' }],
    '2026-12-08': [
      { id: 'b-new', content: 'Review IDS batch results' },
      { id: 'b-com', content: 'Scorecard draft', comments: [{ id: 'c1', content: 'started', createdAt: '2026-12-08T09:10:00' }] },
      { id: 'b-wait', content: 'Capacity numbers', awaiting: true, awaitingFrom: 'Dana', awaitingSince: '2026-12-01', boardColumn: 'active' },
      { id: 'b-wait0', content: 'Vendor quote', awaiting: true, awaitingFrom: 'Acme', awaitingSince: '2026-12-08', boardColumn: 'active' },
      { id: 'b-done', content: 'Standup notes', completed: true, boardColumn: 'done' },
    ],
  };
  const html = (page: Page) => page.locator('html');
  const openBoard = async (page: Page) => {
    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#status-line-select');
    await expect(page.locator('#status-line-select')).toBeVisible();
  };
  const box = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!;
  const sameRow = (a: { y: number; height: number }, b: { y: number; height: number }) => a.y < b.y + b.height && b.y < a.y + a.height;
  const actionOpacity = (page: Page, id: string) => page.locator(`#item-${id} .card-action`).first().evaluate((el) => getComputedStyle(el).opacity);

  test('Options → Board: the row opens the section; status line switches beside and under; each switch flips the board and the popout stays open', async ({ page }) => {
    await open129(page, { work });
    await expect(html(page)).toHaveAttribute('data-status-line', 'below');
    for (const attr of ['data-compact-empty', 'data-plain-columns', 'data-hover-actions']) await expect(html(page)).toHaveAttribute(attr, 'on');
    await page.locator('#density-toggle').click();
    if (!(await page.locator('#options-pane-appearance').isVisible())) await page.locator('.options-nav-btn[data-options-tab="appearance"]').click();
    await page.locator('[data-options-open="board"]').click();
    await expect(page.locator('[data-options-section="board"]')).toBeVisible();
    await expect(page.locator('[data-options-open="board"] .options-row-desc')).toHaveText('Status line, columns, card actions');

    let bar = await box(page, '#progress-bar');
    let done = await box(page, '#stats-done');
    expect(bar.height).toBeLessThanOrEqual(4.5);
    expect(bar.y + bar.height).toBeLessThanOrEqual(done.y);
    await expect(page.locator('#stats-summary')).toContainText('2 awaiting reply');
    expect(sameRow(done, await box(page, '#stats-summary'))).toBe(true);
    expect(sameRow(done, await box(page, '#carry-forward-wrap'))).toBe(true);

    await page.locator('#status-line-select').selectOption('beside');
    await expect(html(page)).toHaveAttribute('data-status-line', 'beside');
    bar = await box(page, '#progress-bar');
    done = await box(page, '#stats-done');
    expect(sameRow(bar, done)).toBe(true);
    expect(bar.x).toBeGreaterThan(done.x + done.width);
    expect(sameRow(done, await box(page, '#carry-forward-wrap'))).toBe(true);
    await expect(page.locator('#density-popout')).toBeVisible();

    const emptyIcon = page.locator('.column-empty-icon').first();
    await expect(emptyIcon).toBeHidden();
    await page.locator('#compact-empty-toggle').click({ force: true });
    await expect(html(page)).toHaveAttribute('data-compact-empty', 'off');
    await expect(emptyIcon).toBeVisible();
    await page.locator('#compact-empty-toggle').click({ force: true });
    await expect(emptyIcon).toBeHidden();

    const colBg = () => page.locator('.board-column.active').evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(await colBg()).toBe('none');
    await page.locator('#plain-columns-toggle').click({ force: true });
    await expect(html(page)).toHaveAttribute('data-plain-columns', 'off');
    await expect.poll(colBg).toContain('gradient');
    await page.locator('#plain-columns-toggle').click({ force: true });
    await expect.poll(colBg).toBe('none');

    await page.locator('#hover-actions-toggle').click({ force: true });
    await expect(html(page)).toHaveAttribute('data-hover-actions', 'off');
    await expect(page.locator('#hover-actions-toggle')).not.toBeChecked();
    await expect(page.locator('#density-popout')).toBeVisible();
    await expect(page.locator('[data-options-open="board"]')).toHaveAttribute('title', /Status beside bar/);

    await page.reload();
    await dismissAuthModal(page);
    await expect(html(page)).toHaveAttribute('data-status-line', 'beside');
    await expect(html(page)).toHaveAttribute('data-hover-actions', 'off');
    expect(await actionOpacity(page, 'b-new')).not.toBe('0');

    await openBoard(page);
    await page.locator('[data-options-reset="appearance"]').click();
    if (await page.locator('#app-dialog').isVisible()) await answerAppDialog(page);
    await expect(html(page)).toHaveAttribute('data-status-line', 'below');
    await expect(html(page)).toHaveAttribute('data-hover-actions', 'on');
    await expect(page.locator('#status-line-select')).toHaveValue('below');
    await expect(page.locator('#hover-actions-toggle')).toBeChecked();
  });

  test('card actions show on hover or keyboard focus, the comment count with them (1.31.1); clicking edit after hovering works', async ({ page }) => {
    await open129(page, { work });
    await page.mouse.move(2, 2);
    await expect.poll(() => actionOpacity(page, 'b-new')).toBe('0');
    const comments = page.locator('#item-b-com .card-action.has-comments');
    await expect(comments).toHaveText('comments (1)');
    await expect.poll(() => comments.evaluate((el) => getComputedStyle(el).opacity)).toBe('0');
    expect(await page.locator('#item-b-com .card-overflow-btn').evaluate((el) => getComputedStyle(el).opacity)).toBe('0');
    await page.locator('#item-b-com').hover();
    await expect.poll(() => comments.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeGreaterThan(0.5);
    await comments.click();
    await expect(page.locator('#item-b-com .comments-panel')).toBeVisible();
    await page.mouse.move(2, 2);
    await expect(page.locator('#item-b-com .comments-panel .comment-text').first(), 'open comments stay in view without hovering').toBeVisible();

    await page.locator('#item-b-new').hover();
    await expect.poll(() => actionOpacity(page, 'b-new')).not.toBe('0');
    await page.locator('#item-b-new .card-action', { hasText: 'edit' }).click();
    await expect(page.locator('#item-b-new .edit-wrap, #item-b-new [contenteditable="true"]').first()).toBeVisible();
    await page.keyboard.press('Escape');

    await page.mouse.move(2, 2);
    await page.locator('#item-b-com .card-overflow-btn').focus();
    await expect.poll(() => actionOpacity(page, 'b-com')).not.toBe('0');
  });

  test('touch screens always show card actions, whatever the switch says', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await open129(page, { work });
    await expect(html(page)).toHaveAttribute('data-hover-actions', 'on');
    expect(Number(await actionOpacity(page, 'b-new'))).toBeGreaterThan(0.5);
    await context.close();
  });

  test('awaiting cards read "Waiting on <name> · <wait>" in muted text with a dot in the awaiting color', async ({ page }) => {
    await open129(page, { work });
    const line = page.locator('#item-b-wait .awaiting-from');
    await expect(line).toHaveText('Waiting on Dana · 7 days');
    await expect(line.locator('strong')).toHaveText('Dana');
    await expect(page.locator('#item-b-wait0 .awaiting-from')).toHaveText('Waiting on Acme · since today');
    const look = await line.evaluate((el) => {
      const dot = getComputedStyle(el, '::before');
      const ink = getComputedStyle(el).getPropertyValue('--awaiting-ink').trim();
      const probe = document.createElement('span');
      probe.style.color = ink || '#0ea5e9';
      document.body.appendChild(probe);
      const inkRgb = getComputedStyle(probe).color;
      probe.remove();
      const muted = document.createElement('span');
      muted.style.color = 'var(--text-muted)';
      el.appendChild(muted);
      const mutedRgb = getComputedStyle(muted).color;
      muted.remove();
      return { color: getComputedStyle(el).color, mutedRgb, dotBg: dot.backgroundColor, inkRgb, dotW: dot.width };
    });
    expect(look.color).toBe(look.mutedRgb);
    expect(look.dotBg).toBe(look.inkRgb);
    expect(look.dotW).toBe('6px');
  });

  test('slim add bar: Task / Note / Recurring sit in the input row and still work; phones keep the stacked dock', async ({ page }) => {
    await open129(page, { work });
    const toggle = await box(page, '.add-form .type-toggle');
    const input = await box(page, '#add-editor-host');
    expect(sameRow(toggle, input)).toBe(true);
    expect(toggle.x + toggle.width).toBeLessThan(input.x);
    expect((await box(page, '#add-form')).height).toBeLessThan(60);
    await expect(page.locator('.add-form .type-toggle-divider')).toBeHidden();

    await page.locator('.type-btn[data-type="note"]').click();
    await expect(page.locator('.type-btn[data-type="note"]')).toHaveClass(/active/);
    await page.locator('.type-btn[data-type="task"]').click();
    await expect(page.locator('.type-btn[data-type="task"]')).toHaveClass(/active/);
    await page.locator('#recurring-btn').click();
    await expect(page.locator('#recurring-modal')).not.toHaveClass(/hidden/);
    await page.locator('#recurring-close').click();

    await page.setViewportSize({ width: 390, height: 844 });
    const pToggle = await box(page, '.add-form .type-toggle');
    const pInput = await box(page, '#add-editor-host');
    expect(pToggle.y + pToggle.height).toBeLessThanOrEqual(pInput.y);
  });

  test('JetBrains Mono at Large: status line and add bar fit at 1440 and 820 in both layouts, and the input drops under the switch when narrow', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-font-family', 'jetbrains');
      localStorage.setItem('work-desk-font-size', 'large');
    });
    await open129(page, { work });
    const fits = () => page.evaluate(() => {
      const main = document.querySelector('.header-actions')!.getBoundingClientRect();
      return [...document.querySelectorAll('.stats-block > *, .stats-block p, .stats-block .carry-forward-wrap, #add-form, #add-form .type-toggle, #add-form .add-row')]
        .filter((el) => (el as HTMLElement).offsetParent)
        .filter((el) => { const b = el.getBoundingClientRect(); return b.right > main.right + 1 || el.scrollWidth > el.clientWidth + 1; })
        .map((el) => el.id || el.className);
    });
    for (const width of [1440, 820]) {
      await page.setViewportSize({ width, height: 900 });
      for (const line of ['below', 'beside']) {
        await page.evaluate((l) => document.documentElement.setAttribute('data-status-line', l), line);
        expect(await fits(), `${width} ${line}`).toEqual([]);
      }
    }
    const toggle = await box(page, '.add-form .type-toggle');
    const input = await box(page, '#add-editor-host');
    expect(input.width).toBeGreaterThan(220);
    expect(toggle.y + toggle.height).toBeLessThanOrEqual(input.y);
  });
});

test.describe('Effects 1.30.0: ink strike, all-done shine, smooth moves, day slide, lift, frosted, seasonal', { tag: ['@board', '@options'] }, () => {
  const work: SeedDays = {
    '2026-12-07': [{ id: 'y-1', content: 'Yesterday task' }],
    '2026-12-08': [
      { id: 'e-a', content: 'Review IDS batch results' },
      { id: 'e-b', content: 'Draft scorecard summary' },
      { id: 'e-done', content: 'Standup notes', completed: true, boardColumn: 'done' },
    ],
  };
  const lastOne: SeedDays = {
    '2026-12-08': [
      { id: 'l-a', content: 'Final task' },
      { id: 'l-done', content: 'Standup notes', completed: true, boardColumn: 'done' },
    ],
  };
  const html = (page: Page) => page.locator('html');
  /** Completes a task and reads the result in the same tick, before the 260ms glide finishes. */
  const completeNow = (page: Page, id: string) => page.evaluate((taskId) => {
    (document.querySelector(`#item-${taskId} .complete-edge`) as HTMLElement).click();
    const card = document.getElementById(`item-${taskId}`)!;
    const bar = document.getElementById('progress-bar')!;
    return {
      ink: card.querySelector('.item-content.ink-strike') !== null,
      inkSpans: card.querySelectorAll('.ink-strike .ink').length,
      glides: card.getAnimations().length,
      allDone: bar.classList.contains('all-done'),
      shine: bar.classList.contains('shine'),
    };
  }, id);
  const slideNow = (page: Page, sel: string) => page.evaluate((s) => {
    document.getElementById('item-lists')!.getAnimations().forEach((a) => a.finish());
    (document.querySelector(s) as HTMLElement).click();
    return document.getElementById('item-lists')!.getAnimations().map((a) => String((a.effect as KeyframeEffect).getKeyframes()[0].transform));
  }, sel);
  const openEffects = async (page: Page) => {
    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#card-lift-toggle');
    await expect(page.locator('#card-lift-toggle')).toBeAttached();
  };

  test('completing a task draws an ink strike once and glides the card; a re-render shows a plain strike', async ({ page }) => {
    await open129(page, { work });
    const result = await completeNow(page, 'e-a');
    expect(result.ink).toBe(true);
    expect(result.inkSpans).toBeGreaterThan(0);
    expect(result.glides).toBeGreaterThan(0);
    expect(result.allDone).toBe(false);
    await expect(page.locator('.board-column.done #item-e-a')).toBeVisible();
    await expect(page.locator('#item-e-a .ink').first()).toHaveCSS('animation-name', 'ink-draw');

    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('#item-e-a .item-content')).toBeVisible();
    await expect(page.locator('#item-e-a .ink-strike')).toHaveCount(0);
  });

  test('with Strike completed tasks off, completing a task draws no ink', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('work-desk-strike-completed', 'false'));
    await open129(page, { work });
    expect((await completeNow(page, 'e-a')).ink).toBe(false);
  });

  test('finishing the last task makes the bar glow and sweep once; reloading keeps the glow without the sweep', async ({ page }) => {
    await open129(page, { work: lastOne });
    await expect(page.locator('#progress-bar')).not.toHaveClass(/all-done/);
    const result = await completeNow(page, 'l-a');
    expect(result.allDone).toBe(true);
    expect(result.shine).toBe(true);
    await expect(page.locator('#progress-bar')).not.toHaveClass(/shine/, { timeout: 4000 });
    await expect(page.locator('#progress-bar')).toHaveClass(/all-done/);

    await page.locator('#item-l-a .complete-edge').click();
    await expect(page.locator('#progress-bar')).not.toHaveClass(/all-done/);

    await page.locator('#item-l-a .complete-edge').click();
    await expect(page.locator('#progress-bar')).toHaveClass(/all-done/);
    await page.reload();
    await dismissAuthModal(page);
    await expect(page.locator('#progress-bar')).toHaveClass(/all-done/);
    await expect(page.locator('#progress-bar')).not.toHaveClass(/shine/);
  });

  test('the day arrows slide the board in the direction of travel; switching desks does not slide', async ({ page }) => {
    await open129(page, { work });
    const next = await slideNow(page, '#next-day');
    expect(next).toHaveLength(1);
    expect(next[0]).toContain('translateX(28px)');
    await expect(page.locator('#current-date, .date-title').first()).toContainText('December 9');
    const prev = await slideNow(page, '#prev-day');
    expect(prev).toHaveLength(1);
    expect(prev[0]).toContain('translateX(-28px)');
    const rapid = await page.evaluate(() => {
      document.getElementById('next-day')!.click();
      document.getElementById('next-day')!.click();
      return document.getElementById('item-lists')!.getAnimations().length;
    });
    expect(rapid).toBe(1);
    expect(await slideNow(page, '#tab-personal')).toHaveLength(0);
  });

  test('reduced motion: no ink, sweep, glide, slide, or season layer', async ({ browser }) => {
    const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem('work-desk-seasonal', 'true'));
    await open129(page, { work: lastOne });
    await expect(html(page)).toHaveAttribute('data-seasonal', 'on');
    expect(await page.locator('.season-layer').evaluate((el) => getComputedStyle(el).display)).toBe('none');
    const result = await completeNow(page, 'l-a');
    expect(result).toMatchObject({ ink: false, glides: 0, allDone: true });
    expect(await page.locator('#progress-bar').evaluate((el) => getComputedStyle(el, '::after').animationName)).toBe('none');
    expect(await slideNow(page, '#next-day')).toHaveLength(0);
    await context.close();
  });

  test('Options → Effects: lift, frosted, and seasonal switches each work, persist, and reset; the popout stays open', async ({ page }) => {
    await open129(page, { work });
    for (const attr of ['data-card-lift', 'data-frosted', 'data-seasonal']) await expect(html(page)).toHaveAttribute(attr, 'off');
    await expect(page.locator('.season-layer')).toHaveCount(0);
    await openEffects(page);
    await expect(page.locator('[data-options-open="effects"] .options-row-desc')).toHaveText('Glow, lift, frosted, seasonal');
    for (const id of ['card-lift-toggle', 'frosted-toggle', 'seasonal-toggle']) await expect(page.locator(`#${id}`)).not.toBeChecked();

    await page.locator('#card-lift-toggle').click({ force: true });
    await expect(html(page)).toHaveAttribute('data-card-lift', 'on');
    await page.locator('#seasonal-toggle').click({ force: true });
    await expect(html(page)).toHaveAttribute('data-seasonal', 'on');
    const layer = page.locator('#desk-view .desk-sticky > .season-layer');
    await expect(layer).toHaveAttribute('data-season', 'snow');
    await expect(layer.locator('.season-flake')).toHaveCount(12);
    expect(await layer.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none');

    const column = page.locator('.board-column.new');
    await page.locator('#frosted-toggle').click({ force: true });
    await expect(html(page)).toHaveAttribute('data-frosted', 'on');
    await expect(page.locator('#density-popout')).toBeVisible();
    expect(await column.evaluate((el) => getComputedStyle(el).backdropFilter)).toBe('none');
    await openOptionsSectionFor(page, '#bg-pattern-toggle');
    await page.locator('#bg-pattern-toggle').click({ force: true });
    await expect.poll(() => column.evaluate((el) => getComputedStyle(el).backdropFilter)).toContain('blur');
    await expect(page.locator('[data-options-open="effects"]')).toHaveAttribute('title', /Lift · .*Frosted · Seasonal/);

    await page.keyboard.press('Escape');
    await expect(page.locator('#density-popout')).toBeHidden();
    await page.locator('#item-e-a').hover();
    await expect.poll(() => page.locator('#item-e-a').evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m42)).toBeCloseTo(-2, 0);

    await page.reload();
    await dismissAuthModal(page);
    for (const attr of ['data-card-lift', 'data-frosted', 'data-seasonal']) await expect(html(page)).toHaveAttribute(attr, 'on');
    await expect(layer.locator('.season-flake')).toHaveCount(12);

    await openEffects(page);
    await page.locator('#seasonal-toggle').click({ force: true });
    await expect(page.locator('.season-layer')).toHaveCount(0);
    await page.locator('#seasonal-toggle').click({ force: true });
    await expect(layer).toHaveCount(1);
    await page.locator('[data-options-reset="appearance"]').click();
    if (await page.locator('#app-dialog').isVisible()) await answerAppDialog(page);
    for (const attr of ['data-card-lift', 'data-frosted', 'data-seasonal']) await expect(html(page)).toHaveAttribute(attr, 'off');
    for (const id of ['card-lift-toggle', 'frosted-toggle', 'seasonal-toggle']) await expect(page.locator(`#${id}`)).not.toBeChecked();
    await expect(page.locator('.season-layer')).toHaveCount(0);
  });

  test('frosted panels: sliders show with the switch, change see-through and blur, persist, reset; columns keep their colors unless Matching columns is on', async ({ page }) => {
    await page.addInitScript(() => {
      if (localStorage.getItem('frost-seeded')) return;
      localStorage.setItem('frost-seeded', '1');
      localStorage.setItem('work-desk-bg-pattern-on', 'true');
      localStorage.setItem('work-desk-plain-columns', 'false');
    });
    await open129(page, { work });
    await openEffects(page);
    const controls = page.locator('#frost-controls');
    await expect(controls).toBeHidden();
    await page.locator('#frosted-toggle').click({ force: true });
    await expect(controls).toBeVisible();
    await expect(page.locator('#frost-alpha-val')).toHaveText('38%');
    await expect(page.locator('#frost-blur-val')).toHaveText('8px');

    const bg = (col: string) => page.locator(`.board-column.${col}`).evaluate((el) => getComputedStyle(el).backgroundImage);
    const blur = () => page.locator('.board-column.new').evaluate((el) => getComputedStyle(el).backdropFilter);
    await expect.poll(blur).toContain('blur(8px)');
    const [newBg, activeBg] = [await bg('new'), await bg('active')];
    expect(newBg).toContain('gradient');
    expect(newBg).not.toBe(activeBg);

    await page.locator('#frost-blur').fill('14');
    await expect(page.locator('#frost-blur-val')).toHaveText('14px');
    await expect.poll(blur).toContain('blur(14px)');
    await page.locator('#frost-alpha').fill('60');
    await expect(page.locator('#frost-alpha-val')).toHaveText('60%');
    expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--frost-solid'))).toBe('40%');
    await expect(page.locator('#density-popout')).toBeVisible();

    await page.locator('#frost-alpha').fill('100');
    await expect(page.locator('#frost-alpha-val')).toHaveText('100%');
    expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--frost-solid'))).toBe('0%');
    const tints = await Promise.all(['new', 'active', 'done'].map(bg));
    for (const t of tints) expect(t).toContain('gradient');
    expect(new Set(tints).size, 'each column keeps its own color when fully see-through').toBe(3);
    await page.locator('#frost-alpha').fill('60');

    await openOptionsSectionFor(page, '#plain-columns-toggle');
    await page.locator('#plain-columns-toggle').click({ force: true });
    await expect(page.locator('html')).toHaveAttribute('data-plain-columns', 'on');
    await expect.poll(async () => (await bg('new')) === (await bg('active'))).toBe(true);
    await page.locator('#plain-columns-toggle').click({ force: true });
    await expect.poll(async () => (await bg('new')) !== (await bg('active'))).toBe(true);

    await page.reload();
    await dismissAuthModal(page);
    await expect.poll(blur).toContain('blur(14px)');
    await openEffects(page);
    await expect(page.locator('#frost-alpha')).toHaveValue('60');
    await expect(page.locator('#frost-blur')).toHaveValue('14');
    const solid = () => page.evaluate(() => document.documentElement.style.getPropertyValue('--frost-solid'));
    expect(await solid()).toBe('40%');
    await page.evaluate(() => (0, eval)('paintTheme')('dark'));
    expect(await solid(), 'switching themes keeps the see-through setting').toBe('40%');
    await expect.poll(blur).toContain('blur(14px)');

    await page.locator('[data-options-reset="appearance"]').click();
    if (await page.locator('#app-dialog').isVisible()) await answerAppDialog(page);
    await expect(page.locator('#frost-alpha')).toHaveValue('38');
    await expect(page.locator('#frost-blur')).toHaveValue('8');
    await expect(controls).toBeHidden();
  });

  test('1.31.3: on a phone with Frosted + pattern, the Add task dock stays at the bottom and never covers the date header', { tag: '@phone' }, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.addInitScript(() => {
      if (localStorage.getItem('frost-phone-seeded')) return;
      localStorage.setItem('frost-phone-seeded', '1');
      localStorage.setItem('work-desk-theme', 'kanagawa');
      localStorage.setItem('work-desk-font-family', 'jetbrains');
      localStorage.setItem('work-desk-font-size', 'large');
      localStorage.setItem('work-desk-bg-pattern-on', 'true');
      localStorage.setItem('work-desk-bg-pattern', 'waves');
      localStorage.setItem('work-desk-frosted', 'true');
    });
    await open129(page, { work });
    const layout = await page.evaluate(() => {
      const sticky = document.querySelector('.desk-sticky')!;
      const header = sticky.querySelector('header')!.getBoundingClientRect();
      const form = document.querySelector('#add-form')!.getBoundingClientRect();
      return {
        stickyBackdrop: getComputedStyle(sticky).backdropFilter,
        beforeBackdrop: getComputedStyle(sticky, '::before').backdropFilter,
        headerBottom: Math.round(header.bottom),
        formTop: Math.round(form.top),
        formBottom: Math.round(form.bottom),
        formLeft: Math.round(form.left),
        formRight: Math.round(form.right),
        vh: window.innerHeight,
      };
    });
    expect(layout.stickyBackdrop).toBe('none');
    expect(layout.beforeBackdrop).toContain('blur(8px)');
    expect(layout.formBottom).toBe(layout.vh);
    expect(layout.formLeft).toBe(0);
    expect(layout.formRight).toBe(390);
    expect(layout.formTop).toBeGreaterThan(layout.headerBottom + 100);
    await context.close();
  });

  test('the seasonal layer follows today: petals in spring, fireflies in summer, leaves in fall; browsing other days keeps it', async ({ browser }) => {
    for (const [now, season] of [['2027-04-14', 'petal'], ['2027-07-14', 'firefly'], ['2027-10-14', 'leaf'], ['2027-02-14', 'snow']]) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await page.clock.setFixedTime(new Date(`${now}T10:00:00`));
      await page.addInitScript(() => localStorage.setItem('work-desk-seasonal', 'true'));
      await page.goto(DESK_URL);
      await dismissAuthModal(page);
      const layer = page.locator('#desk-view .desk-sticky > .season-layer');
      await expect(layer, now).toHaveAttribute('data-season', season);
      await page.locator('#next-day').click();
      await expect(layer).toHaveAttribute('data-season', season);
      await context.close();
    }
  });

  test('phones hide the card lift switch and the season layer still fits the header', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem('work-desk-seasonal', 'true'));
    await open129(page, { work });
    const fit = await page.evaluate(() => {
      const head = document.querySelector('#desk-view .desk-sticky')!.getBoundingClientRect();
      const layer = document.querySelector('.season-layer')!.getBoundingClientRect();
      return Math.abs(head.width - layer.width) < 1 && Math.abs(head.height - layer.height) < 1;
    });
    expect(fit).toBe(true);
    await expect(page.locator('#card-lift-toggle').locator('xpath=ancestor::label[1]')).toHaveClass(/phone-hide/);
    await context.close();
  });
});

test.describe('1.31.0 card text font and columns same height', { tag: ['@options', '@board'] }, () => {
  const work: SeedDays = {
    '2026-12-08': [
      { id: 'c-act', content: 'Ask Geri, Ana, and JD to test the canvas async standup', boardColumn: 'active',
        comments: [{ id: 'cm1', content: 'If successful, roll it out to the team', createdAt: '2026-12-08T09:47:00' }] },
      { id: 'c-d1', content: 'Update the ACE Dashboard', completed: true, boardColumn: 'done' },
      { id: 'c-d2', content: 'ACE Standup', completed: true, boardColumn: 'done' },
      { id: 'c-d3', content: 'Generate monthly wins and add them to the ACE dashboard', completed: true, boardColumn: 'done' },
      { id: 'c-d4', content: "Generate December's monthly scorecard", completed: true, boardColumn: 'done' },
    ],
  };
  const html = (page: Page) => page.locator('html');
  const fontOf = (page: Page, sel: string) => page.locator(sel).first().evaluate((el) => getComputedStyle(el).fontFamily);
  const heights = (page: Page) => page.locator('.sprint-board > .board-column').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));

  test('Typography: the switch shows Card text font; cards, comments, and the editor use it while headings keep the main font; it persists and resets', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-font-family', 'jetbrains');
      localStorage.setItem('work-desk-keep-comments-open', 'true');
      localStorage.setItem('work-desk-expanded-comments', JSON.stringify(['c-act']));
    });
    await open129(page, { work });
    await expect(html(page)).toHaveAttribute('data-card-font', 'off');
    expect(await fontOf(page, '#item-c-act .item-content')).toContain('JetBrains Mono');

    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#font-family-select');
    await expect(page.locator('#card-font-row')).toBeHidden();
    await page.locator('#card-font-toggle').click({ force: true });
    await expect(html(page)).toHaveAttribute('data-card-font', 'on');
    await expect(page.locator('#card-font-row')).toBeVisible();
    await expect(page.locator('#card-font-select')).toHaveValue('inter');
    await expect.poll(() => fontOf(page, '#item-c-act .item-content')).toContain('Inter');
    await expect(page.locator('#density-popout')).toBeVisible();

    await page.locator('#card-font-select').selectOption('merriweather');
    await expect.poll(() => fontOf(page, '#item-c-act .item-content')).toContain('Merriweather');
    expect(await fontOf(page, '#item-c-d4 .item-content')).toContain('Merriweather');
    await page.keyboard.press('Escape');
    await expect(page.locator('#density-popout')).toBeHidden();
    if (!(await page.locator('#item-c-act .comment-text').count())) await page.locator('#item-c-act .card-action.has-comments').click();
    await expect(page.locator('#item-c-act .comment-text')).toBeVisible();
    expect(await fontOf(page, '#item-c-act .comment-text')).toContain('Merriweather');
    await expect(page.locator('#item-c-act .comment-time, #item-c-act .comment-meta').first()).toBeVisible();
    expect(await fontOf(page, '#item-c-act .comment-meta'), 'the comment time keeps the main font').toContain('JetBrains Mono');
    for (const sel of ['#date-title', '.board-column-header', '#item-c-act .tag-chip, #item-c-act .card-action']) {
      if (await page.locator(sel).count()) expect(await fontOf(page, sel), sel).toContain('JetBrains Mono');
    }
    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#font-family-select');
    await expect(page.locator('[data-options-open="typography"]')).toHaveAttribute('title', /Cards in Merriweather/);
    await expect(page.locator('#density-popout')).toBeVisible();

    await page.evaluate(() => localStorage.setItem('work-desk-theme', 'moss'));
    await page.reload();
    await dismissAuthModal(page);
    await expect(html(page)).toHaveAttribute('data-card-font', 'on');
    expect(await fontOf(page, '#item-c-act .item-content'), 'a theme does not wipe the card font').toContain('Merriweather');
    await page.locator('#item-c-act .item-content').dblclick();
    const editor = page.locator('#item-c-act .rich-editor.edit-input');
    if (await editor.count()) expect(await fontOf(page, '#item-c-act .rich-editor.edit-input')).toContain('Merriweather');
    await page.keyboard.press('Escape');

    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#card-font-toggle');
    await page.locator('#card-font-toggle').click({ force: true });
    await expect(html(page)).toHaveAttribute('data-card-font', 'off');
    await expect(page.locator('#card-font-row')).toBeHidden();
    await expect.poll(() => fontOf(page, '#item-c-act .item-content')).toContain('JetBrains Mono');
    expect(await page.evaluate(() => localStorage.getItem('work-desk-card-font'))).toBe('merriweather');
  });

  test('Typography rows fit under JetBrains Mono at Large on a phone and on desktop', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-font-family', 'jetbrains');
      localStorage.setItem('work-desk-font-size', 'large');
      localStorage.setItem('work-desk-card-font-on', 'true');
    });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      if (width === 390) {
        await open129(page, { work });
        await page.locator('#mobile-menu-btn').click();
        await page.locator('#mobile-menu-options').click();
      } else {
        await page.reload();
        await dismissAuthModal(page);
        await page.locator('#density-toggle').click();
      }
      await openOptionsSectionFor(page, '#card-font-select');
      await expect(page.locator('#card-font-row')).toBeVisible();
      const fit = await page.locator('[data-options-section="typography"]').evaluate((sec) => {
        const box = sec.getBoundingClientRect();
        return [...sec.querySelectorAll('.customize-toggle, .customize-select-row:not([hidden]), select')].every((el) => {
          const r = el.getBoundingClientRect();
          return r.left >= box.left - 1 && r.right <= box.right + 1 && el.scrollWidth <= el.clientWidth + 1;
        });
      });
      expect(fit, `width ${width}`).toBe(true);
      await page.keyboard.press('Escape');
    }
  });

  test('Columns same height: off keeps each column its own height; on, all three match the tallest; Completed collapsed and stacked widths behave', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-auto-collapse-completed', 'true');
      localStorage.setItem('work-desk-auto-collapse-completed-at', '3');
    });
    await open129(page, { work });
    await expect(html(page)).toHaveAttribute('data-equal-columns', 'off');
    await page.locator('.board-column.done .done-sub.collapsible').click();
    await expect(page.locator('#item-c-d4')).toBeVisible();
    let [n, a, d] = await heights(page);
    expect(n).toBeLessThan(d - 40);

    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#equal-columns-toggle');
    await page.locator('#equal-columns-toggle').click({ force: true });
    await expect(html(page)).toHaveAttribute('data-equal-columns', 'on');
    await expect.poll(async () => new Set(await heights(page)).size).toBe(1);
    [n, a, d] = await heights(page);
    expect(Math.abs(n - d)).toBeLessThanOrEqual(1);
    const overlap = await page.evaluate(() => {
      const last = [...document.querySelectorAll('.board-column.done [data-drop-target="completed"] .item-card')].pop()!.getBoundingClientRect();
      const shelved = document.querySelector('.board-column.done [data-drop-target="shelved"]')!.getBoundingClientRect();
      return last.bottom - shelved.top;
    });
    expect(overlap, 'Shelved never draws over the Completed cards').toBeLessThanOrEqual(0);
    const awaitingGap = await page.evaluate(() => {
      const active = document.querySelector('.board-column.active .active-section')!.getBoundingClientRect();
      const awaiting = document.querySelector('.board-column.active .awaiting-section')!.getBoundingClientRect();
      return awaiting.top - active.bottom;
    });
    expect(awaitingGap, 'Awaiting reply sits right under Active; the extra space goes below it').toBeLessThan(24);
    await expect(page.locator('[data-options-open="board"]')).toHaveAttribute('title', /Same-height columns/);
    await expect(page.locator('#density-popout')).toBeVisible();
    await page.keyboard.press('Escape');

    // Drop into the stretched space at the bottom of New
    const card = page.locator('#item-c-act');
    const cb = (await card.boundingBox())!;
    await page.mouse.move(cb.x + cb.width * 0.4, cb.y + cb.height / 2);
    await page.mouse.down();
    await page.mouse.move(cb.x + cb.width * 0.4 + 15, cb.y + cb.height / 2 + 10, { steps: 4 });
    const nb = (await page.locator('.board-column.new').boundingBox())!;
    await page.mouse.move(nb.x + nb.width / 2, nb.y + nb.height - 30, { steps: 10 });
    await page.mouse.move(nb.x + nb.width / 2, nb.y + nb.height - 28, { steps: 2 });
    await expect(page.locator('.board-column.new')).toHaveClass(/drag-over/);
    await page.mouse.up();
    await expect(page.locator('.board-column.new #item-c-act')).toBeVisible();

    // A collapsed Completed list makes the board shorter, and the columns still match
    const tallBefore = Math.max(...(await heights(page)));
    await page.locator('.board-column.done .done-sub.collapsible').click();
    await expect.poll(async () => Math.max(...(await heights(page)))).toBeLessThan(tallBefore);
    await expect.poll(async () => new Set(await heights(page)).size).toBe(1);

    // Stacked at tablet width: nothing to match, so columns keep their own heights
    await page.setViewportSize({ width: 900, height: 900 });
    await expect.poll(async () => new Set(await heights(page)).size).toBeGreaterThan(1);

    await page.reload();
    await dismissAuthModal(page);
    await expect(html(page)).toHaveAttribute('data-equal-columns', 'on');
  });

  test('Finished tasks keep the Complete button shape for every style, and a hover keeps it visible', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => localStorage.setItem('work-desk-auto-collapse-completed', 'false'));
    await open129(page, { work });
    const done = page.locator('#item-c-d1 .complete-edge');
    const marker = (pseudo = '::before') => done.evaluate((el, p) => {
      const s = getComputedStyle(el, p);
      return { content: s.content, w: s.width, h: s.height, bg: s.backgroundColor, top: s.top, transform: s.transform };
    }, pseudo);
    const surface = await page.evaluate(() => {
      const probe = document.createElement('i');
      probe.style.color = 'var(--surface)';
      document.body.appendChild(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    });
    const expected: Record<string, (m: Awaited<ReturnType<typeof marker>>) => void> = {
      bar: (m) => { expect(m.content).toBe('""'); expect([m.w, m.h]).toEqual(['4px', '16px']); expect(m.bg).toBe(surface); },
      raised: (m) => { expect(m.content).toBe('""'); expect([m.w, m.h]).toEqual(['6px', '20px']); expect(m.bg).toBe(surface); },
      switch: (m) => { expect(m.content).toBe('""'); expect([m.w, m.h]).toEqual(['9px', '18px']); },
      circle: (m) => { expect(m.content).toBe('"✓"'); expect([m.w, m.h]).toEqual(['12px', '12px']); expect(m.bg).toBe(surface); },
      square: (m) => { expect(m.content).toBe('"✓"'); expect(m.bg).toBe(surface); },
      diamond: (m) => { expect(m.content).toBe('""'); expect(m.transform).not.toBe('none'); expect(m.bg).toBe(surface); },
      check: (m) => { expect(m.content).toBe('"✓"'); expect(m.w).not.toBe('4px'); },
      none: (m) => expect(m.content).toBe('none'),
    };
    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#complete-style-select');
    for (const [style, check] of Object.entries(expected)) {
      await page.locator('#complete-style-select').selectOption(style);
      await expect(html(page)).toHaveAttribute('data-complete-style', style);
      check(await marker());
    }
    await page.locator('#complete-style-select').selectOption('switch');
    await page.keyboard.press('Escape');
    await expect(page.locator('#density-popout')).toBeHidden();
    const knob = await marker('::after');
    expect(knob.bg).toBe(surface);
    await done.hover();
    expect((await marker('::after')).bg, 'the knob stays visible on the filled edge').toBe(surface);

    const edge = page.locator('#item-c-act .complete-edge');
    await edge.click();
    await expect(edge).toHaveClass(/is-done/);
    await expect(edge).toBeVisible();
    await expect.poll(() => edge.evaluate((el) => Math.round(parseFloat(getComputedStyle(el, '::after').top) - el.getBoundingClientRect().height / 2)), 'knob sits above center').toBe(-4);
  });

  test('Comment look: every choice in Card layout changes the comments, the column tints them, Strike-through lives here, and Reset Appearance restores both', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem('work-desk-keep-comments-open', 'true');
      localStorage.setItem('work-desk-expanded-comments', JSON.stringify(['c-act', 'c-d1']));
      localStorage.setItem('work-desk-auto-collapse-completed', 'false');
    });
    const withComment = {
      ...work, '2026-12-08': work['2026-12-08'].map((t) => (t.id === 'c-d1' ? { ...t, comments: [{ id: 'cm2', content: 'Posted the link', createdAt: '2026-12-08T08:14:00' }] } : t)),
    };
    await open129(page, { work: withComment });
    for (const id of ['c-act', 'c-d1']) {
      if (!(await page.locator(`#item-${id} .comments-panel`).count())) await page.locator(`#item-${id} .card-action.has-comments`).click();
      await expect(page.locator(`#item-${id} .comments-panel`)).toBeVisible();
    }
    await expect(html(page)).toHaveAttribute('data-comment-look', 'classic');
    const look = (id: string) => page.locator(`#item-${id} .comments-panel`).evaluate((el) => {
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, left: s.borderLeftWidth, leftColor: s.borderLeftColor, top: s.borderTopWidth, radius: s.borderTopLeftRadius, shadow: s.boxShadow, ml: s.marginLeft };
    });
    const card = (id: string) => page.locator(`#item-${id}`).evaluate((el) => getComputedStyle(el).backgroundColor);
    const classic = await look('c-act');
    expect(classic.bg).toBe('rgba(0, 0, 0, 0)');
    expect(classic.top).toBe('1px');

    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#comment-look-select');
    await expect(page.locator('[data-options-section="card-layout"] #strike-completed-toggle')).toBeAttached();
    await expect(page.locator('[data-options-section="tasks"] #strike-completed-toggle')).toHaveCount(0);
    const seen: Record<string, Awaited<ReturnType<typeof look>>> = {};
    for (const value of ['recessed', 'recessed-tint', 'nested', 'nested-tint', 'nested-well', 'nested-well-tint']) {
      await page.locator('#comment-look-select').selectOption(value);
      await expect(html(page)).toHaveAttribute('data-comment-look', value);
      seen[value] = await look('c-act');
      expect(seen[value].bg, `${value} is recessed`).not.toBe('rgba(0, 0, 0, 0)');
      expect(seen[value].bg).not.toBe(await card('c-act'));
    }
    expect(seen.recessed.left).toBe('0px');
    expect(seen['recessed-tint'].bg, 'the tint changes the background').not.toBe(seen.recessed.bg);
    expect(seen.nested.left).toBe('2px');
    expect(seen.nested.top).toBe('0px');
    expect(seen.nested.radius).toBe('12px');
    expect(seen.nested.ml).toBe('14px');
    expect(seen.nested.shadow).toBe('none');
    expect(seen['nested-well'].shadow).toContain('inset');
    expect(seen['nested-well-tint'].bg).toBe(seen['nested-tint'].bg);
    const done = await look('c-d1');
    expect(done.leftColor, 'Done uses its own column color').not.toBe(seen['nested-well-tint'].leftColor);
    await expect(page.locator('[data-options-open="card-layout"]')).toHaveAttribute('title', /Nested, tinted comments in a well/);

    await page.locator('label:has(#strike-completed-toggle)').click();
    await expect(html(page)).toHaveAttribute('data-strike-completed', 'false');
    await expect(page.locator('[data-options-open="card-layout"]')).toHaveAttribute('title', /No strike-through/);

    await page.reload();
    await dismissAuthModal(page);
    await expect(html(page)).toHaveAttribute('data-comment-look', 'nested-well-tint');
    await page.locator('#density-toggle').click();
    await openOptionsSectionFor(page, '#comment-look-select');
    await expect(page.locator('#comment-look-select')).toHaveValue('nested-well-tint');
    await page.locator('[data-options-reset="appearance"]').click();
    await answerAppDialog(page);
    await expect(html(page)).toHaveAttribute('data-comment-look', 'classic');
    await expect(html(page)).toHaveAttribute('data-strike-completed', 'true');
    expect(await page.evaluate(() => localStorage.getItem('work-desk-strike-completed'))).toBe('true');
  });
});
