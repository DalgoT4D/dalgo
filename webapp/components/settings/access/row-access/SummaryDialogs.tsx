'use client';

import type { ReactNode } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useMemberList } from '@/hooks/api/useRowAccess';
import type { AffectedDashboard, MemberEntry, MemberStatus, ScopeValue } from '@/types/row-access';

const STATUS_BADGE: Record<MemberStatus, { label: string; className: string }> = {
  everything: { label: 'Full', className: 'bg-primary/10 text-primary' },
  partial: { label: 'Partial', className: 'bg-primary/10 text-primary' },
  nothing: { label: 'None', className: 'bg-gray-100 text-gray-500' },
  not_on_list: { label: 'None', className: 'bg-gray-100 text-gray-500' },
};

function SummaryDialog({
  open,
  onClose,
  title,
  description,
  note,
  testId,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  // an extra line under the description
  note?: ReactNode;
  testId: string;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid={testId}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {/* one block, so the header's gap doesn't split the two lines */}
          <div>
            <DialogDescription>{description}</DialogDescription>
            {note}
          </div>
        </DialogHeader>
        <div className="max-h-[60vh] overflow-y-auto border-t pt-4">{children}</div>
      </DialogContent>
    </Dialog>
  );
}

function cellText(column: string, value: ScopeValue, notFound: string[]): string {
  if (value === '*') return `all ${column}`;
  if (value.length === 0) return `(${column} blank)`;
  return value.map((v) => (notFound.includes(v) ? `"${v}" (not found)` : v)).join(', ');
}

// one line per person, e.g. "Ahilyanagar · Pune"; several sheet rows are joined with "+"
function scopeLine(person: MemberEntry): string {
  if (person.status === 'everything') return 'all rows';
  return person.scope_rows
    .map((row) =>
      Object.entries(row)
        .map(([col, value]) => cellText(col, value, person.not_found?.[col] ?? []))
        .join(' · ')
    )
    .join(' + ');
}

export function MembersScopedDialog({
  uploadId,
  open,
  onClose,
}: {
  uploadId: number;
  open: boolean;
  onClose: () => void;
}) {
  const { members, isLoading } = useMemberList(open ? uploadId : null);
  const onSheet = (members ?? []).filter((m) => m.scope_rows.length > 0);
  // row access applies to Members in Dalgo; invited people are counted, not listed
  const scoped = onSheet.filter((m) => m.joined && m.role === 'member');
  const invitedCount = onSheet.filter((m) => !m.joined).length;

  return (
    <SummaryDialog
      open={open}
      onClose={onClose}
      title="Members scoped"
      description={`${scoped.length} ${scoped.length === 1 ? 'member is' : 'members are'} scoped by row access.`}
      note={
        invitedCount > 0 && (
          <p className="text-sm text-muted-foreground" data-testid="summary-members-invited">
            {invitedCount} invited
          </p>
        )
      }
      testId="summary-members-dialog"
    >
      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <ul className="border rounded-lg divide-y">
          {scoped.map((person) => {
            const badge = STATUS_BADGE[person.status];
            return (
              <li
                key={person.key}
                className="flex items-center justify-between gap-4 px-4 py-3"
                data-testid={`summary-member-${person.key}`}
              >
                <div className="min-w-0">
                  <div className="truncate">{person.name || person.email}</div>
                  <div className="text-sm text-muted-foreground">{scopeLine(person)}</div>
                </div>
                <span className={`shrink-0 rounded-full px-3 py-0.5 text-sm ${badge.className}`}>
                  {badge.label}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </SummaryDialog>
  );
}

export function DatasetsFilteredDialog({
  tables,
  unfilteredTables,
  open,
  onClose,
}: {
  tables: Record<string, string[]>;
  unfilteredTables: string[];
  open: boolean;
  onClose: () => void;
}) {
  const filtered = Object.entries(tables);
  const total = filtered.length + unfilteredTables.length;
  const rows = [
    ...filtered.map(([key, cols]) => ({ key, cols })),
    ...unfilteredTables.map((key) => ({ key, cols: [] as string[] })),
  ];

  return (
    <SummaryDialog
      open={open}
      onClose={onClose}
      title="Datasets filtered"
      description={`${filtered.length} of ${total} datasets are filtered — the rest show full data.`}
      testId="summary-datasets-dialog"
    >
      <ul className="space-y-3">
        {rows.map(({ key, cols }) => (
          <li
            key={key}
            title={key}
            className="flex items-center gap-3 rounded-lg border px-4 py-3"
            data-testid={`summary-dataset-${key}`}
          >
            {/* schema.table → table, as people know it */}
            <span className="font-mono">{key.split('.').pop()}</span>
            {cols.length > 0 ? (
              <span className="rounded px-2 py-0.5 text-sm bg-primary/10 text-primary">
                filtered · {cols.join(', ')}
              </span>
            ) : (
              <span className="rounded px-2 py-0.5 text-sm bg-gray-100 text-gray-500">
                not filtered · shows full
              </span>
            )}
          </li>
        ))}
      </ul>
    </SummaryDialog>
  );
}

export function DashboardsAffectedDialog({
  dashboards,
  open,
  onClose,
}: {
  dashboards: AffectedDashboard[];
  open: boolean;
  onClose: () => void;
}) {
  const scopedCount = dashboards.filter((d) => d.scoped).length;
  const fullCount = dashboards.length - scopedCount;

  return (
    <SummaryDialog
      open={open}
      onClose={onClose}
      title="Dashboards affected"
      description={`${dashboards.length} ${dashboards.length === 1 ? 'dashboard' : 'dashboards'} affected — ${scopedCount} scoped, ${fullCount} ${fullCount === 1 ? 'shows' : 'show'} full data.`}
      testId="summary-dashboards-dialog"
    >
      {dashboards.length === 0 ? (
        <p className="text-sm text-muted-foreground">No dashboard has charts yet.</p>
      ) : (
        <ul className="space-y-3">
          {dashboards.map((d) => (
            <li
              key={d.id}
              className="flex items-center justify-between gap-4 rounded-lg border px-4 py-3"
              data-testid={`summary-dashboard-${d.id}`}
            >
              <span>{d.title}</span>
              <span
                className={`rounded px-2 py-0.5 text-sm ${
                  d.scoped ? 'bg-primary/10 text-primary' : 'bg-gray-100 text-gray-500'
                }`}
              >
                {d.scoped ? 'scoped' : 'shows full'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </SummaryDialog>
  );
}
