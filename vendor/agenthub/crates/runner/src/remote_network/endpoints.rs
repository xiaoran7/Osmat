use super::*;

/// Transport tier classified from the Gateway endpoint host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TransportKind {
    Loopback,
    Lan,
    Tailnet,
    Relay,
}

impl TransportKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Loopback => "loopback",
            Self::Lan => "lan",
            Self::Tailnet => "tailnet",
            Self::Relay => "relay",
        }
    }
}

pub(crate) fn classify_endpoint(url_str: &str) -> TransportKind {
    let Ok(parsed) = url::Url::parse(url_str) else {
        return TransportKind::Relay;
    };
    let Some(host) = parsed.host_str() else {
        return TransportKind::Relay;
    };
    let unwrapped = host
        .trim()
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host.trim());
    if let Ok(ip) = unwrapped.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                let octets = v4.octets();
                if v4.is_loopback() {
                    TransportKind::Loopback
                } else if octets[0] == 100 && (64..=127).contains(&octets[1]) {
                    TransportKind::Tailnet
                } else if v4.is_private() || v4.is_link_local() {
                    TransportKind::Lan
                } else {
                    TransportKind::Relay
                }
            }
            std::net::IpAddr::V6(v6) => {
                if v6.is_loopback() {
                    TransportKind::Loopback
                } else if let Some(mapped) = v6.to_ipv4_mapped() {
                    let octets = mapped.octets();
                    if mapped.is_loopback() {
                        TransportKind::Loopback
                    } else if octets[0] == 100 && (64..=127).contains(&octets[1]) {
                        TransportKind::Tailnet
                    } else if mapped.is_private() || mapped.is_link_local() {
                        TransportKind::Lan
                    } else {
                        TransportKind::Relay
                    }
                } else {
                    let seg0 = v6.segments()[0];
                    // Tailscale IPv6 ULA prefix fd7a:115c:a1e0::/48
                    if v6.segments()[0] == 0xfd7a
                        && v6.segments()[1] == 0x115c
                        && v6.segments()[2] == 0xa1e0
                    {
                        TransportKind::Tailnet
                    } else if (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80 {
                        TransportKind::Lan
                    } else {
                        TransportKind::Relay
                    }
                }
            }
        };
    }
    let lower = unwrapped.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") {
        TransportKind::Loopback
    } else if lower.ends_with(".ts.net") {
        TransportKind::Tailnet
    } else if lower.ends_with(".local") || (!lower.contains('.') && !lower.contains(':')) {
        TransportKind::Lan
    } else {
        TransportKind::Relay
    }
}

/// Ordered candidate Gateway endpoints for automatic multi-path failover
/// (e.g. Tailnet/LAN direct primary -> public HTTPS/WSS relay fallback).
#[derive(Debug, Clone)]
pub(crate) struct RemoteEndpoints {
    candidates: Vec<String>,
    cursor: usize,
}

impl RemoteEndpoints {
    pub(crate) fn from_primary_and_fallbacks(primary: &str, fallbacks: &[String]) -> Result<Self> {
        let mut candidates = Vec::with_capacity(1 + fallbacks.len());
        candidates.push(validate_server(primary)?);
        for raw in fallbacks {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            match validate_server(trimmed) {
                Ok(validated) => {
                    if !candidates.contains(&validated) {
                        candidates.push(validated);
                    }
                }
                Err(err) => {
                    eprintln!("[Runner] Ignoring invalid fallback gateway URL '{trimmed}': {err}");
                }
            }
        }
        Ok(Self {
            candidates,
            cursor: 0,
        })
    }

    pub(crate) fn current(&self) -> &str {
        &self.candidates[self.cursor]
    }

    pub(crate) fn primary(&self) -> &str {
        &self.candidates[0]
    }

    pub(crate) fn is_primary(&self) -> bool {
        self.cursor == 0
    }

    pub(crate) fn has_fallbacks(&self) -> bool {
        self.candidates.len() > 1
    }

    pub(crate) fn current_kind(&self) -> TransportKind {
        classify_endpoint(self.current())
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.candidates.len()
    }

    /// Uses a tighter TCP connect timeout for private/Tailnet/LAN hops when a
    /// fallback exists, so an offline Tailnet fails over quickly to public relay.
    pub(crate) fn connect_timeout(&self) -> Duration {
        if self.candidates.len() > 1
            && matches!(
                self.current_kind(),
                TransportKind::Tailnet | TransportKind::Lan | TransportKind::Loopback
            )
        {
            Duration::from_secs(4)
        } else {
            Duration::from_secs(10)
        }
    }

    /// Advances to the next candidate endpoint. Returns `true` when the rotation
    /// wrapped back to index `0` (meaning a full pass across all paths failed).
    pub(crate) fn advance_on_failure(&mut self) -> bool {
        if self.candidates.len() <= 1 {
            return true;
        }
        self.cursor = (self.cursor + 1) % self.candidates.len();
        self.cursor == 0
    }

    /// Resets preference back to the primary endpoint after a healthy session ends.
    pub(crate) fn reset_to_primary(&mut self) {
        self.cursor = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_tailnet_lan_loopback_and_relay_endpoints() {
        assert_eq!(
            classify_endpoint("wss://host.tailnet.ts.net/v3/remote/ws"),
            TransportKind::Tailnet
        );
        assert_eq!(
            classify_endpoint("ws://100.64.12.34:3101/v3/remote/ws"),
            TransportKind::Tailnet
        );
        assert_eq!(
            classify_endpoint("ws://192.168.1.50:3101/v3/remote/ws"),
            TransportKind::Lan
        );
        assert_eq!(
            classify_endpoint("ws://workstation.local:3101/v3/remote/ws"),
            TransportKind::Lan
        );
        assert_eq!(
            classify_endpoint("ws://127.0.0.1:3101/v3/remote/ws"),
            TransportKind::Loopback
        );
        assert_eq!(
            classify_endpoint("wss://gateway.example.com/v3/remote/ws"),
            TransportKind::Relay
        );
    }

    #[test]
    fn remote_endpoints_deduplicate_and_rotate_cleanly() {
        let mut endpoints = RemoteEndpoints::from_primary_and_fallbacks(
            "https://host.tailnet.ts.net",
            &[
                "https://host.tailnet.ts.net".into(),
                "http://public-cleartext.example.com".into(), // rejected by TLS rule
                "https://gateway.example.com".into(),
            ],
        )
        .unwrap();
        assert_eq!(endpoints.len(), 2);
        assert_eq!(endpoints.current_kind(), TransportKind::Tailnet);
        assert_eq!(endpoints.connect_timeout(), Duration::from_secs(4));

        assert!(!endpoints.advance_on_failure());
        assert_eq!(endpoints.current_kind(), TransportKind::Relay);
        assert_eq!(endpoints.connect_timeout(), Duration::from_secs(10));

        assert!(endpoints.advance_on_failure());
        assert_eq!(endpoints.current_kind(), TransportKind::Tailnet);
    }
}
