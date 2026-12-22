'use client';

import { memo } from 'react';
import { horizontalListSortingStrategy, SortableContext, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ArrowDown, ArrowUp, ArrowUpDown, GripVertical, Pin } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useExploreStore, type OpenTable } from '@/stores/exploreStore';
import { gridHeader, gridHeading, frozenBoundary } from './gridStyles';
import { ColumnResizeHandle } from './ColumnResizeHandle';
import type { ColumnSizing } from './useColumnWidths';
import { ColumnMenu, MAX_RULES } from './ColumnFilter';
import { cycleSort, type DisplayColumn } from './gridColumns';

export interface GridControls {
  sizing: ColumnSizing;
  tab: OpenTable;
}

function PreviewHeader({
  item,
  controls,
  lastVisible,
}: {
  item: DisplayColumn;
  controls: GridControls;
  lastVisible: boolean;
}) {
  const { column, width, left } = item;
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: column.name });
  const { tab, sizing } = controls;
  const update = useExploreStore((state) => state.updateTable);
  const priority = tab.sorts.findIndex((rule) => rule.column === column.name);
  const direction = tab.sorts[priority]?.direction;
  const limit = priority === -1 && tab.sorts.length >= MAX_RULES;
  const Icon = direction === 'asc' ? ArrowUp : direction === 'desc' ? ArrowDown : ArrowUpDown;
  const hint = limit
    ? 'Remove a sort first'
    : direction === 'desc'
      ? 'Clear sort'
      : direction === 'asc'
        ? 'Sort descending'
        : tab.sorts.length
          ? 'Add ascending sort'
          : 'Sort ascending';
  return (
    <th
      ref={setNodeRef}
      scope="col"
      data-testid={`column-${column.name}`}
      className={cn(
        gridHeading,
        'relative z-0 pl-1 pr-2 py-0 text-left',
        left !== undefined && 'sticky z-20 bg-teal-100',
        item.boundary && frozenBoundary,
        isDragging && 'z-30 bg-teal-50 shadow-md'
      )}
      data-frozen={left !== undefined || undefined}
      data-freeze-edge={item.boundary || undefined}
      aria-sort={priority === 0 ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      style={{ left, transform: CSS.Translate.toString(transform), transition }}
    >
      <div className="flex h-11 items-center gap-0.5">
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={`Move ${column.name}`}
          title="Drag to reorder, or press Space and use the arrow keys"
          data-testid={`move-${column.name}`}
          className="flex h-8 w-4 shrink-0 cursor-grab touch-none items-center justify-center rounded text-teal-700/75 hover:text-teal-700 focus-visible:ring-2 active:cursor-grabbing"
        >
          <GripVertical className="size-4" />
        </button>
        <button
          type="button"
          data-testid={`sort-${column.name}`}
          disabled={limit}
          aria-label={`Sort by ${column.name}${direction ? `, priority ${priority + 1}, ${direction === 'asc' ? 'ascending' : 'descending'}` : ''}`}
          title={`${column.name} · ${column.data_type} · ${hint}`}
          className={cn(
            'flex h-10 min-w-0 flex-1 cursor-pointer items-center justify-between gap-1 rounded px-1 text-left hover:bg-primary/10 focus-visible:ring-2 disabled:opacity-60',
            direction && 'text-teal-800'
          )}
          onClick={() => update(tab.key, { sorts: cycleSort(tab.sorts, column.name) })}
        >
          <span className="min-w-0">
            <span className="block truncate font-semibold">{column.name}</span>
            <span className="flex items-center gap-1 text-[11px] font-normal text-teal-700">
              {left !== undefined && <Pin className="size-2.5 shrink-0" />}
              <span className="truncate">{column.data_type}</span>
            </span>
          </span>
          <span className="flex shrink-0 items-center text-[11px] font-semibold tabular-nums text-teal-800">
            <Icon className={cn('size-3.5', !direction && 'text-teal-700/65')} />
            {priority >= 0 && tab.sorts.length > 1 && (
              <span data-testid={`sort-priority-${column.name}`}>{priority + 1}</span>
            )}
          </span>
        </button>
        <ColumnMenu column={column} tab={tab} lastVisible={lastVisible} />
      </div>
      <ColumnResizeHandle
        label={column.name}
        width={width}
        min={120}
        onResize={(value) => sizing.resize(column.name, value)}
      />
    </th>
  );
}

// Vertical scrolling only changes the body. Keep the sortable headers and
// their menus stable while the visible slice of rows changes.
export const GridHeaders = memo(function GridHeaders({
  displayed,
  gutter,
  controls,
  resize,
}: {
  displayed: DisplayColumn[];
  gutter: number;
  controls?: GridControls;
  resize: ColumnSizing['resize'];
}) {
  return (
    <thead className={gridHeader} data-testid="explore-grid-header">
      <tr aria-rowindex={1}>
        {!!gutter && (
          <th
            scope="col"
            data-testid="row-number-header"
            className={cn(
              gridHeading,
              'sticky left-0 z-30 bg-teal-100 px-1.5 text-right text-xs text-teal-700'
            )}
          >
            #
          </th>
        )}
        {controls ? (
          <SortableContext
            items={displayed.map(({ column }) => column.name)}
            strategy={horizontalListSortingStrategy}
          >
            {displayed.map((item) => (
              <PreviewHeader
                key={item.key}
                item={item}
                controls={controls}
                lastVisible={displayed.length === 1}
              />
            ))}
          </SortableContext>
        ) : (
          displayed.map(({ column, key, width }) => (
            <th
              key={key}
              scope="col"
              title={column.name}
              className={cn(gridHeading, 'relative h-11 px-3')}
            >
              <span className="block truncate">{column.name}</span>
              <ColumnResizeHandle
                label={column.name}
                width={width}
                onResize={(value) => resize(key, value)}
              />
            </th>
          ))
        )}
      </tr>
    </thead>
  );
});
