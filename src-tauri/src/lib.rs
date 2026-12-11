//! NaviCow desktop shell: Tauri bootstrap, state and command registration.

mod commands;
mod profiles;
mod state;

use tauri::Manager;

use state::AppState;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|error| format!("cannot resolve app data directory: {error}"))?;
            let profiles = profiles::ProfileStore::load(&data_dir)
                .map_err(|error| format!("cannot load connection profiles: {error:#}"))?;
            app.manage(AppState::new(profiles));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_profiles,
            commands::save_profile,
            commands::delete_profile,
            commands::test_profile,
            commands::connect_profile,
            commands::create_demo_connection,
            commands::disconnect_session,
            commands::list_sessions,
            commands::list_databases,
            commands::list_schemas,
            commands::list_objects,
            commands::list_columns,
            commands::get_table_schema,
            commands::fetch_table,
            commands::count_table,
            commands::execute_sql,
            commands::export_data,
            commands::import_data,
            commands::preview_import,
            commands::transfer_data,
            commands::transfer_to_file,
            commands::structure_plan,
            commands::apply_structure_plan,
            commands::data_plan,
            commands::apply_data_sync,
            commands::write_binary_file,
            commands::list_ssh_keys,
            commands::open_external_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running NaviCow");
}
