// components/explore/__tests__/StatisticsPane.test.tsx
import { render, screen } from '@testing-library/react';
import { StatisticsPane } from '../StatisticsPane';
import { mockTableColumnsWithTypes } from './explore-mock-data';

import { TranslatedDataType as Kind } from '@/constants/explore';
import type { TableStructure } from '@/types/explore';
import { schemaJson } from '../CopySchemaButton';

// Mock echarts
jest.mock('echarts/core', () => ({
  use: jest.fn(),
  init: jest.fn(),
}));

jest.mock('echarts/charts', () => ({
  BarChart: {},
  ScatterChart: {},
}));

jest.mock('echarts/components', () => ({
  GridComponent: {},
  TooltipComponent: {},
  LegendComponent: {},
  MarkLineComponent: {},
  MarkPointComponent: {},
}));

jest.mock('echarts/renderers', () => ({
  CanvasRenderer: {},
}));

// Mock chart components to avoid ECharts initialization
jest.mock('../charts/NumberInsights', () => ({
  NumberInsights: () => <div data-testid="number-insights">Number Insights</div>,
}));

jest.mock('../charts/StringInsights', () => ({
  StringInsights: () => <div data-testid="string-insights">String Insights</div>,
}));

jest.mock('../charts/RangeChart', () => ({
  RangeChart: () => <div data-testid="range-chart">Range Chart</div>,
}));

jest.mock('../charts/DateTimeInsights', () => ({
  DateTimeInsights: () => <div data-testid="datetime-insights">DateTime Insights</div>,
}));

// Mock the hooks
jest.mock('@/hooks/api/useWarehouse', () => ({
  useTableColumnTypes: jest.fn(() => ({
    data: [] as unknown[],
    isLoading: false,
  })),
  useTableCount: jest.fn(() => ({
    data: { total_rows: 0 },
    isLoading: false,
  })),
  requestTableMetrics: jest.fn(() => Promise.resolve({ task_id: 'task-123' })),
  useTaskStatus: jest.fn(() => ({
    data: null as unknown,
  })),
}));

// Mock ResizeObserver
global.ResizeObserver = jest.fn().mockImplementation(() => ({
  observe: jest.fn(),
  unobserve: jest.fn(),
  disconnect: jest.fn(),
}));

describe('StatisticsPane Component', () => {
  const defaultProps = {
    schema: 'public',
    table: 'users',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset to default state with rows
    const { useTableCount, useTableColumnTypes } = jest.requireMock('@/hooks/api/useWarehouse');
    useTableColumnTypes.mockReturnValue({
      data: mockTableColumnsWithTypes,
      isLoading: false,
    });
    useTableCount.mockReturnValue({
      data: { total_rows: 100 },
      isLoading: false,
    });
  });

  it('shows empty state when no rows', () => {
    const { useTableCount, useTableColumnTypes } = jest.requireMock('@/hooks/api/useWarehouse');
    useTableColumnTypes.mockReturnValue({
      data: [],
      isLoading: false,
    });
    useTableCount.mockReturnValue({
      data: { total_rows: 0 },
      isLoading: false,
    });

    render(<StatisticsPane {...defaultProps} />);
    expect(screen.getByText(/No data \(0 rows\) available/)).toBeInTheDocument();
  });

  it('renders the table name in header', () => {
    render(<StatisticsPane {...defaultProps} />);
    expect(screen.getByTestId('statistics-table-name')).toHaveTextContent('users');
  });

  it('renders refresh button', () => {
    render(<StatisticsPane {...defaultProps} />);
    expect(screen.getByTestId('refresh-stats-btn')).toBeInTheDocument();
  });

  it('renders sortable column headers', () => {
    render(<StatisticsPane {...defaultProps} />);
    expect(screen.getByTestId('sort-column-name')).toBeInTheDocument();
    expect(screen.getByTestId('sort-column-type')).toBeInTheDocument();
  });
});

describe('StatisticsPane with columns', () => {
  const defaultProps = {
    schema: 'public',
    table: 'users',
  };

  beforeEach(() => {
    jest.clearAllMocks();

    const { useTableColumnTypes, useTableCount } = jest.requireMock('@/hooks/api/useWarehouse');

    useTableColumnTypes.mockReturnValue({
      data: mockTableColumnsWithTypes,
      isLoading: false,
    });

    useTableCount.mockReturnValue({
      data: { total_rows: 100 },
      isLoading: false,
    });
  });

  it('renders rows for each column', () => {
    render(<StatisticsPane {...defaultProps} />);
    expect(screen.getByTestId('stats-row-id')).toBeInTheDocument();
    expect(screen.getByTestId('stats-row-name')).toBeInTheDocument();
    expect(screen.getByTestId('stats-row-is_active')).toBeInTheDocument();
    expect(screen.getByTestId('stats-row-created_at')).toBeInTheDocument();
  });
});

describe('StatisticsPane loading state', () => {
  const defaultProps = {
    schema: 'public',
    table: 'users',
  };

  beforeEach(() => {
    jest.clearAllMocks();

    const { useTableColumnTypes, useTableCount } = jest.requireMock('@/hooks/api/useWarehouse');

    useTableColumnTypes.mockReturnValue({
      data: null,
      isLoading: true,
    });

    useTableCount.mockReturnValue({
      data: { total_rows: 100 },
      isLoading: true,
    });
  });

  it('shows loading state with generating message', () => {
    render(<StatisticsPane {...defaultProps} />);
    // When isLoading is true, the component shows the loading spinner
    expect(screen.getByText('Generating insights')).toBeInTheDocument();
  });
});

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
