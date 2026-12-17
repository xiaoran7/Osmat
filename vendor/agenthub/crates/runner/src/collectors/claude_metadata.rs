use std::{
    borrow::Cow,
    collections::VecDeque,
    fmt, fs,
    io::{BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{OnceLock, RwLock},
    time::UNIX_EPOCH,
};

use chrono::DateTime;
use serde::{
    Deserialize,
    de::{self, IgnoredAny, MapAccess, SeqAccess, Visitor},
};

use super::*;

const MESSAGE_USAGE_WINDOW: usize = 128;

fn hash_usage_key(key: &str) -> u128 {
    let (mut h1, mut h2) = (0xcbf29ce484222325_u64, 0x84222325cbf29ce4_u64);
    for &b in key.as_bytes() {
        h1 = (h1 ^ u64::from(b)).wrapping_mul(0x100000001b3);
        h2 = h2.wrapping_mul(0x9e3779b97f4a7c15) ^ u64::from(b);
    }
    (u128::from(h1) << 64) | u128::from(h2)
}

#[derive(Debug, Clone, Default)]
pub(crate) struct BoundedMessageUsage {
    pub(crate) settled_input_tokens: u64,
    pub(crate) settled_completion_tokens: u64,
    pub(crate) settled_cache_read_tokens: u64,
    pub(crate) settled_cache_write_tokens: u64,
    pub(crate) recent: VecDeque<(u128, (u64, u64, u64, u64))>,
    pub(crate) request_count: u64,
}

impl BoundedMessageUsage {
    fn add_settled(&mut self, (i, o, cr, cw): (u64, u64, u64, u64)) {
        self.settled_input_tokens = self.settled_input_tokens.saturating_add(i);
        self.settled_completion_tokens = self.settled_completion_tokens.saturating_add(o);
        self.settled_cache_read_tokens = self.settled_cache_read_tokens.saturating_add(cr);
        self.settled_cache_write_tokens = self.settled_cache_write_tokens.saturating_add(cw);
    }

    pub(crate) fn record(&mut self, key: impl AsRef<str>, figures: (u64, u64, u64, u64)) {
        let key_hash = hash_usage_key(key.as_ref());
        if let Some((_, existing)) = self.recent.iter_mut().rev().find(|(k, _)| *k == key_hash) {
            if figures != (0, 0, 0, 0) || *existing == (0, 0, 0, 0) {
                *existing = figures;
            }
            return;
        }
        self.request_count = self.request_count.saturating_add(1);
        if self.recent.len() >= MESSAGE_USAGE_WINDOW
            && let Some((_, old)) = self.recent.pop_front()
        {
            self.add_settled(old);
        }
        self.recent.push_back((key_hash, figures));
    }

    /// Returns `(input_tokens, prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens)`.
    pub(crate) fn detailed_totals(&self) -> (u64, u64, u64, u64, u64) {
        let mut input = self.settled_input_tokens;
        let mut completion = self.settled_completion_tokens;
        let mut cache_read = self.settled_cache_read_tokens;
        let mut cache_write = self.settled_cache_write_tokens;
        for (_, (i, o, cr, cw)) in &self.recent {
            input = input.saturating_add(*i);
            completion = completion.saturating_add(*o);
            cache_read = cache_read.saturating_add(*cr);
            cache_write = cache_write.saturating_add(*cw);
        }
        let prompt = input.saturating_add(cache_read).saturating_add(cache_write);
        (input, prompt, completion, cache_read, cache_write)
    }
}

pub(crate) fn normalize_claude_model(raw: &str) -> Option<String> {
    let cleaned = raw
        .trim()
        .trim_end_matches(" [1m]")
        .trim_end_matches("[1m]")
        .trim_end_matches(" [1M]")
        .trim_end_matches("[1M]")
        .trim();
    if cleaned.is_empty() {
        None
    } else {
        metadata_label(cleaned, MAX_CONFIG_VALUE_CHARS)
    }
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct ClaudeCacheCreationFields {
    pub(crate) ephemeral_5m_input_tokens: Option<u64>,
    pub(crate) ephemeral_1h_input_tokens: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct ClaudeUsageFields {
    pub(crate) input_tokens: Option<u64>,
    pub(crate) output_tokens: Option<u64>,
    pub(crate) cache_read_input_tokens: Option<u64>,
    pub(crate) cache_creation_input_tokens: Option<u64>,
    pub(crate) cache_creation: Option<ClaudeCacheCreationFields>,
    pub(crate) context_window: Option<u64>,
}

impl ClaudeUsageFields {
    pub(crate) fn effective_cache_write(&self) -> u64 {
        let direct = self.cache_creation_input_tokens.unwrap_or(0);
        match self.cache_creation.as_ref() {
            Some(cc) => direct.max(
                cc.ephemeral_5m_input_tokens
                    .unwrap_or(0)
                    .saturating_add(cc.ephemeral_1h_input_tokens.unwrap_or(0)),
            ),
            None => direct,
        }
    }
}

#[derive(Debug, Default, Deserialize)]
struct ClaudeContextWindowSnake {
    context_window_size: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
struct ClaudeContextWindowCamel {
    #[serde(rename = "contextWindowSize")]
    context_window_size: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
struct ClaudeAttachmentIdentity {
    #[serde(rename = "modelId")]
    model_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ClaudeAttachment {
    identity: Option<ClaudeAttachmentIdentity>,
}

macro_rules! ignore_non_matching_json {
    ($ret:expr) => {
        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok($ret)
        }
        fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
            Ok($ret)
        }
        fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
            Ok($ret)
        }
        fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
            Ok($ret)
        }
        fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
            Ok($ret)
        }
    };
}

#[derive(Default)]
struct ContentSummary {
    has_text: bool,
    prompt_title: Option<String>,
}

struct IsTextKind(bool);
impl<'de> Deserialize<'de> for IsTextKind {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = bool;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("string")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<bool, E> {
                Ok(v == "text")
            }
            ignore_non_matching_json!(false);
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<bool, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(false)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(false)
            }
        }
        Ok(Self(d.deserialize_any(V)?))
    }
}

struct TextBlockInfo(bool, Option<String>);
impl<'de> Deserialize<'de> for TextBlockInfo {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = TextBlockInfo;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("text string")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(TextBlockInfo(!v.trim().is_empty(), local_prompt_title(v)))
            }
            ignore_non_matching_json!(TextBlockInfo(false, None));
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(TextBlockInfo(false, None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(TextBlockInfo(false, None))
            }
        }
        d.deserialize_any(V)
    }
}

struct ContentBlockSummary(ContentSummary);
impl<'de> Deserialize<'de> for ContentBlockSummary {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ContentBlockSummary;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("block")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut is_text = false;
                let mut info = TextBlockInfo(false, None);
                while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                    match key.as_ref() {
                        "type" => is_text = map.next_value::<IsTextKind>()?.0,
                        "text" => info = map.next_value::<TextBlockInfo>()?,
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(ContentBlockSummary(if is_text {
                    ContentSummary {
                        has_text: info.0,
                        prompt_title: info.1,
                    }
                } else {
                    ContentSummary::default()
                }))
            }
            ignore_non_matching_json!(ContentBlockSummary(ContentSummary::default()));
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(ContentBlockSummary(ContentSummary::default()))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(ContentBlockSummary(ContentSummary::default()))
            }
        }
        d.deserialize_any(V)
    }
}

struct ContentSummaryVisitor;
impl<'de> Visitor<'de> for ContentSummaryVisitor {
    type Value = ContentSummary;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("content")
    }
    fn visit_str<E: de::Error>(self, v: &str) -> Result<ContentSummary, E> {
        Ok(ContentSummary {
            has_text: !v.trim().is_empty(),
            prompt_title: local_prompt_title(v),
        })
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<ContentSummary, A::Error> {
        let mut out = ContentSummary::default();
        while !out.has_text || out.prompt_title.is_none() {
            let Some(block) = seq.next_element::<ContentBlockSummary>()? else {
                break;
            };
            if block.0.has_text {
                out.has_text = true;
            }
            if out.prompt_title.is_none() && block.0.prompt_title.is_some() {
                out.prompt_title = block.0.prompt_title;
            }
        }
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(out)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<ContentSummary, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(ContentSummary::default())
    }
    ignore_non_matching_json!(ContentSummary::default());
}
impl<'de> Deserialize<'de> for ContentSummary {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(ContentSummaryVisitor)
    }
}

#[derive(Default, Deserialize)]
struct ClaudeMessageMeta {
    id: Option<String>,
    role: Option<String>,
    model: Option<String>,
    usage: Option<ClaudeUsageFields>,
    content: Option<ContentSummary>,
}

#[derive(Default, Deserialize)]
struct ClaudeTranscriptLine {
    #[serde(rename = "type")]
    record_type: Option<String>,
    role: Option<String>,
    #[serde(rename = "isMeta")]
    is_meta: Option<bool>,
    #[serde(rename = "isSidechain")]
    is_sidechain: Option<bool>,
    #[serde(rename = "isApiErrorMessage")]
    is_api_error_message: Option<bool>,
    entrypoint: Option<String>,
    context_window: Option<ClaudeContextWindowSnake>,
    #[serde(rename = "contextWindow")]
    context_window_camel: Option<ClaudeContextWindowCamel>,
    attachment: Option<ClaudeAttachment>,
    message: Option<ClaudeMessageMeta>,
    model: Option<String>,
    #[serde(rename = "requestedModel")]
    requested_model: Option<String>,
    content: Option<ContentSummary>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    cwd: Option<String>,
    timestamp: Option<String>,
    title: Option<String>,
    summary: Option<String>,
    #[serde(rename = "aiTitle")]
    ai_title: Option<String>,
    #[serde(rename = "customTitle")]
    custom_title: Option<String>,
    #[serde(rename = "lastPrompt")]
    last_prompt: Option<String>,
}

/// True when a transcript record is real assistant output rather than a prompt,
/// a tool result, or provider bookkeeping. Used only to decide whether a
/// session is worth listing; the record body is never retained.
fn record_is_assistant_output(record: &ClaudeTranscriptLine) -> bool {
    let record_type = record.record_type.as_deref().unwrap_or_default();
    let role = record
        .message
        .as_ref()
        .and_then(|m| m.role.as_deref())
        .or(record.role.as_deref())
        .unwrap_or_default();
    let is_assistant =
        record_type == "assistant" || (record_type.is_empty() && role == "assistant");
    if !is_assistant
        || record.is_sidechain == Some(true)
        || record.is_api_error_message == Some(true)
        || record.message.as_ref().and_then(|m| m.model.as_deref()) == Some("<synthetic>")
    {
        return false;
    }
    record
        .message
        .as_ref()
        .and_then(|m| m.content.as_ref())
        .or(record.content.as_ref())
        .is_some_and(|content| content.has_text)
}

/// Incremental per-file reader state for Claude transcript metadata.
#[derive(Debug, Clone, Default)]
pub(crate) struct TranscriptMetaState {
    offset: u64,
    modified_ms: Option<i64>,
    session_id: Option<String>,
    cwd: Option<String>,
    custom_title: Option<String>,
    named_title: Option<String>,
    prompt_title: Option<String>,
    last_prompt: Option<String>,
    started_at_ms: Option<i64>,
    has_output: bool,
    model: Option<String>,
    pub(crate) context_used_tokens: u64,
    explicit_context_window: Option<u64>,
    usage: BoundedMessageUsage,
    desktop: bool,
}

impl TranscriptMetaState {
    fn resolved_metadata_title(&self) -> Option<String> {
        self.custom_title
            .clone()
            .or_else(|| self.named_title.clone())
            .or_else(|| self.last_prompt.clone())
    }

    fn materialize(
        &self,
        path: &Path,
        last_activity_at_ms: Option<i64>,
    ) -> Option<ClaudeTranscriptEntry> {
        let session_id = self
            .session_id
            .clone()
            .or_else(|| path.file_stem().and_then(|v| v.to_str()).map(str::to_owned))
            .filter(|value| !value.trim().is_empty())?;
        let (input_tokens, prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens) =
            self.usage.detailed_totals();
        let title = self.resolved_metadata_title();
        let prompt_title = self.prompt_title.clone();
        let has_activity = self.has_output
            || title.is_some()
            || prompt_title.is_some()
            || prompt_tokens > 0
            || completion_tokens > 0;
        Some(ClaudeTranscriptEntry {
            session_id,
            cwd: self.cwd.clone().unwrap_or_default(),
            title,
            prompt_title,
            started_at_ms: self.started_at_ms,
            last_activity_at_ms,
            has_output: self.has_output,
            has_activity,
            model: self.model.clone(),
            input_tokens,
            prompt_tokens,
            completion_tokens,
            cache_read_tokens,
            cache_write_tokens,
            context_used_tokens: self.context_used_tokens,
            context_window_tokens: self.resolved_context_window(),
            request_count: self.usage.request_count,
            desktop: self.desktop,
        })
    }

    pub(crate) fn resolved_context_window(&self) -> u64 {
        self.explicit_context_window
            .or_else(|| self.model.as_deref().map(claude_context_window))
            .unwrap_or(200_000)
    }

    pub(crate) fn is_hot_since(&self, cutoff_ms: i64) -> bool {
        self.modified_ms.is_some_and(|m| m >= cutoff_ms)
    }

    pub(crate) fn matches_session_id(&self, path: &Path, raw_id: &str) -> bool {
        self.session_id
            .as_deref()
            .is_some_and(|id| id.trim_start_matches("claude_") == raw_id)
            || path
                .file_stem()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s == raw_id)
    }
}

pub(crate) fn transcript_metadata_cache()
-> &'static RwLock<BoundedLruCache<PathBuf, TranscriptMetaState>> {
    static CACHE: OnceLock<RwLock<BoundedLruCache<PathBuf, TranscriptMetaState>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(BoundedLruCache::new(2_048)))
}

pub(crate) fn read_claude_transcript_metadata(
    path: &Path,
    program: &str,
) -> Result<Option<ClaudeTranscriptEntry>, CollectorError> {
    let (file_len, last_activity_at_ms) =
        if let Some((len, stamp_ms)) = crate::usage_ledger::live_file_mark(path) {
            (len, Some(stamp_ms))
        } else {
            let file_metadata = fs::metadata(path).map_err(|source| CollectorError::Io {
                program: program.to_owned(),
                source,
            })?;
            let mtime = file_metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .and_then(|duration| i64::try_from(duration.as_millis()).ok());
            (file_metadata.len(), mtime)
        };

    let mut state = if let Ok(guard) = transcript_metadata_cache().read()
        && let Some(cached) = guard.get(path)
    {
        if cached.offset == file_len && cached.modified_ms == last_activity_at_ms {
            return Ok(cached.materialize(path, last_activity_at_ms));
        }
        if file_len > cached.offset {
            cached.clone()
        } else {
            TranscriptMetaState::default()
        }
    } else {
        TranscriptMetaState::default()
    };

    read_claude_transcript_metadata_incremental(path, program, file_len, &mut state)?;
    state.modified_ms = last_activity_at_ms;
    let entry = state.materialize(path, last_activity_at_ms);

    super::claude::record_claude_session_id_index(path, state.session_id.as_deref());
    if let Ok(mut guard) = transcript_metadata_cache().write() {
        guard.insert(path.to_path_buf(), state);
    }
    Ok(entry)
}

pub(crate) fn read_claude_transcript_metadata_incremental(
    path: &Path,
    program: &str,
    file_len: u64,
    state: &mut TranscriptMetaState,
) -> Result<(), CollectorError> {
    if file_len <= state.offset {
        return Ok(());
    }
    let mut file = fs::File::open(path).map_err(|source| CollectorError::Io {
        program: program.to_owned(),
        source,
    })?;
    if state.offset > 0 {
        file.seek(SeekFrom::Start(state.offset))
            .map_err(|source| CollectorError::Io {
                program: program.to_owned(),
                source,
            })?;
    }
    let mut reader = BufReader::with_capacity(8 * 1024, file);
    let mut raw_line = Vec::with_capacity(8 * 1024);

    loop {
        use super::meta_disk_cache::{JsonlLine, LineSliceReader, read_jsonl_line_bounded};
        let parsed_record =
            match read_jsonl_line_bounded(&mut reader, &mut raw_line).map_err(|source| {
                CollectorError::Io {
                    program: program.to_owned(),
                    source,
                }
            })? {
                JsonlLine::Eof => break,
                JsonlLine::Slice {
                    terminated,
                    consumed,
                } => {
                    if !terminated {
                        let trimmed_end = raw_line
                            .iter()
                            .rev()
                            .find(|&&b| !b.is_ascii_whitespace())
                            .copied();
                        if trimmed_end != Some(b'}') {
                            break;
                        }
                    }
                    state.offset = state.offset.saturating_add(consumed);
                    serde_json::from_slice::<ClaudeTranscriptLine>(&raw_line).ok()
                }
                JsonlLine::Overflow { prefix_consumed } => {
                    // Stream >64 KiB lines (up to 16 MiB, e.g. pasted screenshots or large Write
                    // tool calls) directly through `LineSliceReader` without dropping metadata.
                    let mut tail = LineSliceReader::new(
                        &mut reader,
                        MAX_PROTOCOL_LINE_BYTES.saturating_sub(raw_line.len()),
                    );
                    let mut chained = std::io::Cursor::new(&raw_line[..]).chain(&mut tail);
                    let parsed =
                        serde_json::from_reader::<_, ClaudeTranscriptLine>(&mut chained).ok();
                    tail.finish_line().map_err(|source| CollectorError::Io {
                        program: program.to_owned(),
                        source,
                    })?;
                    if !tail.hit_eol() {
                        // Unterminated partial write >64 KiB at EOF: keep previous offset for retry.
                        break;
                    }
                    state.offset = state
                        .offset
                        .saturating_add(prefix_consumed.saturating_add(tail.total_consumed()));
                    parsed
                }
            };
        let Some(record) = parsed_record else {
            continue;
        };
        if !state.desktop && record.entrypoint.as_deref() == Some("claude-desktop") {
            state.desktop = true;
        }
        if let Some(win) = record
            .context_window
            .as_ref()
            .and_then(|c| c.context_window_size)
            .or_else(|| {
                record
                    .context_window_camel
                    .as_ref()
                    .and_then(|c| c.context_window_size)
            })
            .or_else(|| {
                record
                    .message
                    .as_ref()
                    .and_then(|m| m.usage.as_ref())
                    .and_then(|u| u.context_window)
            })
            .filter(|v| *v > 0)
        {
            state.explicit_context_window = Some(win);
        }
        if state.model.is_none()
            && let Some(mid) = record
                .attachment
                .as_ref()
                .and_then(|a| a.identity.as_ref())
                .and_then(|i| i.model_id.as_deref())
                .and_then(normalize_claude_model)
        {
            state.model = Some(mid);
        }
        if record.record_type.as_deref() == Some("assistant")
            && record.is_api_error_message != Some(true)
            && record.message.as_ref().and_then(|m| m.model.as_deref()) != Some("<synthetic>")
        {
            let message_id = record
                .message
                .as_ref()
                .and_then(|m| m.id.as_deref())
                .filter(|id| !id.is_empty());
            if let Some(usage) = record.message.as_ref().and_then(|m| m.usage.as_ref()) {
                let input = usage.input_tokens.unwrap_or(0);
                let output = usage.output_tokens.unwrap_or(0);
                let cache_read = usage.cache_read_input_tokens.unwrap_or(0);
                let cache_write = usage.effective_cache_write();
                let total_input = input.saturating_add(cache_read).saturating_add(cache_write);
                if total_input > 0 {
                    state.context_used_tokens = total_input;
                }
                let figures = (input, output, cache_read, cache_write);
                if let Some(id) = message_id {
                    state.usage.record(id, figures);
                } else {
                    let fallback = format!("line-{}", state.usage.request_count.saturating_add(1));
                    state.usage.record(&fallback, figures);
                }
                if let Some(m) = record
                    .message
                    .as_ref()
                    .and_then(|m| m.model.as_deref())
                    .or(record.model.as_deref())
                    .filter(|m| !m.is_empty() && *m != "<synthetic>")
                    .or_else(|| {
                        record
                            .requested_model
                            .as_deref()
                            .filter(|m| !m.is_empty() && *m != "<synthetic>")
                    })
                    .and_then(normalize_claude_model)
                {
                    state.model = Some(m);
                }
            } else if let Some(id) = message_id {
                state.usage.record(id, (0, 0, 0, 0));
            }
        }
        if !state.has_output && record_is_assistant_output(&record) {
            state.has_output = true;
        }
        if state.session_id.is_none() {
            state.session_id = record.session_id;
        }
        if state.cwd.is_none() {
            state.cwd = record.cwd;
        }
        if let Some(ct) = record
            .custom_title
            .as_deref()
            .and_then(|t| metadata_label(t, MAX_SESSION_TITLE_CHARS))
        {
            state.custom_title = Some(ct);
        }
        if let Some(ai) = record
            .ai_title
            .as_deref()
            .or(record.title.as_deref())
            .and_then(|t| metadata_label(t, MAX_SESSION_TITLE_CHARS))
        {
            state.named_title = Some(ai);
        } else if state.named_title.is_none()
            && let Some(sum) = record
                .summary
                .as_deref()
                .and_then(|t| metadata_label(t, MAX_SESSION_TITLE_CHARS))
        {
            state.named_title = Some(sum);
        }
        if state.prompt_title.is_none()
            && record.record_type.as_deref() == Some("user")
            && record.is_meta != Some(true)
            && record.is_sidechain != Some(true)
        {
            state.prompt_title = record
                .message
                .and_then(|m| m.content)
                .and_then(|c| c.prompt_title)
                .or_else(|| record.content.and_then(|c| c.prompt_title));
        }
        if let Some(lp) = record.last_prompt.as_deref().and_then(|t| {
            local_prompt_title(t).or_else(|| metadata_label(t, MAX_SESSION_TITLE_CHARS))
        }) {
            state.last_prompt = Some(lp);
        }
        if let Some(timestamp) = record.timestamp.as_deref() {
            let parsed = DateTime::parse_from_rfc3339(timestamp)
                .ok()
                .map(|v| v.timestamp_millis());
            state.started_at_ms = match (state.started_at_ms, parsed) {
                (Some(current), Some(candidate)) => Some(current.min(candidate)),
                (None, candidate) => candidate,
                (current, None) => current,
            };
        }
    }
    Ok(())
}
