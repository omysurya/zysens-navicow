//! Tauri command surface.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use navicore::model::*;
use navicore::{export, import, sync, transfer, Session};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::profiles::{SaveProfileResult, SecretStore};
use crate::state::{AppState, SessionEntry};

#[derive(Debug, Clone, Serialize)]
pub struct OperationProgress {
    pub operation_id: String,
    pub current: u64,
    pub total: Option<u64>,
    pub message: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ConnectOverrides {
    pub password: Option<String>,
    pub ssh_password: Option<String>,
    pub key_passphrase: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TestResult {
    pub server_version: String,
    pub databases: Vec<String>,
    pub via_ssh: bool,
    pub driver: Driver,
}

#[derive(Debug, Clone, Serialize)]
pub struct DemoConnectionResult {
    pub profile: Profile,
    pub session: ConnectionInfo,
    pub db_path: String,
    pub seeded: bool,
}

const DEMO_PROFILE_ID: &str = "demo-sqlite";

const DEMO_SEED_STATEMENTS: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        full_name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        city TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'standard',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
    )",
    "CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sku TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        price REAL NOT NULL,
        stock INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
    )",
    "CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        status TEXT NOT NULL,
        total_amount REAL NOT NULL,
        ordered_at TEXT NOT NULL,
        notes TEXT
    )",
    "CREATE TABLE IF NOT EXISTS order_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id),
        product_id INTEGER NOT NULL REFERENCES products(id),
        quantity INTEGER NOT NULL,
        unit_price REAL NOT NULL
    )",
    "CREATE VIEW IF NOT EXISTS v_order_summary AS
        SELECT o.id AS order_id, c.full_name AS customer_name, c.tier, o.status, o.total_amount, o.ordered_at
        FROM orders o
        JOIN customers c ON c.id = o.customer_id",
    "INSERT INTO customers (id, full_name, email, city, tier, active, created_at) VALUES
        (1, 'Alya Pratama', 'alya@example.com', 'Jakarta', 'gold', 1, '2026-01-10 09:15:00'),
        (2, 'Bima Santoso', 'bima@example.com', 'Bandung', 'silver', 1, '2026-01-18 14:22:00'),
        (3, 'Citra Lestari', 'citra@example.com', 'Surabaya', 'gold', 1, '2026-02-03 11:05:00'),
        (4, 'Dimas Wijaya', 'dimas@example.com', 'Yogyakarta', 'standard', 1, '2026-02-19 16:40:00'),
        (5, 'Eka Putri', 'eka@example.com', 'Medan', 'silver', 0, '2026-03-01 08:30:00'),
        (6, 'Fajar Nugroho', 'fajar@example.com', 'Semarang', 'standard', 1, '2026-03-14 13:12:00')",
    "INSERT INTO products (id, sku, name, category, price, stock, updated_at) VALUES
        (1, 'NC-KEY-01', 'Mechanical Keyboard 75%', 'Peripherals', 129.00, 24, '2026-03-01 10:00:00'),
        (2, 'NC-MOU-02', 'Ergonomic Wireless Mouse', 'Peripherals', 69.50, 40, '2026-03-01 10:00:00'),
        (3, 'NC-MON-03', '27-inch 4K IPS Monitor', 'Displays', 389.00, 12, '2026-03-02 12:00:00'),
        (4, 'NC-HUB-04', 'USB-C 8-in-1 Dock', 'Accessories', 54.00, 55, '2026-03-03 09:30:00'),
        (5, 'NC-SSD-05', 'NVMe SSD 2TB', 'Storage', 165.00, 18, '2026-03-04 15:45:00'),
        (6, 'NC-STD-06', 'Aluminum Laptop Stand', 'Accessories', 42.00, 33, '2026-03-05 11:20:00')",
    "INSERT INTO orders (id, customer_id, status, total_amount, ordered_at, notes) VALUES
        (101, 1, 'completed', 198.50, '2026-03-10 10:15:00', 'Express courier'),
        (102, 2, 'completed', 389.00, '2026-03-11 15:40:00', NULL),
        (103, 3, 'processing', 219.00, '2026-03-12 09:05:00', 'Include invoice PDF'),
        (104, 1, 'completed', 165.00, '2026-03-13 18:20:00', NULL),
        (105, 4, 'pending', 96.00, '2026-03-14 11:50:00', 'Awaiting payment confirmation'),
        (106, 6, 'cancelled', 69.50, '2026-03-15 16:05:00', 'Customer changed model')",
    "INSERT INTO order_items (id, order_id, product_id, quantity, unit_price) VALUES
        (1, 101, 1, 1, 129.00),
        (2, 101, 2, 1, 69.50),
        (3, 102, 3, 1, 389.00),
        (4, 103, 5, 1, 165.00),
        (5, 103, 4, 1, 54.00),
        (6, 104, 5, 1, 165.00),
        (7, 105, 4, 1, 54.00),
        (8, 105, 6, 1, 42.00)",
];

fn fmt(error: anyhow::Error) -> String {
    format!("{error:#}")
}

fn progress_handler(app: AppHandle, operation_id: String) -> impl FnMut(Progress) + Send {
    move |progress| {
        let _ = app.emit(
            "navicow-progress",
            OperationProgress {
                operation_id: operation_id.clone(),
                current: progress.current,
                total: progress.total,
                message: progress.message,
            },
        );
    }
}

async fn session_entry(state: &AppState, session_id: &str) -> Result<Arc<SessionEntry>, String> {
    let entry = state
        .sessions
        .lock()
        .await
        .get(session_id)
        .cloned()
        .ok_or_else(|| "connection is no longer open".to_string())?;
    if entry.session.is_closed() {
        return Err("connection is closed".to_string());
    }
    Ok(entry)
}

async fn run_cancellable<T, F>(session: &Session, fut: F) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    let mut cancel_rx = session.subscribe_cancel();
    if *cancel_rx.borrow() || session.is_closed() {
        return Err("connection is closed".to_string());
    }
    tokio::select! {
        _ = cancel_rx.changed() => Err("operation cancelled: connection disconnected".to_string()),
        res = fut => res,
    }
}

fn build_config(profile: &Profile, overrides: &ConnectOverrides) -> Result<ConnectionConfig> {
    let password = match &overrides.password {
        Some(value) => value.clone(),
        None => SecretStore::db_password(&profile.id).unwrap_or_default(),
    };

    let ssh = match &profile.ssh {
        None => None,
        Some(ssh) => {
            if ssh.host.trim().is_empty() {
                bail!("SSH host is required");
            }
            let auth = match ssh.auth {
                SshAuthKind::Password => {
                    let value = match &overrides.ssh_password {
                        Some(value) => value.clone(),
                        None => SecretStore::ssh_password(&profile.id).unwrap_or_default(),
                    };
                    SshAuthRuntime::Password(value)
                }
                SshAuthKind::Key => {
                    let path = ssh
                        .private_key_path
                        .as_deref()
                        .filter(|path| !path.trim().is_empty())
                        .context("SSH private key path is required")?;
                    let passphrase = match &overrides.key_passphrase {
                        Some(value) => {
                            if value.is_empty() {
                                None
                            } else {
                                Some(value.clone())
                            }
                        }
                        None => SecretStore::key_passphrase(&profile.id),
                    };
                    SshAuthRuntime::Key {
                        path: expand_home(path),
                        passphrase,
                    }
                }
            };
            Some(SshRuntime {
                host: ssh.host.clone(),
                port: ssh.port,
                username: ssh.username.clone(),
                auth,
            })
        }
    };

    Ok(ConnectionConfig {
        id: profile.id.clone(),
        name: profile.name.clone(),
        driver: profile.driver,
        host: profile.host.clone(),
        port: profile.port,
        username: profile.username.clone(),
        password,
        database: profile.database.clone(),
        ssl_mode: profile.ssl_mode,
        ssh,
    })
}

fn expand_home(path: &str) -> String {
    if path == "~" || path.starts_with("~/") {
        if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
            return format!("{}{}", home, &path[1..]);
        }
    }
    path.to_string()
}

async fn open_session(config: ConnectionConfig) -> Result<Session> {
    tokio::time::timeout(Duration::from_secs(60), Session::open(config))
        .await
        .map_err(|_| anyhow::anyhow!("connection timed out"))?
}

#[tauri::command]
pub async fn list_profiles(state: State<'_, AppState>) -> Result<Vec<Profile>, String> {
    Ok(state.profiles.list().await)
}

#[tauri::command]
pub async fn save_profile(
    state: State<'_, AppState>,
    profile: Profile,
    secrets: Option<Secrets>,
) -> Result<SaveProfileResult, String> {
    let saved = state.profiles.upsert(profile).await.map_err(fmt)?;
    let mut warnings = saved.warnings;
    if let Some(secrets) = secrets {
        warnings.extend(
            state
                .profiles
                .store_secrets(&saved.profile.id, &secrets)
                .await,
        );
    }
    Ok(SaveProfileResult {
        profile: saved.profile,
        warnings,
    })
}

#[tauri::command]
pub async fn delete_profile(state: State<'_, AppState>, profile_id: String) -> Result<(), String> {
    let is_open = state
        .sessions
        .lock()
        .await
        .values()
        .any(|entry| entry.info.profile_id == profile_id);
    if is_open {
        return Err("Cannot delete an open connection. Please disconnect it first.".to_string());
    }
    state.profiles.delete(&profile_id).await.map_err(fmt)
}

#[tauri::command]
pub async fn test_profile(
    profile: Profile,
    secrets: Option<Secrets>,
    overrides: Option<ConnectOverrides>,
) -> Result<TestResult, String> {
    let mut overrides = overrides.unwrap_or_default();
    if let Some(secrets) = secrets {
        if overrides.password.is_none() {
            overrides.password = secrets.db_password;
        }
        if overrides.ssh_password.is_none() {
            overrides.ssh_password = secrets.ssh_password;
        }
        if overrides.key_passphrase.is_none() {
            overrides.key_passphrase = secrets.key_passphrase;
        }
    }
    let config = build_config(&profile, &overrides).map_err(fmt)?;
    let driver = config.driver;
    let session = open_session(config).await.map_err(fmt)?;
    let server_version = session
        .server_version()
        .await
        .unwrap_or_else(|_| "unknown".to_string());
    let databases = session.list_databases().await.unwrap_or_default();
    let via_ssh = session.via_ssh();
    session.close().await;
    Ok(TestResult {
        server_version,
        databases,
        via_ssh,
        driver,
    })
}

#[tauri::command]
pub async fn connect_profile(
    state: State<'_, AppState>,
    profile_id: String,
    overrides: Option<ConnectOverrides>,
) -> Result<ConnectionInfo, String> {
    let profile = state
        .profiles
        .get(&profile_id)
        .await
        .ok_or_else(|| "connection profile not found".to_string())?;
    let overrides = overrides.unwrap_or_default();
    let config = build_config(&profile, &overrides).map_err(fmt)?;
    let session = Arc::new(open_session(config).await.map_err(fmt)?);

    let server_version = tokio::time::timeout(Duration::from_secs(15), session.server_version())
        .await
        .ok()
        .and_then(|result| result.ok())
        .unwrap_or_else(|| "unknown".to_string());
    let mut databases = tokio::time::timeout(Duration::from_secs(15), session.list_databases())
        .await
        .ok()
        .and_then(|result| result.ok())
        .unwrap_or_default();
    if databases.is_empty() && !profile.database.trim().is_empty() {
        databases.push(profile.database.clone());
    }

    let info = ConnectionInfo {
        session_id: uuid::Uuid::new_v4().to_string(),
        profile_id: profile.id.clone(),
        name: profile.name.clone(),
        driver: profile.driver,
        server_version,
        current_database: profile.database.clone(),
        databases,
        via_ssh: session.via_ssh(),
    };
    state.sessions.lock().await.insert(
        info.session_id.clone(),
        Arc::new(SessionEntry {
            info: info.clone(),
            session,
        }),
    );
    Ok(info)
}

#[tauri::command]
pub async fn create_demo_connection(
    app: AppHandle,
    state: State<'_, AppState>,
    reset: Option<bool>,
) -> Result<DemoConnectionResult, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("cannot resolve app data directory: {error}"))?;
    let demo_dir = data_dir.join("demo");
    std::fs::create_dir_all(&demo_dir)
        .map_err(|error| format!("cannot create demo directory: {error}"))?;
    let db_path = demo_dir.join("navicow-demo.sqlite");
    let db_path_str = db_path.to_string_lossy().into_owned();
    let should_reset = reset.unwrap_or(false);

    if should_reset {
        let entries: Vec<Arc<SessionEntry>> = {
            let mut sessions = state.sessions.lock().await;
            let ids: Vec<String> = sessions
                .values()
                .filter(|entry| entry.info.profile_id == DEMO_PROFILE_ID)
                .map(|entry| entry.info.session_id.clone())
                .collect();
            ids.iter().filter_map(|id| sessions.remove(id)).collect()
        };
        for entry in entries {
            entry.session.close().await;
        }
        for suffix in ["", "-wal", "-shm"] {
            let candidate = std::path::PathBuf::from(format!("{db_path_str}{suffix}"));
            if candidate.exists() {
                let _ = std::fs::remove_file(candidate);
            }
        }
    }

    let file_missing = !db_path.exists();
    let saved = state
        .profiles
        .upsert(Profile {
            id: DEMO_PROFILE_ID.to_string(),
            name: "NaviCow Demo (SQLite)".to_string(),
            driver: Driver::Sqlite,
            host: String::new(),
            port: 0,
            username: String::new(),
            database: db_path_str.clone(),
            ssl_mode: SslMode::Disabled,
            color: "#2dd4bf".to_string(),
            group: Some("Demo".to_string()),
            ssh: None,
            created_at: String::new(),
            updated_at: String::new(),
        })
        .await
        .map_err(fmt)?;

    if !should_reset && !file_missing {
        let existing = {
            let sessions = state.sessions.lock().await;
            sessions
                .values()
                .find(|entry| entry.info.profile_id == DEMO_PROFILE_ID)
                .map(|entry| entry.info.clone())
        };
        if let Some(info) = existing {
            return Ok(DemoConnectionResult {
                profile: saved.profile,
                session: info,
                db_path: db_path_str,
                seeded: false,
            });
        }
    }

    let config = build_config(&saved.profile, &ConnectOverrides::default()).map_err(fmt)?;
    let session = Arc::new(open_session(config).await.map_err(fmt)?);

    let needs_seed = file_missing
        || session
            .list_objects(&db_path_str, "main")
            .await
            .map(|objects| objects.is_empty())
            .unwrap_or(true);

    if needs_seed {
        let statements: Vec<String> = DEMO_SEED_STATEMENTS
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        session
            .execute_batch(&db_path_str, &statements)
            .await
            .map_err(fmt)?;
    }

    let server_version = tokio::time::timeout(Duration::from_secs(15), session.server_version())
        .await
        .ok()
        .and_then(|result| result.ok())
        .unwrap_or_else(|| "SQLite embedded".to_string());
    let databases = tokio::time::timeout(Duration::from_secs(15), session.list_databases())
        .await
        .ok()
        .and_then(|result| result.ok())
        .unwrap_or_else(|| vec![db_path_str.clone()]);

    let info = ConnectionInfo {
        session_id: uuid::Uuid::new_v4().to_string(),
        profile_id: saved.profile.id.clone(),
        name: saved.profile.name.clone(),
        driver: saved.profile.driver,
        server_version,
        current_database: db_path_str.clone(),
        databases,
        via_ssh: session.via_ssh(),
    };
    state.sessions.lock().await.insert(
        info.session_id.clone(),
        Arc::new(SessionEntry {
            info: info.clone(),
            session,
        }),
    );

    Ok(DemoConnectionResult {
        profile: saved.profile,
        session: info,
        db_path: db_path_str,
        seeded: needs_seed,
    })
}

#[tauri::command]
pub async fn disconnect_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let entry = state.sessions.lock().await.remove(&session_id);
    if let Some(entry) = entry {
        entry.session.close().await;
        drop(entry);
    }
    Ok(())
}

#[tauri::command]
pub async fn list_sessions(state: State<'_, AppState>) -> Result<Vec<ConnectionInfo>, String> {
    let mut sessions: Vec<ConnectionInfo> = state
        .sessions
        .lock()
        .await
        .values()
        .map(|entry| entry.info.clone())
        .collect();
    sessions.sort_by_key(|entry| entry.name.to_lowercase());
    Ok(sessions)
}

#[tauri::command]
pub async fn list_databases(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<String>, String> {
    let entry = session_entry(&state, &session_id).await?;
    entry.session.list_databases().await.map_err(fmt)
}

#[tauri::command]
pub async fn list_schemas(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
) -> Result<Vec<String>, String> {
    let entry = session_entry(&state, &session_id).await?;
    entry.session.list_schemas(&database).await.map_err(fmt)
}

#[tauri::command]
pub async fn list_objects(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    schema: String,
) -> Result<Vec<DbObject>, String> {
    let entry = session_entry(&state, &session_id).await?;
    entry
        .session
        .list_objects(&database, &schema)
        .await
        .map_err(fmt)
}

#[tauri::command]
pub async fn list_columns(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    schema: String,
    table: String,
) -> Result<Vec<ColumnDef>, String> {
    let entry = session_entry(&state, &session_id).await?;
    entry
        .session
        .columns(&database, &schema, &table)
        .await
        .map_err(fmt)
}

#[tauri::command]
pub async fn get_table_schema(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    schema: String,
    table: String,
) -> Result<TableSchema, String> {
    let entry = session_entry(&state, &session_id).await?;
    entry
        .session
        .table_schema(&database, &schema, &table)
        .await
        .map_err(fmt)
}

#[tauri::command]
pub async fn fetch_table(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    schema: String,
    table: String,
    order_by: Option<String>,
    order_dir: Option<String>,
    order_clause: Option<String>,
    group_by: Option<String>,
    filter: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<StatementResult, String> {
    let entry = session_entry(&state, &session_id).await?;
    let order = order_by.map(|column| (column, order_dir.unwrap_or_else(|| "asc".to_string())));
    run_cancellable(&entry.session, async {
        entry
            .session
            .fetch_table(
                &database,
                &schema,
                &table,
                order,
                order_clause,
                group_by,
                filter,
                limit.unwrap_or(200).clamp(1, 5_000),
                offset.unwrap_or(0),
            )
            .await
            .map_err(fmt)
    })
    .await
}

#[tauri::command]
pub async fn count_table(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    schema: String,
    table: String,
    filter: Option<String>,
    group_by: Option<String>,
) -> Result<i64, String> {
    let entry = session_entry(&state, &session_id).await?;
    run_cancellable(&entry.session, async {
        entry
            .session
            .count_table(&database, &schema, &table, filter, group_by)
            .await
            .map_err(fmt)
    })
    .await
}

#[tauri::command]
pub async fn execute_sql(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    sql: String,
    max_rows: Option<u32>,
) -> Result<QueryResponse, String> {
    let entry = session_entry(&state, &session_id).await?;
    let max_rows = max_rows.unwrap_or(10_000).clamp(1, 100_000) as usize;
    run_cancellable(&entry.session, async {
        entry
            .session
            .execute_script(&database, &sql, max_rows)
            .await
            .map_err(fmt)
    })
    .await
}

#[tauri::command]
pub async fn export_data(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    request: export::ExportRequest,
    operation_id: Option<String>,
) -> Result<export::ExportSummary, String> {
    let entry = session_entry(&state, &session_id).await?;
    let mut handler = progress_handler(app, operation_id.unwrap_or_else(|| "export".to_string()));
    run_cancellable(&entry.session, async {
        export::export(&entry.session, &request, &mut handler)
            .await
            .map_err(fmt)
    })
    .await
}

#[tauri::command]
pub async fn import_data(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    request: import::ImportRequest,
    operation_id: Option<String>,
) -> Result<import::ImportSummary, String> {
    let entry = session_entry(&state, &session_id).await?;
    let mut handler = progress_handler(app, operation_id.unwrap_or_else(|| "import".to_string()));
    run_cancellable(&entry.session, async {
        import::import(&entry.session, &request, &mut handler)
            .await
            .map_err(fmt)
    })
    .await
}

#[tauri::command]
pub async fn preview_import(
    state: State<'_, AppState>,
    session_id: String,
    format: import::ImportFormat,
    input_path: String,
    delimiter: Option<String>,
    has_header: bool,
    preview_rows: Option<usize>,
) -> Result<import::ImportPreviewResponse, String> {
    let entry = session_entry(&state, &session_id).await?;
    import::preview_import(
        format,
        &input_path,
        delimiter.as_deref(),
        has_header,
        preview_rows.unwrap_or(10),
        entry.session.driver(),
    )
    .await
    .map_err(fmt)
}

fn normalize_endpoint_host(host: &str) -> String {
    let lower = host.trim().to_ascii_lowercase();
    if lower == "localhost" || lower == "::1" || lower == "[::1]" {
        "127.0.0.1".to_string()
    } else {
        lower
    }
}

async fn ensure_distinct_server_and_database(
    state: &AppState,
    source: &SessionEntry,
    target: &SessionEntry,
    source_db: &str,
    target_db: &str,
) -> Result<(), String> {
    let src_db = source_db.trim().to_ascii_lowercase();
    let tgt_db = target_db.trim().to_ascii_lowercase();
    if src_db.is_empty() || tgt_db.is_empty() || src_db != tgt_db {
        return Ok(());
    }

    let same_session_or_profile = source.info.session_id == target.info.session_id
        || (!source.info.profile_id.is_empty()
            && source.info.profile_id == target.info.profile_id);

    let same_server = if same_session_or_profile {
        true
    } else if let (Some(src_prof), Some(tgt_prof)) = (
        state.profiles.get(&source.info.profile_id).await,
        state.profiles.get(&target.info.profile_id).await,
    ) {
        let same_ssh = match (&src_prof.ssh, &tgt_prof.ssh) {
            (None, None) => true,
            (Some(a), Some(b)) => {
                normalize_endpoint_host(&a.host) == normalize_endpoint_host(&b.host)
                    && a.port == b.port
            }
            _ => false,
        };
        src_prof.driver == tgt_prof.driver
            && same_ssh
            && normalize_endpoint_host(&src_prof.host) == normalize_endpoint_host(&tgt_prof.host)
            && src_prof.port == tgt_prof.port
            && source.info.server_version == target.info.server_version
    } else {
        false
    };

    if same_server {
        return Err(
            "Source and target server and database cannot be identical. Choose a different target server or database."
                .to_string(),
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn transfer_data(
    app: AppHandle,
    state: State<'_, AppState>,
    source_session_id: String,
    target_session_id: String,
    request: transfer::TransferRequest,
    operation_id: Option<String>,
) -> Result<transfer::TransferSummary, String> {
    let source = session_entry(&state, &source_session_id).await?;
    let target = session_entry(&state, &target_session_id).await?;
    ensure_distinct_server_and_database(
        &state,
        &source,
        &target,
        &request.source_database,
        &request.target_database,
    )
    .await?;
    let mut handler = progress_handler(app, operation_id.unwrap_or_else(|| "transfer".to_string()));
    transfer::transfer(&source.session, &target.session, &request, &mut handler)
        .await
        .map_err(fmt)
}

#[tauri::command]
pub async fn transfer_to_file(
    app: AppHandle,
    state: State<'_, AppState>,
    source_session_id: String,
    output_path: String,
    target_driver: navicore::model::Driver,
    request: transfer::TransferRequest,
    operation_id: Option<String>,
) -> Result<transfer::TransferSummary, String> {
    let source = session_entry(&state, &source_session_id).await?;
    let mut handler =
        progress_handler(app, operation_id.unwrap_or_else(|| "transfer-file".to_string()));
    transfer::transfer_to_file(
        &source.session,
        std::path::Path::new(&output_path),
        target_driver,
        &request,
        &mut handler,
    )
    .await
    .map_err(fmt)
}

#[tauri::command]
pub async fn structure_plan(
    state: State<'_, AppState>,
    source_session_id: String,
    target_session_id: String,
    request: sync::StructureSyncRequest,
) -> Result<sync::StructurePlan, String> {
    let source = session_entry(&state, &source_session_id).await?;
    let target = session_entry(&state, &target_session_id).await?;
    ensure_distinct_server_and_database(
        &state,
        &source,
        &target,
        &request.source_database,
        &request.target_database,
    )
    .await?;
    sync::structure_plan(&source.session, &target.session, &request)
        .await
        .map_err(fmt)
}

#[tauri::command]
pub async fn apply_structure_plan(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    database: String,
    statements: Vec<String>,
    operation_id: Option<String>,
) -> Result<sync::ApplySummary, String> {
    let entry = session_entry(&state, &session_id).await?;
    let mut handler = progress_handler(
        app,
        operation_id.unwrap_or_else(|| "structure-apply".to_string()),
    );
    let started = std::time::Instant::now();
    let total = statements.len();
    run_cancellable(&entry.session, async {
        for (index, statement) in statements.iter().enumerate() {
            entry
                .session
                .execute_statement(&database, statement)
                .await
                .with_context(|| format!("statement {} failed", index + 1))
                .map_err(fmt)?;
            handler(Progress {
                current: index as u64 + 1,
                total: Some(total as u64),
                message: format!("Applied {}/{} statements", index + 1, total),
            });
        }
        Ok(sync::ApplySummary {
            statements: total,
            duration_ms: started.elapsed().as_millis() as u64,
        })
    })
    .await
}

#[tauri::command]
pub async fn data_plan(
    state: State<'_, AppState>,
    source_session_id: String,
    target_session_id: String,
    request: sync::DataSyncRequest,
) -> Result<sync::DataSyncPlan, String> {
    let source = session_entry(&state, &source_session_id).await?;
    let target = session_entry(&state, &target_session_id).await?;
    ensure_distinct_server_and_database(
        &state,
        &source,
        &target,
        &request.source_database,
        &request.target_database,
    )
    .await?;
    sync::data_plan(&source.session, &target.session, &request)
        .await
        .map_err(fmt)
}

#[tauri::command]
pub async fn apply_data_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    source_session_id: String,
    target_session_id: String,
    request: sync::DataSyncRequest,
    operation_id: Option<String>,
) -> Result<sync::DataSyncSummary, String> {
    let source = session_entry(&state, &source_session_id).await?;
    let target = session_entry(&state, &target_session_id).await?;
    ensure_distinct_server_and_database(
        &state,
        &source,
        &target,
        &request.source_database,
        &request.target_database,
    )
    .await?;
    let mut handler =
        progress_handler(app, operation_id.unwrap_or_else(|| "data-sync".to_string()));
    sync::apply_data_sync(&source.session, &target.session, &request, &mut handler)
        .await
        .map_err(fmt)
}

#[tauri::command]
pub async fn write_binary_file(path: String, data: Vec<u8>) -> Result<usize, String> {
    let len = data.len();
    tokio::fs::write(&path, &data)
        .await
        .map_err(|error| format!("cannot write {path}: {error}"))?;
    Ok(len)
}

#[derive(Debug, Clone, Serialize)]
pub struct SshKeyEntry {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SshKeyList {
    pub ssh_dir: String,
    pub keys: Vec<SshKeyEntry>,
}

fn is_ssh_non_key_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with('.')
        || lower.ends_with(".pub")
        || lower == "config"
        || lower == "environment"
        || lower.starts_with("known_hosts")
        || lower.starts_with("authorized_keys")
        || lower.starts_with("agent")
}

#[tauri::command]
pub async fn list_ssh_keys(app: AppHandle) -> Result<SshKeyList, String> {
    let home = app
        .path()
        .home_dir()
        .ok()
        .or_else(|| {
            std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(std::path::PathBuf::from)
        })
        .ok_or_else(|| "cannot resolve home directory".to_string())?;
    let ssh_path = home.join(".ssh");
    let ssh_dir = ssh_path.to_string_lossy().into_owned();
    let mut keys = Vec::new();
    if let Ok(mut entries) = tokio::fs::read_dir(&ssh_path).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let Ok(ft) = entry.file_type().await else {
                continue;
            };
            if !ft.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_ssh_non_key_name(&name) {
                continue;
            }
            let path = entry.path().to_string_lossy().into_owned();
            keys.push(SshKeyEntry { name, path });
        }
    }
    keys.sort_by(|a, b| {
        let rank = |n: &str| match n {
            "id_ed25519" => 0,
            "id_ecdsa" => 1,
            "id_rsa" => 2,
            "id_dsa" => 3,
            _ => 4,
        };
        rank(&a.name)
            .cmp(&rank(&b.name))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(SshKeyList { ssh_dir, keys })
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let allowed = matches!(
        url.as_str(),
        "https://github.com/sponsors/omysurya" | "https://saweria.co/omysurya"
    );
    if !allowed {
        return Err("URL is not in the external link allowlist".to_string());
    }
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open")
        .arg(&url)
        .status()
        .map_err(|error| format!("cannot open URL: {error}"))?;
    #[cfg(target_os = "linux")]
    let status = std::process::Command::new("xdg-open")
        .arg(&url)
        .status()
        .map_err(|error| format!("cannot open URL: {error}"))?;
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("cmd")
        .args(["/C", "start", "", &url])
        .status()
        .map_err(|error| format!("cannot open URL: {error}"))?;
    if !status.success() {
        return Err(format!("system browser exited with status {status}"));
    }
    Ok(())
}
