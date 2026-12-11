import { useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import type { ConnectionInfo } from "../types";

export interface TargetState {
  sessionId: string;
  database: string;
  schema: string;
  databases: string[];
  schemas: string[];
  loading: boolean;
  error: string;
  setSessionId: (value: string) => void;
  setDatabase: (value: string) => void;
  setSchema: (value: string) => void;
}

export function useTarget(
  sessions: ConnectionInfo[],
  initialSessionId?: string,
  initialDatabase?: string,
  initialSchema?: string,
): TargetState {
  const [sessionId, setSessionIdRaw] = useState(initialSessionId ?? "");
  const [database, setDatabaseRaw] = useState(initialDatabase ?? "");
  const [schema, setSchema] = useState(initialSchema ?? "");
  const [databases, setDatabases] = useState<string[]>([]);
  const [schemas, setSchemas] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (sessionId || sessions.length === 0) return;
    const first = sessions[0];
    setSessionIdRaw(first.session_id);
    setDatabaseRaw((prev) => prev || first.current_database);
  }, [sessions, sessionId]);

  useEffect(() => {
    if (!sessionId) {
      setDatabases([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    void api
      .listDatabases(sessionId)
      .then((list) => {
        if (cancelled) return;
        setDatabases(list);
        setDatabaseRaw((prev) => {
          if (prev && list.includes(prev)) return prev;
          const session = sessions.find((item) => item.session_id === sessionId);
          if (session?.current_database && list.includes(session.current_database)) {
            return session.current_database;
          }
          return list[0] ?? "";
        });
      })
      .catch((caught) => {
        if (!cancelled) setError(errorMessage(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // `sessions` is read only as a fallback for the current database.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || !database) {
      setSchemas([]);
      setSchema("");
      return;
    }
    let cancelled = false;
    void api
      .listSchemas(sessionId, database)
      .then((list) => {
        if (cancelled) return;
        setSchemas(list);
        setSchema((prev) => (prev && list.includes(prev) ? prev : list[0] ?? ""));
      })
      .catch((caught) => {
        if (!cancelled) setError(errorMessage(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, database]);

  return {
    sessionId,
    database,
    schema,
    databases,
    schemas,
    loading,
    error,
    setSessionId: (value: string) => {
      setSessionIdRaw(value);
      setDatabaseRaw("");
      setSchema("");
    },
    setDatabase: (value: string) => {
      setDatabaseRaw(value);
      setSchema("");
    },
    setSchema,
  };
}

export function TargetFields({
  label,
  sessions,
  target,
}: {
  label: string;
  sessions: ConnectionInfo[];
  target: TargetState;
}) {
  return (
    <div className="form-grid">
      <div className="field full">
        <label>
          {label} connection
        </label>
        <select
          value={target.sessionId}
          onChange={(event) => target.setSessionId(event.target.value)}
        >
          {sessions.length === 0 ? <option value="">No open session</option> : null}
          {sessions.map((session) => (
            <option key={session.session_id} value={session.session_id}>
              {session.name} · {session.server_version}
              {session.via_ssh ? " · SSH" : ""}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>Database</label>
        <select
          value={target.database}
          onChange={(event) => target.setDatabase(event.target.value)}
          disabled={target.databases.length === 0}
        >
          {target.databases.length === 0 ? (
            <option value={target.database}>{target.database || "—"}</option>
          ) : null}
          {target.databases.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>Schema</label>
        <select
          value={target.schema}
          onChange={(event) => target.setSchema(event.target.value)}
          disabled={target.schemas.length === 0}
        >
          {target.schemas.length === 0 ? (
            <option value={target.schema}>{target.schema || "—"}</option>
          ) : null}
          {target.schemas.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
