//! End-to-end checks against throwaway SQLite files.
//!
//! Every test builds its own database in the system temp directory, so nothing
//! here touches a real server or an existing file.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use navicore::export::{self, ExportFormat, ExportRequest};
use navicore::import::{self, ImportFormat, ImportRequest};
use navicore::model::*;
use navicore::{sync, transfer, Session};

fn unique_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("navicow-test-{tag}-{nanos}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn sqlite_config(path: &Path) -> ConnectionConfig {
    ConnectionConfig {
        id: "sqlite-test".to_string(),
        name: "SQLite test".to_string(),
        driver: Driver::Sqlite,
        host: String::new(),
        port: 0,
        username: String::new(),
        password: String::new(),
        database: path.to_string_lossy().into_owned(),
        ssl_mode: SslMode::Disabled,
        ssh: None,
    }
}

async fn open(path: &Path) -> Session {
    Session::open(sqlite_config(path))
        .await
        .unwrap_or_else(|error| panic!("cannot open {}: {error:#}", path.display()))
}

fn sink() -> Box<dyn FnMut(Progress) + Send> {
    Box::new(|_| {})
}

fn db(session: &Session) -> String {
    session.config.database.clone()
}

async fn table_rows(session: &Session, table: &str) -> Vec<Vec<Cell>> {
    let database = db(session);
    let schema = session
        .table_schema(&database, "main", table)
        .await
        .expect("table schema");
    let pk: Vec<String> = schema
        .primary_key()
        .iter()
        .map(|column| column.name.clone())
        .collect();
    session
        .fetch_all_rows(&database, "main", table, &pk, None, 0, None)
        .await
        .expect("fetch rows")
        .1
}

async fn table_names(session: &Session) -> Vec<String> {
    let database = db(session);
    let mut names: Vec<String> = session
        .list_objects(&database, "main")
        .await
        .expect("list objects")
        .into_iter()
        .filter(|object| object.kind == ObjectKind::Table)
        .map(|object| object.name)
        .collect();
    names.sort();
    names
}

/// Fetch rows in an explicit column order so two databases with different
/// column ordering can be compared positionally.
async fn aligned_rows(session: &Session, table: &str, columns: &[&str]) -> Vec<Vec<String>> {
    let database = db(session);
    let list = columns
        .iter()
        .map(|column| format!("\"{column}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!("SELECT {list} FROM \"main\".\"{table}\" ORDER BY 1");
    let (_, rows, _) = session
        .query_raw(&database, &sql, None, None)
        .await
        .expect("aligned query");
    rows.iter()
        .map(|row| row.iter().map(|cell| cell.text.clone()).collect())
        .collect()
}

fn text(row: &[Cell], index: usize) -> String {
    row.get(index)
        .map(|cell| cell.text.clone())
        .unwrap_or_default()
}

const SHOP_SCHEMA: &str = r#"
CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT,
  balance REAL NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT
);
INSERT INTO customers (id, name, email, balance, active, created_at) VALUES
  (1, 'Ada Lovelace', 'ada@example.com', 120.5, 1, '2024-01-01 10:00:00'),
  (2, 'Grace Hopper', 'grace@example.com', 80, 1, '2024-02-02 11:30:00'),
  (3, 'Linus Torvalds', NULL, 0, 0, '2024-03-03 09:15:00');
CREATE INDEX idx_customers_name ON customers(name);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL,
  total REAL NOT NULL
);
INSERT INTO orders (id, customer_id, total) VALUES (1, 1, 42.5), (2, 2, 10);
"#;

#[tokio::test]
async fn query_editor_metadata_and_grid() {
    let dir = unique_dir("grid");
    let path = dir.join("shop.sqlite");
    let session = open(&path).await;
    let database = db(&session);

    let response = session
        .execute_script(&database, SHOP_SCHEMA, 1_000)
        .await
        .expect("run schema script");
    assert_eq!(response.results.len(), 5, "five statements expected");
    assert_eq!(response.results[1].rows_affected, 3);
    assert_eq!(response.results[4].rows_affected, 2);
    assert!(response.results[0].columns.is_empty());

    // Multi-statement SELECT: each statement keeps its own result set.
    let multi = session
        .execute_script(
            &database,
            "SELECT COUNT(*) AS c FROM customers; SELECT name FROM customers ORDER BY name;",
            100,
        )
        .await
        .expect("run select script");
    assert_eq!(multi.results.len(), 2);
    assert_eq!(text(&multi.results[0].rows[0], 0), "3");
    assert_eq!(multi.results[1].rows.len(), 3);
    assert_eq!(text(&multi.results[1].rows[0], 0), "Ada Lovelace");

    // Databases, schemas and objects.
    assert_eq!(
        session.list_databases().await.unwrap(),
        vec![database.clone()]
    );
    assert_eq!(session.list_schemas(&database).await.unwrap(), vec!["main"]);
    assert_eq!(table_names(&session).await, vec!["customers", "orders"]);

    // Column metadata mirrors the declared schema.
    let columns = session
        .columns(&database, "main", "customers")
        .await
        .expect("columns");
    assert_eq!(columns.len(), 6);
    assert_eq!(columns[0].name, "id");
    assert!(columns[0].is_primary_key);
    assert!(columns[0].is_auto_increment);
    assert_eq!(columns[0].raw_type, "INTEGER");
    assert_eq!(columns[1].raw_type, "TEXT");
    assert!(!columns[1].nullable);
    assert!(columns[2].nullable);

    let schema = session
        .table_schema(&database, "main", "customers")
        .await
        .expect("table schema");
    let indexes = schema
        .indexes
        .iter()
        .map(|index| index.name.clone())
        .collect::<Vec<_>>();
    assert_eq!(indexes, vec!["idx_customers_name"]);
    assert_eq!(schema.indexes[0].columns, vec!["name"]);
    assert!(!schema.indexes[0].unique);

    // Grid fetch: default order, typed cells and NULL handling.
    let page = session
        .fetch_table(&database, "main", "customers", None, None, None, None, 200, 0)
        .await
        .expect("fetch table");
    assert_eq!(page.rows.len(), 3);
    assert_eq!(page.columns.len(), 6);
    assert_eq!(page.rows[0][0].kind, CellKind::Int);
    assert_eq!(page.rows[0][1].kind, CellKind::Text);
    assert_eq!(page.rows[0][3].kind, CellKind::Float);
    assert_eq!(page.rows[0][3].text, "120.5");
    assert_eq!(page.rows[2][2].kind, CellKind::Null);

    // Filter predicate, sorting and pagination.
    let filtered = session
        .fetch_table(
            &database,
            "main",
            "customers",
            None,
            None,
            None,
            Some("balance > 100".to_string()),
            200,
            0,
        )
        .await
        .expect("filtered fetch");
    assert_eq!(filtered.rows.len(), 1);
    assert_eq!(text(&filtered.rows[0], 1), "Ada Lovelace");

    let paged = session
        .fetch_table(
            &database,
            "main",
            "customers",
            Some(("name".to_string(), "asc".to_string())),
            None,
            None,
            Some("active = 1".to_string()),
            2,
            0,
        )
        .await
        .expect("paged fetch");
    assert_eq!(paged.rows.len(), 2);
    assert_eq!(text(&paged.rows[0], 1), "Ada Lovelace");
    assert_eq!(text(&paged.rows[1], 1), "Grace Hopper");

    assert_eq!(
        session
            .count_table(&database, "main", "customers", None, None)
            .await
            .unwrap(),
        3
    );
    assert_eq!(
        session
            .count_table(
                &database,
                "main",
                "customers",
                Some("active = 1".to_string()),
                None
            )
            .await
            .unwrap(),
        2
    );

    // Row-level DML reports affected rows.
    let updated = session
        .execute_statement(
            &database,
            "UPDATE customers SET email = 'grace@navy.mil' WHERE id IN (1, 2)",
        )
        .await
        .expect("update");
    assert_eq!(updated, 2);
    let deleted = session
        .execute_statement(&database, "DELETE FROM customers WHERE id = 3")
        .await
        .expect("delete");
    assert_eq!(deleted, 1);
    assert_eq!(
        session
            .count_table(&database, "main", "customers", None, None)
            .await
            .unwrap(),
        2
    );

    let version = session.server_version().await.expect("server version");
    assert!(
        version.starts_with('3'),
        "unexpected sqlite version {version}"
    );
}

#[tokio::test]
async fn export_csv_json_ndjson_and_sql() {
    let dir = unique_dir("export");
    let path = dir.join("shop.sqlite");
    let session = open(&path).await;
    let database = db(&session);
    session
        .execute_script(&database, SHOP_SCHEMA, 1_000)
        .await
        .expect("seed data");

    let mut sink = sink();

    // CSV with the header and the default NULL marker.
    let csv_path = dir.join("customers.csv");
    let csv_summary = export::export(
        &session,
        &ExportRequest {
            format: ExportFormat::Csv,
            output_path: csv_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: Some("customers".to_string()),
            query: None,
            delimiter: None,
            include_header: true,
            include_create: false,
            pretty: true,
            null_as_empty: false,
            limit: None,
        },
        &mut *sink,
    )
    .await
    .expect("csv export");
    assert_eq!(csv_summary.rows, 3);
    assert!(csv_summary.bytes > 0);

    let csv = std::fs::read_to_string(&csv_path).unwrap();
    let lines = csv.lines().collect::<Vec<_>>();
    assert_eq!(lines[0], "id,name,email,balance,active,created_at");
    assert_eq!(lines.len(), 4);
    assert!(
        lines[3].starts_with("3,Linus Torvalds,NULL,0,0,"),
        "got {}",
        lines[3]
    );

    // CSV with empty fields for NULL values.
    let csv_null_path = dir.join("customers-null.csv");
    export::export(
        &session,
        &ExportRequest {
            format: ExportFormat::Csv,
            output_path: csv_null_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: Some("customers".to_string()),
            query: None,
            delimiter: Some(";".to_string()),
            include_header: true,
            include_create: false,
            pretty: true,
            null_as_empty: true,
            limit: Some(2),
        },
        &mut *sink,
    )
    .await
    .expect("csv export with empty nulls");
    let csv_null = std::fs::read_to_string(&csv_null_path).unwrap();
    assert_eq!(csv_null.lines().count(), 3, "header + two limited rows");

    // JSON (pretty printed) keeps real types and nulls.
    let json_path = dir.join("customers.json");
    export::export(
        &session,
        &ExportRequest {
            format: ExportFormat::Json,
            output_path: json_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: Some("customers".to_string()),
            query: None,
            delimiter: None,
            include_header: true,
            include_create: false,
            pretty: true,
            null_as_empty: false,
            limit: None,
        },
        &mut *sink,
    )
    .await
    .expect("json export");
    let json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&json_path).unwrap()).expect("valid json");
    let array = json.as_array().expect("json array");
    assert_eq!(array.len(), 3);
    assert_eq!(array[0]["name"], "Ada Lovelace");
    assert_eq!(array[0]["balance"], 120.5);
    assert_eq!(array[1]["active"], 1);
    assert!(array[2]["email"].is_null());

    // NDJSON: one object per line.
    let ndjson_path = dir.join("customers.ndjson");
    export::export(
        &session,
        &ExportRequest {
            format: ExportFormat::Ndjson,
            output_path: ndjson_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: Some("customers".to_string()),
            query: None,
            delimiter: None,
            include_header: true,
            include_create: false,
            pretty: true,
            null_as_empty: false,
            limit: None,
        },
        &mut *sink,
    )
    .await
    .expect("ndjson export");
    let ndjson = std::fs::read_to_string(&ndjson_path).unwrap();
    let objects = ndjson
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str::<serde_json::Value>(line).expect("ndjson line"))
        .collect::<Vec<_>>();
    assert_eq!(objects.len(), 3);
    assert_eq!(objects[2]["id"], 3);

    // SQL: portable DDL plus one INSERT per row.
    let sql_path = dir.join("customers.sql");
    export::export(
        &session,
        &ExportRequest {
            format: ExportFormat::Sql,
            output_path: sql_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: Some("customers".to_string()),
            query: None,
            delimiter: None,
            include_header: true,
            include_create: true,
            pretty: true,
            null_as_empty: false,
            limit: None,
        },
        &mut *sink,
    )
    .await
    .expect("sql export");
    let sql = std::fs::read_to_string(&sql_path).unwrap();
    assert!(sql.starts_with("-- NaviCow export"));
    assert!(sql.contains("CREATE TABLE IF NOT EXISTS \"main\".\"customers\""));
    assert_eq!(sql.matches("INSERT INTO").count(), 3);
    assert!(sql.contains("CREATE INDEX idx_customers_name"));

    // Export an arbitrary query result instead of a table.
    let query_csv = dir.join("active.csv");
    let query_summary = export::export(
        &session,
        &ExportRequest {
            format: ExportFormat::Csv,
            output_path: query_csv.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: String::new(),
            table: None,
            query: Some("SELECT id, name FROM customers WHERE active = 1".to_string()),
            delimiter: None,
            include_header: true,
            include_create: false,
            pretty: true,
            null_as_empty: false,
            limit: None,
        },
        &mut *sink,
    )
    .await
    .expect("query export");
    assert_eq!(query_summary.rows, 2);
    let query_csv = std::fs::read_to_string(&query_csv).unwrap();
    assert_eq!(query_csv.lines().next(), Some("id,name"));

    // The exported SQL script must be importable again.
    let replay = dir.join("replay.sqlite");
    let replay_session = open(&replay).await;
    let replay_db = db(&replay_session);
    import::import(
        &replay_session,
        &ImportRequest {
            format: ImportFormat::Sql,
            input_path: sql_path.to_string_lossy().into_owned(),
            database: replay_db,
            schema: "main".to_string(),
            table: String::new(),
            delimiter: None,
            has_header: true,
            create_table: false,
            truncate: false,
            empty_as_null: true,
            batch_size: None,
            continue_on_error: false,
            compat_mode: true,
            disable_foreign_keys: true,
        },
        &mut *sink,
    )
    .await
    .expect("replay exported sql");
    assert_eq!(table_rows(&replay_session, "customers").await.len(), 3);
}

#[tokio::test]
async fn import_csv_json_ndjson_and_sql() {
    let dir = unique_dir("import");
    let path = dir.join("import.sqlite");
    let session = open(&path).await;
    let database = db(&session);
    let mut sink = sink();

    // CSV that creates the table with inferred column types.
    let csv_path = dir.join("people.csv");
    std::fs::write(&csv_path, "id,name,score\n1,Ada,9.5\n2,Bob,7\n3,Cy,\n").unwrap();
    let summary = import::import(
        &session,
        &ImportRequest {
            format: ImportFormat::Csv,
            input_path: csv_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: "people".to_string(),
            delimiter: None,
            has_header: true,
            create_table: true,
            truncate: false,
            empty_as_null: true,
            batch_size: None,
            continue_on_error: false,
            compat_mode: true,
            disable_foreign_keys: true,
        },
        &mut *sink,
    )
    .await
    .expect("csv import");
    assert_eq!(summary.rows, 3);
    assert!(summary.created_table);

    let schema = session
        .table_schema(&database, "main", "people")
        .await
        .expect("people schema");
    let types = schema
        .columns
        .iter()
        .map(|column| (column.name.as_str(), column.raw_type.as_str()))
        .collect::<Vec<_>>();
    assert_eq!(
        types,
        vec![("id", "INTEGER"), ("name", "TEXT"), ("score", "REAL")]
    );

    let rows = table_rows(&session, "people").await;
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0][0].kind, CellKind::Int);
    assert_eq!(rows[0][2].kind, CellKind::Float);
    assert_eq!(
        rows[2][2].kind,
        CellKind::Null,
        "empty CSV cell becomes NULL"
    );

    // CSV into an existing table with another delimiter and truncation.
    let semi_path = dir.join("people-semicolon.csv");
    std::fs::write(&semi_path, "id;name;score\n10;Dee;1.5\n11;Eve;2\n").unwrap();
    let summary = import::import(
        &session,
        &ImportRequest {
            format: ImportFormat::Csv,
            input_path: semi_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: "people".to_string(),
            delimiter: Some(";".to_string()),
            has_header: true,
            create_table: false,
            truncate: true,
            empty_as_null: true,
            batch_size: Some(1),
            continue_on_error: false,
            compat_mode: true,
            disable_foreign_keys: true,
        },
        &mut *sink,
    )
    .await
    .expect("csv import into existing table");
    assert_eq!(summary.rows, 2);
    assert!(!summary.created_table);
    let rows = table_rows(&session, "people").await;
    assert_eq!(rows.len(), 2);
    assert_eq!(text(&rows[0], 1), "Dee");

    // CSV with an unknown header must fail before touching the table.
    let bad_path = dir.join("people-bad.csv");
    std::fs::write(&bad_path, "id,unknown\n1,x\n").unwrap();
    let error = import::import(
        &session,
        &ImportRequest {
            format: ImportFormat::Csv,
            input_path: bad_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: "people".to_string(),
            delimiter: None,
            has_header: true,
            create_table: false,
            truncate: false,
            empty_as_null: true,
            batch_size: None,
            continue_on_error: false,
            compat_mode: true,
            disable_foreign_keys: true,
        },
        &mut *sink,
    )
    .await
    .expect_err("unknown header should fail");
    assert!(
        format!("{error:#}").contains("does not exist"),
        "unexpected error: {error:#}"
    );

    // JSON with mixed keys and inferred numeric types.
    let json_path = dir.join("tags.json");
    std::fs::write(
        &json_path,
        r#"[{"id":1,"label":"alpha","weight":1.25},{"id":2,"label":"beta","weight":2}]"#,
    )
    .unwrap();
    let summary = import::import(
        &session,
        &ImportRequest {
            format: ImportFormat::Json,
            input_path: json_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: "tags".to_string(),
            delimiter: None,
            has_header: true,
            create_table: true,
            truncate: false,
            empty_as_null: true,
            batch_size: None,
            continue_on_error: false,
            compat_mode: true,
            disable_foreign_keys: true,
        },
        &mut *sink,
    )
    .await
    .expect("json import");
    assert_eq!(summary.rows, 2);
    let rows = table_rows(&session, "tags").await;
    assert_eq!(text(&rows[0], 1), "alpha");
    assert_eq!(text(&rows[0], 2), "1.25");

    // NDJSON replaces the contents of the same table.
    let ndjson_path = dir.join("tags.ndjson");
    std::fs::write(
        &ndjson_path,
        "{\"id\":5,\"label\":\"epsilon\",\"weight\":0.5}\n{\"id\":6,\"label\":\"zeta\",\"weight\":3}\n",
    )
    .unwrap();
    let summary = import::import(
        &session,
        &ImportRequest {
            format: ImportFormat::Ndjson,
            input_path: ndjson_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: "tags".to_string(),
            delimiter: None,
            has_header: true,
            create_table: false,
            truncate: true,
            empty_as_null: true,
            batch_size: None,
            continue_on_error: false,
            compat_mode: true,
            disable_foreign_keys: true,
        },
        &mut *sink,
    )
    .await
    .expect("ndjson import");
    assert_eq!(summary.rows, 2);
    let rows = table_rows(&session, "tags").await;
    assert_eq!(rows.len(), 2);
    assert_eq!(text(&rows[0], 0), "5");

    // SQL script where a literal contains a semicolon.
    let sql_path = dir.join("notes.sql");
    std::fs::write(
        &sql_path,
        "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);\n\
         INSERT INTO notes (id, body) VALUES (1, 'hello; world'), (2, 'second');\n",
    )
    .unwrap();
    let summary = import::import(
        &session,
        &ImportRequest {
            format: ImportFormat::Sql,
            input_path: sql_path.to_string_lossy().into_owned(),
            database: database.clone(),
            schema: "main".to_string(),
            table: String::new(),
            delimiter: None,
            has_header: true,
            create_table: false,
            truncate: false,
            empty_as_null: true,
            batch_size: None,
            continue_on_error: false,
            compat_mode: true,
            disable_foreign_keys: true,
        },
        &mut *sink,
    )
    .await
    .expect("sql import");
    assert_eq!(summary.rows, 2);
    let rows = table_rows(&session, "notes").await;
    assert_eq!(text(&rows[0], 1), "hello; world");
    assert_eq!(rows.len(), 2);
}

#[tokio::test]
async fn transfer_between_two_sqlite_files() {
    let dir = unique_dir("transfer");
    let source_path = dir.join("source.sqlite");
    let target_path = dir.join("target.sqlite");
    let source = open(&source_path).await;
    let target = open(&target_path).await;
    let source_db = db(&source);
    let target_db = db(&target);

    source
        .execute_script(
            &source_db,
            &format!(
                "{SHOP_SCHEMA}\n\
                 CREATE TABLE audit_log (message TEXT, created_at TEXT);\n\
                 INSERT INTO audit_log VALUES ('boot', '2024-01-01'), ('ready', '2024-01-02');"
            ),
            1_000,
        )
        .await
        .expect("seed source");

    let mut sink = sink();
    let summary = transfer::transfer(
        &source,
        &target,
        &transfer::TransferRequest {
            source_database: source_db.clone(),
            source_schema: "main".to_string(),
            target_database: target_db.clone(),
            target_schema: "main".to_string(),
            tables: Vec::new(),
            create_tables: true,
            drop_existing: false,
            truncate: false,
            include_data: true,
            batch_size: Some(2),
            masking_rules: Vec::new(),
            views: Vec::new(),
            functions: Vec::new(),
            procedures: Vec::new(),
            triggers: Vec::new(),
            options: Default::default(),
        },
        &mut *sink,
    )
    .await
    .expect("transfer");

    assert_eq!(summary.tables, 3);
    assert_eq!(summary.rows, 7, "3 customers + 2 orders + 2 audit rows");
    assert!(
        summary
            .warnings
            .iter()
            .any(|warning| warning.contains("audit_log") && warning.contains("primary key")),
        "a table without a primary key should warn: {:?}",
        summary.warnings
    );

    assert_eq!(
        table_names(&target).await,
        vec!["audit_log", "customers", "orders"]
    );

    let source_customers = table_rows(&source, "customers").await;
    let target_customers = table_rows(&target, "customers").await;
    assert_eq!(target_customers.len(), 3);
    let plain = |rows: &[Vec<Cell>]| -> Vec<Vec<String>> {
        rows.iter()
            .map(|row| row.iter().map(|cell| cell.text.clone()).collect())
            .collect()
    };
    assert_eq!(plain(&target_customers), plain(&source_customers));

    let target_schema = target
        .table_schema(&target_db, "main", "customers")
        .await
        .expect("target schema");
    assert_eq!(target_schema.columns.len(), 6);
    assert!(target_schema
        .indexes
        .iter()
        .any(|index| index.name == "idx_customers_name"));

    // Re-running with drop_existing must replace, not duplicate, the rows.
    let second = transfer::transfer(
        &source,
        &target,
        &transfer::TransferRequest {
            source_database: source_db.clone(),
            source_schema: "main".to_string(),
            target_database: target_db.clone(),
            target_schema: "main".to_string(),
            tables: Vec::new(),
            create_tables: true,
            drop_existing: true,
            truncate: false,
            include_data: true,
            batch_size: None,
            masking_rules: Vec::new(),
            views: Vec::new(),
            functions: Vec::new(),
            procedures: Vec::new(),
            triggers: Vec::new(),
            options: Default::default(),
        },
        &mut *sink,
    )
    .await
    .expect("second transfer");
    assert_eq!(second.rows, 7);
    assert_eq!(
        target
            .count_table(&target_db, "main", "customers", None, None)
            .await
            .unwrap(),
        3
    );

    // A subset of tables only.
    let subset_path = dir.join("subset.sqlite");
    let subset = open(&subset_path).await;
    let subset_db = db(&subset);
    let subset_summary = transfer::transfer(
        &source,
        &subset,
        &transfer::TransferRequest {
            source_database: source_db.clone(),
            source_schema: "main".to_string(),
            target_database: subset_db.clone(),
            target_schema: "main".to_string(),
            tables: vec!["customers".to_string()],
            create_tables: true,
            drop_existing: false,
            truncate: false,
            include_data: true,
            batch_size: None,
            masking_rules: Vec::new(),
            views: Vec::new(),
            functions: Vec::new(),
            procedures: Vec::new(),
            triggers: Vec::new(),
            options: Default::default(),
        },
        &mut *sink,
    )
    .await
    .expect("subset transfer");
    assert_eq!(subset_summary.tables, 1);
    assert_eq!(subset_summary.rows, 3);
    assert_eq!(table_names(&subset).await, vec!["customers"]);

    // Structure only.
    let schema_only_path = dir.join("schema-only.sqlite");
    let schema_only = open(&schema_only_path).await;
    let schema_only_db = db(&schema_only);
    let schema_only_summary = transfer::transfer(
        &source,
        &schema_only,
        &transfer::TransferRequest {
            source_database: source_db,
            source_schema: "main".to_string(),
            target_database: schema_only_db.clone(),
            target_schema: "main".to_string(),
            tables: Vec::new(),
            create_tables: true,
            drop_existing: false,
            truncate: false,
            include_data: false,
            batch_size: None,
            masking_rules: Vec::new(),
            views: Vec::new(),
            functions: Vec::new(),
            procedures: Vec::new(),
            triggers: Vec::new(),
            options: Default::default(),
        },
        &mut *sink,
    )
    .await
    .expect("structure only transfer");
    assert_eq!(schema_only_summary.tables, 3);
    assert_eq!(schema_only_summary.rows, 0);
    assert_eq!(
        schema_only
            .count_table(&schema_only_db, "main", "customers", None, None)
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn structure_sync_creates_alters_and_drops() {
    let dir = unique_dir("structure");
    let source_path = dir.join("source.sqlite");
    let target_path = dir.join("target.sqlite");
    let source = open(&source_path).await;
    let target = open(&target_path).await;
    let source_db = db(&source);
    let target_db = db(&target);

    source
        .execute_script(
            &source_db,
            "CREATE TABLE customers (
               id INTEGER PRIMARY KEY,
               name TEXT NOT NULL,
               email TEXT,
               phone TEXT,
               nickname TEXT NOT NULL
             );
             CREATE INDEX idx_customers_name ON customers(name);
             CREATE TABLE orders (id INTEGER PRIMARY KEY, total REAL NOT NULL);
             CREATE TABLE shipments (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL);
             CREATE INDEX idx_shipments_customer ON shipments(customer_id);",
            1_000,
        )
        .await
        .expect("seed source");

    target
        .execute_script(
            &target_db,
            "CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT);
             CREATE TABLE legacy (id INTEGER PRIMARY KEY, note TEXT);
             INSERT INTO legacy (id, note) VALUES (1, 'old');",
            1_000,
        )
        .await
        .expect("seed target");

    let request = sync::StructureSyncRequest {
        source_database: source_db.clone(),
        source_schema: "main".to_string(),
        target_database: target_db.clone(),
        target_schema: "main".to_string(),
        tables: Vec::new(),
        drop_extra_columns: false,
        drop_extra_tables: true,
        options: Default::default(),
    };

    let plan = sync::structure_plan(&source, &target, &request)
        .await
        .expect("structure plan");
    assert_eq!(plan.tables_altered, 1, "customers needs a new column");
    assert_eq!(
        plan.tables_created, 2,
        "orders and shipments are missing on target"
    );
    assert_eq!(plan.tables_dropped, 1, "legacy is not in the source");
    assert!(!plan.statements.is_empty());

    let mut sink = sink();
    sync::apply_structure(&target, &request, &plan, &mut *sink)
        .await
        .expect("apply structure plan");

    let target_customers = target
        .table_schema(&target_db, "main", "customers")
        .await
        .expect("target customers");
    let target_columns = target_customers
        .columns
        .iter()
        .map(|column| column.name.clone())
        .collect::<Vec<_>>();
    assert_eq!(
        target_columns,
        vec!["id", "name", "email", "phone", "nickname"]
    );
    let nickname = target_customers
        .columns
        .iter()
        .find(|column| column.name == "nickname")
        .expect("nickname column");
    assert!(
        nickname.nullable,
        "a NOT NULL column without default must be relaxed for existing rows"
    );
    assert!(
        plan.warnings
            .iter()
            .any(|warning| warning.contains("added as nullable")),
        "missing relaxing warning: {:?}",
        plan.warnings
    );
    assert!(target_customers
        .indexes
        .iter()
        .any(|index| index.name == "idx_customers_name"));
    assert_eq!(
        table_names(&target).await,
        vec!["customers", "orders", "shipments"]
    );
    let shipments = target
        .table_schema(&target_db, "main", "shipments")
        .await
        .expect("shipments schema");
    assert!(
        shipments
            .indexes
            .iter()
            .any(|index| index.name == "idx_shipments_customer"),
        "the index of a newly created table must survive the sync: {:?}",
        shipments.indexes
    );

    // A second plan is empty: the schemas now match.
    let again = sync::structure_plan(&source, &target, &request)
        .await
        .expect("idempotent plan");
    assert_eq!(again.statements, Vec::<String>::new());

    // Extra target columns are dropped on demand.
    target
        .execute_statement(&target_db, "ALTER TABLE customers ADD COLUMN obsolete TEXT")
        .await
        .expect("add extra column");
    let drop_request = sync::StructureSyncRequest {
        drop_extra_columns: true,
        ..request.clone()
    };
    let drop_plan = sync::structure_plan(&source, &target, &drop_request)
        .await
        .expect("drop column plan");
    // SQLite has no portable DROP COLUMN across the versions NaviCow targets,
    // so the plan must explain the limitation instead of emitting broken DDL.
    assert!(
        drop_plan.statements.is_empty(),
        "no DDL expected, got {:?}",
        drop_plan.statements
    );
    assert!(
        drop_plan
            .warnings
            .iter()
            .any(|warning| warning.contains("cannot drop column")),
        "missing warning: {:?}",
        drop_plan.warnings
    );
    sync::apply_structure(&target, &drop_request, &drop_plan, &mut *sink)
        .await
        .expect("apply empty drop plan");
    let after_drop = target
        .table_schema(&target_db, "main", "customers")
        .await
        .expect("schema after drop");
    assert!(after_drop
        .columns
        .iter()
        .any(|column| column.name == "obsolete"));

    // Table subset must not touch unrelated tables.
    let subset_plan = sync::structure_plan(
        &source,
        &target,
        &sync::StructureSyncRequest {
            tables: vec!["orders".to_string()],
            drop_extra_tables: true,
            ..request
        },
    )
    .await
    .expect("subset plan");
    assert_eq!(subset_plan.statements, Vec::<String>::new());
    assert!(subset_plan
        .warnings
        .iter()
        .any(|warning| warning.contains("drop extra tables")));
}

#[tokio::test]
async fn data_sync_inserts_updates_and_deletes() {
    let dir = unique_dir("data");
    let source_path = dir.join("source.sqlite");
    let target_path = dir.join("target.sqlite");
    let source = open(&source_path).await;
    let target = open(&target_path).await;
    let source_db = db(&source);
    let target_db = db(&target);

    let schema = "CREATE TABLE customers (
                    id INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    balance REAL NOT NULL
                  );";
    source
        .execute_script(
            &source_db,
            &format!(
                "{schema}
                 INSERT INTO customers (id, name, balance) VALUES
                   (1, 'Ada', 10), (2, 'Grace X', 20), (3, 'Linus', 30), (5, 'New', 50);"
            ),
            1_000,
        )
        .await
        .expect("seed source");
    target
        .execute_script(
            &target_db,
            &format!(
                "{schema}
                 INSERT INTO customers (id, name, balance) VALUES
                   (1, 'Ada', 10), (2, 'Grace', 20), (3, 'Linus', 30), (99, 'Ghost', 99);"
            ),
            1_000,
        )
        .await
        .expect("seed target");

    let request = sync::DataSyncRequest {
        source_database: source_db.clone(),
        source_schema: "main".to_string(),
        target_database: target_db.clone(),
        target_schema: "main".to_string(),
        tables: Vec::new(),
        insert_missing: true,
        update_different: true,
        delete_extra: true,
        preview_limit: None,
        filter: None,
    };

    let plan = sync::data_plan(&source, &target, &request)
        .await
        .expect("data plan");
    assert_eq!(plan.tables, 1);
    assert_eq!(plan.inserts, 1, "id 5 is missing on the target");
    assert_eq!(plan.updates, 1, "id 2 has a different name");
    assert_eq!(plan.deletes, 1, "id 99 is not in the source");
    assert_eq!(plan.statements.len(), 3);
    assert!(!plan.truncated);

    let mut sink = sink();
    let summary = sync::apply_data_sync(&source, &target, &request, &mut *sink)
        .await
        .expect("apply data sync");
    assert_eq!(summary.inserts, 1);
    assert_eq!(summary.updates, 1);
    assert_eq!(summary.deletes, 1);

    let source_rows = table_rows(&source, "customers").await;
    let target_rows = table_rows(&target, "customers").await;
    let plain = |rows: &[Vec<Cell>]| -> Vec<Vec<String>> {
        rows.iter()
            .map(|row| row.iter().map(|cell| cell.text.clone()).collect())
            .collect()
    };
    assert_eq!(plain(&target_rows), plain(&source_rows));
    assert_eq!(target_rows.len(), 4);

    // Nothing to do when every option is disabled.
    let quiet = sync::data_plan(
        &source,
        &target,
        &sync::DataSyncRequest {
            insert_missing: false,
            update_different: false,
            delete_extra: false,
            ..request.clone()
        },
    )
    .await
    .expect("quiet plan");
    assert_eq!((quiet.inserts, quiet.updates, quiet.deletes), (0, 0, 0));
    assert!(quiet.statements.is_empty());

    // A table without a primary key is skipped with a warning.
    source
        .execute_script(
            &source_db,
            "CREATE TABLE audit_log (message TEXT); INSERT INTO audit_log VALUES ('boot');",
            10,
        )
        .await
        .expect("create audit table");
    let no_pk_plan = sync::data_plan(
        &source,
        &target,
        &sync::DataSyncRequest {
            tables: vec!["audit_log".to_string()],
            ..request
        },
    )
    .await
    .expect("no pk plan");
    assert_eq!(no_pk_plan.inserts, 0);
    assert!(no_pk_plan
        .warnings
        .iter()
        .any(|warning| warning.contains("no primary key")));
}

#[tokio::test]
async fn demo_fixtures_are_ready_for_structure_and_data_sync() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../testdata");
    let demo = fixtures.join("demo.sqlite");
    let legacy = fixtures.join("legacy.sqlite");
    assert!(demo.exists(), "run testdata/make_demo.py first");
    assert!(legacy.exists(), "run testdata/make_demo.py first");

    // Work on copies so the committed fixtures stay untouched.
    let dir = unique_dir("demo");
    let source_path = dir.join("demo.sqlite");
    let target_path = dir.join("legacy.sqlite");
    std::fs::copy(&demo, &source_path).expect("copy demo");
    std::fs::copy(&legacy, &target_path).expect("copy legacy");

    let source = open(&source_path).await;
    let target = open(&target_path).await;
    let source_db = db(&source);
    let target_db = db(&target);
    let mut sink = sink();

    let structure_request = sync::StructureSyncRequest {
        source_database: source_db.clone(),
        source_schema: "main".to_string(),
        target_database: target_db.clone(),
        target_schema: "main".to_string(),
        tables: Vec::new(),
        drop_extra_columns: false,
        drop_extra_tables: true,
        options: Default::default(),
    };
    let plan = sync::structure_plan(&source, &target, &structure_request)
        .await
        .expect("demo structure plan");
    assert_eq!(
        plan.tables_created, 2,
        "orders and audit_log are missing in legacy.sqlite"
    );
    assert_eq!(plan.tables_dropped, 1, "legacy_notes should be dropped");
    sync::apply_structure(&target, &structure_request, &plan, &mut *sink)
        .await
        .expect("apply demo structure plan");

    let customers = target
        .table_schema(&target_db, "main", "customers")
        .await
        .expect("demo customers");
    assert!(customers
        .columns
        .iter()
        .any(|column| column.name == "phone"));
    assert_eq!(
        table_names(&target).await,
        vec!["audit_log", "customers", "orders"]
    );

    let data_request = sync::DataSyncRequest {
        source_database: source_db,
        source_schema: "main".to_string(),
        target_database: target_db,
        target_schema: "main".to_string(),
        tables: vec!["customers".to_string()],
        insert_missing: true,
        update_different: true,
        delete_extra: true,
        preview_limit: None,
        filter: None,
    };
    let data_plan = sync::data_plan(&source, &target, &data_request)
        .await
        .expect("demo data plan");
    assert_eq!(data_plan.inserts, 5, "five customers exist only in demo");
    assert_eq!(
        data_plan.updates, 18,
        "every copied customer with a phone value is filled in, plus the drifted row"
    );
    assert_eq!(data_plan.deletes, 1, "the ghost customer must go");

    let summary = sync::apply_data_sync(&source, &target, &data_request, &mut *sink)
        .await
        .expect("apply demo data sync");
    assert_eq!(
        (summary.inserts, summary.updates, summary.deletes),
        (5, 18, 1)
    );

    let columns = [
        "id",
        "name",
        "email",
        "phone",
        "balance",
        "active",
        "created_at",
    ];
    let source_rows = aligned_rows(&source, "customers", &columns).await;
    let target_rows = aligned_rows(&target, "customers", &columns).await;
    assert_eq!(source_rows.len(), 30);
    assert_eq!(target_rows, source_rows);
}

#[tokio::test]
async fn data_sync_matches_columns_by_name_not_position() {
    let dir = unique_dir("column-order");
    let source = open(&dir.join("source.sqlite")).await;
    let target = open(&dir.join("target.sqlite")).await;
    let source_db = db(&source);
    let target_db = db(&target);

    source
        .execute_script(
            &source_db,
            "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, price REAL);
             INSERT INTO items (id, name, price) VALUES (1, 'widget', 1.5), (2, 'gadget', 2.0);",
            100,
        )
        .await
        .expect("seed source");
    // Same rows, but an extra column sits in the middle of the target table.
    target
        .execute_script(
            &target_db,
            "CREATE TABLE items (
               id INTEGER PRIMARY KEY,
               internal_note TEXT,
               name TEXT,
               price REAL
             );
             INSERT INTO items (id, internal_note, name, price) VALUES
               (1, 'keep me', 'widget', 1.5), (2, 'keep me too', 'gadget', 2.0);",
            100,
        )
        .await
        .expect("seed target");

    let request = sync::DataSyncRequest {
        source_database: source_db.clone(),
        source_schema: "main".to_string(),
        target_database: target_db.clone(),
        target_schema: "main".to_string(),
        tables: Vec::new(),
        insert_missing: true,
        update_different: true,
        delete_extra: false,
        preview_limit: None,
        filter: None,
    };
    let plan = sync::data_plan(&source, &target, &request)
        .await
        .expect("plan with different column order");
    assert_eq!(
        (plan.inserts, plan.updates, plan.deletes),
        (0, 0, 0),
        "identical rows must not be flagged just because columns are ordered differently"
    );

    // A real change is still detected and applied to the right column.
    source
        .execute_statement(&source_db, "UPDATE items SET price = 9.75 WHERE id = 2")
        .await
        .expect("change source");
    let changed = sync::data_plan(&source, &target, &request)
        .await
        .expect("plan after change");
    assert_eq!(changed.updates, 1);
    let mut sink = sink();
    sync::apply_data_sync(&source, &target, &request, &mut *sink)
        .await
        .expect("apply data sync");
    let rows = aligned_rows(&target, "items", &["id", "internal_note", "name", "price"]).await;
    assert_eq!(rows[1], vec!["2", "keep me too", "gadget", "9.75"]);
}

#[tokio::test]
async fn conditional_data_sync_applies_where_filter() {
    let dir = unique_dir("conditional-sync");
    let source = open(&dir.join("source.sqlite")).await;
    let target = open(&dir.join("target.sqlite")).await;
    let source_db = db(&source);
    let target_db = db(&target);

    source
        .execute_script(
            &source_db,
            "CREATE TABLE items (
                id INTEGER PRIMARY KEY,
                name TEXT,
                price REAL,
                status TEXT
             );
             INSERT INTO items (id, name, price, status) VALUES
               (1, 'widget', 1.5, 'completed'),
               (2, 'gadget', 2.0, 'pending'),
               (3, 'doohickey', 3.0, 'completed');",
            100,
        )
        .await
        .expect("seed source");
    target
        .execute_script(
            &target_db,
            "CREATE TABLE items (
                id INTEGER PRIMARY KEY,
                name TEXT,
                price REAL,
                status TEXT
             );
             INSERT INTO items (id, name, price, status) VALUES
               (1, 'widget', 1.5, 'completed'),
               (2, 'gadget', 2.0, 'pending');",
            100,
        )
        .await
        .expect("seed target");

    // Without filter: id 3 should be inserted.
    let no_filter = sync::DataSyncRequest {
        source_database: source_db.clone(),
        source_schema: "main".to_string(),
        target_database: target_db.clone(),
        target_schema: "main".to_string(),
        tables: Vec::new(),
        insert_missing: true,
        update_different: true,
        delete_extra: false,
        filter: None,
        preview_limit: None,
    };
    let plan_all = sync::data_plan(&source, &target, &no_filter)
        .await
        .expect("data plan without filter");
    assert_eq!(
        plan_all.inserts, 1,
        "id 3 missing on target should be inserted"
    );

    // With filter status = 'completed': only completed rows are compared.
    // id 1 already matches, id 3 is completed but missing on target -> 1 insert.
    // id 2 is pending -> excluded by filter.
    let with_filter = sync::DataSyncRequest {
        source_database: source_db.clone(),
        source_schema: "main".to_string(),
        target_database: target_db.clone(),
        target_schema: "main".to_string(),
        tables: Vec::new(),
        insert_missing: true,
        update_different: true,
        delete_extra: false,
        filter: Some("status = 'completed'".to_string()),
        preview_limit: None,
    };
    let plan_filtered = sync::data_plan(&source, &target, &with_filter)
        .await
        .expect("data plan with filter");
    assert_eq!(
        plan_filtered.inserts, 1,
        "only completed rows should be considered for insert"
    );
    assert_eq!(plan_filtered.updates, 0);
    assert_eq!(plan_filtered.deletes, 0);

    // Apply the filtered plan.
    let mut sink = sink();
    let summary = sync::apply_data_sync(&source, &target, &with_filter, &mut *sink)
        .await
        .expect("apply filtered data sync");
    assert_eq!(summary.inserts, 1);

    // Verify target now has the completed row inserted.
    let target_rows = aligned_rows(&target, "items", &["id", "name", "price", "status"]).await;
    assert_eq!(target_rows.len(), 3);
    assert!(target_rows.iter().any(|r| r
        == &vec![
            "3".to_string(),
            "doohickey".to_string(),
            "3".to_string(),
            "completed".to_string()
        ]));

    // Pending row on source should NOT have been inserted (excluded by filter).
    assert!(!target_rows.iter().any(|r| r[0] == "4"), "no extra rows");
    assert!(target_rows.iter().all(|r| r[3] != "pending" || r[0] == "2"));

    // Destructive warning when delete_extra is combined with a filter.
    let destructive = sync::DataSyncRequest {
        source_database: source_db,
        source_schema: "main".to_string(),
        target_database: target_db,
        target_schema: "main".to_string(),
        tables: Vec::new(),
        insert_missing: false,
        update_different: false,
        delete_extra: true,
        filter: Some("status = 'pending'".to_string()),
        preview_limit: None,
    };
    let plan_destructive = sync::data_plan(&source, &target, &destructive)
        .await
        .expect("destructive plan");
    assert!(
        plan_destructive
            .warnings
            .iter()
            .any(|w| w.contains("delete_extra with a WHERE filter")),
        "missing destructive warning: {:?}",
        plan_destructive.warnings
    );
}
