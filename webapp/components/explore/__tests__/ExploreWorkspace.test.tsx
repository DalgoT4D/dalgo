import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ExplorePage from '@/app/explore/page';
import { apiPost } from '@/lib/api';
import { ROLES, type Role } from '@/lib/rbac';
import { useExploreStore } from '@/stores/exploreStore';
import type { ExploreResult } from '@/types/explore';
import { downloadQueryCsv } from '../queryCsv';

let mockOrg = 'first-org';
let mockTotal = 750;
let mockRole: Role = 'admin';
let mockCanExecuteSql = true;
const mockTables = ['orders', 'visits'].map((name) => ({
  id: name,
  schema: 'demo',
  name,
  type: 'source',
  qualified_name: `"demo"."${name}"`,
}));

jest.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({
      selectedOrgSlug: mockOrg,
      getCurrentOrgUser: () => ({
        new_role_slug: mockRole,
        permissions: [{ slug: 'can_view_warehouse_data' }],
      }),
    }),
}));
jest.mock('@/lib/rbac', () => {
  const actual = jest.requireActual('@/lib/rbac');
  return {
    ...actual,
    useRbac: () => ({
      role: mockRole,
      isLoaded: true,
      hasRole: (roles: Role | Role[]) =>
        Array.isArray(roles) ? roles.includes(mockRole) : roles === mockRole,
      hasPermission: (permission: string) =>
        permission === actual.PERMISSIONS.CAN_EXECUTE_EXPLORE_SQL ? mockCanExecuteSql : true,
      hasAnyPermission: () => true,
      hasAllPermissions: () => true,
    }),
  };
});
jest.mock('@/hooks/api/useFeatureFlags', () => ({
  FeatureFlagKeys: { DATA_STATISTICS: 'DATA_STATISTICS' },
  useFeatureFlags: () => ({ isFeatureFlagEnabled: () => true }),
}));
jest.mock('@/hooks/api/useWarehouse', () => ({
  useWarehouseTables: () => ({ data: mockTables, isLoading: false }),
  useTableCount: () => ({ data: { total_rows: mockTotal }, isLoading: false }),
  downloadTableCSV: jest.fn(),
}));
jest.mock('@/lib/api', () => ({ apiPost: jest.fn() }));
jest.mock('../queryCsv', () => ({ downloadQueryCsv: jest.fn() }));
jest.mock('../PreviewPane', () => ({ PreviewPane: (): null => null }));
jest.mock('../StatisticsPane', () => ({
  StatisticsPane: ({ table }: { table: string }) => <div>Stats for {table}</div>,
}));
jest.mock('../ProjectTree', () => ({
  ProjectTree: ({ onTableSelect }: { onTableSelect: (schema: string, table: string) => void }) => (
    <div>
      <input id="project-tree-search" aria-label="Tree search" />
      {mockTables.map(({ schema, name }) => (
        <button key={name} onClick={() => onTableSelect(schema, name)}>
          {name}
        </button>
      ))}
    </div>
  ),
}));

const post = jest.mocked(apiPost);
const response = (
  value: string,
  cursor: string | null = null,
  offset = 0
): { data: ExploreResult } => ({
  data: {
    columns: [{ name: 'description', data_type: 'text' }],
    rows: [[value]],
    offset,
    page_size: 1,
    previous_cursor: offset ? 'previous' : null,
    next_cursor: cursor,
    truncated: false,
  },
});

function deferred() {
  let resolve!: (result: ReturnType<typeof response>) => void;
  const promise = new Promise<ReturnType<typeof response>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  mockOrg = 'first-org';
  mockTotal = 750;
  mockRole = ROLES.ADMIN;
  mockCanExecuteSql = true;
  post.mockReset();
  useExploreStore.getState().reset();
  global.ResizeObserver = jest.fn().mockImplementation(() => ({
    observe: jest.fn(),
    unobserve: jest.fn(),
    disconnect: jest.fn(),
  }));
});

it('keeps the existing direct page guard even when Members have warehouse-read permission', () => {
  mockRole = ROLES.MEMBER;
  render(<ExplorePage />);
  expect(screen.getByText('Access Restricted')).toBeInTheDocument();
  expect(screen.queryByTestId('explore-sql-tab')).not.toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
});

it('lets a table reader browse without exposing the SQL editor', async () => {
  mockCanExecuteSql = false;
  const user = userEvent.setup();
  post.mockResolvedValue(response('authorized'));
  render(<ExplorePage />);
  expect(screen.queryByTestId('explore-sql-tab')).not.toBeInTheDocument();
  expect(screen.getByText('Select a table from the sidebar.')).toBeInTheDocument();
  await user.click(screen.getByText('orders'));
  expect(screen.getByTestId('explore-tab-demo.orders')).toBeInTheDocument();
  expect(screen.queryByTestId('explore-sql-tab')).not.toBeInTheDocument();
});

it.each([ROLES.ADMIN, ROLES.ANALYST, ROLES.SUPER_ADMIN])('shows Explore for %s', async (role) => {
  mockRole = role;
  const user = userEvent.setup();
  post.mockResolvedValue(response('authorized'));
  render(<ExplorePage />);
  await user.click(screen.getByText('orders'));
  expect(await screen.findByText('authorized')).toBeInTheDocument();
  expect(post).toHaveBeenCalledWith(
    '/api/warehouse/explore/preview',
    { schema: 'demo', table: 'orders', sorts: [], filters: [], filter_mode: 'and' },
    expect.objectContaining({ expectedOrg: mockOrg })
  );
});

it('keeps a resized column through sorting without fetching rows for a resize', async () => {
  const user = userEvent.setup();
  post.mockResolvedValue(response('first order'));
  render(<ExplorePage />);
  await user.click(screen.getByText('orders'));
  expect(await screen.findByText('first order')).toBeVisible();
  expect(screen.getByTestId('preview-total')).toHaveTextContent('750 rows total');
  const handle = () => screen.getByRole('separator', { name: 'Resize description' });
  const width = Number(handle().getAttribute('aria-valuenow'));
  fireEvent.keyDown(handle(), { key: 'ArrowRight' });
  expect(handle()).toHaveAttribute('aria-valuenow', String(width + 10));
  expect(post).toHaveBeenCalledTimes(1);
  await user.click(screen.getByTestId('sort-description'));
  expect(await screen.findByText('first order')).toBeVisible();
  expect(handle()).toHaveAttribute('aria-valuenow', String(width + 10));
  fireEvent.doubleClick(handle());
  expect(handle()).toHaveAttribute('aria-valuenow', String(width));
  expect(post).toHaveBeenCalledTimes(2);
});
it('keeps the selected pane per table, focuses existing tabs, and closes to the neighbor or tree', async () => {
  const user = userEvent.setup();
  post.mockResolvedValue(response('rows'));
  render(<ExplorePage />);
  await user.click(screen.getByText('orders'));
  await user.click(screen.getByTestId('statistics-tab'));
  await user.click(screen.getByText('visits'));
  await user.click(screen.getByRole('button', { name: 'orders' }));
  expect(screen.getAllByTestId('explore-tab-demo.orders')).toHaveLength(1);
  expect(screen.getByTestId('explore-tab-demo.orders')).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByText('Stats for orders')).toBeInTheDocument();
  expect(post).toHaveBeenCalledTimes(2);
  // A tree selection leaves focus in the tree. Delete works on a focused tab.
  const orders = screen.getByTestId('explore-tab-demo.orders');
  act(() => orders.focus());
  await user.keyboard('{Delete}');
  expect(screen.getByTestId('explore-tab-demo.visits')).toHaveFocus();
  await user.keyboard('{Delete}');
  expect(screen.getByRole('textbox', { name: 'Tree search' })).toHaveFocus();
});

it('toggles SQL without losing the draft, results or the previous statistics pane', async () => {
  const user = userEvent.setup();
  post.mockResolvedValueOnce(response('first order')).mockResolvedValueOnce(response('last run'));
  render(<ExplorePage />);
  const toggle = screen.getByRole('button', { name: 'SQL editor' });
  await user.click(screen.getByText('orders'));
  await screen.findByText('first order');
  await user.click(screen.getByTestId('statistics-tab'));
  await user.click(toggle);
  expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByTestId('insert-table')).toHaveTextContent('"demo"."orders"');
  const editor = screen.getByTestId('sql-statement');
  await user.type(editor, 'SELECT 1');
  await user.click(screen.getByTestId('run-query'));
  await screen.findByText('last run');
  await user.type(editor, ' AS draft');
  await user.click(toggle);
  expect(screen.getByText('Stats for orders')).toBeVisible();
  expect(editor.closest('[role="region"]')).toHaveAttribute('data-state', 'inactive');
  await user.click(toggle);
  await user.click(screen.getByTestId('close-demo.orders'));
  expect(toggle).toHaveFocus();
  expect(screen.queryByTestId('insert-table')).toBeNull();
  await user.keyboard('{Enter}');
  expect(screen.getByText('Explore your warehouse')).toBeVisible();
  expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await user.click(toggle);
  expect(editor).toHaveValue('SELECT 1 AS draft');
  expect(screen.getByText('last run')).toBeVisible();
  expect(post).toHaveBeenCalledTimes(2);
});

it('lets Columns change pins independently of visibility without refetching the table', async () => {
  const user = userEvent.setup();
  const result = response('first order');
  result.data.columns.push({ name: 'amount', data_type: 'numeric(14,2)' });
  result.data.rows[0].push(20);
  post.mockResolvedValue(result);
  render(<ExplorePage />);
  await user.click(screen.getByText('orders'));
  await screen.findByText('first order');
  await user.click(screen.getByTestId('toolbar-columns'));
  const amount = screen.getByRole('checkbox', { name: 'Show amount' });
  const pin = () => screen.getByRole('button', { name: 'Freeze amount left' });
  const tab = () => useExploreStore.getState().openTables[0];
  await user.click(pin());
  expect(tab().frozen).toEqual(['amount']);
  expect(amount).toBeChecked();
  await user.click(screen.getByRole('button', { name: 'Unfreeze amount' }));
  expect(tab().frozen).toEqual([]);
  await user.click(pin());
  await user.click(amount);
  expect(tab().hidden).toEqual(['amount']);
  expect(tab().frozen).toEqual([]);
  expect(pin()).toBeDisabled();
  await user.click(screen.getByTestId('show-all-columns'));
  expect(pin()).toBeEnabled();
  expect(pin()).toHaveAttribute('aria-pressed', 'false');
  expect(post).toHaveBeenCalledTimes(1);
});

it('opens row details with one click while preserving text selection and the loaded table', async () => {
  const user = userEvent.setup();
  post.mockResolvedValue(response('first order'));
  render(<ExplorePage />);
  await user.click(screen.getByText('orders'));
  const cell = await screen.findByText('first order');
  const selection = window.getSelection()!;
  try {
    selection.selectAllChildren(cell);
    fireEvent.click(cell);
    expect(screen.getByTestId('row-tables-tab')).toHaveAttribute('aria-selected', 'true');
    expect(selection.toString()).toBe('first order');
  } finally {
    selection.removeAllRanges();
  }
  await user.click(cell);
  expect(screen.getByTestId('row-details-panel')).toHaveTextContent('first order');
  await user.keyboard('{Escape}');
  expect(screen.getByTestId('row-tables-tab')).toHaveAttribute('aria-selected', 'true');
  expect(post).toHaveBeenCalledTimes(1);
});

it('ignores closed previews and discards SQL and rows on an organization change', async () => {
  const user = userEvent.setup();
  const oldRows = deferred();
  const oldSql = deferred();
  post
    .mockReturnValueOnce(oldRows.promise)
    .mockReturnValueOnce(oldSql.promise)
    .mockResolvedValue(response('new organization'));
  const page = render(<ExplorePage />);
  await user.click(screen.getByText('orders'));
  const previewSignal = post.mock.calls[0][2]?.signal;
  await user.click(screen.getByTestId('close-demo.orders'));
  expect(previewSignal?.aborted).toBe(true);
  await user.click(screen.getByTestId('explore-sql-tab'));
  await user.type(screen.getByTestId('sql-statement'), 'SELECT 5');
  await user.click(screen.getByTestId('run-query'));
  expect(screen.getByTestId('sql-status')).toHaveTextContent('Running query');
  const sqlSignal = post.mock.calls[1][2]?.signal;
  mockOrg = 'next-org';
  page.rerender(<ExplorePage />);
  expect(sqlSignal?.aborted).toBe(true);
  expect(screen.getByTestId('sql-statement')).toHaveValue('');
  await user.click(screen.getByText('orders'));
  await act(async () => {
    oldSql.resolve(response('old SQL'));
    oldRows.resolve(response('old rows'));
  });
  expect(screen.queryByText('old SQL')).not.toBeInTheDocument();
  expect(screen.queryByText('old rows')).not.toBeInTheDocument();
  expect(await screen.findByText('new organization')).toBeInTheDocument();
  expect(localStorage.getItem('explore-storage')).not.toContain('orders');
});

it('keeps the SQL after a timeout and supports a keyboard retry with duplicate labels', async () => {
  const user = userEvent.setup();
  post
    .mockRejectedValueOnce(new Error('Query timed out. Narrow your query.'))
    .mockResolvedValueOnce({
      data: {
        columns: [
          { name: 'x', data_type: 'integer' },
          { name: 'x', data_type: 'integer' },
        ],
        rows: [[12, 13]],
        offset: 0,
        page_size: 1,
        previous_cursor: null,
        next_cursor: 'more',
        truncated: true,
      },
    });
  render(<ExplorePage />);
  await user.click(screen.getByTestId('explore-sql-tab'));
  const editor = screen.getByTestId('sql-statement');
  const sql = 'SELECT 12 AS x, 13 AS x';
  await user.type(editor, sql);
  await user.click(screen.getByTestId('run-query'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Query timed out');
  expect(editor).toHaveValue(sql);
  fireEvent.keyDown(editor, { ctrlKey: true, key: 'Enter' });
  expect(await screen.findByText('13')).toBeInTheDocument();
  expect(screen.getAllByText('x')).toHaveLength(2);
  expect(screen.getByText('12')).toBeInTheDocument();
  expect(screen.getByTestId('sql-status')).toHaveTextContent('Scroll for more');
});

it('preserves a loaded batch on failure and retries only its continuation cursor', async () => {
  const user = userEvent.setup();
  post
    .mockResolvedValueOnce(response('initial', 'signed'))
    .mockRejectedValueOnce(new Error('Connection lost'))
    .mockResolvedValueOnce(response('final', null, 1));
  const height = jest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  try {
    render(<ExplorePage />);
    await user.click(screen.getByText('orders'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection lost');
    expect(screen.getByText('initial')).toBeInTheDocument();
    expect(screen.queryByText('End of results')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('preview-retry'));
    await waitFor(() =>
      expect(screen.getByTestId('preview-status')).toHaveTextContent('2 rows loaded')
    );
    expect(screen.getByText('final')).toBeInTheDocument();
    expect(screen.getByText('End of results')).toBeInTheDocument();
    expect(post.mock.calls[2][1]).toEqual(expect.objectContaining({ cursor: 'signed' }));
  } finally {
    height.mockRestore();
  }
});

it('restarts an expired preview without reusing its cursor', async () => {
  const user = userEvent.setup();
  post
    .mockResolvedValueOnce(response('old batch', 'expired'))
    .mockRejectedValueOnce(Object.assign(new Error('Preview expired.'), { status: 409 }))
    .mockResolvedValueOnce(response('new batch'));
  const height = jest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  try {
    render(<ExplorePage />);
    await user.click(screen.getByText('orders'));
    await user.click(await screen.findByRole('button', { name: 'Reload preview' }));
    expect(await screen.findByText('new batch')).toBeInTheDocument();
    expect(screen.queryByText('old batch')).not.toBeInTheDocument();
    expect(post.mock.calls[2][1]).not.toHaveProperty('cursor');
  } finally {
    height.mockRestore();
  }
});

function largePage(offset: number, length = 300, sql = false) {
  return {
    data: {
      ...response('', 'next-' + (offset + length), offset).data,
      rows: Array.from({ length }, (_, index) => ['row-' + (offset + index + 1)]),
      page_size: length,
      previous_cursor: offset ? 'before-' + offset : null,
      truncated: sql,
    },
  };
}

function jump(value: string) {
  fireEvent.input(screen.getByTestId('preview-go-to-row'), { target: { value } });
  fireEvent.click(screen.getByTestId('preview-go'));
}

it('jumps directly to a distant row, reuses adjacent pages, and preserves the view on a failed jump', async () => {
  mockTotal = 2_000_000;
  const user = userEvent.setup();
  post
    .mockResolvedValueOnce(largePage(0))
    .mockResolvedValueOnce(largePage(1_000_000))
    .mockResolvedValueOnce(largePage(999_700))
    .mockRejectedValueOnce(Object.assign(new Error('Outside the result'), { status: 400 }));
  render(<ExplorePage />);
  await user.click(screen.getByText('orders'));
  const grid = await screen.findByTestId('explore-grid');
  Object.defineProperty(grid, 'clientHeight', { value: 400 });
  expect(screen.getByTestId('preview-previous')).toBeDisabled();
  jump('0');
  jump('-5');
  jump('2.3');
  jump('2000001');
  expect(post).toHaveBeenCalledTimes(1);
  fireEvent.scroll(grid, { target: { scrollLeft: 210 } });
  jump('1,000,001');
  await screen.findByText('row-1000001');
  expect(post.mock.calls[1][1]).toEqual({
    schema: 'demo',
    table: 'orders',
    sorts: [],
    filter_mode: 'and',
    filters: [],
    offset: 1_000_000,
  });
  expect(screen.getByTestId('preview-range')).toHaveTextContent('1,000,001–1,000,300');
  expect(grid).toHaveAttribute('data-window-offset', '1000000');
  expect(grid.scrollTop).toBe(0);
  expect(grid.scrollLeft).toBe(210);
  const cell = grid.querySelector('[data-row="1000000"]');
  expect(cell.closest('tr')).toHaveAttribute('aria-rowindex', '1000002');
  expect(screen.getAllByTestId('explore-row').length).toBeLessThan(70);
  fireEvent.click(cell);
  expect(screen.getByTestId('row-details-panel')).toHaveTextContent('Row 1,000,001');
  fireEvent.wheel(grid, { deltaY: -20 });
  await waitFor(() => expect(grid).toHaveAttribute('data-window-offset', '999700'));
  expect(post.mock.calls[2][1]).toMatchObject({ cursor: 'before-1000000' });
  expect(post.mock.calls[2][1]).not.toHaveProperty('offset');
  expect(grid.scrollTop).toBe(300 * 32);
  expect(grid.scrollLeft).toBe(210);
  expect(screen.getByTestId('preview-range')).toHaveTextContent('999,701–1,000,300');
  expect(screen.getByTestId('row-details-panel')).toHaveTextContent('Row 1,000,001');
  await user.click(screen.getByTestId('preview-previous'));
  expect(grid.scrollTop).toBe(0);
  await user.click(screen.getByTestId('preview-next'));
  expect(grid.scrollTop).toBe(300 * 32);
  jump('999705');
  expect(grid.scrollTop).toBe(4 * 32);
  expect(screen.getByTestId('preview-range')).toHaveTextContent('999,701–1,000,300');
  expect(post).toHaveBeenCalledTimes(3);
  jump('1800000');
  expect(await screen.findByRole('alert')).toHaveTextContent('Outside the result');
  expect(screen.getByText('row-999705')).toBeInTheDocument();
  expect(grid.scrollTop).toBe(4 * 32);
  expect(grid.scrollLeft).toBe(210);
  await user.click(screen.getByRole('button', { name: 'Dismiss error' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('discards a late prefetch if reversing direction put the trimmed rows back in view', async () => {
  const forward = deferred();
  const backward = deferred();
  for (let i = 0; i < 5; i++) post.mockResolvedValueOnce(largePage(i * 300));
  post
    .mockReturnValueOnce(forward.promise)
    .mockResolvedValueOnce(largePage(1500))
    .mockReturnValueOnce(backward.promise);
  const height = jest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  try {
    render(<ExplorePage />);
    fireEvent.click(screen.getByText('orders'));
    const grid = await screen.findByTestId('explore-grid');
    const scroll = (row: number) =>
      fireEvent.scroll(grid, { target: { scrollTop: row * 32 + 5, scrollLeft: 125 } });
    for (let n = 1; n <= 4; n++) {
      scroll(n * 300 - 50);
      await waitFor(() => expect(grid).toHaveAttribute('data-window-rows', String((n + 1) * 300)));
    }
    scroll(1450);
    expect(post.mock.calls[5][1]).toMatchObject({ cursor: 'next-1500' });
    scroll(10);
    fireEvent.click(grid.querySelector('[data-row="11"]'));
    await act(async () => forward.resolve(largePage(1500)));
    expect(grid).toHaveAttribute('data-window-offset', '0');
    expect(grid.scrollTop).toBe(10 * 32 + 5);
    expect(screen.getByTestId('row-details-panel')).toHaveTextContent('Row 12');

    // A subsequent prefetch in the intended direction can still advance.
    scroll(1450);
    await waitFor(() => expect(grid).toHaveAttribute('data-window-offset', '300'));
    scroll(10);
    expect(post.mock.calls[7][1]).toMatchObject({ cursor: 'before-300' });
    // Only the bottom of the viewport overlaps the page that would be trimmed.
    scroll(1195);
    await act(async () => backward.resolve(largePage(0)));
    expect(grid).toHaveAttribute('data-window-offset', '300');
    expect(grid.scrollTop).toBe(1195 * 32 + 5);
    expect(grid.scrollLeft).toBe(125);
    expect(post).toHaveBeenCalledTimes(8);
  } finally {
    height.mockRestore();
  }
});

it('preserves the viewport in both directions across trims and avoids warehouse reads on reopen', async () => {
  mockTotal = 2_000_000;
  for (let i = 0; i < 6; i++) post.mockResolvedValueOnce(largePage(i * 300));
  post.mockResolvedValueOnce(largePage(0));
  const height = jest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  try {
    render(<ExplorePage />);
    fireEvent.click(screen.getByText('orders'));
    const grid = await screen.findByTestId('explore-grid');
    const scroll = (row: number) =>
      fireEvent.scroll(grid, { target: { scrollTop: row * 32 + 5, scrollLeft: 125 } });
    for (let n = 1; n <= 4; n++) {
      scroll(n * 300 - 50);
      await waitFor(() => expect(grid).toHaveAttribute('data-window-rows', String((n + 1) * 300)));
    }
    scroll(1420);
    fireEvent.click(grid.querySelector('[data-row="1421"]'));
    expect(screen.getByTestId('row-details-panel')).toHaveTextContent('Row 1,422');
    scroll(1450);
    await waitFor(() => expect(grid).toHaveAttribute('data-window-offset', '300'));
    expect(grid.scrollTop).toBe(1150 * 32 + 5);
    expect(screen.getByTestId('preview-range')).toHaveTextContent('301–1,800');
    expect(grid.scrollLeft).toBe(125);
    expect(grid).toHaveAttribute('data-window-rows', '1500');
    expect(screen.getByTestId('row-details-panel')).toHaveTextContent('Row 1,422');
    scroll(20);
    await waitFor(() => expect(grid).toHaveAttribute('data-window-offset', '0'));
    expect(grid.scrollTop).toBe(320 * 32 + 5);
    expect(grid.scrollLeft).toBe(125);
    expect(post.mock.calls[6][1]).toMatchObject({ cursor: 'before-300' });
    fireEvent.click(screen.getByTestId('close-demo.orders'));
    fireEvent.click(screen.getByText('orders'));
    const restored = await screen.findByTestId('explore-grid');
    expect(restored.scrollTop).toBe(320 * 32 + 5);
    expect(restored.scrollLeft).toBe(125);
    expect(restored).toHaveAttribute('data-window-rows', '1500');
    expect(screen.getByTestId('preview-range')).toHaveTextContent('1–1,500');
    expect(post).toHaveBeenCalledTimes(7);
  } finally {
    height.mockRestore();
  }
});

it('paginates the last submitted SQL, restores cached pages, and downloads the complete result', async () => {
  const user = userEvent.setup();
  const first = largePage(0, 1000, true);
  const second = largePage(1000, 4, true);
  second.data.next_cursor = null;
  post
    .mockResolvedValueOnce({ data: { ...first.data, export_token: 'receipt' } })
    .mockRejectedValueOnce(new Error('Connection lost'))
    .mockResolvedValueOnce(second);
  render(<ExplorePage />);
  await user.click(screen.getByTestId('explore-sql-tab'));
  const editor = screen.getByTestId('sql-statement');
  const statement = 'SELECT description FROM demo.orders';
  fireEvent.change(editor, { target: { value: statement } });
  await user.click(screen.getByTestId('run-query'));
  await screen.findByText('row-1');
  expect(screen.getByTestId('sql-range')).toHaveTextContent('1–1,000');
  fireEvent.change(editor, { target: { value: 'SELECT another_draft' } });
  await user.click(screen.getByTestId('sql-next'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Connection lost');
  expect(screen.getByText('row-1')).toBeVisible();
  await user.click(screen.getByTestId('sql-retry'));
  await screen.findByText('row-1001');
  expect(post.mock.calls.slice(1).map((call) => call[1])).toEqual([
    { sql: statement, cursor: 'next-1000' },
    { sql: statement, cursor: 'next-1000' },
  ]);
  expect(screen.getByTestId('sql-next')).toBeDisabled();
  expect(screen.getByTestId('sql-range')).toHaveTextContent('1–1,004');
  expect(screen.getByTestId('sql-status')).toHaveTextContent('End of results');
  expect(screen.getByTestId('sql-edited')).toBeInTheDocument();
  await user.click(screen.getByTestId('download-results'));
  expect(downloadQueryCsv).toHaveBeenCalledWith(
    expect.objectContaining({ export_token: 'receipt', truncated: true }),
    statement,
    mockOrg,
    expect.any(AbortSignal)
  );
  await user.click(screen.getByTestId('sql-previous'));
  expect(screen.getByTestId('sql-range')).toHaveTextContent('1–1,004');
  expect(screen.getByTestId('sql-previous')).toBeDisabled();
  await user.click(screen.getByTestId('sql-next'));
  expect(screen.getByTestId('sql-range')).toHaveTextContent('1–1,004');
  expect(screen.getByTestId('sql-next')).toBeDisabled();
  expect(post).toHaveBeenCalledTimes(3);
});

it('reruns an expired SQL page from the last submission, keeping draft changes intact', async () => {
  const user = userEvent.setup();
  post
    .mockResolvedValueOnce(largePage(0, 1000, true))
    .mockRejectedValueOnce(Object.assign(new Error('Query expired'), { status: 409 }))
    .mockResolvedValueOnce(response('new query result'));
  render(<ExplorePage />);
  await user.click(screen.getByTestId('explore-sql-tab'));
  const editor = screen.getByTestId('sql-statement');
  fireEvent.change(editor, { target: { value: 'SELECT 1' } });
  await user.click(screen.getByTestId('run-query'));
  await screen.findByText('row-1');
  fireEvent.change(editor, { target: { value: 'SELECT 2' } });
  await user.click(screen.getByTestId('sql-next'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Query expired');
  expect(screen.queryByText('row-1')).toBeNull();
  await user.click(screen.getByTestId('sql-retry'));
  await screen.findByText('new query result');
  expect(post.mock.calls[2][1]).toEqual({ sql: 'SELECT 1' });
  expect(editor).toHaveValue('SELECT 2');
});

it('seeks a nearby filtered row by cursor and rejects a target past the short final page', async () => {
  const first = largePage(0);
  const last = largePage(300, 7);
  last.data.next_cursor = null;
  last.data.page_size = 300;
  post
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(last)
    .mockResolvedValueOnce(last);
  render(<ExplorePage />);
  fireEvent.click(screen.getByText('orders'));
  await screen.findByText('row-1');
  const store = useExploreStore.getState;
  const filters = [{ column: 'description', operator: 'contains' as const, value: 'row-' }];
  act(() => store().updateTable(store().activeTableKey, { filters }));
  const grid = await screen.findByTestId('explore-grid');
  await screen.findByText('row-1');
  jump('20');
  const selected = grid.querySelector('[data-row="19"]');
  Object.defineProperty(grid, 'clientHeight', { value: 400 });
  fireEvent.click(selected);
  expect(screen.getByTestId('row-details-panel')).toHaveTextContent('Row 20');
  jump('350');
  expect(await screen.findByRole('alert')).toHaveTextContent('No row at that position');
  expect(screen.getByTestId('row-details-panel')).toHaveTextContent('Row 20');
  expect(grid.scrollTop).toBe(19 * 32);
  expect(grid).toHaveAttribute('data-window-rows', '300');
  jump('305');
  await screen.findByText('row-305');
  expect(post.mock.calls[3][1]).toMatchObject({ filters, cursor: 'next-300' });
  expect(post.mock.calls[3][1]).not.toHaveProperty('offset');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByTestId('row-tables-tab')).toHaveAttribute('aria-selected', 'true');
  expect(grid.scrollTop).toBe(304 * 32);
  expect(grid).toHaveAttribute('data-window-rows', '307');
  expect(screen.getByTestId('preview-next')).toBeDisabled();
});

it.each([null, 'job-reference'])(
  'jumps in the last SQL result while preserving the draft, job and full CSV (%s)',
  async (token) => {
    const first = largePage(0, 1000, true);
    const far = largePage(900_000, 1000, true);
    post
      .mockResolvedValueOnce({
        data: { ...first.data, export_token: 'all-results', page_token: token },
      })
      .mockResolvedValueOnce({ data: { ...far.data, page_token: token } });
    render(<ExplorePage />);
    fireEvent.click(screen.getByTestId('explore-sql-tab'));
    const editor = screen.getByTestId('sql-statement');
    const sql = 'SELECT description FROM demo.orders ORDER BY description';
    fireEvent.change(editor, { target: { value: sql } });
    fireEvent.click(screen.getByTestId('run-query'));
    await screen.findByText('row-1');
    fireEvent.change(editor, { target: { value: 'SELECT draft' } });
    fireEvent.input(screen.getByTestId('sql-go-to-row'), { target: { value: '900001' } });
    fireEvent.click(screen.getByTestId('sql-go'));
    await screen.findByText('row-900001');
    expect(post.mock.calls[1][1]).toEqual({
      sql,
      offset: 900_000,
      ...(token && { page_token: token }),
    });
    expect(screen.getByTestId('sql-range')).toHaveTextContent('900,001–901,000');
    expect(editor).toHaveValue('SELECT draft');
    fireEvent.click(screen.getByTestId('download-results'));
    await waitFor(() =>
      expect(downloadQueryCsv).toHaveBeenCalledWith(
        expect.objectContaining({ export_token: 'all-results', truncated: true }),
        sql,
        mockOrg,
        expect.any(AbortSignal)
      )
    );
  }
);

it('drops row details and cache when a continuation drifts, then starts clean on reload', async () => {
  post
    .mockResolvedValueOnce(largePage(0))
    .mockResolvedValueOnce(largePage(301))
    .mockResolvedValueOnce(response('fresh data'));
  render(<ExplorePage />);
  fireEvent.click(screen.getByText('orders'));
  fireEvent.click(await screen.findByText('row-1'));
  expect(screen.getByTestId('row-details-panel')).toHaveTextContent('Row 1');
  fireEvent.click(screen.getByTestId('preview-next'));
  expect(await screen.findByRole('alert')).toHaveTextContent('results changed');
  expect(screen.queryByTestId('explore-grid')).toBeNull();
  expect(useExploreStore.getState().openTables[0].preview).toBeUndefined();
  expect(screen.getByTestId('row-tables-tab')).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(screen.getByTestId('preview-retry'));
  await screen.findByText('fresh data');
  expect(post.mock.calls[2][1]).toEqual({
    schema: 'demo',
    table: 'orders',
    filters: [],
    sorts: [],
    filter_mode: 'and',
  });
  expect(screen.getByTestId('explore-grid').scrollTop).toBe(0);
});
