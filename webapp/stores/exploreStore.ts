// stores/exploreStore.ts
'use client';

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { ExploreTab } from '@/constants/explore';
import type { ExploreFilter, ExploreSort, TableColumn } from '@/types/explore';
import {
  ExploreCountCache,
  freshPreviews,
  rememberPreview,
  type PreviewSnapshot,
} from './exploreCache';

export const SQL_TAB = 'sql';
const OPEN_PREVIEW_BUDGET = 48 * 1024 * 1024;

interface SelectedTable {
  schema: string;
  table: string;
}

export interface OpenTable extends SelectedTable {
  key: string;
  org: string;
  pane: ExploreTab;
  sorts: ExploreSort[];
  filterMode: 'and' | 'or';
  filters: ExploreFilter[];
  order: string[];
  hidden: string[];
  frozen: string[];
  rowNumbers: boolean;
  columns: TableColumn[];
  preview?: PreviewSnapshot;
  countScope: ExploreCountCache;
  lastUsed: number;
  resumeOffset?: number;
  resumeJob?: { token: string; fetchedAt: number };
  // Mutable viewport values keep pointer and scroll events local to the grid.
  viewport: { left: number; top: number; firstRow?: number; widths: ReadonlyMap<string, number> };
}

type TableSettings = Omit<
  OpenTable,
  | 'key'
  | 'org'
  | 'schema'
  | 'table'
  | 'countScope'
  | 'viewport'
  | 'lastUsed'
  | 'resumeOffset'
  | 'resumeJob'
>;

// Do not let hidden tabs retain an arbitrary number of wide pages. An evicted
// view keeps its layout and can resume at the same absolute row on activation.
function trimPreviews(tables: OpenTable[], active: string) {
  let bytes = tables.reduce((sum, tab) => sum + (tab.preview?.bytes ?? 0), 0);
  if (bytes <= OPEN_PREVIEW_BUDGET) return tables;
  const oldest = tables
    .filter((tab) => tab.key !== active && tab.preview)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  const evict = new Set<string>();
  for (const tab of oldest) {
    if (bytes <= OPEN_PREVIEW_BUDGET) break;
    bytes -= tab.preview.bytes;
    evict.add(tab.key);
  }
  return tables.map((tab) =>
    evict.has(tab.key)
      ? {
          ...tab,
          preview: undefined,
          resumeOffset: tab.viewport.firstRow ?? tab.preview.result.offset,
          // Keep the signed BigQuery snapshot reference without retaining rows.
          // Reissuing unordered SQL here could change row order and incur a scan.
          resumeJob: tab.preview.result.page_token
            ? { token: tab.preview.result.page_token, fetchedAt: tab.preview.fetchedAt }
            : undefined,
          viewport: { ...tab.viewport, top: 0 },
        }
      : tab
  );
}

function updateView(tab: OpenTable, patch: Partial<TableSettings>): OpenTable {
  const next = { ...tab, ...patch };
  if ('preview' in patch) {
    next.resumeOffset = undefined;
    next.resumeJob = undefined;
  }
  // Re-applying an identical filter/sort list is a no-op for the query.
  if (patch.sorts && JSON.stringify(patch.sorts) === JSON.stringify(tab.sorts))
    next.sorts = tab.sorts;
  if (patch.filters && JSON.stringify(patch.filters) === JSON.stringify(tab.filters))
    next.filters = tab.filters;
  if (
    next.sorts !== tab.sorts ||
    next.filters !== tab.filters ||
    next.filterMode !== tab.filterMode
  ) {
    // A different query cannot continue a previous cursor. Keep horizontal
    // context and layout while returning to the first matching row.
    next.preview = undefined;
    next.resumeOffset = undefined;
    next.resumeJob = undefined;
    next.viewport = { ...tab.viewport, top: 0, firstRow: 0 };
  }
  return next;
}

interface ExploreState {
  openTables: OpenTable[];
  closedTables: OpenTable[];
  pruneClosed: () => void;
  clearClosed: () => void;
  workspaceRevision: number;
  activeTableKey: string;
  openTable: (org: string, schema: string, table: string) => void;
  focusTab: (key: string) => void;
  closeTable: (key: string) => void;
  updateTable: (key: string, patch: Partial<TableSettings>) => void;

  // Selected table
  selectedTable: SelectedTable | null;
  setSelectedTable: (table: SelectedTable | null) => void;

  // Active tab
  activeTab: ExploreTab;
  setActiveTab: (tab: ExploreTab) => void;

  // Sidebar width (for persistence)
  sidebarWidth: number;
  setSidebarWidth: (width: number) => void;

  // Reset state
  reset: () => void;
}

const initialState = {
  openTables: [] as OpenTable[],
  closedTables: [] as OpenTable[],
  workspaceRevision: 0,
  activeTableKey: '',
  selectedTable: null as SelectedTable | null,
  activeTab: ExploreTab.PREVIEW as ExploreTab,
  sidebarWidth: 280,
};

export const useExploreStore = create<ExploreState>()(
  persist(
    (set) => ({
      ...initialState,

      openTable: (org, schema, table) =>
        set(({ openTables, closedTables }) => {
          const key = JSON.stringify([org, schema, table]);
          const now = Date.now();
          const tables = openTables
            .filter((item) => item.org === org)
            .map((item) => (item.key === key ? { ...item, lastUsed: now } : item));
          const recent = freshPreviews(closedTables, org, now);
          if (!tables.some((item) => item.key === key)) {
            const restored = recent.find((item) => item.key === key);
            tables.push(
              restored
                ? {
                    ...restored,
                    lastUsed: now,
                    pane: ExploreTab.PREVIEW,
                    // Sorting refreshes rows independently of the table total.
                    countScope:
                      restored.countScope.expiresAt > now
                        ? restored.countScope
                        : new ExploreCountCache(org),
                  }
                : {
                    key,
                    lastUsed: now,
                    org,
                    schema,
                    table,
                    pane: ExploreTab.PREVIEW,
                    sorts: [],
                    filterMode: 'and',
                    filters: [],
                    order: [],
                    hidden: [],
                    frozen: [],
                    columns: [],
                    rowNumbers: false,
                    countScope: new ExploreCountCache(org),
                    viewport: { top: 0, left: 0, widths: new Map() },
                  }
            );
          }
          return {
            openTables: trimPreviews(tables, key),
            closedTables: recent.filter((item) => item.key !== key),
            activeTableKey: key,
            selectedTable: { schema, table },
          };
        }),

      focusTab: (key) =>
        set(({ openTables, selectedTable }) => {
          const match = openTables.find((item) => item.key === key);
          return {
            activeTableKey: key,
            openTables: trimPreviews(
              openTables.map((tab) => (tab.key === key ? { ...tab, lastUsed: Date.now() } : tab)),
              key
            ),
            selectedTable: match ? { schema: match.schema, table: match.table } : selectedTable,
          };
        }),

      closeTable: (key) =>
        set(({ openTables, closedTables, activeTableKey, selectedTable }) => {
          const index = openTables.findIndex((item) => item.key === key);
          if (index < 0) return {};
          const closing = openTables[index];
          const recent = rememberPreview(closedTables, closing, Date.now());
          closing.countScope.controller.abort();
          const remaining = openTables.filter((item) => item.key !== key);
          const neighbor = remaining[index] ?? remaining[index - 1];
          const contextClosed =
            openTables[index].schema === selectedTable?.schema &&
            openTables[index].table === selectedTable.table;
          return {
            openTables: remaining,
            closedTables: recent,
            activeTableKey: key === activeTableKey ? (neighbor?.key ?? '') : activeTableKey,
            selectedTable: contextClosed
              ? neighbor
                ? { schema: neighbor.schema, table: neighbor.table }
                : null
              : selectedTable,
          };
        }),

      updateTable: (key, patch) =>
        set(({ openTables, activeTableKey }) => ({
          openTables: trimPreviews(
            openTables.map((item) => (item.key === key ? updateView(item, patch) : item)),
            activeTableKey
          ),
        })),

      pruneClosed: () =>
        set(({ closedTables }) => ({
          closedTables: freshPreviews(closedTables, closedTables[0]?.org, Date.now()),
        })),

      clearClosed: () => set({ closedTables: [] }),

      setSelectedTable: (table) => set({ selectedTable: table }),

      setActiveTab: (tab) => set({ activeTab: tab }),

      setSidebarWidth: (width) => set({ sidebarWidth: width }),

      reset: () =>
        set(({ openTables, sidebarWidth, workspaceRevision }) => {
          for (const table of openTables) table.countScope.controller.abort();
          return { ...initialState, sidebarWidth, workspaceRevision: workspaceRevision + 1 };
        }),
    }),
    {
      name: 'explore-storage',
      partialize: (state) => ({
        sidebarWidth: state.sidebarWidth,
      }),
    }
  )
);
