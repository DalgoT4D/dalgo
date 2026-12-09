'use client';

import { Info } from 'lucide-react';
import { useTableAccessStatus } from '@/hooks/api/useRowAccess';

// Tells chart builders when row access doesn't filter the picked table, so Members see all of it
export function RowAccessTableNote({
  schemaName,
  tableName,
}: {
  schemaName?: string;
  tableName?: string;
}) {
  const status = useTableAccessStatus(schemaName, tableName);
  if (!status?.row_access_on || status.filtered) return null;

  return (
    <div
      className="mt-2 flex items-start gap-2 rounded-md border border-blue-200 bg-blue-50 p-2 text-xs text-blue-900"
      data-testid="row-access-table-note"
    >
      <Info className="h-4 w-4 mt-0.5 flex-shrink-0" />
      <span>
        <strong>Members will see this table in full.</strong> It has no column your access list uses
        ({status.scope_columns.join(', ')}), so row access doesn&apos;t filter it.
      </span>
    </div>
  );
}
