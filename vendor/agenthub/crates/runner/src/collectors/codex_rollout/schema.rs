use serde::{Deserialize, Serialize};

use super::super::{JsonOptMap, JsonOptStr, JsonOptU64};

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RolloutUsage {
    pub(super) input_tokens: JsonOptU64,
    pub(super) output_tokens: JsonOptU64,
    pub(super) cached_input_tokens: JsonOptU64,
    pub(super) cache_read_input_tokens: JsonOptU64,
    pub(super) cache_write_input_tokens: JsonOptU64,
    pub(super) cache_creation_input_tokens: JsonOptU64,
    pub(super) reasoning_output_tokens: JsonOptU64,
    pub(super) total_tokens: JsonOptU64,
}

impl RolloutUsage {
    pub(super) fn raw_tuple(&self) -> (u64, u64, u64, u64) {
        let input = self.input_tokens.0.unwrap_or(0);
        let output = self
            .output_tokens
            .0
            .unwrap_or(0)
            .max(self.reasoning_output_tokens.0.unwrap_or(0));
        let cached = self
            .cached_input_tokens
            .0
            .or(self.cache_read_input_tokens.0)
            .unwrap_or(0);
        let cw = self
            .cache_write_input_tokens
            .0
            .or(self.cache_creation_input_tokens.0)
            .unwrap_or(0);
        (input, output, cached, cw)
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RolloutTokenInfo {
    pub(super) model_context_window: JsonOptU64,
    pub(super) last_token_usage: JsonOptMap<RolloutUsage>,
    pub(super) total_token_usage: JsonOptMap<RolloutUsage>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RolloutProvenance<'a> {
    #[serde(borrow)]
    pub(super) model: JsonOptStr<'a>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RolloutBaseInstructions<'a> {
    #[serde(borrow)]
    pub(super) provenance: JsonOptMap<RolloutProvenance<'a>>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RolloutThreadSettings<'a> {
    #[serde(borrow)]
    pub(super) model: JsonOptStr<'a>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RolloutCompactUsageRecord<'a> {
    pub(super) usage: JsonOptMap<RolloutUsage>,
    #[serde(borrow)]
    pub(super) response_id: JsonOptStr<'a>,
    pub(super) thread_token_usage: JsonOptMap<RolloutUsage>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RolloutContentPart<'a> {
    #[serde(rename = "type", borrow)]
    pub(super) kind: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) text: JsonOptStr<'a>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RolloutPayload<'a> {
    #[serde(rename = "type", borrow)]
    pub(super) kind: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) id: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) session_id: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) cwd: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) model: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) effort: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) reasoning_effort: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) role: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) message: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) text: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) response_id: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) base_instructions: JsonOptMap<RolloutBaseInstructions<'a>>,
    #[serde(borrow)]
    pub(super) thread_settings: JsonOptMap<RolloutThreadSettings<'a>>,
    pub(super) info: JsonOptMap<RolloutTokenInfo>,
    pub(super) usage: JsonOptMap<RolloutUsage>,
    pub(super) thread_token_usage: JsonOptMap<RolloutUsage>,
    #[serde(borrow)]
    pub(super) latest_token_usage_record: JsonOptMap<Box<RolloutCompactUsageRecord<'a>>>,
    pub(super) model_context_window: JsonOptU64,
    #[serde(borrow)]
    pub(super) content: Option<Vec<RolloutContentPart<'a>>>,
    pub(super) source: Option<serde_json::Value>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RolloutLine<'a> {
    #[serde(rename = "type", borrow)]
    pub(super) kind: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) timestamp: JsonOptStr<'a>,
    #[serde(borrow)]
    pub(super) payload: JsonOptMap<RolloutPayload<'a>>,
}

/// Subagent session spawned from a parent Codex multi-agent conversation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CodexSubagentEntry {
    pub id: String,
    #[serde(default)]
    pub provider_session_id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub parent: String,
    #[serde(default)]
    pub depth: u32,
    #[serde(default)]
    pub execution_state: String,
    #[serde(default)]
    pub is_running: bool,
    pub last_activity_at_ms: i64,
    pub model: Option<String>,
    #[serde(default)]
    pub input_tokens: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub cache_write_tokens: u64,
    #[serde(default)]
    pub total_tokens: u64,
    pub request_count: u64,
}
