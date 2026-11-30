use std::net::SocketAddr;

use thiserror::Error;
use url::Url;

/// Parameters carried by an `aster://pair` link (spec 02).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairParams {
    pub network_name: String,
    pub network_secret: String,
    /// Public EasyTier listener the client dials, e.g. `tcp://vps.example.com:11010`.
    pub peer_url: String,
    /// Virtual address of the Aster HTTP API inside the mesh, e.g. `10.144.144.1:8787`.
    pub target: SocketAddr,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum PairError {
    #[error("没有找到 aster://pair 配对链接")]
    NotFound,
    #[error("配对链接格式不正确")]
    InvalidUrl,
    #[error("配对链接缺少参数：{0}")]
    MissingField(&'static str),
    #[error("配对链接的 target 地址无效")]
    InvalidTarget,
    #[error("配对链接的 peer 地址无效")]
    InvalidPeer,
}

/// Pull the first `aster://pair…` token out of a paste that may include banner text or whitespace.
pub fn extract_pair_link(input: &str) -> Option<&str> {
    let lower = input.to_ascii_lowercase();
    let start = lower.find("aster://pair")?;
    let rest = &input[start..];
    let end = rest
        .find(|c: char| c.is_whitespace() || c == '|' || c == '"' || c == '\'' || c == '>')
        .unwrap_or(rest.len());
    let token = rest[..end].trim_end_matches(['.', ',', ';', ')']);
    if token.len() < "aster://pair".len() {
        None
    } else {
        Some(token)
    }
}

/// Parse an `aster://pair?net=&secret=&peer=&target=` link, or a paste containing one.
pub fn parse_pair_link(input: &str) -> Result<PairParams, PairError> {
    let token = extract_pair_link(input).ok_or(PairError::NotFound)?;
    let url = Url::parse(token).map_err(|_| PairError::InvalidUrl)?;
    if !url.scheme().eq_ignore_ascii_case("aster") {
        return Err(PairError::InvalidUrl);
    }
    // `aster://pair?…` puts "pair" in the host; `aster:pair?…` would be a path-only typo we reject.
    let host_ok = url.host_str().is_some_and(|h| h.eq_ignore_ascii_case("pair"));
    if !host_ok {
        return Err(PairError::InvalidUrl);
    }

    let mut network_name = None;
    let mut network_secret = None;
    let mut peer_url = None;
    let mut target_raw = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "net" if network_name.is_none() => network_name = Some(value.into_owned()),
            "secret" if network_secret.is_none() => network_secret = Some(value.into_owned()),
            "peer" if peer_url.is_none() => peer_url = Some(value.into_owned()),
            "target" if target_raw.is_none() => target_raw = Some(value.into_owned()),
            _ => {}
        }
    }

    let network_name = required(network_name, "net")?;
    let network_secret = required(network_secret, "secret")?;
    let peer_url = required(peer_url, "peer")?;
    let target_raw = required(target_raw, "target")?;

    if network_name.is_empty() {
        return Err(PairError::MissingField("net"));
    }
    if network_secret.is_empty() {
        return Err(PairError::MissingField("secret"));
    }

    let peer_parsed = Url::parse(&peer_url).map_err(|_| PairError::InvalidPeer)?;
    if peer_parsed.scheme().is_empty() || peer_parsed.host_str().is_none() {
        return Err(PairError::InvalidPeer);
    }

    let target: SocketAddr = target_raw.parse().map_err(|_| PairError::InvalidTarget)?;

    Ok(PairParams {
        network_name,
        network_secret,
        peer_url,
        target,
    })
}

fn required(value: Option<String>, field: &'static str) -> Result<String, PairError> {
    value.filter(|s| !s.is_empty()).ok_or(PairError::MissingField(field))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};

    fn sample() -> &'static str {
        "aster://pair?net=aster-abc&secret=s3cret_value&peer=tcp://203.0.113.9:11010&target=10.144.144.1:8787"
    }

    #[test]
    fn parses_canonical_link() {
        let params = parse_pair_link(sample()).unwrap();
        assert_eq!(params.network_name, "aster-abc");
        assert_eq!(params.network_secret, "s3cret_value");
        assert_eq!(params.peer_url, "tcp://203.0.113.9:11010");
        assert_eq!(
            params.target,
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 144, 144, 1)), 8787)
        );
    }

    #[test]
    fn extracts_link_from_messy_paste() {
        let paste = "扫码或粘贴：\n  ASTER://pair?net=n&secret=s&peer=tcp://1.2.3.4:11010&target=10.144.144.1:8787  谢谢\n";
        let token = extract_pair_link(paste).unwrap();
        assert!(token.to_ascii_lowercase().starts_with("aster://pair"));
        let params = parse_pair_link(paste).unwrap();
        assert_eq!(params.network_name, "n");
        assert_eq!(params.peer_url, "tcp://1.2.3.4:11010");
    }

    #[test]
    fn decodes_query_escaping() {
        let link = "aster://pair?net=aster%2Dnet&secret=a%2Bb&peer=tcp://example.com:11010&target=10.144.144.1:8787";
        let params = parse_pair_link(link).unwrap();
        assert_eq!(params.network_name, "aster-net");
        assert_eq!(params.network_secret, "a+b");
    }

    #[test]
    fn rejects_missing_peer() {
        let err = parse_pair_link("aster://pair?net=n&secret=s&target=10.144.144.1:8787").unwrap_err();
        assert_eq!(err, PairError::MissingField("peer"));
        assert!(!format!("{err}").contains("s"));
    }

    #[test]
    fn rejects_plain_url() {
        assert_eq!(
            parse_pair_link("https://aster.example.com").unwrap_err(),
            PairError::NotFound
        );
    }

    #[test]
    fn rejects_invalid_target() {
        let err = parse_pair_link(
            "aster://pair?net=n&secret=s&peer=tcp://1.2.3.4:11010&target=not-an-addr",
        )
        .unwrap_err();
        assert_eq!(err, PairError::InvalidTarget);
    }
}
