//! Profile persistence and OS keychain secret storage.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use navicore::model::{Profile, Secrets};
use serde::Serialize;
use tokio::sync::RwLock;

const SERVICE: &str = "dev.zysens.navicow";
const DB_PASSWORD: &str = "db-password";
const SSH_PASSWORD: &str = "ssh-password";
const KEY_PASSPHRASE: &str = "key-passphrase";

#[derive(Debug, Serialize)]
pub struct SaveProfileResult {
    pub profile: Profile,
    pub warnings: Vec<String>,
}

pub struct ProfileStore {
    path: PathBuf,
    profiles: RwLock<Vec<Profile>>,
}

impl ProfileStore {
    pub fn load(data_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(data_dir)
            .with_context(|| format!("cannot create data directory {}", data_dir.display()))?;
        let path = data_dir.join("profiles.json");
        let mut profiles = if path.exists() {
            let content = std::fs::read_to_string(&path)
                .with_context(|| format!("cannot read {}", path.display()))?;
            serde_json::from_str::<Vec<Profile>>(&content).unwrap_or_default()
        } else {
            Vec::new()
        };
        for profile in &mut profiles {
            if profile.id.trim().is_empty() {
                profile.id = uuid::Uuid::new_v4().to_string();
            }
        }
        Ok(Self {
            path,
            profiles: RwLock::new(profiles),
        })
    }

    pub async fn list(&self) -> Vec<Profile> {
        self.profiles.read().await.clone()
    }

    pub async fn get(&self, id: &str) -> Option<Profile> {
        self.profiles
            .read()
            .await
            .iter()
            .find(|profile| profile.id == id)
            .cloned()
    }

    pub async fn upsert(&self, incoming: Profile) -> Result<SaveProfileResult> {
        let now = chrono::Utc::now().to_rfc3339();
        let mut profile = incoming;
        if profile.id.trim().is_empty() {
            profile.id = uuid::Uuid::new_v4().to_string();
        }
        if profile.name.trim().is_empty() {
            anyhow::bail!("connection name is required");
        }
        if profile.driver != navicore::model::Driver::Sqlite && profile.host.trim().is_empty() {
            anyhow::bail!("host is required");
        }
        if profile.driver == navicore::model::Driver::Sqlite && profile.database.trim().is_empty() {
            anyhow::bail!("SQLite database file path is required");
        }
        if profile.created_at.trim().is_empty() {
            profile.created_at = now.clone();
        }
        profile.updated_at = now;

        {
            let mut profiles = self.profiles.write().await;
            match profiles
                .iter_mut()
                .find(|existing| existing.id == profile.id)
            {
                Some(existing) => *existing = profile.clone(),
                None => profiles.push(profile.clone()),
            }
            profiles.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
            self.persist(&profiles).await?;
        }

        Ok(SaveProfileResult {
            profile,
            warnings: Vec::new(),
        })
    }

    pub async fn store_secrets(&self, profile_id: &str, secrets: &Secrets) -> Vec<String> {
        let mut warnings = Vec::new();
        if let Some(value) = &secrets.db_password {
            if let Err(error) = SecretStore::set(profile_id, DB_PASSWORD, value) {
                warnings.push(format!("database password was not saved: {error}"));
            }
        }
        if let Some(value) = &secrets.ssh_password {
            if let Err(error) = SecretStore::set(profile_id, SSH_PASSWORD, value) {
                warnings.push(format!("SSH password was not saved: {error}"));
            }
        }
        if let Some(value) = &secrets.key_passphrase {
            if let Err(error) = SecretStore::set(profile_id, KEY_PASSPHRASE, value) {
                warnings.push(format!("SSH key passphrase was not saved: {error}"));
            }
        }
        warnings
    }

    pub async fn delete(&self, id: &str) -> Result<()> {
        if id.trim().is_empty() {
            anyhow::bail!("connection id is required");
        }
        {
            let mut profiles = self.profiles.write().await;
            let before = profiles.len();
            profiles.retain(|profile| profile.id != id);
            if profiles.len() == before {
                anyhow::bail!("connection not found");
            }
            self.persist(&profiles).await?;
        }
        let _ = SecretStore::delete(id, DB_PASSWORD);
        let _ = SecretStore::delete(id, SSH_PASSWORD);
        let _ = SecretStore::delete(id, KEY_PASSPHRASE);
        Ok(())
    }

    async fn persist(&self, profiles: &[Profile]) -> Result<()> {
        let content =
            serde_json::to_string_pretty(profiles).context("cannot serialise profiles")?;
        let temporary = self.path.with_extension("json.tmp");
        tokio::fs::write(&temporary, content)
            .await
            .with_context(|| format!("cannot write {}", temporary.display()))?;
        tokio::fs::rename(&temporary, &self.path)
            .await
            .with_context(|| format!("cannot replace {}", self.path.display()))?;
        Ok(())
    }
}

pub struct SecretStore;

impl SecretStore {
    pub fn db_password(profile_id: &str) -> Option<String> {
        Self::get(profile_id, DB_PASSWORD)
    }

    pub fn ssh_password(profile_id: &str) -> Option<String> {
        Self::get(profile_id, SSH_PASSWORD)
    }

    pub fn key_passphrase(profile_id: &str) -> Option<String> {
        Self::get(profile_id, KEY_PASSPHRASE)
    }

    pub fn get(profile_id: &str, kind: &str) -> Option<String> {
        let entry = keyring::Entry::new(SERVICE, &format!("{profile_id}:{kind}")).ok()?;
        entry.get_password().ok()
    }

    pub fn set(profile_id: &str, kind: &str, value: &str) -> Result<()> {
        if value.is_empty() {
            return Self::delete(profile_id, kind);
        }
        let entry = keyring::Entry::new(SERVICE, &format!("{profile_id}:{kind}"))
            .context("cannot access the OS keychain")?;
        entry
            .set_password(value)
            .context("cannot write to the OS keychain")
    }

    pub fn delete(profile_id: &str, kind: &str) -> Result<()> {
        let entry = keyring::Entry::new(SERVICE, &format!("{profile_id}:{kind}"))
            .context("cannot access the OS keychain")?;
        let _ = entry.delete_credential();
        Ok(())
    }
}
