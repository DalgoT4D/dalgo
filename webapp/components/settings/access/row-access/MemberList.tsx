'use client';

import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Eye, Search } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { useMemberList } from '@/hooks/api/useRowAccess';
import type { MemberEntry, MemberStatus, ScopeValue } from '@/types/row-access';
import { PreviewDashboardsDialog } from './PreviewDashboardsDialog';

const STATUS_BADGE: Record<MemberStatus, { label: string; className: string }> = {
  everything: { label: 'Sees everything', className: 'bg-primary/10 text-primary' },
  partial: { label: 'Partial', className: 'bg-primary/10 text-primary' },
  nothing: { label: 'Sees nothing', className: 'bg-gray-100 text-gray-700' },
  not_on_list: { label: 'Not on list', className: 'bg-amber-100 text-amber-800' },
};

// "Ahilyanagar · Pune", "all rows", "Solapur · (taluka blank)"
function seesText(person: MemberEntry): string {
  if (person.scope_rows.length === 0) return 'nothing (not on the sheet)';
  return person.scope_rows
    .map((row) => {
      const entries = Object.entries(row);
      if (entries.every(([, v]) => v === '*')) return 'all rows';
      return entries
        .filter(([, v]) => v !== '*')
        .map(([col, v]) =>
          (v as string[]).length ? (v as string[]).join(' · ') : `(${col} blank)`
        )
        .join(' · ');
    })
    .join(' + ');
}

// "Scoped to Ahilyanagar and Pune, all talukas and dams."
function scopeSentence(row: Record<string, ScopeValue>): string {
  const limited: string[] = [];
  const all: string[] = [];
  Object.entries(row).forEach(([col, v]) => {
    if (v === '*') all.push(col);
    else if (v.length === 0) limited.push(`no ${col} (blank)`);
    else limited.push(v.join(' and '));
  });
  if (limited.length === 0) return 'Sees every row.';
  const tail = all.length ? `, every ${all.join(' and ')}` : '';
  return `Scoped to ${limited.join('; ')}${tail}.`;
}

function MemberRow({
  person,
  onPreview,
}: {
  person: MemberEntry;
  onPreview: (person: MemberEntry) => void;
}) {
  const [open, setOpen] = useState(false);
  const badge = STATUS_BADGE[person.status];

  return (
    <>
      <tr className="border-t" data-testid={`member-row-${person.key}`}>
        <td className="p-3">
          <button
            type="button"
            className="flex items-start gap-2 text-left cursor-pointer"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            data-testid={`member-toggle-${person.key}`}
          >
            {open ? (
              <ChevronDown className="h-4 w-4 mt-0.5 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-4 w-4 mt-0.5 text-muted-foreground" />
            )}
            <span>
              <span className="block font-medium">{person.name || person.email}</span>
              <span className="block text-xs text-muted-foreground">
                {person.name ? `${person.email} · ` : ''}
                {person.joined ? person.role : 'will be invited'}
              </span>
            </span>
          </button>
        </td>
        <td className="p-3 text-sm">{seesText(person)}</td>
        <td className="p-3">
          <span className={`rounded px-2 py-0.5 text-xs font-medium ${badge.className}`}>
            {badge.label}
          </span>
        </td>
        <td className="p-3 text-right">
          {/* someone only invited has no dashboards to preview yet */}
          <button
            type="button"
            disabled={!person.joined}
            onClick={() => onPreview(person)}
            title={
              person.joined
                ? `Preview as ${person.email}`
                : "They haven't accepted the invite yet, so there's nothing to preview."
            }
            aria-label={`Preview as ${person.email}`}
            className="rounded border p-1.5 text-muted-foreground hover:bg-muted/40 disabled:opacity-50 disabled:hover:bg-transparent"
            data-testid={`member-preview-${person.key}`}
          >
            <Eye className="h-4 w-4" />
          </button>
        </td>
      </tr>
      {open && (
        <tr className="bg-muted/30">
          <td colSpan={4} className="p-4 text-sm">
            {person.scope_rows.map((row) => (
              <p key={JSON.stringify(row)}>{scopeSentence(row)}</p>
            ))}
            {person.scope_rows.length === 0 && (
              <p>Not on the sheet, so they see no rows from filtered tables.</p>
            )}
            {!person.joined && (
              <p className="text-muted-foreground">
                Not in the organisation yet; their dashboards are known once they accept.
              </p>
            )}
            {person.joined && (
              <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-6">
                <div>
                  <h4 className="text-xs font-medium uppercase text-muted-foreground mb-2">
                    Tables they query
                  </h4>
                  {person.tables.length === 0 && (
                    <p className="text-muted-foreground">No dashboards use a table yet.</p>
                  )}
                  <ul className="space-y-1">
                    {person.tables.map((t) => (
                      <li key={t.table} className="flex items-center gap-2">
                        <span className={t.filtered_by.length ? '' : 'text-muted-foreground'}>
                          {t.table}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-xs ${
                            t.filtered_by.length
                              ? 'bg-primary/10 text-primary'
                              : 'bg-gray-100 text-gray-600'
                          }`}
                        >
                          {t.filtered_by.length
                            ? `filtered · ${t.filtered_by.join(', ')}`
                            : 'not filtered · full table'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
                <div>
                  <h4 className="text-xs font-medium uppercase text-muted-foreground mb-2">
                    Dashboards they can open
                  </h4>
                  {person.dashboards.length === 0 && <p className="text-muted-foreground">None.</p>}
                  <ul className="space-y-1">
                    {person.dashboards.map((d) => (
                      <li key={d.id} className="flex items-center gap-2">
                        <a
                          href={`/dashboards/${d.id}`}
                          target="_blank"
                          rel="noreferrer"
                          className="hover:underline"
                        >
                          {d.title}
                        </a>
                        <span
                          className={`rounded px-1.5 py-0.5 text-xs ${
                            d.scoped ? 'bg-primary/10 text-primary' : 'bg-gray-100 text-gray-600'
                          }`}
                        >
                          {d.scoped ? 'scoped' : 'shows full'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

// isDraft: the list is an unsaved upload, so previews use it instead of the saved list
export function MemberList({ uploadId, isDraft }: { uploadId: number; isDraft: boolean }) {
  const { members, isLoading } = useMemberList(uploadId);
  const [query, setQuery] = useState('');
  const [previewing, setPreviewing] = useState<MemberEntry | null>(null);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (members ?? []).filter(
      (p) => !q || p.email.toLowerCase().includes(q) || p.name.toLowerCase().includes(q)
    );
  }, [members, query]);

  const all = members ?? [];
  const seeEverything = all.filter((p) => p.status === 'everything').length;
  const seeNothing = all.filter((p) => p.status === 'nothing' || p.status === 'not_on_list').length;

  return (
    <div className="bg-white border rounded-lg p-6" data-testid="row-access-member-list">
      <h2 className="text-lg font-semibold">Member list</h2>
      <p className="text-sm text-muted-foreground mt-1">
        What each member sees once row access is on.
      </p>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm">
          <span className="font-semibold">{all.length} people</span>
          <span className="text-muted-foreground"> · {seeEverything} see everything · </span>
          <span className="text-amber-700">{seeNothing} see nothing</span>
        </p>
        <div className="relative w-64">
          <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            id="row-access-member-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search users"
            className="pl-8"
            data-testid="row-access-member-search"
          />
        </div>
      </div>

      <div className="mt-4 border rounded-lg overflow-auto max-h-[60vh]">
        <table className="w-full">
          <thead className="bg-muted/50 sticky top-0 text-xs uppercase text-muted-foreground">
            <tr>
              <th className="text-left p-3 font-medium">Member</th>
              <th className="text-left p-3 font-medium">Sees</th>
              <th className="text-left p-3 font-medium">Status</th>
              <th className="text-right p-3 font-medium">Preview</th>
            </tr>
          </thead>
          <tbody>
            {isLoading && (
              <tr>
                <td colSpan={4} className="p-4 text-sm text-muted-foreground">
                  Loading…
                </td>
              </tr>
            )}
            {visible.map((person) => (
              <MemberRow key={person.key} person={person} onPreview={setPreviewing} />
            ))}
          </tbody>
        </table>
      </div>

      <PreviewDashboardsDialog
        person={previewing}
        draftUploadId={isDraft ? uploadId : null}
        onClose={() => setPreviewing(null)}
      />
    </div>
  );
}
