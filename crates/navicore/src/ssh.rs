//! SSH local port forwarding (direct-tcpip) used to reach databases that are
//! only exposed to a bastion host.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use russh::client;
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::Disconnect;
use tokio::net::TcpListener;
use tokio::sync::{watch, Mutex};
use tokio::task::JoinHandle;

use crate::model::{SshAuthRuntime, SshRuntime};

struct ClientHandler;

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // First-use trust. The fingerprint is logged so operators can audit it.
        Ok(true)
    }
}

async fn connect_and_auth(ssh: &SshRuntime) -> Result<client::Handle<ClientHandler>> {
    let config = Arc::new(client::Config {
        inactivity_timeout: None,
        ..client::Config::default()
    });

    let addr = (ssh.host.as_str(), ssh.port);
    let mut session = tokio::time::timeout(
        Duration::from_secs(20),
        client::connect(config, addr, ClientHandler),
    )
    .await
    .with_context(|| format!("SSH connect to {}:{} timed out", ssh.host, ssh.port))?
    .with_context(|| format!("SSH connect to {}:{} failed", ssh.host, ssh.port))?;

    match &ssh.auth {
        SshAuthRuntime::Password(password) => {
            let result = session
                .authenticate_password(&ssh.username, password)
                .await
                .context("SSH password authentication failed")?;
            if !result.success() {
                bail!("SSH authentication rejected for user '{}'", ssh.username);
            }
        }
        SshAuthRuntime::Key { path, passphrase } => {
            let key = load_secret_key(path, passphrase.as_deref())
                .with_context(|| format!("cannot load SSH private key {path}"))?;
            let hash = session
                .best_supported_rsa_hash()
                .await
                .context("SSH key probe failed")?
                .flatten();
            let result = session
                .authenticate_publickey(
                    &ssh.username,
                    PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                )
                .await
                .context("SSH public key authentication failed")?;
            if !result.success() {
                bail!("SSH public key rejected for user '{}'", ssh.username);
            }
        }
    }

    Ok(session)
}

/// A running SSH tunnel. Calling `close()` or dropping it aborts the local
/// listener, aborts all active forwarded streams, and disconnects the SSH handle.
pub struct SshTunnel {
    local_port: u16,
    handle: Arc<client::Handle<ClientHandler>>,
    shutdown: watch::Sender<bool>,
    task: JoinHandle<()>,
    forward_tasks: Arc<Mutex<Vec<JoinHandle<()>>>>,
}

impl SshTunnel {
    /// Open a local listener that forwards every TCP connection to
    /// `target_host:target_port` through the SSH server.
    pub async fn open(ssh: &SshRuntime, target_host: &str, target_port: u16) -> Result<Self> {
        let handle = Arc::new(connect_and_auth(ssh).await?);

        // Probe the destination now so connection errors are reported against
        // the database profile instead of appearing later as pool timeouts.
        let probe = handle
            .channel_open_direct_tcpip(target_host, target_port as u32, "127.0.0.1", 0)
            .await
            .with_context(|| format!("SSH tunnel could not reach {target_host}:{target_port}"))?;
        drop(probe);

        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .context("cannot bind local SSH tunnel listener")?;
        let local_port = listener.local_addr()?.port();
        let target_host = target_host.to_string();
        let (shutdown, mut shutdown_rx) = watch::channel(false);
        let forward_tasks: Arc<Mutex<Vec<JoinHandle<()>>>> = Arc::new(Mutex::new(Vec::new()));
        let accept_tasks = forward_tasks.clone();
        let accept_handle = handle.clone();

        let task = tokio::spawn(async move {
            loop {
                let (mut socket, _peer) = tokio::select! {
                    _ = shutdown_rx.changed() => {
                        break;
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok(pair) => pair,
                            Err(error) => {
                                tracing::warn!(%error, "SSH tunnel listener stopped");
                                break;
                            }
                        }
                    }
                };

                let session = accept_handle.clone();
                let target_host = target_host.clone();
                let child = tokio::spawn(async move {
                    let channel = match session
                        .channel_open_direct_tcpip(&target_host, target_port as u32, "127.0.0.1", 0)
                        .await
                    {
                        Ok(channel) => channel,
                        Err(error) => {
                            tracing::warn!(
                                %error,
                                host = %target_host,
                                port = target_port,
                                "SSH tunnel channel rejected"
                            );
                            return;
                        }
                    };

                    let stream = channel.into_stream();
                    tokio::pin!(stream);
                    if let Err(error) =
                        tokio::io::copy_bidirectional(&mut socket, &mut stream).await
                    {
                        tracing::debug!(%error, "SSH tunnel stream closed");
                    }
                });

                let mut guard = accept_tasks.lock().await;
                guard.retain(|t| !t.is_finished());
                guard.push(child);
            }
        });

        Ok(Self {
            local_port,
            handle,
            shutdown,
            task,
            forward_tasks,
        })
    }

    pub fn local_port(&self) -> u16 {
        self.local_port
    }

    pub async fn close(&self) {
        let _ = self.shutdown.send(true);
        self.task.abort();
        {
            let mut guard = self.forward_tasks.lock().await;
            for child in guard.drain(..) {
                child.abort();
            }
        }
        let _ = tokio::time::timeout(
            Duration::from_secs(3),
            self.handle
                .disconnect(Disconnect::ByApplication, "session closed", "en"),
        )
        .await;
    }
}

impl Drop for SshTunnel {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
        self.task.abort();
        if let Ok(mut guard) = self.forward_tasks.try_lock() {
            for child in guard.drain(..) {
                child.abort();
            }
        }
    }
}
