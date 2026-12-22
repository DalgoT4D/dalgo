'use client';

import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type UIEvent,
  type WheelEvent,
} from 'react';
import { cn } from '@/lib/utils';
import type { ExploreResult } from '@/types/explore';
import type { PageBoundary } from '@/stores/exploreCache';
import type { ScrollTarget } from '@/hooks/api/useExplore';
import { gridTable, frozenBoundary, gridCell, gridRow } from './gridStyles';
import { GridHeaders, type GridControls } from './GridHeaders';
import { useColumnWidths } from './useColumnWidths';
import { gridColumns } from './gridColumns';

const ROW_HEIGHT = 32;
const HEADER_HEIGHT = 44;
const OVERSCAN = 10;
const PREFETCH_ROWS = 45;
const ROW_NUMBER_WIDTH = 44;

interface Props {
  result: ExploreResult;
  active: boolean;
  controls?: GridControls;
  onMore?: () => void;
  onPrevious?: () => void;
  pages: PageBoundary[];
  onPageChange: (offset: number) => void;
  onVisibleRows: (first: number, end: number) => void;
  scrollTarget?: ScrollTarget;
  totalRows?: number;
  scrollPosition?: { top: number; left: number; firstRow?: number };
  rowNumbers?: boolean;
  loading?: boolean;
}

// Keep large JSON values serialized only while their cell is mounted. A scroll
// event re-renders the virtual slice even if most of its rows are unchanged.
const JsonCell = memo(function JsonCell({ value }: { value: object }) {
  const text = JSON.stringify(value);
  return <span title={text}>{text}</span>;
});

function GridSpacer({ count, span }: { count: number; span: number }) {
  if (count <= 0) return null;
  return (
    <tr aria-hidden="true" style={{ height: count * ROW_HEIGHT }}>
      <td colSpan={span} className="p-0" />
    </tr>
  );
}

function useGridViewport({
  result: { rows, offset },
  active,
  scrollPosition,
  scrollTarget,
  loading,
  pages,
  onPageChange,
  onVisibleRows,
  onMore,
  onPrevious,
}: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [height, setHeight] = useState(0);
  const sqlPosition = useRef({ top: 0, left: 0, firstRow: 0 });
  const viewport = scrollPosition ?? sqlPosition.current;
  const [scroll, setScroll] = useState({ top: viewport.top, offset, target: scrollTarget });
  // Only retained rows participate in layout. Rebase the virtual slice before
  // paint so trimming or prepending cannot move a visible cell or its focus.
  const jumping = scrollTarget && scrollTarget !== scroll.target;
  const top = loading
    ? 0
    : Math.max(
        0,
        jumping
          ? (scrollTarget.offset - offset) * ROW_HEIGHT
          : scroll.top + (scroll.offset - offset) * ROW_HEIGHT
      );
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node || (offset === scroll.offset && scrollTarget === scroll.target)) return;
    if (active) node.scrollTop = top;
    viewport.top = active ? node.scrollTop : top;
    viewport.firstRow = offset + Math.floor(viewport.top / ROW_HEIGHT);
    setScroll({ top: viewport.top, offset, target: scrollTarget });
  }, [active, offset, scroll.offset, scroll.target, scrollTarget, top, viewport]);

  useLayoutEffect(() => {
    const node = scroller.current;
    if (!active || !node) return undefined;
    node.scrollTop = viewport.top;
    node.scrollLeft = viewport.left;
    const measure = () => {
      setHeight(node.clientHeight);
      setAvailable(node.clientWidth);
      const y = node.scrollTop;
      viewport.top = y;
      setScroll((old) => (old.top === y ? old : { ...old, top: y }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [active, viewport, loading]);

  const atEnd = height > 0 && top + height >= rows.length * ROW_HEIGHT + HEADER_HEIGHT - 1;
  const page = atEnd
    ? pages[pages.length - 1]
    : pages.findLast((item) => item.offset <= offset + Math.floor(top / ROW_HEIGHT));
  const reportVisible = useCallback(
    (y: number, clientHeight: number) => {
      if (!active || !rows.length || clientHeight <= HEADER_HEIGHT) return;
      const start = Math.max(0, y);
      const first = Math.floor(start / ROW_HEIGHT);
      const end = Math.min(
        rows.length,
        Math.ceil((start + clientHeight - HEADER_HEIGHT) / ROW_HEIGHT)
      );
      if (end > first) onVisibleRows(offset + first, offset + end);
    },
    [active, offset, rows.length, onVisibleRows]
  );
  useLayoutEffect(() => {
    reportVisible(top, height || scroller.current?.clientHeight || 0);
  }, [height, reportVisible, top]);
  useLayoutEffect(() => {
    if (active && page) onPageChange(page.offset);
  }, [active, onPageChange, page]);

  // A short initial page may not have a scrollbar. Otherwise only a user
  // moving toward an edge can load more; restoring an old position cannot.
  useLayoutEffect(() => {
    if (active && offset === 0 && rows.length && height >= rows.length * ROW_HEIGHT + HEADER_HEIGHT)
      onMore?.();
  }, [active, height, offset, onMore, rows.length]);

  // An outgoing deep scroll must not leave a tall spacer in an empty grid
  // while Refresh is fetching page one. That would prefetch page two at once.
  const first = Math.min(rows.length, Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN));
  const last = Math.min(rows.length, Math.ceil((top + height) / ROW_HEIGHT) + OVERSCAN);
  function onWheel(event: WheelEvent<HTMLDivElement>) {
    // A direct jump can land on the very top of a noninitial window.
    // In that position wheeling up produces no native scroll event.
    if (active && event.deltaY < 0 && event.currentTarget.scrollTop === 0) onPrevious?.();
  }
  function onScroll(event: UIEvent<HTMLDivElement>) {
    if (!active) return;
    const { scrollTop, scrollLeft, clientHeight } = event.currentTarget;
    const delta = scrollTop - viewport.top;
    // Update synchronously in case a pending response resolves before React paints.
    reportVisible(scrollTop, clientHeight);
    viewport.top = scrollTop;
    viewport.left = scrollLeft;
    viewport.firstRow = offset + Math.floor(Math.max(0, scrollTop) / ROW_HEIGHT);
    if (Math.abs(delta) < 0.5) return;
    setScroll((old) => ({ ...old, top: scrollTop }));
    if (delta < 0 && scrollTop < PREFETCH_ROWS * ROW_HEIGHT) onPrevious?.();
    else if (delta > 0 && scrollTop + clientHeight >= (rows.length - PREFETCH_ROWS) * ROW_HEIGHT)
      onMore?.();
  }

  return { scroller, available, first, last, onWheel, onScroll };
}

export function ResultsGrid(props: Props) {
  const {
    result: { columns, rows, offset, next_cursor, total_rows },
    controls,
    active,
    scrollTarget,
    totalRows = total_rows,
    rowNumbers = false,
    loading = false,
  } = props;
  const sqlSizing = useColumnWidths();
  const { widths } = controls?.sizing ?? sqlSizing;
  const tab = controls?.tab;
  const gutter =
    (tab?.rowNumbers ?? rowNumbers)
      ? Math.max(ROW_NUMBER_WIDTH, String(offset + rows.length).length * 8 + 16)
      : 0;
  const { scroller, available, first, last, onWheel, onScroll } = useGridViewport(props);
  const order = tab?.order;
  const hidden = tab?.hidden;
  const frozen = tab?.frozen;
  const displayed = useMemo(
    () =>
      gridColumns(
        columns,
        order && hidden && frozen ? { order, hidden, frozen } : undefined,
        widths,
        available,
        gutter
      ),
    [columns, order, hidden, frozen, widths, available, gutter]
  );
  if (!active) return null;

  const colSpan = displayed.length + Number(!!gutter);
  return (
    <div
      ref={scroller}
      data-ph-mask
      className="ph-no-capture sentry-block relative isolate min-h-0 flex-1 overflow-auto overscroll-contain"
      tabIndex={0}
      role="region"
      aria-label="Results"
      data-testid="explore-grid"
      data-window-offset={offset}
      data-window-rows={rows.length}
      style={{ overflowAnchor: 'none' }}
      onWheel={onWheel}
      onScroll={onScroll}
    >
      <table
        className={gridTable}
        aria-label={tab ? 'Table preview' : 'SQL results'}
        aria-rowcount={
          typeof totalRows === 'number'
            ? totalRows + 1
            : next_cursor
              ? -1
              : offset + rows.length + 1
        }
        style={{ minWidth: 0, width: displayed.reduce((sum, item) => sum + item.width, gutter) }}
      >
        <colgroup>
          {!!gutter && <col style={{ width: gutter }} />}
          {displayed.map(({ index, width }) => (
            <col key={index} style={{ width }} />
          ))}
        </colgroup>
        <GridHeaders displayed={displayed} gutter={gutter} />
        <tbody>
          <GridSpacer count={first} span={colSpan} />
          {rows.slice(first, last).map((row, indexInSlice) => {
            const ri = first + indexInSlice;
            const absolute = offset + ri;
            const target = scrollTarget?.highlight && scrollTarget.offset === absolute;
            return (
              <tr
                key={absolute}
                aria-rowindex={absolute + 2}
                style={{ height: ROW_HEIGHT }}
                className={gridRow}
                data-testid="explore-row"
              >
                {!!gutter && (
                  <th
                    scope="row"
                    className={cn(
                      gridCell,
                      'sticky left-0 z-[3] bg-teal-50 px-1.5 text-right text-xs font-normal text-teal-700 group-hover:bg-teal-100'
                    )}
                  >
                    {absolute + 1}
                  </th>
                )}
                {displayed.map(({ index, left, boundary: edge }) => {
                  const value = row[index];
                  const structured = value !== null && typeof value === 'object';
                  const text = structured ? undefined : String(value ?? 'NULL');
                  return (
                    <td
                      key={index}
                      title={text}
                      data-row={absolute}
                      data-col={index}
                      data-frozen={left !== undefined || undefined}
                      style={{ left }}
                      className={cn(
                        gridCell,
                        'truncate py-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-700',
                        left !== undefined && 'sticky z-[2] bg-white group-hover:bg-teal-50',
                        edge && frozenBoundary,
                        target && 'bg-emerald-50',
                        (value === null || value === undefined) && 'italic text-teal-700/75'
                      )}
                    >
                      {structured ? <JsonCell value={value} /> : text}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          <GridSpacer count={rows.length - last} span={colSpan} />
        </tbody>
      </table>
      {!rows.length && !loading && (
        <div
          className="sticky left-0 w-full py-10 text-center text-sm text-muted-foreground"
          role="status"
        >
          {tab ? 'No matching rows' : 'Query returned zero rows'}
        </div>
      )}
    </div>
  );
}
