//! Live database session: pool management, metadata discovery, SQL execution.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use futures_util::TryStreamExt;
use sqlx::mysql::{MySqlPool, MySqlPoolOptions, MySqlRow};
use sqlx::postgres::{PgPool, PgPoolOptions, PgRow};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions, SqliteRow};
use sqlx::{Column, Row, TypeInfo, ValueRef};
use tokio::sync::{watch, Mutex, RwLock};
use url::Url;
use uuid::Uuid;

use crate::model::*;
use crate::sql::{is_query_statement, quote_ident, quote_qualified, quote_string};
use crate::ssh::SshTunnel;

/// Native driver pools. Using the typed drivers instead of `sqlx::Any` keeps
/// temporal, numeric, JSON and UUID values decodable.
#[derive(Clone)]
enum DbPool {
    MySql(MySqlPool),
    Postgres(PgPool),
    Sqlite(SqlitePool),
}

impl DbPool {
    async fn close(&self) {
        match self {
            DbPool::MySql(pool) => pool.close().await,
            DbPool::Postgres(pool) => pool.close().await,
            DbPool::Sqlite(pool) => pool.close().await,
        }
    }
}

/// A single open connection profile. Pools are created lazily per database so
/// the same connection can browse several MySQL/PostgreSQL databases.
pub struct Session {
    pub config: ConnectionConfig,
    tunnel: Mutex<Option<SshTunnel>>,
    via_ssh: bool,
    host: String,
    port: u16,
    pools: RwLock<HashMap<String, DbPool>>,
    closed: AtomicBool,
    cancel_tx: watch::Sender<bool>,
}

impl Session {
    pub async fn open(config: ConnectionConfig) -> Result<Self> {
        let (tunnel, via_ssh, host, port) = match &config.ssh {
            Some(ssh) => {
                let tunnel = SshTunnel::open(ssh, &config.host, config.port)
                    .await
                    .context("cannot open SSH tunnel")?;
                let local_port = tunnel.local_port();
                (Some(tunnel), true, config.local_host().to_string(), local_port)
            }
            None => (None, false, config.host.clone(), config.port),
        };

        let (cancel_tx, _cancel_rx) = watch::channel(false);
        let session = Self {
            config,
            tunnel: Mutex::new(tunnel),
            via_ssh,
            host,
            port,
            pools: RwLock::new(HashMap::new()),
            closed: AtomicBool::new(false),
            cancel_tx,
        };

        // Fail fast: make sure the server is reachable and credentials work.
        let db = session.resolve_database("");
        session.pool(&db).await?;
        Ok(session)
    }

    pub fn via_ssh(&self) -> bool {
        self.via_ssh
    }

    pub fn driver(&self) -> Driver {
        self.config.driver
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn subscribe_cancel(&self) -> watch::Receiver<bool> {
        self.cancel_tx.subscribe()
    }

    pub async fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let _ = self.cancel_tx.send(true);
        let pools: Vec<DbPool> = {
            let mut guard = self.pools.write().await;
            guard.drain().map(|(_, pool)| pool).collect()
        };
        for pool in pools {
            pool.close().await;
        }
        if let Some(tunnel) = self.tunnel.lock().await.take() {
            tunnel.close().await;
        }
    }

    fn resolve_database(&self, requested: &str) -> String {
        match self.config.driver {
            Driver::Sqlite => self.config.database.clone(),
            Driver::Postgres => {
                if requested.is_empty() {
                    if self.config.database.is_empty() {
                        "postgres".to_string()
                    } else {
                        self.config.database.clone()
                    }
                } else {
                    requested.to_string()
                }
            }
            Driver::Mysql => {
                if requested.is_empty() {
                    self.config.database.clone()
                } else {
                    requested.to_string()
                }
            }
        }
    }

    fn pool_key(&self, database: &str) -> String {
        if self.config.driver.is_file_based() {
            "__sqlite__".to_string()
        } else {
            database.to_string()
        }
    }

    fn connection_url(&self, database: &str) -> Result<String> {
        match self.config.driver {
            Driver::Sqlite => bail!("SQLite connections do not use a URL"),
            Driver::Mysql | Driver::Postgres => {
                let scheme = self.config.driver.scheme();
                let host = if self.host.contains(':') && !self.host.starts_with('[') {
                    format!("[{}]", self.host)
                } else {
                    self.host.clone()
                };
                let mut url = Url::parse(&format!("{scheme}://{host}"))
                    .with_context(|| format!("invalid {scheme} connection URL"))?;
                if self.port > 0 {
                    let _ = url.set_port(Some(self.port));
                }
                if !self.config.username.is_empty() {
                    let _ = url.set_username(&self.config.username);
                }
                let _ = url.set_password(Some(&self.config.password));
                if !database.is_empty() {
                    url.path_segments_mut()
                        .map_err(|_| anyhow!("cannot build database URL path"))?
                        .clear()
                        .push(database);
                }
                match self.config.driver {
                    Driver::Mysql => {
                        url.query_pairs_mut()
                            .append_pair("ssl-mode", self.config.ssl_mode.mysql_value());
                    }
                    Driver::Postgres => {
                        url.query_pairs_mut()
                            .append_pair("sslmode", self.config.ssl_mode.postgres_value())
                            .append_pair("application_name", "navicow");
                    }
                    Driver::Sqlite => unreachable!(),
                }
                Ok(url.to_string())
            }
        }
    }

    /// Get (and cache) the pool for a database.
    async fn pool(&self, database: &str) -> Result<DbPool> {
        if self.is_closed() {
            bail!("connection has been closed");
        }
        let key = self.pool_key(database);
        if let Some(existing) = self.pools.read().await.get(&key).cloned() {
            return Ok(existing);
        }

        let timeout = Duration::from_secs(20);
        let pool = match self.config.driver {
            Driver::Sqlite => {
                if self.config.database.trim().is_empty() {
                    bail!("SQLite database file path is empty");
                }
                let options = SqliteConnectOptions::new()
                    .filename(&self.config.database)
                    .create_if_missing(true)
                    .foreign_keys(true);
                let pool = SqlitePoolOptions::new()
                    .max_connections(1)
                    .acquire_timeout(timeout)
                    .connect_with(options)
                    .await
                    .with_context(|| {
                        format!("cannot open SQLite database '{}'", self.config.database)
                    })?;
                DbPool::Sqlite(pool)
            }
            Driver::Mysql => {
                let url = self.connection_url(database)?;
                let pool = MySqlPoolOptions::new()
                    .max_connections(5)
                    .acquire_timeout(timeout)
                    .connect(&url)
                    .await
                    .with_context(|| {
                        format!(
                            "cannot connect to MySQL database '{}' on {}:{}",
                            database, self.config.host, self.config.port
                        )
                    })?;
                DbPool::MySql(pool)
            }
            Driver::Postgres => {
                let url = self.connection_url(database)?;
                let pool = PgPoolOptions::new()
                    .max_connections(5)
                    .acquire_timeout(timeout)
                    .connect(&url)
                    .await
                    .with_context(|| {
                        format!(
                            "cannot connect to PostgreSQL database '{}' on {}:{}",
                            database, self.config.host, self.config.port
                        )
                    })?;
                DbPool::Postgres(pool)
            }
        };

        self.pools.write().await.insert(key, pool.clone());
        Ok(pool)
    }

    /// Run one statement and return display-friendly rows.
    pub async fn query_raw(
        &self,
        database: &str,
        sql: &str,
        max_rows: Option<usize>,
        max_chars: Option<usize>,
    ) -> Result<(Vec<QueryColumn>, Vec<Vec<Cell>>, bool)> {
        let db = self.resolve_database(database);
        let pool = self.pool(&db).await?;
        let mut columns = Vec::new();
        let mut rows = Vec::new();
        let mut truncated = false;
        let context = || format!("query failed: {}", first_line(sql));

        match &pool {
            DbPool::MySql(pool) => {
                let mut stream = sqlx::query(sql).fetch(pool);
                while let Some(row) = stream.try_next().await.with_context(context)? {
                    if columns.is_empty() {
                        columns = row
                            .columns()
                            .iter()
                            .map(|column| QueryColumn {
                                name: column.name().to_string(),
                                type_name: column.type_info().name().to_string(),
                            })
                            .collect();
                    }
                    if let Some(limit) = max_rows {
                        if rows.len() >= limit {
                            truncated = true;
                            break;
                        }
                    }
                    rows.push(decode_mysql_row(&row, max_chars));
                }
            }
            DbPool::Postgres(pool) => {
                let mut stream = sqlx::query(sql).fetch(pool);
                while let Some(row) = stream.try_next().await.with_context(context)? {
                    if columns.is_empty() {
                        columns = row
                            .columns()
                            .iter()
                            .map(|column| QueryColumn {
                                name: column.name().to_string(),
                                type_name: column.type_info().name().to_string(),
                            })
                            .collect();
                    }
                    if let Some(limit) = max_rows {
                        if rows.len() >= limit {
                            truncated = true;
                            break;
                        }
                    }
                    rows.push(decode_pg_row(&row, max_chars));
                }
            }
            DbPool::Sqlite(pool) => {
                let mut stream = sqlx::query(sql).fetch(pool);
                while let Some(row) = stream.try_next().await.with_context(context)? {
                    if columns.is_empty() {
                        columns = row
                            .columns()
                            .iter()
                            .map(|column| QueryColumn {
                                name: column.name().to_string(),
                                type_name: column.type_info().name().to_string(),
                            })
                            .collect();
                    }
                    if let Some(limit) = max_rows {
                        if rows.len() >= limit {
                            truncated = true;
                            break;
                        }
                    }
                    rows.push(decode_sqlite_row(&row, max_chars));
                }
            }
        }

        Ok((columns, rows, truncated))
    }

    /// Execute a statement that does not return rows.
    pub async fn execute_statement(&self, database: &str, sql: &str) -> Result<u64> {
        let db = self.resolve_database(database);
        let pool = self.pool(&db).await?;
        let context = || format!("statement failed: {}", first_line(sql));
        let affected = match &pool {
            DbPool::MySql(pool) => sqlx::query(sql)
                .execute(pool)
                .await
                .with_context(context)?
                .rows_affected(),
            DbPool::Postgres(pool) => sqlx::query(sql)
                .execute(pool)
                .await
                .with_context(context)?
                .rows_affected(),
            DbPool::Sqlite(pool) => sqlx::query(sql)
                .execute(pool)
                .await
                .with_context(context)?
                .rows_affected(),
        };
        Ok(affected)
    }

    /// Execute several statements inside one transaction. Used by import and
    /// transfer to make each batch atomic.
    pub async fn execute_batch(&self, database: &str, statements: &[String]) -> Result<u64> {
        if statements.is_empty() {
            return Ok(0);
        }
        let db = self.resolve_database(database);
        let pool = self.pool(&db).await?;
        let mut affected = 0u64;

        match &pool {
            DbPool::MySql(pool) => {
                let mut tx = pool.begin().await.context("cannot start transaction")?;
                for statement in statements {
                    affected += sqlx::query(statement)
                        .execute(&mut *tx)
                        .await
                        .with_context(|| {
                            format!("batch statement failed: {}", first_line(statement))
                        })?
                        .rows_affected();
                }
                tx.commit().await.context("cannot commit transaction")?;
            }
            DbPool::Postgres(pool) => {
                let mut tx = pool.begin().await.context("cannot start transaction")?;
                for statement in statements {
                    affected += sqlx::query(statement)
                        .execute(&mut *tx)
                        .await
                        .with_context(|| {
                            format!("batch statement failed: {}", first_line(statement))
                        })?
                        .rows_affected();
                }
                tx.commit().await.context("cannot commit transaction")?;
            }
            DbPool::Sqlite(pool) => {
                let mut tx = pool.begin().await.context("cannot start transaction")?;
                for statement in statements {
                    affected += sqlx::query(statement)
                        .execute(&mut *tx)
                        .await
                        .with_context(|| {
                            format!("batch statement failed: {}", first_line(statement))
                        })?
                        .rows_affected();
                }
                tx.commit().await.context("cannot commit transaction")?;
            }
        }

        Ok(affected)
    }

    /// Execute SQL dump statements sequentially on a single acquired connection
    /// using the simple (non-prepared) query protocol so session state such as
    /// `SET FOREIGN_KEY_CHECKS`, `SET SQL_MODE`, `USE`, `LOCK TABLES`, and
    /// DDL triggers/procedures are preserved just like in HeidiSQL.
    pub async fn execute_sql_import(
        &self,
        database: &str,
        statements: Vec<String>,
        disable_foreign_keys: bool,
        continue_on_error: bool,
        progress: &mut (dyn FnMut(Progress) + Send),
    ) -> Result<(usize, Vec<String>)> {
        let db = self.resolve_database(database);
        let pool = self.pool(&db).await?;
        let total = statements.len() as u64;
        let mut executed_ok = 0usize;
        let mut warnings = Vec::new();

        match &pool {
            DbPool::MySql(pool) => {
                let mut conn = pool.acquire().await.context("cannot acquire connection")?;
                if disable_foreign_keys {
                    if let Err(err) = sqlx::query("SET FOREIGN_KEY_CHECKS = 0")
                        .execute(&mut *conn)
                        .await
                    {
                        warnings.push(format!("Could not disable foreign key checks: {err}"));
                    }
                }
                for (index, statement) in statements.into_iter().enumerate() {
                    if self.is_closed() {
                        bail!("import cancelled: connection disconnected");
                    }
                    let res = sqlx::Executor::execute(&mut *conn, sqlx::raw_sql(&statement)).await;
                    match res {
                        Ok(_) => executed_ok += 1,
                        Err(err) => {
                            let msg = format!(
                                "Statement {}/{total} failed: {err} ({})",
                                index + 1,
                                first_line(&statement)
                            );
                            if continue_on_error {
                                warnings.push(msg);
                            } else {
                                if disable_foreign_keys {
                                    let _ = sqlx::query("SET FOREIGN_KEY_CHECKS = 1")
                                        .execute(&mut *conn)
                                        .await;
                                }
                                bail!("{msg}");
                            }
                        }
                    }
                    progress(Progress {
                        current: index as u64 + 1,
                        total: Some(total),
                        message: format!("Executed {}/{total} statements", index + 1),
                    });
                }
                if disable_foreign_keys {
                    let _ = sqlx::query("SET FOREIGN_KEY_CHECKS = 1")
                        .execute(&mut *conn)
                        .await;
                }
            }
            DbPool::Postgres(pool) => {
                let mut conn = pool.acquire().await.context("cannot acquire connection")?;
                for (index, statement) in statements.into_iter().enumerate() {
                    if self.is_closed() {
                        bail!("import cancelled: connection disconnected");
                    }
                    let res = sqlx::Executor::execute(&mut *conn, sqlx::raw_sql(&statement)).await;
                    match res {
                        Ok(_) => executed_ok += 1,
                        Err(err) => {
                            let msg = format!(
                                "Statement {}/{total} failed: {err} ({})",
                                index + 1,
                                first_line(&statement)
                            );
                            if continue_on_error {
                                warnings.push(msg);
                            } else {
                                bail!("{msg}");
                            }
                        }
                    }
                    progress(Progress {
                        current: index as u64 + 1,
                        total: Some(total),
                        message: format!("Executed {}/{total} statements", index + 1),
                    });
                }
            }
            DbPool::Sqlite(pool) => {
                let mut conn = pool.acquire().await.context("cannot acquire connection")?;
                if disable_foreign_keys {
                    if let Err(err) = sqlx::query("PRAGMA foreign_keys = OFF")
                        .execute(&mut *conn)
                        .await
                    {
                        warnings.push(format!("Could not disable foreign key checks: {err}"));
                    }
                }
                for (index, statement) in statements.into_iter().enumerate() {
                    if self.is_closed() {
                        bail!("import cancelled: connection disconnected");
                    }
                    let res = sqlx::Executor::execute(&mut *conn, sqlx::raw_sql(&statement)).await;
                    match res {
                        Ok(_) => executed_ok += 1,
                        Err(err) => {
                            let msg = format!(
                                "Statement {}/{total} failed: {err} ({})",
                                index + 1,
                                first_line(&statement)
                            );
                            if continue_on_error {
                                warnings.push(msg);
                            } else {
                                if disable_foreign_keys {
                                    let _ = sqlx::query("PRAGMA foreign_keys = ON")
                                        .execute(&mut *conn)
                                        .await;
                                }
                                bail!("{msg}");
                            }
                        }
                    }
                    progress(Progress {
                        current: index as u64 + 1,
                        total: Some(total),
                        message: format!("Executed {}/{total} statements", index + 1),
                    });
                }
                if disable_foreign_keys {
                    let _ = sqlx::query("PRAGMA foreign_keys = ON")
                        .execute(&mut *conn)
                        .await;
                }
            }
        }

        Ok((executed_ok, warnings))
    }

    pub async fn execute_script(
        &self,
        database: &str,
        script: &str,
        max_rows: usize,
    ) -> Result<QueryResponse> {
        let statements = crate::sql::split_statements(script);
        if statements.is_empty() {
            bail!("no SQL statement to execute");
        }

        let overall = Instant::now();
        let mut results = Vec::with_capacity(statements.len());

        for statement in statements {
            let started = Instant::now();
            let upper = statement.to_ascii_uppercase();
            let returns_rows = is_query_statement(&statement) || upper.contains("RETURNING");
            let mut result = StatementResult {
                statement: statement.clone(),
                columns: Vec::new(),
                rows: Vec::new(),
                rows_affected: 0,
                elapsed_ms: 0,
                truncated: false,
            };

            if returns_rows {
                let (columns, rows, truncated) = self
                    .query_raw(database, &statement, Some(max_rows), Some(4096))
                    .await?;
                result.columns = columns;
                result.rows = rows;
                result.truncated = truncated;
            } else {
                result.rows_affected = self.execute_statement(database, &statement).await?;
            }

            result.elapsed_ms = started.elapsed().as_millis() as u64;
            results.push(result);
        }

        Ok(QueryResponse {
            results,
            elapsed_ms: overall.elapsed().as_millis() as u64,
        })
    }

    pub async fn server_version(&self) -> Result<String> {
        let sql = match self.config.driver {
            Driver::Mysql => "SELECT VERSION()",
            Driver::Postgres => "SELECT version()",
            Driver::Sqlite => "SELECT sqlite_version()",
        };
        let (_, rows, _) = self.query_raw("", sql, Some(1), None).await?;
        Ok(rows
            .first()
            .and_then(|row| row.first())
            .map(|cell| cell.text.clone())
            .unwrap_or_default())
    }

    pub async fn list_databases(&self) -> Result<Vec<String>> {
        match self.config.driver {
            Driver::Sqlite => Ok(vec![self.config.database.clone()]),
            Driver::Mysql => {
                let (_, rows, _) = self
                    .query_raw("", "SHOW DATABASES", Some(10_000), None)
                    .await?;
                Ok(rows
                    .into_iter()
                    .filter_map(|row| row.first().map(|cell| cell.text.clone()))
                    .collect())
            }
            Driver::Postgres => {
                let sql =
                    "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname";
                let (_, rows, _) = self.query_raw("", sql, Some(10_000), None).await?;
                Ok(rows
                    .into_iter()
                    .filter_map(|row| row.first().map(|cell| cell.text.clone()))
                    .collect())
            }
        }
    }

    pub async fn list_schemas(&self, database: &str) -> Result<Vec<String>> {
        match self.config.driver {
            Driver::Mysql => Ok(vec![database.to_string()]),
            Driver::Sqlite => Ok(vec!["main".to_string()]),
            Driver::Postgres => {
                let sql = "SELECT nspname FROM pg_namespace \
                           WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' \
                           ORDER BY nspname";
                let (_, rows, _) = self.query_raw(database, sql, Some(10_000), None).await?;
                Ok(rows
                    .into_iter()
                    .filter_map(|row| row.first().map(|cell| cell.text.clone()))
                    .collect())
            }
        }
    }

    pub async fn list_objects(&self, database: &str, schema: &str) -> Result<Vec<DbObject>> {
        match self.config.driver {
            Driver::Mysql => {
                let db = if schema.is_empty() { database } else { schema };
                let tables = format!(
                    "SELECT table_name, table_type, table_comment, table_rows, data_length, \
                            engine, CAST(create_time AS CHAR), CAST(update_time AS CHAR), table_collation \
                     FROM information_schema.tables \
                     WHERE table_schema = {} ORDER BY table_name",
                    quote_string(Driver::Mysql, db)
                );
                let (_, mut rows, _) = self.query_raw(database, &tables, None, None).await?;
                let mut objects: Vec<DbObject> = rows
                    .drain(..)
                    .map(|row| {
                        let kind = if get_string(&row, 1).eq_ignore_ascii_case("VIEW") {
                            ObjectKind::View
                        } else {
                            ObjectKind::Table
                        };
                        DbObject {
                            name: get_string(&row, 0),
                            schema: db.to_string(),
                            kind,
                            comment: get_opt_string(&row, 2),
                            rows: get_opt_string(&row, 3).and_then(|s| s.parse::<i64>().ok()),
                            data_length: get_opt_string(&row, 4).and_then(|s| s.parse::<i64>().ok()),
                            engine: get_opt_string(&row, 5),
                            created_at: get_opt_string(&row, 6),
                            updated_at: get_opt_string(&row, 7),
                            collation: get_opt_string(&row, 8),
                        }
                    })
                    .collect();

                let routines = format!(
                    "SELECT routine_name, routine_type \
                     FROM information_schema.routines WHERE routine_schema = {} \
                     ORDER BY routine_name",
                    quote_string(Driver::Mysql, db)
                );
                if let Ok((_, rows, _)) = self.query_raw(database, &routines, None, None).await {
                    for row in rows {
                        let kind = if get_string(&row, 1).eq_ignore_ascii_case("FUNCTION") {
                            ObjectKind::Function
                        } else {
                            ObjectKind::Procedure
                        };
                        objects.push(DbObject {
                            name: get_string(&row, 0),
                            schema: db.to_string(),
                            kind,
                            comment: None,
                            rows: None,
                            data_length: None,
                            engine: None,
                            created_at: None,
                            updated_at: None,
                            collation: None,
                        });
                    }
                }
                let triggers = format!(
                    "SELECT trigger_name FROM information_schema.triggers \
                     WHERE trigger_schema = {} ORDER BY trigger_name",
                    quote_string(Driver::Mysql, db)
                );
                if let Ok((_, rows, _)) = self.query_raw(database, &triggers, None, None).await {
                    for row in rows {
                        objects.push(DbObject {
                            name: get_string(&row, 0),
                            schema: db.to_string(),
                            kind: ObjectKind::Trigger,
                            comment: None,
                            rows: None,
                            data_length: None,
                            engine: None,
                            created_at: None,
                            updated_at: None,
                            collation: None,
                        });
                    }
                }
                Ok(objects)
            }
            Driver::Postgres => {
                let sql = format!(
                    "SELECT c.relname, c.relkind::text, COALESCE(obj_description(c.oid), ''), \
                            CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint ELSE NULL END, \
                            CASE WHEN c.relkind IN ('r','m') THEN pg_total_relation_size(c.oid) ELSE NULL END \
                     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                     WHERE n.nspname = {} AND c.relkind IN ('r','p','v','m','S') \
                     ORDER BY c.relname",
                    quote_string(Driver::Postgres, schema)
                );
                let (_, mut rows, _) = self.query_raw(database, &sql, None, None).await?;
                let mut objects: Vec<DbObject> = rows
                    .drain(..)
                    .map(|row| {
                        let kind = match get_string(&row, 1).as_str() {
                            "v" => ObjectKind::View,
                            "m" => ObjectKind::MaterializedView,
                            "S" => ObjectKind::Sequence,
                            _ => ObjectKind::Table,
                        };
                        DbObject {
                            name: get_string(&row, 0),
                            schema: schema.to_string(),
                            kind,
                            comment: get_opt_string(&row, 2),
                            rows: get_opt_string(&row, 3).and_then(|s| s.parse::<i64>().ok()),
                            data_length: get_opt_string(&row, 4).and_then(|s| s.parse::<i64>().ok()),
                            engine: if kind == ObjectKind::Table {
                                Some("PostgreSQL".to_string())
                            } else {
                                None
                            },
                            created_at: None,
                            updated_at: None,
                            collation: None,
                        }
                    })
                    .collect();

                let routines = format!(
                    "SELECT p.proname, p.prokind::text \
                     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
                     WHERE n.nspname = {} ORDER BY p.proname",
                    quote_string(Driver::Postgres, schema)
                );
                if let Ok((_, rows, _)) = self.query_raw(database, &routines, None, None).await {
                    for row in rows {
                        let kind = match get_string(&row, 1).as_str() {
                            "p" => ObjectKind::Procedure,
                            _ => ObjectKind::Function,
                        };
                        objects.push(DbObject {
                            name: get_string(&row, 0),
                            schema: schema.to_string(),
                            kind,
                            comment: None,
                            rows: None,
                            data_length: None,
                            engine: None,
                            created_at: None,
                            updated_at: None,
                            collation: None,
                        });
                    }
                }
                let triggers = format!(
                    "SELECT DISTINCT trigger_name FROM information_schema.triggers \
                     WHERE trigger_schema = {} ORDER BY trigger_name",
                    quote_string(Driver::Postgres, schema)
                );
                if let Ok((_, rows, _)) = self.query_raw(database, &triggers, None, None).await {
                    for row in rows {
                        objects.push(DbObject {
                            name: get_string(&row, 0),
                            schema: schema.to_string(),
                            kind: ObjectKind::Trigger,
                            comment: None,
                            rows: None,
                            data_length: None,
                            engine: None,
                            created_at: None,
                            updated_at: None,
                            collation: None,
                        });
                    }
                }
                Ok(objects)
            }
            Driver::Sqlite => {
                let sql = "SELECT name, type, '' FROM sqlite_master \
                           WHERE type IN ('table','view','trigger') \
                           AND name NOT LIKE 'sqlite_%' ORDER BY type, name";
                let (_, rows, _) = self.query_raw(database, sql, None, None).await?;
                Ok(rows
                    .into_iter()
                    .map(|row| {
                        let kind = match get_string(&row, 1).as_str() {
                            "view" => ObjectKind::View,
                            "trigger" => ObjectKind::Trigger,
                            _ => ObjectKind::Table,
                        };
                        DbObject {
                            name: get_string(&row, 0),
                            schema: "main".to_string(),
                            kind,
                            comment: None,
                            rows: None,
                            data_length: None,
                            engine: if kind == ObjectKind::Table {
                                Some("SQLite".to_string())
                            } else {
                                None
                            },
                            created_at: None,
                            updated_at: None,
                            collation: None,
                        }
                    })
                    .collect())
            }
        }
    }

    pub async fn columns(
        &self,
        database: &str,
        schema: &str,
        table: &str,
    ) -> Result<Vec<ColumnDef>> {
        match self.config.driver {
            Driver::Mysql => {
                let db = if schema.is_empty() { database } else { schema };
                let sql = format!(
                    "SELECT column_name, column_type, data_type, is_nullable, column_default, \
                            column_key, extra, column_comment, ordinal_position \
                     FROM information_schema.columns \
                     WHERE table_schema = {} AND table_name = {} \
                     ORDER BY ordinal_position",
                    quote_string(Driver::Mysql, db),
                    quote_string(Driver::Mysql, table)
                );
                let (_, rows, _) = self.query_raw(database, &sql, None, None).await?;
                Ok(rows
                    .iter()
                    .map(|row| {
                        let extra = get_string(row, 6);
                        ColumnDef {
                            name: get_string(row, 0),
                            raw_type: get_string(row, 1),
                            data_type: get_string(row, 2),
                            nullable: get_string(row, 3).eq_ignore_ascii_case("YES"),
                            default: get_opt_string(row, 4),
                            is_primary_key: get_string(row, 5) == "PRI",
                            is_auto_increment: extra
                                .to_ascii_lowercase()
                                .contains("auto_increment"),
                            comment: get_opt_string(row, 7),
                            ordinal: get_i64(row, 8),
                        }
                    })
                    .collect())
            }
            Driver::Postgres => {
                let sql = format!(
                    "SELECT c.column_name, c.data_type, c.udt_name, c.character_maximum_length, \
                            c.numeric_precision, c.numeric_scale, c.is_nullable, c.column_default, \
                            c.ordinal_position, \
                            COALESCE((SELECT TRUE FROM information_schema.table_constraints tc \
                              JOIN information_schema.key_column_usage kcu \
                                ON tc.constraint_name = kcu.constraint_name \
                               AND tc.constraint_schema = kcu.constraint_schema \
                              WHERE tc.constraint_type = 'PRIMARY KEY' \
                                AND tc.table_schema = c.table_schema \
                                AND tc.table_name = c.table_name \
                                AND kcu.column_name = c.column_name), FALSE) AS is_pk \
                     FROM information_schema.columns c \
                     WHERE c.table_schema = {} AND c.table_name = {} \
                     ORDER BY c.ordinal_position",
                    quote_string(Driver::Postgres, schema),
                    quote_string(Driver::Postgres, table)
                );
                let (_, rows, _) = self.query_raw(database, &sql, None, None).await?;
                Ok(rows
                    .iter()
                    .map(|row| {
                        let data_type = get_string(row, 1);
                        let udt = get_string(row, 2);
                        let char_len = try_i64(row, 3);
                        let precision = try_i64(row, 4);
                        let scale = try_i64(row, 5);
                        let default = get_opt_string(row, 7);
                        let raw_type = if data_type.eq_ignore_ascii_case("ARRAY") {
                            format!("{}[]", udt.trim_start_matches('_'))
                        } else if data_type.eq_ignore_ascii_case("USER-DEFINED") {
                            udt.clone()
                        } else if let Some(len) = char_len {
                            if data_type.eq_ignore_ascii_case("character varying") {
                                format!("varchar({len})")
                            } else if data_type.eq_ignore_ascii_case("character") {
                                format!("char({len})")
                            } else {
                                data_type.clone()
                            }
                        } else if let Some(p) = precision {
                            if data_type.eq_ignore_ascii_case("numeric") {
                                match scale {
                                    Some(s) => format!("numeric({p},{s})"),
                                    None => format!("numeric({p})"),
                                }
                            } else {
                                data_type.clone()
                            }
                        } else {
                            data_type.clone()
                        };
                        ColumnDef {
                            name: get_string(row, 0),
                            raw_type,
                            data_type,
                            nullable: get_string(row, 6).eq_ignore_ascii_case("YES"),
                            default: default.clone(),
                            is_primary_key: get_bool(row, 9),
                            is_auto_increment: default
                                .as_deref()
                                .map(|d| d.contains("nextval("))
                                .unwrap_or(false),
                            comment: None,
                            ordinal: get_i64(row, 8),
                        }
                    })
                    .collect())
            }
            Driver::Sqlite => {
                let pragma = if schema.is_empty() || schema == "main" {
                    format!("PRAGMA table_info({})", quote_ident(Driver::Sqlite, table))
                } else {
                    format!(
                        "PRAGMA {}.table_info({})",
                        quote_ident(Driver::Sqlite, schema),
                        quote_ident(Driver::Sqlite, table)
                    )
                };
                let (_, rows, _) = self.query_raw(database, &pragma, None, None).await?;
                Ok(rows
                    .iter()
                    .map(|row| {
                        let raw_type = {
                            let t = get_string(row, 2);
                            if t.trim().is_empty() {
                                "TEXT".to_string()
                            } else {
                                t
                            }
                        };
                        let pk = get_i64(row, 5) > 0;
                        let auto = pk
                            && raw_type.to_ascii_lowercase().contains("int")
                            && get_i64(row, 5) == 1;
                        ColumnDef {
                            name: get_string(row, 1),
                            data_type: base_type(&raw_type),
                            raw_type,
                            nullable: get_i64(row, 3) == 0,
                            default: get_opt_string(row, 4),
                            is_primary_key: pk,
                            is_auto_increment: auto,
                            comment: None,
                            ordinal: get_i64(row, 0) + 1,
                        }
                    })
                    .collect())
            }
        }
    }

    pub async fn indexes(
        &self,
        database: &str,
        schema: &str,
        table: &str,
    ) -> Result<Vec<IndexDef>> {
        match self.config.driver {
            Driver::Mysql => {
                let db = if schema.is_empty() { database } else { schema };
                let sql = format!(
                    "SHOW INDEX FROM {}",
                    quote_qualified(Driver::Mysql, db, table)
                );
                let (_, rows, _) = self.query_raw(database, &sql, None, None).await?;
                let mut grouped: Vec<IndexDef> = Vec::new();
                for row in rows {
                    let name = get_string(&row, 2);
                    let primary = name == "PRIMARY";
                    let unique = get_i64(&row, 1) == 0;
                    let column_name = get_opt_string(&row, 4).unwrap_or_default();
                    if primary {
                        continue;
                    }
                    if let Some(existing) = grouped.iter_mut().find(|idx| idx.name == name) {
                        existing.columns.push(column_name);
                    } else {
                        grouped.push(IndexDef {
                            name,
                            columns: vec![column_name],
                            unique,
                            primary: false,
                            ddl: None,
                        });
                    }
                }
                for index in &mut grouped {
                    index.ddl = Some(format!(
                        "CREATE {}INDEX {} ON {} ({})",
                        if index.unique { "UNIQUE " } else { "" },
                        quote_ident(Driver::Mysql, &index.name),
                        quote_qualified(Driver::Mysql, db, table),
                        index
                            .columns
                            .iter()
                            .map(|c| quote_ident(Driver::Mysql, c))
                            .collect::<Vec<_>>()
                            .join(", ")
                    ));
                }
                Ok(grouped)
            }
            Driver::Postgres => {
                let sql = format!(
                    "SELECT indexname, indexdef FROM pg_indexes \
                     WHERE schemaname = {} AND tablename = {} ORDER BY indexname",
                    quote_string(Driver::Postgres, schema),
                    quote_string(Driver::Postgres, table)
                );
                let (_, rows, _) = self.query_raw(database, &sql, None, None).await?;
                Ok(rows
                    .iter()
                    .filter_map(|row| {
                        let name = get_string(row, 0);
                        let ddl = get_string(row, 1);
                        if name.ends_with("_pkey") {
                            return None;
                        }
                        Some(IndexDef {
                            name,
                            columns: Vec::new(),
                            unique: ddl.to_ascii_uppercase().contains("CREATE UNIQUE INDEX"),
                            primary: false,
                            ddl: Some(ddl),
                        })
                    })
                    .collect())
            }
            Driver::Sqlite => {
                let pragma = format!("PRAGMA index_list({})", quote_ident(Driver::Sqlite, table));
                let (_, rows, _) = self.query_raw(database, &pragma, None, None).await?;
                let mut indexes = Vec::new();
                for row in rows {
                    let name = get_string(&row, 1);
                    let unique = get_i64(&row, 2) != 0;
                    let origin = get_string(&row, 3);
                    if origin == "pk" {
                        continue;
                    }
                    let info = format!("PRAGMA index_info({})", quote_ident(Driver::Sqlite, &name));
                    let columns = match self.query_raw(database, &info, None, None).await {
                        Ok((_, info_rows, _)) => info_rows
                            .iter()
                            .map(|r| get_string(r, 2))
                            .collect::<Vec<_>>(),
                        Err(_) => Vec::new(),
                    };
                    let ddl_sql = format!(
                        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = {}",
                        quote_string(Driver::Sqlite, &name)
                    );
                    let ddl = self
                        .query_raw(database, &ddl_sql, Some(1), None)
                        .await
                        .ok()
                        .and_then(|(_, r, _)| r.first().map(|row| get_string(row, 0)));
                    indexes.push(IndexDef {
                        name,
                        columns,
                        unique,
                        primary: false,
                        ddl,
                    });
                }
                Ok(indexes)
            }
        }
    }

    pub async fn table_schema(
        &self,
        database: &str,
        schema: &str,
        table: &str,
    ) -> Result<TableSchema> {
        let columns = self.columns(database, schema, table).await?;
        let indexes = self
            .indexes(database, schema, table)
            .await
            .unwrap_or_default();
        Ok(TableSchema {
            name: table.to_string(),
            schema: schema.to_string(),
            columns,
            indexes,
        })
    }

    pub async fn object_ddl(
        &self,
        database: &str,
        schema: &str,
        kind: ObjectKind,
        name: &str,
    ) -> Result<Option<String>> {
        match self.config.driver {
            Driver::Mysql => {
                let db = if schema.is_empty() { database } else { schema };
                let qual = quote_qualified(Driver::Mysql, db, name);
                let (sql, col_idx) = match kind {
                    ObjectKind::Table => (format!("SHOW CREATE TABLE {qual}"), 1usize),
                    ObjectKind::View => (format!("SHOW CREATE VIEW {qual}"), 1usize),
                    ObjectKind::Function => (format!("SHOW CREATE FUNCTION {qual}"), 2usize),
                    ObjectKind::Procedure => (format!("SHOW CREATE PROCEDURE {qual}"), 2usize),
                    ObjectKind::Trigger => (format!("SHOW CREATE TRIGGER {qual}"), 2usize),
                    _ => return Ok(None),
                };
                match self.query_raw(database, &sql, None, None).await {
                    Ok((_, rows, _)) => Ok(rows.first().and_then(|row| get_opt_string(row, col_idx))),
                    Err(_) => Ok(None),
                }
            }
            Driver::Sqlite => {
                let ty = match kind {
                    ObjectKind::Table => "table",
                    ObjectKind::View => "view",
                    ObjectKind::Trigger => "trigger",
                    _ => return Ok(None),
                };
                let sql = format!(
                    "SELECT sql FROM sqlite_master WHERE type = '{ty}' AND lower(name) = lower({}) LIMIT 1",
                    quote_string(Driver::Sqlite, name)
                );
                match self.query_raw(database, &sql, None, None).await {
                    Ok((_, rows, _)) => Ok(rows.first().and_then(|row| get_opt_string(row, 0))),
                    Err(_) => Ok(None),
                }
            }
            Driver::Postgres => {
                let sc = if schema.is_empty() { "public" } else { schema };
                let sc_q = quote_string(Driver::Postgres, sc);
                let name_q = quote_string(Driver::Postgres, name);
                let sql = match kind {
                    ObjectKind::Table => return Ok(None),
                    ObjectKind::View => format!(
                        "SELECT 'CREATE OR REPLACE VIEW ' || quote_ident(schemaname) || '.' || quote_ident(viewname) || E' AS\\n' || definition \
                         FROM pg_views WHERE schemaname = {sc_q} AND viewname = {name_q} LIMIT 1"
                    ),
                    ObjectKind::MaterializedView => format!(
                        "SELECT 'CREATE MATERIALIZED VIEW ' || quote_ident(schemaname) || '.' || quote_ident(matviewname) || E' AS\\n' || definition \
                         FROM pg_matviews WHERE schemaname = {sc_q} AND matviewname = {name_q} LIMIT 1"
                    ),
                    ObjectKind::Function | ObjectKind::Procedure => format!(
                        "SELECT pg_get_functiondef(p.oid) FROM pg_proc p \
                         JOIN pg_namespace n ON n.oid = p.pronamespace \
                         WHERE n.nspname = {sc_q} AND p.proname = {name_q} LIMIT 1"
                    ),
                    ObjectKind::Trigger => format!(
                        "SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t \
                         JOIN pg_class c ON c.oid = t.tgrelid \
                         JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE NOT t.tgisinternal AND n.nspname = {sc_q} AND t.tgname = {name_q} LIMIT 1"
                    ),
                    ObjectKind::Sequence => format!(
                        "SELECT format('CREATE SEQUENCE %I.%I START WITH %s INCREMENT BY %s MINVALUE %s MAXVALUE %s CACHE %s', \
                                schemaname, sequencename, start_value, increment_by, min_value, max_value, cache_size) \
                         FROM pg_sequences WHERE schemaname = {sc_q} AND sequencename = {name_q} LIMIT 1"
                    ),
                };
                match self.query_raw(database, &sql, None, None).await {
                    Ok((_, rows, _)) => Ok(rows.first().and_then(|row| get_opt_string(row, 0))),
                    Err(_) => Ok(None),
                }
            }
        }
    }

    pub async fn fetch_table(
        &self,
        database: &str,
        schema: &str,
        table: &str,
        order_by: Option<(String, String)>,
        order_clause: Option<String>,
        group_by: Option<String>,
        filter: Option<String>,
        limit: u32,
        offset: u32,
    ) -> Result<StatementResult> {
        let snapshot = self.table_schema(database, schema, table).await?;
        if snapshot.columns.is_empty() {
            bail!("table '{table}' has no columns or does not exist");
        }

        let qualified = quote_qualified(self.config.driver, schema, table);
        let group_expr = group_by
            .as_deref()
            .map(str::trim)
            .filter(|gb| !gb.is_empty());

        let mut sql = if let Some(gb) = group_expr {
            format!("SELECT {gb}, COUNT(*) AS _count FROM {qualified}")
        } else {
            format!(
                "SELECT {} FROM {qualified}",
                snapshot
                    .columns
                    .iter()
                    .map(|c| quote_ident(self.config.driver, &c.name))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        };
        if let Some(clause) = filter
            .as_deref()
            .map(str::trim)
            .filter(|clause| !clause.is_empty())
        {
            sql.push_str(" WHERE ");
            sql.push_str(clause);
        }
        if let Some(gb) = group_expr {
            sql.push_str(" GROUP BY ");
            sql.push_str(gb);
        }
        if let Some(oc) = order_clause
            .as_deref()
            .map(str::trim)
            .filter(|oc| !oc.is_empty())
        {
            sql.push_str(" ORDER BY ");
            sql.push_str(oc);
        } else if let Some((column, direction)) = order_by {
            if snapshot.columns.iter().any(|c| c.name == column) {
                let dir = if direction.eq_ignore_ascii_case("desc") {
                    "DESC"
                } else {
                    "ASC"
                };
                sql.push_str(&format!(
                    " ORDER BY {} {dir}",
                    quote_ident(self.config.driver, &column)
                ));
            }
        } else if group_expr.is_none() {
            if let Some(pk) = snapshot.columns.iter().find(|c| c.is_primary_key) {
                sql.push_str(&format!(
                    " ORDER BY {}",
                    quote_ident(self.config.driver, &pk.name)
                ));
            }
        }
        sql.push_str(&format!(" LIMIT {limit} OFFSET {offset}"));

        let started = Instant::now();
        let (queried_cols, rows, truncated) = self
            .query_raw(database, &sql, Some(limit as usize), Some(4096))
            .await?;
        let columns = if group_expr.is_some() {
            queried_cols
        } else {
            snapshot
                .columns
                .iter()
                .map(|c| QueryColumn {
                    name: c.name.clone(),
                    type_name: c.raw_type.clone(),
                })
                .collect()
        };
        Ok(StatementResult {
            statement: sql,
            columns,
            rows,
            rows_affected: 0,
            elapsed_ms: started.elapsed().as_millis() as u64,
            truncated,
        })
    }

    pub async fn count_table(
        &self,
        database: &str,
        schema: &str,
        table: &str,
        filter: Option<String>,
        group_by: Option<String>,
    ) -> Result<i64> {
        let qualified = quote_qualified(self.config.driver, schema, table);
        let group_expr = group_by
            .as_deref()
            .map(str::trim)
            .filter(|gb| !gb.is_empty());

        let sql = if let Some(gb) = group_expr {
            let mut inner = format!("SELECT 1 FROM {qualified}");
            if let Some(clause) = filter.as_deref().map(str::trim).filter(|f| !f.is_empty()) {
                inner.push_str(" WHERE ");
                inner.push_str(clause);
            }
            inner.push_str(" GROUP BY ");
            inner.push_str(gb);
            format!("SELECT COUNT(*) FROM ({inner}) AS _navicow_grp")
        } else {
            let mut plain = format!("SELECT COUNT(*) FROM {qualified}");
            if let Some(clause) = filter.as_deref().map(str::trim).filter(|f| !f.is_empty()) {
                plain.push_str(" WHERE ");
                plain.push_str(clause);
            }
            plain
        };
        let (_, rows, _) = self.query_raw(database, &sql, Some(1), None).await?;
        Ok(rows
            .first()
            .and_then(|row| row.first())
            .map(|cell| cell.text.parse::<i64>().unwrap_or(0))
            .unwrap_or(0))
    }

    /// Fetch full rows for a table (used by export, transfer and sync).
    /// If `filter` is non-empty it is appended as a WHERE clause so callers
    /// (for example conditional data sync) can restrict the rows compared.
    pub async fn fetch_all_rows(
        &self,
        database: &str,
        schema: &str,
        table: &str,
        order_by: &[String],
        limit: Option<usize>,
        offset: usize,
        filter: Option<&str>,
    ) -> Result<(Vec<QueryColumn>, Vec<Vec<Cell>>, bool)> {
        let snapshot = self.table_schema(database, schema, table).await?;
        let mut sql = format!(
            "SELECT {} FROM {}",
            snapshot
                .columns
                .iter()
                .map(|c| quote_ident(self.config.driver, &c.name))
                .collect::<Vec<_>>()
                .join(", "),
            quote_qualified(self.config.driver, schema, table)
        );
        if let Some(clause) = filter.filter(|f| !f.trim().is_empty()) {
            sql.push_str(" WHERE ");
            sql.push_str(clause);
        }
        if !order_by.is_empty() {
            sql.push_str(" ORDER BY ");
            sql.push_str(
                &order_by
                    .iter()
                    .map(|c| quote_ident(self.config.driver, c))
                    .collect::<Vec<_>>()
                    .join(", "),
            );
        }
        if let Some(limit) = limit {
            sql.push_str(&format!(" LIMIT {limit} OFFSET {offset}"));
        } else if offset > 0 {
            sql.push_str(&format!(" OFFSET {offset}"));
        }
        let (_, rows, truncated) = self.query_raw(database, &sql, limit, None).await?;
        Ok((
            snapshot
                .columns
                .iter()
                .map(|c| QueryColumn {
                    name: c.name.clone(),
                    type_name: c.raw_type.clone(),
                })
                .collect(),
            rows,
            truncated,
        ))
    }
}

fn base_type(raw: &str) -> String {
    raw.split('(')
        .next()
        .unwrap_or(raw)
        .trim()
        .to_ascii_lowercase()
}

fn first_line(sql: &str) -> String {
    let line = sql.lines().next().unwrap_or(sql).trim();
    if line.len() > 120 {
        format!("{}…", &line[..120])
    } else {
        line.to_string()
    }
}

fn get_string(row: &[Cell], index: usize) -> String {
    row.get(index)
        .filter(|cell| !cell.is_null())
        .map(|cell| cell.text.clone())
        .unwrap_or_default()
}

fn get_opt_string(row: &[Cell], index: usize) -> Option<String> {
    row.get(index)
        .filter(|cell| !cell.is_null())
        .map(|cell| cell.text.clone())
}

fn get_i64(row: &[Cell], index: usize) -> i64 {
    try_i64(row, index).unwrap_or(0)
}

fn try_i64(row: &[Cell], index: usize) -> Option<i64> {
    let cell = row.get(index)?;
    if cell.is_null() {
        return None;
    }
    cell.text.trim().parse().ok()
}

fn get_bool(row: &[Cell], index: usize) -> bool {
    let Some(cell) = row.get(index) else {
        return false;
    };
    if cell.is_null() {
        return false;
    }
    matches!(
        cell.text.trim().to_ascii_lowercase().as_str(),
        "1" | "t" | "true" | "yes"
    )
}

/// Decode a MySQL row into string-carried display cells.
fn decode_mysql_row(row: &MySqlRow, max_chars: Option<usize>) -> Vec<Cell> {
    (0..row.len())
        .map(|index| decode_mysql_cell(row, index, max_chars))
        .collect()
}

fn decode_mysql_cell(row: &MySqlRow, index: usize, max_chars: Option<usize>) -> Cell {
    let raw = match row.try_get_raw(index) {
        Ok(raw) => raw,
        Err(_) => return Cell::null(),
    };
    if raw.is_null() {
        return Cell::null();
    }
    let name = raw.type_info().name().to_ascii_uppercase();
    let name = name.as_str();

    if name == "BOOLEAN" {
        if let Ok(value) = row.try_get::<bool, _>(index) {
            return bool_cell(value);
        }
    }
    if name == "BIT" {
        if let Ok(value) = row.try_get_unchecked::<Vec<u8>, _>(index) {
            if value.len() == 1 && value[0] <= 1 {
                return bool_cell(value[0] == 1);
            }
            return bytes_cell(&value, max_chars);
        }
    }
    if name == "JSON" {
        if let Ok(value) = row.try_get::<serde_json::Value, _>(index) {
            return json_cell(&value, max_chars);
        }
    }
    if name == "DATE" {
        if let Ok(value) = row.try_get::<NaiveDate, _>(index) {
            return temporal_cell(value.to_string());
        }
    }
    if name == "DATETIME" || name == "TIMESTAMP" {
        if let Ok(value) = row.try_get::<NaiveDateTime, _>(index) {
            return temporal_cell(value.to_string());
        }
    }
    if name == "TIME" {
        if let Ok(value) = row.try_get::<NaiveTime, _>(index) {
            return temporal_cell(value.to_string());
        }
    }
    if name == "YEAR" {
        if let Ok(value) = row.try_get::<u16, _>(index) {
            return int_cell(value as i64);
        }
    }
    if is_binary_type(name) {
        if let Ok(value) = row.try_get::<Vec<u8>, _>(index) {
            return bytes_cell(&value, max_chars);
        }
    }
    if name.contains("INT") {
        if let Ok(value) = row.try_get::<i64, _>(index) {
            return int_cell(value);
        }
        if let Ok(value) = row.try_get::<u64, _>(index) {
            return int_text_cell(value.to_string());
        }
    }
    if name == "FLOAT" || name == "DOUBLE" {
        if let Ok(value) = row.try_get::<f64, _>(index) {
            return float_cell(value);
        }
        if let Ok(value) = row.try_get::<f32, _>(index) {
            return float_cell(value as f64);
        }
    }
    if name == "DECIMAL" {
        if let Ok(value) = row.try_get_unchecked::<String, _>(index) {
            return float_text_cell(value);
        }
    }
    if let Ok(value) = row.try_get::<String, _>(index) {
        return text_cell(value, name, max_chars);
    }
    if let Ok(value) = row.try_get::<Vec<u8>, _>(index) {
        return bytes_cell(&value, max_chars);
    }
    // MySQL text protocol carries temporal, decimal and enum values as text.
    if !is_binary_type(name) {
        if let Ok(value) = row.try_get_unchecked::<String, _>(index) {
            return text_cell(value, name, max_chars);
        }
    }

    unsupported_cell(name)
}

/// Decode a PostgreSQL row into string-carried display cells.
fn decode_pg_row(row: &PgRow, max_chars: Option<usize>) -> Vec<Cell> {
    (0..row.len())
        .map(|index| decode_pg_cell(row, index, max_chars))
        .collect()
}

fn decode_pg_cell(row: &PgRow, index: usize, max_chars: Option<usize>) -> Cell {
    let raw = match row.try_get_raw(index) {
        Ok(raw) => raw,
        Err(_) => return Cell::null(),
    };
    if raw.is_null() {
        return Cell::null();
    }
    let name = raw.type_info().name().to_ascii_uppercase();
    let name = name.as_str();

    match name {
        "BOOL" => {
            if let Ok(value) = row.try_get::<bool, _>(index) {
                return bool_cell(value);
            }
        }
        "INT2" => {
            if let Ok(value) = row.try_get::<i16, _>(index) {
                return int_cell(value as i64);
            }
        }
        "INT4" => {
            if let Ok(value) = row.try_get::<i32, _>(index) {
                return int_cell(value as i64);
            }
        }
        "INT8" => {
            if let Ok(value) = row.try_get::<i64, _>(index) {
                return int_cell(value);
            }
        }
        "FLOAT4" => {
            if let Ok(value) = row.try_get::<f32, _>(index) {
                return float_cell(value as f64);
            }
        }
        "FLOAT8" => {
            if let Ok(value) = row.try_get::<f64, _>(index) {
                return float_cell(value);
            }
        }
        "BYTEA" => {
            if let Ok(value) = row.try_get::<Vec<u8>, _>(index) {
                return bytes_cell(&value, max_chars);
            }
        }
        "DATE" => {
            if let Ok(value) = row.try_get::<NaiveDate, _>(index) {
                return temporal_cell(value.to_string());
            }
        }
        "TIME" => {
            if let Ok(value) = row.try_get::<NaiveTime, _>(index) {
                return temporal_cell(value.to_string());
            }
        }
        "TIMESTAMP" => {
            if let Ok(value) = row.try_get::<NaiveDateTime, _>(index) {
                return temporal_cell(value.to_string());
            }
        }
        "TIMESTAMPTZ" => {
            if let Ok(value) = row.try_get::<DateTime<Utc>, _>(index) {
                return temporal_cell(value.to_rfc3339());
            }
        }
        "UUID" => {
            if let Ok(value) = row.try_get::<Uuid, _>(index) {
                return text_cell(value.to_string(), name, max_chars);
            }
        }
        "JSON" | "JSONB" => {
            if let Ok(value) = row.try_get::<serde_json::Value, _>(index) {
                return json_cell(&value, max_chars);
            }
        }
        "NUMERIC" | "MONEY" => {
            if let Ok(value) = row.try_get_unchecked::<String, _>(index) {
                return float_text_cell(value);
            }
        }
        _ => {}
    }

    if let Ok(value) = row.try_get::<String, _>(index) {
        return text_cell(value, name, max_chars);
    }
    // Simple protocol returns text for enums, arrays, inet, interval and any
    // other type without a specialised decoder.
    if let Ok(value) = row.try_get_unchecked::<String, _>(index) {
        return text_cell(value, name, max_chars);
    }
    if let Ok(value) = row.try_get::<Vec<u8>, _>(index) {
        return bytes_cell(&value, max_chars);
    }

    unsupported_cell(name)
}

fn decode_sqlite_row(row: &SqliteRow, max_chars: Option<usize>) -> Vec<Cell> {
    (0..row.len())
        .map(|index| decode_sqlite_cell(row, index, max_chars))
        .collect()
}

fn decode_sqlite_cell(row: &SqliteRow, index: usize, max_chars: Option<usize>) -> Cell {
    let raw = match row.try_get_raw(index) {
        Ok(raw) => raw,
        Err(_) => return Cell::null(),
    };
    if raw.is_null() {
        return Cell::null();
    }
    let name = raw.type_info().name().to_ascii_uppercase();
    let name = name.as_str();

    match name {
        "INTEGER" | "INT" | "BIGINT" => {
            if let Ok(value) = row.try_get::<i64, _>(index) {
                return int_cell(value);
            }
        }
        "REAL" | "FLOAT" | "DOUBLE" => {
            if let Ok(value) = row.try_get::<f64, _>(index) {
                return float_cell(value);
            }
        }
        "TEXT" => {
            if let Ok(value) = row.try_get::<String, _>(index) {
                return text_cell(value, name, max_chars);
            }
        }
        "BLOB" => {
            if let Ok(value) = row.try_get::<Vec<u8>, _>(index) {
                return bytes_cell(&value, max_chars);
            }
        }
        "BOOLEAN" | "BOOL" => {
            if let Ok(value) = row.try_get::<bool, _>(index) {
                return bool_cell(value);
            }
        }
        _ => {}
    }

    if let Ok(value) = row.try_get::<i64, _>(index) {
        return int_cell(value);
    }
    if let Ok(value) = row.try_get::<f64, _>(index) {
        return float_cell(value);
    }
    if let Ok(value) = row.try_get::<String, _>(index) {
        return text_cell(value, name, max_chars);
    }
    if let Ok(value) = row.try_get::<Vec<u8>, _>(index) {
        return bytes_cell(&value, max_chars);
    }
    if let Ok(value) = row.try_get::<bool, _>(index) {
        return bool_cell(value);
    }

    unsupported_cell(name)
}

fn is_binary_type(name: &str) -> bool {
    name.contains("BLOB")
        || name.contains("BINARY")
        || name.contains("BYTEA")
        || name.contains("GEOMETRY")
}

fn bool_cell(value: bool) -> Cell {
    Cell {
        kind: CellKind::Bool,
        text: value.to_string(),
        truncated: false,
    }
}

fn int_cell(value: i64) -> Cell {
    int_text_cell(value.to_string())
}

fn int_text_cell(text: String) -> Cell {
    Cell {
        kind: CellKind::Int,
        text,
        truncated: false,
    }
}

fn float_cell(value: f64) -> Cell {
    float_text_cell(value.to_string())
}

fn float_text_cell(text: String) -> Cell {
    Cell {
        kind: CellKind::Float,
        text,
        truncated: false,
    }
}

fn temporal_cell(text: String) -> Cell {
    Cell {
        kind: CellKind::Temporal,
        text,
        truncated: false,
    }
}

fn json_cell(value: &serde_json::Value, max_chars: Option<usize>) -> Cell {
    let (text, truncated) = truncate_text(value.to_string(), max_chars);
    Cell {
        kind: CellKind::Json,
        text,
        truncated,
    }
}

fn unsupported_cell(type_name: &str) -> Cell {
    Cell {
        kind: CellKind::Text,
        text: format!("<{type_name}>"),
        truncated: false,
    }
}

fn text_cell(value: String, type_name: &str, max_chars: Option<usize>) -> Cell {
    let kind = if type_name.contains("JSON") {
        CellKind::Json
    } else if type_name.contains("DATE") || type_name.contains("TIME") {
        CellKind::Temporal
    } else {
        CellKind::Text
    };
    let (text, truncated) = truncate_text(value, max_chars);
    Cell {
        kind,
        text,
        truncated,
    }
}

fn bytes_cell(value: &[u8], max_chars: Option<usize>) -> Cell {
    let mut hex = String::with_capacity(value.len() * 2 + 2);
    hex.push_str("0x");
    let max_bytes = max_chars.map(|chars| chars.saturating_sub(2) / 2);
    let slice = match max_bytes {
        Some(limit) if value.len() > limit => &value[..limit],
        _ => value,
    };
    for byte in slice {
        hex.push_str(&format!("{byte:02x}"));
    }
    Cell {
        kind: CellKind::Bytes,
        text: hex,
        truncated: max_bytes.map(|limit| value.len() > limit).unwrap_or(false),
    }
}

fn truncate_text(value: String, max_chars: Option<usize>) -> (String, bool) {
    match max_chars {
        Some(limit) if value.chars().count() > limit => (value.chars().take(limit).collect(), true),
        _ => (value, false),
    }
}
