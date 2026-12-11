use std::collections::HashMap;
use std::sync::Arc;

use navicore::model::ConnectionInfo;
use navicore::Session;
use tokio::sync::Mutex;

use crate::profiles::ProfileStore;

pub struct SessionEntry {
    pub info: ConnectionInfo,
    pub session: Arc<Session>,
}

pub struct AppState {
    pub profiles: ProfileStore,
    pub sessions: Mutex<HashMap<String, Arc<SessionEntry>>>,
}

impl AppState {
    pub fn new(profiles: ProfileStore) -> Self {
        Self {
            profiles,
            sessions: Mutex::new(HashMap::new()),
        }
    }
}
