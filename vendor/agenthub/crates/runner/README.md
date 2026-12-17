# AgentHub Runner (`agenthub-runner`)

本机唯一会话控制面（`agenthubd`），独占 `RemoteJournal`、单写者锁、`UsageIndexDb` 与 `~/.agenthub/plugins/`，提供 `:4200` 本机控制台、IPC v2 与主动出站 Remote v3 WSS。

## 常用命令

```bash
cargo run -p agenthub-runner -- web
cargo run -p agenthub-runner -- daemon --codex-shared
cargo run -p agenthub-runner -- --identity runner-identity.json remote-run --server wss://<gateway>/v3/remote/ws
cargo run -p agenthub-runner -- device init --identity runner-identity.json
```

## 验证

```bash
cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
```

详见 [ARCHITECTURE](../../docs/ARCHITECTURE.md)、[SYNC_PROTOCOL](../../docs/SYNC_PROTOCOL.md) 与 [PITFALLS](../../docs/PITFALLS.md)。
