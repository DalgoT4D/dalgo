'use client';

import { useEffect, useRef } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { DashboardNativeView } from '@/components/dashboard/dashboard-native-view';
import { trackEvent } from '@/lib/analytics';
import { ANALYTICS_EVENTS } from '@/constants/analytics';
import { PREVIEW_DRAFT_PARAM, PREVIEW_EMAIL_PARAM } from '@/lib/row-access-preview';

// An Admin sees a dashboard as one Member would. Opened in a new tab from Settings → Row access;
// lib/api.ts sends the person from this URL with every request, so the backend scopes the data.
export default function RowAccessPreviewPage() {
  const params = useParams();
  const searchParams = useSearchParams();
  const dashboardId = parseInt(params.id as string);
  const email = searchParams.get(PREVIEW_EMAIL_PARAM) ?? '';
  const isDraft = !!searchParams.get(PREVIEW_DRAFT_PARAM);

  const trackedRef = useRef<number | null>(null);
  useEffect(() => {
    if (trackedRef.current === dashboardId) return;
    trackedRef.current = dashboardId;
    trackEvent(ANALYTICS_EVENTS.ROW_ACCESS_PREVIEW_OPENED, {
      dashboard_id: dashboardId,
      is_draft: isDraft,
    });
  }, [dashboardId, isDraft]);

  return (
    <div className="h-full flex flex-col">
      <div
        className="flex items-center justify-between gap-3 bg-amber-50 border-b border-amber-200 px-6 py-2 text-sm"
        data-testid="row-access-preview-banner"
      >
        <span>
          Previewing as <span className="font-medium">{email}</span> ·{' '}
          {isDraft ? 'Unsaved upload' : 'Saved list'}
        </span>
        <button
          type="button"
          onClick={() => window.close()}
          className="font-medium text-primary hover:underline"
          data-testid="row-access-preview-exit-btn"
        >
          Exit preview
        </button>
      </div>
      <div className="flex-1 min-h-0">
        {/* title, filters and tabs as the Member sees them; no toolbar and no links out of the preview */}
        <DashboardNativeView dashboardId={dashboardId} showMinimalHeader isRowAccessPreview />
      </div>
    </div>
  );
}
