'use client';

import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { Tree, type NodeApi, type NodeRendererProps, type RowRendererProps } from 'react-arborist';
import {
  ChevronRight,
  Search,
  RefreshCw,
  Folder,
  FolderOpen,
  Table2,
  Loader2,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import useResizeObserver from '@/hooks/useResizeObserver';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from '@/components/ui/tooltip';
import { OverflowTooltip } from '@/components/ui/overflow-tooltip';
import { PERMISSIONS, useRbac } from '@/lib/rbac';
import { trackEvent } from '@/lib/analytics';
import { ANALYTICS_EVENTS } from '@/constants/analytics';
import type { WarehouseTable, TreeNode } from '@/types/explore';
import { EXPLORE_DIMENSIONS, ProjectTreeMode } from '@/constants/explore';
import { cn } from '@/lib/utils';
import { buildTableTree, matchesTable, tableNodeId } from './tableTree';

interface ProjectTreeProps {
  tables: WarehouseTable[];
  loading: boolean;
  onSync: () => void;
  onTableSelect: (schema: string, table: string) => void;
  selectedTable: { schema: string; table: string } | null;
  openTableIds?: readonly string[];
  /** Mode determines behavior: 'explore' for data preview, 'canvas' for adding to canvas */
  mode?: ProjectTreeMode;
  /** Callback when user clicks add-to-canvas button on a table node (canvas mode only) */
  onAddToCanvas?: (schema: string, table: string) => void;
  /** Callback when user clicks delete button on a table node (canvas mode only) */
  onDeleteFromCanvas?: (nodeId: string) => void;
}

// Arborist manages focus and expansion. The workspace owns the active table,
// which may change independently of the last tree item clicked.
function TreeRow({ node, attrs, innerRef, children }: RowRendererProps<TreeNode>) {
  return (
    <div
      {...attrs}
      ref={innerRef}
      aria-expanded={node.isLeaf ? undefined : node.isOpen}
      aria-selected={undefined}
      className="rounded-md focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-600"
      onFocus={(event) => event.stopPropagation()}
      onClick={node.handleClick}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || event.key !== 'Enter') return;
        event.preventDefault();
        node.activate();
      }}
    >
      {children}
    </div>
  );
}

function searchMatch(node: NodeApi<TreeNode>, term: string) {
  return matchesTable(node.data, term);
}

export const ProjectTree = memo(function ProjectTree({
  tables,
  loading,
  onSync,
  onTableSelect,
  selectedTable,
  openTableIds,
  mode = ProjectTreeMode.EXPLORE,
  onAddToCanvas,
  onDeleteFromCanvas,
}: ProjectTreeProps) {
  const { ref: containerRef, height } = useResizeObserver<HTMLDivElement>();
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const canvas = mode === ProjectTreeMode.CANVAS;
  const { hasPermission } = useRbac();
  const canViewData = hasPermission(PERMISSIONS.CAN_VIEW_WAREHOUSE_DATA);
  const canSyncSources = hasPermission(PERMISSIONS.CAN_SYNC_SOURCES);
  const canCreateModel = hasPermission(PERMISSIONS.CAN_CREATE_DBT_MODEL);
  const canDeleteModel = hasPermission(PERMISSIONS.CAN_DELETE_DBT_MODEL);

  const treeData = useMemo(() => buildTableTree(tables, canvas), [tables, canvas]);
  const openIds = useMemo(() => new Set(openTableIds), [openTableIds]);
  const currentId = selectedTable && tableNodeId(selectedTable.schema, selectedTable.table);
  const empty = !tables.length || (term && !tables.some((table) => matchesTable(table, term)));

  const handleActivate = useCallback(
    (node: NodeApi<TreeNode>) => {
      if (!node.isLeaf) {
        node.toggle();
        return;
      }
      if (!canViewData) {
        trackEvent(ANALYTICS_EVENTS.EXPLORE_TABLE_SELECTION_DENIED);
        return;
      }
      if (node.data.name) onTableSelect(node.data.schema, node.data.name);
    },
    [canViewData, onTableSelect]
  );

  const Node = useCallback(
    ({ node, style }: NodeRendererProps<TreeNode>) => {
      const { schema, name, children } = node.data;
      const current = currentId === node.id;
      const open = current || openIds.has(node.id);
      const FolderIcon = node.isOpen ? FolderOpen : Folder;
      const count = children?.length ?? 0;
      return (
        <div
          style={style}
          aria-current={current || undefined}
          data-testid={children ? `schema-${schema}` : `table-${name}`}
          className={cn(
            'flex h-full cursor-pointer items-center gap-1.5 rounded-md border-l-2 border-transparent pr-2 text-sm text-slate-700 hover:bg-slate-50',
            children && 'font-semibold text-slate-800',
            current && 'border-teal-600 bg-teal-50 font-semibold text-teal-800 hover:bg-teal-50',
            !canViewData && node.isLeaf && 'cursor-not-allowed opacity-50'
          )}
        >
          {children ? (
            <>
              <ChevronRight
                aria-hidden
                className={cn(
                  'ml-1 size-4 shrink-0 text-slate-500 motion-safe:transition-transform',
                  node.isOpen && 'rotate-90'
                )}
              />
              <FolderIcon aria-hidden className="size-4 shrink-0 text-slate-500" />
            </>
          ) : (
            <>
              <Table2
                aria-hidden
                className={cn('ml-1 size-4 shrink-0', open ? 'text-teal-600' : 'text-slate-400')}
              />
              {open && <span className="sr-only">Open in a tab</span>}
            </>
          )}
          <OverflowTooltip
            text={name ?? schema}
            className="min-w-0 flex-1"
            tooltipClassName="bg-gray-900 text-white border-gray-700 z-50"
            tooltipSide="bottom"
            tooltipAlign="start"
          />
          {children && !canvas && (
            <span className="shrink-0 text-xs font-normal tabular-nums text-slate-500">
              {count}
              <span className="sr-only"> {count === 1 ? 'table' : 'tables'}</span>
            </span>
          )}
          {canvas && name && (
            <span className="flex items-center gap-1 flex-shrink-0 ml-1">
              {onDeleteFromCanvas && canDeleteModel && (
                <button
                  type="button"
                  className="p-0.5 rounded hover:opacity-70 cursor-pointer"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteFromCanvas(node.data.id);
                  }}
                  data-testid={`delete-source-${node.data.id}`}
                  aria-label="Remove from canvas"
                >
                  <Trash2 className="h-[18px] w-[18px] text-gray-500" />
                </button>
              )}
              {onAddToCanvas && canCreateModel && (
                <button
                  type="button"
                  className="p-0.5 rounded hover:opacity-70 cursor-pointer"
                  onClick={(e) => {
                    e.stopPropagation();
                    onAddToCanvas(schema, name);
                  }}
                  aria-label="Add to canvas"
                  data-testid={`add-to-canvas-${node.data.name}`}
                >
                  <Plus className="h-[18px] w-[18px] text-teal-600" />
                </button>
              )}
            </span>
          )}
        </div>
      );
    },
    [
      canViewData,
      canCreateModel,
      canDeleteModel,
      currentId,
      openIds,
      canvas,
      onAddToCanvas,
      onDeleteFromCanvas,
    ]
  );

  return (
    <div
      className="relative flex h-full min-h-0 flex-col gap-2 bg-white p-2.5"
      data-testid="project-tree-panel"
    >
      <div className="flex gap-2">
        <div className="relative min-w-0 flex-1">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-slate-400"
          />
          <Input
            ref={searchInput}
            id="project-tree-search"
            aria-label="Search schemas and tables"
            placeholder="Search tables or schemas"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setSearch('');
            }}
            className={cn(
              'border-gray-200 bg-white pl-8 focus-visible:border-teal-600 focus-visible:ring-teal-100',
              search && 'pr-8'
            )}
            data-testid="tree-search-input"
          />
          {search && (
            <button
              type="button"
              aria-label="Clear table search"
              className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:bg-teal-50 hover:text-teal-700"
              onClick={() => {
                setSearch('');
                searchInput.current?.focus();
              }}
            >
              <X className="size-4" />
            </button>
          )}
        </div>
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                aria-label="Sync tables with warehouse"
                variant="outline"
                size="icon"
                onClick={onSync}
                disabled={loading || !canSyncSources}
                className={cn(
                  'bg-white border-gray-200 hover:bg-gray-50',
                  !canSyncSources && 'opacity-50'
                )}
                data-testid="sync-tables-btn"
              >
                {loading ? (
                  <Loader2 className="h-4 w-4 animate-spin text-gray-600" />
                ) : (
                  <RefreshCw className="h-4 w-4 text-gray-600" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              <p>Sync tables with warehouse</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
      <div
        ref={containerRef}
        className="relative min-h-0 flex-1 overflow-hidden border-t border-slate-200 pt-1"
      >
        {loading && (
          <div
            className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-white/80"
            role="status"
          >
            <Loader2 className="size-6 animate-spin text-primary" />
            <p className="mt-2 text-sm text-muted-foreground">
              Fetching latest schemas and tables…
            </p>
          </div>
        )}
        {!loading && empty && (
          <p className="absolute inset-x-0 top-5 text-center text-sm text-slate-500" role="status">
            {term ? 'No matching tables' : 'No data sources available'}
          </p>
        )}
        {/* Keep the tree mounted during search so clearing it restores collapsed schemas. */}
        <Tree<TreeNode>
          data={treeData}
          renderRow={TreeRow}
          openByDefault
          disableMultiSelection
          disableDrag
          disableDrop
          disableEdit
          indent={EXPLORE_DIMENSIONS.TREE_INDENT}
          rowHeight={EXPLORE_DIMENSIONS.TREE_ROW_HEIGHT}
          height={Math.max(1, height)}
          width="100%"
          searchTerm={term}
          searchMatch={searchMatch}
          onActivate={handleActivate}
        >
          {Node}
        </Tree>
      </div>
    </div>
  );
});
