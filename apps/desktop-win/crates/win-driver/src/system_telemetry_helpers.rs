// Author: Tanner
// Osmat — Pure OS-independent helpers for Win32 system telemetry (`system_telemetry_helpers.rs`).
// Keeps URL sanitization and Win32 tick-delta math testable and keeps `system_telemetry.rs` concise.

const BLOCKED_PUBLIC_RELAY_SUFFIXES: &[&str] = &[
    "1kb.ren",
    "openuu.org",
    "iroh.network",
    "iroh.link",
    "iroh.computer",
    "n0.computer",
    "stun.l.google.com",
    "stun.cloudflare.com",
];

fn is_valid_ascii_port(port: &str) -> bool {
    !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|p| p > 0)
}

pub fn sanitize_openuu_endpoint_url(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    if raw.bytes().any(|b| b < 0x20 || b == 0x7F) {
        return None;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let scheme_end = if lower.starts_with("https://") {
        8
    } else if lower.starts_with("http://") {
        7
    } else if lower.starts_with("wss://") {
        6
    } else if lower.starts_with("ws://") {
        5
    } else {
        return None;
    };
    let no_query = trimmed.split(&['?', '#'][..]).next().unwrap_or(trimmed);
    let rest = &no_query[scheme_end..];
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty()
        || !authority.is_ascii()
        || authority.contains('@')
        || authority.contains('\\')
        || authority.contains('%')
    {
        return None;
    }

    if let Some(inner) = authority.strip_prefix('[') {
        let (host, after) = inner.split_once(']')?;
        if !after.is_empty() {
            let port = after.strip_prefix(':')?;
            if !is_valid_ascii_port(port) {
                return None;
            }
        }
        if host.is_empty()
            || !host.contains(':')
            || host.starts_with('.')
            || host.contains("..")
            || !host
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        {
            return None;
        }
    } else {
        let (host, port) = match authority.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        };
        if let Some(port) = port {
            if !is_valid_ascii_port(port) {
                return None;
            }
        }
        let host_lower = host.to_ascii_lowercase();
        if host_lower.is_empty()
            || host_lower.starts_with('.')
            || host_lower.contains("..")
            || !host_lower
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.')
        {
            return None;
        }
        let host_clean = host_lower.strip_suffix('.').unwrap_or(&host_lower);
        if host_clean.is_empty()
            || BLOCKED_PUBLIC_RELAY_SUFFIXES.iter().any(|b| {
                host_clean == *b
                    || host_clean
                        .strip_suffix(b)
                        .is_some_and(|prefix| prefix.ends_with('.'))
            })
        {
            return None;
        }
    }

    Some(no_query.trim_end_matches('/').to_string())
}

pub(crate) fn compute_activity_from_ticks(
    now_ms: u64,
    last_input_dw_time: u32,
) -> (&'static str, u64) {
    let delta_ms = if now_ms < 0x1_0000_0000 {
        now_ms.saturating_sub(last_input_dw_time as u64)
    } else {
        let wrapped = (now_ms as u32).wrapping_sub(last_input_dw_time);
        if (wrapped as i32) < 0 {
            0
        } else {
            wrapped as u64
        }
    };
    let idle_secs = delta_ms / 1000;
    let state = if idle_secs < 300 { "active" } else { "idle" };
    (state, idle_secs)
}

pub(crate) fn resolve_activity_for_session(
    input_ticks: Option<(u64, u32)>,
    session_away: bool,
) -> (&'static str, Option<u64>) {
    let computed = input_ticks.map(|(now_ms, last_input_dw_time)| {
        compute_activity_from_ticks(now_ms, last_input_dw_time)
    });
    if session_away {
        return ("idle", computed.map(|(_, idle_secs)| idle_secs));
    }
    match computed {
        Some((state, idle_secs)) => (state, Some(idle_secs)),
        None => ("unknown", None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_openuu_endpoint_url_enforces_blocklist_credentials_and_formats() {
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://coord.example.com/")),
            Some("https://coord.example.com".to_string())
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("http://100.64.0.42:3340/?token=leak#frag")),
            Some("http://100.64.0.42:3340".to_string())
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("WSS://[::1]:8443/ws/")),
            Some("WSS://[::1]:8443/ws".to_string())
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://[2001:db8::1]/api/")),
            Some("https://[2001:db8::1]/api".to_string())
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://[::ffff:192.0.2.128]:443/relay")),
            Some("https://[::ffff:192.0.2.128]:443/relay".to_string())
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("https://xn--example-9db.com/api/")),
            Some("https://xn--example-9db.com/api".to_string())
        );
        assert_eq!(
            sanitize_openuu_endpoint_url(Some("ws://relay.internal.local.:9000/")),
            Some("ws://relay.internal.local.:9000".to_string())
        );

        for blocked in [
            "https://1kb.ren",
            "https://relay.1kb.ren:443/",
            "https://openuu.org",
            "https://sub.openuu.org/api",
            "https://iroh.network",
            "https://n1.iroh.link",
            "https://node.iroh.computer",
            "https://relay.n0.computer",
            "https://stun.l.google.com:19302",
            "https://edge.stun.cloudflare.com",
            "HTTPS://RELAY.1KB.REN.",
            "https://user:pass@coord.example.com",
            "http://token@100.64.0.42:3340",
            "file:///C:/Windows/System32",
            "http://[::1",
            "https://relay.1kb.ren\t/api",
            "https://1kb.\tren/",
            "https://openuu.org\r\n/coord",
            "https://coord.example.com/a b",
            "https://coord.example.com/\x00",
            "https://coord.example.com/\x7f",
            // Percent-encoded host obfuscation
            "https://1kb%2eren",
            "https://relay.openuu%2eorg/api",
            "https://1kb%2Eren:443/",
            "https://[::1%25eth0]:8443/",
            // Non-ASCII and Unicode dot variants
            "https://1kb\u{3002}ren",
            "https://1kb\u{FF0E}ren",
            "https://1kb\u{FF61}ren",
            "https://relay.openuu\u{3002}org/api",
            "https://例え.jp/",
            // Empty labels, leading dots, invalid ports, malformed brackets
            "https://.coord.example.com",
            "https://coord..example.com",
            "https://1kb.ren..",
            "https://.",
            "https://coord.example.com:",
            "https://coord.example.com:abc",
            "https://coord.example.com:+443",
            "https://coord.example.com:0",
            "https://coord.example.com:70000",
            "https://coord.example.com:443:8443",
            "https://[::1]:",
            "https://[::1]:abc",
            "https://[1kb.ren]/api",
            "https://[cafe.babe]/api",
            "https://::1/api",
        ] {
            assert_eq!(
                sanitize_openuu_endpoint_url(Some(blocked)),
                None,
                "should reject {blocked}"
            );
        }
        let too_long = format!("https://coord.example.com/{}", "a".repeat(240));
        assert_eq!(sanitize_openuu_endpoint_url(Some(&too_long)), None);
    }

    #[test]
    fn compute_activity_from_ticks_clamps_forward_skew_and_handles_rollover() {
        // Normal active and idle threshold boundaries (< 300s active, >= 300s idle)
        assert_eq!(compute_activity_from_ticks(10_000, 5_000), ("active", 5));
        assert_eq!(compute_activity_from_ticks(300_000, 1_000), ("active", 299));
        assert_eq!(compute_activity_from_ticks(300_000, 0), ("idle", 300));

        // Forward Win32 tick skew before 49.7-day rollover clamps to 0s active
        assert_eq!(compute_activity_from_ticks(10_000, 10_016), ("active", 0));
        assert_eq!(compute_activity_from_ticks(0, 50), ("active", 0));

        // True 32-bit rollover after 49.7 days preserves elapsed idle delta
        assert_eq!(
            compute_activity_from_ticks(0x1_0000_0100, 0xFFFF_FF00),
            ("active", 0)
        );
        assert_eq!(
            compute_activity_from_ticks(0x1_0004_93E0, 0xFFFF_F000),
            ("idle", 304)
        );

        // Forward Win32 tick skew after 49.7-day rollover clamps to 0s active
        assert_eq!(
            compute_activity_from_ticks(0x1_0000_2710, 10_016),
            ("active", 0)
        );
        assert_eq!(
            compute_activity_from_ticks(0x1_0000_0000, 16),
            ("active", 0)
        );
    }

    #[test]
    fn resolve_activity_for_session_gates_locked_and_disconnected_without_faking_idle_secs() {
        #[derive(Clone, Copy)]
        enum SessionKind {
            Ready,
            Locked,
            Disconnected,
            Unknown,
        }
        let is_away = |s: SessionKind| matches!(s, SessionKind::Locked | SessionKind::Disconnected);

        // Ready & Unknown preserve GetLastInputInfo classification (< 300s active, >= 300s idle, None -> unknown)
        for session in [SessionKind::Ready, SessionKind::Unknown] {
            let away = is_away(session);
            assert_eq!(
                resolve_activity_for_session(Some((15_000, 0)), away),
                ("active", Some(15))
            );
            assert_eq!(
                resolve_activity_for_session(Some((300_000, 1_000)), away),
                ("active", Some(299))
            );
            assert_eq!(
                resolve_activity_for_session(Some((300_000, 0)), away),
                ("idle", Some(300))
            );
            assert_eq!(resolve_activity_for_session(None, away), ("unknown", None));
            // Rollover and forward skew preserved
            assert_eq!(
                resolve_activity_for_session(Some((0x1_0000_0100, 0xFFFF_FF00)), away),
                ("active", Some(0))
            );
            assert_eq!(
                resolve_activity_for_session(Some((0x1_0004_93E0, 0xFFFF_F000)), away),
                ("idle", Some(304))
            );
            assert_eq!(
                resolve_activity_for_session(Some((10_000, 10_016)), away),
                ("active", Some(0))
            );
        }

        // Locked & Disconnected immediately report "idle" even when idle_secs < 300,
        // preserving real idle_secs or None if GetLastInputInfo fails.
        for session in [SessionKind::Locked, SessionKind::Disconnected] {
            let away = is_away(session);
            assert_eq!(
                resolve_activity_for_session(Some((15_000, 0)), away),
                ("idle", Some(15))
            );
            assert_eq!(
                resolve_activity_for_session(Some((300_000, 1_000)), away),
                ("idle", Some(299))
            );
            assert_eq!(
                resolve_activity_for_session(Some((300_000, 0)), away),
                ("idle", Some(300))
            );
            assert_eq!(resolve_activity_for_session(None, away), ("idle", None));
            // Rollover and forward skew still clamp/preserve real elapsed seconds under away state
            assert_eq!(
                resolve_activity_for_session(Some((0x1_0000_0100, 0xFFFF_FF00)), away),
                ("idle", Some(0))
            );
            assert_eq!(
                resolve_activity_for_session(Some((0x1_0004_93E0, 0xFFFF_F000)), away),
                ("idle", Some(304))
            );
            assert_eq!(
                resolve_activity_for_session(Some((10_000, 10_016)), away),
                ("idle", Some(0))
            );
        }
    }
}
