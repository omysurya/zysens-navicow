import type { ConnectionInfo, Profile } from "../types";

export function normalizeHost(host: string): string {
  const lower = host.trim().toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") {
    return "127.0.0.1";
  }
  return lower;
}

export function isSameServerAndDatabase(params: {
  sourceSession?: ConnectionInfo;
  targetSession?: ConnectionInfo;
  sourceProfile?: Profile;
  targetProfile?: Profile;
  sourceDatabase: string;
  targetDatabase: string;
}): boolean {
  const {
    sourceSession,
    targetSession,
    sourceProfile,
    targetProfile,
    sourceDatabase,
    targetDatabase,
  } = params;

  if (!sourceSession || !targetSession) return false;
  const srcDb = sourceDatabase.trim().toLowerCase();
  const tgtDb = targetDatabase.trim().toLowerCase();
  if (!srcDb || !tgtDb || srcDb !== tgtDb) return false;

  if (
    sourceSession.session_id === targetSession.session_id ||
    (sourceSession.profile_id &&
      sourceSession.profile_id === targetSession.profile_id)
  ) {
    return true;
  }

  if (sourceProfile && targetProfile) {
    if (sourceProfile.driver !== targetProfile.driver) return false;
    const srcSsh = sourceProfile.ssh;
    const tgtSsh = targetProfile.ssh;
    if (Boolean(srcSsh) !== Boolean(tgtSsh)) return false;
    if (srcSsh && tgtSsh) {
      if (
        normalizeHost(srcSsh.host) !== normalizeHost(tgtSsh.host) ||
        srcSsh.port !== tgtSsh.port
      ) {
        return false;
      }
    }
    if (
      normalizeHost(sourceProfile.host) === normalizeHost(targetProfile.host) &&
      sourceProfile.port === targetProfile.port &&
      sourceSession.server_version === targetSession.server_version
    ) {
      return true;
    }
  }

  return false;
}
