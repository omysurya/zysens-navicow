import type { Driver, TransferOptions } from "../types";

export const DEFAULT_TRANSFER_OPTIONS: TransferOptions = {
  include_indexes: true,
  include_foreign_keys: true,
  include_checks: true,
  include_engine: true,
  include_charset: true,
  include_auto_increment: true,
  include_other_table_options: false,
  include_triggers: true,
  convert_object_name: "none",

  lock_target_tables: false,
  use_transaction: true,
  use_complete_insert: true,
  use_extended_insert: true,
  max_statement_size_kb: 512,
  use_delayed_insert: false,
  use_ignore_insert: false,
  use_replace_insert: false,
  use_hex_blob: true,

  continue_on_error: false,
  lock_source_tables: false,
  create_target_database: true,
  use_show_create_table: false,
  include_definers: false,
  use_single_transaction: false,
};

export interface TransferProfile {
  id: string;
  name: string;
  sourceConnectionName: string;
  sourceDatabase: string;
  sourceSchema: string;
  targetMode: "connection" | "file";
  targetConnectionName: string;
  targetDatabase: string;
  targetSchema: string;
  filePath: string;
  fileDialect: Driver;
  createTables: boolean;
  includeData: boolean;
  dropExisting: boolean;
  truncate: boolean;
  batchSize: number;
  options: TransferOptions;
  updatedAt: string;
}

const STORAGE_KEY = "navicow.transferProfiles";

export function loadTransferProfiles(): TransferProfile[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TransferProfile[]) : [];
  } catch {
    return [];
  }
}

export function saveTransferProfile(
  profile: Omit<TransferProfile, "id" | "updatedAt"> & { id?: string },
): TransferProfile[] {
  const existing = loadTransferProfiles();
  const id = profile.id || `dt-${Date.now()}`;
  const entry: TransferProfile = {
    ...profile,
    id,
    updatedAt: new Date().toISOString(),
  };
  const next = [entry, ...existing.filter((item) => item.id !== id && item.name !== entry.name)];
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export function deleteTransferProfile(id: string): TransferProfile[] {
  const next = loadTransferProfiles().filter((item) => item.id !== id);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}
