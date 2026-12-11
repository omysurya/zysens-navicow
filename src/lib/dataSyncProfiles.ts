export interface DataSyncProfile {
  id: string;
  name: string;
  sourceConnectionName: string;
  sourceDatabase: string;
  sourceSchema: string;
  targetConnectionName: string;
  targetDatabase: string;
  targetSchema: string;
  insertMissing: boolean;
  updateDifferent: boolean;
  deleteExtra: boolean;
  filter: string;
  previewLimit: number;
  updatedAt: string;
}

const STORAGE_KEY = "navicow.dataSyncProfiles";

export function loadDataSyncProfiles(): DataSyncProfile[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as DataSyncProfile[]) : [];
  } catch {
    return [];
  }
}

export function saveDataSyncProfile(
  profile: Omit<DataSyncProfile, "id" | "updatedAt"> & { id?: string },
): DataSyncProfile[] {
  const existing = loadDataSyncProfiles();
  const id = profile.id || `ds-${Date.now()}`;
  const entry: DataSyncProfile = {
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

export function deleteDataSyncProfile(id: string): DataSyncProfile[] {
  const next = loadDataSyncProfiles().filter((item) => item.id !== id);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}
