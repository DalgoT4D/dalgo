'use client';

import { memo } from 'react';
import { cn } from '@/lib/utils';
import type { OpenTable } from '@/stores/exploreStore';
import { gridHeader, gridHeading } from './gridStyles';
import type { ColumnSizing } from './useColumnWidths';
import type { DisplayColumn } from './gridColumns';

export interface GridControls {
  sizing: ColumnSizing;
  tab: OpenTable;
}

export const GridHeaders = memo(function GridHeaders({
  displayed,
  gutter,
}: {
  displayed: DisplayColumn[];
  gutter: number;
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
        {displayed.map(({ column, key }) => (
          <th
            key={key}
            scope="col"
            title={column.name}
            className={cn(gridHeading, 'relative h-11 px-3')}
          >
            <span className="block truncate">{column.name}</span>
          </th>
        ))}
      </tr>
    </thead>
  );
});
