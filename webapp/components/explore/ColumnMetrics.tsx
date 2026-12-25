'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { SWRConfig } from 'swr';
import { manualCacheEvents } from '@/stores/exploreCache';
import { requestTableMetrics, useTaskStatus } from '@/hooks/api/useWarehouse';
import { POLLING_INITIAL_DELAY } from '@/constants/explore';
import { TaskProgressStatus } from '@/constants/pipeline';
import type {
  BooleanStats,
  DatetimeStats,
  MetricsRequest,
  NumericStats,
  StringStats,
  TableStructure,
} from '@/types/explore';

export type TableSource = { schema: string; table: string; org?: string };
export type Metrics = (
  | NumericStats
  | StringStats
  | BooleanStats
  | DatetimeStats
  | {
      countNull: number;
      countDistinct: number | null;
    }
) & { count: number };

interface JobProps extends TableSource {
  name: string;
  refresh: boolean;
  filter?: MetricsRequest['filter'];
  report: (name: string, value: Metrics | null) => void;
}

// Every run has a different task URL. Scope polling to its job so repeated
// refreshes and date pages cannot accumulate task results in the tab cache.
const taskScope = { ...manualCacheEvents, provider: () => new Map() };

export function MetricJob(props: JobProps) {
  return (
    <SWRConfig value={taskScope}>
      <MetricPoller {...props} />
    </SWRConfig>
  );
}

function MetricPoller({ schema, table, org, name, refresh, filter, report }: JobProps): null {
  const [task, setTask] = useState<string | null>(null);
  const { data, error } = useTaskStatus(task, { org, refreshInterval: 2000 });
  const latest = data?.progress?.at(-1);

  useEffect(() => {
    let cancelled = false;
    let poll: ReturnType<typeof setTimeout>;
    // Wait for React Strict Mode's synchronous cleanup before submitting.
    const submit = setTimeout(async () => {
      try {
        const result = await requestTableMetrics(
          { db_schema: schema, db_table: table, column_name: name, filter, refresh },
          org
        );
        if (!cancelled) poll = setTimeout(() => setTask(result.task_id), POLLING_INITIAL_DELAY);
      } catch {
        if (!cancelled) report(name, null);
      }
    }, 0);
    const timeout = setTimeout(() => report(name, null), 120000);
    return () => {
      cancelled = true;
      clearTimeout(submit);
      clearTimeout(poll);
      clearTimeout(timeout);
    };
  }, [schema, table, org, name, refresh, filter, report]);

  useEffect(() => {
    if (!task) return;
    if (latest?.status === TaskProgressStatus.COMPLETED) {
      report(name, (latest.results as Metrics | undefined) ?? null);
    } else if (
      error ||
      latest?.status === TaskProgressStatus.FAILED ||
      latest?.status === TaskProgressStatus.ERROR
    ) {
      report(name, null);
    }
  }, [task, error, latest, name, report]);

  return null;
}

// Full-column statistics can scan the table several times. Keep the initial
// view metadata-only on big, wide, metered or unknown-size tables.
const AUTO_ROWS = 100_000;
const AUTO_COLUMNS = 40;
const CONCURRENCY = 3;

export function useColumnMetrics(
  structure: TableStructure | undefined,
  rows: number | undefined,
  active: boolean
) {
  const [results, setResults] = useState<Map<string, Metrics | null>>(new Map());
  const [requested, setRequested] = useState<Set<string>>(new Set());
  const [running, setRunning] = useState<string[]>([]);
  const [version, setVersion] = useState(0);
  const report = useCallback((name: string, value: Metrics | null) => {
    setResults((old) => new Map(old).set(name, value));
  }, []);

  const pending = useMemo(() => {
    const columns = structure?.columns ?? [];
    const automatic =
      structure?.dialect !== 'bigquery' &&
      rows !== undefined &&
      rows > 0 &&
      rows <= AUTO_ROWS &&
      columns.length <= AUTO_COLUMNS;
    const available = new Set(columns.filter((col) => col.translated_type).map((col) => col.name));
    return new Set(
      Array.from(automatic ? available : requested).filter(
        (name) => rows !== 0 && available.has(name) && !results.has(name)
      )
    );
  }, [structure, rows, results, requested]);

  // Finish jobs already submitted, but only fill slots on the visible pane.
  // A hidden tab must not keep starting more warehouse scans in the background.
  useEffect(() => {
    setRunning((current) => {
      const next = current.filter((name) => pending.has(name));
      if (active) {
        for (const name of pending) {
          if (next.length >= CONCURRENCY) break;
          if (!next.includes(name)) next.push(name);
        }
      }
      return next.length === current.length && next.every((name, i) => name === current[i])
        ? current
        : next;
    });
  }, [pending, active]);

  function calculate(name: string) {
    setRequested((old) => new Set(old).add(name));
    setResults((old) => {
      const next = new Map(old);
      next.delete(name);
      return next;
    });
  }

  function reset() {
    setRunning([]);
    setResults(new Map());
    setRequested(new Set());
    setVersion((old) => old + 1);
  }

  return {
    results,
    calculate,
    reset,
    version,
    report,
    pending,
    running,
  };
}
