//! SQL text helpers: identifiers, literals and statement splitting.

use crate::model::{Cell, CellKind, Driver};

/// Quote a single identifier.
pub fn quote_ident(driver: Driver, name: &str) -> String {
    match driver {
        Driver::Mysql => format!("`{}`", name.replace('`', "``")),
        Driver::Postgres | Driver::Sqlite => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}

/// Quote a schema/table pair. An empty schema means "no qualifier".
pub fn quote_qualified(driver: Driver, schema: &str, table: &str) -> String {
    if schema.is_empty() {
        quote_ident(driver, table)
    } else {
        format!(
            "{}.{}",
            quote_ident(driver, schema),
            quote_ident(driver, table)
        )
    }
}

/// Quote a plain Rust string as a SQL string literal.
pub fn quote_string(driver: Driver, value: &str) -> String {
    match driver {
        Driver::Mysql => {
            let escaped = value
                .replace('\\', "\\\\")
                .replace('\0', "\\0")
                .replace('\'', "''");
            format!("'{escaped}'")
        }
        Driver::Postgres | Driver::Sqlite => format!("'{}'", value.replace('\'', "''")),
    }
}

pub fn quote_bytes(driver: Driver, bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        hex.push_str(&format!("{b:02x}"));
    }
    match driver {
        Driver::Mysql | Driver::Sqlite => format!("X'{hex}'"),
        Driver::Postgres => format!("'\\x{hex}'::bytea"),
    }
}

/// Render a result cell as a SQL literal for the target engine.
pub fn quote_cell(driver: Driver, cell: &Cell) -> String {
    match cell.kind {
        CellKind::Null => "NULL".to_string(),
        CellKind::Bool => {
            if cell.text.eq_ignore_ascii_case("true") || cell.text == "1" {
                "TRUE".to_string()
            } else {
                "FALSE".to_string()
            }
        }
        CellKind::Int => {
            let t = cell.text.trim();
            if t.parse::<i128>().is_ok() || t.parse::<u128>().is_ok() {
                t.to_string()
            } else {
                quote_string(driver, t)
            }
        }
        CellKind::Float => {
            let t = cell.text.trim();
            match t.parse::<f64>() {
                Ok(v) if v.is_finite() => t.to_string(),
                _ => "NULL".to_string(),
            }
        }
        CellKind::Bytes => {
            // The wire format for binary cells is hex with an optional 0x prefix.
            let hex = cell
                .text
                .strip_prefix("0x")
                .unwrap_or(&cell.text)
                .to_string();
            let bytes = hex_to_bytes(&hex);
            quote_bytes(driver, &bytes)
        }
        CellKind::Text | CellKind::Temporal | CellKind::Json => quote_string(driver, &cell.text),
    }
}

pub fn hex_to_bytes(hex: &str) -> Vec<u8> {
    let hex = hex.strip_prefix("0x").unwrap_or(hex);
    let clean: Vec<u8> = hex.bytes().filter(|b| b.is_ascii_hexdigit()).collect();
    clean
        .chunks(2)
        .map(|pair| {
            let hi = (pair[0] as char).to_digit(16).unwrap_or(0) as u8;
            let lo = if pair.len() > 1 {
                (pair[1] as char).to_digit(16).unwrap_or(0) as u8
            } else {
                0
            };
            (hi << 4) | lo
        })
        .collect()
}

pub fn to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2 + 2);
    out.push_str("0x");
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Split a SQL script into executable statements.
///
/// Understands single/double quoted strings, backticks, `--` and `#` line
/// comments, nested block comments, MySQL/MariaDB conditional comments
/// (`/*!...*/`, `/*M!...*/`), MariaDB sandbox directives (`/*!999999\- ... */`),
/// PostgreSQL dollar quoting, and MySQL/phpMyAdmin `DELIMITER` directives.
pub fn split_statements(sql: &str) -> Vec<String> {
    let sql = sql.strip_prefix('\u{FEFF}').unwrap_or(sql);
    let chars: Vec<char> = sql.chars().collect();
    let mut out = Vec::new();
    let mut current = String::new();
    let mut meaningful = false;
    let mut i = 0usize;
    let mut delimiter: Vec<char> = vec![';'];

    #[derive(PartialEq)]
    enum State {
        Normal,
        Single,
        Double,
        Backtick,
        LineComment,
        BlockComment,
        Dollar(String),
    }

    let mut state = State::Normal;
    let mut block_depth = 0usize;
    let mut skip_block_comment = false;

    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();

        match state {
            State::Normal => {
                if !meaningful && starts_with_delimiter_directive(&chars, i) {
                    // Consume `DELIMITER <token>` up to newline.
                    let mut j = i + "DELIMITER".len();
                    while j < chars.len() && (chars[j] == ' ' || chars[j] == '\t') {
                        j += 1;
                    }
                    let token_start = j;
                    while j < chars.len() && chars[j] != '\n' && chars[j] != '\r' {
                        j += 1;
                    }
                    let token: String = chars[token_start..j].iter().collect();
                    let trimmed = token.trim();
                    if !trimmed.is_empty() {
                        delimiter = trimmed.chars().collect();
                    }
                    current.clear();
                    i = j;
                    continue;
                }

                if !delimiter.is_empty() && starts_with_chars(&chars, i, &delimiter) {
                    let stmt = current.trim().to_string();
                    if meaningful && !stmt.is_empty() {
                        out.push(stmt);
                    }
                    current.clear();
                    meaningful = false;
                    i += delimiter.len();
                    continue;
                }

                if c == '\'' {
                    state = State::Single;
                    current.push(c);
                    meaningful = true;
                } else if c == '"' {
                    state = State::Double;
                    current.push(c);
                    meaningful = true;
                } else if c == '`' {
                    state = State::Backtick;
                    current.push(c);
                    meaningful = true;
                } else if c == '-' && next == Some('-') {
                    state = State::LineComment;
                    current.push(c);
                    current.push('-');
                    i += 1;
                } else if c == '#' {
                    state = State::LineComment;
                    current.push(c);
                } else if c == '/' && next == Some('*') {
                    state = State::BlockComment;
                    block_depth = 1;
                    if is_mariadb_sandbox_comment(&chars, i) {
                        skip_block_comment = true;
                    } else {
                        skip_block_comment = false;
                        if is_mysql_conditional_comment(&chars, i) {
                            meaningful = true;
                        }
                        current.push(c);
                        current.push('*');
                    }
                    i += 1;
                } else if c == '$' {
                    if let Some((tag, consumed)) = dollar_tag(&chars, i) {
                        state = State::Dollar(tag.clone());
                        current.push_str(&tag);
                        meaningful = true;
                        i += consumed - 1;
                    } else {
                        current.push(c);
                        meaningful = true;
                    }
                } else {
                    if !c.is_whitespace() {
                        meaningful = true;
                    }
                    current.push(c);
                }
            }
            State::Single => {
                current.push(c);
                if c == '\\' {
                    if let Some(n) = next {
                        current.push(n);
                        i += 1;
                    }
                } else if c == '\'' {
                    if next == Some('\'') {
                        current.push('\'');
                        i += 1;
                    } else {
                        state = State::Normal;
                    }
                }
            }
            State::Double => {
                current.push(c);
                if c == '"' {
                    if next == Some('"') {
                        current.push('"');
                        i += 1;
                    } else {
                        state = State::Normal;
                    }
                }
            }
            State::Backtick => {
                current.push(c);
                if c == '`' {
                    if next == Some('`') {
                        current.push('`');
                        i += 1;
                    } else {
                        state = State::Normal;
                    }
                }
            }
            State::LineComment => {
                current.push(c);
                if c == '\n' {
                    state = State::Normal;
                }
            }
            State::BlockComment => {
                if !skip_block_comment {
                    current.push(c);
                }
                if c == '/' && next == Some('*') {
                    block_depth += 1;
                    if !skip_block_comment {
                        current.push('*');
                    }
                    i += 1;
                } else if c == '*' && next == Some('/') {
                    block_depth -= 1;
                    if !skip_block_comment {
                        current.push('/');
                    }
                    i += 1;
                    if block_depth == 0 {
                        state = State::Normal;
                        skip_block_comment = false;
                    }
                }
            }
            State::Dollar(ref tag) => {
                if c == '$' {
                    let rest: String = chars[i..].iter().collect();
                    if rest.starts_with(tag) {
                        for ch in tag.chars() {
                            current.push(ch);
                        }
                        i += tag.chars().count() - 1;
                        state = State::Normal;
                    } else {
                        current.push(c);
                    }
                } else {
                    current.push(c);
                }
            }
        }
        i += 1;
    }

    let stmt = current.trim().to_string();
    if meaningful && !stmt.is_empty() {
        out.push(stmt);
    }
    out
}

fn starts_with_chars(chars: &[char], idx: usize, pat: &[char]) -> bool {
    chars.len().saturating_sub(idx) >= pat.len() && chars[idx..idx + pat.len()] == *pat
}

fn starts_with_delimiter_directive(chars: &[char], idx: usize) -> bool {
    const KW: [char; 9] = ['D', 'E', 'L', 'I', 'M', 'I', 'T', 'E', 'R'];
    if chars.len().saturating_sub(idx) < KW.len() + 1 {
        return false;
    }
    for (k, expected) in KW.iter().enumerate() {
        if chars[idx + k].to_ascii_uppercase() != *expected {
            return false;
        }
    }
    let after = chars[idx + KW.len()];
    after == ' ' || after == '\t'
}

fn is_mariadb_sandbox_comment(chars: &[char], idx: usize) -> bool {
    // Matches `/*!999999\-` emitted by newer mariadb-dump / mysqldump.
    let prefix: String = chars.iter().skip(idx).take(11).collect();
    prefix.starts_with("/*!999999\\-")
}

fn is_mysql_conditional_comment(chars: &[char], idx: usize) -> bool {
    if chars.get(idx..idx + 3) == Some(&['/', '*', '!']) {
        return chars
            .get(idx + 3)
            .map(|c| c.is_ascii_digit())
            .unwrap_or(false);
    }
    if chars.get(idx..idx + 4) == Some(&['/', '*', 'M', '!']) {
        return chars
            .get(idx + 4)
            .map(|c| c.is_ascii_digit())
            .unwrap_or(false);
    }
    false
}

#[derive(Debug, Clone, Copy)]
pub struct SqlCompatOptions {
    pub enabled: bool,
}

/// Apply `replacer` only to segments outside single-quoted string literals so
/// user row data inside `INSERT INTO ... VALUES (...)` is never altered.
fn replace_outside_single_quotes(sql: &str, mut replacer: impl FnMut(&str) -> String) -> String {
    let mut out = String::with_capacity(sql.len());
    let chars: Vec<char> = sql.chars().collect();
    let mut i = 0usize;
    let mut seg_start = 0usize;

    while i < chars.len() {
        if chars[i] == '\'' {
            let outside: String = chars[seg_start..i].iter().collect();
            out.push_str(&replacer(&outside));

            let lit_start = i;
            i += 1;
            while i < chars.len() {
                if chars[i] == '\\' {
                    i += 2;
                    continue;
                }
                if chars[i] == '\'' {
                    if chars.get(i + 1) == Some(&'\'') {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            let lit: String = chars[lit_start..i.min(chars.len())].iter().collect();
            out.push_str(&lit);
            seg_start = i;
            continue;
        }
        i += 1;
    }

    if seg_start < chars.len() {
        let tail: String = chars[seg_start..].iter().collect();
        out.push_str(&replacer(&tail));
    }
    out
}

fn replace_ascii_case_insensitive(input: &str, needle: &str, replacement: &str) -> (String, bool) {
    let lower_in = input.to_ascii_lowercase();
    let lower_needle = needle.to_ascii_lowercase();
    if !lower_in.contains(&lower_needle) {
        return (input.to_string(), false);
    }
    let mut out = String::with_capacity(input.len());
    let mut pos = 0usize;
    while let Some(found) = lower_in[pos..].find(&lower_needle) {
        let abs = pos + found;
        out.push_str(&input[pos..abs]);
        out.push_str(replacement);
        pos = abs + needle.len();
    }
    out.push_str(&input[pos..]);
    (out, true)
}

fn strip_definer_clause(outside: &str) -> (String, bool) {
    let upper = outside.to_ascii_uppercase();
    let Some(idx) = upper.find("DEFINER") else {
        return (outside.to_string(), false);
    };
    // Ensure word boundary before DEFINER.
    if idx > 0 && (outside.as_bytes()[idx - 1].is_ascii_alphanumeric() || outside.as_bytes()[idx - 1] == b'_') {
        return (outside.to_string(), false);
    }
    let after = &outside[idx + "DEFINER".len()..];
    let trimmed = after.trim_start();
    if !trimmed.starts_with('=') {
        return (outside.to_string(), false);
    }
    let mut rest = trimmed[1..].trim_start();
    // Consume `user`@`host` or 'user'@'host' or CURRENT_USER[()]
    if rest.to_ascii_uppercase().starts_with("CURRENT_USER") {
        rest = &rest["CURRENT_USER".len()..];
        if rest.starts_with("()") {
            rest = &rest[2..];
        }
    } else {
        // Consume user token (quoted or bare)
        rest = consume_mysql_account_part(rest);
        if rest.trim_start().starts_with('@') {
            rest = rest.trim_start()[1..].trim_start();
            rest = consume_mysql_account_part(rest);
        }
    }
    let mut cleaned = format!("{}{}", &outside[..idx], rest.trim_start());
    // Also strip SQL SECURITY DEFINER if it immediately follows, since the
    // original definer was removed.
    let (without_sec, _) = replace_ascii_case_insensitive(&cleaned, "SQL SECURITY DEFINER ", "");
    cleaned = without_sec;
    (cleaned, true)
}

fn consume_mysql_account_part(s: &str) -> &str {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return s;
    }
    let quote = bytes[0];
    if quote == b'`' || quote == b'\'' || quote == b'"' {
        let mut i = 1usize;
        while i < bytes.len() {
            if bytes[i] == quote {
                return &s[i + 1..];
            }
            i += 1;
        }
        return "";
    }
    let mut i = 0usize;
    while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'@' {
        i += 1;
    }
    &s[i..]
}

fn sanitize_sql_mode_statement(stmt: &str) -> Option<String> {
    let upper = stmt.trim_start().to_ascii_uppercase();
    if !(upper.starts_with("SET SQL_MODE")
        || upper.starts_with("SET @@SQL_MODE")
        || upper.starts_with("SET SESSION SQL_MODE"))
    {
        return None;
    }
    if !upper.contains("NO_AUTO_CREATE_USER") {
        return None;
    }
    let (s1, _) = replace_ascii_case_insensitive(stmt, ",NO_AUTO_CREATE_USER", "");
    let (s2, _) = replace_ascii_case_insensitive(&s1, "NO_AUTO_CREATE_USER,", "");
    let (s3, _) = replace_ascii_case_insensitive(&s2, "NO_AUTO_CREATE_USER", "");
    Some(s3)
}

/// Normalize a single SQL statement for cross-version MySQL / MariaDB /
/// phpMyAdmin compatibility (or skip MySQL-only session directives when
/// importing into PostgreSQL/SQLite).
pub fn normalize_sql_statement(
    stmt: &str,
    driver: Driver,
    opts: SqlCompatOptions,
) -> (Option<String>, Vec<String>) {
    let trimmed = stmt.trim();
    if trimmed.is_empty() {
        return (None, Vec::new());
    }
    if !opts.enabled {
        return (Some(trimmed.to_string()), Vec::new());
    }

    let mut warnings = Vec::new();

    if driver != Driver::Mysql {
        let upper = trimmed.to_ascii_uppercase();
        let is_mysql_directive = trimmed.starts_with("/*!")
            || trimmed.starts_with("/*M!")
            || upper.starts_with("LOCK TABLES ")
            || upper == "UNLOCK TABLES"
            || upper.starts_with("SET @OLD_")
            || upper.starts_with("SET SQL_MODE")
            || upper.starts_with("SET TIME_ZONE")
            || upper.starts_with("SET NAMES ")
            || upper.starts_with("SET FOREIGN_KEY_CHECKS");
        if is_mysql_directive {
            warnings.push("Skipped MySQL/phpMyAdmin-specific directive on non-MySQL target.".to_string());
            return (None, warnings);
        }
    }

    let mut current = trimmed.to_string();

    if let Some(sanitized) = sanitize_sql_mode_statement(&current) {
        current = sanitized;
        warnings.push("Removed deprecated NO_AUTO_CREATE_USER from SET SQL_MODE.".to_string());
    }

    let mut normalized_collation = false;
    let mut normalized_charset = false;
    let mut stripped_definer = false;
    let mut stripped_aria = false;

    current = replace_outside_single_quotes(&current, |outside| {
        let mut seg = outside.to_string();
        for col in [
            "utf8mb4_0900_ai_ci",
            "utf8mb4_0900_as_cs",
            "utf8mb4_0900_as_ci",
            "utf8mb4_0900_bin",
            "utf8mb4_uca1400_ai_ci",
            "utf8mb4_uca1400_as_cs",
            "utf8mb4_uca1400_as_ci",
        ] {
            let (next, changed) = replace_ascii_case_insensitive(&seg, col, "utf8mb4_unicode_ci");
            if changed {
                normalized_collation = true;
                seg = next;
            }
        }
        for (old, new) in [
            ("utf8mb3_general_ci", "utf8_general_ci"),
            ("utf8mb3_unicode_ci", "utf8_unicode_ci"),
            ("CHARSET=utf8mb3", "CHARSET=utf8"),
            ("CHARACTER SET utf8mb3", "CHARACTER SET utf8"),
        ] {
            let (next, changed) = replace_ascii_case_insensitive(&seg, old, new);
            if changed {
                normalized_charset = true;
                seg = next;
            }
        }

        let (no_definer, def_changed) = strip_definer_clause(&seg);
        if def_changed {
            stripped_definer = true;
            seg = no_definer;
        }

        for aria_opt in [
            " PAGE_CHECKSUM=1",
            " PAGE_CHECKSUM=0",
            " TRANSACTIONAL=1",
            " TRANSACTIONAL=0",
        ] {
            let (next, changed) = replace_ascii_case_insensitive(&seg, aria_opt, "");
            if changed {
                stripped_aria = true;
                seg = next;
            }
        }
        seg
    });

    if normalized_collation {
        warnings.push("Normalized MySQL 8.0/MariaDB 11 collations to utf8mb4_unicode_ci.".to_string());
    }
    if normalized_charset {
        warnings.push("Normalized utf8mb3 charset/collation to utf8.".to_string());
    }
    if stripped_definer {
        warnings.push("Stripped DEFINER clause from CREATE statement.".to_string());
    }
    if stripped_aria {
        warnings.push("Stripped MariaDB Aria-specific table options (PAGE_CHECKSUM/TRANSACTIONAL).".to_string());
    }

    (Some(current), warnings)
}

/// Detect a PostgreSQL dollar quote tag at `start` and return (tag, length).
fn dollar_tag(chars: &[char], start: usize) -> Option<(String, usize)> {
    if chars.get(start) != Some(&'$') {
        return None;
    }
    let mut j = start + 1;
    while let Some(&c) = chars.get(j) {
        if c == '$' {
            let tag: String = chars[start..=j].iter().collect();
            return Some((tag, j - start + 1));
        }
        if !(c.is_ascii_alphanumeric() || c == '_') {
            return None;
        }
        j += 1;
    }
    None
}

/// True when a statement is a row-returning query.
pub fn is_query_statement(stmt: &str) -> bool {
    let first = stmt
        .trim_start_matches(|c: char| c.is_whitespace() || c == '(')
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    matches!(
        first.as_str(),
        "SELECT"
            | "WITH"
            | "SHOW"
            | "DESCRIBE"
            | "DESC"
            | "EXPLAIN"
            | "PRAGMA"
            | "VALUES"
            | "TABLE"
            | "CALL"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_basic_scripts() {
        let sql = "SELECT 1; SELECT ';'; -- hi\nSELECT 2";
        let parts = split_statements(sql);
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[1], "SELECT ';'");
    }

    #[test]
    fn ignores_comment_only_tail() {
        let parts = split_statements("SELECT 1;\n-- trailing comment\n");
        assert_eq!(parts, vec!["SELECT 1"]);
    }

    #[test]
    fn keeps_dollar_quotes_together() {
        let sql = "CREATE FUNCTION f() RETURNS void AS $$ BEGIN PERFORM 1; END; $$ LANGUAGE plpgsql; SELECT 1";
        let parts = split_statements(sql);
        assert_eq!(parts.len(), 2);
        assert!(parts[0].contains("PERFORM 1;"));
    }

    #[test]
    fn quotes_identifiers_by_driver() {
        assert_eq!(quote_ident(Driver::Mysql, "a`b"), "`a``b`");
        assert_eq!(quote_ident(Driver::Postgres, "a\"b"), "\"a\"\"b\"");
    }

    #[test]
    fn quotes_mysql_backslashes() {
        assert_eq!(quote_string(Driver::Mysql, "a\\b"), "'a\\\\b'");
        assert_eq!(quote_string(Driver::Postgres, "a\\b"), "'a\\b'");
    }

    #[test]
    fn hex_roundtrip() {
        let bytes = vec![0u8, 1, 15, 16, 255];
        let hex = to_hex(&bytes);
        assert_eq!(hex, "0x00010f10ff");
        assert_eq!(hex_to_bytes(&hex), bytes);
    }

    #[test]
    fn strips_utf8_bom_and_mariadb_sandbox() {
        let sql = "\u{FEFF}/*!999999\\- enable the sandbox mode */\nSELECT 1;";
        let parts = split_statements(sql);
        assert_eq!(parts, vec!["SELECT 1"]);
    }

    #[test]
    fn splits_mysql_delimiter_triggers_and_procedures() {
        let sql = "DELIMITER $$\nCREATE TRIGGER `t_ai` AFTER INSERT ON `users` FOR EACH ROW BEGIN\n  INSERT INTO `audit` VALUES (NEW.id);\nEND$$\nDELIMITER ;\nSELECT 42;";
        let parts = split_statements(sql);
        assert_eq!(parts.len(), 2);
        assert!(parts[0].contains("INSERT INTO `audit` VALUES (NEW.id);"));
        assert_eq!(parts[1], "SELECT 42");
    }

    #[test]
    fn preserves_mysql_versioned_comments() {
        let sql = "/*!40101 SET NAMES utf8mb4 */;\n/*M!100616 SELECT 2 */;";
        let parts = split_statements(sql);
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0], "/*!40101 SET NAMES utf8mb4 */");
    }

    #[test]
    fn normalizes_collations_without_touching_string_literals() {
        let sql = "CREATE TABLE `t` (`name` varchar(50) COLLATE utf8mb4_0900_ai_ci) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;";
        let (out, warnings) = normalize_sql_statement(
            sql,
            Driver::Mysql,
            SqlCompatOptions { enabled: true },
        );
        let out = out.unwrap();
        assert!(out.contains("utf8mb4_unicode_ci"));
        assert!(out.contains("CHARSET=utf8"));
        assert!(!warnings.is_empty());

        let insert = "INSERT INTO `t` VALUES ('utf8mb4_0900_ai_ci');";
        let (ins_out, ins_warn) = normalize_sql_statement(
            insert,
            Driver::Mysql,
            SqlCompatOptions { enabled: true },
        );
        assert_eq!(ins_out.unwrap(), insert);
        assert!(ins_warn.is_empty());
    }

    #[test]
    fn strips_definer_and_deprecated_sql_mode() {
        let view = "CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW `v` AS SELECT 1";
        let (out, warnings) = normalize_sql_statement(
            view,
            Driver::Mysql,
            SqlCompatOptions { enabled: true },
        );
        let out = out.unwrap();
        assert!(!out.contains("DEFINER"));
        assert!(!warnings.is_empty());

        let mode = "SET SQL_MODE = \"NO_AUTO_VALUE_ON_ZERO,NO_AUTO_CREATE_USER,STRICT_TRANS_TABLES\"";
        let (mode_out, mode_warn) = normalize_sql_statement(
            mode,
            Driver::Mysql,
            SqlCompatOptions { enabled: true },
        );
        let mode_out = mode_out.unwrap();
        assert!(!mode_out.contains("NO_AUTO_CREATE_USER"));
        assert!(mode_out.contains("STRICT_TRANS_TABLES"));
        assert!(!mode_warn.is_empty());
    }
}
