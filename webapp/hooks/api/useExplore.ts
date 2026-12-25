'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiPost } from '@/lib/api';
import { resultWindow, type PreviewSnapshot } from '@/stores/exploreCache';
import { useExploreStore, type OpenTable } from '@/stores/exploreStore';
import type { ExplorePagePosition, ExplorePreviewRequest, ExploreResult } from '@/types/explore';

type Query = { sql: string } | Omit<ExplorePreviewRequest, 'cursor' | 'offset' | 'page_token'>;
type PageRequest = {
  body: Query & ExplorePagePosition;
  kind: 'initial' | 'next' | 'previous' | 'jump';
  align?: boolean;
  target?: number;
  jobFetchedAt?: number;
};
type VisibleRows = { first: number; end: number };
type Failure = {
  message: string;
  restart: boolean;
  denied: boolean;
  request: PageRequest;
};
export type ScrollTarget = { offset: number; highlight?: boolean };

function acceptPrefetch(
  next: PreviewSnapshot,
  previous: PreviewSnapshot,
  visible?: VisibleRows
): PreviewSnapshot {
  // A single wide page cannot coexist with its neighbor. Advance manually.
  if (next.pages.length === 1) return { ...previous, manual: true };
  if (!visible || next.pages.length > previous.pages.length) return next;
  // A user may scroll to the opposite end while a prefetch is in flight.
  // Discard the late page if accepting it would remove any visible rows.
  const { offset, rows } = next.result;
  if (visible.first >= offset && visible.end <= offset + rows.length) return next;
  const prior = previous.result;
  const allVisible =
    visible.first === prior.offset && visible.end === prior.offset + prior.rows.length;
  return allVisible ? { ...previous, manual: true } : previous;
}

function acceptPage(
  { body, kind, target, align, jobFetchedAt }: PageRequest,
  data: ExploreResult,
  previous?: PreviewSnapshot,
  visible?: VisibleRows
): PreviewSnapshot {
  const continuation = kind === 'next' || kind === 'previous';
  const originalReceipt = previous?.result.export_token;
  const page =
    kind === 'jump' && data.truncated && !data.export_token && originalReceipt
      ? { ...data, export_token: originalReceipt }
      : data;
  const fetchedAt = body.page_token ? (previous?.fetchedAt ?? jobFetchedAt) : undefined;
  const next = continuation
    ? resultWindow(page, Date.now(), previous, kind)
    : resultWindow(page, fetchedAt ?? Date.now());
  // A filtered result may end partway through the adjacent page. Validate the
  // exact requested row before changing the window, inspector or viewport.
  if (
    (kind === 'jump' && !data.rows.length) ||
    (target !== undefined && (target < data.offset || target >= data.offset + data.rows.length))
  ) {
    throw new Error('No row at that position. Try a smaller row number.');
  }
  return continuation && !align && previous ? acceptPrefetch(next, previous, visible) : next;
}

// Each table/query owns a single request and a bounded, contiguous window.
// SQL pagination always uses the submitted statement, never the edited draft.
export function useExploreResults(org: string, query: Query, initial?: PreviewSnapshot) {
  const [snapshot, setSnapshot] = useState<PreviewSnapshot>(initial);
  const [error, setError] = useState<Failure>();
  const [loading, setLoading] = useState(false);
  const [scrollTarget, setScrollTarget] = useState<ScrollTarget>();
  const [pageOffset, setPageOffset] = useState(initial?.result.offset ?? 0);
  const pending = useRef<AbortController | null>(null);
  const visible = useRef<VisibleRows>(undefined);
  const onVisibleRows = useCallback((first: number, end: number) => {
    visible.current = { first, end };
  }, []);

  useEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
    },
    []
  );

  const read = useCallback(
    async (request: PageRequest, previous?: PreviewSnapshot) => {
      if (pending.current) return;
      const controller = new AbortController();
      pending.current = controller;
      const { body, kind, align, target } = request;
      const path = 'sql' in body ? 'query' : 'preview';
      if (kind === 'initial') {
        visible.current = undefined;
        setSnapshot(undefined);
        setScrollTarget(undefined);
        setPageOffset(0);
      }
      setError(undefined);
      setLoading(true);
      try {
        const { data }: { data: ExploreResult } = await apiPost(
          `/api/warehouse/explore/${path}`,
          body,
          { signal: controller.signal, expectedOrg: org }
        );
        if (controller.signal.aborted) return;
        setSnapshot(acceptPage(request, data, previous, visible.current));
        if (align) {
          // The old range belongs to the previous position until the grid measures again.
          visible.current = undefined;
          setScrollTarget({
            offset: target ?? data.offset,
            highlight: target !== undefined || kind === 'jump',
          });
          setPageOffset(data.offset);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        const status = err instanceof Error && 'status' in err ? err.status : undefined;
        if (status === 403) useExploreStore.getState().clearClosed();
        if (status === 403 || status === 409) setSnapshot(undefined);
        setError({
          message: err instanceof Error ? err.message : 'Couldn’t load results. Try again.',
          restart: status === 409,
          denied: status === 403,
          request,
        });
      } finally {
        if (!controller.signal.aborted) {
          pending.current = null;
          setLoading(false);
        }
      }
    },
    [org]
  );

  const run = useCallback(
    (body: Query, resume?: Pick<OpenTable, 'resumeOffset' | 'resumeJob'>) => {
      const { resumeOffset, resumeJob } = resume ?? {};
      if ('sql' in body || (!resumeOffset && !resumeJob)) return read({ body, kind: 'initial' });
      return read({
        body: {
          ...body,
          offset: resumeOffset ?? 0,
          ...(resumeJob && { page_token: resumeJob.token }),
        },
        kind: resumeOffset ? 'jump' : 'initial',
        align: !!resumeOffset,
        jobFetchedAt: resumeJob?.fetchedAt,
      });
    },
    [read]
  );
  const result = snapshot?.result;
  const pages = snapshot?.pages ?? [];
  const index = Math.max(
    0,
    pages.findIndex((page) => page.offset === pageOffset)
  );
  const goTo = (offset: number, highlight = false) => {
    if (pending.current || !result) return;
    setError(undefined);
    if (offset >= result.offset && offset < result.offset + result.rows.length) {
      setScrollTarget({ offset, highlight });
    } else {
      const token = result.page_token;
      const end = result.offset + result.rows.length;
      const forward = offset >= end;
      const cursor = forward ? result.next_cursor : result.previous_cursor;
      const distance = forward ? offset - end + 1 : result.offset - offset;
      // Seeking a neighboring PostgreSQL page can use the existing boundary
      // instead of scanning a deep offset. BigQuery jumps within its saved job.
      if (!token && cursor && distance <= result.page_size) {
        void read(
          {
            body: { ...query, cursor },
            kind: forward ? 'next' : 'previous',
            align: true,
            target: offset,
          },
          snapshot
        );
        return;
      }
      void read(
        {
          body: { ...query, offset, ...(token && { page_token: token }) },
          kind: 'jump',
          align: true,
          target: offset,
        },
        snapshot
      );
    }
  };

  const move = (kind: 'next' | 'previous', align: boolean) => {
    if (align) {
      const neighbor = pages[index + (kind === 'next' ? 1 : -1)];
      if (neighbor) return goTo(neighbor.offset);
    }
    const cursor = kind === 'next' ? result?.next_cursor : result?.previous_cursor;
    if (cursor) void read({ body: { ...query, cursor }, kind, align }, snapshot);
  };
  const auto = !loading && !error && !snapshot?.manual;
  return {
    result,
    snapshot,
    error,
    loading,
    run,
    retry: () => {
      if (error?.denied || error?.restart) void run(query);
      else if (error) void read(error.request, snapshot);
    },
    dismissError: () => setError(undefined),
    grid: {
      pages,
      scrollTarget,
      onPageChange: setPageOffset,
      onVisibleRows,
      onMore: auto && result?.next_cursor ? () => move('next', false) : undefined,
      onPrevious: auto && result?.previous_cursor ? () => move('previous', false) : undefined,
    },
    navigation: {
      manual: snapshot?.manual,
      // The arrow targets follow the viewport, but the label covers every
      // retained batch and stays fixed while scrolling within those rows.
      loadedRange: result?.rows.length
        ? { start: result.offset + 1, end: result.offset + result.rows.length }
        : undefined,
      loading,
      previous: index || result?.previous_cursor ? () => move('previous', true) : undefined,
      next: index < pages.length - 1 || result?.next_cursor ? () => move('next', true) : undefined,
      goToRow: (row: number) => goTo(row - 1, true),
    },
  };
}
