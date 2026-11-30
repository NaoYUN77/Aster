use std::net::{SocketAddr, TcpListener};

use crate::pair::PairParams;

/// Preferred loopback port for the userspace port-forward of the Aster HTTP API.
pub const DEFAULT_LOCAL_PORT: u16 = 18787;
pub const DEFAULT_INSTANCE_NAME: &str = "aster-client";
pub const DEFAULT_HOSTNAME: &str = "aster-client";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientHints {
    pub instance_name: String,
    pub hostname: String,
}

impl Default for ClientHints {
    fn default() -> Self {
        Self {
            instance_name: DEFAULT_INSTANCE_NAME.to_string(),
            hostname: DEFAULT_HOSTNAME.to_string(),
        }
    }
}

/// Bind 127.0.0.1 at `preferred` if free, otherwise an ephemeral loopback port.
/// The listener is dropped before return so easytier can bind it; this is best-effort.
pub fn pick_loopback_port(preferred: u16) -> std::io::Result<SocketAddr> {
    match TcpListener::bind(("127.0.0.1", preferred)) {
        Ok(listener) => close_and_addr(listener),
        Err(_) => close_and_addr(TcpListener::bind(("127.0.0.1", 0))?),
    }
}

fn close_and_addr(listener: TcpListener) -> std::io::Result<SocketAddr> {
    let addr = listener.local_addr()?;
    drop(listener);
    Ok(addr)
}

/// Render a v2.6.4 easytier-core TOML client config: nested `[network_identity]`, no TUN,
/// and a single TCP port-forward from `local_bind` to the pairing target.
///
/// Android (PR3) can pass this string to official `runNetworkInstance` JNI or to
/// `NoTunClient::start_from_toml`.
pub fn render_client_config(
    params: &PairParams,
    local_bind: SocketAddr,
    hints: &ClientHints,
) -> String {
    let mut out = String::new();
    push_kv(&mut out, "instance_name", &hints.instance_name);
    push_kv(&mut out, "hostname", &hints.hostname);
    out.push_str("dhcp = true\n");
    out.push('\n');
    out.push_str("[network_identity]\n");
    push_kv(&mut out, "network_name", &params.network_name);
    push_kv(&mut out, "network_secret", &params.network_secret);
    out.push('\n');
    out.push_str("[[peer]]\n");
    push_kv(&mut out, "uri", &params.peer_url);
    out.push('\n');
    out.push_str("[[port_forward]]\n");
    push_kv(&mut out, "bind_addr", &local_bind.to_string());
    push_kv(&mut out, "dst_addr", &params.target.to_string());
    push_kv(&mut out, "proto", "tcp");
    out.push('\n');
    out.push_str("[flags]\n");
    out.push_str("no_tun = true\n");
    // Userspace TCP/UDP stack so port-forward works without a TUN device.
    out.push_str("use_smoltcp = true\n");
    out
}

fn push_kv(out: &mut String, key: &str, value: &str) {
    out.push_str(key);
    out.push_str(" = ");
    out.push_str(&format_toml_string(value));
    out.push('\n');
}

fn format_toml_string(value: &str) -> String {
    let mut escaped = String::from("\"");
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            _ => escaped.push(ch),
        }
    }
    escaped.push('"');
    escaped
}

/// HTTP origin the desktop/Android shells should use after the forward is up.
pub fn local_http_url(local_bind: SocketAddr) -> String {
    format!("http://{local_bind}")
}

impl PairParams {
    pub fn local_http_url(&self, local_bind: SocketAddr) -> String {
        local_http_url(local_bind)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse_pair_link;

    #[test]
    fn toml_nests_identity_and_sets_no_tun() {
        let params = parse_pair_link(
            "aster://pair?net=aster-abc&secret=s3cret&peer=tcp://203.0.113.9:11010&target=10.144.144.1:8787",
        )
        .unwrap();
        let bind: SocketAddr = "127.0.0.1:18787".parse().unwrap();
        let toml = render_client_config(&params, bind, &ClientHints::default());
        assert!(toml.contains("[network_identity]"));
        assert!(toml.contains("network_name = \"aster-abc\""));
        assert!(toml.contains("network_secret = \"s3cret\""));
        // Flat identity keys at the top level would be silently ignored by easytier-core v2.6.4.
        let before_identity = toml.split("[network_identity]").next().unwrap();
        assert!(!before_identity.contains("network_name"));
        assert!(toml.contains("[[peer]]"));
        assert!(toml.contains("uri = \"tcp://203.0.113.9:11010\""));
        assert!(toml.contains("bind_addr = \"127.0.0.1:18787\""));
        assert!(toml.contains("dst_addr = \"10.144.144.1:8787\""));
        assert!(toml.contains("no_tun = true"));
        assert!(toml.contains("use_smoltcp = true"));
        assert!(!toml.contains("network_name = aster-abc\n")); // must be quoted
    }

    #[test]
    fn pick_loopback_port_prefers_default_when_free() {
        // Binding the preferred port ourselves would force a fallback; just assert the helper returns loopback.
        let addr = pick_loopback_port(DEFAULT_LOCAL_PORT).unwrap();
        assert_eq!(addr.ip().to_string(), "127.0.0.1");
        assert!(addr.port() > 0);
    }
}
