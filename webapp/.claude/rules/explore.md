---
description: Explore feature domain map for warehouse browsing, SQL results, and table statistics.
paths:
  - "components/explore/**"
  - "app/explore/**"
  - "hooks/api/useExplore.ts"
  - "hooks/api/useWarehouse.ts"
  - "types/explore.ts"
  - "stores/exploreStore.ts"
  - "stores/exploreCache.ts"
  - "constants/explore.ts"
---

# Explore domain map

Explore uses the active organization's existing warehouse connection. The new workspace is available without an Explore feature flag or separate warehouse credential. Super Admin, Admin, and Analyst can browse. The SQL editor and query CSV also require `can_execute_explore_sql`. Data statistics continues to use `DATA_STATISTICS`.

## Main files

| Concern | Location |
|---|---|
| Entry and role guard | `app/explore/page.tsx`, `components/explore/Explore.tsx` |
| Schema and table tree | `components/explore/ProjectTree.tsx` |
| Open tabs and SQL toggle | `components/explore/ExploreWorkspace.tsx` |
| Grid, column controls, and row details | `components/explore/ResultsGrid.tsx`, `GridToolbar.tsx`, `RowInspector.tsx` |
| Data and statistics views | `components/explore/TablePreview.tsx`, `StatisticsPane.tsx` |
| SQL results and CSV | `components/explore/SqlEditor.tsx`, `queryCsv.ts` |
| Warehouse requests | `hooks/api/useExplore.ts`, `hooks/api/useWarehouse.ts` |
| Workspace state and preview reuse | `stores/exploreStore.ts`, `stores/exploreCache.ts` |
| Backend routes and readers | `backend/ddpui/api/warehouse_api.py`, `backend/ddpui/core/explore/` |

## Request flow

1. `GET /api/warehouse/sync_tables` lists the active organization's readable tables.
2. `POST /api/warehouse/explore/preview` fetches a bounded batch. Filtering, stacked sorting, row jumps, and continuation tokens are resolved in the warehouse.
3. `GET /api/warehouse/explore/structure` returns native types and table metadata. Column statistics start asynchronous tasks only when needed.
4. `POST /api/warehouse/explore/query` returns a bounded SQL result page. `POST /api/warehouse/explore/query/download` exports the revalidated query with a signed receipt.
5. Full table CSV remains separate from SQL result CSV.

All requests use `lib/api.ts`. New Explore routes require the active organization header. SQL permission is enforced by the backend even when the button is hidden.

## Interaction and performance

- The grid virtualizes mounted rows. It loads 300 rows per preview batch by default and retains a bounded window. The footer reports the complete loaded range.
- Each table tab keeps its own filters, stacked sorts, column layout, row selection, and scroll state.
- Columns can be resized, reordered, frozen, hidden, and restored. Frozen cells have opaque backgrounds.
- The row details pane opens on row selection and supports copying values, including formatted JSON.
- Reopening a recently closed table can reuse its preview. The cache is bounded by age, page count, and estimated memory. Switching organization or user clears the workspace.
- SQL result pages may continue beyond 1,000 rows. CSV export reruns the validated query and preserves explicit SQL limits.
- Tables without primary keys and views have separate bounded paging strategies. A deep jump can still require warehouse work.

## Testing

Use component tests in `components/explore/__tests__/` and authenticated browser tests in `e2e/explore.spec.ts`. Browser tests use the synthetic fixtures in `e2e/fixtures/`. For permission tests, use the real RBAC helper or mock `useRbac` as directed by `rules/testing.md`. Keep statistics tests under the existing `DATA_STATISTICS` flag.
