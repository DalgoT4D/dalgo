import { expect, test, type Locator, type Page } from '@playwright/test';
import { login } from './helpers/auth';

// Opt in only on a development org containing fixtures/explore.sql.
const org = process.env.E2E_EXPLORE_ORG;
test.skip(!org, 'Set E2E_EXPLORE_ORG to a PostgreSQL training org');
test.use({ viewport: { width: 1366, height: 768 } });
test.beforeEach(async ({ page }) => {
  // Let AuthGuard select the training org as it mounts. Follow the real
  // navigation flow instead of interrupting the post-login transition.
  await page.addInitScript((slug) => {
    if (window === window.top && location.pathname === '/login') {
      localStorage.setItem('selectedOrg', slug);
    }
  }, org!);
  await login(page);
  // New training accounts see a one-time sharing notice over the sidebar.
  await page.addLocatorHandler(
    page.getByTestId('resource-sharing-notice-modal'),
    async (notice) => {
      await notice.getByRole('button', { name: 'Close', exact: true }).click();
    },
    { times: 1 }
  );
  const nav = page.locator('#main-layout-sidebar-nav');
  await expect(nav).toBeVisible({ timeout: 15000 });
  expect(await page.evaluate(() => localStorage.getItem('selectedOrg'))).toBe(org);
  await nav.getByRole('button', { name: 'Toggle Data submenu' }).click();
  await nav.getByRole('link', { name: 'Explore', exact: true }).click();
  await expect(page).toHaveURL(/\/explore$/);
  await expect(page.getByTestId('table-training_wide')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('schema-pg_catalog')).toHaveCount(0);
  await expect(page.getByTestId('schema-information_schema')).toHaveCount(0);
});

const grid = (page: Page) => page.getByTestId('explore-grid').filter({ visible: true });
const status = (page: Page) => page.getByTestId('preview-status').filter({ visible: true });
const open = async (page: Page, table: string) => {
  await page.getByTestId(`table-${table}`).click();
  await expect(grid(page)).toBeVisible();
};
const scroll = (page: Page, top: number, left = 0) =>
  grid(page).evaluate(
    (element, position) => {
      element.scrollTo({ top: position.top, left: position.left });
    },
    { top, left }
  );

test('a direct Explore reload uses the same org and excludes system schemas', async ({ page }) => {
  await page.reload();
  await expect(page.getByTestId('table-training_wide')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('schema-pg_catalog')).toHaveCount(0);
  await open(page, 'training_policy');
  await expect(status(page)).toContainText(/[23] rows loaded/);
});

test('virtualized grid, automatic 300 / 300 / 150 and warehouse-wide filters', async ({
  page,
}, testInfo) => {
  const batches: number[] = [];
  page.on('response', async (response) => {
    if (
      batches.length < 3 &&
      response.url().includes('/explore/preview') &&
      response.ok() &&
      response.request().method() === 'POST'
    ) {
      batches.push((await response.json()).data.rows.length);
    }
  });
  await open(page, 'training_wide');
  await expect(status(page)).toContainText('300 rows loaded');
  await expect(status(page).getByTestId('preview-total')).toHaveText('750 rows total');
  await expect(status(page)).toContainText('Scroll for more');
  await expect(status(page)).not.toContainText('End of results');
  const size = await grid(page).boundingBox();
  expect(size!.height).toBeGreaterThan(470);
  expect(size!.width).toBeGreaterThan(760);
  const header = grid(page).getByTestId('explore-grid-header');
  expect(await grid(page).getByTestId('explore-row').count()).toBeLessThan(70);
  await scroll(page, 32 * 250, 700);
  await expect(status(page)).toContainText('600 rows loaded');
  await expect(status(page)).not.toContainText('End of results');
  expect((await header.boundingBox())!.y).toBeCloseTo(size!.y, 0);
  expect(await grid(page).evaluate((node) => node.scrollLeft)).toBe(700);
  await scroll(page, 32 * 550, 500);
  await expect(status(page)).toContainText('750 rows loaded');
  await expect(status(page)).toContainText('End of results');
  await expect.poll(() => batches.slice(0, 3)).toEqual([300, 300, 150]);
  await scroll(page, 32 * 750);
  await expect(grid(page).getByText('Centre 750', { exact: true })).toBeVisible();
  await grid(page).getByTestId('column-menu-id').click();
  await page.getByTestId('filter-id').click();
  await page.getByTestId('filter-value').fill('744');
  await page.getByTestId('apply-filter').click();
  await expect(status(page)).toContainText('1 row loaded');
  await expect(status(page).getByTestId('preview-total')).toHaveText('750 rows in table');
  await expect(grid(page).getByText('Centre 744')).toBeVisible();
  await expect.poll(() => grid(page).evaluate((node) => node.scrollTop)).toBe(0);
  await page.getByTestId('clear-all').click();
  await expect(status(page)).toContainText('300 rows loaded');
  await grid(page).getByTestId('sort-id').click();
  await expect(grid(page).getByTestId('column-id')).toHaveAttribute('aria-sort', 'ascending');
  await grid(page).getByTestId('sort-id').click();
  await expect(grid(page).getByTestId('explore-row').first()).toContainText('Centre 750');
  await page.screenshot({ path: testInfo.outputPath('explore-grid.png') });
});

test('large table structure is available before any statistics job', async ({ page }, testInfo) => {
  test.skip(process.env.E2E_EXPLORE_SCALE !== '1', 'Load fixtures/explore-scale.sql first');
  const jobs: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/insights/metrics/')) {
      jobs.push(request.postDataJSON().column_name);
    }
  });
  await open(page, 'million_no_key');
  await page.getByTestId('statistics-tab').click();
  await expect(page.getByText('No primary key', { exact: true })).toBeVisible();
  await expect(page.getByText('1,000,037 rows total').filter({ visible: true })).toBeVisible();
  await expect(page.getByTestId('copy-schema-json')).toBeVisible();
  await page.getByRole('button', { name: 'Details for details' }).click();
  await expect(page.getByTestId('stats-details-details')).toContainText('jsonb');
  expect(jobs).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('structure-million.png') });
  await page.getByRole('button', { name: 'Calculate statistics for region' }).click();
  await expect(page.getByTestId('stats-row-region')).toContainText('0 – 6', { timeout: 45000 });
  await page.getByTestId('preview-tab').click();
  await page.getByTestId('statistics-tab').click();
  await expect(page.getByTestId('stats-row-region')).toContainText('0 – 6');
  expect(jobs).toEqual(['region']);
  await open(page, 'million_unique');
  await page.getByTestId('statistics-tab').filter({ visible: true }).click();
  await expect(page.getByTestId('stats-row-row_label').filter({ visible: true })).toContainText(
    'Unique'
  );
  await expect(
    page.getByText('No primary key', { exact: true }).filter({ visible: true })
  ).toBeVisible();
  expect(jobs).toEqual(['region']);
});

test.describe('million-row navigation', () => {
  test.skip(process.env.E2E_EXPLORE_SCALE !== '1', 'Load fixtures/explore-scale.sql first');
  const go = async (page: Page, position: string) => {
    const field = page.getByTestId('preview-go-to-row');
    await field.fill(position);
    await field.press('Enter');
  };

  for (const table of ['million_no_key', 'million_view', 'million_unique']) {
    test(`jumps and pages both ways in ${table}`, async ({ page }, testInfo) => {
      const offsets: (number | 'cursor')[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST' && request.url().endsWith('/explore/preview')) {
          const body = request.postDataJSON();
          offsets.push(body.cursor ? 'cursor' : (body.offset ?? 0));
        }
      });
      await open(page, table);
      await expect(status(page)).toContainText('1,000,037 rows total');
      await expect(page.getByTestId('preview-previous')).toBeDisabled();
      const range = page.getByTestId('preview-range');
      await go(page, '900,001');
      await expect(range).toHaveText('900,001–900,300');
      const cell = grid(page).locator('[data-row="900000"][data-col="1"]');
      await expect(cell).toHaveText('Centre 900001');
      await page.getByTestId('preview-previous').click();
      await expect(range).toHaveText('899,701–900,300');
      await expect(grid(page).locator('[data-row="899700"][data-col="1"]')).toHaveText(
        'Centre 899701'
      );
      await page.getByTestId('preview-next').click();
      await expect(range).toHaveText('899,701–900,300');
      await expect(cell).toBeInViewport();
      await page.getByTestId('preview-next').click();
      await expect(range).toHaveText('899,701–900,600');
      expect(offsets).toEqual([0, 900000, 'cursor', 'cursor']);
      await go(page, '1000001');
      await expect(range).toHaveText('1,000,001–1,000,037');
      await expect(page.getByTestId('preview-next')).toBeDisabled();
      await grid(page).locator('[data-row="1000000"][data-col="1"]').click();
      const details = page.getByTestId('row-details-panel');
      await expect(details).toContainText('Row 1,000,001');
      await expect(details).toContainText('Centre 1000001');
      await page.screenshot({ path: testInfo.outputPath('million-tail.png') });
      await page.getByRole('tab', { name: 'Tables', exact: true }).click();
      await go(page, '1');
      await expect(range).toHaveText('1–300');
      await expect(grid(page).locator('[data-row="0"][data-col="1"]')).toHaveText('Centre 1');
      await expect(page.getByTestId('preview-previous')).toBeDisabled();
    });
  }

  test('bounds the live window, restores evicted rows and reopens at the same row', async ({
    page,
  }) => {
    await open(page, 'million_no_key');
    for (let i = 1; i <= 7; i++) {
      await page.getByTestId('preview-next').click();
      const start = (Math.max(0, i - 4) * 300 + 1).toLocaleString('en-US');
      const end = ((i + 1) * 300).toLocaleString('en-US');
      await expect(page.getByTestId('preview-range')).toHaveText(`${start}–${end}`);
      await expect(grid(page)).toHaveAttribute(
        'data-window-rows',
        String(Math.min(i + 1, 5) * 300)
      );
      await expect(grid(page).locator(`[data-row="${i * 300}"][data-col="0"]`)).toHaveText(
        String(i * 300 + 1)
      );
    }
    await expect(grid(page)).toHaveAttribute('data-window-offset', '900');
    expect(await grid(page).getByTestId('explore-row').count()).toBeLessThan(70);
    await page.getByTestId('close-explore_scale.million_no_key').click();
    await open(page, 'million_no_key');
    await expect(page.getByTestId('preview-range')).toHaveText('901–2,400');
    await expect(grid(page).locator('[data-row="2100"][data-col="0"]')).toBeInViewport();
    for (let i = 6; i >= 0; i--) {
      await page.getByTestId('preview-previous').click();
      const start = Math.min(i, 3) * 300;
      await expect(page.getByTestId('preview-range')).toHaveText(
        `${(start + 1).toLocaleString('en-US')}–${(start + 1500).toLocaleString('en-US')}`
      );
      await expect(grid(page).locator(`[data-row="${i * 300}"][data-col="0"]`)).toBeInViewport();
      await expect(grid(page).locator(`[data-row="${i * 300}"][data-col="0"]`)).toHaveText(
        String(i * 300 + 1)
      );
    }
    await expect(grid(page)).toHaveAttribute('data-window-offset', '0');
    await expect(grid(page)).toHaveAttribute('data-window-rows', '1500');
  });

  test('the footer spans every loaded batch and stays put when crossing a batch boundary', async ({
    page,
  }) => {
    await open(page, 'million_no_key');
    const range = page.getByTestId('preview-range');
    await go(page, '8000');
    await expect(range).toHaveText('8,000–8,299');
    await scroll(page, 32 * 250);
    await expect(range).toHaveText('8,000–8,599');
    await scroll(page, 32 * 550);
    await expect(range).toHaveText('8,000–8,899');
    await scroll(page, 32 * 624);
    await expect(grid(page).locator('[data-row="8623"][data-col="0"]')).toBeInViewport();
    await expect(range).toHaveText('8,000–8,899');
    await scroll(page, 32 * 525);
    await expect(grid(page).locator('[data-row="8524"][data-col="0"]')).toBeInViewport();
    await expect(range).toHaveText('8,000–8,899');
  });

  test('scrolling forward and backward keeps the same visible row as the window moves', async ({
    page,
  }) => {
    await open(page, 'million_no_key');
    const element = grid(page);
    const firstVisible = () =>
      element.evaluate((node) => {
        const index = Number(node.dataset.windowOffset) + Math.floor(node.scrollTop / 32);
        return node.querySelector(`[data-row="${index}"][data-col="0"]`)?.textContent;
      });
    for (let i = 1; i <= 6; i++) {
      const top = Math.min(i, 5) * 300 - 40;
      await scroll(page, 32 * top);
      await expect(element).toHaveAttribute('data-window-rows', String(Math.min(i + 1, 5) * 300));
      await expect(element).toHaveAttribute('data-window-offset', String(Math.max(i - 4, 0) * 300));
      await expect.poll(firstVisible).toBe(String(i * 300 - 39));
    }
    for (const offset of [300, 0]) {
      await scroll(page, 32 * 8);
      await expect(element).toHaveAttribute('data-window-offset', String(offset));
      await expect.poll(firstVisible).toBe(String(offset + 309));
    }
    await expect(element).toHaveAttribute('data-window-rows', '1500');
  });

  test('filters and stacked sorts apply to all rows of an unindexed heap', async ({ page }) => {
    await open(page, 'million_no_key');
    await filterEquals(page, 'region', '2');
    const g = grid(page);
    const sorted = async (column: string) => {
      const pending = page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().endsWith('/explore/preview') && r.ok()
      );
      await g.getByTestId('sort-' + column).click();
      await pending;
      await expect(status(page)).toContainText('300 rows loaded');
    };
    await sorted('status');
    await sorted('row_label');
    await sorted('row_label');
    // The first two pages have status = 0. Null status values (multiples
    // of 11) sort last. Every expected label is outside the initial page.
    const expected: number[] = [];
    for (let n = 1000037; expected.length < 600; n--) {
      if (n % 7 === 2 && n % 3 === 0 && n % 11 !== 0) expected.push(n);
    }
    await expect(g.getByRole('cell').first()).toHaveText(String(expected[0]));
    await page.getByTestId('preview-next').click();
    await expect(page.getByTestId('preview-range')).toHaveText('1–600');
    for (const i of [299, 300, 301]) {
      await expect(g.locator(`[data-row="${i}"][data-col="0"]`)).toHaveText(String(expected[i]));
    }
    await expect(g.getByRole('columnheader')).toHaveCount(5);
    await page.getByTestId('clear-all').click();
    await expect(g.getByRole('cell').first()).toHaveText('1');
  });

  test('a slow sixth page never evicts the rows the user just returned to', async ({ page }) => {
    await open(page, 'million_no_key');
    const next = page.getByTestId('preview-next');
    for (let i = 2; i <= 5; i++) {
      await next.click();
      await expect(grid(page)).toHaveAttribute('data-window-rows', String(i * 300));
    }
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      '**/api/warehouse/explore/preview',
      async (route) => {
        const response = await route.fetch();
        await hold;
        await route.fulfill({ response });
      },
      { times: 1 }
    );
    try {
      await scroll(page, 32 * 1460);
      await expect(next).toBeDisabled();
      await scroll(page, 0);
      await expect(page.getByTestId('preview-range')).toHaveText('1–1,500');
    } finally {
      release();
    }
    await expect(next).toBeEnabled();
    await expect(grid(page)).toHaveAttribute('data-window-offset', '0');
    await expect(grid(page).locator('[data-row="0"][data-col="0"]')).toHaveText('1');
    await scroll(page, 32 * 1460);
    await expect(grid(page)).toHaveAttribute('data-window-offset', '300');
  });

  test('SQL jumps across a million rows and preserves the submitted query and draft', async ({
    page,
  }) => {
    await page.getByTestId('explore-sql-tab').click();
    const editor = page.getByTestId('sql-statement');
    const statement =
      'SELECT row_label, centre FROM explore_scale.million_no_key LIMIT 1000020 OFFSET 7';
    await editor.fill(statement);
    await page.getByTestId('run-query').click();
    const range = page.getByTestId('sql-range');
    await expect(range).toHaveText('1–1,000');
    await editor.fill('SELECT 42');
    const target = page.getByTestId('sql-go-to-row');
    await target.fill('1000001');
    await page.getByTestId('sql-go').click();
    await expect(range).toHaveText('1,000,001–1,000,020');
    await expect(grid(page).locator('[data-row="1000000"][data-col="1"]')).toHaveText(
      'Centre 1000008'
    );
    await expect(page.getByTestId('sql-next')).toBeDisabled();
    await expect(page.getByTestId('sql-go')).toBeInViewport();
    await page.getByTestId('sql-previous').click();
    await expect(range).toHaveText('999,001–1,000,020');
    await expect(grid(page).locator('[data-row="999000"][data-col="1"]')).toHaveText(
      'Centre 999008'
    );
    await expect(editor).toHaveValue('SELECT 42');
    await page.getByTestId('run-query').click();
    await expect(grid(page).locator('[data-row="0"][data-col="0"]')).toHaveText('42');
    await expect(page.getByTestId('sql-status')).toHaveText('1 row returned');
  });

  test('exports all million rows once, including identical records across batch boundaries', async ({
    page,
  }) => {
    test.setTimeout(90000);
    const verifyDownload = async (
      button: string,
      header: string,
      onRecord: (index: number, value: string) => void
    ) => {
      const downloaded = page.waitForEvent('download', { timeout: 30000 });
      await page.getByTestId(button).click();
      const stream = await (await downloaded).createReadStream();
      let partial = '';
      let row = 0;
      for await (const chunk of stream) {
        const lines = (partial + chunk.toString('utf8')).split('\n');
        partial = lines.pop()!;
        for (const line of lines) {
          if (row) onRecord(row, line.trimEnd());
          else expect(line.trimEnd()).toBe(header);
          row++;
        }
      }
      expect(partial).toBe('');
      expect(row).toBe(1000038);
    };
    await open(page, 'million_duplicates');
    // A full-table download has no ORDER BY. Check the entire multiset.
    const cohorts = new Array(2001).fill(0);
    await verifyDownload('explore-download', 'cohort', (_, value) => {
      cohorts[Number(value)]++;
    });
    expect(cohorts).toEqual([499, ...new Array(1999).fill(500), 38]);
    await page.getByTestId('explore-sql-tab').click();
    await page
      .getByTestId('sql-statement')
      .fill('SELECT row_label FROM explore_scale.million_unique ORDER BY row_label');
    await page.getByTestId('run-query').click();
    await expect(page.getByTestId('sql-status')).toContainText('1,000 rows loaded');
    await verifyDownload('download-results', 'row_label', (n, value) => {
      if (value !== String(n)) throw new Error(`Unexpected SQL CSV value at record ${n}`);
    });
  });
});

test('Tables preserves collapsed schemas during search and marks every open tab', async ({
  page,
}, testInfo) => {
  const schema = page
    .getByRole('treeitem')
    .filter({ has: page.getByTestId('schema-explore_demo') });
  const wide = page.getByTestId('table-training_wide');
  const narrow = page.getByTestId('table-training_narrow');
  const search = page.getByTestId('tree-search-input');
  const sql = page.getByRole('button', { name: 'SQL editor', exact: true });
  let reads = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/explore/preview')) reads++;
  });

  await expect(schema).toHaveAttribute('aria-expanded', 'true');
  await expect(schema).toContainText(/\d+ tables/);
  await schema.click();
  await expect(schema).toHaveAttribute('aria-expanded', 'false');
  await expect(wide).toHaveCount(0);
  await search.fill('no-such-table-in-this-schema');
  await expect(page.getByText('No matching tables')).toBeVisible();
  await search.fill('Explore_demo.Training_Wide');
  await expect(wide).toBeVisible();
  await expect(narrow).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear table search' }).click();
  await expect(schema).toHaveAttribute('aria-expanded', 'false');
  await schema.press('Enter');
  await expect(wide).toBeVisible();
  expect(reads).toBe(0);

  const iconColor = (row: Locator) =>
    row.locator('svg').evaluate((icon) => getComputedStyle(icon).color);
  const closedColor = await iconColor(narrow);
  await open(page, 'training_wide');
  await expect(wide).toHaveAttribute('aria-current', 'true');
  const openColor = await iconColor(wide);
  expect(openColor).not.toBe(closedColor);
  await open(page, 'training_narrow');
  await expect(narrow).toHaveAttribute('aria-current', 'true');
  await expect(wide).not.toHaveAttribute('aria-current');
  for (const row of [wide, narrow]) {
    await expect(row).toContainText('Open in a tab');
    expect(await iconColor(row)).toBe(openColor);
  }
  await page
    .getByTestId('project-tree-panel')
    .screenshot({ path: testInfo.outputPath('tables.png') });
  await page.screenshot({ path: testInfo.outputPath('open-tables.png') });
  await sql.click();
  await expect(narrow).not.toHaveAttribute('aria-current');
  expect(await iconColor(wide)).toBe(openColor);
  expect(await iconColor(narrow)).toBe(openColor);
  await page.getByTestId('close-explore_demo.training_wide').click();
  await expect(wide).not.toContainText('Open in a tab');
  expect(await iconColor(wide)).toBe(closedColor);
  await sql.click();
  await expect(narrow).toHaveAttribute('aria-current', 'true');
  expect(reads).toBe(2);
});

test('the active tab joins the toolbar even when tabs overflow and only one grid stays mounted', async ({
  page,
}) => {
  // Make the three readable tables in the base fixture overflow the tab strip.
  await page.setViewportSize({ width: 1024, height: 768 });
  const strip = page.getByRole('tablist', { name: 'Open tables' });
  const toolbar = page.getByTestId('table-toolbar');
  for (const name of ['training_wide', 'training_narrow', 'training_policy']) {
    await open(page, name);
    const tab = page.getByTestId('explore-tab-explore_demo.' + name);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('close-explore_demo.' + name)).toBeInViewport({ ratio: 0.99 });
    await expect(page.getByTestId('explore-grid')).toHaveCount(1);
    const bottom = await tab.evaluate((element) => element.getBoundingClientRect().bottom);
    expect(await toolbar.evaluate((element) => element.getBoundingClientRect().top)).toBeCloseTo(
      bottom,
      1
    );
  }
  expect(await strip.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await page.getByTestId('table-training_wide').click();
  await expect(page.getByTestId('explore-tab-explore_demo.training_wide')).toBeInViewport({
    ratio: 0.99,
  });
  await expect(page.getByTestId('explore-grid')).toHaveCount(1);
});

test('tabs retain sort, filters, reordered columns and both scroll axes', async ({ page }) => {
  await open(page, 'training_wide');
  await grid(page).getByTestId('sort-region').click();
  await expect(status(page)).toContainText('300 rows loaded');
  const move = grid(page).getByTestId('move-id');
  await move.focus();
  await page.keyboard.press('Space');
  await expect(move).toHaveAttribute('aria-pressed', 'true');
  // The keyboard sensor activates before the first drop targets are measured.
  await expect(page.getByText(/over droppable area id\./)).toBeAttached();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText(/over droppable area region/)).toBeAttached();
  await page.keyboard.press('Space');
  await expect(grid(page).getByRole('columnheader').first()).toContainText('region');
  await scroll(page, 1500, 180);
  await open(page, 'training_narrow');
  await grid(page).getByTestId('column-menu-category').click();
  await page.getByTestId('filter-category').click();
  await page.getByTestId('filter-value').fill('2');
  await page.getByTestId('apply-filter').click();
  await expect(status(page)).toContainText('200 rows loaded');
  await scroll(page, 850);
  await open(page, 'training_wide');
  await expect(page.getByTestId('explore-tab-explore_demo.training_wide')).toHaveCount(1);
  await expect
    .poll(() => grid(page).evaluate((node) => [node.scrollTop, node.scrollLeft]))
    .toEqual([1500, 180]);
  await expect(grid(page).getByRole('columnheader').first()).toHaveAttribute(
    'aria-sort',
    'ascending'
  );
  await page.getByTestId('explore-tab-explore_demo.training_narrow').click();
  await expect(status(page)).toContainText('200 rows loaded');
  await expect.poll(() => grid(page).evaluate((node) => node.scrollTop)).toBe(850);
  await page.getByTestId('explore-tab-explore_demo.training_narrow').press('Delete');
  await expect(page.getByTestId('explore-tab-explore_demo.training_wide')).toBeFocused();
  await expect.poll(() => grid(page).evaluate((node) => node.scrollTop)).toBe(1500);
  await page.getByTestId('close-explore_demo.training_wide').click();
  await expect(page.getByTestId('tree-search-input')).toBeFocused();
});

test('SQL toggle keeps the draft and results with no tables and returns only to open tables', async ({
  page,
}, testInfo) => {
  const toggle = page.getByRole('button', { name: 'SQL editor', exact: true });
  const editor = page.getByTestId('sql-statement');
  const shortcut = page.getByTestId('insert-table');
  const empty = page.getByText('Explore your warehouse', { exact: true });
  let queries = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/explore/query')) queries++;
  });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(shortcut).toHaveCount(0);
  await editor.fill('SELECT 42 AS answer');
  await page.getByTestId('run-query').click();
  await expect(grid(page).getByRole('cell')).toHaveText('42');
  await editor.fill('SELECT 43 AS answer');
  await grid(page).getByRole('cell').click();
  await expect(page.getByTestId('row-details-panel')).toContainText('42');
  await toggle.click();
  await expect(empty).toBeVisible();
  await expect(page.getByTestId('row-details-panel')).toBeHidden();
  await expect(editor).toBeHidden();
  await toggle.press('Space');
  await expect(editor).toHaveValue('SELECT 43 AS answer');
  await expect(grid(page).getByRole('cell')).toHaveText('42');
  await open(page, 'training_wide');
  await open(page, 'training_narrow');
  await page.getByTestId('explore-tab-explore_demo.training_wide').click();
  await toggle.click();
  await expect(shortcut).toContainText('training_wide');
  await toggle.click();
  await expect(status(page)).toContainText('750 rows total');
  await toggle.click();
  await page.getByTestId('close-explore_demo.training_wide').click();
  await expect(shortcut).toContainText('training_narrow');
  await toggle.click();
  await expect(status(page)).toContainText('600 rows total');
  await toggle.click();
  await page.getByTestId('close-explore_demo.training_narrow').click();
  await expect(shortcut).toHaveCount(0);
  await expect(editor).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('sql-toggle.png') });
  await toggle.click();
  await expect(empty).toBeVisible();
  await toggle.click();
  await expect(editor).toHaveValue('SELECT 43 AS answer');
  await expect(grid(page).getByRole('cell')).toHaveText('42');
  expect(queries).toBe(1);
});

test('SQL preserves the editor across errors and pages past 1,000 rows', async ({
  page,
}, testInfo) => {
  await open(page, 'training_wide');
  await page.getByTestId('explore-sql-tab').click();
  await page.getByTestId('insert-table').click();
  const editor = page.getByTestId('sql-statement');
  await expect(editor).toHaveValue(/"explore_demo"."training_wide"/);
  await editor.press('Control+Enter');
  await expect(page.getByTestId('sql-status')).toHaveText('100 rows returned');
  const run = async (sql: string) => {
    await editor.fill(sql);
    await page.getByTestId('run-query').click();
    await expect(page.getByTestId('run-query')).toBeEnabled();
    await expect(editor).toHaveValue(sql);
  };
  await run('SELECT * FROM');
  await expect(page.getByRole('alert').filter({ hasText: 'Invalid SQL' })).toBeVisible();
  await run('UPDATE explore_demo.training_wide SET verified = false WHERE false');
  await expect(page.getByRole('alert').filter({ hasText: 'read-only' })).toBeVisible();
  await run('SELECT 1 AS same, 2 AS same WHERE false');
  await expect(grid(page)).toContainText('Query returned zero rows');
  await expect(grid(page).getByRole('columnheader', { name: 'same' })).toHaveCount(2);
  const handles = grid(page).getByRole('separator', { name: 'Resize same' });
  const width = Number(await handles.first().getAttribute('aria-valuenow'));
  await handles.first().press('ArrowRight');
  await expect(handles.first()).toHaveAttribute('aria-valuenow', String(width + 10));
  await expect(handles.last()).toHaveAttribute('aria-valuenow', String(width));
  await run(
    'SELECT a.id FROM explore_demo.training_wide a CROSS JOIN explore_demo.training_policy b WHERE b.id <= 2 ORDER BY a.id, b.id'
  );
  await expect(page.getByTestId('sql-status')).toContainText('1,000 rows loaded');
  await page.getByTestId('sql-next').click();
  await expect(page.getByTestId('sql-range')).toHaveText('1–1,500');
  await expect(grid(page).locator('[data-row="1000"]').first()).toContainText('501');
  await expect(page.getByTestId('sql-next')).toBeDisabled();
  await page.getByTestId('sql-previous').click();
  await expect(page.getByTestId('sql-range')).toHaveText('1–1,500');
  await expect(grid(page).locator('[data-row="0"]').first()).toBeInViewport();
  await run(
    'SELECT region, COUNT(*) AS visits FROM explore_demo.training_wide GROUP BY region ORDER BY region'
  );
  await expect(grid(page).getByTestId('explore-row').first()).toContainText('East187');
  await page.screenshot({ path: testInfo.outputPath('explore-sql.png') });
});

test('CSV includes the first row and statistics follows its table tab', async ({ page }) => {
  await open(page, 'training_narrow');
  const download = page.waitForEvent('download');
  await page.getByTestId('explore-download').click();
  const stream = await (await download).createReadStream();
  let csv = '';
  for await (const chunk of stream) csv += chunk.toString();
  const records = csv.trim().split(/\r?\n/);
  expect(records[0]).toBe('id,category');
  expect(records).toHaveLength(601);
  expect(new Set(records.slice(1).map((row) => row.split(',')[0])).size).toBe(600);
  await page.getByTestId('statistics-tab').click();
  await expect(page.getByTestId('stats-row-id')).toContainText('600', { timeout: 30000 });
  await open(page, 'training_wide');
  await page.getByTestId('explore-tab-explore_demo.training_narrow').click();
  await expect(page.getByTestId('stats-row-id')).toBeVisible();
  await page.getByTestId('preview-tab').filter({ visible: true }).click();
  await expect(status(page)).toContainText('300 rows loaded');
});

test('resizes Data and Data statistics columns without changing their sort order', async ({
  page,
}) => {
  await open(page, 'training_narrow');
  const resize = async (label: string) => {
    const handle = page.getByRole('separator', { name: 'Resize ' + label, exact: true });
    await expect(handle).toBeVisible();
    const before = (await handle.boundingBox())!;
    const x = before.x + before.width / 2;
    const y = before.y + before.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y, { steps: 8 });
    await page.mouse.up();
    // Auto-filled columns can start at a fractional CSS pixel.
    await expect
      .poll(async () => Math.abs((await handle.boundingBox())!.x - before.x - 60))
      .toBeLessThanOrEqual(1);
    await handle.dblclick();
    await expect.poll(async () => Math.round((await handle.boundingBox())!.x - before.x)).toBe(0);
  };
  await resize('id');
  await expect(grid(page).getByTestId('column-id')).toHaveAttribute('aria-sort', 'none');
  await page.getByTestId('statistics-tab').click();
  await expect(page.getByTestId('stats-row-id')).toContainText('600', { timeout: 30000 });
  await resize('Column name');
  const rows = page.getByRole('rowheader');
  await expect(rows.first()).toHaveText('id');
  await expect(page.getByTestId('stats-row-category')).toContainText('0 – 2', { timeout: 30000 });
  await page.getByTestId('sort-column-distinct').click();
  await expect(rows.first()).toHaveText('category');
  await page.getByTestId('sort-column-distinct').click();
  await expect(rows.first()).toHaveText('id');
});

test('dragging a header moves the corresponding cells without modifying the query', async ({
  page,
}) => {
  await open(page, 'training_wide');
  const handle = await grid(page).getByTestId('move-centre').boundingBox();
  const target = await grid(page).getByTestId('move-id').boundingBox();
  await page.mouse.move(handle!.x + 8, handle!.y + 10);
  await page.mouse.down();
  await page.mouse.move(target!.x + 8, target!.y + 10, { steps: 15 });
  await page.mouse.up();
  await expect(grid(page).getByRole('columnheader').first()).toContainText('centre');
  await expect(grid(page).getByRole('cell').first()).toHaveText('Centre 001');
  await grid(page).getByTestId('sort-id').click();
  await expect(grid(page).getByRole('columnheader').first()).toContainText('centre');
});

test('range filters combine and apply to the full warehouse table', async ({ page }) => {
  await open(page, 'training_wide');
  for (const [condition, value] of [
    ['At least', '705'],
    ['At most', '710'],
  ]) {
    await grid(page).getByTestId('column-menu-id').click();
    await page.getByTestId('filter-id').click();
    const operator = page.getByTestId('filter-operator');
    await operator.click();
    await page.getByRole('option', { name: condition }).click();
    // The select restores focus to its trigger on close. Wait for that to
    // finish before typing into the numeric field in WebKit.
    await expect(operator).toHaveText(condition);
    await expect(operator).toBeFocused();
    const input = page.getByTestId('filter-value');
    await input.click();
    await expect(input).toBeFocused();
    await input.fill(value);
    await expect(input).toHaveValue(value);
    await page.getByTestId('apply-filter').click();
  }
  await expect(status(page)).toContainText('6 rows loaded');
  await expect(grid(page).getByText('Centre 705')).toBeVisible();
  await expect(grid(page).getByText('Centre 710')).toBeVisible();
  await page.getByTestId('toolbar-filters').click();
  await page.getByTestId('clear-filter-1').click();
  await page.keyboard.press('Escape');
  await expect(status(page)).toContainText('46 rows loaded');
  await open(page, 'training_policy');
  await expect(status(page)).toContainText(/[23] rows loaded/);
});

const columnAction = async (page: Page, name: string, action: 'filter' | 'hide' | 'freeze') => {
  await grid(page)
    .getByTestId('column-menu-' + name)
    .click();
  await page.getByTestId(action + '-' + name).click();
};
const filterEquals = async (page: Page, name: string, value: string) => {
  await columnAction(page, name, 'filter');
  const input = page.getByTestId('filter-value');
  await expect(input).toBeFocused();
  await input.fill(value);
  await expect(input).toHaveValue(value);
  await page.getByTestId('apply-filter').click();
  await expect(status(page).getByTestId('preview-fetched')).toBeVisible();
};
const toolbar = (page: Page, name: string) =>
  page.getByTestId('toolbar-' + name).filter({ visible: true });

test('stacks multiple sorts and filters across a batch without shifting headers', async ({
  page,
}, testInfo) => {
  await open(page, 'training_wide');
  const header = grid(page).getByTestId('explore-grid-header');
  const headerTop = (await header.boundingBox())!.y;
  await filterEquals(page, 'region', 'South');
  await filterEquals(page, 'status', 'Complete');
  await expect(status(page)).toContainText('62 rows loaded');
  await filterEquals(page, 'status', 'Review');
  await expect(status(page)).toContainText('125 rows loaded');
  await toolbar(page, 'filters').click();
  await expect(page.getByRole('dialog', { name: 'Filters' })).not.toContainText(
    'Range bounds apply together'
  );
  await page.getByTestId('clear-filter-2').click();
  await expect(status(page)).toContainText('62 rows loaded');
  await page.getByTestId('match-or').click();
  await expect(status(page)).toContainText('300 rows loaded');
  await page.keyboard.press('Escape');
  await grid(page).getByTestId('sort-status').click();
  await expect(status(page)).toContainText('300 rows loaded');
  await toolbar(page, 'sort').click();
  await page.getByLabel('Then by').selectOption('id');
  await expect(status(page)).toContainText('300 rows loaded');
  await page.getByRole('button', { name: 'id ascending. Change direction' }).click();
  await expect(status(page)).toContainText('300 rows loaded');
  await expect(grid(page).getByTestId('sort-priority-status')).toHaveText('1');
  await expect(grid(page).getByTestId('sort-priority-id')).toHaveText('2');
  expect((await header.boundingBox())!.y).toBeCloseTo(headerTop, 0);
  await page.screenshot({ path: testInfo.outputPath('sort-stack.png') });
  await page.keyboard.press('Escape');
  await scroll(page, 32 * 251);
  await expect(status(page)).toContainText('376 rows loaded');
  await scroll(page, 32 * 295);
  await expect(grid(page).locator('[data-row="299"][data-col="0"]')).toHaveText('158');
  await expect(grid(page).locator('[data-row="300"][data-col="0"]')).toHaveText('146');
  await toolbar(page, 'sort').click();
  await page.getByRole('button', { name: 'Move id up in sort order' }).click();
  await expect(status(page)).toContainText('300 rows loaded');
  await expect(grid(page).getByTestId('sort-priority-id')).toHaveText('1');
  await expect(grid(page).locator('[data-row="0"][data-col="0"]')).toHaveText('750');
  await page.getByRole('button', { name: 'Remove sort by id' }).click();
  await expect(grid(page).getByTestId('column-status')).toHaveAttribute('aria-sort', 'ascending');
  await page.keyboard.press('Escape');
  await page.getByTestId('clear-all').click();
  await expect(status(page)).toContainText('300 rows loaded');
  expect((await header.boundingBox())!.y).toBeCloseTo(headerTop, 0);
});

test('Columns pins work in both directions and stay in sync with the header menu', async ({
  page,
}, testInfo) => {
  let reads = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/explore/preview')) reads++;
  });
  await open(page, 'training_wide');
  const g = grid(page);
  const first = g.getByRole('columnheader').first();
  const panel = page.getByRole('dialog', { name: 'Columns' });
  const pin = (name: string) =>
    panel.getByRole('button', { name: 'Freeze ' + name + ' left', exact: true });
  const unpin = (name: string) =>
    panel.getByRole('button', { name: 'Unfreeze ' + name, exact: true });
  const checkbox = panel.getByLabel('Show amount', { exact: true });
  await toolbar(page, 'columns').click();
  await expect(panel.getByRole('button', { name: 'Unfreeze all' })).toBeDisabled();
  await expect(pin('amount')).toHaveAttribute('aria-pressed', 'false');
  await pin('amount').click();
  await expect(first).toContainText('amount');
  await expect(unpin('amount')).toHaveAttribute('aria-pressed', 'true');
  await expect(checkbox).toBeChecked();
  await page.screenshot({ path: testInfo.outputPath('columns-pins.png') });
  const search = panel.getByLabel('Search columns');
  await search.fill('region');
  await pin('region').press('Enter');
  await expect(search).toHaveValue('region');
  await expect(g.getByRole('columnheader').nth(1)).toContainText('region');
  await unpin('region').press('Space');
  await expect(pin('region')).toHaveAttribute('aria-pressed', 'false');
  await search.fill('');
  await page.keyboard.press('Escape');
  await g.getByTestId('column-menu-amount').click();
  await expect(page.getByTestId('freeze-amount')).toHaveText('Unfreeze');
  await page.getByTestId('freeze-amount').click();
  await expect(first).toContainText('id');
  await columnAction(page, 'amount', 'freeze');
  await toolbar(page, 'columns').click();
  await unpin('amount').click();
  await expect(first).toContainText('id');
  await expect(checkbox).toBeChecked();
  await pin('amount').click();
  await checkbox.uncheck();
  await expect(pin('amount')).toBeDisabled();
  await expect(g.getByTestId('column-amount')).toHaveCount(0);
  await checkbox.check();
  await expect(pin('amount')).toHaveAttribute('aria-pressed', 'false');
  await pin('region').click();
  await pin('amount').click();
  await panel.getByRole('button', { name: 'Unfreeze all' }).click();
  await expect(first).toContainText('id');
  await expect(g.getByRole('columnheader').nth(7)).toContainText('amount');
  await expect(pin('region')).toHaveAttribute('aria-pressed', 'false');
  await expect(pin('amount')).toHaveAttribute('aria-pressed', 'false');
  expect(reads).toBe(1);
});

test('keeps row numbers optional and frozen columns opaque while resizing and hiding fields', async ({
  page,
}, testInfo) => {
  let reads = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/explore/preview')) reads++;
  });
  await open(page, 'training_wide');
  const g = grid(page);
  const left = () => g.getByRole('columnheader').first();
  const region = g.getByTestId('column-region');
  const centre = g.getByTestId('column-centre');
  await expect(g.getByTestId('row-number-header')).toHaveCount(0);
  await columnAction(page, 'region', 'freeze');
  await columnAction(page, 'centre', 'freeze');
  await expect(left()).toContainText('region');
  await scroll(page, 32 * 20, 730);
  const bounds = await g.boundingBox();
  await expect.poll(async () => (await region.boundingBox())!.x).toBeCloseTo(bounds!.x, 0);
  // Frozen cells must be fully opaque and match the muted grid palette.
  await expect(region).toHaveCSS('background-color', 'rgb(226, 244, 240)');
  await expect(status(page)).toHaveCSS('background-color', 'rgb(241, 250, 248)');
  const first = g.locator('[data-row="23"][data-col="1"]');
  await expect(first).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await first.click();
  await expect(first).toHaveCSS('background-color', 'rgb(224, 245, 237)');
  await expect(first).toHaveCSS('position', 'sticky');
  const handle = region.getByRole('separator');
  await handle.press('ArrowRight');
  const pos = await region.boundingBox();
  expect((await centre.boundingBox())!.x).toBeCloseTo(pos!.x + pos!.width, 0);
  await toolbar(page, 'columns').click();
  await page.getByTestId('row-numbers-toggle').check();
  await page.keyboard.press('Escape');
  await expect(g.getByTestId('row-number-header')).toBeVisible();
  await expect.poll(async () => (await region.boundingBox())!.x).toBeCloseTo(bounds!.x + 44, 0);
  await expect(page.getByTestId('row-numbers-toggle')).not.toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('pinned.png') });
  await columnAction(page, 'centre', 'hide');
  await columnAction(page, 'region', 'hide');
  await expect(region).toHaveCount(0);
  await toolbar(page, 'columns').click();
  await page.getByLabel('Show region', { exact: true }).check();
  await expect(region).toBeAttached();
  await expect(centre).toHaveCount(0);
  await page.getByTestId('show-all-columns').click();
  await page.getByTestId('row-numbers-toggle').uncheck();
  await page.keyboard.press('Escape');
  await expect(centre).toBeAttached();
  await expect(left()).toContainText('id');
  expect(reads).toBe(1);
});

test('row details follows JSON through rows 300 and 301 without fetching or moving the grid', async ({
  page,
}, testInfo) => {
  let reads = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/explore/preview')) reads++;
  });
  await open(page, 'training_wide');
  await scroll(page, 32 * 251);
  await expect(status(page)).toContainText('600 rows loaded');
  await scroll(page, 32 * 294, 4000);
  const g = grid(page);
  const origin = g.locator('[data-row="299"][data-col="14"]');
  const position = () =>
    g.evaluate((el) => [el.scrollTop, el.scrollLeft, el.clientWidth, el.clientHeight]);
  await expect(origin).toBeVisible();
  const before = await position();
  await origin.click();
  await expect(page.getByTestId('row-details-tab')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('sync-tables-btn')).not.toBeVisible();
  const pane = page.getByTestId('row-details-panel');
  await expect(pane.getByRole('heading', { name: 'Row 300' })).toBeVisible();
  await expect(pane.locator('pre')).toContainText('"record": 300');
  await expect(pane.getByRole('button', { name: 'Copy attributes' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('row-inspector.png') });
  await pane.getByRole('button', { name: 'Compact' }).click();
  await expect(pane.locator('pre')).toContainText('"record":300');
  await expect(pane.getByRole('button', { name: /expand|fullscreen/i })).toHaveCount(0);
  const rowSearch = pane.getByRole('textbox', { name: 'Search fields in this row' });
  const heading = await pane.getByRole('heading', { name: 'Row 300' }).boundingBox();
  expect((await rowSearch.boundingBox())!.y).toBeGreaterThan(heading!.y + heading!.height);
  await rowSearch.fill('Centre 301');
  await expect(pane.getByText('No matching fields in this row')).toBeVisible();
  await expect(pane.getByRole('heading', { name: 'Row 300' })).toBeVisible();
  await rowSearch.fill('Centre 300');
  await expect(pane.getByText('1 of 15 fields in this row')).toBeVisible();
  await expect(pane.getByTestId('row-inspect-field-2')).toContainText('Centre 300');
  await rowSearch.press('Escape');
  await expect(rowSearch).toBeFocused();
  await expect(rowSearch).toHaveValue('');
  await rowSearch.fill('attributes');
  await pane.getByRole('button', { name: 'Next row' }).click();
  await expect(rowSearch).toHaveValue('');
  await expect(pane.locator('pre')).toContainText('301');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('table-training_wide')).toBeVisible();
  await expect(g.locator('[data-row="300"][data-col="14"]')).toBeFocused();
  expect(await position()).toEqual(before);
  expect(reads).toBe(2);
  await origin.press('Enter');
  await expect(pane).toBeVisible();
  await toolbar(page, 'sort').click();
  await page.getByLabel('Add sort', { exact: true }).selectOption('region');
  await expect(pane).not.toBeVisible();
});

test('reopening a closed table three times reuses its rows and count and resumes the cursor', async ({
  page,
}) => {
  let reads = 0,
    counts = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/explore/preview')) reads++;
    if (req.method() === 'GET' && req.url().includes('/table_count/explore_demo/training_wide'))
      counts++;
  });
  await open(page, 'training_wide');
  await expect(status(page)).toContainText('750 rows total');
  await scroll(page, 32 * 254, 200);
  await expect(status(page)).toContainText('600 rows loaded');
  const saved = () => grid(page).evaluate((el) => [el.scrollTop, el.scrollLeft]);
  const start = await saved();
  for (let i = 0; i < 3; i++) {
    await page.getByTestId('close-explore_demo.training_wide').click();
    await open(page, 'training_wide');
    await expect(status(page)).toContainText('600 rows loaded');
    await expect(status(page)).toContainText('750 rows total');
    await expect.poll(saved).toEqual(start);
  }
  expect([reads, counts]).toEqual([2, 1]);
  await scroll(page, 32 * 560);
  await expect(status(page)).toContainText('750 rows loaded');
  expect([reads, counts]).toEqual([3, 1]);
  await page.getByTestId('preview-refresh').click();
  await expect(status(page)).toContainText('300 rows loaded');
  await expect(status(page)).toContainText('750 rows total');
  await expect(status(page)).toContainText('Scroll for more');
  expect(await saved()).toEqual([0, 0]);
  expect([reads, counts]).toEqual([4, 2]);
});

test('downloads the last run, with the preview cap removed and explicit SQL limits intact', async ({
  page,
}, testInfo) => {
  await page.getByTestId('explore-sql-tab').click();
  const editor = page.getByTestId('sql-statement');
  const button = page.getByTestId('download-results');
  const run = async (sql: string) => {
    await editor.fill(sql);
    await page.getByTestId('run-query').click();
    await expect(button).toBeVisible();
  };
  let exports = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/explore/query/download')) exports++;
  });
  const records = async () => {
    const downloaded = page.waitForEvent('download', { timeout: 10000 });
    await button.click();
    const file = await downloaded;
    expect(file.suggestedFilename()).toBe('query-results.csv');
    const stream = await file.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8').trimEnd().split(/\r?\n/);
  };
  await run("SELECT 'Málaga, West' AS label, 2 AS label, NULL AS missing");
  await expect(grid(page).getByTestId('row-number-header')).toHaveCount(0);
  await page.getByTestId('row-numbers-toggle').check();
  await grid(page).getByRole('button', { name: 'Inspect row 1' }).click();
  await expect(page.getByTestId('row-details-panel')).toContainText('Málaga, West');
  await page.getByRole('tab', { name: 'Tables', exact: true }).click();
  expect(await records()).toEqual(['label,label,missing', '"Málaga, West",2,']);
  expect(exports).toBe(0);
  const sql =
    'SELECT w.id AS record, p.id AS policy FROM explore_demo.training_wide w CROSS JOIN explore_demo.training_policy p WHERE p.id <= 2 ORDER BY w.id, p.id';
  await run(sql);
  await expect(page.getByTestId('sql-status')).toContainText('1,000');
  await editor.fill('SELECT 5');
  await expect(page.getByTestId('sql-edited')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('results-download.png') });
  const all = await records();
  expect(all[0]).toBe('record,policy');
  expect(all).toHaveLength(1501);
  expect(new Set(all.slice(1)).size).toBe(1500);
  expect(all[1500]).toMatch(/^750,/);
  await run(sql + ' LIMIT 1125 OFFSET 5');
  await page.getByTestId('sql-next').click();
  await expect(page.getByTestId('sql-range')).toHaveText('1–1,125');
  const subset = await records();
  expect(subset).toHaveLength(1126);
  expect(subset.slice(1)).toEqual(all.slice(6, 1131));
  expect(exports).toBe(2);
  await run(sql + ' LIMIT 0');
  expect(await records()).toEqual(['record,policy']);
  expect(exports).toBe(2);
});

test('table structure keeps expandable statistics without charts', async ({ page }, testInfo) => {
  test.setTimeout(65000);
  await open(page, 'training_wide');
  await page.getByTestId('statistics-tab').click();
  const row = page.getByTestId('stats-row-verified');
  await expect(row).toContainText('375 true · 375 false', { timeout: 45000 });
  await expect(page.getByTestId('stats-row-id')).toContainText('Primary');
  const nativeType = page.getByTestId('stats-row-updated_at').getByRole('cell', {
    name: 'timestamp without time zone',
    exact: true,
  });
  await expect(nativeType).toBeVisible();
  expect(await nativeType.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(
    page.getByTestId('stats-row-amount').getByRole('cell', { name: 'numeric', exact: true })
  ).toBeVisible();
  await expect(page.getByTestId('stats-row-attributes')).toContainText('750 non-null', {
    timeout: 30000,
  });
  await expect(page.getByText('Retry statistics')).toHaveCount(0);
  const table = page.getByRole('table', { name: 'Statistics for training_wide' });
  await expect(table.getByRole('columnheader').first()).toHaveCSS(
    'background-color',
    'rgb(226, 244, 240)'
  );
  await expect(table.locator('canvas')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('table-structure.png') });
  await row.getByText('boolean').click();
  await expect(row).toHaveCSS('background-color', 'rgb(240, 250, 247)');
  await expect(page.getByTestId('stats-details-verified').locator('td')).toHaveCSS(
    'background-color',
    'rgb(247, 252, 251)'
  );
  await expect(page.getByTestId('stats-details-verified').locator('li')).toHaveText([
    'True37550.0%',
    'False37550.0%',
  ]);
  await row.getByRole('button').click();
  await page.getByRole('button', { name: 'Details for region' }).click();
  await expect(page.getByTestId('stats-details-region')).toContainText('North');
  await page.screenshot({ path: testInfo.outputPath('structure-expanded.png') });
  await page.getByRole('button', { name: 'Details for region' }).click();
  await page.getByRole('button', { name: 'Details for visited_on' }).click();
  await page.getByLabel('Group dates by').selectOption('month');
  await expect(page.getByTestId('stats-details-visited_on').locator('li')).toHaveCount(10, {
    timeout: 15000,
  });
  await page.getByLabel('Older dates').click();
  await expect(page.getByTestId('stats-details-visited_on').locator('li')).toHaveCount(2, {
    timeout: 15000,
  });
  const position = () => table.evaluate((element) => element.parentElement.scrollTop);
  const previousTop = await position();
  await page.getByTestId('preview-tab').click();
  await expect(page.getByTestId('stats-row-id')).toHaveCount(0);
  await page.getByTestId('statistics-tab').click();
  await expect(page.getByLabel('Group dates by')).toHaveValue('month');
  await expect(page.getByTestId('stats-details-visited_on').locator('li')).toHaveCount(2);
  await expect.poll(position).toBe(previousTop);
  await page.getByLabel('Newer dates').click();
  await expect(page.getByTestId('stats-details-visited_on').locator('li')).toHaveCount(10, {
    timeout: 15000,
  });
});

test('copy schema JSON includes all fields in database order while searching', async ({
  page,
  browserName,
}) => {
  // WebKit can share the system pasteboard. Capture only this test page's write.
  if (browserName === 'chromium') {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  } else {
    await page.evaluate(() => {
      let clipboard = '';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (value: string) => {
            clipboard = value;
          },
          readText: async () => clipboard,
        },
      });
    });
  }
  await open(page, 'training_wide');
  await page.getByTestId('statistics-tab').click();
  await page.getByTestId('sort-column-name').click();
  await page.getByLabel('Search columns or types').fill('jsonb');
  await expect(page.getByRole('rowheader')).toHaveCount(1);
  await page.getByTestId('copy-schema-json').click();
  await expect(page.getByTestId('copy-schema-json')).toHaveText('Schema copied');
  const text = await page.evaluate(() => navigator.clipboard.readText());
  const schema = JSON.parse(text);
  expect(schema.qualified_name).toBe('"explore_demo"."training_wide"');
  expect(schema.primary_key).toEqual(['id']);
  expect(schema.columns).toHaveLength(15);
  expect(schema.columns[0]).toEqual({
    name: 'id',
    data_type: 'integer',
    nullable: false,
    has_default: false,
  });
  expect(schema.columns.at(-1).name).toBe('attributes');
  expect(
    schema.columns.find((field: { name: string }) => field.name === 'updated_at').data_type
  ).toBe('timestamp without time zone');
  expect(schema.columns.at(-1).data_type).toBe('jsonb');
  expect(text).not.toMatch(/North|Centre 00|countNull|charts|translated_type/);
  await page.getByLabel('Clear column search').click();
  await expect(page.getByRole('rowheader')).toHaveCount(15);
});

test('clicking headers stacks sorts, hiding keeps rules, and unfreezing restores order', async ({
  page,
}) => {
  await open(page, 'training_wide');
  const g = grid(page);
  const clickSort = async (name: string) => {
    const response = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/explore/preview') && r.ok()
    );
    await g.getByTestId('sort-' + name).click();
    await response;
    await expect(status(page)).toContainText('300 rows loaded');
  };
  await clickSort('region');
  await clickSort('id');
  await expect(g.getByTestId('sort-priority-region')).toHaveText('1');
  await expect(g.getByTestId('sort-priority-id')).toHaveText('2');
  await clickSort('id');
  await expect(g.getByRole('cell').first()).toHaveText('747');
  await columnAction(page, 'region', 'hide');
  await toolbar(page, 'sort').click();
  await expect(page.getByTestId('sort-rule-0')).toContainText('region');
  await page.keyboard.press('Escape');
  await toolbar(page, 'columns').click();
  await page.getByTestId('show-all-columns').click();
  await page.keyboard.press('Escape');
  await clickSort('id');
  await expect(toolbar(page, 'sort')).toHaveAccessibleName('Sort (1)');
  await expect(g.getByRole('cell').first()).toHaveText('3');
  await columnAction(page, 'region', 'freeze');
  await expect(g.getByRole('columnheader').first()).toContainText('region');
  await columnAction(page, 'region', 'freeze');
  await expect(g.getByRole('columnheader').first()).toContainText('id');
  await expect(g.getByRole('columnheader').nth(1)).toContainText('region');
  await expect(g.getByTestId('column-region')).toHaveAttribute('aria-sort', 'ascending');
});
