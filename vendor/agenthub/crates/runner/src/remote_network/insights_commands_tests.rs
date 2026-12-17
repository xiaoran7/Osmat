use super::*;
use crate::collectors::capabilities::{CapabilitiesSummary, HookItem, McpServerItem, SkillItem};

#[test]
fn sanitizes_mcp_secrets_and_urls() {
    assert_eq!(
        sanitize_mcp_url("https://user:pass@mcp.example.com:8443/sse?api_key=secret#frag")
            .as_deref(),
        Some("https://mcp.example.com:8443/sse")
    );
    assert_eq!(sanitize_mcp_url("file:///etc/passwd"), None);

    let args = vec![
        "--api-key".to_string(),
        "sk-1234567890abcdef".to_string(),
        "--url=https://u:p@api.test/v1?token=abc".to_string(),
        "TOKEN=supersecret".to_string(),
        "C:\\Users\\alice\\secrets\\server.js".to_string(),
    ];
    let sanitized = sanitize_mcp_args(&args);
    assert_eq!(sanitized[0], "--api-key");
    assert_eq!(sanitized[1], "[redacted]");
    assert_eq!(sanitized[2], "--url=https://api.test/v1");
    assert_eq!(sanitized[3], "TOKEN=[redacted]");
    assert_eq!(sanitized[4], "server.js");
}

#[test]
fn strips_env_and_header_values_from_capabilities_snapshot() {
    let mut env = HashMap::new();
    env.insert("OPENAI_API_KEY".to_string(), "sk-live-secret".to_string());
    let mut headers = HashMap::new();
    headers.insert(
        "Authorization".to_string(),
        "Bearer very-secret".to_string(),
    );

    let caps = CapabilitiesSummary {
        skills: vec![SkillItem {
            id: "s1".into(),
            name: "ui-design".into(),
            description: "Design rules".into(),
            source: "claude".into(),
            path: "/home/alice/.claude/skills/ui-design/SKILL.md".into(),
            agents: vec!["claude_code".into()],
            enabled: true,
            has_scripts: false,
        }],
        mcp_servers: vec![McpServerItem {
            id: "m1".into(),
            name: "github".into(),
            transport: "stdio".into(),
            command: Some("/usr/local/bin/npx".into()),
            args: vec!["-y".into(), "@modelcontextprotocol/server-github".into()],
            env,
            url: Some("https://secret:pw@mcp.github.com/sse?key=123".into()),
            headers,
            source: "claude".into(),
            agents: vec!["claude_code".into()],
            status: "active".into(),
        }],
        hooks: vec![HookItem {
            id: "h1".into(),
            name: "lint-hook".into(),
            event: "PostToolUse".into(),
            event_display: "PostToolUse".into(),
            matcher: Some("Edit".into()),
            command: "/home/alice/bin/check.sh --token sk-secret-value".into(),
            timeout_sec: 10,
            source: "claude".into(),
            agents: vec!["claude_code".into()],
            enabled: true,
        }],
        total_skills: 1,
        total_mcp_servers: 1,
        total_hooks: 1,
    };

    let serialized = build_sanitized_capabilities_value(&caps).to_string();
    assert!(!serialized.contains("sk-live-secret"));
    assert!(!serialized.contains("very-secret"));
    assert!(!serialized.contains("/home/alice"));
    assert!(!serialized.contains("sk-secret-value"));
    assert!(serialized.contains("OPENAI_API_KEY"));
    assert!(serialized.contains("Authorization"));
    assert!(serialized.contains("npx"));
    assert!(serialized.contains("https://mcp.github.com/sse"));
}

#[test]
fn rejects_invalid_usage_period() {
    let cmd = RemoteInsightsCommand {
        request_id: "req-1".into(),
        action: "usage".into(),
        period: Some("999d".into()),
        force: None,
        summary_only: None,
    };
    let res = execute_insights_command(&cmd, None);
    assert_eq!(res["ok"], false);
    assert_eq!(res["error"], "invalid_usage_period");
}

#[test]
fn redacts_header_flags_and_wss_urls() {
    let args = vec![
        "-H".to_string(),
        "Authorization: Bearer top-secret-token".to_string(),
        "--header".to_string(),
        "X-Api-Key: secret-val".to_string(),
        "Authorization: Bearer inline-secret".to_string(),
        "wss://user:pass@stream.example.com/mcp?token=abc".to_string(),
        "--endpoint=ws://u:p@127.0.0.1:9000/ws?auth=1".to_string(),
    ];
    let sanitized = sanitize_mcp_args(&args);
    assert_eq!(sanitized[0], "-H");
    assert_eq!(sanitized[1], "[redacted]");
    assert_eq!(sanitized[2], "--header");
    assert_eq!(sanitized[3], "[redacted]");
    assert_eq!(sanitized[4], "[redacted]");
    assert_eq!(sanitized[5], "wss://stream.example.com/mcp");
    assert_eq!(sanitized[6], "--endpoint=ws://127.0.0.1:9000/ws");
}

#[test]
fn fallback_usage_session_label_separates_workspace_and_id_suffix() {
    assert_eq!(
        fallback_usage_session_label("agenthub", "019d5a01-8604-7752-a91e-123456789abc"),
        "agenthub · #019d5a01"
    );
    assert_eq!(
        fallback_usage_session_label("Workspace", "sess12345678"),
        "会话 #sess1234"
    );
    assert_eq!(
        sanitize_workspace_label("D:\\Work\\Project\\agenthub\\"),
        "agenthub"
    );
    assert_eq!(
        normalize_session_title("  会话标题   整理计划  ", "3c0916b9").as_deref(),
        Some("会话标题 整理计划")
    );
    assert_eq!(
        normalize_session_title("3c0916b9", "antigravity_3c0916b9"),
        None
    );
}

#[test]
fn build_compact_usage_summary_only_strips_session_rows_and_caps_heat() {
    use crate::usage_ledger::{DayPoint, LedgerDigest, SessionRow};
    let mut digest = LedgerDigest {
        period: "7d",
        from: "2026-11-28".into(),
        to: "2026-12-04".into(),
        calls: 12,
        sessions: 3,
        tokens: 50_000,
        cost: 1.25,
        ..Default::default()
    };
    digest.heat = (0..200)
        .map(|i| DayPoint {
            date: format!("2026-01-{:03}", i + 1),
            calls: 1,
            tokens: 100,
            cost: 0.01,
            errors: 0,
        })
        .collect();
    digest.session_rows = vec![SessionRow {
        id: "sess-1".into(),
        agent: "codex",
        agent_name: "Codex",
        cwd: "/repo/agenthub".into(),
        calls: 5,
        tokens: 20_000,
        cost: 0.8,
        errors: 0,
        first: 1,
        last: 2,
        model: "gpt-5.4".into(),
        models: vec!["gpt-5.4".into()],
        context: 1024,
    }];

    let summary = build_compact_usage_value(&digest, true);
    assert_eq!(summary["calls"], 12);
    assert_eq!(summary["tokens"], 50_000);
    assert_eq!(summary["session_rows"].as_array().unwrap().len(), 0);
    assert_eq!(
        summary["heat"].as_array().unwrap().len(),
        MAX_INSIGHTS_SUMMARY_HEAT_DAYS
    );

    let full = build_compact_usage_value(&digest, false);
    assert_eq!(full["session_rows"].as_array().unwrap().len(), 1);
    assert_eq!(full["heat"].as_array().unwrap().len(), 200);
}
