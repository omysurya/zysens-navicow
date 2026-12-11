//! Shared domain model for NaviCow.

use serde::{Deserialize, Serialize};

/// Supported database engines.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Driver {
    Mysql,
    Postgres,
    Sqlite,
}

impl Driver {
    pub fn scheme(self) -> &'static str {
        match self {
            Driver::Mysql => "mysql",
            Driver::Postgres => "postgres",
            Driver::Sqlite => "sqlite",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Driver::Mysql => "MySQL / MariaDB",
            Driver::Postgres => "PostgreSQL",
            Driver::Sqlite => "SQLite",
        }
    }

    pub fn default_port(self) -> u16 {
        match self {
            Driver::Mysql => 3306,
            Driver::Postgres => 5432,
            Driver::Sqlite => 0,
        }
    }

    pub fn is_file_based(self) -> bool {
        matches!(self, Driver::Sqlite)
    }
}

impl std::fmt::Display for Driver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.label())
    }
}

/// TLS policy for network databases.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum SslMode {
    Disabled,
    #[default]
    Preferred,
    Require,
    VerifyCa,
    VerifyIdentity,
}

impl SslMode {
    pub fn mysql_value(self) -> &'static str {
        match self {
            SslMode::Disabled => "DISABLED",
            SslMode::Preferred => "PREFERRED",
            SslMode::Require => "REQUIRED",
            SslMode::VerifyCa => "VERIFY_CA",
            SslMode::VerifyIdentity => "VERIFY_IDENTITY",
        }
    }

    pub fn postgres_value(self) -> &'static str {
        match self {
            SslMode::Disabled => "disable",
            SslMode::Preferred => "prefer",
            SslMode::Require => "require",
            SslMode::VerifyCa => "verify-ca",
            SslMode::VerifyIdentity => "verify-full",
        }
    }
}

/// How an SSH session authenticates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SshAuthKind {
    Password,
    Key,
}

/// Non-secret SSH settings, safe to persist on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SshProfile {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: SshAuthKind,
    #[serde(default)]
    pub private_key_path: Option<String>,
}

/// A stored connection profile. Secrets are never part of this struct.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub driver: Driver,
    pub host: String,
    pub port: u16,
    pub username: String,
    /// Default database, or the SQLite file path.
    pub database: String,
    pub ssl_mode: SslMode,
    pub color: String,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub ssh: Option<SshProfile>,
    pub created_at: String,
    pub updated_at: String,
}

/// Secrets supplied by the UI or loaded from the OS keychain.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Secrets {
    pub db_password: Option<String>,
    pub ssh_password: Option<String>,
    pub key_passphrase: Option<String>,
}

#[derive(Debug, Clone)]
pub enum SshAuthRuntime {
    Password(String),
    Key {
        path: String,
        passphrase: Option<String>,
    },
}

#[derive(Debug, Clone)]
pub struct SshRuntime {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: SshAuthRuntime,
}

/// Fully resolved connection settings, including secrets.
#[derive(Debug, Clone)]
pub struct ConnectionConfig {
    pub id: String,
    pub name: String,
    pub driver: Driver,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub database: String,
    pub ssl_mode: SslMode,
    pub ssh: Option<SshRuntime>,
}

impl ConnectionConfig {
    /// Placeholder host/port after an SSH tunnel is opened.
    pub fn local_host(&self) -> &str {
        "127.0.0.1"
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectKind {
    Table,
    View,
    MaterializedView,
    Procedure,
    Function,
    Trigger,
    Sequence,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DbObject {
    pub name: String,
    pub schema: String,
    pub kind: ObjectKind,
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub rows: Option<i64>,
    #[serde(default)]
    pub data_length: Option<i64>,
    #[serde(default)]
    pub engine: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub collation: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnDef {
    pub name: String,
    pub data_type: String,
    /// The engine specific type, e.g. `varchar(255)` or `numeric(12,2)`.
    pub raw_type: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub is_primary_key: bool,
    pub is_auto_increment: bool,
    pub comment: Option<String>,
    pub ordinal: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexDef {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub primary: bool,
    #[serde(default)]
    pub ddl: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableSchema {
    pub name: String,
    pub schema: String,
    pub columns: Vec<ColumnDef>,
    pub indexes: Vec<IndexDef>,
}

impl TableSchema {
    pub fn primary_key(&self) -> Vec<&ColumnDef> {
        self.columns.iter().filter(|c| c.is_primary_key).collect()
    }

    pub fn column_names(&self) -> Vec<String> {
        self.columns.iter().map(|c| c.name.clone()).collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CellKind {
    Null,
    Bool,
    Int,
    Float,
    Text,
    Bytes,
    Temporal,
    Json,
}

/// A single result cell, always carried as text to avoid JSON integer precision
/// loss in the webview. `kind` tells the UI how to render and how to build SQL.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Cell {
    pub kind: CellKind,
    pub text: String,
    #[serde(default)]
    pub truncated: bool,
}

impl Cell {
    pub fn null() -> Self {
        Cell {
            kind: CellKind::Null,
            text: String::new(),
            truncated: false,
        }
    }

    pub fn text(value: impl Into<String>) -> Self {
        Cell {
            kind: CellKind::Text,
            text: value.into(),
            truncated: false,
        }
    }

    pub fn is_null(&self) -> bool {
        self.kind == CellKind::Null
    }
}

/// Masking method applied to sensitive columns when copying data to
/// non-production environments.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MaskMethod {
    /// Replace with a fixed constant value (e.g. "******").
    Substitute,
    /// Shuffle values within the same column across rows.
    Shuffle,
    /// One-way hash (SHA-256 hex digest).
    Hash,
    /// Replace with NULL.
    Nullify,
}

/// Rule describing how to mask a specific column.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MaskingRule {
    pub table: String,
    pub column: String,
    pub method: MaskMethod,
    /// Optional parameter (e.g. substitute value, hash salt).
    #[serde(default)]
    pub parameter: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueryColumn {
    pub name: String,
    pub type_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatementResult {
    pub statement: String,
    pub columns: Vec<QueryColumn>,
    pub rows: Vec<Vec<Cell>>,
    pub rows_affected: u64,
    pub elapsed_ms: u64,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueryResponse {
    pub results: Vec<StatementResult>,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionInfo {
    pub session_id: String,
    pub profile_id: String,
    pub name: String,
    pub driver: Driver,
    pub server_version: String,
    pub current_database: String,
    pub databases: Vec<String>,
    pub via_ssh: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Progress {
    pub current: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    pub message: String,
}
