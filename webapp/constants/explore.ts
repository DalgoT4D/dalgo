// constants/explore.ts

// Explore page tab options
export enum ExploreTab {
  PREVIEW = 'preview',
  STATISTICS = 'statistics',
}

// ProjectTree component mode
export enum ProjectTreeMode {
  EXPLORE = 'explore',
  CANVAS = 'canvas',
}

// Warehouse table type (source vs dbt model)
export enum TableType {
  SOURCE = 'source',
  MODEL = 'model',
}

// Column data type returned by the backend's type translation
export enum TranslatedDataType {
  NUMERIC = 'Numeric',
  STRING = 'String',
  BOOLEAN = 'Boolean',
  DATETIME = 'Datetime',
  JSON = 'Json',
}

export const EXPLORE_DIMENSIONS = {
  TREE_ROW_HEIGHT: 32,
  TREE_INDENT: 22,
  SIDEBAR_MIN_WIDTH: 280,
  SIDEBAR_MAX_WIDTH: 550,
  SIDEBAR_DEFAULT_WIDTH: 280,
} as const;

export const PAGE_SIZE_OPTIONS = [5, 10, 20, 25, 100] as const;

export const DEFAULT_PAGE_SIZE = 20;

export const POLLING_INITIAL_DELAY = 1000; // 1 second before first poll
