'use client';

import { ArrowUpRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { rowAccessPreviewUrl } from '@/lib/row-access-preview';
import type { MemberEntry } from '@/types/row-access';

interface PreviewDashboardsDialogProps {
  person: MemberEntry | null;
  // set when previewing an unsaved upload, so the dashboard uses that list
  draftUploadId: number | null;
  onClose: () => void;
}

export function PreviewDashboardsDialog({
  person,
  draftUploadId,
  onClose,
}: PreviewDashboardsDialogProps) {
  const displayName = person ? person.name || person.email : '';

  return (
    <Dialog open={!!person} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid="preview-dashboards-dialog">
        <DialogHeader>
          <DialogTitle>Preview as a member</DialogTitle>
          <DialogDescription>
            The dashboards {displayName} can open, scoped to their rows.
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[50vh] space-y-3 overflow-y-auto border-y py-4">
          {person && person.dashboards.length === 0 && (
            <p className="text-sm text-muted-foreground">They can&apos;t open any dashboard yet.</p>
          )}
          {person?.orguser_id &&
            person.dashboards.map((d) => (
              <a
                key={d.id}
                href={rowAccessPreviewUrl(d.id, person.orguser_id, person.email, draftUploadId)}
                target="_blank"
                rel="noreferrer"
                className="flex items-center justify-between rounded-lg border px-4 py-3 hover:bg-muted/40"
                data-testid={`preview-dashboard-${d.id}`}
              >
                <span className="flex items-center gap-3">
                  <span>{d.title}</span>
                  {d.public ? (
                    <span
                      className="rounded bg-orange-50 px-2 py-0.5 text-xs text-orange-700"
                      data-testid={`preview-dashboard-public-${d.id}`}
                    >
                      public · all rows
                    </span>
                  ) : (
                    <span
                      className={`rounded px-2 py-0.5 text-xs ${
                        d.scoped ? 'bg-primary/10 text-primary' : 'bg-gray-100 text-gray-600'
                      }`}
                    >
                      {d.scoped ? 'scoped' : 'shows full'}
                    </span>
                  )}
                </span>
                <ArrowUpRight className="h-4 w-4 text-muted-foreground" />
              </a>
            ))}
        </div>

        <DialogFooter>
          <Button variant="primary" onClick={onClose} data-testid="preview-dashboards-done-btn">
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
