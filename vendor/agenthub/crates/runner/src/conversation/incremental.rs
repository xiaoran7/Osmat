use super::*;
use std::collections::HashSet;
use std::io::Write;

const HEAD_SAMPLE_BYTES: usize = 128;

/// Zero-allocation writer that only counts serialized UTF-8 JSON bytes.
struct CountingWriter(usize);

impl Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub(crate) fn json_serialized_len(value: &Value) -> usize {
    let mut counter = CountingWriter(0);
    if serde_json::to_writer(&mut counter, value).is_ok() {
        counter.0
    } else {
        MAX_CONVERSATION_RESPONSE_BYTES
    }
}

/// Fast zero-DOM filter that skips JSONL lines guaranteed to produce zero
/// conversation items (e.g. Claude `file-history-snapshot`/`summary`/`queue-operation`
/// or Codex `token_count`/`turn_context` metadata frames), avoiding expensive
/// `serde_json::Value` tree construction on multi-MB transcripts.
pub(crate) fn should_skip_raw_transcript_line(line: &str) -> bool {
    use memchr::memmem::Finder;
    static TYPE_FINDER: OnceLock<Finder<'static>> = OnceLock::new();
    static SIDECHAIN_FINDER: OnceLock<Finder<'static>> = OnceLock::new();
    static COMPACT_FINDER: OnceLock<Finder<'static>> = OnceLock::new();
    static TRANSCRIPT_ONLY_FINDER: OnceLock<Finder<'static>> = OnceLock::new();

    let bytes = line.as_bytes();
    if bytes.len() < 16 || bytes[0] != b'{' {
        return false;
    }
    let type_finder = TYPE_FINDER.get_or_init(|| Finder::new(b"\"type\":\""));
    let mut saw_skippable_type = false;
    let mut saw_message_type = false;
    let mut saw_meta_or_step = false;
    let mut offset = 0usize;
    while let Some(rel) = type_finder.find(&bytes[offset..]) {
        let val_start = offset + rel + 8;
        let rest = &bytes[val_start..];
        if rest.starts_with(b"file-history-snapshot\"")
            || rest.starts_with(b"queue-operation\"")
            || rest.starts_with(b"summary\"")
            || rest.starts_with(b"token_count\"")
            || rest.starts_with(b"turn_context\"")
        {
            saw_skippable_type = true;
        } else if rest.starts_with(b"session_meta\"") {
            saw_meta_or_step = true;
            break;
        } else if rest.starts_with(b"user\"")
            || rest.starts_with(b"assistant\"")
            || rest.starts_with(b"message\"")
            || rest.starts_with(b"user_message\"")
            || rest.starts_with(b"agent_message\"")
            || rest.starts_with(b"function_call")
            || rest.starts_with(b"custom_tool_call")
            || rest.starts_with(b"reasoning\"")
            || rest.starts_with(b"text\"")
            || rest.starts_with(b"tool_use\"")
            || rest.starts_with(b"tool_result\"")
        {
            saw_message_type = true;
        }
        offset = val_start;
    }
    if saw_meta_or_step {
        return false;
    }
    // Single-pass zero-DOM fast skip: line only declares skippable metadata type(s)
    // and never declares a user/assistant/message/tool/session_meta type.
    if saw_skippable_type
        && !saw_message_type
        && memchr::memmem::find(bytes, b"\"stepType\"").is_none()
        && memchr::memmem::find(bytes, b"\"step_type\"").is_none()
    {
        return true;
    }
    // Only invoke lightweight zero-DOM serde precheck if sidechain/compact/mixed flags appear.
    let has_hint = saw_skippable_type
        || SIDECHAIN_FINDER
            .get_or_init(|| Finder::new(b"\"isSidechain\""))
            .find(bytes)
            .is_some()
        || COMPACT_FINDER
            .get_or_init(|| Finder::new(b"\"isCompactSummary\""))
            .find(bytes)
            .is_some()
        || TRANSCRIPT_ONLY_FINDER
            .get_or_init(|| Finder::new(b"\"isVisibleInTranscriptOnly\""))
            .find(bytes)
            .is_some();
    if !has_hint {
        return false;
    }

    #[derive(serde::Deserialize)]
    struct PayloadPrecheck<'a> {
        #[serde(borrow, rename = "type")]
        kind: Option<std::borrow::Cow<'a, str>>,
    }
    #[derive(serde::Deserialize)]
    struct LinePrecheck<'a> {
        #[serde(borrow, rename = "type")]
        kind: Option<std::borrow::Cow<'a, str>>,
        #[serde(borrow)]
        payload: Option<PayloadPrecheck<'a>>,
        #[serde(rename = "isSidechain")]
        is_sidechain: Option<bool>,
        #[serde(rename = "isCompactSummary")]
        is_compact_summary: Option<bool>,
        #[serde(rename = "isVisibleInTranscriptOnly")]
        is_visible_in_transcript_only: Option<bool>,
    }

    let Ok(pre) = serde_json::from_str::<LinePrecheck<'_>>(line) else {
        return false;
    };
    if pre.is_sidechain == Some(true)
        || pre.is_compact_summary == Some(true)
        || pre.is_visible_in_transcript_only == Some(true)
    {
        return true;
    }
    if matches!(
        pre.kind.as_deref(),
        Some("summary" | "file-history-snapshot" | "queue-operation")
    ) {
        return true;
    }
    matches!(
        pre.payload.as_ref().and_then(|p| p.kind.as_deref()),
        Some("turn_context" | "token_count")
    )
}

/// Incremental parsing state kept for an active single-file JSONL transcript
/// so live appends read only the newly written tail bytes instead of re-reading
/// and re-parsing the entire multi-MB history on every poll.
pub(crate) struct IncrementalTranscriptState {
    pub(crate) path: PathBuf,
    pub(crate) offset: u64,
    pub(crate) head_sample: Vec<u8>,
    pub(crate) all_have_timestamps: bool,
    pub(crate) last_timestamp: Option<String>,
    pub(crate) omitted: bool,
    pub(crate) items: Vec<Value>,
    pub(crate) item_sizes: Vec<usize>,
    pub(crate) claude_trackers: super::claude::ClaudeTranscriptTrackers,
    pub(crate) codex_call_map: HashMap<String, usize>,
    pub(crate) codex_final: Option<String>,
    pub(crate) codex_turn: Option<String>,
    pub(crate) seen_uuids: HashSet<String>,
}

pub(crate) fn read_head_sample(path: &Path) -> Option<Vec<u8>> {
    let mut file = fs::File::open(path).ok()?;
    let mut buf = vec![0u8; HEAD_SAMPLE_BYTES];
    let n = file.read(&mut buf).ok()?;
    buf.truncate(n);
    Some(buf)
}

pub(crate) fn process_record_into_items(
    value: &Value,
    claude_trackers: &mut super::claude::ClaudeTranscriptTrackers,
    codex_call_map: &mut HashMap<String, usize>,
    codex_final: &mut Option<String>,
    codex_turn: &mut Option<String>,
    items: &mut Vec<Value>,
    item_sizes: &mut Vec<usize>,
) {
    if value["type"] == "compacted" {
        if let Some(answer) = codex_final.take()
            && let Some(summary) = value.pointer("/payload/message").and_then(Value::as_str)
            && let Some(prefix) = summary.trim_end().strip_suffix(&answer)
            && (prefix.is_empty() || prefix.ends_with('\n'))
        {
            items.pop();
            item_sizes.pop();
        }
        return;
    }
    if matches!(
        value["payload"]["type"].as_str(),
        Some("task_started" | "task_complete" | "turn_aborted")
    ) {
        if codex_final.is_some()
            && value["payload"]["type"] == "task_complete"
            && let Some(duration) = value["payload"]["duration_ms"].as_u64()
            && let (Some(answer), Some(size)) = (items.last_mut(), item_sizes.last_mut())
        {
            answer["duration_ms"] = json!(duration);
            *size = json_serialized_len(answer) + 1;
        }
        *codex_final = None;
        *codex_turn = if value["payload"]["type"] == "task_started" {
            value["payload"]["turn_id"].as_str().map(str::to_owned)
        } else {
            None
        };
    }
    let normalized = normalize_local_conversation_items(value);
    let normalized = super::claude::apply_claude_record_state(
        claude_trackers,
        value,
        items,
        item_sizes,
        normalized,
    );
    let before_len = items.len();
    let payload = value.get("payload").unwrap_or(value);
    let payload_type = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let maybe_updated_idx = if matches!(
        payload_type,
        "function_call_output" | "custom_tool_call_output"
    ) {
        payload
            .get("call_id")
            .or_else(|| payload.get("callId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .and_then(|cid| codex_call_map.get(cid).copied())
    } else {
        None
    };

    super::codex::merge_codex_call_outputs(codex_call_map, value, items, normalized);
    if items.len() > before_len {
        *codex_final = super::codex::compaction_candidate(value);
        if value["type"] == "response_item" && payload_type == "message" {
            for message in &mut items[before_len..] {
                if message["kind"] != "message" {
                    continue;
                }
                if let Some(turn_id) = codex_turn.as_deref() {
                    message["turn_id"] = json!(turn_id);
                }
                if message["role"] == "assistant"
                    && let Some(phase @ ("commentary" | "final_answer")) = payload["phase"].as_str()
                {
                    message["phase"] = json!(phase);
                }
            }
        }
    }
    super::claude::record_appended_claude_tools(claude_trackers, value, items, before_len);

    if let Some(idx) = maybe_updated_idx
        && idx < item_sizes.len()
        && idx < items.len()
    {
        item_sizes[idx] = json_serialized_len(&items[idx]) + 1;
    }
    for item in &items[before_len..] {
        item_sizes.push(json_serialized_len(item) + 1);
    }
}

/// Attempts an O(delta-bytes) incremental advance on a cached single-file
/// transcript. Returns `None` if the file was rewritten, truncated, out of
/// timestamp order, exceeded budget, or otherwise requires a full reload.
pub(crate) fn try_advance_incremental(
    state: &mut IncrementalTranscriptState,
    path: &Path,
    new_len: u64,
    raw_session_id: &str,
    session_id: &str,
) -> Option<Vec<Value>> {
    if state.path != path || new_len <= state.offset || new_len > MAX_CONVERSATION_BYTES {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    if !state.head_sample.is_empty() {
        let mut head = vec![0u8; state.head_sample.len()];
        file.read_exact(&mut head).ok()?;
        if head != state.head_sample {
            return None;
        }
    }
    file.seek(SeekFrom::Start(state.offset)).ok()?;
    let delta_len = (new_len - state.offset) as usize;
    let mut tail = Vec::with_capacity(delta_len);
    file.take(delta_len as u64).read_to_end(&mut tail).ok()?;
    if tail.is_empty() {
        return Some(budget_conversation_with_sizes(
            &state.items,
            &state.item_sizes,
            state.omitted,
        ));
    }
    // UTF-16 transcripts fall back to full decode so surrogates/BOM stay exact.
    if tail.starts_with(&[0xff, 0xfe])
        || tail.starts_with(&[0xfe, 0xff])
        || tail.iter().take(64).any(|&b| b == 0)
    {
        return None;
    }

    // Only advance offset through complete lines; if the writer hasn't finished
    // flushing the trailing newline yet, keep offset at the last '\n' boundary
    // if parsing the partial trailing line fails.
    let mut values = Vec::new();
    let mut invalid = false;
    super::loader::parse_window_bytes(&tail, &mut values, &mut invalid);
    if invalid {
        let last_nl = memchr::memrchr(b'\n', &tail)?;
        values.clear();
        invalid = false;
        super::loader::parse_window_bytes(&tail[..=last_nl], &mut values, &mut invalid);
        if invalid {
            return None;
        }
        state.offset = state.offset.saturating_add((last_nl + 1) as u64);
    } else {
        state.offset = new_len;
    }

    for v in &values {
        if v.get("type").and_then(Value::as_str) == Some("session_meta")
            && v.pointer("/payload/id")
                .and_then(Value::as_str)
                .is_some_and(|id| id != raw_session_id && id != session_id)
        {
            return None;
        }
    }
    if super::antigravity::is_antigravity_record_sequence(&values) {
        return None;
    }
    for v in &values {
        let ts = v.get("timestamp").and_then(Value::as_str);
        if state.all_have_timestamps {
            let ts = ts?;
            if state
                .last_timestamp
                .as_deref()
                .is_some_and(|prev| ts < prev)
            {
                return None;
            }
            state.last_timestamp = Some(ts.to_owned());
        } else if ts.is_none() {
            state.all_have_timestamps = false;
        }
    }

    for value in &values {
        if value.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let Some(uuid) = value
            .get("uuid")
            .and_then(Value::as_str)
            .filter(|u| !u.is_empty())
            && !state.seen_uuids.insert(uuid.to_owned())
        {
            continue;
        }
        process_record_into_items(
            value,
            &mut state.claude_trackers,
            &mut state.codex_call_map,
            &mut state.codex_final,
            &mut state.codex_turn,
            &mut state.items,
            &mut state.item_sizes,
        );
    }

    Some(budget_conversation_with_sizes(
        &state.items,
        &state.item_sizes,
        state.omitted,
    ))
}

pub(crate) fn json_serialized_len_without_images(item: &Value) -> usize {
    let total = json_serialized_len(item);
    let Some(images) = item.get("images") else {
        return total;
    };
    total
        .saturating_sub(json_serialized_len(images) + 10)
        .max(32)
}

pub(crate) fn trim_conversation_images_to_budget(output: &mut [Value], text_bytes: usize) {
    let mut max_image_bytes = (MAX_CONVERSATION_RESPONSE_BYTES
        + super::images::HISTORY_IMAGE_BUDGET)
        .saturating_sub(text_bytes)
        .min(900 * 1024);
    for item in output.iter_mut().rev() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let Some(imgs_val) = obj.get("images") else {
            continue;
        };
        let img_bytes = json_serialized_len(imgs_val);
        if img_bytes <= max_image_bytes {
            max_image_bytes = max_image_bytes.saturating_sub(img_bytes);
        } else {
            obj.remove("images");
        }
    }
}

/// Applies the exact same user-dedup and byte/message budgeting as
/// `budget_conversation`, reusing precomputed serialized byte lengths so
/// incremental refreshes do zero `serde_json` serialization of historical items.
pub(crate) fn budget_conversation_with_sizes(
    items: &[Value],
    sizes: &[usize],
    omitted: bool,
) -> Vec<Value> {
    let mut kept_indices: Vec<usize> = Vec::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let is_user = item.get("role").and_then(Value::as_str) == Some("user");
        let content = item
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let has_images = item
            .get("images")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty());
        if is_user
            && (!content.is_empty() || has_images)
            && let Some(&prev_idx) = kept_indices.last()
        {
            let prev = &items[prev_idx];
            let prev_is_user = prev.get("role").and_then(Value::as_str) == Some("user");
            let prev_content = prev
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if prev_is_user && prev_content == content && prev.get("images") == item.get("images") {
                *kept_indices.last_mut().unwrap() = idx;
                continue;
            }
        }
        kept_indices.push(idx);
    }

    let kept_len = kept_indices.len();
    let mut selected = vec![false; kept_len];
    let mut selected_count = 0usize;
    let mut bytes = 2usize;
    let budget = MAX_CONVERSATION_RESPONSE_BYTES - 2048;
    let message = |idx: usize| {
        let item = &items[idx];
        item["kind"] == "message" && (item["role"] == "user" || item["role"] == "assistant")
    };

    let mut try_select = |pos: usize| -> bool {
        if selected_count >= MAX_CONVERSATION_MESSAGES - 1 {
            return false;
        }
        if selected[pos] {
            return true;
        }
        let orig_idx = kept_indices[pos];
        let size = if items[orig_idx].get("images").is_some() {
            json_serialized_len_without_images(&items[orig_idx]) + 1
        } else {
            sizes
                .get(orig_idx)
                .copied()
                .unwrap_or_else(|| json_serialized_len(&items[orig_idx]) + 1)
        };
        if bytes + size <= budget {
            selected[pos] = true;
            selected_count += 1;
            bytes += size;
        }
        selected_count < MAX_CONVERSATION_MESSAGES - 1
    };

    if let Some(pos) = kept_indices.iter().position(|&idx| message(idx)) {
        try_select(pos);
    }
    if let Some(pos) = kept_indices
        .iter()
        .position(|&idx| message(idx) && items[idx]["role"] == "user")
    {
        try_select(pos);
    }
    if let Some(pos) = kept_indices
        .iter()
        .rposition(|&idx| message(idx) && items[idx]["role"] == "assistant")
    {
        try_select(pos);
    }
    if let Some(pos) = kept_indices
        .iter()
        .rposition(|&idx| message(idx) && items[idx]["role"] == "user")
    {
        try_select(pos);
    }
    for pos in (0..kept_len).rev() {
        if message(kept_indices[pos]) && !try_select(pos) {
            break;
        }
    }
    for pos in (0..kept_len).rev() {
        if !try_select(pos) {
            break;
        }
    }

    let truncated = selected_count < kept_len || omitted;
    let mut output: Vec<Value> = Vec::with_capacity(selected_count + usize::from(truncated));
    for (pos, &is_sel) in selected.iter().enumerate() {
        if is_sel {
            output.push(items[kept_indices[pos]].clone());
        }
    }
    trim_conversation_images_to_budget(&mut output, bytes);
    if truncated {
        output.insert(
            output.len().min(1),
            conversation_item(
                "system",
                "status",
                "历史记录折叠",
                "当前为有界会话预览，部分记录未载入或已省略；展示已读取的开场与最新对话，原始历史未修改。",
                "completed",
            ),
        );
    }
    output
}
