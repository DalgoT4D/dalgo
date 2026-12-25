import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { apiGet, apiPost } from '@/lib/api';
import { useExploreStore } from '@/stores/exploreStore';
import { PREVIEW_TTL, resultWindow } from '@/stores/exploreCache';
import type { ExploreResult } from '@/types/explore';
import { Explore } from '../Explore';

const get = jest.mocked(apiGet);
const post = jest.mocked(apiPost);
const store = useExploreStore.getState;
let mockUser = 1;
let mockOrg = 'test-org';
let mockRole = 'admin';
let mockTables = [{ schema: 'demo', name: 'orders', warehouse_scope: 'warehouse-a' }];

jest.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({
      selectedOrgSlug: mockOrg,
      isAuthenticated: true,
      getCurrentOrgUser: () => ({
        user_id: mockUser,
        new_role_slug: mockRole,
        active: true,
        permissions: [{ slug: 'can_view_warehouse_data' }],
      }),
    }),
}));
jest.mock('@/lib/rbac', () => {
  const actual = jest.requireActual('@/lib/rbac');
  return {
    ...actual,
    useRbac: () => ({
      role: 'admin',
      isLoaded: true,
      hasRole: () => true,
      hasPermission: () => true,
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
  ...jest.requireActual('@/hooks/api/useWarehouse'),
  useWarehouseTables: () => ({ data: mockTables, isLoading: false }),
}));
jest.mock('../ProjectTree', () => ({ ProjectTree: (): null => null }));
jest.mock('../PreviewPane', () => ({ PreviewPane: (): null => null }));
jest.mock('../StatisticsPane', () => {
  const { useTableCount } = jest.requireActual('@/hooks/api/useWarehouse');
  return {
    StatisticsPane: ({ schema, table }: { schema: string; table: string }) => {
      const { data } = useTableCount(schema, table);
      return <span>Statistics count {data?.total_rows}</span>;
    },
  };
});

// A deterministic scroll trigger exercises the real pagination, cache, and
// count hooks without simulating DOM measurements in jsdom.
jest.mock('../ResultsGrid', () => ({
  ResultsGrid: ({ result, onMore }: { result: ExploreResult; onMore?: () => void }) => (
    <button type="button" data-testid="more-rows" onClick={onMore} disabled={!onMore}>
      {String(result.rows[0]?.[0] ?? 'loading')}
    </button>
  ),
}));

function batch(length: number, cursor: string | null, label = 'orders data', offset = 0) {
  return {
    data: {
      columns: [
        { name: 'description', data_type: 'text' },
        { name: 'status', data_type: 'text' },
      ],
      rows: Array.from({ length }, () => [label, 'active']),
      offset,
      page_size: 300,
      previous_cursor: offset ? 'previous' : null,
      next_cursor: cursor,
      truncated: false,
    },
  };
}
const open = () => act(() => store().openTable(mockOrg, 'demo', 'orders'));
const close = () => act(() => store().closeTable(store().activeTableKey));

beforeEach(() => {
  store().reset();
  get.mockReset().mockResolvedValue({ total_rows: 750 });
  post.mockReset().mockResolvedValue(batch(300, 'second'));
  mockUser = 1;
  mockOrg = 'test-org';
  mockRole = 'admin';
  mockTables = [{ schema: 'demo', name: 'orders', warehouse_scope: 'warehouse-a' }];
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('reuses rows, cursor, layout and count across three reopens, including Strict Mode', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  post
    .mockResolvedValueOnce(batch(300, 'second'))
    .mockResolvedValueOnce(batch(300, 'third', 'orders data', 300))
    .mockResolvedValueOnce(batch(150, null, 'orders data', 600));
  render(
    <StrictMode>
      <Explore />
    </StrictMode>
  );
  open();
  expect(await screen.findByText('orders data')).toBeInTheDocument();
  expect(post).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(
    '/api/warehouse/table_count/demo/orders',
    expect.objectContaining({ expectedOrg: mockOrg })
  );
  fireEvent.click(screen.getByTestId('more-rows'));
  await screen.findByText('600 rows loaded');
  const { key, viewport } = store().openTables[0];
  viewport.top = 9700;
  viewport.left = 160;
  act(() =>
    store().updateTable(key, { hidden: ['status'], frozen: ['description'], rowNumbers: true })
  );
  const timestamp = screen.getByTestId('preview-fetched').textContent;
  for (let i = 0; i < 3; i++) {
    close();
    clock.mockReturnValue(Date.now() + 35_000);
    open();
    expect(screen.getByTestId('preview-status')).toHaveTextContent('600 rows loaded');
    expect(screen.getByTestId('preview-total')).toHaveTextContent('750 rows total');
    expect(screen.getByTestId('preview-fetched')).toHaveTextContent(timestamp);
    expect(store().openTables[0]).toMatchObject({
      hidden: ['status'],
      frozen: ['description'],
      rowNumbers: true,
      viewport: { top: 9700, left: 160 },
    });
  }
  expect(get).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByTestId('more-rows'));
  await screen.findByText('750 rows loaded');
  expect(post).toHaveBeenCalledTimes(3);
  expect(post.mock.calls[2][1]).toMatchObject({ cursor: 'third' });
  expect(localStorage.getItem('explore-storage')).not.toContain('orders');
  expect(localStorage.getItem('explore-storage')).not.toContain('third');
});

it('does not register global revalidation listeners on each reopened table', async () => {
  render(
    <StrictMode>
      <Explore />
    </StrictMode>
  );
  const added = jest.spyOn(document, 'addEventListener');
  for (let i = 0; i < 4; i++) {
    open();
    await screen.findByText('orders data');
    close();
  }
  expect(added.mock.calls.filter(([event]) => event === 'visibilitychange')).toHaveLength(0);
});

it('refreshes rows and count once after expiry or explicit Refresh, never on a layout change', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  render(<Explore />);
  open();
  await screen.findByText('orders data');
  const key = store().activeTableKey;
  act(() => store().updateTable(key, { order: ['status', 'description'], filters: [], sorts: [] }));
  close();
  clock.mockReturnValue(Date.now() + PREVIEW_TTL - 1);
  open();
  expect(get).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledTimes(1);
  close();
  clock.mockReturnValue(Date.now() + 1);
  open();
  await screen.findByText('orders data');
  expect(get).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenCalledTimes(2);
  post.mockResolvedValueOnce(batch(2, null, 'new rows'));
  get.mockResolvedValueOnce({ total_rows: 2 });
  fireEvent.click(screen.getByTestId('preview-refresh'));
  expect(await screen.findByText('new rows')).toBeInTheDocument();
  expect(screen.getByTestId('preview-total')).toHaveTextContent('2 rows total');
  expect(get).toHaveBeenCalledTimes(3);
  expect(post).toHaveBeenCalledTimes(3);
  expect(post.mock.calls[2][1]).not.toHaveProperty('cursor');
});

it('does not extend the lifetime of an older count when sorting reads fresh rows', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  render(<Explore />);
  open();
  await screen.findByText('orders data');
  post.mockResolvedValueOnce(batch(3, null, 'sorted rows'));
  clock.mockReturnValue(Date.now() + PREVIEW_TTL - 1);
  act(() =>
    store().updateTable(store().activeTableKey, { sorts: [{ column: 'status', direction: 'asc' }] })
  );
  await screen.findByText('sorted rows');
  close();
  clock.mockReturnValue(Date.now() + 1);
  get.mockResolvedValueOnce({ total_rows: 751 });
  open();
  await screen.findByText('751');
  expect(screen.getByText('sorted rows')).toBeVisible();
  expect(post).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenCalledTimes(2);
});

it('reuses the full count for Statistics and for an ordered, filtered query with its own cursor', async () => {
  render(<Explore />);
  open();
  await screen.findByText('orders data');
  fireEvent.mouseDown(screen.getByTestId('statistics-tab'), { button: 0 });
  expect(await screen.findByText('Statistics count 750')).toBeVisible();
  const { key, viewport } = store().openTables[0];
  viewport.top = 300;
  viewport.left = 400;
  const sorts = [
    { column: 'status', direction: 'asc' as const },
    { column: 'description', direction: 'desc' as const },
  ];
  const filters = [{ column: 'status', operator: 'eq' as const, value: 'active' }];
  post.mockResolvedValueOnce(batch(3, null, 'filtered'));
  act(() => store().updateTable(key, { sorts, filters, filterMode: 'or' }));
  await screen.findByText('filtered');
  expect(post.mock.calls[1][1]).toEqual({
    schema: 'demo',
    table: 'orders',
    sorts,
    filters,
    filter_mode: 'or',
  });
  close();
  open();
  expect(screen.getByText('filtered')).toBeVisible();
  expect(store().openTables[0]).toMatchObject({
    sorts,
    filters,
    filterMode: 'or',
    viewport: { left: 400, top: 0 },
  });
  expect(screen.getByTestId('preview-total')).toHaveTextContent('750 rows in table');
  expect(post).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenCalledTimes(1);
});

it.each(['user', 'role', 'organization', 'warehouse', 'table access'])(
  'drops previews on a change of %s',
  async (change) => {
    const page = render(<Explore />);
    open();
    await screen.findByText('orders data');
    close();
    expect(store().closedTables).toHaveLength(1);
    if (change === 'role') mockRole = 'analyst';
    if (change === 'user') mockUser = 2;
    if (change === 'organization') mockOrg = 'second-org';
    if (change === 'warehouse') mockTables = [{ ...mockTables[0], warehouse_scope: 'warehouse-b' }];
    if (change === 'table access') mockTables = [{ ...mockTables[0], name: 'other' }];
    page.rerender(<Explore />);
    expect(store().closedTables).toHaveLength(0);
    expect(store().openTables).toHaveLength(0);
  }
);

it('rejects denied continuations without making their earlier rows reusable', async () => {
  render(<Explore />);
  open();
  await screen.findByText('orders data');
  post.mockRejectedValueOnce(Object.assign(new Error('Not permitted'), { status: 403 }));
  fireEvent.click(screen.getByTestId('more-rows'));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Not permitted'));
  expect(screen.queryByText('orders data')).not.toBeInTheDocument();
  close();
  expect(store().closedTables).toHaveLength(0);
});

it('keeps the SQL draft and other tabs when an unauthorized reference clears closed results', async () => {
  render(<Explore />);
  open();
  await screen.findByText('orders data');
  close();
  act(() => store().openTable(mockOrg, 'demo', 'visits'));
  await screen.findByText('orders data');
  fireEvent.click(screen.getByTestId('explore-sql-tab'));
  const editor = screen.getByTestId('sql-statement');
  fireEvent.change(editor, { target: { value: 'SELECT 1' } });
  post.mockRejectedValueOnce(Object.assign(new Error('Not permitted'), { status: 403 }));
  fireEvent.click(screen.getByTestId('run-query'));
  await screen.findByRole('alert');
  expect(editor).toHaveValue('SELECT 1');
  expect(store().closedTables).toHaveLength(0);
  expect(store().openTables.map((tab) => tab.table)).toEqual(['visits']);
});

it('drops a denied count, clears any preview, and refreshes from scratch on reopen', async () => {
  get.mockRejectedValueOnce(Object.assign(new Error('Permission revoked'), { status: 403 }));
  render(<Explore />);
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent('Permission revoked');
  expect(screen.queryByText('orders data')).not.toBeInTheDocument();
  close();
  expect(store().closedTables).toHaveLength(0);
  open();
  await screen.findByText('orders data');
  expect(get).toHaveBeenCalledTimes(2);
});

it('aborts a pending count and ignores its late response after the tab closes', async () => {
  let resolve!: (data: { total_rows: number }) => void;
  get.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    })
  );
  render(<Explore />);
  open();
  await screen.findByText('orders data');
  const signal = get.mock.calls[0][1].signal;
  fireEvent.click(screen.getByTestId('preview-refresh'));
  await screen.findByText('orders data');
  expect(get).toHaveBeenCalledTimes(1);
  close();
  expect(signal.aborted).toBe(true);
  open();
  await screen.findByText('750');
  await act(async () => resolve({ total_rows: 999 }));
  expect(screen.getByTestId('preview-total')).toHaveTextContent('750 rows total');
  expect(get).toHaveBeenCalledTimes(2);
});

it('discards expired cursor rows, then reloads page one and its total together', async () => {
  render(<Explore />);
  open();
  await screen.findByText('orders data');
  post.mockRejectedValueOnce(Object.assign(new Error('Preview expired'), { status: 409 }));
  fireEvent.click(screen.getByTestId('more-rows'));
  await screen.findByRole('alert');
  expect(store().openTables[0].preview).toBeUndefined();
  expect(screen.queryByText('orders data')).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId('preview-retry'));
  await screen.findByText('orders data');
  expect(post.mock.calls[2][1]).not.toHaveProperty('cursor');
  expect(get).toHaveBeenCalledTimes(2);
});

it('preserves a cache on identical discovery and empties it on leaving Explore', async () => {
  const page = render(<Explore />);
  open();
  await screen.findByText('orders data');
  close();
  mockTables = [{ ...mockTables[0] }];
  page.rerender(<Explore />);
  expect(store().closedTables).toHaveLength(1);
  page.unmount();
  expect(store().closedTables).toHaveLength(0);
});

it('keeps at most the five most recently closed views within the byte budget', () => {
  function remember(table: string, bytes: number) {
    store().openTable(mockOrg, 'demo', table);
    const key = store().activeTableKey;
    store().updateTable(key, {
      preview: { ...resultWindow(batch(1, null).data, Date.now()), bytes },
    });
    store().closeTable(key);
  }
  for (let i = 0; i < 6; i++) remember(String(i), 1000);
  expect(store().closedTables.map((tab) => tab.table)).toEqual(['5', '4', '3', '2', '1']);
  remember('large', 12 * 1024 * 1024);
  remember('small', 4 * 1024 * 1024);
  remember('oversize', 12 * 1024 * 1024 + 1);
  expect(store().closedTables.map((tab) => tab.table)).toEqual(['small', 'large']);
});

function evictBigQueryTable(firstRow: number) {
  Object.assign(mockTables[0], { warehouse_dialect: 'bigquery' });
  const fetchedAt = Date.now() - 60_000;
  const offset = firstRow - (firstRow % 300);
  const data = {
    ...batch(300, 'next', 'old rows', offset).data,
    page_token: 'original-job',
    total_rows: 1_000_000,
  };
  store().openTable(mockOrg, 'demo', 'orders');
  store().updateTable(store().activeTableKey, { preview: resultWindow(data, fetchedAt) });
  store().openTables[0].viewport.firstRow = firstRow;
  store().openTable(mockOrg, 'demo', 'other');
  store().updateTable(store().activeTableKey, {
    preview: { ...resultWindow(data, fetchedAt), bytes: 48 * 1024 * 1024 },
  });
  expect(store().openTables[0].preview).toBeUndefined();
  return fetchedAt;
}

it.each([0, 900_123])(
  'resumes evicted BigQuery rows at %i without rerunning the query',
  async (offset) => {
    const fetchedAt = evictBigQueryTable(offset);
    post.mockResolvedValueOnce({
      data: {
        ...batch(300, 'next', 'restored rows', offset).data,
        page_token: 'same-job',
        total_rows: 1_000_000,
      },
    });
    render(<Explore />);
    open();
    await screen.findByText('restored rows');
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toMatchObject({ offset, page_token: 'original-job' });
    const tab = store().openTables[0];
    expect(tab.preview.fetchedAt).toBe(fetchedAt);
    expect(tab.resumeOffset).toBeUndefined();
    expect(tab.resumeJob).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(localStorage.getItem('explore-storage')).not.toContain('original-job');
  }
);

it('requires explicit refresh when the BigQuery job expires during eviction', async () => {
  evictBigQueryTable(900_123);
  post.mockRejectedValueOnce(Object.assign(new Error('Results expired'), { status: 409 }));
  render(<Explore />);
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent('Results expired');
  expect(post).toHaveBeenCalledTimes(1);
  expect(store().openTables[0].resumeJob).toBeUndefined();
  fireEvent.click(screen.getByTestId('preview-retry'));
  await screen.findByText('orders data');
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[1][1]).not.toHaveProperty('page_token');
  expect(post.mock.calls[1][1]).not.toHaveProperty('offset');
});

it('uses BigQuery job totals and passes the job token only on out-of-window jumps', async () => {
  Object.assign(mockTables[0], { warehouse_dialect: 'bigquery' });
  const bq = (offset: number, total: number, label: string) => ({
    data: {
      ...batch(300, 'next', label, offset).data,
      page_token: 'job-token',
      total_rows: total,
    },
  });
  post
    .mockResolvedValueOnce(bq(0, 1_000_000, 'job rows'))
    .mockResolvedValueOnce(bq(900_000, 1_000_000, 'jumped'))
    .mockResolvedValueOnce(bq(900_300, 1_000_000, 'continued'))
    .mockResolvedValueOnce(bq(0, 18_000, 'matching'));
  render(<Explore />);
  open();
  await screen.findByText('job rows');
  expect(screen.getByTestId('preview-total')).toHaveTextContent('1,000,000 rows total');
  expect(get).not.toHaveBeenCalled();
  fireEvent.input(screen.getByTestId('preview-go-to-row'), { target: { value: '900001' } });
  fireEvent.click(screen.getByTestId('preview-go'));
  await screen.findByText('jumped');
  expect(post.mock.calls[1][1]).toMatchObject({ offset: 900000, page_token: 'job-token' });
  expect(post.mock.calls[1][1]).not.toHaveProperty('cursor');
  fireEvent.click(screen.getByTestId('more-rows'));
  await screen.findByText('600 rows loaded');
  expect(post.mock.calls[2][1]).toMatchObject({ cursor: 'next' });
  expect(post.mock.calls[2][1]).not.toHaveProperty('offset');
  expect(post.mock.calls[2][1]).not.toHaveProperty('page_token');
  act(() =>
    store().updateTable(store().activeTableKey, {
      filters: [{ column: 'status', operator: 'eq', value: 'active' }],
    })
  );
  await screen.findByText('matching');
  expect(screen.getByTestId('preview-total')).toHaveTextContent('18,000 rows matching');
  expect(post.mock.calls[3][1]).not.toHaveProperty('page_token');
  expect(get).not.toHaveBeenCalled();
});
