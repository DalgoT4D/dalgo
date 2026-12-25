import { apiPost } from '@/lib/api';
import type { ExploreResult } from '@/types/explore';

// Mirror the warehouse CSV serializer. Preserve precision for numeric values
// the API encodes as strings, and quote potentially active spreadsheet text.
function csvField(value: unknown, type?: string) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (typeof value === 'string') {
    const numeric =
      /^(bigint|int\d*|numeric|bignumeric|decimal|float\d*|double precision|real)\b/i.test(
        type ?? ''
      ) && /^[-+]?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(value);
    if (!numeric && (/^[\t\r\n]/.test(value) || /^\s*[=+@-]/.test(value))) text = "'" + text;
  }
  return /[",\n\r]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function completeResultsCsv({ columns, rows }: ExploreResult) {
  const header = columns.map((col) => csvField(col.name)).join(',');
  return (
    [
      header,
      ...rows.map((row) => columns.map((col, i) => csvField(row[i], col.data_type)).join(',')),
    ].join('\r\n') + '\r\n'
  );
}

export async function downloadQueryCsv(
  result: ExploreResult,
  sql: string,
  org: string,
  signal: AbortSignal
) {
  if (result.truncated && !result.export_token)
    throw new Error('Run this query again to download all results.');
  const blob: Blob = result.truncated
    ? await apiPost(
        '/api/warehouse/explore/query/download',
        { sql, export_token: result.export_token },
        { responseType: 'blob', expectedOrg: org, signal }
      )
    : new Blob([completeResultsCsv(result)], { type: 'text/csv;charset=utf-8' });
  if (signal.aborted) return;
  if (localStorage.getItem('selectedOrg') !== org)
    throw new Error('Organization changed. Reopen Explore to continue.');
  if (!blob.type.toLowerCase().startsWith('text/csv'))
    throw new Error('Unexpected response. Please retry the download.');
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.download = 'query-results.csv';
  link.href = url;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Allow the browser to start the download before releasing its object URL.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
