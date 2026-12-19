'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Download, FileText, TriangleAlert, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import { buildDocsUrl } from '@/components/ui/docs-link';
import { useOrgPreferences } from '@/hooks/api/useNotifications';
import { updateRowAccess } from '@/hooks/api/useAccess';
import {
  discardAccessList,
  downloadAccessTemplate,
  saveAccessList,
  uploadAccessList,
  useRlsSheets,
  useRlsTask,
} from '@/hooks/api/useRowAccess';
import { trackEvent } from '@/lib/analytics';
import { toastError, toastSuccess } from '@/lib/toast';
import { ANALYTICS_EVENTS } from '@/constants/analytics';
import type { BlockingError, RlsRunningTask, RlsSheet, RlsTaskProgress } from '@/types/row-access';
import { AccessListReview, plural } from './AccessListReview';
import { ColumnChangeWarning } from './ColumnChangeWarning';
import { MemberList } from './MemberList';

type DraftStep = 'review' | 'members';

const ONLY_CSV_MESSAGE = 'Only .csv files can be uploaded';
// null when no docs site is configured, so the link is left out
const docsUrl = buildDocsUrl('/settings/row-access');

interface DraftFooterProps {
  step: DraftStep;
  isBusy: boolean;
  onDiscard: () => void;
  onUpdateFile: () => void;
  onAccept: () => void;
  onBack: () => void;
  onSave: () => void;
}

function DraftFooter({
  step,
  isBusy,
  onDiscard,
  onUpdateFile,
  onAccept,
  onBack,
  onSave,
}: DraftFooterProps) {
  return (
    <div
      className="sticky bottom-0 -mx-6 flex gap-3 border-t bg-background px-6 py-4"
      data-testid="row-access-footer"
    >
      {step === 'review' ? (
        <>
          <Button
            variant="outline"
            onClick={onDiscard}
            disabled={isBusy}
            data-testid="row-access-discard-btn"
          >
            DISCARD
          </Button>
          <Button
            variant="outline"
            onClick={onUpdateFile}
            disabled={isBusy}
            data-testid="row-access-update-file-btn"
          >
            UPDATE FILE
          </Button>
          <Button
            variant="primary"
            onClick={onAccept}
            disabled={isBusy}
            data-testid="row-access-accept-btn"
          >
            ACCEPT &amp; PREVIEW
          </Button>
        </>
      ) : (
        <>
          <Button
            variant="outline"
            onClick={onBack}
            disabled={isBusy}
            data-testid="row-access-back-btn"
          >
            BACK
          </Button>
          <Button
            variant="primary"
            onClick={onSave}
            disabled={isBusy}
            data-testid="row-access-save-btn"
          >
            {isBusy ? 'SAVING…' : 'SAVE & APPLY'}
          </Button>
        </>
      )}
    </div>
  );
}

function SavedFileActions({
  isBusy,
  busyLabel,
  onDownload,
  onUpdateFile,
}: {
  isBusy: boolean;
  busyLabel: string;
  onDownload: () => void;
  onUpdateFile: () => void;
}) {
  return (
    <span className="flex items-center gap-2">
      <Button
        variant="ghost"
        size="icon"
        onClick={onDownload}
        disabled={isBusy}
        aria-label="Download template"
        title="Download template"
        data-testid="row-access-template-btn"
      >
        <Download className="h-4 w-4 text-muted-foreground" />
      </Button>
      <Button
        variant="outline"
        onClick={onUpdateFile}
        disabled={isBusy}
        data-testid="row-access-upload-btn"
      >
        {isBusy ? busyLabel : 'UPDATE FILE'}
      </Button>
    </span>
  );
}

// toast for the invites sent after a save
function reportInvites(progress: RlsTaskProgress) {
  const invited = progress.invited ?? [];
  const failed = progress.failed ?? [];
  if (progress.status !== 'completed') {
    toastError.api(null, progress.message);
  } else if (failed.length) {
    toastError.api(
      null,
      `${plural(failed.length, 'invite', 'invites')} could not be sent: ${failed.join(', ')}. Upload and save the list again to send them.`
    );
  } else if (invited.length) {
    toastSuccess.generic(`Invites sent to ${plural(invited.length, 'person', 'people')}.`);
  }
}

function formatWhen(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : '';
}

function FileRow({
  upload,
  isDraft,
  actions,
}: {
  upload: RlsSheet;
  isDraft: boolean;
  // when given, these sit on the right and the status moves below the row
  actions?: ReactNode;
}) {
  const status = isDraft ? (
    <span className="text-xs text-muted-foreground">
      <span className="mr-2 rounded bg-amber-100 px-2 py-0.5 font-medium text-amber-800">
        Unsaved
      </span>
      Uploaded by {upload.uploaded_by ?? 'someone'}, {formatWhen(upload.uploaded_at)}
    </span>
  ) : (
    <span className="text-xs text-muted-foreground">
      <span className="mr-2 rounded bg-primary/10 px-2 py-0.5 font-medium text-primary">Saved</span>
      Last saved by {upload.saved_by ?? 'someone'} on {formatWhen(upload.saved_at)}
    </span>
  );

  return (
    <>
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/40 px-4 py-3"
        data-testid={isDraft ? 'row-access-draft-bar' : 'row-access-live'}
      >
        <span className="flex items-center gap-3 text-sm font-medium">
          <FileText className="h-4 w-4 text-muted-foreground" />
          {upload.file_name}
        </span>
        {actions ?? status}
      </div>
      {actions && <div>{status}</div>}
    </>
  );
}

export function RowAccessTab() {
  const { orgPreferences, isLoading, mutate } = useOrgPreferences();
  const enabled = orgPreferences?.row_access_enabled ?? false;
  const { sheets, isLoading: sheetsLoading, mutate: mutateSheets } = useRlsSheets(enabled);

  const [isSaving, setIsSaving] = useState(false);
  const [confirmOffOpen, setConfirmOffOpen] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  // an unsaved upload is reviewed first, then its member list is checked before saving
  const [step, setStep] = useState<DraftStep>('review');
  const [blockingErrors, setBlockingErrors] = useState<BlockingError[]>([]);
  // the task this page started; after a refresh, /sheets/ tells us about a running one
  const [startedTask, setStartedTask] = useState<RlsRunningTask | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const draft = sheets?.draft ?? null;
  const live = sheets?.live ?? null;
  // the review shows the draft when there is one, otherwise the saved list
  const shown = draft ?? live;

  // one task at a time per org: reviewing an upload, or sending the invites after a save
  const runningTask = startedTask ?? sheets?.running_task ?? null;
  // a string, so the effect below doesn't re-run when the same task comes from /sheets/
  const runningKind = runningTask?.kind ?? null;
  const progress = useRlsTask(runningTask);
  const isTaskRunning =
    runningTask !== null && (progress === null || progress.status === 'running');
  const isReviewing = isTaskRunning && runningKind === 'review';
  const isInviting = isTaskRunning && runningKind === 'invite';
  const isWorking = isBusy || isTaskRunning;
  const busyLabel = isInviting ? 'SENDING INVITES…' : 'CHECKING…';

  // the background task has ended: show how it went, once
  useEffect(() => {
    if (!progress || progress.status === 'running') return;
    if (runningKind === 'invite') {
      reportInvites(progress);
    } else if (progress.status === 'completed') {
      toastSuccess.generic('Access list uploaded. Review it, then save.');
      trackEvent(ANALYTICS_EVENTS.ACCESS_LIST_UPLOADED, { upload_id: progress.upload_id });
    } else if (progress.status === 'blocked') {
      setBlockingErrors(progress.errors ?? []);
    } else {
      toastError.api(null, progress.message);
    }
    setStartedTask(null);
    mutateSheets();
  }, [progress, runningKind, mutateSheets]);

  const saveEnabled = async (next: boolean) => {
    setIsSaving(true);
    try {
      await updateRowAccess(next);
      mutate();
      trackEvent(ANALYTICS_EVENTS.ROW_ACCESS_TOGGLED, { enabled: next });
    } catch {
      // updateRowAccess shows the error toast
    } finally {
      setIsSaving(false);
    }
  };

  // turning off shows every row to Members again, so it asks first
  const handleToggle = (checked: boolean) => {
    if (checked) {
      saveEnabled(true);
    } else {
      setConfirmOffOpen(true);
    }
  };

  // with a draft open this is "Update file": the draft is replaced only if the new file passes
  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.csv')) {
      setBlockingErrors([{ message: ONLY_CSV_MESSAGE }]);
      if (fileInput.current) fileInput.current.value = '';
      return;
    }
    setIsBusy(true);
    setBlockingErrors([]);
    setStep('review');
    try {
      const res = await uploadAccessList(file, draft?.upload_id);
      if (res.data.status === 'blocked') {
        setBlockingErrors(res.data.errors);
      } else {
        // the review runs in the background; the effect above reports its result
        setStartedTask({ kind: 'review', task_id: res.data.task_id });
      }
    } catch (error) {
      toastError.api(error, 'Upload failed');
      mutateSheets();
    } finally {
      setIsBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const handleSave = async () => {
    if (!draft) return;
    setIsBusy(true);
    try {
      const res = await saveAccessList(draft.upload_id);
      const emailsToInvite = res.data?.emails_to_invite ?? [];
      if (res.data?.task_id) {
        // the invites are sent in the background; the effect above reports the result
        setStartedTask({ kind: 'invite', task_id: res.data.task_id });
        toastSuccess.generic(
          `Access list saved. Sending invites to ${plural(emailsToInvite.length, 'person', 'people')}.`
        );
      } else if (emailsToInvite.length) {
        toastError.api(
          null,
          'Access list saved, but the invites could not be sent. Upload and save the list again to send them.'
        );
      } else {
        toastSuccess.generic('Access list saved');
      }
      trackEvent(ANALYTICS_EVENTS.ACCESS_LIST_SAVED, { upload_id: draft.upload_id });
      setStep('review');
    } catch (error) {
      toastError.save(error, 'access list');
    } finally {
      mutateSheets();
      setIsBusy(false);
    }
  };

  const handleDiscard = async () => {
    if (!draft) return;
    setIsBusy(true);
    try {
      await discardAccessList(draft.upload_id);
      toastSuccess.generic('Draft discarded');
      setStep('review');
      trackEvent(ANALYTICS_EVENTS.ACCESS_LIST_DISCARDED, { upload_id: draft.upload_id });
    } catch (error) {
      toastError.api(error, 'Could not discard the draft');
    } finally {
      mutateSheets();
      setIsBusy(false);
    }
  };

  const handleTemplate = async () => {
    try {
      await downloadAccessTemplate();
      trackEvent(ANALYTICS_EVENTS.ACCESS_TEMPLATE_DOWNLOADED);
    } catch (error) {
      toastError.api(error, 'Could not download the template');
    }
  };

  // until the switch and the saved sheet are known, show a placeholder, not an empty first-time state
  if (isLoading || (enabled && sheetsLoading)) {
    return (
      <div className="bg-white border rounded-lg p-6 space-y-4" data-testid="row-access-loading">
        <Skeleton className="h-6 w-64" />
        <Skeleton className="h-4 w-full max-w-xl" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="bg-white border rounded-lg p-6" data-testid="row-access-card">
        <div className="flex items-start justify-between gap-6">
          <div>
            <h2 className="text-lg font-semibold">Enable Row Level Security</h2>
            <p className="text-sm text-muted-foreground mt-1">
              Restrict the data members can see on shared dashboards based on their assigned access
              rules. Members will have view-only access.
            </p>
            {docsUrl && (
              <a
                href={docsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sm font-medium text-primary hover:underline mt-1 inline-block"
                data-testid="row-access-docs-link"
              >
                Learn how it works
              </a>
            )}
          </div>
          <Switch
            id="row-access-switch"
            aria-label="Enable Row Level Security"
            data-testid="row-access-switch"
            checked={enabled}
            disabled={isLoading || isSaving}
            onCheckedChange={handleToggle}
          />
        </div>

        {enabled && (
          <div className="border-t mt-6 pt-6 space-y-4" data-testid="row-access-actions">
            <input
              ref={fileInput}
              id="row-access-file-input"
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              data-testid="row-access-file-input"
              onChange={(e) => handleFile(e.target.files?.[0])}
            />

            {sheets?.column_changes?.length > 0 && (
              <ColumnChangeWarning changes={sheets.column_changes} />
            )}

            {shown && (
              <FileRow
                upload={shown}
                isDraft={!!draft}
                actions={
                  live &&
                  !draft && (
                    <SavedFileActions
                      isBusy={isWorking}
                      busyLabel={busyLabel}
                      onDownload={handleTemplate}
                      onUpdateFile={() => fileInput.current?.click()}
                    />
                  )
                }
              />
            )}

            {!draft && !live && (
              <>
                <div className="flex gap-3">
                  <Button
                    variant="primary"
                    onClick={() => fileInput.current?.click()}
                    disabled={isWorking}
                    data-testid="row-access-upload-btn"
                  >
                    <Upload className="h-4 w-4 mr-2" />
                    {isWorking ? busyLabel : 'Upload CSV'}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={handleTemplate}
                    disabled={isWorking}
                    data-testid="row-access-template-btn"
                  >
                    DOWNLOAD TEMPLATE
                  </Button>
                </div>
                <p className="text-sm text-muted-foreground max-w-3xl">
                  The template already lists your organisation&apos;s members. Set what each member
                  can see, then upload the completed CSV to review the access rules before they go
                  live.
                </p>
              </>
            )}

            {isReviewing && (
              <p className="text-sm text-muted-foreground" data-testid="row-access-reviewing">
                Checking your sheet against your data. This can take a minute; you can leave this
                page and come back.
              </p>
            )}

            {isInviting && (
              <p className="text-sm text-muted-foreground" data-testid="row-access-inviting">
                Sending invites to the new people on the list. Uploading is paused until this
                finishes; you can leave this page and come back.
              </p>
            )}

            {blockingErrors.length > 0 && (
              <div
                className="mt-4 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm"
                data-testid="row-access-blocking-errors"
              >
                <div className="flex items-center gap-2 font-medium text-destructive">
                  <TriangleAlert className="h-4 w-4" />
                  The file was not saved. Fix these and upload again:
                </div>
                <ul className="mt-2 list-disc pl-6 space-y-1">
                  {blockingErrors.map((err) => (
                    <li key={err.message}>{err.message}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      {enabled && shown && step === 'members' && draft ? (
        <MemberList uploadId={draft.upload_id} isDraft />
      ) : (
        enabled && shown && <AccessListReview key={shown.upload_id} upload={shown} />
      )}

      {/* once saved, who sees what stays visible under the review */}
      {enabled && live && !draft && <MemberList uploadId={live.upload_id} isDraft={false} />}

      {enabled && draft && (
        <DraftFooter
          step={step}
          isBusy={isWorking}
          onDiscard={() => setConfirmDiscardOpen(true)}
          onUpdateFile={() => fileInput.current?.click()}
          onAccept={() => setStep('members')}
          onBack={() => setStep('review')}
          onSave={handleSave}
        />
      )}

      <ConfirmationDialog
        open={confirmOffOpen}
        onOpenChange={setConfirmOffOpen}
        title="Turn off row level security?"
        description="Every member will see all rows on shared dashboards again. Your configuration file is kept, so you can turn it back on later."
        confirmText="Turn off"
        type="warning"
        onConfirm={() => saveEnabled(false)}
      />

      <ConfirmationDialog
        open={confirmDiscardOpen}
        onOpenChange={setConfirmDiscardOpen}
        title="Discard this upload?"
        description={
          live
            ? 'The uploaded file and its review will be removed. Your saved list stays as it is.'
            : 'The uploaded file and its review will be removed. No access rules have been applied yet.'
        }
        confirmText="Discard"
        type="warning"
        onConfirm={handleDiscard}
      />
    </div>
  );
}
