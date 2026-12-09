'use client';

import { TriangleAlert } from 'lucide-react';
import type { ColumnChange } from '@/types/row-access';

function effect(change: ColumnChange): string {
  if (change.still_filtered_by.length === 0) return 'Members now see all rows of this table.';
  return `Members are now filtered only by ${change.still_filtered_by.join(', ')} on this table.`;
}

// Saved filtered tables that lost a scope column since the list was saved
export function ColumnChangeWarning({ changes }: { changes: ColumnChange[] }) {
  return (
    <div
      className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm"
      data-testid="row-access-column-changes"
    >
      <div className="flex items-center gap-2 font-medium text-amber-900">
        <TriangleAlert className="h-4 w-4" />
        Some tables no longer have a column your access list uses
      </div>
      <ul className="mt-2 space-y-2 pl-6 text-amber-900">
        {changes.map((change) => (
          <li key={change.table} data-testid={`row-access-column-change-${change.table}`}>
            <span className="font-medium">{change.missing.join(', ')}</span> is missing from{' '}
            <span className="font-mono">{change.table}</span>. {effect(change)}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-amber-800">
        Rename the column back in dbt, or upload a sheet that uses the new column name.
      </p>
    </div>
  );
}
