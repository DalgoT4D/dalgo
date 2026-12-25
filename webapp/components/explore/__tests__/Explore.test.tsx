// components/explore/__tests__/Explore.test.tsx
import { fireEvent, render, screen } from '@testing-library/react';
import { buildTableTree, tableNodeId } from '../tableTree';
import { Explore } from '../Explore';
import { mockWarehouseTables } from './explore-mock-data';

jest.mock('../StatisticsPane', () => ({
  StatisticsPane: () => <div data-testid="statistics-pane">Statistics Pane</div>,
}));

jest.mock('../PreviewPane', () => ({
  PreviewPane: () => <div data-testid="preview-pane">Preview Pane</div>,
}));

jest.mock('../ExploreWorkspace', () => ({
  ExploreWorkspace: () => <div data-testid="explore-workspace">Explore workspace</div>,
}));

// Mock the hooks
const mockMutate = jest.fn();
jest.mock('@/hooks/api/useWarehouse', () => ({
  useWarehouseTables: jest.fn(() => ({
    data: [] as unknown[],
    isLoading: false,
    error: null as unknown,
    mutate: mockMutate,
  })),
  syncWarehouseTables: jest.fn(),
}));

jest.mock('@/hooks/api/useFeatureFlags', () => ({
  useFeatureFlags: jest.fn(() => ({
    isFeatureFlagEnabled: jest.fn((key) => key === 'DATA_STATISTICS'),
  })),
  FeatureFlagKeys: {
    DATA_STATISTICS: 'DATA_STATISTICS',
  },
}));

jest.mock('@/lib/rbac', () => {
  const actual = jest.requireActual('@/lib/rbac');
  return {
    ...actual,
    useRbac: jest.fn(() => ({
      hasPermission: jest.fn(() => true),
      hasAnyPermission: jest.fn(() => true),
      hasAllPermissions: jest.fn(() => true),
      hasRole: jest.fn(() => true),
      role: actual.ROLES.ADMIN,
    })),
  };
});

// Mock the store with a proper implementation that supports selectors
const mockReset = jest.fn();
const mockOpenTable = jest.fn();
const mockSetSidebarWidth = jest.fn();

const mockStoreState = {
  selectedTable: null as unknown,
  activeTableKey: '',
  sidebarWidth: 280,
  openTables: [] as const,
  closedTables: [] as const,
  workspaceRevision: 0,
  openTable: mockOpenTable,
  setSidebarWidth: mockSetSidebarWidth,
  pruneClosed: jest.fn(),
  reset: mockReset,
};

jest.mock('@/stores/exploreStore', () => ({
  SQL_TAB: 'sql',
  useExploreStore: jest.fn((selector?: (state: typeof mockStoreState) => unknown) => {
    if (typeof selector === 'function') {
      return selector(mockStoreState);
    }
    return mockStoreState;
  }),
}));

// Mock ResizeObserver
global.ResizeObserver = jest.fn().mockImplementation(() => ({
  observe: jest.fn(),
  unobserve: jest.fn(),
  disconnect: jest.fn(),
}));

describe('Explore Component', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders the sync button', () => {
    render(<Explore />);
    expect(screen.getByTestId('sync-tables-btn')).toBeInTheDocument();
  });

  it('renders the search input', () => {
    render(<Explore />);
    expect(screen.getByTestId('tree-search-input')).toBeInTheDocument();
  });

  it('shows empty state when no table is selected', () => {
    render(<Explore />);
    expect(screen.getByTestId('explore-workspace')).toBeInTheDocument();
  });

  it('renders the page title', () => {
    render(<Explore />);
    expect(screen.getByTestId('explore-page-title')).toHaveTextContent('Explore');
  });
});

describe('Explore Component with data', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    // Mock with actual data
    const useWarehouseTables = jest.requireMock('@/hooks/api/useWarehouse').useWarehouseTables;
    useWarehouseTables.mockReturnValue({
      data: mockWarehouseTables,
      isLoading: false,
      error: null,
      mutate: mockMutate,
    });
  });

  it('selects the table exactly once per click and never selects folders', () => {
    render(<Explore />);
    const folder = screen.getByTestId('schema-public');
    fireEvent.click(folder);
    expect(screen.queryByTestId('table-users')).not.toBeInTheDocument();
    expect(mockOpenTable).not.toHaveBeenCalled();
    fireEvent.click(folder);
    fireEvent.click(screen.getByTestId('table-users'));
    expect(mockOpenTable).toHaveBeenCalledTimes(1);
    expect(mockOpenTable).toHaveBeenCalledWith('', 'public', 'users');
  });

  it('distinguishes qualified names in Explore and keeps the original Canvas node IDs', () => {
    const tables = [
      { ...mockWarehouseTables[0], schema: 'a-b', name: 'c' },
      { ...mockWarehouseTables[1], schema: 'a', name: 'b-c' },
      { ...mockWarehouseTables[2], schema: 'other', name: 'c' },
    ];
    const ids = buildTableTree(tables, false).map((group) => group.children[0].id);
    expect(new Set(ids).size).toBe(3);
    expect(ids[0]).toBe(tableNodeId('a-b', 'c'));
    const canvas = buildTableTree(tables, true);
    expect(canvas[0].children.map((group) => group.children[0].id)).toEqual(
      tables.map((t) => t.id)
    );
  });
});

describe('Explore Component loading state', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    const useWarehouseTables = jest.requireMock('@/hooks/api/useWarehouse').useWarehouseTables;
    useWarehouseTables.mockReturnValue({
      data: null,
      isLoading: true,
      error: null,
      mutate: mockMutate,
    });
  });

  it('shows loading indicator when tables are loading', () => {
    render(<Explore />);
    expect(screen.getByText(/Fetching latest schemas and tables/)).toBeInTheDocument();
  });
});
