// components/explore/Explore.tsx
'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { SWRConfig } from 'swr';
import { useShallow } from 'zustand/react/shallow';
import { useAuthStore } from '@/stores/authStore';
import { Resizable } from 'react-resizable';
import { DocsLink } from '@/components/ui/docs-link';
import { SQL_TAB, useExploreStore } from '@/stores/exploreStore';
import { PREVIEW_TTL } from '@/stores/exploreCache';
import { useWarehouseTables, syncWarehouseTables } from '@/hooks/api/useWarehouse';
import { useFeatureFlags, FeatureFlagKeys } from '@/hooks/api/useFeatureFlags';
import { ProjectTree } from './ProjectTree';
import { tableNodeId } from './tableTree';
import { RowInspector, RowInspectorProvider } from './RowInspector';
import { toastError, toastSuccess } from '@/lib/toast';
import { ExploreWorkspace } from './ExploreWorkspace';
import { EXPLORE_DIMENSIONS } from '@/constants/explore';
import { Database } from 'lucide-react';
import { trackEvent } from '@/lib/analytics';
import { ANALYTICS_EVENTS } from '@/constants/analytics';

import 'react-resizable/css/styles.css';

export function Explore() {
  const org = useAuthStore((state) => state.selectedOrgSlug) ?? '';
  const scope = useAuthStore((state) => {
    const member = state.getCurrentOrgUser();
    return JSON.stringify([
      state.selectedOrgSlug,
      state.isAuthenticated,
      member?.user_id,
      member?.active,
      member?.new_role_slug,
      member?.permissions?.map((permission) => permission.slug).sort(),
    ]);
  });
  // A new identity or permission set gets a fresh workspace and SWR provider.
  return (
    <SWRConfig key={scope} value={{ provider: () => new Map() }}>
      <ExplorePage org={org} />
    </SWRConfig>
  );
}

function ExplorePage({ org }: { org: string }) {
  // Loading more rows or resizing a column doesn't change the table directory.
  const selectedTable = useExploreStore((s) =>
    s.activeTableKey === SQL_TAB ? null : s.selectedTable
  );
  const openTableIds = useExploreStore(
    useShallow((s) =>
      s.openTables.filter((tab) => tab.org === org).map((tab) => tableNodeId(tab.schema, tab.table))
    )
  );
  const openTable = useExploreStore((s) => s.openTable);
  const sidebarWidth = useExploreStore((s) => s.sidebarWidth);
  const setSidebarWidth = useExploreStore((s) => s.setSidebarWidth);
  const closedTables = useExploreStore((s) => s.closedTables);
  const pruneClosed = useExploreStore((s) => s.pruneClosed);
  const workspaceRevision = useExploreStore((s) => s.workspaceRevision);
  const reset = useExploreStore((s) => s.reset);

  const [isSyncing, setIsSyncing] = useState(false);
  const {
    data: tables,
    error: tableError,
    isLoading: tablesLoading,
    mutate: mutateTables,
  } = useWarehouseTables();
  const { isFeatureFlagEnabled, isLoading: flagsLoading, error: flagsError } = useFeatureFlags();
  const showStatisticsTab = isFeatureFlagEnabled(FeatureFlagKeys.DATA_STATISTICS);

  useLayoutEffect(() => () => reset(), [reset]);

  // Expire closed snapshots even if the workspace is idle. Reopening also
  // checks the clock in case a background tab delayed this timer.
  useEffect(() => {
    if (!closedTables?.length) return undefined;
    const expires = Math.min(...closedTables.map((tab) => tab.preview.fetchedAt)) + PREVIEW_TTL;
    const timer = setTimeout(pruneClosed, Math.max(0, expires - Date.now()));
    return () => clearTimeout(timer);
  }, [closedTables, pruneClosed]);

  const discovery = useRef<{ scope?: string; names: Set<string> }>(undefined);
  useLayoutEffect(() => {
    if (
      tableError?.status === 403 ||
      (flagsError && 'status' in flagsError && flagsError.status === 403)
    ) {
      discovery.current = undefined;
      reset();
      return;
    }
    if (!tables) return;
    const scope = tables[0]?.warehouse_scope;
    const names = new Set(tables.map(({ schema, name }) => tableNodeId(schema, name)));
    const previous = discovery.current;
    if (
      previous &&
      (previous.scope !== scope || [...previous.names].some((name) => !names.has(name)))
    ) {
      reset();
    }
    discovery.current = { scope, names };
  }, [tables, tableError, flagsError, reset]);

  const handleTableSelect = useCallback(
    (schema: string, table: string) => {
      openTable(org, schema, table);
      trackEvent(ANALYTICS_EVENTS.EXPLORE_TABLE_PREVIEWED);
    },
    [openTable, org]
  );

  const handleSync = useCallback(async () => {
    setIsSyncing(true);
    try {
      const freshTables = await syncWarehouseTables();
      mutateTables(freshTables, false);
      toastSuccess.generic('Tables synced with warehouse');
      trackEvent(ANALYTICS_EVENTS.EXPLORE_SYNCED);
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 403) reset();
      toastError.load(error, 'warehouse tables');
    } finally {
      setIsSyncing(false);
    }
  }, [mutateTables, reset]);

  const handleResize = useCallback(
    (_event: React.SyntheticEvent, { size }: { size: { width: number; height: number } }) => {
      setSidebarWidth(size.width);
    },
    [setSidebarWidth]
  );

  if (flagsLoading)
    return (
      <div role="status" className="p-6 text-sm">
        Loading Explore…
      </div>
    );
  if (flagsError)
    return (
      <div role="alert" className="p-6 text-sm">
        Couldn’t load Explore settings. Refresh to try again.
      </div>
    );

  return (
    <div data-ph-mask className="ph-no-capture sentry-block h-full flex flex-col bg-white">
      {/* Main Content Area */}
      <RowInspectorProvider key={workspaceRevision}>
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {/* Resizable Sidebar */}
          <Resizable
            width={sidebarWidth}
            height={0}
            onResize={handleResize}
            minConstraints={[EXPLORE_DIMENSIONS.SIDEBAR_MIN_WIDTH, 0]}
            maxConstraints={[EXPLORE_DIMENSIONS.SIDEBAR_MAX_WIDTH, 0]}
            handle={
              <div className="absolute right-0 top-0 h-full w-1 cursor-col-resize bg-border hover:bg-primary/50 transition-colors" />
            }
            axis="x"
          >
            <div
              className="relative h-full flex flex-col shrink-0 border-r bg-white"
              style={{ width: sidebarWidth }}
            >
              <div className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
                <Database className="size-4 text-teal-700" />
                <DocsLink path="/data/explore">
                  <h1
                    className="text-lg font-semibold tracking-tight"
                    data-testid="explore-page-title"
                  >
                    Explore
                  </h1>
                </DocsLink>
              </div>
              {tableError && (
                <p className="mx-3 mt-3 text-sm text-destructive" role="alert">
                  {tableError.message || 'Couldn’t load tables. Sync to retry.'}
                </p>
              )}
              <RowInspector>
                <ProjectTree
                  tables={tables ?? []}
                  loading={tablesLoading || isSyncing}
                  onSync={handleSync}
                  onTableSelect={handleTableSelect}
                  selectedTable={selectedTable}
                  openTableIds={openTableIds}
                />
              </RowInspector>
            </div>
          </Resizable>

          {/* Main Content */}
          <div className="flex-1 flex flex-col overflow-hidden bg-white">
            <ExploreWorkspace org={org} tables={tables ?? []} showStatistics={showStatisticsTab} />
          </div>
        </div>
      </RowInspectorProvider>
    </div>
  );
}
