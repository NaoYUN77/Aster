use std::net::SocketAddr;
use std::time::{Duration, Instant};

use easytier::common::config::{ConfigFileControl, TomlConfigLoader};
use easytier::launcher::NetworkInstance;

use crate::config::{render_client_config, ClientHints};
use crate::pair::PairParams;

/// An embedded EasyTier node running in `--no-tun` mode with one TCP port-forward
/// to 127.0.0.1. Dropping this value stops the node (the launcher joins its thread).
pub struct NoTunClient {
    instance: NetworkInstance,
    local_addr: SocketAddr,
}

#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    #[error("无法解析 EasyTier 配置：{0}")]
    Config(String),
    #[error("无法启动 EasyTier：{0}")]
    Start(String),
    #[error("EasyTier 启动后立即退出：{0}")]
    Exited(String),
}

impl NoTunClient {
    /// Start a userspace client from already-parsed pairing params.
    pub fn start(params: &PairParams, local_bind: SocketAddr) -> Result<Self, ClientError> {
        Self::start_with_hints(params, local_bind, &ClientHints::default())
    }

    pub fn start_with_hints(
        params: &PairParams,
        local_bind: SocketAddr,
        hints: &ClientHints,
    ) -> Result<Self, ClientError> {
        let toml = render_client_config(params, local_bind, hints);
        Self::start_from_toml(&toml, local_bind)
    }

    /// Start from a TOML string (the same blob Android JNI can feed to `runNetworkInstance`).
    pub fn start_from_toml(toml: &str, local_bind: SocketAddr) -> Result<Self, ClientError> {
        let cfg = TomlConfigLoader::new_from_str(toml).map_err(|err| ClientError::Config(err.to_string()))?;
        let mut instance = NetworkInstance::new(cfg, ConfigFileControl::STATIC_CONFIG);
        instance
            .start()
            .map_err(|err| ClientError::Start(err.to_string()))?;

        // The launcher boots on a dedicated thread. Wait briefly so a config error
        // surfaces here instead of after the HTTP client has already pointed at loopback.
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if let Some(err) = instance.get_latest_error_msg() {
                return Err(ClientError::Start(err));
            }
            if instance.is_easytier_running() {
                return Ok(Self {
                    instance,
                    local_addr: local_bind,
                });
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if let Some(err) = instance.get_latest_error_msg() {
            return Err(ClientError::Start(err));
        }
        if !instance.is_easytier_running() {
            return Err(ClientError::Exited(
                "timed out waiting for the EasyTier node to come up".to_string(),
            ));
        }
        Ok(Self {
            instance,
            local_addr: local_bind,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn is_running(&self) -> bool {
        self.instance.is_easytier_running()
    }

    pub fn latest_error(&self) -> Option<String> {
        self.instance.get_latest_error_msg()
    }
}

impl Drop for NoTunClient {
    fn drop(&mut self) {
        // NetworkInstance drops EasyTierLauncher, which sets the stop flag and joins the thread.
    }
}
