<p align="center">
  <img src="./assets/banner.png" alt="NaviCow — Every database, one steady hand." width="100%" />
</p>

# NaviCow

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Rust](https://img.shields.io/badge/Engine-Rust%20%28sqlx%20%2B%20russh%29-orange.svg)](./crates/navicore)
[![Tauri v2](https://img.shields.io/badge/Shell-Tauri%20v2%20%2B%20React%2019-24C8DB.svg)](./src-tauri)

**NaviCow** is a lightweight, open-source, cross-platform database studio (macOS, Linux, Windows) inspired by Navicat Premium. Built on a pure Rust database engine (`sqlx` + `russh`) and a Tauri v2 + React/TypeScript desktop shell, it delivers native database connectivity, SQL editing with Code Insight, visual ER modeling, import/export, transfer, and structure/data synchronization without heavy runtime bundles or external ODBC/JDBC drivers.

---

## Screenshots

### Workspace Launchpad — Dark Obsidian & Light Studio Themes
| Dark Obsidian Theme | Light Studio Theme |
|---|---|
| ![NaviCow Dark Obsidian Theme](./assets/screenshots/welcome-dark.png) | ![NaviCow Light Studio Theme](./assets/screenshots/welcome-light.png) |

### SSH Bastion Tunnel & `~/.ssh` Private Key Picker
![NaviCow SSH Tunnel Configuration](./assets/screenshots/connection-ssh.png)

---

## Key Features

- **Native Database Drivers (`sqlx`)**: Direct async Rust drivers for **PostgreSQL**, **MySQL / MariaDB**, and **SQLite** — no ODBC/JDBC drivers or external runtimes required.
- **Built-in SSH Tunnel (`russh`)**: `direct-tcpip` tunneling with password or private key authentication (optional passphrase), automatic `~/.ssh` key discovery (`list_ssh_keys`), and a file browser defaulting to `~/.ssh`.
- **Multi-Connection & Workspace Groups**: Simultaneous connections with per-database lazy connection pools, color-coded profiles, custom workspace groups, and OS keychain secret storage (`keyring`).
- **SQL Editor & Code Insight**:
  - Multi-statement script execution with per-statement result tabs and affected-row reporting.
  - Schema-aware syntax highlighting, autocomplete (`Ctrl + Space`), SQL formatter (`Shift + Cmd/Ctrl + F`), diagnostics, hover/cursor info, **Go to Declaration (`F12`)**, and **Rename Symbol (`F2`)**.
  - Saved queries per connection with copy/paste across compatible profiles.
- **Table Grid, Designer & Visual ER Modeler**:
  - Filter/sort/group criteria builder, pagination, inline cell batch editing (`Apply` / `Discard` with SQL confirmation preview), and row insert/delete.
  - Table designer with column/index CRUD, bulk field editing, centralized naming rules, and comment suggestions.
  - Interactive ER diagram (`Hybrid`, `Physical`, `Logical` views), reverse engineering from live databases, SQL DDL import, and DDL export.
- **Import, Export, Transfer & Sync**:
  - **Import**: CSV/TSV, JSON, NDJSON, and SQL scripts with data preview, type inference, batch commit, and phpMyAdmin/MariaDB/MySQL dump compatibility (`DELIMITER`, BOM, collations, `DEFINER`, `FOREIGN_KEY_CHECKS`).
  - **Export**: CSV, JSON, NDJSON, SQL (optional `CREATE TABLE`), plus Excel Workbook (`.xlsx`) and `.xls` from grid/query results.
  - **Transfer & Sync**: Cross-connection/cross-engine transfer with **data masking** (substitute, shuffle, hash, nullify), **Structure Sync** DDL plan preview/apply, and **Data Sync** diff preview/apply with optional `WHERE` filter.
- **Dark & Light Studio Themes**: High-contrast **Dark Obsidian** and **Light Studio** themes with responsive layout and keyboard shortcuts.

---

## Navicat Premium vs NaviCow

Below is a factual comparison combining **directly measured artifacts on macOS** in this workspace and **architectural/licensing differences**:

| Aspect | Navicat Premium (`17.3.3` on macOS) | NaviCow (`0.1.0`) |
|---|---|---|
| **License & Pricing** | Proprietary commercial license | **Open Source ([MIT License](./LICENSE))** |
| **App / Binary Footprint (measured)** | **`1.1 GB`** (`/Applications/Navicat Premium.app`) | **`23 MB`** release binary (`target/release/navicow`, incl. `648 KB` frontend `dist/`) |
| **UI Runtime** | Proprietary desktop UI framework | **Tauri v2** (uses OS native WebView: WKWebView / WebView2 / WebKitGTK) |
| **Database Engine** | Commercial native drivers | **Async Rust (`sqlx` + `tokio`)** with compile-time native drivers |
| **SSH Tunneling** | Built-in SSH tunnel | Built-in pure-Rust **`russh`** `direct-tcpip` + `~/.ssh` key picker |
| **Supported Engines** | MySQL, MariaDB, PostgreSQL, SQLite, Oracle, SQL Server, MongoDB, Redis, Snowflake, etc. | **PostgreSQL, MySQL / MariaDB, SQLite** |
| **SQLite End-to-End Suite (measured)** | — *(no local automated CLI benchmark)* | **`0.03s` (30 ms)** for 9 release integration tests (`query`, `grid`, `import`, `export`, `transfer`, `structure sync`, `data sync`) + **`0.00s`** for 16 unit tests |
| **Frontend Production Build (measured)** | — | **`~558 ms`** (`tsc --noEmit && vite build` → `611.29 KB` JS / `171.71 KB` gzip, `42.00 KB` CSS / `8.48 KB` gzip) |
| **AI Assistant** | Built-in Ask AI | Intentionally omitted (privacy-first, offline-capable studio) |
| **Credentials Storage** | Encrypted local profile storage | OS Keychain (`dev.zysens.navicow`); secrets never written to `profiles.json` |

> **Measurement note:** Disk sizes (`du -sh "/Applications/Navicat Premium.app"`, `ls -lh target/release/navicow`, `dist/`) and NaviCow release suite timings (`cargo test --workspace --release`) were measured directly on macOS in this repository. Side-by-side GUI startup/memory benchmarks inside the Navicat desktop GUI were not automated.

---

## Architecture

```text
crates/navicore/     Pure Rust database engine (UI-independent)
  model.rs           Shared types (Profile, Cell, TableSchema, Progress, ...)
  session.rs         Native sqlx pools per driver, metadata, query execution, cell decoding
  sql.rs             Statement splitter, driver quoting, MySQL/MariaDB dump normalization
  ssh.rs             Pure-Rust direct-tcpip SSH tunnel (russh)
  ddl.rs             Cross-engine type mapping & DDL generation
  import.rs          CSV, JSON, NDJSON, SQL parser, preview & batch loader
  export.rs          CSV, JSON, NDJSON, SQL exporter
  transfer.rs        Cross-connection schema/data transfer + data masking
  sync.rs            Structure diff/apply & PK-based data sync
src-tauri/           Tauri v2 desktop shell
  commands.rs        IPC commands exposed to frontend (incl. list_ssh_keys, open_external_url)
  profiles.rs        JSON profile store + OS keyring secret manager
  state.rs           Active connection session registry
src/                 React 19 + TypeScript + Vite frontend
  components/        Sidebar, ObjectsTab, TableTab, DataGrid, SqlTab, ModelTab, Wizards
  lib/               SQL insight, formatter, autocomplete, DDL builders, ER model parser
```

---

## Getting Started

### Prerequisites

- **Rust** (stable, edition 2021) & Cargo
- **Node.js 20+** & npm
- Platform prerequisites for Tauri v2:
  - **macOS**: Xcode Command Line Tools
  - **Linux**: `webkit2gtk`, `libayatana-appindicator`, `librsvg`, `build-essential`
  - **Windows**: WebView2 & MSVC build tools

### Run in Development (Desktop App)

```bash
npm install
npm run tauri dev
```

### Build for Production

```bash
npm run tauri build
```

### Run Verification & Tests

```bash
npm run build                          # tsc --noEmit + vite build
cargo check --workspace --all-targets  # Rust workspace check
cargo test --workspace                 # 16 unit tests + 9 SQLite integration tests
```

---

## Sample Test Fixtures

`testdata/` includes ready-to-use SQLite fixtures and import files (`python3 testdata/make_demo.py` regenerates them):

- `testdata/demo.sqlite` — complete source DB (`customers`, `orders`, `audit_log` without PK, view `active_customers`).
- `testdata/legacy.sqlite` — older schema copy for testing **Structure Sync** and **Data Sync**.
- `testdata/import/` — `products.csv`, `cities_semicolon.csv`, `products.json`, `events.ndjson`, and `notes.sql`.
- Or click **Try Demo (SQLite)** on the Welcome Launchpad to auto-generate and connect to an embedded demo database.

---

## Security & Known Limitations

- Connection secrets (DB password, SSH password, key passphrase) are stored in the OS keychain and never written to `profiles.json`.
- **SSH host key verification**: currently uses trust-on-first-use without UI fingerprint pinning.
- **SQLite limitations**: `DROP COLUMN` across older SQLite variants triggers a warning in Structure Sync instead of dropping columns; `TRUNCATE` uses `DELETE FROM`.
- **Automated test scope**: Automated integration tests cover SQLite end-to-end; MySQL/PostgreSQL and live SSH tunnels require external servers.

---

## Support & Donate

If NaviCow helps your workflow, consider supporting ongoing development (**minimum contribution: $5 USD**):

- **GitHub Sponsors (`omysurya`)**: [https://github.com/sponsors/omysurya](https://github.com/sponsors/omysurya) *(Min. $5 USD)*
- **Saweria**: [https://saweria.co/omysurya](https://saweria.co/omysurya) *(Min. $5 USD)*

---

## License

Released under the **[MIT License](./LICENSE)**.
