'use client';

import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  Columns3,
  KeyRound,
  Loader2,
  RefreshCw,
  Rows3,
  Search,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useTableCount, useTableStructure } from '@/hooks/api/useWarehouse';
import useResizeObserver from '@/hooks/useResizeObserver';
import { cn } from '@/lib/utils';
import type { TableColumnWithType, TableStructure } from '@/types/explore';
import { ColumnDetails, columnSummary } from './ColumnDetails';
import { MetricJob, useColumnMetrics, type Metrics, type TableSource } from './ColumnMetrics';
import { CopySchemaButton } from './CopySchemaButton';
import { ColumnResizeHandle } from './ColumnResizeHandle';
import { useColumnWidths } from './useColumnWidths';
import { gridTable, gridHeading, gridHeader, gridCell, gridRow, gridFooter } from './gridStyles';

interface StatisticsPaneProps extends TableSource {
  tools?: HTMLElement | null;
  active?: boolean;
}

const headings = [
  { key: 'name', label: 'Column name', min: 144 },
  { key: 'type', label: 'Type', min: 110 },
  { key: 'key', label: 'Key', min: 84 },
  { key: 'nullable', label: 'Nullable', min: 86 },
  { key: 'distinct', label: 'Distinct', min: 90 },
  { key: 'null', label: 'Nulls', min: 70 },
  { key: 'summary', label: 'Summary', min: 180 },
] as const;
type SortField = Exclude<(typeof headings)[number]['key'], 'summary' | 'key'>;

function typeName(column: TableColumnWithType) {
  return column.data_type || '—';
}

function columnKeys(structure: TableStructure, name: string) {
  const keys: string[] = [];
  if (structure.primary_key?.includes(name)) keys.push('Primary');
  if (structure.unique_keys?.some((key) => key.includes(name))) keys.push('Unique');
  if (structure.foreign_keys?.some((key) => key.columns.includes(name))) keys.push('Foreign');
  return keys;
}

function statisticsFields(width: number, widths: ReadonlyMap<string, number>) {
  const fixed = {
    name: Math.max(156, Math.round(width * 0.2)),
    type: Math.max(118, Math.round(width * 0.17)),
    key: 88,
    nullable: 90,
    distinct: 96,
    null: 78,
  };
  const defaults = {
    ...fixed,
    summary: Math.floor(width) - Object.values(fixed).reduce((sum, w) => sum + w, 0),
  };
  return headings.map((field) => ({
    ...field,
    width: widths.get(field.key) ?? Math.max(field.min, defaults[field.key]),
  }));
}

function StatisticsToolbar({
  host,
  search,
  setSearch,
  structure,
}: {
  host?: HTMLElement | null;
  search: string;
  setSearch: (value: string) => void;
  structure?: TableStructure;
}) {
  const toolbar = (
    <>
      <div className="relative min-w-36 max-w-72 flex-1">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute left-2.5 top-2 size-4 text-teal-700"
        />
        <input
          aria-label="Search columns or types"
          placeholder="Search columns or types"
          className="h-8 w-full rounded-md border border-primary/25 bg-white pl-8 pr-7 text-[13px] outline-none placeholder:text-slate-500 focus:border-teal-600 focus:ring-2 focus:ring-primary/15"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setSearch('');
          }}
        />
        {search && (
          <button
            type="button"
            aria-label="Clear column search"
            className="absolute right-2 top-2 text-teal-800"
            onClick={() => setSearch('')}
          >
            <X className="size-4" />
          </button>
        )}
      </div>
      {structure && <CopySchemaButton structure={structure} />}
    </>
  );
  // The legacy single-table view has no shared toolbar.
  return host ? (
    createPortal(toolbar, host)
  ) : (
    <div className="flex h-12 shrink-0 items-center justify-between gap-3 overflow-auto border-b border-primary/15 px-3">
      {toolbar}
    </div>
  );
}

export function StatisticsPane(props: StatisticsPaneProps) {
  return (
    <StatisticsTable key={JSON.stringify([props.org, props.schema, props.table])} {...props} />
  );
}

function StatisticsTable({ tools, active = true, ...source }: StatisticsPaneProps) {
  const { schema, table, org } = source;
  const id = useId();
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<{ field: SortField; ascending: boolean }>();
  const { widths, resize } = useColumnWidths();
  const { ref, width } = useResizeObserver<HTMLDivElement>();
  const viewport = useRef<HTMLDivElement>(null);
  const scroll = useRef({ top: 0, left: 0 });
  useLayoutEffect(() => {
    if (!active || !viewport.current) return;
    viewport.current.scrollTop = scroll.current.top;
    viewport.current.scrollLeft = scroll.current.left;
  }, [active]);
  const { data: structure, error, mutate: reloadStructure } = useTableStructure(schema, table, org);
  const { data: count, error: countError, mutate: reloadCount } = useTableCount(schema, table);
  const rows = count?.total_rows;
  const { results, pending, running, calculate, reset, version, report } = useColumnMetrics(
    error ? undefined : structure,
    rows,
    active
  );
  const term = search.trim().toLowerCase();

  const columns = useMemo(() => {
    const visible = (structure?.columns ?? []).filter(
      (column) =>
        column.name.toLowerCase().includes(term) || typeName(column).toLowerCase().includes(term)
    );
    if (!sort) return visible;
    const direction = sort.ascending ? 1 : -1;
    return visible.sort((a, b) => {
      if (sort.field === 'name') return direction * a.name.localeCompare(b.name);
      if (sort.field === 'type') return direction * typeName(a).localeCompare(typeName(b));
      if (sort.field === 'nullable')
        return direction * (Number(!!a.nullable) - Number(!!b.nullable));
      const key = sort.field === 'distinct' ? 'countDistinct' : 'countNull';
      const first = results.get(a.name)?.[key];
      const second = results.get(b.name)?.[key];
      if (typeof first !== 'number' || typeof second !== 'number') {
        return Number(typeof second === 'number') - Number(typeof first === 'number');
      }
      return direction * (first - second);
    });
  }, [structure, term, sort, results]);

  function cycleSort(field: SortField) {
    // The third click restores the original database order.
    setSort((old) =>
      old?.field !== field
        ? { field, ascending: true }
        : old.ascending
          ? { field, ascending: false }
          : undefined
    );
  }

  function toggle(name: string) {
    setExpanded((old) => {
      const next = new Set(old);
      if (old.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  async function refresh() {
    try {
      await Promise.allSettled([reloadStructure(), reloadCount()]);
    } finally {
      reset();
    }
  }

  const fields = statisticsFields(width, widths);

  // Preserve expanded detail controls (including date pagination). All other
  // hidden rows can be recreated from the tab's existing metadata and results.
  const renderedColumns = active ? columns : columns.filter((column) => expanded.has(column.name));

  return (
    <div className="flex h-full min-w-0 flex-col bg-white" ref={ref}>
      {running.map((name) => (
        <MetricJob
          key={JSON.stringify([name, version])}
          {...source}
          name={name}
          refresh={version > 0}
          report={report}
        />
      ))}
      {active && (
        <StatisticsToolbar
          host={tools}
          search={search}
          setSearch={setSearch}
          structure={error ? undefined : structure}
        />
      )}
      {!active && !renderedColumns.length ? null : error ? (
        <div className="flex flex-1 items-center justify-center gap-3 text-sm" role="alert">
          Couldn’t load the table structure.
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void reloadStructure(undefined, { revalidate: true, throwOnError: false })
            }
          >
            Retry
          </Button>
        </div>
      ) : !structure ? (
        <div
          role="status"
          className="flex flex-1 items-center justify-center gap-2 text-sm text-teal-800"
        >
          <Loader2 className="size-4 animate-spin" /> Loading table structure…
        </div>
      ) : (
        <>
          <div
            ref={viewport}
            className="min-h-0 flex-1 overflow-auto"
            onScroll={({ currentTarget }) => {
              if (active)
                scroll.current = { top: currentTarget.scrollTop, left: currentTarget.scrollLeft };
            }}
          >
            <table
              className={gridTable}
              aria-label={'Statistics for ' + table}
              style={{ width: fields.reduce((sum, field) => sum + field.width, 0), minWidth: 0 }}
            >
              <colgroup>
                {fields.map((field) => (
                  <col key={field.key} style={{ width: field.width }} />
                ))}
              </colgroup>
              <thead className={gridHeader}>
                <tr>
                  {fields.map(({ key, label, min, width }) => {
                    const active = key === sort?.field;
                    const Icon = !active ? ArrowUpDown : sort.ascending ? ArrowUp : ArrowDown;
                    return (
                      <th
                        key={key}
                        scope="col"
                        className={cn(
                          gridHeading,
                          'h-10 px-2.5',
                          key === 'name' ? 'sticky left-0 z-10' : 'relative'
                        )}
                        aria-sort={
                          active ? (sort.ascending ? 'ascending' : 'descending') : undefined
                        }
                      >
                        {key === 'key' || key === 'summary' ? (
                          label
                        ) : (
                          <button
                            type="button"
                            data-testid={'sort-column-' + key}
                            className="flex h-full w-full items-center gap-1 text-left"
                            onClick={() => cycleSort(key)}
                          >
                            {label}
                            <Icon aria-hidden="true" className="size-3.5 shrink-0 text-teal-700" />
                          </button>
                        )}
                        <ColumnResizeHandle
                          label={label}
                          min={min}
                          width={width}
                          onResize={(value) => resize(key, value)}
                        />
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {renderedColumns.map((column, index) => (
                  <StatisticsRow
                    key={column.name}
                    source={source}
                    structure={structure}
                    column={column}
                    rows={rows}
                    width={width}
                    open={expanded.has(column.name)}
                    detailsId={id + '-' + index}
                    toggle={toggle}
                    metrics={results.get(column.name)}
                    pending={pending.has(column.name)}
                    calculate={calculate}
                  />
                ))}
              </tbody>
            </table>
            {!columns.length && (
              <div
                className="flex items-center justify-center gap-3 p-10 text-sm text-slate-600"
                role="status"
              >
                {term ? 'No matching columns' : 'No columns available'}
                {term && (
                  <button
                    type="button"
                    className="text-teal-800 underline"
                    onClick={() => setSearch('')}
                  >
                    Clear search
                  </button>
                )}
              </div>
            )}
          </div>
          <div className={gridFooter}>
            <span
              className="max-w-48 truncate font-semibold"
              data-testid="statistics-table-name"
              title={schema + '.' + table}
            >
              {table}
            </span>
            <span className="flex items-center gap-1.5 border-l border-primary/30 pl-3">
              <Columns3 className="size-3.5" aria-hidden="true" />
              {term ? columns.length + ' of ' : ''}
              {structure.columns.length} {structure.columns.length === 1 ? 'column' : 'columns'}
            </span>
            <span className="flex items-center gap-1.5 border-l border-primary/30 pl-3">
              <Rows3 className="size-3.5" aria-hidden="true" />
              {typeof rows === 'number'
                ? rows.toLocaleString() + (rows === 1 ? ' row total' : ' rows total')
                : countError
                  ? 'Row count unavailable'
                  : 'Counting rows…'}
            </span>
            {structure.primary_key && (
              <span className="flex max-w-64 items-center gap-1.5 border-l border-primary/30 pl-3">
                <KeyRound className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate" title={structure.primary_key.join(', ')}>
                  {structure.primary_key.length
                    ? 'Primary key · ' + structure.primary_key.join(', ')
                    : 'No primary key'}
                </span>
              </span>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-6 px-2 text-xs text-teal-800 hover:bg-primary/10"
              onClick={() => void refresh()}
              data-testid="refresh-stats-btn"
            >
              <RefreshCw className="size-3.5" /> Refresh
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

interface RowProps {
  source: TableSource;
  structure: TableStructure;
  column: TableColumnWithType;
  rows?: number;
  width: number;
  open: boolean;
  detailsId: string;
  toggle: (name: string) => void;
  metrics?: Metrics | null;
  pending: boolean;
  calculate: (name: string) => void;
}

function StatisticsRow({
  source,
  structure,
  column,
  rows,
  width,
  open,
  detailsId,
  toggle,
  metrics,
  pending,
  calculate,
}: RowProps) {
  const { name, translated_type: type, nullable } = column;
  const keys = columnKeys(structure, name);
  const Chevron = open ? ChevronDown : ChevronRight;
  const summary = metrics && columnSummary(type, metrics);
  return (
    <>
      <tr
        data-testid={'stats-row-' + name}
        className={cn(gridRow, 'h-10 cursor-pointer', open && 'bg-explore-hover')}
        onClick={() => {
          if (window.getSelection()?.isCollapsed !== false) toggle(name);
        }}
      >
        <th
          scope="row"
          className={cn(
            gridCell,
            'sticky left-0 z-[1] bg-white px-2 text-left font-medium group-hover:bg-explore-hover',
            open && 'bg-explore-hover'
          )}
        >
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            aria-label={'Details for ' + name}
            className="flex h-10 w-full items-center gap-1.5 text-left"
            title={name}
            onClick={(e) => {
              e.stopPropagation();
              toggle(name);
            }}
          >
            <Chevron className="size-4 shrink-0 text-teal-700" aria-hidden="true" />
            <span className="truncate">{name}</span>
          </button>
        </th>
        <td
          title={typeName(column)}
          className={cn(
            gridCell,
            'whitespace-normal px-2.5 py-1.5 font-mono text-[13px] leading-[18px] text-teal-800 [overflow-wrap:anywhere]'
          )}
        >
          {typeName(column)}
        </td>
        <td className={cn(gridCell, 'px-2 py-1')}>
          <div className="flex flex-wrap gap-1">
            {keys.map((key) => (
              <span
                key={key}
                className="rounded bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-teal-800"
              >
                {key}
              </span>
            ))}
          </div>
        </td>
        <td className={gridCell}>
          {typeof nullable !== 'boolean' ? '—' : nullable ? 'Yes' : 'No'}
        </td>
        <td className={cn(gridCell, 'truncate text-right')}>
          {rows === 0 ? '0' : (metrics?.countDistinct?.toLocaleString() ?? '—')}
        </td>
        <td className={cn(gridCell, 'truncate text-right')}>
          {rows === 0 ? '0' : (metrics?.countNull?.toLocaleString() ?? '—')}
        </td>
        <td className={cn(gridCell, 'truncate text-slate-700')} title={summary ?? undefined}>
          {rows === 0 ? (
            'No rows'
          ) : !type ? (
            'Structure only'
          ) : summary ? (
            summary
          ) : pending ? (
            <span className="text-xs text-teal-700">Calculating…</span>
          ) : (
            <button
              type="button"
              className="text-xs font-medium text-teal-800 hover:underline"
              aria-label={
                (metrics === null ? 'Retry statistics for ' : 'Calculate statistics for ') + name
              }
              title="Calculate this column’s statistics across the full table"
              onClick={(e) => {
                e.stopPropagation();
                calculate(name);
              }}
            >
              {metrics === null ? 'Retry statistics' : 'Calculate statistics'}
            </button>
          )}
        </td>
      </tr>
      {open && (
        <tr id={detailsId} data-testid={'stats-details-' + name}>
          <td
            className="border-b border-primary/20 bg-explore-detail p-0"
            colSpan={headings.length}
          >
            <div className="sticky left-0" style={{ maxWidth: width || undefined }}>
              <ColumnDetails
                source={source}
                structure={structure}
                column={column}
                metrics={metrics}
              />
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
