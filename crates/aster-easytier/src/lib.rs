//! Shared EasyTier `--no-tun` client wrapper for Aster desktop and Android.
//!
//! PR3 should depend on this crate at `crates/aster-easytier` (see README). Parsing and
//! TOML rendering are available without the `runtime` feature so unit tests and the
//! Android config path do not have to compile easytier itself.

mod config;
mod pair;

pub use config::{
    pick_loopback_port, render_client_config, ClientHints, DEFAULT_HOSTNAME, DEFAULT_INSTANCE_NAME,
    DEFAULT_LOCAL_PORT,
};
pub use pair::{extract_pair_link, parse_pair_link, PairError, PairParams};

#[cfg(feature = "runtime")]
mod client;
#[cfg(feature = "runtime")]
pub use client::{ClientError, NoTunClient};
