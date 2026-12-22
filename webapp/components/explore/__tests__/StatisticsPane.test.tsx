import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TranslatedDataType as Kind } from '@/constants/explore';
import type { TableStructure } from '@/types/explore';
import { StatisticsPane } from '../StatisticsPane';
import { schemaJson } from '../CopySchemaButton';
import { columnSummary } from '../ColumnDetails';

jest.mock('@/hooks/useResizeObserver', () => () => ({ width: 920, height: 600 }));
jest.mock('@/constants/explore', () => ({
  ...jest.requireActual('@/constants/explore'),
  POLLING_INITIAL_DELAY: 1,
}));
jest.mock('@/hooks/api/useWarehouse', () => ({
  useTableStructure: jest.fn(),
  useTableCount: jest.fn(),
  requestTableMetrics: jest.fn(),
  useTaskStatus: jest.fn(),
}));

const { useTableStructure, useTableCount, requestTableMetrics, useTaskStatus } = jest.requireMock(
  '@/hooks/api/useWarehouse'
);
const props = { schema: 'sales', table: 'Orders', org: 'local' };
const structure: TableStructure = {
  dialect: 'postgres',
  schema: props.schema,
  table: props.table,
  qualified_name: '"sales"."Orders"',
  columns: [
    {
      name: 'id',
      data_type: 'bigint',
      translated_type: Kind.NUMERIC,
      nullable: false,
      has_default: true,
    },
    { name: 'amount', data_type: 'numeric(14,2)', translated_type: Kind.NUMERIC, nullable: true },
    {
      name: 'sku',
      data_type: 'character varying(20)',
      translated_type: Kind.STRING,
      nullable: false,
    },
    { name: 'visit', data_type: 'timestamp(3) with time zone', translated_type: Kind.DATETIME },
    { name: 'tags', data_type: 'text[]', translated_type: null },
  ],
  primary_key: ['id', 'sku'],
  unique_keys: [['sku', 'amount']],
  foreign_keys: [
    {
      columns: ['sku', 'id'],
      referenced_schema: 'catalog',
      referenced_table: 'items',
      referenced_columns: ['code', 'order_id'],
    },
  ],
  constraints_enforced: true,
};

const reloadStructure = jest.fn();
const reloadCount = jest.fn();
const clipboard = jest.fn();
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function count(total_rows: number) {
  useTableCount.mockReturnValue({ data: { total_rows }, mutate: reloadCount });
}
function renderPane() {
  return render(
    <StrictMode>
      <StatisticsPane {...props} />
    </StrictMode>
  );
}
function search(value: string) {
  fireEvent.change(screen.getByLabelText('Search columns or types'), { target: { value } });
}
beforeEach(() => {
  jest.resetAllMocks();
  useTableStructure.mockReturnValue({ data: structure, mutate: reloadStructure });
  count(1000037);
  useTaskStatus.mockReturnValue({});
  requestTableMetrics.mockImplementation(async ({ column_name }: { column_name: string }) => ({
    task_id: column_name,
  }));
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboard },
  });
});
afterAll(() => {
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
});

test('renders native warehouse types verbatim and in database order, including unsupported fields', () => {
  renderPane();
  expect(screen.getAllByRole('rowheader').map((cell) => cell.textContent)).toEqual([
    'id',
    'amount',
    'sku',
    'visit',
    'tags',
  ]);
  for (const field of structure.columns) {
    expect(
      within(screen.getByTestId('stats-row-' + field.name)).getByText(field.data_type)
    ).toBeVisible();
  }
  expect(screen.queryByText('Numeric')).not.toBeInTheDocument();
  expect(screen.getByTestId('stats-row-tags')).toHaveTextContent('Structure only');
  fireEvent.click(screen.getByLabelText('Details for sku'));
  const details = screen.getByTestId('stats-details-sku');
  expect(details).toHaveTextContent('character varying(20)');
  expect(details).toHaveTextContent('id, sku');
  expect(details).toHaveTextContent('sku, amount');
  expect(details).toHaveTextContent('sku, id → catalog.items (code, order_id)');
  expect(screen.getByLabelText('Details for sku')).toHaveAttribute('aria-expanded', 'true');
  expect(requestTableMetrics).not.toHaveBeenCalled();
});

test('searches the native type and supports returning to database order', () => {
  renderPane();
  const sort = screen.getByTestId('sort-column-name');
  fireEvent.click(sort);
  expect(screen.getAllByRole('rowheader')[0]).toHaveTextContent('amount');
  fireEvent.click(sort);
  expect(screen.getAllByRole('rowheader')[0]).toHaveTextContent('visit');
  fireEvent.click(sort);
  expect(screen.getAllByRole('rowheader')[0]).toHaveTextContent('id');
  search('TIME ZONE');
  expect(screen.getAllByRole('rowheader')).toHaveLength(1);
  expect(screen.getByRole('rowheader')).toHaveTextContent('visit');
  search('missing');
  expect(screen.getByText('No matching columns')).toBeVisible();
  fireEvent.click(screen.getByText('Clear search'));
  expect(screen.getAllByRole('rowheader')).toHaveLength(5);
});

test('copy includes the complete ordered schema regardless of the visible subset, with no extra reads', async () => {
  renderPane();
  fireEvent.click(screen.getByTestId('sort-column-name'));
  search('amount');
  fireEvent.click(screen.getByTestId('copy-schema-json'));
  await screen.findByText('Schema copied');
  expect(clipboard).toHaveBeenCalledTimes(1);
  const parsed = JSON.parse(clipboard.mock.calls[0][0]);
  expect(parsed.columns.map((field: { data_type: string }) => field.data_type)).toEqual(
    structure.columns.map((c) => c.data_type)
  );
  expect(parsed).toMatchObject({
    dialect: 'postgres',
    schema: 'sales',
    qualified_name: structure.qualified_name,
    primary_key: structure.primary_key,
    unique_keys: structure.unique_keys,
    foreign_keys: structure.foreign_keys,
  });
  expect(requestTableMetrics).not.toHaveBeenCalled();
});

test('clipboard serialization recursively allow-lists metadata and omits default expressions, values and statistics', () => {
  const enriched = {
    ...structure,
    columns: [
      {
        name: 'events',
        data_type: 'ARRAY<RECORD>',
        translated_type: null as Kind | null,
        sample: 'sensitive row',
        fields: [
          {
            name: 'code',
            data_type: 'STRING(20)',
            nullable: true,
            has_default: true,
            default_value_expression: 'sensitive default',
          },
        ],
      },
    ],
    foreign_keys: structure.foreign_keys?.map((key) => ({ ...key, notes: 'sensitive comments' })),
    charts: ['sensitive values'],
    rows: [{ id: 'sensitive row' }],
  };
  const text = schemaJson(enriched);
  expect(text).not.toMatch(/translated_type|sensitive|charts|default_value_expression|sample/);
  expect(JSON.parse(text).columns[0].fields).toEqual([
    { name: 'code', data_type: 'STRING(20)', nullable: true, has_default: true },
  ]);
});

test('clipboard refusal gives a selectable schema with no data values', async () => {
  clipboard.mockRejectedValueOnce(new Error('denied'));
  renderPane();
  fireEvent.click(screen.getByTestId('copy-schema-json'));
  const raw = (await screen.findByLabelText('Table schema JSON')) as HTMLTextAreaElement;
  expect(raw.readOnly).toBe(true);
  expect(raw.value).toBe(schemaJson(structure));
  await waitFor(() => expect(raw.selectionEnd).toBe(raw.value.length));
  expect(raw.selectionStart).toBe(0);
});

test('empty tables still have a schema and copy action', () => {
  count(0);
  renderPane();
  expect(screen.getByTestId('stats-row-amount')).toHaveTextContent('No rows');
  expect(screen.getByText('0 rows total')).toBeVisible();
  expect(screen.getByTestId('copy-schema-json')).toBeEnabled();
  expect(requestTableMetrics).not.toHaveBeenCalled();
});

test('a slow or unavailable total does not block structure or force a scan', () => {
  useTableCount.mockReturnValue({ isLoading: true });
  const view = renderPane();
  expect(screen.getByText('Counting rows…')).toBeVisible();
  expect(screen.getByTestId('copy-schema-json')).toBeEnabled();
  useTableCount.mockReturnValue({ error: new Error('timeout') });
  view.rerender(
    <StrictMode>
      <StatisticsPane {...props} />
    </StrictMode>
  );
  expect(screen.getByText('Row count unavailable')).toBeVisible();
  expect(screen.getByTestId('copy-schema-json')).toBeEnabled();
  expect(requestTableMetrics).not.toHaveBeenCalled();
});

test('a structure failure does not expose stale metadata or allow copying it', () => {
  useTableStructure.mockReturnValue({
    data: structure,
    error: new Error('unavailable'),
    mutate: reloadStructure,
  });
  renderPane();
  expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t load');
  expect(screen.queryByTestId('copy-schema-json')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Retry'));
  expect(reloadStructure).toHaveBeenCalledTimes(1);
});

test('small-table statistics limit concurrency and keep jobs mounted through sorting and filtering', async () => {
  count(600);
  renderPane();
  await waitFor(() => expect(requestTableMetrics).toHaveBeenCalledTimes(3));
  search('visit');
  fireEvent.click(screen.getByTestId('sort-column-type'));
  fireEvent.click(screen.getByLabelText('Clear column search'));
  await waitFor(() =>
    expect(useTaskStatus).toHaveBeenCalledWith('sku', expect.objectContaining({ org: 'local' }))
  );
  expect(requestTableMetrics).toHaveBeenCalledTimes(3);
  expect(requestTableMetrics).not.toHaveBeenCalledWith(
    expect.objectContaining({ column_name: 'tags' }),
    expect.anything()
  );
});

test.each(['large', 'wide', 'bigquery'])(
  '%s tables calculate only the requested column and preserve zero values',
  async (mode) => {
    if (mode === 'wide') {
      count(40);
      useTableStructure.mockReturnValue({
        data: {
          ...structure,
          columns: Array.from({ length: 41 }, (_, i) => ({
            ...structure.columns[0],
            name: i ? 'field' + i : 'id',
          })),
        },
      });
    }
    if (mode === 'bigquery') {
      count(40);
      useTableStructure.mockReturnValue({
        data: { ...structure, dialect: 'bigquery', constraints_enforced: false },
      });
    }
    useTaskStatus.mockImplementation((task: string) =>
      task
        ? {
            data: {
              progress: [
                {
                  status: 'completed',
                  results: {
                    count: 40,
                    countNull: 0,
                    countDistinct: 2,
                    minVal: 0,
                    maxVal: 1,
                    mean: 0.5,
                    median: 0,
                    mode: 0,
                    other_modes: [0, 1],
                  },
                },
              ],
            },
          }
        : {}
    );
    renderPane();
    fireEvent.click(screen.getByLabelText('Details for id'));
    fireEvent.click(screen.getByLabelText('Calculate statistics for id'));
    await screen.findByText('0 – 1');
    const details = screen.getByTestId('stats-details-id');
    expect(details).toHaveTextContent('Modes0, 1');
    expect(details).toHaveTextContent('Median0');
    expect(requestTableMetrics).toHaveBeenCalledTimes(1);
    expect(requestTableMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ column_name: 'id' }),
      'local'
    );
  }
);

test('hidden panes finish in-flight jobs without starting new scans or repeating work on return', async () => {
  count(40);
  const view = render(<StatisticsPane {...props} active={false} />);
  expect(requestTableMetrics).not.toHaveBeenCalled();
  view.rerender(<StatisticsPane {...props} active />);
  await waitFor(() => expect(requestTableMetrics).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(useTaskStatus).toHaveBeenCalledWith('sku', expect.anything()));
  useTaskStatus.mockImplementation((task: string | null) =>
    task
      ? {
          data: {
            progress: [
              { status: 'completed', results: { count: 40, countNull: 0, countDistinct: 2 } },
            ],
          },
        }
      : {}
  );
  view.rerender(<StatisticsPane {...props} active={false} />);
  expect(screen.queryByTestId('stats-row-sku')).not.toBeInTheDocument();
  expect(requestTableMetrics).toHaveBeenCalledTimes(3);
  view.rerender(<StatisticsPane {...props} active />);
  await waitFor(() => expect(requestTableMetrics).toHaveBeenCalledTimes(4));
  expect(screen.getByTestId('stats-row-sku')).toHaveTextContent('2');
  expect(
    requestTableMetrics.mock.calls.map(([params]: [{ column_name: string }]) => params.column_name)
  ).toEqual(['id', 'amount', 'sku', 'visit']);
});

test('releases hidden structure rows, keeping details and the previous scroll position', () => {
  const view = render(<StatisticsPane {...props} active />);
  fireEvent.click(screen.getByLabelText('Details for sku'));
  const scroller = () => screen.getByRole('table').parentElement;
  fireEvent.scroll(scroller(), { target: { scrollTop: 124, scrollLeft: 30 } });
  view.rerender(<StatisticsPane {...props} active={false} />);
  expect(screen.queryByTestId('stats-row-id')).not.toBeInTheDocument();
  expect(screen.getByTestId('stats-details-sku')).toBeInTheDocument();
  fireEvent.scroll(scroller(), { target: { scrollTop: 0, scrollLeft: 0 } });
  view.rerender(<StatisticsPane {...props} active />);
  expect(scroller().scrollTop).toBe(124);
  expect(scroller().scrollLeft).toBe(30);
  expect(screen.getByLabelText('Details for sku')).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getAllByRole('rowheader')).toHaveLength(structure.columns.length);
  expect(requestTableMetrics).not.toHaveBeenCalled();
});

test('a failed job can be retried without reloading the schema or running unrelated jobs', async () => {
  requestTableMetrics.mockRejectedValueOnce(new Error('cannot start'));
  renderPane();
  fireEvent.click(screen.getByLabelText('Calculate statistics for sku'));
  fireEvent.click(await screen.findByLabelText('Retry statistics for sku'));
  await waitFor(() => expect(requestTableMetrics).toHaveBeenCalledTimes(2));
  expect(reloadStructure).not.toHaveBeenCalled();
});

test('refresh revalidates the structure and total', async () => {
  renderPane();
  fireEvent.click(screen.getByTestId('refresh-stats-btn'));
  await waitFor(() => expect(reloadStructure).toHaveBeenCalledTimes(1));
  expect(reloadCount).toHaveBeenCalledTimes(1);
});

test('summaries distinguish nulls, zeros, and a genuinely empty table', () => {
  const stats = { count: 3, countTrue: 0, countFalse: 2, countNull: 1, countDistinct: 1 };
  expect(columnSummary(Kind.BOOLEAN, stats)).toBe('0 true · 2 false');
  expect(columnSummary(Kind.BOOLEAN, { ...stats, countNull: 3 })).toBe('All values are null');
  expect(columnSummary(Kind.BOOLEAN, { ...stats, count: 0, countNull: 0 })).toBe('No rows');
});
