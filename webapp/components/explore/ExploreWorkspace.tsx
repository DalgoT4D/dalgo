'use client';

import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SWRConfig } from 'swr';
import { Database, Download, Loader2, SquareTerminal, Table2, X } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { downloadTableCSV } from '@/hooks/api/useWarehouse';
import { manualCacheEvents } from '@/stores/exploreCache';
import { SQL_TAB, useExploreStore, type OpenTable } from '@/stores/exploreStore';
import { ExploreTab } from '@/constants/explore';
import { FEATURES } from '@/constants/analytics';
import { trackFeatureView } from '@/lib/analytics';
import { toastError } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { PERMISSIONS, useRbac } from '@/lib/rbac';
import type { WarehouseTable } from '@/types/explore';
import { StatisticsPane } from './StatisticsPane';
import { TableViewTabs } from './TableViewTabs';
import { TablePreview } from './TablePreview';
import { GridToolbar } from './GridToolbar';
import { SqlEditor } from './SqlEditor';

interface Props {
  org: string;
  tables: WarehouseTable[];
  showStatistics: boolean;
}

export function ExploreWorkspace({ org, tables, showStatistics }: Props) {
  const { hasPermission } = useRbac();
  const canExecuteSql = hasPermission(PERMISSIONS.CAN_EXECUTE_EXPLORE_SQL);
  const openTables = useExploreStore((s) => s.openTables);
  const activeTableKey = useExploreStore((s) => s.activeTableKey);
  const selectedTable = useExploreStore((s) => s.selectedTable);
  const focusTab = useExploreStore((s) => s.focusTab);
  const closeTable = useExploreStore((s) => s.closeTable);
  const tabs = openTables.filter((tab) => tab.org === org);
  const sqlOpen = canExecuteSql && activeTableKey === SQL_TAB;
  const visibleTab = !canExecuteSql && activeTableKey === SQL_TAB ? '' : activeTableKey;
  // Closing a table already updates selectedTable to its neighbor. Use that
  // same open tab for both the insert shortcut and the return destination.
  const returnTab = tabs.find(
    (tab) => tab.schema === selectedTable?.schema && tab.table === selectedTable.table
  );
  const context = useMemo(
    () =>
      selectedTable &&
      tables.find((t) => t.schema === selectedTable.schema && t.name === selectedTable.table),
    [tables, selectedTable]
  );
  const list = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);

  useLayoutEffect(() => {
    const trigger = list.current?.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"], [aria-pressed="true"]'
    );
    // Reveal the close button too when the selected tab is beyond the strip.
    const target = trigger?.closest<HTMLElement>('[data-table-tab]') ?? trigger;
    target?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (restoreFocus.current) {
      (trigger ?? document.getElementById('project-tree-search'))?.focus();
      restoreFocus.current = false;
    }
  }, [activeTableKey, tabs.length]);

  const close = (key: string) => {
    restoreFocus.current = true;
    closeTable(key);
  };

  return (
    <Tabs value={visibleTab} onValueChange={focusTab} className="min-h-0 flex-1 gap-0">
      <div
        ref={list}
        className="flex h-12 w-full shrink-0 items-center bg-explore-bar shadow-[inset_0_-1px_0] shadow-primary/15"
      >
        <TabsList
          aria-label="Open tables"
          className="h-full min-w-0 flex-1 justify-start overflow-x-auto rounded-none bg-transparent p-0 thin-scrollbar"
        >
          {tabs.map(({ key, schema, table }) => (
            <div
              key={key}
              data-table-tab=""
              className={cn(
                'group flex h-full shrink-0 items-center border-r border-t-2 pr-1.5',
                activeTableKey === key
                  ? 'border-t-teal-600 bg-white'
                  : 'border-t-transparent hover:bg-primary/10'
              )}
            >
              <TabsTrigger
                value={key}
                title={`${schema}.${table}`}
                data-testid={`explore-tab-${schema}.${table}`}
                onKeyDown={(event) => {
                  if (event.key === 'Delete') {
                    event.preventDefault();
                    close(key);
                  }
                }}
                className="h-full max-w-56 rounded-none bg-transparent px-3 text-teal-900 data-[state=active]:bg-transparent data-[state=active]:text-teal-800 data-[state=active]:shadow-none"
              >
                <Table2 />
                <span className="truncate">
                  <span className="font-normal text-teal-700">{schema}.</span>
                  {table}
                </span>
              </TabsTrigger>
              <Button
                size="icon"
                variant="ghost"
                className="size-6 text-teal-700"
                aria-label={`Close ${schema}.${table}`}
                data-testid={`close-${schema}.${table}`}
                onClick={() => close(key)}
              >
                <X className="size-3.5" />
              </Button>
            </div>
          ))}
        </TabsList>
        {canExecuteSql && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            id="explore-sql-toggle"
            aria-controls="explore-sql-panel"
            aria-pressed={sqlOpen}
            title={sqlOpen ? 'Hide SQL editor and keep your query' : 'Show SQL editor'}
            data-testid="explore-sql-tab"
            onClick={() => focusTab(sqlOpen ? (returnTab?.key ?? '') : SQL_TAB)}
            className="mx-2 border border-teal-200 bg-white text-teal-800 transition-none hover:bg-teal-50 hover:text-teal-900 aria-pressed:bg-teal-700 aria-pressed:text-white aria-pressed:hover:bg-teal-800"
          >
            <SquareTerminal /> SQL editor
            {sqlOpen && <X className="size-3.5" aria-hidden="true" />}
          </Button>
        )}
      </div>

      {!visibleTab && (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
          <Database className="size-10 text-teal-600" strokeWidth={1.4} />
          <p className="text-lg font-semibold">Explore your warehouse</p>
          <p className="text-sm text-muted-foreground">
            Select a table from the sidebar{canExecuteSql ? ' or open the SQL editor' : ''}.
          </p>
        </div>
      )}
      {/* Keep requests and viewport state alive. Only the visible table renders a grid. */}
      {tabs.map((tab) => (
        <TabsContent
          key={tab.key}
          value={tab.key}
          forceMount
          className="min-h-0 data-[state=inactive]:hidden"
        >
          <TablePanel
            tab={tab}
            active={activeTableKey === tab.key}
            warehouseDialect={tables[0]?.warehouse_dialect}
            showStatistics={showStatistics}
          />
        </TabsContent>
      ))}
      {canExecuteSql && (
        <TabsContent
          value={SQL_TAB}
          forceMount
          role="region"
          id="explore-sql-panel"
          aria-labelledby="explore-sql-toggle"
          className="min-h-0 data-[state=inactive]:hidden"
        >
          <SqlEditor
            org={org}
            qualifiedName={returnTab ? context?.qualified_name : undefined}
            active={sqlOpen}
          />
        </TabsContent>
      )}
    </Tabs>
  );
}

const TablePanel = memo(function TablePanel({
  tab,
  active,
  showStatistics,
  warehouseDialect,
}: {
  tab: OpenTable;
  active: boolean;
  showStatistics: boolean;
  warehouseDialect?: WarehouseTable['warehouse_dialect'];
}) {
  const updateTable = useExploreStore((state) => state.updateTable);
  const cache = useMemo(
    () => ({ ...manualCacheEvents, provider: () => tab.countScope }),
    [tab.countScope]
  );
  const [downloading, setDownloading] = useState(false);
  const pane = showStatistics ? tab.pane : ExploreTab.PREVIEW;
  const [statisticsTools, setStatisticsTools] = useState<HTMLDivElement | null>(null);
  const [visitedStatistics, setVisitedStatistics] = useState(pane === ExploreTab.STATISTICS);

  async function download() {
    setDownloading(true);
    try {
      await downloadTableCSV(tab.schema, tab.table);
    } catch (error) {
      toastError.load(error, 'CSV');
    } finally {
      setDownloading(false);
    }
  }

  return (
    <SWRConfig value={cache}>
      <Tabs
        className="h-full gap-0"
        value={pane}
        onValueChange={(value) => {
          if (value === ExploreTab.STATISTICS) setVisitedStatistics(true);
          updateTable(tab.key, { pane: value as ExploreTab });
          trackFeatureView(FEATURES.EXPLORE, { tab: value });
        }}
      >
        {active && (
          <div
            data-testid="table-toolbar"
            className="@container flex h-12 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-primary/15 px-3 thin-scrollbar"
          >
            <TableViewTabs showStatistics={showStatistics} />
            {showStatistics && (
              <div
                ref={setStatisticsTools}
                className={cn(
                  'flex flex-1 items-center justify-between gap-3',
                  pane !== ExploreTab.STATISTICS && 'hidden'
                )}
              />
            )}
            {pane === ExploreTab.PREVIEW && (
              <>
                <GridToolbar tab={tab} />
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={download}
                  disabled={downloading}
                  data-testid="explore-download"
                  aria-label="Download CSV"
                  title="Download the entire table, including hidden columns and rows outside the filters"
                  className="border border-primary/25 text-[13px] text-teal-800 hover:bg-primary/10 hover:text-teal-900"
                >
                  {downloading ? <Loader2 className="animate-spin" /> : <Download />}{' '}
                  <span className="hidden @[590px]:inline">Download CSV</span>
                </Button>
              </>
            )}
          </div>
        )}
        <TabsContent
          value={ExploreTab.PREVIEW}
          forceMount
          className="flex min-h-0 flex-col data-[state=inactive]:hidden"
        >
          {((active && pane === ExploreTab.PREVIEW) || tab.resumeOffset === undefined) && (
            <TablePreview
              tab={tab}
              active={active && pane === ExploreTab.PREVIEW}
              warehouseDialect={warehouseDialect}
            />
          )}
        </TabsContent>
        {showStatistics && (visitedStatistics || pane === ExploreTab.STATISTICS) && (
          <TabsContent
            forceMount
            value={ExploreTab.STATISTICS}
            className="min-h-0 overflow-hidden data-[state=inactive]:hidden"
          >
            <StatisticsPane
              active={active && pane === ExploreTab.STATISTICS}
              schema={tab.schema}
              table={tab.table}
              org={tab.org}
              tools={statisticsTools}
            />
          </TabsContent>
        )}
      </Tabs>
    </SWRConfig>
  );
});
