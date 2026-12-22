import type { State } from 'swr';
import type { ExploreResult } from '@/types/explore';
import type { OpenTable } from './exploreStore';

export const PREVIEW_TTL = 5 * 60_000;
const MAX_CLOSED_TABLES = 5;
const MAX_CLOSED_BYTES = 16 * 1024 * 1024;
const MAX_PAGES = 5;
const MAX_ROWS = 5_000;
const MAX_BYTES = 12 * 1024 * 1024;

// Tabs and metric jobs refresh explicitly or by polling. SWR installs window
// listeners for every provider even when the hooks disable revalidation.
// Only the workspace needs to listen for reconnects to refresh flags and grants.
export const manualCacheEvents = {
  initFocus: (): void => undefined,
  initReconnect: (): void => undefined,
};

export type PageBoundary = Pick<ExploreResult, 'offset' | 'previous_cursor' | 'next_cursor'> & {
  length: number;
  bytes: number;
};

export interface PreviewSnapshot {
  result: ExploreResult;
  pages: PageBoundary[];
  fetchedAt: number;
  bytes: number;
  manual?: boolean;
}

// Only the flattened array owns rows. The small boundary list retains the
// cursors needed to read back a page once it falls off either end.
export function resultWindow(
  page: ExploreResult,
  fetchedAt: number,
  previous?: PreviewSnapshot,
  direction: 'next' | 'previous' = 'next'
): PreviewSnapshot {
  const { offset, next_cursor, previous_cursor, rows } = page;
  const length = rows.length;
  const bytes = JSON.stringify(page).length * 2;
  const boundary = { offset, next_cursor, previous_cursor, length, bytes };
  const wide = bytes * 2 > MAX_BYTES || length * 2 > MAX_ROWS;
  if (!previous) return { result: page, pages: [boundary], fetchedAt, bytes, manual: wide };

  const prior = previous.result;
  const forward = direction === 'next';
  const contiguous = forward
    ? offset === prior.offset + prior.rows.length
    : offset + length === prior.offset;
  const sameColumns =
    prior.columns.length === page.columns.length &&
    prior.columns.every(
      ({ name, data_type }, i) =>
        name === page.columns[i].name && data_type === page.columns[i].data_type
    );
  if (!contiguous || !length || !sameColumns) {
    throw Object.assign(new Error('The results changed. Reload to start again.'), { status: 409 });
  }
  const pages = forward ? [...previous.pages, boundary] : [boundary, ...previous.pages];
  let size = previous.bytes + bytes;
  let count = prior.rows.length + length;
  // An individual wide page is indivisible. Keep it on its own while open,
  // without making an oversized response eligible for the closed-tab cache.
  while (pages.length > 1 && (pages.length > MAX_PAGES || count > MAX_ROWS || size > MAX_BYTES)) {
    const discarded = forward ? pages.shift() : pages.pop();
    count -= discarded.length;
    size -= discarded.bytes;
  }
  const keep = count - length;
  return {
    result: {
      ...page,
      columns: prior.columns,
      rows: forward
        ? prior.rows.slice(prior.rows.length - keep).concat(rows)
        : rows.concat(prior.rows.slice(0, keep)),
      offset: pages[0].offset,
      previous_cursor: pages[0].previous_cursor,
      next_cursor: pages[pages.length - 1].next_cursor,
      truncated: page.truncated || prior.truncated,
      export_token: page.export_token ?? prior.export_token,
      page_token: page.page_token ?? prior.page_token,
      total_rows: page.total_rows ?? prior.total_rows,
    },
    pages,
    fetchedAt: previous.fetchedAt,
    bytes: size,
    manual: wide || pages.length === 1,
  };
}

// Each mounted table shares a count between Data and Statistics. Retain only a
// completed count on close, never in-flight requests or per-column statistics.
export class ExploreCountCache extends Map<string, State> {
  readonly controller = new AbortController();
  expiresAt = 0;

  constructor(readonly org: string) {
    super();
  }

  forReopen(now: number) {
    const next = new ExploreCountCache(this.org);
    if (this.expiresAt <= now) return next;
    for (const [key, state] of this) {
      if (
        key.startsWith('/api/warehouse/table_count/') &&
        state.data &&
        !state.error &&
        !state.isValidating
      ) {
        next.set(key, { data: state.data });
        next.expiresAt = this.expiresAt;
      }
    }
    return next;
  }
}

// Only the most recent view per closed table survives. Its lifetime starts
// with page one, so scrolling or repeatedly reopening cannot extend it.
export function freshPreviews(closed: OpenTable[], org: string, now: number) {
  return closed.filter(
    (tab) => tab.org === org && tab.preview && tab.preview.fetchedAt + PREVIEW_TTL > now
  );
}

export function rememberPreview(closed: OpenTable[], tab: OpenTable, now: number) {
  const recent = freshPreviews(closed, tab.org, now).filter((item) => item.key !== tab.key);
  if (
    !tab.preview ||
    tab.preview.fetchedAt + PREVIEW_TTL <= now ||
    tab.preview.result.rows.length > MAX_ROWS ||
    tab.preview.bytes > MAX_BYTES
  )
    return recent;

  recent.unshift({ ...tab, countScope: tab.countScope.forReopen(now) });
  let bytes = 0;
  const limit = recent.findIndex((item, index) => {
    bytes += item.preview.bytes;
    return index >= MAX_CLOSED_TABLES || bytes > MAX_CLOSED_BYTES;
  });
  return limit < 0 ? recent : recent.slice(0, limit);
}
