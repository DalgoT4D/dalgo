// types/explore.ts

import type { TableType, TranslatedDataType } from '@/constants/explore';
import type { TaskProgressStatus } from '@/constants/pipeline';

export interface WarehouseTable {
  qualified_name?: string;
  warehouse_scope?: string;
  warehouse_dialect?: 'postgres' | 'bigquery';
  id: string;
  name: string;
  schema: string;
  type: TableType;
}

export interface TableColumn {
  name: string;
  data_type: string;
}

export interface SchemaField {
  name: string;
  data_type: string;
  nullable?: boolean;
  has_default?: boolean;
  fields?: SchemaField[];
}

export interface TableColumnWithType extends SchemaField {
  translated_type: TranslatedDataType | null;
}

export interface TableStructure {
  schema: string;
  table: string;
  dialect?: WarehouseTable['warehouse_dialect'];
  qualified_name?: string;
  columns: TableColumnWithType[];
  // Legacy warehouses do not report constraints. An empty list means none were found.
  primary_key?: string[];
  unique_keys?: string[][];
  foreign_keys?: {
    columns: string[];
    referenced_schema: string;
    referenced_table: string;
    referenced_columns: string[];
  }[];
  constraints_enforced?: boolean;
}

export interface PreviewTableData {
  schema: string;
  table: string;
}

export interface TaskProgress {
  status: TaskProgressStatus;
  results?: NumericStats | StringStats | BooleanStats | DatetimeStats;
}

export interface NumericStats {
  minVal: number;
  maxVal: number;
  mean: number;
  median: number;
  mode: number;
  other_modes?: number[];
  countNull: number;
  countDistinct: number;
}

export interface StringStats {
  charts: Array<{ data: Array<{ category: string; count: number }> }>;
  count: number;
  countNull: number;
  countDistinct: number;
  minVal: number;
  maxVal: number;
  mean: number;
  median: number;
  mode: number;
  other_modes?: number[];
}

export interface BooleanStats {
  count: number;
  countTrue: number;
  countFalse: number;
  countNull: number;
  countDistinct: number;
}

export interface DatetimeStats {
  charts: Array<{
    data: Array<{ year?: number; month?: number; day?: number; frequency: number }>;
  }>;
  minVal: string;
  maxVal: string;
  countNull: number;
  countDistinct: number;
}

export interface MetricsRequest {
  db_schema: string;
  db_table: string;
  column_name: string;
  filter?: {
    range: 'year' | 'month' | 'day';
    limit: number;
    offset: number;
  };
  refresh?: boolean;
}

export interface DbtModelResponse {
  id: string;
  name: string;
  schema: string;
  type: TableType;
  display_name: string;
  source_name: string;
  sql_path: string;
  output_cols: string[];
  uuid: string;
}

export interface TreeNode {
  id: string;
  schema: string;
  name?: string;
  type?: TableType;
  display_name?: string;
  source_name?: string;
  children?: TreeNode[];
}

export interface SortConfig {
  column: string | null;
  order: 1 | -1;
}

export interface PaginationConfig {
  page: number;
  pageSize: number;
}

export type FilterOperator =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'is_null'
  | 'is_not_null';
export interface ExploreFilter {
  column: string;
  operator: FilterOperator;
  value?: string;
}

export interface ExploreSort {
  column: string;
  direction: 'asc' | 'desc';
}

export interface ExploreResult {
  columns: TableColumn[];
  // A row is positional because SQL allows repeated column labels.
  rows: unknown[][];
  /** Zero-based position in the ordered, filtered result, independent of any key. */
  offset: number;
  page_size: number;
  previous_cursor: string | null;
  next_cursor: string | null;
  total_rows?: number | null;
  page_token?: string | null;
  truncated: boolean;
  export_token?: string | null;
}

export type ExplorePagePosition =
  | { cursor?: string; offset?: never; page_token?: never }
  | { offset: number; page_token?: string; cursor?: never };

export type ExplorePreviewRequest = {
  schema: string;
  table: string;
  filters: ExploreFilter[];
  sorts: ExploreSort[];
  filter_mode: 'and' | 'or';
} & ExplorePagePosition;
