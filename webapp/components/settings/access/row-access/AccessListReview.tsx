'use client';

import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { AccessListUpload, ReviewItem, ScopeValue } from '@/types/row-access';

interface AccessListReviewProps {
  upload: AccessListUpload;
}

type SummaryTab = 'members' | 'datasets' | 'dashboards';

function formatScope(value: ScopeValue | undefined): string {
  if (value === '*') return 'All';
  if (!value || value.length === 0) return '(blank)';
  return value.join(', ');
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

// review items are strings (emails) or small objects; show each as one readable line
function formatItem(item: unknown): string {
  if (typeof item === 'string') return item;
  const entry = item as Record<string, unknown>;
  if ('did_you_mean' in entry) {
    const hint = entry.did_you_mean ? ` — did you mean "${entry.did_you_mean}"?` : '';
    return `${entry.email}: ${entry.column} "${entry.value}"${hint}`;
  }
  if ('values' in entry) {
    const values = entry.values as string[];
    const more = (entry.count as number) > values.length ? ' …' : '';
    return `${entry.column}: ${values.join(', ')}${more}`;
  }
  if ('tables' in entry)
    return `${entry.column} is missing in: ${(entry.tables as string[]).join(', ')}`;
  if ('table' in entry) return `${entry.table} (${entry.column})`;
  return `${entry.email}: ${entry.column} is blank`;
}

// plain-language title and explanation for each kind of warning or info
function describe(group: ReviewItem): { title: string; detail: string } {
  const n = group.count;
  const first = group.items[0] as Record<string, string> | string;
  switch (group.kind) {
    case 'admins_on_sheet':
      return {
        title: `${plural(n, 'admin or analyst is', 'admins or analysts are')} on the sheet`,
        detail:
          'Row access only applies to Members, so they still see everything. Change their role or remove them from the sheet.',
      };
    case 'members_not_on_sheet':
      return {
        title: `${plural(n, 'member', 'members')} will see nothing`,
        detail: "They aren't on the sheet, so no rows match. Add a row for each, or * for all.",
      };
    case 'will_be_invited':
      return {
        title: `${plural(n, 'person', 'people')} will be invited when you accept`,
        detail: "They aren't in your organisation yet. Check for typos before accepting.",
      };
    case 'values_not_found':
      return {
        title: `${plural(n, 'value was', 'values were')} not found in the data`,
        detail: 'These people see nothing for that value. Fix the spelling and upload again.',
      };
    case 'blank_cells':
      return {
        title: `${plural(n, 'person', 'people')} will see nothing on some tables`,
        detail: 'Their cell is blank, so no rows match. Add a value, or * for all.',
      };
    case 'column_never_matches':
      return {
        title:
          n === 1 && typeof first === 'object'
            ? `The "${first.column}" column won't filter ${first.table}`
            : `${plural(n, 'column', 'columns')} won't filter some tables`,
        detail:
          'None of the listed values appear in it, so members see no rows from it. If it means something else, rename it in dbt.',
      };
    case 'tables_missing_column':
      return {
        title: 'Some people see more on some tables',
        detail:
          "These tables don't have a column people are scoped by, so they see all rows that match their other columns.",
      };
    case 'sees_everything':
      return {
        title: `${plural(n, 'person sees', 'people see')} everything`,
        detail: 'They have * in every column. Check this is intended.',
      };
    case 'values_given_to_nobody':
      return {
        title: "Some values in the data aren't given to anyone",
        detail: 'Nobody on the sheet will see rows with these values.',
      };
  }
}

function AttentionRow({ group, isWarning }: { group: ReviewItem; isWarning: boolean }) {
  const [open, setOpen] = useState(false);
  const { title, detail } = describe(group);
  const lines = [...new Set(group.items.map(formatItem))];

  return (
    <li className="border-b last:border-b-0" data-testid={`review-${group.kind}`}>
      <button
        type="button"
        className="w-full flex items-center justify-between gap-4 px-4 py-3 text-left cursor-pointer"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid={`review-${group.kind}-toggle`}
      >
        <span className="flex items-center gap-3 text-sm font-medium">
          <span className={`h-2 w-2 rounded-full ${isWarning ? 'bg-amber-500' : 'bg-gray-300'}`} />
          {title}
        </span>
        {open ? (
          <ChevronDown className="h-4 w-4 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-4 w-4 text-muted-foreground" />
        )}
      </button>
      {open && (
        <div className="px-4 pb-3 pl-9 text-sm text-muted-foreground space-y-2">
          {detail && <p>{detail}</p>}
          <ul className="space-y-1 max-h-48 overflow-y-auto">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

function SummaryTile({
  value,
  label,
  active,
  onClick,
  testId,
}: {
  value: number;
  label: string;
  active: boolean;
  onClick: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className={`text-left rounded-lg border p-4 cursor-pointer bg-muted/30 hover:bg-muted/60 ${
        active ? 'border-primary' : ''
      }`}
    >
      <div className="text-2xl font-semibold">{value}</div>
      <div className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
        {label}
        <ChevronRight className="h-3 w-3" />
      </div>
    </button>
  );
}

export function AccessListReview({ upload }: AccessListReviewProps) {
  const [tab, setTab] = useState<SummaryTab | null>(null);
  const { review_result: review, scope_columns: columns } = upload;
  const tables = Object.entries(review.tables);
  const dashboards = review.dashboards ?? [];
  const attention = [
    ...review.warnings.map((g) => ({ group: g, isWarning: true })),
    ...review.info.map((g) => ({ group: g, isWarning: false })),
  ];

  const toggle = (next: SummaryTab) => setTab((cur) => (cur === next ? null : next));

  return (
    <>
      <div
        className="bg-white border rounded-lg p-6"
        data-testid={`access-list-summary-${upload.upload_id}`}
      >
        <h2 className="text-lg font-semibold mb-4">Summary</h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <SummaryTile
            value={review.counts.members_scoped ?? review.counts.people}
            label="Members scoped"
            active={tab === 'members'}
            onClick={() => toggle('members')}
            testId="summary-members"
          />
          <SummaryTile
            value={tables.length}
            label="Datasets filtered"
            active={tab === 'datasets'}
            onClick={() => toggle('datasets')}
            testId="summary-datasets"
          />
          <SummaryTile
            value={dashboards.length}
            label="Dashboards affected"
            active={tab === 'dashboards'}
            onClick={() => toggle('dashboards')}
            testId="summary-dashboards"
          />
        </div>

        {tab === 'members' && (
          <div className="mt-4 border rounded-lg overflow-auto max-h-96">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 sticky top-0">
                <tr>
                  <th className="text-left p-2 font-medium">Email</th>
                  {columns.map((col) => (
                    <th key={col} className="text-left p-2 font-medium">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {upload.rows.map((row) => (
                  <tr key={row.id} className="border-t">
                    <td className="p-2">
                      {row.email}
                      {!row.joined && (
                        <span className="ml-2 text-xs text-muted-foreground">(not in org yet)</span>
                      )}
                    </td>
                    {columns.map((col) => (
                      <td key={col} className="p-2">
                        {formatScope(row.scope_values[col])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {tab === 'datasets' && (
          <ul className="mt-4 border rounded-lg divide-y text-sm max-h-96 overflow-y-auto">
            {tables.map(([name, cols]) => (
              <li key={name} className="p-3 flex justify-between gap-4">
                <span className="font-medium">{name}</span>
                <span className="text-muted-foreground">filtered by {cols.join(', ')}</span>
              </li>
            ))}
          </ul>
        )}

        {tab === 'dashboards' && (
          <ul className="mt-4 border rounded-lg divide-y text-sm max-h-96 overflow-y-auto">
            {dashboards.length === 0 && (
              <li className="p-3 text-muted-foreground">No dashboard uses a filtered dataset.</li>
            )}
            {dashboards.map((d) => (
              <li key={d.id} className="p-3 flex justify-between gap-4">
                <span className="font-medium">{d.title}</span>
                <span className="text-muted-foreground">
                  {plural(d.filtered, 'chart', 'charts')} filtered
                  {d.not_filtered > 0 && `, ${d.not_filtered} shown in full`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {attention.length > 0 && (
        <div className="bg-white border rounded-lg p-6" data-testid="access-list-attention">
          <h2 className="text-lg font-semibold">Needs attention</h2>
          <p className="text-sm text-muted-foreground mt-1 mb-4">
            Review how these rules affect member access before accepting. To fix any of these, edit
            your sheet and upload again.
          </p>
          <ul className="border rounded-lg">
            {attention.map(({ group, isWarning }) => (
              <AttentionRow key={group.kind} group={group} isWarning={isWarning} />
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
