# PRD — NaviCow

**Produk:** NaviCow — aplikasi manajemen database multiplatform (Windows/Linux/macOS) dengan fitur mirip Navicat Premium.
**Versi:** 0.1.0 (dev)
**Tanggal:** 9 Desember 2026
**Status:** Draft — rencana fitur bertahap

---

## 1. Latar Belakang

NaviCow dikembangkan sebagai alternatif open-source ringan untuk manajemen database lintas engine. Saat ini inti engine (`navicore`) dan shell desktop (`src-tauri` + Tauri v2) sudah berfungsi dengan pengujian otomatis terhadap SQLite. Fitur utama seperti query editor, grid, import/export, transfer, dan sinkronisasi struktur & data sudah tersedia dan diuji.

Tujuan dokumen ini adalah merencanakan fitur yang belum ada dengan mengacu pada fitur Navicat Premium v18 (design table & database maintenance), mengabaikan fitur **Ask AI** per keputusan tim.

---

## 2. Cakupan Fitur (Feature Plan)

### 2.1 Design Table (Database Design)

| No | Fitur | Status | Keterangan |
|---|---|---|---|
| D1 | Table grid view (filter, sort, paginate, columns panel) | ✅ Sudah ada | `TableTab.tsx` + `DataGrid.tsx` |
| D2 | SQL Editor (multi-statement, hasil per statement) | ✅ Sudah ada | `SqlTab.tsx` |
| D3 | ER Diagram / visual schema modeling | ✅ Sudah ada | `ModelTab.tsx` + `src/lib/modelSchema.ts` (kanvas drag-and-drop, garis relasi SVG, cardinality, Export DDL) |
| D4 | Hybrid Model (logical + physical schema) | ✅ Sudah ada | Mode tampilan `Hybrid` / `Physical` / `Logical` + sinkronisasi penamaan di `ModelTab.tsx` |
| D5 | Reverse Database to Model | ✅ Sudah ada | `modelFromTableSchemas()` + modal **Reverse DB** di `ModelTab.tsx` |
| D6 | Centralized naming rules | ✅ Sudah ada | `src/lib/namingRules.ts` + persistensi `localStorage` + validasi tabel/kolom di `TableTab` |
| D7 | Bulk field editing | ✅ Sudah ada | `src/lib/bulkFieldEdit.ts` + mode Bulk Edit (type, nullable, default, rename) di `TableTab` columns panel |
| D8 | SQL import into models | ✅ Sudah ada | `src/lib/sqlModelParser.ts` + modal **Import SQL** (paste / file `.sql`) di `ModelTab.tsx` |
| D9 | Fill with Comment | ✅ Sudah ada | `src/lib/commentSuggestions.ts` + `IconComment` + tombol "Fill with Comment" di `TableTab` columns panel |

### 2.2 Database Maintenance

| No | Fitur | Status | Keterangan |
|---|---|---|---|
| M1 | Transfer Database antar dua file/DB | ✅ Sudah ada | `TransferWizard` + `transfer::transfer` |
| M2 | Sync Struktur (ALTER ADD COLUMN, buat tabel baru, drop tabel ekstra, idempotensi) | ✅ Sudah ada | `SyncWizard` (mode structure) + `sync::structure_plan` |
| M3 | Sync Data (insert/update/delete, hitungan, verifikasi) | ✅ Sudah ada | `SyncWizard` (mode data) + `sync::data_plan` |
| M4 | Conditional Data Synchronization (filter WHERE) | ✅ Sudah ada | `SyncWizard` (data mode) + `sync::data_plan` + `sync::apply_data_sync` + `Session::fetch_all_rows` with filter |
| M5 | Data Masking (substitution, shuffling, hashing, nullifikasi) | ✅ Sudah ada | `MaskingRule` + `masking_rules` di `TransferRequest` + `apply_masking` di `transfer.rs` + UI di `TransferWizard` |
| M6 | Batch Editing (Apply / Discard di DataGrid) | ✅ Sudah ada | `DataGrid` editable + `dataGridRef` + `applyChanges` di `TableTab` |
| M7 | Apache Parquet support (export/import) | ⏸️ Diblokir | `arrow`/`parquet` crates butuh nightly Rust; project pakai stable Rust |
| M8 | Code Insight (Rename Symbol, Go to Declaration, Hover Info, real-time error detection) | ✅ Sudah ada | `src/lib/sqlInsight.ts` + insight bar, F2 Rename, F12 Go to Decl, hover/cursor info & diagnostics di `SqlTab.tsx` |
| M9 | Import Wizard dengan Data Preview | ✅ Sudah ada | `ImportWizard` preview step + `preview_import` command + `import::preview_import` |

### 2.3 Import/Export (Format Berkas)

| No | Format | Status |
|---|---|---|
| F1 | CSV | ✅ Sudah ada |
| F2 | JSON | ✅ Sudah ada |
| F3 | NDJSON | ✅ Sudah ada |
| F4 | SQL | ✅ Sudah ada |
| F5 | Apache Parquet | ⏸️ Diblokir | Butuh nightly Rust |

---

## 3. Fitur yang Sudah Tersedia (Sudah Diuji)

Berikut fitur yang sudah terimplementasi dan terverifikasi dengan tes integrasi SQLite (`crates/navicore/tests/sqlite_features.rs`, 8 tes lulus):

1. **Query Editor & Metadata:** multi-statement SQL, `server_version`, `list_databases`, `list_schemas`, `list_objects`, `columns`, `table_schema`, `fetch_table` (filter/order/limit/offset), `count_table`, update/delete affected rows, `CellKind` assertions.
2. **Export:** CSV, JSON, NDJSON, SQL (termasuk `include_create` dan query-based export), verifikasi isi file + jumlah baris, re-import script SQL.
3. **Import:** 4 format, inference tipe kolom, delimiter custom, truncate, empty_as_null, validasi header yang gagal sebelum menyentuh tabel.
4. **Transfer:** antar dua file SQLite (create_tables/include_data/drop_existing/subset/structure-only), peringatan tabel tanpa PK.
5. **Sync Struktur:** ALTER ADD COLUMN, tabel baru, drop tabel ekstra, idempotensi, subset, SQLite DROP COLUMN limitation.
6. **Sync Data:** insert/update/delete hitungan dan verifikasi, tabel tanpa PK dilewati dengan peringatan, pencocokan kolom menurut nama bukan posisi.
7. **Demo fixtures:** `testdata/demo.sqlite` vs `testdata/legacy.sqlite` untuk uji manual struktur + data sync.

Semua tes lulus: `cargo test --workspace` (19 tes: 11 unit + 8 integrasi), `cargo check --workspace --all-targets` bersih, `cargo build -p navicow` sukses, `npm run build` (tsc + vite) sukses.

---

## 4. Fitur yang Belum Tersedia (Backlog)

Diarutkan berdasarkan prioritas saran implementasi bertahap:

### Prioritas Tinggi (Mudah diterapkan, manfaat langsung)

**M4 — Conditional Data Synchronization** ✅ SELESAI
- `filter` field ditambahkan ke `DataSyncRequest`.
- `fetch_all_rows` menerima opsi WHERE clause.
- Peringatan destructive saat `delete_extra` dikombinasikan dengan filter.
- Tes integrasi `conditional_data_sync_applies_where_filter` ditambahkan.
- UI input WHERE filter pada `SyncWizard` mode data.

**M9 — Import Wizard dengan Data Preview** ⏳ Selanjutnya
- Tambahkan pratinjau baris data sebelum impor dijalankan.
- User bisa melihat sekelompok baris dari file sumber sebelum konfirmasi.

### Prioritas Menengah

**M5 — Data Masking** ✅ SELESAI
- `MaskMethod` enum + `MaskingRule` struct di `model.rs`
- `masking_rules: Vec<MaskingRule>` di `TransferRequest`
- `apply_masking()` di `transfer.rs` (substitute, hash, nullify, shuffle per batch)
- UI di `TransferWizard` (tambah/hapus aturan masking)

**M6 — Batch Editing (Apply / Discard)** ✅ SELESAI
- `DataGrid` dengan `editable` prop dan `forwardRef` untuk `DataGridRef`
- Double-click sel untuk edit inline, Enter untuk konfirmasi, Escape untuk batal
- Tombol Apply/Discard muncul di toolbar saat ada perubahan pending
- `applyChanges()` di `TableTab` generate UPDATE SQL per cell yang berubah

**F5 — Apache Parquet Support** ⏸️ DIBLOKIR
- `arrow`/`parquet` crates butuh nightly Rust (`#![feature]`).
- Project pakai stable Rust 1.100.1.
- Bisa diimplementasikan bila toolchain diupgrade ke nightly.

### Prioritas Rendah (Besar, perlu desain UI yang lebih luas)

**D3 — ER Diagram / Visual Schema Modeling**
- Diagram relasi tabel dengan foreign key.
- Drag-and-drop untuk merancang skema.

**D4 — Hybrid Model (Logical + Physical Schema)**
- Pemisahan model logis (entitas bisnis) dan fisik (tabel, tipe data, indeks, constraint).

**D5 — Reverse Database to Model**
- Impor skema dari database existensi ke dalam model visual.

**D6 — Centralized Naming Rules**
- Aturan penamaan kolom/tabel/indeks yang berlaku secara global.

**D7 — Bulk Field Editing**
- Edit banyak field sekaligus dalam desain tabel.

**D8 — SQL Import into Models**
- Impor skema dari file SQL ke model visual.

**D9 — Fill with Comment**
- Generate komentar tabel otomatis dari definisi field.

**M7 — Apache Parquet Support** (jika diprioritaskan lebih tinggi)

**M8 — Code Insight**
- Rename Symbol, Go to Declaration, Hover Info, real-time error detection pada SQL Editor.

---

## 5. User Story Contoh

### US-01: Conditional Data Sync
> Sebagai developer, saya ingin sinkronkan hanya baris order dengan status 'completed' dari produksi ke staging, agar tidak semua data historis di-copy.

**Kriteria penerimaan:**
- Ada input filter WHERE pada wizard Sync Data.
- Hanya baris yang cocok filter yang diff dan disinkronkan.
- Peringatan ditampilkan jika opsi destructive (delete_extra) aktif bersama filter.

### US-02: Data Masking
> Sebagai DBA, saya ingin memindahkan data pelanggan ke lingkungan uji dengan email dan nomor telepon yang sudah di-mask, agar data sensitif tidak bocor.

**Kriteria penerimaan:**
- Ada opsi masking pada kolom sensitif selama transfer/sync.
- Metode minimal: nullifikasi dan substitution.

### US-03: Import Preview
> Sebagai pengguna, saya ingin melihat pratinjau data CSV sebelum diimpor, sehingga kolom dan tipe data terkonfirmasi benar.

**Kriteria penerimaan:**
- Wizard impor menampilkan beberapa baris pertama dari file sumber.
- User bisa membatalkan sebelum impor dijalankan.

---

## 6. Batasan & Asumsi

- **Ask AI (Navicat v18)** sengaja diabaikan — tidak ada integrasi AI di NaviCow.
- Tes otomatis hanya dilakukan terhadap **SQLite** (file uji buatan di `testdata/`). MySQL/PostgreSQL belum dicoba otomatis.
- SSH tunnel belum ada tes otomatis (butuh server SSH nyata).
- SQLite tidak mendukung `DROP COLUMN` lintas versi — Sync Struktur hanya menunjukkan peringatan, tidak menghapus kolom ekstra.
- `TRUNCATE` tidak ada di SQLite; aplikasi menggunakan `DELETE FROM`.

---

## 7. Rencana Pelaksanaan (Roadmap Bertahap)

```
Tahap 1: ✅ M4 Conditional Data Sync (selesai) + ✅ M9 Import Preview (selesai)
Tahap 2: ✅ M5 Data Masking (selesai) + ✅ M6 Batch Editing (selesai)
Tahap 3: ⏸️ F5 Apache Parquet Support (DIBLOKIR - butuh nightly Rust)
Tahap 4: ✅ D3-D9 Design Table / Visual Modeling (selesai)
Tahap 5: ✅ M8 Code Insight (SQL Editor canggih) (selesai)
```

### Progres Implementasi

| Fitur | Status | Detail |
|---|---|---|
| M4 Conditional Data Synchronization | ✅ Selesai | `filter` field ditambahkan ke `DataSyncRequest`; `fetch_all_rows` menerima opsi WHERE; peringatan destructive saat `delete_extra` + filter; tes integrasi `conditional_data_sync_applies_where_filter` ditambahkan; UI input WHERE filter pada `SyncWizard` mode data. |
| M9 Import Wizard dengan Data Preview | ✅ Selesai | `preview_import` function di `import.rs`; `preview_import` command di Tauri; `ImportPreviewResponse` type; preview step di `ImportWizard` dengan tabel sample + inferred types. |
| M5 Data Masking | ✅ Selesai | `MaskMethod` enum + `MaskingRule` struct di `model.rs`; `masking_rules` di `TransferRequest`; `apply_masking()` di `transfer.rs` (substitute, hash, nullify, shuffle per batch); UI di `TransferWizard`. |
| M6 Batch Editing | ✅ Selesai | `DataGrid` dengan `editable` prop + `forwardRef` untuk `DataGridRef`; double-click edit inline, Enter/Escape; Apply/Discard buttons di `TableTab` toolbar; `applyChanges()` generate UPDATE SQL per cell. |
| F5 Apache Parquet Support | ⏸️ Diblokir | `arrow`/`parquet` crates butuh nightly Rust; project pakai stable Rust. |
| D9 Fill with Comment | ✅ Selesai | `src/lib/commentSuggestions.ts` + `IconComment` + tombol "Fill with Comment" di `TableTab` columns panel. |
| D6 Centralized Naming Rules | ✅ Selesai | `src/lib/namingRules.ts` (`localStorage` persistence) + `IconWarning` + validasi nama tabel & kolom di `TableTab`. |
| D7 Bulk Field Editing | ✅ Selesai | `src/lib/bulkFieldEdit.ts` + mode Bulk Edit (checkbox selection, type/nullable/default/rename, DDL preview, `applyStructurePlan`) di `TableTab`. |
| D3–D5, D8 Visual Schema Modeler | ✅ Selesai | `ModelTab.tsx` + `modelSchema.ts` + `sqlModelParser.ts` (ER Diagram drag-and-drop, Hybrid Logical/Physical, Reverse DB, Import SQL, Export DDL). |
| M8 SQL Editor Code Insight | ✅ Selesai | `sqlInsight.ts` + integrasi di `SqlTab.tsx` (real-time error/warning detection, cursor/hover schema info, F12 Go to Declaration, F2 Rename Symbol). |
| F4 SQL Import Compatibility (phpMyAdmin / MariaDB / MySQL) | ✅ Selesai | `sql.rs` (`DELIMITER`, UTF-8 BOM, MariaDB sandbox `/*!999999\-`, conditional comments `/*!...*/`/`/*M!...*/`, normalisasi collation `utf8mb4_0900_*`/`utf8mb4_uca1400_*`/`utf8mb3`, strip `DEFINER`, sanitasi `NO_AUTO_CREATE_USER`), `session.rs` (`execute_sql_import` single-connection `raw_sql` + `FOREIGN_KEY_CHECKS=0`), `import.rs` (Latin1 fallback + SQL preview), dan opsi di `ImportWizard.tsx`. |

Setiap tahap harus:
1. Ditambahkan ke PRD ini sebagai catatan progres.
2. Diuji dengan SQLite test database (temp file atau `testdata/`).
3. Diupdate README.md jika ada perubahan fitur yang terlihat pengguna.

---

## 8. Referensi

- `crates/navicore/tests/sqlite_features.rs` — 8 tes integrasi fitur yang sudah ada.
- `testdata/make_demo.py` — generator fixture demo SQLite.
- `README.md` — dokumentasi pengguna dan batasan yang diketahui.
- Navicat Premium v18 review (referensi fitur design table & maintenance).

---
*Dokumen ini adalah rencana aktif dan akan diperbarui seiring dengan implementasi fitur.*