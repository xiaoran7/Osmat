//! Transport-agnostic sanitized plugin usage ingestion boundary.
//!
//! External usage plugins (such as the P3 Magpie plugin) submit pre-sanitized
//! per-request records through [`SanitizedPluginUsageBatch`]. Every incoming
//! record is strictly validated at the host boundary before entering
//! `LedgerCache.plugin_usage`, which is kept strictly separate from built-in
//! `LedgerCache.magpie_gateway` so both collectors never run concurrently.

use super::*;

/// Current schema version for transport-agnostic sanitized plugin usage batches.
pub const PLUGIN_USAGE_SCHEMA_VERSION: u32 = 1;

const MAX_META_FIELD_LEN: usize = 256;
const MAX_CWD_FIELD_LEN: usize = 1024;
const FORBIDDEN_VALUE_SUBSTRINGS: &[&str] = &[
    "bearer ",
    "sk-",
    "ghp_",
    "gho_",
    "github_pat_",
    "xoxb-",
    "xoxp-",
    "-----begin ",
    "api_key=",
    "apikey=",
    "authorization:",
    "cookie:",
    "password=",
    "secret=",
    "access_token=",
    "refresh_token=",
];

/// Versioned, transport-agnostic batch of sanitized plugin usage records.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct SanitizedPluginUsageBatch {
    pub schema_version: u32,
    pub plugin_id: String,
    pub records: Vec<SanitizedPluginUsageRecord>,
}

/// One sanitized per-request usage record emitted by an external plugin
/// (matching the P3 Magpie plugin record contract).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct SanitizedPluginUsageRecord {
    /// Request completion timestamp in Unix epoch milliseconds.
    pub t: i64,
    /// Optional request start timestamp in Unix epoch milliseconds.
    #[serde(default)]
    pub asked: Option<i64>,
    /// Optional plugin-local account identifier (e.g. `"default"`).
    #[serde(default)]
    pub account: Option<String>,
    /// Agent identifier (normalized via [`normalize_magpie_agent_id`]).
    pub agent: String,
    /// Optional provider label; empty, `"unknown"`, or `"session-unknown"` fall
    /// back to host [`resolve_provider_label`].
    #[serde(default)]
    pub provider: Option<String>,
    /// Served/effective model name (required for non-error records).
    #[serde(default)]
    pub model: String,
    /// Optional session identifier; defaults to `"gateway"` when omitted/empty.
    #[serde(default)]
    pub session: Option<String>,
    /// Optional workspace path.
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub input: u64,
    #[serde(default)]
    pub output: u64,
    #[serde(default)]
    pub cache_read: u64,
    #[serde(default)]
    pub cache_write: u64,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub ttft_ms: Option<u64>,
    #[serde(default)]
    pub error: Option<String>,
    /// Optional pre-computed USD cost; must be finite and non-negative when
    /// supplied. When `None`, host [`calc_cost_split`] pricing applies.
    #[serde(default)]
    pub cost: Option<f64>,
    /// Optional cache hit ratio emitted by P3 (`0.0..=1.0`).
    #[serde(default)]
    pub cache_hit_ratio: Option<f64>,
}

/// Summary returned after an accepted plugin usage batch updates [`LedgerCache`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginUsageIngestOutcome {
    pub plugin_id: String,
    pub accepted_records: usize,
    pub generation: u64,
}

/// Host-boundary validation or ownership errors for plugin usage ingestion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginUsageIngestError {
    /// Host is currently in [`MagpieUsageSource::Builtin`] mode; plugin records
    /// are rejected so built-in and plugin collectors never run concurrently.
    PluginSourceInactive,
    UnsupportedSchemaVersion(u32),
    InvalidPluginId,
    InvalidJson,
    SensitiveFieldValue {
        index: usize,
        field: &'static str,
    },
    InvalidTimestamp {
        index: usize,
        field: &'static str,
    },
    InvalidAgent {
        index: usize,
    },
    EmptyModel {
        index: usize,
    },
    ZeroTokensNonError {
        index: usize,
    },
    InvalidCost {
        index: usize,
    },
    InvalidCacheHitRatio {
        index: usize,
    },
}

impl std::fmt::Display for PluginUsageIngestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::PluginSourceInactive => {
                write!(
                    f,
                    "plugin usage ingestion rejected while builtin Magpie source is active"
                )
            }
            Self::UnsupportedSchemaVersion(v) => {
                write!(f, "unsupported plugin usage schema_version: {v}")
            }
            Self::InvalidPluginId => write!(f, "invalid Magpie usage plugin id"),
            Self::InvalidJson => write!(f, "invalid plugin usage JSON"),
            Self::SensitiveFieldValue { index, field } => {
                write!(
                    f,
                    "record[{index}].{field} contains forbidden secret, control char, or prompt text"
                )
            }
            Self::InvalidTimestamp { index, field } => {
                write!(f, "record[{index}].{field} is not a valid timestamp")
            }
            Self::InvalidAgent { index } => write!(f, "record[{index}].agent is empty or invalid"),
            Self::EmptyModel { index } => {
                write!(f, "record[{index}].model is empty on a non-error record")
            }
            Self::ZeroTokensNonError { index } => {
                write!(f, "record[{index}] has zero tokens on a non-error record")
            }
            Self::InvalidCost { index } => {
                write!(f, "record[{index}].cost must be finite and non-negative")
            }
            Self::InvalidCacheHitRatio { index } => {
                write!(
                    f,
                    "record[{index}].cache_hit_ratio must be finite and within 0.0..=1.0"
                )
            }
        }
    }
}

impl std::error::Error for PluginUsageIngestError {}

fn validate_safe_text(
    raw: &str,
    max_len: usize,
    index: usize,
    field: &'static str,
) -> Result<(), PluginUsageIngestError> {
    if raw.len() > max_len || raw.chars().any(char::is_control) {
        return Err(PluginUsageIngestError::SensitiveFieldValue { index, field });
    }
    let lower = raw.to_ascii_lowercase();
    if FORBIDDEN_VALUE_SUBSTRINGS
        .iter()
        .any(|pat| lower.contains(pat))
    {
        return Err(PluginUsageIngestError::SensitiveFieldValue { index, field });
    }
    Ok(())
}

/// Validates one [`SanitizedPluginUsageRecord`] at the host boundary and maps
/// it into a [`LedgerRecord`] using host model normalization, provider
/// attribution (`routed`), and pricing (`calc_cost_split` when `cost` is `None`).
pub fn validate_and_map_plugin_record(
    record: &SanitizedPluginUsageRecord,
    index: usize,
    routed: &HashMap<String, String>,
) -> Result<LedgerRecord, PluginUsageIngestError> {
    if record.t <= 0 || DateTime::from_timestamp_millis(record.t).is_none() {
        return Err(PluginUsageIngestError::InvalidTimestamp { index, field: "t" });
    }
    if let Some(asked) = record.asked
        && !(0..=record.t).contains(&asked)
    {
        return Err(PluginUsageIngestError::InvalidTimestamp {
            index,
            field: "asked",
        });
    }

    if let Some(account) = record.account.as_deref() {
        validate_safe_text(account, MAX_META_FIELD_LEN, index, "account")?;
    }
    validate_safe_text(&record.agent, MAX_META_FIELD_LEN, index, "agent")?;
    if record.agent.trim().is_empty() {
        return Err(PluginUsageIngestError::InvalidAgent { index });
    }
    if let Some(provider) = record.provider.as_deref() {
        validate_safe_text(provider, MAX_META_FIELD_LEN, index, "provider")?;
    }
    validate_safe_text(&record.model, MAX_META_FIELD_LEN, index, "model")?;
    if let Some(session) = record.session.as_deref() {
        validate_safe_text(session, MAX_META_FIELD_LEN, index, "session")?;
    }
    if let Some(cwd) = record.cwd.as_deref() {
        validate_safe_text(cwd, MAX_CWD_FIELD_LEN, index, "cwd")?;
    }
    if let Some(err) = record.error.as_deref() {
        validate_safe_text(err, MAX_META_FIELD_LEN, index, "error")?;
    }

    if let Some(cost) = record.cost
        && (!cost.is_finite() || cost < 0.0)
    {
        return Err(PluginUsageIngestError::InvalidCost { index });
    }
    if let Some(ratio) = record.cache_hit_ratio
        && (!ratio.is_finite() || !(0.0..=1.0).contains(&ratio))
    {
        return Err(PluginUsageIngestError::InvalidCacheHitRatio { index });
    }

    let agent = normalize_magpie_agent_id(&record.agent);
    let err_trimmed = record
        .error
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let failed = err_trimmed.is_some();

    let model = normalize_usage_model_name(&record.model).to_owned();
    if model.is_empty() && !failed {
        return Err(PluginUsageIngestError::EmptyModel { index });
    }
    if !failed
        && record.input == 0
        && record.output == 0
        && record.cache_read == 0
        && record.cache_write == 0
    {
        return Err(PluginUsageIngestError::ZeroTokensNonError { index });
    }

    let duration_ms = record.duration_ms.filter(|&m| m > 0);
    let ttft_ms = record.ttft_ms.filter(|&v| v > 0);
    let asked = record
        .asked
        .unwrap_or_else(|| (record.t as u64).saturating_sub(duration_ms.unwrap_or(0)) as i64);
    let session = record
        .session
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gateway");
    let cwd = record.cwd.as_deref().map(str::trim).unwrap_or("");

    let provider = record
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && !s.eq_ignore_ascii_case("unknown")
                && !s.eq_ignore_ascii_case("session-unknown")
        })
        .map(intern)
        .unwrap_or_else(|| resolve_provider_label(agent, &model, routed));

    let cost = if failed {
        0.0
    } else {
        record.cost.unwrap_or_else(|| {
            calc_cost_split(
                &model,
                record.input,
                record.output,
                record.cache_read,
                record.cache_write,
            )
        })
    };

    Ok(LedgerRecord {
        t: record.t,
        asked,
        agent,
        provider,
        model: if failed { intern("") } else { intern(&model) },
        session: intern(session),
        cwd: intern(cwd),
        input: record.input,
        output: record.output,
        cache_read: record.cache_read,
        cache_write: record.cache_write,
        duration_ms,
        ttft_ms,
        error: err_trimmed.map(intern),
        cost,
        retried: false,
        recovered: false,
    })
}

/// Parses a JSON array of P3-shaped sanitized per-request records, rejects
/// forbidden/unsanitized keys and invalid fields, and maps every record into a
/// [`LedgerRecord`] using host `routed` provider attribution.
pub fn parse_sanitized_plugin_usage_json(
    raw_json: &str,
    routed: &HashMap<String, String>,
) -> Result<Vec<LedgerRecord>, PluginUsageIngestError> {
    let parsed: Vec<SanitizedPluginUsageRecord> =
        serde_json::from_str(raw_json).map_err(|_| PluginUsageIngestError::InvalidJson)?;
    parsed
        .iter()
        .enumerate()
        .map(|(idx, rec)| validate_and_map_plugin_record(rec, idx, routed))
        .collect()
}

/// Validates and ingests a [`SanitizedPluginUsageBatch`] into the dedicated
/// `LedgerCache.plugin_usage` bucket using active host routed providers.
pub fn ingest_plugin_usage_batch(
    batch: &SanitizedPluginUsageBatch,
) -> Result<PluginUsageIngestOutcome, PluginUsageIngestError> {
    let routed = active_routed_providers();
    ingest_plugin_usage_batch_with_routed(batch, &routed)
}

/// Validates and ingests a [`SanitizedPluginUsageBatch`] using an explicit
/// `routed` provider map. Rejects batches while [`MagpieUsageSource::Builtin`]
/// is active so dual collection can never occur.
pub fn ingest_plugin_usage_batch_with_routed(
    batch: &SanitizedPluginUsageBatch,
    routed: &HashMap<String, String>,
) -> Result<PluginUsageIngestOutcome, PluginUsageIngestError> {
    let _walk = LEDGER_WALK.lock().unwrap_or_else(|err| err.into_inner());
    if magpie_usage_source() != MagpieUsageSource::Plugin {
        return Err(PluginUsageIngestError::PluginSourceInactive);
    }
    if batch.schema_version != PLUGIN_USAGE_SCHEMA_VERSION {
        return Err(PluginUsageIngestError::UnsupportedSchemaVersion(
            batch.schema_version,
        ));
    }
    let plugin_id = batch.plugin_id.as_str();
    if plugin_id != "magpie" {
        return Err(PluginUsageIngestError::InvalidPluginId);
    }

    let mut mapped = Vec::with_capacity(batch.records.len());
    for (idx, rec) in batch.records.iter().enumerate() {
        mapped.push(validate_and_map_plugin_record(rec, idx, routed)?);
    }
    let accepted_records = mapped.len();

    let mut guard = ledger_cache()
        .write()
        .unwrap_or_else(|err| err.into_inner());
    guard.plugin_usage.insert(plugin_id.to_owned(), mapped);
    guard.generation = guard.generation.wrapping_add(1).max(1);
    guard.heat_cache = None;
    guard.digests.clear();
    guard.records_weak = std::sync::Weak::new();

    Ok(PluginUsageIngestOutcome {
        plugin_id: plugin_id.to_owned(),
        accepted_records,
        generation: guard.generation,
    })
}

/// Clears ingested plugin usage records for one plugin (or all plugins when
/// `plugin_id` is `None`) and invalidates derived caches if entries were removed.
pub fn clear_plugin_usage_records(plugin_id: Option<&str>) -> bool {
    let _walk = LEDGER_WALK.lock().unwrap_or_else(|err| err.into_inner());
    if let Ok(mut guard) = ledger_cache().write() {
        let removed = match plugin_id {
            Some(id) => guard.plugin_usage.remove(id.trim()).is_some(),
            None => {
                let had = !guard.plugin_usage.is_empty();
                guard.plugin_usage.clear();
                had
            }
        };
        if removed {
            guard.generation = guard.generation.wrapping_add(1).max(1);
            guard.heat_cache = None;
            guard.digests.clear();
            guard.records_weak = std::sync::Weak::new();
        }
        return removed;
    }
    false
}
