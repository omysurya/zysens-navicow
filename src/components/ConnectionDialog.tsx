import { useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { homeDir, join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errorMessage } from "../api";
import type {
  Driver,
  Profile,
  Secrets,
  SshKeyEntry,
  SslMode,
  TestResult,
} from "../types";
import { IconPlug, IconShield } from "./Icons";
import { Modal, Notice, Spinner } from "./ui";

type Notify = (kind: "success" | "error" | "info", message: string) => void;

const colors = ["#2dd4bf", "#60a5fa", "#a78bfa", "#f472b6", "#fbbf24", "#4ade80"];

const defaultPorts: Record<Driver, number> = {
  mysql: 3306,
  postgres: 5432,
  sqlite: 0,
};

const defaultUsers: Record<Driver, string> = {
  mysql: "root",
  postgres: "postgres",
  sqlite: "",
};

function emptyProfile(): Profile {
  return {
    id: "",
    name: "",
    driver: "postgres",
    host: "localhost",
    port: 5432,
    username: "postgres",
    database: "",
    ssl_mode: "preferred",
    color: colors[0],
    group: null,
    ssh: null,
    created_at: "",
    updated_at: "",
  };
}

export function ConnectionDialog({
  profile,
  onClose,
  onSaved,
  notify,
}: {
  profile: Profile | null;
  onClose: () => void;
  onSaved: (profile: Profile) => void;
  notify: Notify;
}) {
  const editing = Boolean(profile);
  const [draft, setDraft] = useState<Profile>(() =>
    profile ? { ...profile } : emptyProfile(),
  );
  const [password, setPassword] = useState("");
  const [sshPassword, setSshPassword] = useState("");
  const [keyPassphrase, setKeyPassphrase] = useState("");
  const [sshEnabled, setSshEnabled] = useState(Boolean(profile?.ssh));
  const [sshDir, setSshDir] = useState<string>("~/.ssh");
  const [sshKeys, setSshKeys] = useState<SshKeyEntry[]>([]);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  useEffect(() => {
    if (!sshEnabled || !isTauri()) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.listSshKeys();
        if (cancelled) return;
        if (res.ssh_dir) setSshDir(res.ssh_dir);
        setSshKeys(res.keys);
      } catch {
        try {
          const dir = await join(await homeDir(), ".ssh");
          if (!cancelled) setSshDir(dir);
        } catch {
          // keep ~/.ssh fallback
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sshEnabled]);

  function update(patch: Partial<Profile>) {
    setDraft((prev) => ({ ...prev, ...patch }));
  }

  function changeDriver(driver: Driver) {
    setDraft((prev) => {
      const previousDefault = defaultPorts[prev.driver];
      const port =
        prev.port === previousDefault || prev.port === 0
          ? defaultPorts[driver]
          : prev.port;
      const prevDefaultUser = defaultUsers[prev.driver];
      const username =
        driver === "sqlite"
          ? ""
          : !prev.username || prev.username === prevDefaultUser
            ? defaultUsers[driver]
            : prev.username;
      return {
        ...prev,
        driver,
        port,
        host: driver === "sqlite" ? "" : prev.host || "localhost",
        username,
      };
    });
  }

  function buildProfile(): Profile {
    return {
      ...draft,
      name: draft.name.trim(),
      host: draft.host.trim(),
      username: draft.username.trim(),
      database: draft.database.trim(),
      ssh: sshEnabled
        ? {
            host: draft.ssh?.host ?? "",
            port: draft.ssh?.port ?? 22,
            username: draft.ssh?.username ?? "",
            auth: draft.ssh?.auth ?? "password",
            private_key_path: draft.ssh?.private_key_path ?? null,
          }
        : null,
    };
  }

  function secrets(): Secrets {
    return {
      db_password: password ? password : undefined,
      ssh_password: sshPassword ? sshPassword : undefined,
      key_passphrase: keyPassphrase ? keyPassphrase : undefined,
    };
  }

  function validate(target: Profile): string | null {
    if (!target.name.trim()) return "Connection name is required.";
    if (target.driver === "sqlite") {
      if (!target.database.trim()) return "SQLite database file is required.";
      return null;
    }
    if (!target.host.trim()) return "Host is required.";
    if (!target.port) return "Port must be greater than zero.";
    if (sshEnabled) {
      if (!target.ssh?.host.trim()) return "SSH host is required.";
      if (!target.ssh?.username.trim()) return "SSH username is required.";
      if (target.ssh.auth === "key" && !target.ssh.private_key_path?.trim()) {
        return "SSH private key path is required.";
      }
    }
    return null;
  }

  async function test() {
    const target = buildProfile();
    const problem = validate(target);
    if (problem) {
      setError(problem);
      return;
    }
    setTesting(true);
    setError("");
    setTestResult(null);
    try {
      const result = await api.testProfile(target, secrets());
      setTestResult(result);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setTesting(false);
    }
  }

  async function save() {
    const target = buildProfile();
    const problem = validate(target);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const result = await api.saveProfile(target, secrets());
      if (result.warnings.length > 0) {
        notify("info", result.warnings.join("\n"));
      }
      notify("success", `Saved connection "${result.profile.name}".`);
      onSaved(result.profile);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function pickSqliteFile() {
    try {
      const selected = await open({
        title: "Select SQLite database",
        multiple: false,
        directory: false,
        filters: [
          { name: "SQLite database", extensions: ["db", "sqlite", "sqlite3", "db3"] },
          { name: "All files", extensions: ["*"] },
        ],
      });
      if (typeof selected === "string") update({ database: selected });
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function resolveSshDir(): Promise<string> {
    if (sshDir && sshDir !== "~/.ssh") return sshDir;
    if (isTauri()) {
      try {
        const res = await api.listSshKeys();
        if (res.ssh_dir) {
          setSshDir(res.ssh_dir);
          setSshKeys(res.keys);
          return res.ssh_dir;
        }
      } catch {
        // fallback to path API
      }
      try {
        const dir = await join(await homeDir(), ".ssh");
        setSshDir(dir);
        return dir;
      } catch {
        // fallback below
      }
    }
    return "~/.ssh";
  }

  async function pickPrivateKey() {
    try {
      const defaultPath = await resolveSshDir();
      const selected = await open({
        title: "Select SSH private key (~/.ssh)",
        multiple: false,
        directory: false,
        defaultPath,
      });
      if (typeof selected === "string") {
        update({
          ssh: {
            host: draft.ssh?.host ?? "",
            port: draft.ssh?.port ?? 22,
            username: draft.ssh?.username ?? "",
            auth: "key",
            private_key_path: selected,
          },
        });
      }
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  return (
    <Modal
      title={editing ? "Edit connection" : "New connection"}
      subtitle={editing ? draft.name : "Native or SSH-tunnelled"}
      wide
      onClose={onClose}
      footer={
        <>
          <button
            className="btn"
            onClick={() => void test()}
            disabled={testing || saving}
            title="Test database connection"
          >
            {testing ? <span className="spinner" /> : <IconPlug size={13} />}
            {testing ? "Testing…" : "Test connection"}
          </button>
          <div className="spacer" />
          <button className="btn ghost" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => void save()} disabled={saving}>
            {saving ? <span className="spinner" /> : null}
            {editing ? "Save changes" : "Create connection"}
          </button>
        </>
      }
    >
      <div className="row-gap">
        {error ? <Notice kind="error">{error}</Notice> : null}
        {testResult ? (
          <Notice kind="ok">
            Connected to {testResult.server_version} · {testResult.databases.length}{" "}
            database{testResult.databases.length === 1 ? "" : "s"} visible
            {testResult.via_ssh ? " · via SSH tunnel" : ""}.
          </Notice>
        ) : null}

        <div className="form-grid">
          <div className="field">
            <label htmlFor="conn-name">Connection name</label>
            <input
              id="conn-name"
              value={draft.name}
              placeholder="Production analytics"
              onChange={(event) => update({ name: event.target.value })}
              autoFocus
            />
          </div>
          <div className="field">
            <label htmlFor="conn-driver">Engine</label>
            <select
              id="conn-driver"
              value={draft.driver}
              onChange={(event) => changeDriver(event.target.value as Driver)}
            >
              <option value="postgres">PostgreSQL</option>
              <option value="mysql">MySQL / MariaDB</option>
              <option value="sqlite">SQLite</option>
            </select>
          </div>

          {draft.driver === "sqlite" ? (
            <div className="field full">
              <label htmlFor="conn-file">Database file</label>
              <div className="inline grow">
                <input
                  id="conn-file"
                  value={draft.database}
                  placeholder="/path/to/database.sqlite"
                  onChange={(event) => update({ database: event.target.value })}
                />
                <button className="btn" onClick={() => void pickSqliteFile()}>
                  Browse…
                </button>
              </div>
              <span className="hint">
                The file is opened in place. NaviCow never copies the database.
              </span>
            </div>
          ) : (
            <>
              <div className="field">
                <label htmlFor="conn-host">Host</label>
                <input
                  id="conn-host"
                  value={draft.host}
                  onChange={(event) => update({ host: event.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="conn-port">Port</label>
                <input
                  id="conn-port"
                  type="number"
                  value={draft.port || ""}
                  onChange={(event) =>
                    update({ port: Number(event.target.value) || 0 })
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="conn-user">Username</label>
                <input
                  id="conn-user"
                  value={draft.username}
                  onChange={(event) => update({ username: event.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="conn-pass">Password</label>
                <input
                  id="conn-pass"
                  type="password"
                  value={password}
                  placeholder={editing ? "Keep stored password" : "Optional"}
                  onChange={(event) => setPassword(event.target.value)}
                />
                <span className="hint">
                  Stored in the operating system keychain, never in profiles.json.
                </span>
              </div>
              <div className="field">
                <label htmlFor="conn-db">Default database</label>
                <input
                  id="conn-db"
                  value={draft.database}
                  placeholder={draft.driver === "postgres" ? "postgres" : "app"}
                  onChange={(event) => update({ database: event.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="conn-ssl">TLS mode</label>
                <select
                  id="conn-ssl"
                  value={draft.ssl_mode}
                  onChange={(event) =>
                    update({ ssl_mode: event.target.value as SslMode })
                  }
                >
                  <option value="disabled">Disabled</option>
                  <option value="preferred">Preferred</option>
                  <option value="require">Require</option>
                  <option value="verify-ca">Verify CA</option>
                  <option value="verify-identity">Verify identity</option>
                </select>
              </div>
            </>
          )}

          <div className="field">
            <label>Colour tag</label>
            <div className="inline" style={{ height: 32 }}>
              {colors.map((color) => (
                <button
                  key={color}
                  title={`Set connection color ${color}`}
                  aria-label={`Colour ${color}`}
                  onClick={() => update({ color })}
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: 9,
                    background: color,
                    border:
                      draft.color === color
                        ? "2px solid #fff"
                        : "2px solid transparent",
                    padding: 0,
                  }}
                />
              ))}
            </div>
          </div>
          <div className="field">
            <label htmlFor="conn-group">Group</label>
            <input
              id="conn-group"
              value={draft.group ?? ""}
              placeholder="Optional, e.g. Production"
              onChange={(event) =>
                update({ group: event.target.value || null })
              }
            />
          </div>
        </div>

        <div className="section">
          <div className="section-title">
            <IconShield size={12} /> SSH tunnel
          </div>
          <div className="check-row" style={{ marginBottom: sshEnabled ? 10 : 0 }}>
            <input
              id="ssh-enabled"
              type="checkbox"
              checked={sshEnabled}
              onChange={(event) => {
                setSshEnabled(event.target.checked);
                if (event.target.checked && !draft.ssh) {
                  update({
                    ssh: {
                      host: "",
                      port: 22,
                      username: "",
                      auth: "key",
                      private_key_path: null,
                    },
                  });
                }
              }}
            />
            <label htmlFor="ssh-enabled">
              Connect through an SSH bastion instead of a direct socket
            </label>
          </div>

          {sshEnabled ? (
            <div className="form-grid">
              <div className="field">
                <label htmlFor="ssh-host">SSH host</label>
                <input
                  id="ssh-host"
                  value={draft.ssh?.host ?? ""}
                  onChange={(event) =>
                    update({
                      ssh: {
                        host: event.target.value,
                        port: draft.ssh?.port ?? 22,
                        username: draft.ssh?.username ?? "",
                        auth: draft.ssh?.auth ?? "password",
                        private_key_path: draft.ssh?.private_key_path ?? null,
                      },
                    })
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="ssh-port">SSH port</label>
                <input
                  id="ssh-port"
                  type="number"
                  value={draft.ssh?.port ?? 22}
                  onChange={(event) =>
                    update({
                      ssh: {
                        host: draft.ssh?.host ?? "",
                        port: Number(event.target.value) || 22,
                        username: draft.ssh?.username ?? "",
                        auth: draft.ssh?.auth ?? "password",
                        private_key_path: draft.ssh?.private_key_path ?? null,
                      },
                    })
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="ssh-user">SSH username</label>
                <input
                  id="ssh-user"
                  value={draft.ssh?.username ?? ""}
                  onChange={(event) =>
                    update({
                      ssh: {
                        host: draft.ssh?.host ?? "",
                        port: draft.ssh?.port ?? 22,
                        username: event.target.value,
                        auth: draft.ssh?.auth ?? "password",
                        private_key_path: draft.ssh?.private_key_path ?? null,
                      },
                    })
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="ssh-auth">Authentication</label>
                <select
                  id="ssh-auth"
                  value={draft.ssh?.auth ?? "key"}
                  onChange={(event) =>
                    update({
                      ssh: {
                        host: draft.ssh?.host ?? "",
                        port: draft.ssh?.port ?? 22,
                        username: draft.ssh?.username ?? "",
                        auth: event.target.value as "password" | "key",
                        private_key_path: draft.ssh?.private_key_path ?? null,
                      },
                    })
                  }
                >
                  <option value="key">Private key (~/.ssh)</option>
                  <option value="password">Password</option>
                </select>
              </div>

              {(draft.ssh?.auth ?? "key") === "key" ? (
                <>
                  <div className="field full">
                    <label htmlFor="ssh-key-preset">Key from ~/.ssh</label>
                    <select
                      id="ssh-key-preset"
                      value={
                        sshKeys.some(
                          (item) => item.path === draft.ssh?.private_key_path,
                        )
                          ? (draft.ssh?.private_key_path ?? "")
                          : ["~/.ssh/id_ed25519", "~/.ssh/id_rsa", "~/.ssh/id_ecdsa"].includes(
                                draft.ssh?.private_key_path ?? "",
                              )
                            ? (draft.ssh?.private_key_path ?? "")
                            : ""
                      }
                      onChange={(event) => {
                        const chosen = event.target.value;
                        if (!chosen) return;
                        update({
                          ssh: {
                            host: draft.ssh?.host ?? "",
                            port: draft.ssh?.port ?? 22,
                            username: draft.ssh?.username ?? "",
                            auth: "key",
                            private_key_path: chosen,
                          },
                        });
                      }}
                    >
                      <option value="">
                        {sshKeys.length > 0
                          ? `Select a key from ~/.ssh (${sshKeys.length} found) or browse…`
                          : "Choose a common ~/.ssh key or click Browse…"}
                      </option>
                      {sshKeys.length > 0 ? (
                        sshKeys.map((item) => (
                          <option key={item.path} value={item.path}>
                            {item.name} ({item.path})
                          </option>
                        ))
                      ) : (
                        <>
                          <option value="~/.ssh/id_ed25519">~/.ssh/id_ed25519</option>
                          <option value="~/.ssh/id_rsa">~/.ssh/id_rsa</option>
                          <option value="~/.ssh/id_ecdsa">~/.ssh/id_ecdsa</option>
                        </>
                      )}
                    </select>
                  </div>
                  <div className="field full">
                    <label htmlFor="ssh-key">Private key</label>
                    <div className="inline grow">
                      <input
                        id="ssh-key"
                        value={draft.ssh?.private_key_path ?? ""}
                        placeholder="~/.ssh/id_ed25519"
                        onChange={(event) =>
                          update({
                            ssh: {
                              host: draft.ssh?.host ?? "",
                              port: draft.ssh?.port ?? 22,
                              username: draft.ssh?.username ?? "",
                              auth: "key",
                              private_key_path: event.target.value,
                            },
                          })
                        }
                      />
                      <button
                        className="btn"
                        type="button"
                        onClick={() => void pickPrivateKey()}
                        title={`Browse SSH private key (default: ${sshDir})`}
                      >
                        Browse ~/.ssh…
                      </button>
                    </div>
                    <span className="hint">
                      Default folder: <span className="mono">{sshDir}</span>. The key is
                      read locally; host keys are accepted on first use.
                    </span>
                  </div>
                  <div className="field">
                    <label htmlFor="ssh-passphrase">Key passphrase</label>
                    <input
                      id="ssh-passphrase"
                      type="password"
                      value={keyPassphrase}
                      placeholder={editing ? "Keep stored passphrase" : "Optional"}
                      onChange={(event) => setKeyPassphrase(event.target.value)}
                    />
                  </div>
                </>
              ) : (
                <div className="field">
                  <label htmlFor="ssh-password">SSH password</label>
                  <input
                    id="ssh-password"
                    type="password"
                    value={sshPassword}
                    placeholder={editing ? "Keep stored password" : "Optional"}
                    onChange={(event) => setSshPassword(event.target.value)}
                  />
                </div>
              )}
            </div>
          ) : null}
        </div>

        <Notice>
          NaviCow opens connections directly from this machine. Profiles persist
          without secrets; passwords go to the OS keychain.
        </Notice>

        {testing ? <Spinner label="Opening a short-lived test session…" /> : null}
      </div>
    </Modal>
  );
}
