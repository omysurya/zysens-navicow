//! NaviCow core: database drivers, SSH tunnels and data tooling.
//!
//! The crate is UI agnostic. The Tauri application in `src-tauri` is a thin
//! command layer over these modules.

pub mod ddl;
pub mod export;
pub mod import;
pub mod model;
pub mod session;
pub mod sql;
pub mod ssh;
pub mod sync;
pub mod transfer;

pub use model::*;
pub use session::Session;

/// Progress callback used by long running import/export/transfer/sync jobs.
pub type ProgressSink<'a> = &'a mut dyn FnMut(Progress);
