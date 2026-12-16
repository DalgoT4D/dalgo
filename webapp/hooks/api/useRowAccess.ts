import useSWR from 'swr';
import { apiDelete, apiGet, apiGetBinary, apiPost, apiPut } from '@/lib/api';
import type {
  MemberEntry,
  RlsReviewProgress,
  RlsSheets,
  TableAccessStatus,
  UploadResponse,
} from '@/types/row-access';

const SHEETS_KEY = '/api/rls/sheets/';
const REVIEW_POLL_MS = 2000;

// polls the background review until it ends; returns its latest step
export function useRlsReview(taskId: string | null): RlsReviewProgress | null {
  const { data } = useSWR<{ progress: RlsReviewProgress[] }>(
    taskId ? `/api/tasks/${taskId}?hashkey=rls-review-${taskId}` : null,
    apiGet,
    {
      refreshInterval: (latest) => {
        const step = latest?.progress?.at(-1);
        return step && step.status !== 'running' ? 0 : REVIEW_POLL_MS;
      },
      revalidateOnFocus: false,
    }
  );
  return data?.progress?.at(-1) ?? null;
}

export function useRlsSheets(enabled: boolean) {
  const { data, error, isLoading, mutate } = useSWR<{ data: RlsSheets }>(
    enabled ? SHEETS_KEY : null,
    apiGet,
    { revalidateOnFocus: false }
  );
  return { sheets: data?.data, isLoading, isError: !!error, mutate };
}

// replaceUploadId swaps that draft for the new file, only if the new file passes the checks
export async function uploadAccessList(
  file: File,
  replaceUploadId?: number
): Promise<UploadResponse> {
  const formData = new FormData();
  formData.append('file', file);
  const query = replaceUploadId ? `?replace_upload_id=${replaceUploadId}` : '';
  return apiPut(`/api/rls/draft/${query}`, formData);
}

export async function saveAccessList(uploadId: number): Promise<{
  data: { emails_to_invite: string[]; invites_queued: boolean };
}> {
  return apiPost(`/api/rls/draft/${uploadId}/save/`, {});
}

export async function discardAccessList(uploadId: number): Promise<void> {
  return apiDelete(`/api/rls/draft/${uploadId}/`);
}

export async function downloadAccessTemplate(): Promise<void> {
  const blob = await apiGetBinary('/api/rls/template/');
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'access_list_template.csv';
  link.click();
  URL.revokeObjectURL(url);
}

export function useMemberList(uploadId: number | null) {
  const { data, error, isLoading } = useSWR<{ data: MemberEntry[] }>(
    uploadId ? `/api/rls/members/?upload_id=${uploadId}` : null,
    apiGet,
    { revalidateOnFocus: false }
  );
  return { members: data?.data, isLoading, isError: !!error };
}

// whether row access filters a table, for the chart-builder note
export function useTableAccessStatus(schemaName?: string, tableName?: string) {
  const params = new URLSearchParams({
    schema_name: schemaName ?? '',
    table_name: tableName ?? '',
  });
  const { data } = useSWR<{ data: TableAccessStatus }>(
    schemaName && tableName ? `/api/rls/table-status/?${params.toString()}` : null,
    apiGet,
    { revalidateOnFocus: false }
  );
  return data?.data;
}
