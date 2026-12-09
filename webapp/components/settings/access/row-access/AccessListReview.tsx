'use client';

import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { AccessListUpload, ReviewItem } from '@/types/row-access';
import {
  DashboardsAffectedDialog,
  DatasetsFilteredDialog,
  MembersScopedDialog,
} from './SummaryDialogs';

interface AccessListReviewProps {
  upload: AccessListUpload;
}

type SummaryPopup = 'members' | 'datasets' | 'dashboards';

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
function describe(group: ReviewItem, isDraft: boolean): { title: string; detail: string } {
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
      // a saved list already sent the invites
      if (!isDraft)
        return {
          title: `${plural(n, "person hasn't", "people haven't")} joined yet`,
          detail:
            'They were invited when the list was saved. Their access starts when they accept.',
        };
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

function AttentionRow({
  group,
  isWarning,
  isDraft,
}: {
  group: ReviewItem;
  isWarning: boolean;
  isDraft: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { title, detail } = describe(group, isDraft);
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
  onClick,
  testId,
}: {
  value: number;
  label: string;
  onClick: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className="text-left rounded-lg border p-4 cursor-pointer bg-muted/30 hover:bg-muted/60"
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
  const [popup, setPopup] = useState<SummaryPopup | null>(null);
  const { review_result: review } = upload;
  const dashboards = review.dashboards ?? [];
  const attention = [
    ...review.warnings.map((g) => ({ group: g, isWarning: true })),
    ...review.info.map((g) => ({ group: g, isWarning: false })),
  ];
  const closePopup = () => setPopup(null);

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
            onClick={() => setPopup('members')}
            testId="summary-members"
          />
          <SummaryTile
            value={Object.keys(review.tables).length}
            label="Datasets filtered"
            onClick={() => setPopup('datasets')}
            testId="summary-datasets"
          />
          <SummaryTile
            value={dashboards.length}
            label="Dashboards affected"
            onClick={() => setPopup('dashboards')}
            testId="summary-dashboards"
          />
        </div>
      </div>

      <MembersScopedDialog
        uploadId={upload.upload_id}
        open={popup === 'members'}
        onClose={closePopup}
      />
      <DatasetsFilteredDialog
        tables={review.tables}
        unfilteredTables={review.unfiltered_tables ?? []}
        open={popup === 'datasets'}
        onClose={closePopup}
      />
      <DashboardsAffectedDialog
        dashboards={dashboards}
        open={popup === 'dashboards'}
        onClose={closePopup}
      />

      {attention.length > 0 && (
        <AttentionSection attention={attention} isDraft={upload.saved_at === null} />
      )}
    </>
  );
}

function AttentionSection({
  attention,
  isDraft,
}: {
  attention: { group: ReviewItem; isWarning: boolean }[];
  isDraft: boolean;
}) {
  // an unsaved upload is open for review; a saved list starts collapsed to a one-line summary
  const [expanded, setExpanded] = useState(isDraft);
  const first = describe(attention[0].group, isDraft).title;
  const more = attention.length - 1;

  return (
    <div className="bg-white border rounded-lg p-6" data-testid="access-list-attention">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">Needs attention</h2>
          <p className="text-sm text-muted-foreground mt-1">
            {isDraft
              ? 'Review how these rules affect member access before accepting. To fix any of these, edit your sheet and upload again.'
              : `${first}${more > 0 ? ` · ${more} more to review` : ''}`}
          </p>
        </div>
        {!isDraft && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="shrink-0 text-sm font-medium text-primary hover:underline"
            data-testid="access-list-attention-toggle"
          >
            {expanded ? 'View less' : 'View more'}
          </button>
        )}
      </div>
      {expanded && (
        <ul className="border rounded-lg mt-4">
          {attention.map(({ group, isWarning }) => (
            <AttentionRow key={group.kind} group={group} isWarning={isWarning} isDraft={isDraft} />
          ))}
        </ul>
      )}
    </div>
  );
}
