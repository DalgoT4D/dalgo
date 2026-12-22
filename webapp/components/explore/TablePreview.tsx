'use client';

import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Check, ChevronDown, Loader2, RefreshCw, Rows3, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useTableCount } from '@/hooks/api/useWarehouse';
import { useExploreResults } from '@/hooks/api/useExplore';
import { useExploreStore, type OpenTable } from '@/stores/exploreStore';
import type { ExploreResult, WarehouseTable } from '@/types/explore';
import { useColumnWidths, type ColumnSizing } from './useColumnWidths';
import { gridFooter } from './gridStyles';
import { ResultsGrid } from './ResultsGrid';
import { ResultNavigation } from './ResultNavigation';

interface Props {
  tab: OpenTable;
  active: boolean;
  warehouseDialect?: WarehouseTable['warehouse_dialect'];
}

export function TablePreview({ tab, active, warehouseDialect }: Props) {
  const { key, sorts, filterMode, filters, viewport } = tab;
  const sizing = useColumnWidths(viewport.widths);
  // BigQuery already reports the result size on each job page. PostgreSQL
  // can count concurrently without delaying the first page of rows.
  const needsCount =
    warehouseDialect !== 'bigquery' ||
    (tab.preview && typeof tab.preview.result.total_rows !== 'number');
  const {
    data: count,
    isLoading: counting,
    isValidating,
    error,
    mutate,
  } = useTableCount(needsCount ? tab.schema : null, tab.table);
  const forbidden = error?.status === 403;
  const recount = () => {
    if (needsCount && !isValidating) void mutate?.(undefined, { revalidate: true });
  };
  useLayoutEffect(() => {
    viewport.widths = sizing.widths;
  }, [viewport, sizing.widths]);

  useLayoutEffect(() => {
    if (forbidden) {
      const { clearClosed, updateTable } = useExploreStore.getState();
      clearClosed();
      updateTable(key, { preview: undefined, columns: [] });
    }
  }, [key, forbidden]);

  if (forbidden) {
    return (
      <div role="alert" className="flex items-center gap-3 p-3 text-sm text-destructive">
        {error.message || 'You no longer have access to this table.'}
        <Button size="sm" variant="outline" onClick={recount}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <PreviewBatches
      sizing={sizing}
      total={count?.total_rows}
      counting={counting}
      recount={recount}
      key={JSON.stringify([key, sorts, filterMode, filters])}
      tab={tab}
      active={active}
    />
  );
}

function PreviewBatches({
  tab,
  active,
  sizing,
  total,
  counting,
  recount,
}: Props & {
  sizing: ColumnSizing;
  total?: number;
  counting: boolean;
  recount: () => void;
}) {
  const { key, schema, table, filters, filterMode, sorts, org, viewport } = tab;
  const update = useExploreStore((state) => state.updateTable);
  const request = useMemo(
    () => ({ schema, table, filters, filter_mode: filterMode, sorts }),
    [schema, table, filters, filterMode, sorts]
  );
  const restored = useRef(Boolean(tab.preview));
  const resume = useRef({ resumeOffset: tab.resumeOffset, resumeJob: tab.resumeJob });
  const { result, snapshot, loading, error, run, retry, dismissError, grid, navigation } =
    useExploreResults(org, request, tab.preview);

  useEffect(() => {
    if (restored.current) return undefined;
    // React Strict Mode synchronously tears down its first effect. Defer
    // dispatch until then so one mount produces just one warehouse read.
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void run(request, resume.current);
    });
    return () => {
      cancelled = true;
    };
  }, [request, run]);

  useLayoutEffect(() => {
    if (error?.denied && (tab.preview || tab.columns.length || tab.resumeJob)) {
      update(key, { preview: undefined, columns: [] });
    } else if (snapshot !== tab.preview || (error?.restart && tab.resumeJob)) {
      update(key, { preview: snapshot, columns: result?.columns ?? tab.columns });
    }
  }, [error, key, snapshot, tab.preview, tab.resumeJob, tab.columns, result, update]);

  const next = result?.next_cursor;
  const settled = !loading && !error;
  const matching = typeof result?.total_rows === 'number' && filters.length > 0;
  const count = result?.total_rows ?? total;
  const resultCount = matching || !filters.length ? count : undefined;
  const refresh = () => {
    viewport.top = 0;
    viewport.firstRow = 0;
    recount();
    void run(request);
  };
  const load = () => {
    if (error?.restart || error?.denied || (!result && error?.request.kind === 'jump')) refresh();
    else retry();
  };

  // Preserve the header while a new sort, filter, or refresh is loading.
  // Previous rows must never be presented under a different query.
  const empty = useMemo<ExploreResult>(
    () => ({
      columns: tab.columns,
      rows: [],
      offset: 0,
      page_size: 0,
      previous_cursor: null,
      next_cursor: null,
      truncated: false,
    }),
    [tab.columns]
  );
  return (
    <>
      {(result || (!error && tab.columns.length > 0)) && (
        <ResultsGrid
          result={result ?? empty}
          loading={!result}
          active={active}
          {...grid}
          totalRows={resultCount}
          scrollPosition={viewport}
          controls={{ sizing, tab }}
        />
      )}
      <div className={gridFooter + ' @container'} role="status" data-testid="preview-status">
        {result && (
          <PreviewStats
            count={count}
            counting={counting}
            rows={result.rows.length}
            filtered={!!filters.length}
            matching={matching}
            loading={loading}
            refresh={refresh}
            fetchedAt={snapshot.fetchedAt}
          />
        )}
        {loading && !result && (
          <span className="flex items-center gap-1.5">
            <Loader2 className="size-3.5 animate-spin" />
            Loading rows…
          </span>
        )}
        {result && (
          <div className="ml-auto flex items-center gap-2">
            {loading && <Loader2 className="size-3.5 animate-spin" aria-label="Loading rows" />}
            {settled &&
              (next ? (
                <span className="hidden items-center gap-1 @[750px]:flex">
                  {navigation.manual ? (
                    'Next page for more'
                  ) : (
                    <>
                      <ChevronDown className="size-3.5" aria-hidden="true" /> Scroll for more
                    </>
                  )}
                </span>
              ) : (
                <span className="hidden items-center gap-1 text-teal-700 @[750px]:flex">
                  <Check className="size-3.5" aria-hidden="true" /> End of results
                </span>
              ))}
            <ResultNavigation {...navigation} filtered={!!filters.length} total={resultCount} />
          </div>
        )}
        {error && (
          <div role="alert" className="flex items-center gap-3 text-destructive">
            {error.message}
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs normal-case"
              data-testid="preview-retry"
              onClick={load}
            >
              {error.restart ? 'Reload preview' : 'Retry'}
            </Button>
            {result && (
              <Button
                size="icon"
                variant="ghost"
                className="size-7"
                onClick={dismissError}
                aria-label="Dismiss error"
              >
                <X />
              </Button>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function PreviewStats({
  count,
  counting,
  rows,
  filtered,
  matching,
  loading,
  refresh,
  fetchedAt,
}: {
  count?: number;
  counting: boolean;
  rows: number;
  filtered: boolean;
  matching: boolean;
  loading: boolean;
  refresh: () => void;
  fetchedAt: number;
}) {
  return (
    <>
      <span className="flex items-center gap-1.5 font-semibold tabular-nums">
        <Rows3 className="size-3.5" aria-hidden="true" />
        {rows.toLocaleString()} {rows === 1 ? 'row' : 'rows'} loaded
      </span>
      <span className="border-l border-primary/30 pl-3 tabular-nums" data-testid="preview-total">
        {typeof count === 'number' ? (
          <>
            <strong className="font-semibold">{count.toLocaleString()}</strong>{' '}
            {count === 1 ? 'row' : 'rows'} {matching ? 'matching' : filtered ? 'in table' : 'total'}
          </>
        ) : counting ? (
          'Counting rows…'
        ) : (
          'Total unavailable'
        )}
      </span>
      <span className="flex items-center gap-1.5" data-testid="preview-fetched">
        <span className="hidden @[900px]:inline">
          Fetched {new Date(fetchedAt).toLocaleTimeString()}
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-xs text-teal-800 hover:bg-primary/10"
          data-testid="preview-refresh"
          aria-label="Refresh"
          disabled={loading}
          title={`Refresh rows and total · Fetched ${new Date(fetchedAt).toLocaleTimeString()}`}
          onClick={refresh}
        >
          <RefreshCw className="size-3.5" />
          <span className="hidden @[760px]:inline">Refresh</span>
        </Button>
      </span>
    </>
  );
}
