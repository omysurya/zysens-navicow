import type { StructureCompareOptions } from "../types";

export const DEFAULT_STRUCTURE_COMPARE_OPTIONS: StructureCompareOptions = {
  compare_tables: true,
  compare_primary_keys: true,
  compare_foreign_keys: true,
  compare_checks: true,
  compare_charset: true,
  compare_auto_increment: true,
  compare_partitions: true,
  compare_table_options: true,
  compare_views: true,
  compare_functions: true,
  compare_indexes: true,
  compare_sequences: true,
  compare_triggers: true,
  compare_events: true,
  compare_owners: true,
  case_sensitivity: "default",
};

export interface StructureSyncProfile {
  id: string;
  name: string;
  sourceConnectionName: string;
  sourceDatabase: string;
  sourceSchema: string;
  targetConnectionName: string;
  targetDatabase: string;
  targetSchema: string;
  dropExtraColumns: boolean;
  dropExtraTables: boolean;
  options: StructureCompareOptions;
  updatedAt: string;
}

const STORAGE_KEY = "navicow.structureSyncProfiles";

export function loadStructureSyncProfiles(): StructureSyncProfile[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StructureSyncProfile[]) : [];
  } catch {
    return [];
  }
}

export function saveStructureSyncProfile(
  profile: Omit<StructureSyncProfile, "id" | "updatedAt"> & { id?: string },
): StructureSyncProfile[] {
  const existing = loadStructureSyncProfiles();
  const id = profile.id || `ss-${Date.now()}`;
  const entry: StructureSyncProfile = {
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

export function deleteStructureSyncProfile(id: string): StructureSyncProfile[] {
  const next = loadStructureSyncProfiles().filter((item) => item.id !== id);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export interface DdlDiffRow {
  leftLine?: number;
  leftText: string;
  rightLine?: number;
  rightText: string;
  status: "same" | "added" | "removed" | "changed";
}

export function diffDdlLines(sourceDdl: string, targetDdl: string): DdlDiffRow[] {
  const leftLines = sourceDdl ? sourceDdl.replace(/\r\n/g, "\n").split("\n") : [];
  const rightLines = targetDdl ? targetDdl.replace(/\r\n/g, "\n").split("\n") : [];

  if (leftLines.length === 0 && rightLines.length === 0) return [];

  if (leftLines.length === 0) {
    return rightLines.map((text, idx) => ({
      leftText: "",
      rightLine: idx + 1,
      rightText: text,
      status: "added",
    }));
  }

  if (rightLines.length === 0) {
    return leftLines.map((text, idx) => ({
      leftLine: idx + 1,
      leftText: text,
      rightText: "",
      status: "removed",
    }));
  }

  // Guard against quadratic LCS blowup on huge DDLs
  if (leftLines.length > 600 || rightLines.length > 600) {
    const maxLen = Math.max(leftLines.length, rightLines.length);
    const rows: DdlDiffRow[] = [];
    for (let i = 0; i < maxLen; i++) {
      const l = leftLines[i];
      const r = rightLines[i];
      if (l !== undefined && r !== undefined) {
        rows.push({
          leftLine: i + 1,
          leftText: l,
          rightLine: i + 1,
          rightText: r,
          status: l === r ? "same" : "changed",
        });
      } else if (l !== undefined) {
        rows.push({ leftLine: i + 1, leftText: l, rightText: "", status: "removed" });
      } else {
        rows.push({ leftText: "", rightLine: i + 1, rightText: r ?? "", status: "added" });
      }
    }
    return rows;
  }

  const m = leftLines.length;
  const n = rightLines.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (leftLines[i] === rightLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const rows: DdlDiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (leftLines[i] === rightLines[j]) {
      rows.push({
        leftLine: i + 1,
        leftText: leftLines[i],
        rightLine: j + 1,
        rightText: rightLines[j],
        status: "same",
      });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({
        leftLine: i + 1,
        leftText: leftLines[i],
        rightText: "",
        status: "removed",
      });
      i++;
    } else {
      rows.push({
        leftText: "",
        rightLine: j + 1,
        rightText: rightLines[j],
        status: "added",
      });
      j++;
    }
  }
  while (i < m) {
    rows.push({ leftLine: i + 1, leftText: leftLines[i], rightText: "", status: "removed" });
    i++;
  }
  while (j < n) {
    rows.push({ leftText: "", rightLine: j + 1, rightText: rightLines[j], status: "added" });
    j++;
  }
  return rows;
}
