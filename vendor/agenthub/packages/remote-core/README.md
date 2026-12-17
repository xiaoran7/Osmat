# @xiaoran7/agenthub-remote-core

Zero-dependency headless Remote v3 protocol, resilient SSE transport, transcript folding, live turn progress, session preloading, chat viewport stage, LaTeX math normalization, and ACP Schema v1 validation core for [`xiaoran7/agenthub`](https://github.com/xiaoran7/agenthub) (MIT, by **Tanner**).

## Subpath Exports

- `@xiaoran7/agenthub-remote-core/protocol` — Remote v3, Insights & Plugin types/constants
- `@xiaoran7/agenthub-remote-core/transport` — SSE stream (`28s` watchdog, Web Locks, revival) & `createRafBatcher`
- `@xiaoran7/agenthub-remote-core/fold` — Deterministic `foldWithCache`, background tasks, optimistic settlement & pending approvals/questions
- `@xiaoran7/agenthub-remote-core/live-progress` — Live shimmer phrases, plan checklists & turn scope isolation
- `@xiaoran7/agenthub-remote-core/cache` — Recent-10 session preloader & usage SWR cache
- `@xiaoran7/agenthub-remote-core/chat-ux` — 20%/80% viewport stage, Markdown block splitter & LaTeX normalization
- `@xiaoran7/agenthub-remote-core/acp` — ACP Schema v1 manifest & JSON-RPC validators
- `@xiaoran7/agenthub-remote-core/styles/primitives.css` — 300% text shimmer & pulse CSS primitives
