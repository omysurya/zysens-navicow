import { invoke, isTauri } from "@tauri-apps/api/core";
import type {
  ApplySummary,
  ConnectOverrides,
  ConnectionInfo,
  DataSyncPlan,
  DataSyncRequest,
  DataSyncSummary,
  DbObject,
  DemoConnectionResult,
  Driver,
  ExportRequest,
  ExportSummary,
  ImportFormat,
  ImportPreviewResponse,
  ImportRequest,
  ImportSummary,
  Profile,
  QueryResponse,
  SaveProfileResult,
  Secrets,
  SshKeyList,
  StatementResult,
  StructurePlan,
  StructureSyncRequest,
  TableSchema,
  TestResult,
  TransferRequest,
  TransferSummary,
  ColumnDef,
} from "./types";

export const api = {
  listProfiles: () => invoke<Profile[]>("list_profiles"),
  saveProfile: (profile: Profile, secrets?: Secrets) =>
    invoke<SaveProfileResult>("save_profile", { profile, secrets }),
  deleteProfile: (profileId: string) =>
    invoke<void>("delete_profile", { profileId }),
  testProfile: (
    profile: Profile,
    secrets?: Secrets,
    overrides?: ConnectOverrides,
  ) => invoke<TestResult>("test_profile", { profile, secrets, overrides }),
  connectProfile: (profileId: string, overrides?: ConnectOverrides) =>
    invoke<ConnectionInfo>("connect_profile", { profileId, overrides }),
  createDemoConnection: (reset?: boolean) =>
    invoke<DemoConnectionResult>("create_demo_connection", {
      reset: reset ?? false,
    }),
  disconnectSession: (sessionId: string) =>
    invoke<void>("disconnect_session", { sessionId }),
  listSessions: () => invoke<ConnectionInfo[]>("list_sessions"),
  listDatabases: (sessionId: string) =>
    invoke<string[]>("list_databases", { sessionId }),
  listSchemas: (sessionId: string, database: string) =>
    invoke<string[]>("list_schemas", { sessionId, database }),
  listObjects: (sessionId: string, database: string, schema: string) =>
    invoke<DbObject[]>("list_objects", { sessionId, database, schema }),
  listColumns: (
    sessionId: string,
    database: string,
    schema: string,
    table: string,
  ) => invoke<ColumnDef[]>("list_columns", { sessionId, database, schema, table }),
  getTableSchema: (
    sessionId: string,
    database: string,
    schema: string,
    table: string,
  ) =>
    invoke<TableSchema>("get_table_schema", {
      sessionId,
      database,
      schema,
      table,
    }),
  fetchTable: (params: {
    sessionId: string;
    database: string;
    schema: string;
    table: string;
    orderBy?: string;
    orderDir?: string;
    orderClause?: string;
    groupBy?: string;
    filter?: string;
    limit?: number;
    offset?: number;
  }) =>
    invoke<StatementResult>("fetch_table", {
      orderBy: params.orderBy ?? null,
      orderDir: params.orderDir ?? null,
      orderClause: params.orderClause ?? null,
      groupBy: params.groupBy ?? null,
      filter: params.filter ?? null,
      limit: params.limit ?? 200,
      offset: params.offset ?? 0,
      sessionId: params.sessionId,
      database: params.database,
      schema: params.schema,
      table: params.table,
    }),
  countTable: (
    sessionId: string,
    database: string,
    schema: string,
    table: string,
    filter?: string,
    groupBy?: string,
  ) =>
    invoke<number>("count_table", {
      sessionId,
      database,
      schema,
      table,
      filter: filter || null,
      groupBy: groupBy || null,
    }),
  executeSql: (
    sessionId: string,
    database: string,
    sql: string,
    maxRows?: number,
  ) =>
    invoke<QueryResponse>("execute_sql", {
      sessionId,
      database,
      sql,
      maxRows: maxRows ?? 10000,
    }),
  exportData: (sessionId: string, request: ExportRequest, operationId?: string) =>
    invoke<ExportSummary>("export_data", { sessionId, request, operationId }),
  importData: (sessionId: string, request: ImportRequest, operationId?: string) =>
    invoke<ImportSummary>("import_data", { sessionId, request, operationId }),
  previewImport: (
    sessionId: string,
    format: ImportFormat,
    inputPath: string,
    delimiter?: string,
    hasHeader?: boolean,
    previewRows?: number,
  ) =>
    invoke<ImportPreviewResponse>("preview_import", {
      sessionId,
      format,
      inputPath,
      delimiter,
      hasHeader: hasHeader ?? true,
      previewRows: previewRows ?? 10,
    }),
  transferData: (
    sourceSessionId: string,
    targetSessionId: string,
    request: TransferRequest,
    operationId?: string,
  ) =>
    invoke<TransferSummary>("transfer_data", {
      sourceSessionId,
      targetSessionId,
      request,
      operationId,
    }),
  transferToFile: (
    sourceSessionId: string,
    outputPath: string,
    targetDriver: Driver,
    request: TransferRequest,
    operationId?: string,
  ) =>
    invoke<TransferSummary>("transfer_to_file", {
      sourceSessionId,
      outputPath,
      targetDriver,
      request,
      operationId,
    }),
  structurePlan: (
    sourceSessionId: string,
    targetSessionId: string,
    request: StructureSyncRequest,
  ) =>
    invoke<StructurePlan>("structure_plan", {
      sourceSessionId,
      targetSessionId,
      request,
    }),
  applyStructurePlan: (
    sessionId: string,
    database: string,
    statements: string[],
    operationId?: string,
  ) =>
    invoke<ApplySummary>("apply_structure_plan", {
      sessionId,
      database,
      statements,
      operationId,
    }),
  dataPlan: (
    sourceSessionId: string,
    targetSessionId: string,
    request: DataSyncRequest,
  ) =>
    invoke<DataSyncPlan>("data_plan", {
      sourceSessionId,
      targetSessionId,
      request,
    }),
  applyDataSync: (
    sourceSessionId: string,
    targetSessionId: string,
    request: DataSyncRequest,
    operationId?: string,
  ) =>
    invoke<DataSyncSummary>("apply_data_sync", {
      sourceSessionId,
      targetSessionId,
      request,
      operationId,
    }),
  writeBinaryFile: (path: string, data: number[]) =>
    invoke<number>("write_binary_file", { path, data }),
  listSshKeys: () => invoke<SshKeyList>("list_ssh_keys"),
  openExternalUrl: (url: string) => invoke<void>("open_external_url", { url }),
};

export function errorMessage(error: unknown): string {
  const raw =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : String(error);
  if (!isTauri() && raw.includes("reading 'invoke'")) {
    return "Desktop backend (Tauri) is unavailable in standalone browser mode. Run 'npm run tauri dev' for native file dialogs and database operations.";
  }
  return raw;
}
