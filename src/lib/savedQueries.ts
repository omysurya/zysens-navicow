import type { Driver } from "../types";

export interface SavedQuery {
  id: string;
  profileId: string;
  driver: Driver;
  database: string;
  name: string;
  sql: string;
  updatedAt: string;
}

export interface QueryClipboard {
  sourceDriver: Driver;
  sourceProfileName: string;
  queries: Array<{ name: string; sql: string; database: string }>;
}

const STORAGE_KEY = "navicow.savedQueries";

export function loadSavedQueries(): SavedQuery[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedQuery[]) : [];
  } catch {
    return [];
  }
}

export function saveSavedQueries(list: SavedQuery[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage quota errors
  }
}

export function upsertSavedQuery(input: {
  id?: string;
  profileId: string;
  driver: Driver;
  database: string;
  name: string;
  sql: string;
}): { saved: SavedQuery; all: SavedQuery[] } {
  const all = loadSavedQueries();
  const now = new Date().toISOString();
  const id = input.id || `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const saved: SavedQuery = {
    id,
    profileId: input.profileId,
    driver: input.driver,
    database: input.database,
    name: input.name.trim() || "Untitled Query",
    sql: input.sql,
    updatedAt: now,
  };

  const idx = all.findIndex((item) => item.id === id);
  const next =
    idx >= 0
      ? all.map((item, i) => (i === idx ? saved : item))
      : [...all, saved];
  saveSavedQueries(next);
  return { saved, all: next };
}

export function deleteSavedQuery(id: string): SavedQuery[] {
  const next = loadSavedQueries().filter((item) => item.id !== id);
  saveSavedQueries(next);
  return next;
}

export function deleteQueriesForProfile(profileId: string): SavedQuery[] {
  const next = loadSavedQueries().filter((item) => item.profileId !== profileId);
  saveSavedQueries(next);
  return next;
}

export function pasteQueriesToProfile(params: {
  clipboard: QueryClipboard;
  targetProfileId: string;
  targetDriver: Driver;
  targetDatabase: string;
}): { pasted: number; all: SavedQuery[] } {
  const { clipboard, targetProfileId, targetDriver, targetDatabase } = params;
  if (clipboard.sourceDriver !== targetDriver) {
    throw new Error(
      `Cannot paste ${clipboard.sourceDriver.toUpperCase()} queries into a ${targetDriver.toUpperCase()} connection.`,
    );
  }
  if (clipboard.queries.length === 0) {
    return { pasted: 0, all: loadSavedQueries() };
  }

  const all = loadSavedQueries();
  const existingNames = new Set(
    all
      .filter((q) => q.profileId === targetProfileId)
      .map((q) => q.name.toLowerCase()),
  );
  const now = new Date().toISOString();
  const added: SavedQuery[] = [];

  for (const item of clipboard.queries) {
    let candidate = item.name;
    let suffix = 1;
    while (existingNames.has(candidate.toLowerCase())) {
      candidate = suffix === 1 ? `${item.name} (copy)` : `${item.name} (copy ${suffix})`;
      suffix += 1;
    }
    existingNames.add(candidate.toLowerCase());
    added.push({
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      profileId: targetProfileId,
      driver: targetDriver,
      database: targetDatabase || item.database,
      name: candidate,
      sql: item.sql,
      updatedAt: now,
    });
  }

  const next = [...all, ...added];
  saveSavedQueries(next);
  return { pasted: added.length, all: next };
}
