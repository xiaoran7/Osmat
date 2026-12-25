# Osmat agent harness: model-led and guarded execution

[Osmat](../README.md) includes its own agent runtime for Android and desktop. It uses a configurable model service, exposes host-specific tools and manages conversation history. An external coding agent connected through AgentHub keeps its own runtime rather than being silently replaced by Osmat's harness.

## Execution modes

Osmat's default automatic mode is the Pi-inspired `pi-sovereign` loop. The model chooses its actions, tool discovery, delegation and when to finish within the host's permissions and workspace boundaries.

| Mode | Intended use |
| --- | --- |
| `pi-sovereign` | Model-led execution with a small initial tool set, on-demand discovery and explicit checkpoints. |
| `omo-guarded` | Desktop tasks that benefit from additional edit and completion checks. |
| `omo-dag` | Desktop workflows with multi-model task dependencies, bounded concurrency and escalation. |

Guarded and DAG modes are explicit options, not a claim that Osmat automatically chooses the ideal execution policy for every task. Android's explicit OMO modes enable a narrower set of safeguards; they are not equivalent to the full desktop DAG implementation.

## Tools and context

- Initial tools cover file operations, shell, memory, context checkpoints and tool search. Device tools and other capabilities depend on the host.
- The system prompt has stable instructions, environment context and session context. Tools are discovered and appended as needed.
- Context checkpoints preserve a bounded account of the task and allow older tool outputs to be folded or recalled. The user can select compaction thresholds or let the model choose when to compact.
- Workspace memory is optional and editable. Automatic memory consolidation is off by default.
- The runtime supports Anthropic Messages, OpenAI Responses, Chat Completions and Gemini protocol paths. Provider-reported cache usage is displayed when available.

Implementation details and the explicit control-mode limitations are documented in [Osmat agent execution, memory and context](03-ADAPTIVE-HARNESS.md).

## Evaluating a harness

A useful comparison holds the model, provider, repository revision, task instructions and permission policy constant, then varies the execution mode. Record whether the task actually completes, the test outcome, elapsed time, provider-reported tokens/cache usage and tool calls. Repeat tasks rather than comparing a single favorable run.

No universal token-cost, speed or success-rate improvement is claimed here without measured results. The best execution mode depends on the task and configured model.

[Back to Osmat](../README.md) | [简体中文](../README_CN.md)
