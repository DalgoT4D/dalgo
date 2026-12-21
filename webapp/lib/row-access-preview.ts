// Row access preview: an Admin opens a dashboard as a Member would see it.
// The page URL carries the person (and the unsaved upload, when previewing one);
// every API request from that page then sends them as headers.

export const PREVIEW_PARAM = 'previewAs';
export const PREVIEW_DRAFT_PARAM = 'draft';
export const PREVIEW_EMAIL_PARAM = 'previewEmail';

const PREVIEW_HEADER = 'X-Row-Access-Preview';
const DRAFT_HEADER = 'X-Row-Access-Draft';

export interface RowAccessPreview {
  orguserId: string;
  draftUploadId: string | null;
  email: string | null;
}

export function getRowAccessPreview(): RowAccessPreview | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const orguserId = params.get(PREVIEW_PARAM);
  if (!orguserId) return null;
  return {
    orguserId,
    draftUploadId: params.get(PREVIEW_DRAFT_PARAM),
    email: params.get(PREVIEW_EMAIL_PARAM),
  };
}

export function rowAccessPreviewHeaders(): Record<string, string> {
  const preview = getRowAccessPreview();
  if (!preview) return {};
  return {
    [PREVIEW_HEADER]: preview.orguserId,
    ...(preview.draftUploadId ? { [DRAFT_HEADER]: preview.draftUploadId } : {}),
  };
}

export function rowAccessPreviewUrl(
  dashboardId: number,
  orguserId: number,
  email: string,
  draftUploadId: number | null
): string {
  const params = new URLSearchParams({
    [PREVIEW_PARAM]: String(orguserId),
    [PREVIEW_EMAIL_PARAM]: email,
  });
  if (draftUploadId) params.set(PREVIEW_DRAFT_PARAM, String(draftUploadId));
  return `/dashboards/${dashboardId}/preview?${params.toString()}`;
}
