// Row access (access list) API types

export type ScopeValue = '*' | string[];

export type ReviewKind =
  | 'admins_on_sheet'
  | 'members_not_on_sheet'
  | 'will_be_invited'
  | 'values_not_found'
  | 'blank_cells'
  | 'column_never_matches'
  | 'tables_missing_column'
  | 'sees_everything'
  | 'values_given_to_nobody';

export interface ReviewItem {
  kind: ReviewKind;
  count: number;
  items: unknown[];
}

export interface AffectedDashboard {
  id: number;
  title: string;
  scoped: boolean;
}

export interface ReviewResult {
  warnings: ReviewItem[];
  info: ReviewItem[];
  tables: Record<string, string[]>;
  unfiltered_tables?: string[];
  dashboards?: AffectedDashboard[];
  counts: { people: number; members_scoped?: number };
}

export interface RlsSheet {
  upload_id: number;
  file_name: string;
  scope_columns: string[];
  review_result: ReviewResult;
  uploaded_by: string | null;
  uploaded_at: string;
  saved_by: string | null;
  saved_at: string | null;
}

// a saved filtered table that lost a scope column, e.g. renamed in dbt
export interface ColumnChange {
  table: string;
  missing: string[];
  still_filtered_by: string[];
}

// the one background task an org can run at a time: reviewing an upload, or sending invites
export interface RlsRunningTask {
  kind: 'review' | 'invite';
  task_id: string;
}

export interface RlsSheets {
  live: RlsSheet | null;
  draft: RlsSheet | null;
  running_task: RlsRunningTask | null;
  column_changes?: ColumnChange[];
}

export interface BlockingError {
  message: string;
}

export interface UploadResponse {
  success: boolean;
  message?: string;
  data: { status: 'reviewing'; task_id: string } | { status: 'blocked'; errors: BlockingError[] };
}

// latest step of the background task; review fills upload_id/errors, invite fills invited/failed
export interface RlsTaskProgress {
  status: 'running' | 'completed' | 'blocked' | 'failed';
  message: string;
  upload_id?: number;
  errors?: BlockingError[];
  invited?: string[];
  failed?: string[];
}

export interface SaveResponse {
  data: { emails_to_invite: string[]; invites_queued: boolean; task_id: string | null };
}

export type MemberStatus = 'everything' | 'partial' | 'nothing' | 'not_on_list';

export interface MemberEntry {
  key: string;
  orguser_id: number | null;
  email: string;
  name: string;
  role: string;
  joined: boolean;
  scope_rows: Record<string, ScopeValue>[];
  status: MemberStatus;
  // values on the sheet that aren't in the data, per column
  not_found?: Record<string, string[]>;
  tables: { table: string; filtered_by: string[] }[];
  // public: shows all rows, since row access doesn't apply to public dashboards
  dashboards: { id: number; title: string; scoped: boolean; public: boolean }[];
}

export interface TableAccessStatus {
  row_access_on: boolean;
  filtered: boolean;
  scope_columns: string[];
}
