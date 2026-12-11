// Mirrors the serde model exposed by the Rust backend.

export type Driver = "mysql" | "postgres" | "sqlite";

export type SslMode =
  | "disabled"
  | "preferred"
  | "require"
  | "verify-ca"
  | "verify-identity";

export type SshAuthKind = "password" | "key";

export interface SshProfile {
  host: string;
  port: number;
  username: string;
  auth: SshAuthKind;
  private_key_path?: string | null;
}

export interface Profile {
  id: string;
  name: string;
  driver: Driver;
  host: string;
  port: number;
  username: string;
  database: string;
  ssl_mode: SslMode;
  color: string;
  group?: string | null;
  ssh?: SshProfile | null;
  created_at: string;
  updated_at: string;
}

export interface Secrets {
  db_password?: string | null;
  ssh_password?: string | null;
  key_passphrase?: string | null;
}

export interface SaveProfileResult {
  profile: Profile;
  warnings: string[];
}

export interface ConnectionInfo {
  session_id: string;
  profile_id: string;
  name: string;
  driver: Driver;
  server_version: string;
  current_database: string;
  databases: string[];
  via_ssh: boolean;
}

export type ObjectKind =
  | "table"
  | "view"
  | "materialized_view"
  | "procedure"
  | "function"
  | "trigger"
  | "sequence";

export interface DbObject {
  name: string;
  schema: string;
  kind: ObjectKind;
  comment?: string | null;
  rows?: number | null;
  data_length?: number | null;
  engine?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  collation?: string | null;
}

export interface ColumnDef {
  name: string;
  data_type: string;
  raw_type: string;
  nullable: boolean;
  default: string | null;
  is_primary_key: boolean;
  is_auto_increment: boolean;
  comment: string | null;
  ordinal: number;
}

export interface IndexDef {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  ddl?: string | null;
}

export interface TableSchema {
  name: string;
  schema: string;
  columns: ColumnDef[];
  indexes: IndexDef[];
}

export type CellKind =
  | "null"
  | "bool"
  | "int"
  | "float"
  | "text"
  | "bytes"
  | "temporal"
  | "json";

export interface Cell {
  kind: CellKind;
  text: string;
  truncated: boolean;
}

export interface QueryColumn {
  name: string;
  type_name: string;
}

export interface StatementResult {
  statement: string;
  columns: QueryColumn[];
  rows: Cell[][];
  rows_affected: number;
  elapsed_ms: number;
  truncated: boolean;
}

export interface QueryResponse {
  results: StatementResult[];
  elapsed_ms: number;
}

export interface Progress {
  current: number;
  total?: number;
  message: string;
}

export interface OperationProgress {
  operation_id: string;
  current: number;
  total?: number;
  message: string;
}

export interface TestResult {
  server_version: string;
  databases: string[];
  via_ssh: boolean;
  driver: Driver;
}

export interface DemoConnectionResult {
  profile: Profile;
  session: ConnectionInfo;
  db_path: string;
  seeded: boolean;
}

export interface ConnectOverrides {
  password?: string;
  ssh_password?: string;
  key_passphrase?: string;
}

// Import / export

export type ImportFormat = "csv" | "json" | "ndjson" | "sql";

export interface ImportRequest {
  format: ImportFormat;
  input_path: string;
  database: string;
  schema: string;
  table: string;
  delimiter?: string;
  has_header: boolean;
  create_table: boolean;
  truncate: boolean;
  empty_as_null: boolean;
  batch_size?: number;
  continue_on_error?: boolean;
  compat_mode?: boolean;
  disable_foreign_keys?: boolean;
}

export interface ImportSummary {
  rows: number;
  table: string;
  duration_ms: number;
  created_table: boolean;
  warnings: string[];
}

export interface ImportPreviewResponse {
  headers: string[];
  rows: string[][];
  inferred_types: string[];
  row_count_preview: number;
}

export type ExportFormat = "csv" | "json" | "ndjson" | "sql";

export interface ExportRequest {
  format: ExportFormat;
  output_path: string;
  database: string;
  schema: string;
  table?: string | null;
  query?: string | null;
  delimiter?: string;
  include_header: boolean;
  include_create: boolean;
  pretty: boolean;
  null_as_empty: boolean;
  limit?: number;
}

export interface ExportSummary {
  rows: number;
  bytes: number;
  path: string;
  duration_ms: number;
  truncated: boolean;
}

// Transfer

export type ObjectNameCase = "none" | "lower" | "upper";

export interface TransferOptions {
  include_indexes: boolean;
  include_foreign_keys: boolean;
  include_checks: boolean;
  include_engine: boolean;
  include_charset: boolean;
  include_auto_increment: boolean;
  include_other_table_options: boolean;
  include_triggers: boolean;
  convert_object_name: ObjectNameCase;

  lock_target_tables: boolean;
  use_transaction: boolean;
  use_complete_insert: boolean;
  use_extended_insert: boolean;
  max_statement_size_kb: number;
  use_delayed_insert: boolean;
  use_ignore_insert: boolean;
  use_replace_insert: boolean;
  use_hex_blob: boolean;

  continue_on_error: boolean;
  lock_source_tables: boolean;
  create_target_database: boolean;
  use_show_create_table: boolean;
  include_definers: boolean;
  use_single_transaction: boolean;
}

export interface TransferRequest {
  source_database: string;
  source_schema: string;
  target_database: string;
  target_schema: string;
  tables: string[];
  views?: string[];
  functions?: string[];
  procedures?: string[];
  triggers?: string[];
  create_tables: boolean;
  drop_existing: boolean;
  truncate: boolean;
  include_data: boolean;
  batch_size?: number;
  masking_rules: MaskingRule[];
  options?: TransferOptions;
}

export interface TransferSummary {
  tables: number;
  rows: number;
  duration_ms: number;
  warnings: string[];
  output_path?: string | null;
  bytes?: number | null;
}

export type MaskMethod = "substitute" | "shuffle" | "hash" | "nullify";

export interface MaskingRule {
  table: string;
  column: string;
  method: MaskMethod;
  parameter?: string;
}

// Sync

export type StructureCaseSensitivity =
  | "default"
  | "case_sensitive"
  | "case_insensitive";

export interface StructureCompareOptions {
  compare_tables: boolean;
  compare_primary_keys: boolean;
  compare_foreign_keys: boolean;
  compare_checks: boolean;
  compare_charset: boolean;
  compare_auto_increment: boolean;
  compare_partitions: boolean;
  compare_table_options: boolean;
  compare_views: boolean;
  compare_functions: boolean;
  compare_indexes: boolean;
  compare_sequences: boolean;
  compare_triggers: boolean;
  compare_events: boolean;
  compare_owners: boolean;
  case_sensitivity: StructureCaseSensitivity;
}

export type StructureOperation = "create" | "modify" | "delete" | "none";

export interface StructureDiffItem {
  id: string;
  object_kind: ObjectKind;
  source_name: string | null;
  target_name: string | null;
  operation: StructureOperation;
  source_ddl: string;
  target_ddl: string;
  statements: string[];
  warnings: string[];
}

export interface StructureSyncRequest {
  source_database: string;
  source_schema: string;
  target_database: string;
  target_schema: string;
  tables: string[];
  drop_extra_columns: boolean;
  drop_extra_tables: boolean;
  options?: StructureCompareOptions;
}

export interface StructurePlan {
  statements: string[];
  warnings: string[];
  tables_created: number;
  tables_altered: number;
  tables_dropped: number;
  objects_unchanged?: number;
  items?: StructureDiffItem[];
  duration_ms: number;
}

export interface DataSyncRequest {
  source_database: string;
  source_schema: string;
  target_database: string;
  target_schema: string;
  tables: string[];
  insert_missing: boolean;
  update_different: boolean;
  delete_extra: boolean;
  filter?: string;
  preview_limit?: number;
}

export interface DataSyncPlan {
  statements: string[];
  warnings: string[];
  tables: number;
  inserts: number;
  updates: number;
  deletes: number;
  truncated: boolean;
  duration_ms: number;
}

export interface DataSyncSummary {
  tables: number;
  inserts: number;
  updates: number;
  deletes: number;
  warnings: string[];
  duration_ms: number;
}

export interface ApplySummary {
  statements: number;
  duration_ms: number;
}

export interface SshKeyEntry {
  name: string;
  path: string;
}

export interface SshKeyList {
  ssh_dir: string;
  keys: SshKeyEntry[];
}
