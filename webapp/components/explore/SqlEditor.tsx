'use client';

import { memo, useEffect, useRef, useState } from 'react';
import { Download, Loader2, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useExploreResults } from '@/hooks/api/useExplore';
import { ResultsGrid } from './ResultsGrid';
import { ResultNavigation } from './ResultNavigation';
import { gridFooter } from './gridStyles';
import { RowNumbersToggle } from './GridToolbar';
import { downloadQueryCsv } from './queryCsv';
import { useExploreStore } from '@/stores/exploreStore';

interface Props {
  org: string;
  qualifiedName?: string;
  active: boolean;
}

export const SqlEditor = memo(function SqlEditor({ org, qualifiedName, active }: Props) {
  const [sql, setSql] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [rowNumbers, setRowNumbers] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const download = useRef<AbortController | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const { result, loading, error, run, retry, grid, navigation } = useExploreResults(org, {
    sql: submitted,
  });
  useEffect(() => () => download.current?.abort(), []);

  async function exportResult() {
    if (!result || download.current) return;
    const controller = new AbortController();
    download.current = controller;
    setDownloading(true);
    setDownloadError('');
    try {
      await downloadQueryCsv(result, submitted, org, controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) {
        if (err instanceof Error && 'status' in err && err.status === 403)
          useExploreStore.getState().clearClosed();
        setDownloadError(
          err instanceof Error ? err.message : 'Couldn’t download results. Try again.'
        );
      }
    } finally {
      if (!controller.signal.aborted) {
        setDownloading(false);
        download.current = null;
      }
    }
  }

  function insertTable() {
    const input = editor.current;
    if (!input || !qualifiedName) return;
    const insertion = sql ? qualifiedName : `SELECT *\nFROM ${qualifiedName}\nLIMIT 100;`;
    input.setRangeText(insertion, input.selectionStart, input.selectionEnd, 'end');
    setSql(input.value);
    input.focus();
  }

  function submit() {
    if (!sql.trim() || loading || downloading) return;
    // Editing the text area never changes which statement a visible result belongs to.
    setSubmitted(sql);
    setDownloadError('');
    void run({ sql });
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-12 shrink-0 items-center gap-3 border-b px-3">
        <span className="shrink-0 text-xs text-muted-foreground">Read-only SQL</span>
        {qualifiedName && (
          <Button
            variant="ghost"
            size="sm"
            className="min-w-0 shrink bg-slate-100 font-mono text-xs"
            title="Insert table into query"
            data-testid="insert-table"
            onClick={insertTable}
          >
            <span className="truncate">{qualifiedName}</span>
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          data-testid="run-query"
          className="ml-auto"
          disabled={!sql.trim() || loading || downloading}
          onClick={submit}
          title="Run query (Ctrl or ⌘ + Enter)"
        >
          {loading && !result ? (
            <Loader2 className="animate-spin" />
          ) : (
            <Play className="size-3.5" />
          )}
          {loading && !result ? 'Running…' : 'Run'}
          <kbd className="hidden text-[11px] opacity-85 lg:inline">⌘ / Ctrl ↵</kbd>
        </Button>
      </div>
      <Textarea
        ref={editor}
        value={sql}
        onChange={(event) => setSql(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            submit();
          }
        }}
        className="h-36 max-h-[60%] min-h-20 shrink-0 resize-y rounded-none border-0 border-b bg-slate-50 px-4 py-3 font-mono! text-sm leading-6 shadow-none field-sizing-fixed focus-visible:ring-1 focus-visible:ring-inset"
        placeholder="Enter one SELECT statement…"
        aria-label="SQL statement"
        data-testid="sql-statement"
        spellCheck={false}
        maxLength={50000}
      />
      {error && (
        <div
          className="flex items-center gap-3 border-b bg-red-50 px-4 py-3 text-sm text-destructive"
          role="alert"
        >
          {error.message}
          {(result || error.restart) && (
            <Button size="sm" variant="outline" onClick={retry} data-testid="sql-retry">
              {error.restart ? 'Rerun last query' : 'Retry'}
            </Button>
          )}
        </div>
      )}
      {result && (
        <>
          <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-3 border-b border-primary/15 px-3 py-1 text-teal-900">
            <span className="text-sm font-semibold">Results</span>
            {sql !== submitted && (
              <span className="text-xs text-slate-600" data-testid="sql-edited">
                Last run · Editor has changes
              </span>
            )}
            <div className="ml-auto">
              <RowNumbersToggle checked={rowNumbers} onChange={setRowNumbers} />
            </div>
            <Button
              size="sm"
              variant="ghost"
              data-testid="download-results"
              onClick={exportResult}
              disabled={downloading}
              title={
                result.truncated
                  ? 'Rerun the last successful query to download every result'
                  : 'Download the displayed results'
              }
              className="border border-primary/25 text-[13px] text-teal-800 hover:bg-primary/10"
            >
              {downloading ? <Loader2 className="animate-spin" /> : <Download />}
              {downloading ? 'Preparing CSV…' : 'Download results CSV'}
            </Button>
          </div>
          {downloadError && (
            <div role="alert" className="border-b bg-red-50 px-4 py-2 text-sm text-destructive">
              {downloadError}
            </div>
          )}
          <ResultsGrid result={result} active={active} rowNumbers={rowNumbers} {...grid} />
        </>
      )}
      <SqlStatus result={result} loading={loading} error={error} navigation={navigation} />
    </div>
  );
});

function SqlStatus({
  result,
  loading,
  error,
  navigation,
}: Pick<ReturnType<typeof useExploreResults>, 'result' | 'loading' | 'error' | 'navigation'>) {
  return (
    <div role="status" data-testid="sql-status" className={gridFooter + ' @container'}>
      {loading && !result && 'Running query…'}
      {result &&
        (result.truncated ? (
          <>
            <span className="font-semibold tabular-nums">
              {result.rows.length.toLocaleString()} {result.rows.length === 1 ? 'row' : 'rows'}{' '}
              loaded
            </span>
            {typeof result.total_rows === 'number' && (
              <span className="tabular-nums">{result.total_rows.toLocaleString()} rows total</span>
            )}
            <span className="hidden @[750px]:inline">CSV reruns the query for all rows.</span>
            <div className="ml-auto flex items-center gap-2">
              {loading ? (
                <Loader2 className="size-3.5 animate-spin" aria-label="Loading rows" />
              ) : (
                !error &&
                (result.next_cursor
                  ? navigation.manual
                    ? 'Next page for more'
                    : 'Scroll for more'
                  : 'End of results')
              )}
              <ResultNavigation id="sql" total={result.total_rows} {...navigation} />
            </div>
          </>
        ) : (
          `${result.rows.length.toLocaleString()} ${result.rows.length === 1 ? 'row' : 'rows'} returned`
        ))}
      {!loading && !result && !error && 'Run a query to see results here.'}
    </div>
  );
}
