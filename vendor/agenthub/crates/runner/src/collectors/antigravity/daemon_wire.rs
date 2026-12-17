//! Streaming serde wire projections for Antigravity ConnectRPC responses.
//!
//! These minimal structs deserialize only the fields needed by Runner while
//! skipping multi-megabyte diffs, tool outputs, and base64 blobs on the wire,
//! and tolerate explicit `null` or mismatched field types without aborting RPCs.

use std::collections::HashMap;

use serde::Deserialize;
use serde::de::{self, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

use super::daemon_turn::is_active_step_status;
use crate::collectors::{JsonOptBool, JsonOptU64};

fn lenient_opt_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    struct OptStringVisitor;
    impl<'de> Visitor<'de> for OptStringVisitor {
        type Value = Option<String>;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("optional string")
        }
        fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
            Ok(Some(v.to_owned()))
        }
        fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
            Ok(Some(v))
        }
        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(None)
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(None)
        }
    }
    deserializer.deserialize_any(OptStringVisitor)
}

fn lenient_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(lenient_opt_string(deserializer)?.unwrap_or_default())
}

fn lenient_u64<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(JsonOptU64::deserialize(deserializer)?.0.unwrap_or(0))
}

fn lenient_opt_u64<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(JsonOptU64::deserialize(deserializer)?.0)
}

fn lenient_opt_struct<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct OptStructVisitor<T>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>> Visitor<'de> for OptStructVisitor<T> {
        type Value = Option<T>;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("optional json object")
        }
        fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
            T::deserialize(de::value::MapAccessDeserializer::new(map)).map(Some)
        }
        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(None)
        }
    }
    deserializer.deserialize_any(OptStructVisitor(std::marker::PhantomData))
}

fn lenient_vec<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct VecVisitor<T>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>> Visitor<'de> for VecVisitor<T> {
        type Value = Vec<T>;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("optional json array")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut out = Vec::new();
            while let Some(elem) = seq.next_element::<LenientElem<T>>()? {
                if let Some(v) = elem.0 {
                    out.push(v);
                }
            }
            Ok(out)
        }
        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(Vec::new())
        }
        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(Vec::new())
        }
        fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
            Ok(Vec::new())
        }
        fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
            Ok(Vec::new())
        }
        fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
            Ok(Vec::new())
        }
        fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
            Ok(Vec::new())
        }
        fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
            Ok(Vec::new())
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(Vec::new())
        }
    }
    deserializer.deserialize_any(VecVisitor(std::marker::PhantomData))
}

struct LenientElem<T>(Option<T>);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for LenientElem<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(Self(lenient_opt_struct(deserializer)?))
    }
}

fn lenient_map<'de, D, V>(deserializer: D) -> Result<HashMap<String, V>, D::Error>
where
    D: Deserializer<'de>,
    V: Deserialize<'de>,
{
    struct MapVisitor<V>(std::marker::PhantomData<V>);
    impl<'de, V: Deserialize<'de>> Visitor<'de> for MapVisitor<V> {
        type Value = HashMap<String, V>;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("optional json object map")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut out = HashMap::new();
            while let Some((k, v)) = map.next_entry::<String, LenientElem<V>>()? {
                if let Some(val) = v.0 {
                    out.insert(k, val);
                }
            }
            Ok(out)
        }
        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(HashMap::new())
        }
        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(HashMap::new())
        }
        fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
            Ok(HashMap::new())
        }
        fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
            Ok(HashMap::new())
        }
        fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
            Ok(HashMap::new())
        }
        fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
            Ok(HashMap::new())
        }
        fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
            Ok(HashMap::new())
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(HashMap::new())
        }
    }
    deserializer.deserialize_any(MapVisitor(std::marker::PhantomData))
}

#[derive(Default, Deserialize)]
pub(crate) struct AllTrajectoriesWire {
    #[serde(
        default,
        rename = "trajectorySummaries",
        deserialize_with = "lenient_map"
    )]
    pub(crate) trajectory_summaries: HashMap<String, TrajectorySummaryWire>,
}

#[derive(Default, Deserialize)]
pub(crate) struct TrajectoryMetadataWire {
    #[serde(
        default,
        rename = "parentConversationId",
        deserialize_with = "lenient_opt_string"
    )]
    pub(crate) parent_conversation_id: Option<String>,
    #[serde(
        default,
        rename = "rootConversationId",
        deserialize_with = "lenient_opt_string"
    )]
    pub(crate) root_conversation_id: Option<String>,
}

#[derive(Default, Deserialize)]
pub(crate) struct TrajectorySummaryWire {
    #[serde(default, deserialize_with = "lenient_string")]
    pub(crate) status: String,
    #[serde(default, rename = "stepCount", deserialize_with = "lenient_u64")]
    pub(crate) step_count: u64,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub(crate) workspaces: Vec<TrajectoryWorkspaceWire>,
    #[serde(
        default,
        rename = "trajectoryMetadata",
        deserialize_with = "lenient_opt_struct"
    )]
    pub(crate) trajectory_metadata: Option<TrajectoryMetadataWire>,
}

#[derive(Default, Deserialize)]
pub(crate) struct TrajectoryWorkspaceWire {
    #[serde(
        default,
        rename = "workspaceFolderAbsoluteUri",
        deserialize_with = "lenient_opt_string"
    )]
    pub(crate) workspace_folder_absolute_uri: Option<String>,
}

#[derive(Default, Deserialize)]
pub(crate) struct GeneratorMetadataWire {
    #[serde(
        default,
        rename = "generatorMetadata",
        deserialize_with = "lenient_vec"
    )]
    pub(crate) generator_metadata: Vec<GeneratorMetadataEntryWire>,
}

#[derive(Default, Deserialize)]
pub(crate) struct GeneratorMetadataEntryWire {
    #[serde(default, rename = "chatModel", deserialize_with = "lenient_opt_struct")]
    pub(crate) chat_model: Option<GeneratorChatModelWire>,
}

#[derive(Default, Deserialize)]
pub(crate) struct GeneratorChatModelWire {
    #[serde(default, rename = "modelName", deserialize_with = "lenient_opt_string")]
    pub(crate) model_name: Option<String>,
    #[serde(default, deserialize_with = "lenient_opt_string")]
    pub(crate) model: Option<String>,
    #[serde(default, rename = "planModel", deserialize_with = "lenient_opt_string")]
    pub(crate) plan_model: Option<String>,
}

#[derive(Default, Deserialize)]
struct DaemonFlagsWire {
    #[serde(default, rename = "IsDaemon")]
    is_daemon_pascal: JsonOptBool,
    #[serde(default, rename = "isDaemon")]
    is_daemon_camel: JsonOptBool,
    #[serde(default, rename = "is_daemon")]
    is_daemon_snake: JsonOptBool,
}

impl DaemonFlagsWire {
    fn is_daemon(&self) -> bool {
        self.is_daemon_pascal.0 == Some(true)
            || self.is_daemon_camel.0 == Some(true)
            || self.is_daemon_snake.0 == Some(true)
    }
}

fn deserialize_daemon_flag_any<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    struct DaemonFlagVisitor;
    impl<'de> Visitor<'de> for DaemonFlagVisitor {
        type Value = bool;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("optional daemon-flag json string or object")
        }
        fn visit_str<E: de::Error>(self, s: &str) -> Result<bool, E> {
            Ok((s.contains("Daemon") || s.contains("daemon"))
                && serde_json::from_str::<DaemonFlagsWire>(s)
                    .map(|w| w.is_daemon())
                    .unwrap_or(false))
        }
        fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<bool, A::Error> {
            Ok(
                DaemonFlagsWire::deserialize(de::value::MapAccessDeserializer::new(map))?
                    .is_daemon(),
            )
        }
        fn visit_none<E: de::Error>(self) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_unit<E: de::Error>(self) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_bool<E: de::Error>(self, _: bool) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_i64<E: de::Error>(self, _: i64) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_u64<E: de::Error>(self, _: u64) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_f64<E: de::Error>(self, _: f64) -> Result<bool, E> {
            Ok(false)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<bool, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(false)
        }
    }
    deserializer.deserialize_any(DaemonFlagVisitor)
}

#[derive(Default, Deserialize)]
struct StepScanToolCallWire {
    #[serde(
        default,
        rename = "argumentsJson",
        deserialize_with = "deserialize_daemon_flag_any"
    )]
    arguments_is_daemon: bool,
    #[serde(default, deserialize_with = "deserialize_daemon_flag_any")]
    args: bool,
}

#[derive(Default, Deserialize)]
struct StepScanMetadataWire {
    #[serde(default, rename = "toolCall", deserialize_with = "lenient_opt_struct")]
    tool_call: Option<StepScanToolCallWire>,
}

#[derive(Default, Deserialize)]
struct StepScanGenericWire {
    #[serde(default, deserialize_with = "deserialize_daemon_flag_any")]
    args: bool,
}

#[derive(Default, Deserialize)]
struct TrajectoryStepScanWire {
    #[serde(default, deserialize_with = "lenient_string")]
    status: String,
    #[serde(default, deserialize_with = "lenient_opt_struct")]
    metadata: Option<StepScanMetadataWire>,
    #[serde(default, deserialize_with = "lenient_opt_struct")]
    generic: Option<StepScanGenericWire>,
    #[serde(
        default,
        rename = "runCommand",
        deserialize_with = "deserialize_daemon_flag_any"
    )]
    run_command_is_daemon: bool,
}

impl TrajectoryStepScanWire {
    fn is_running_non_daemon(&self) -> bool {
        if !is_active_step_status(&self.status) {
            return false;
        }
        let is_daemon = self.run_command_is_daemon
            || self.generic.as_ref().is_some_and(|g| g.args)
            || self
                .metadata
                .as_ref()
                .and_then(|m| m.tool_call.as_ref())
                .is_some_and(|t| t.arguments_is_daemon || t.args);
        !is_daemon
    }
}

fn deserialize_steps_summary<'de, D>(deserializer: D) -> Result<Option<(u64, bool)>, D::Error>
where
    D: Deserializer<'de>,
{
    struct StepsSummaryVisitor;
    impl<'de> Visitor<'de> for StepsSummaryVisitor {
        type Value = Option<(u64, bool)>;
        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("an optional sequence of steps")
        }
        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(None)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut count = 0_u64;
            let mut has_running = false;
            while let Some(elem) = seq.next_element::<LenientElem<TrajectoryStepScanWire>>()? {
                count = count.saturating_add(1);
                if !has_running && elem.0.is_some_and(|step| step.is_running_non_daemon()) {
                    has_running = true;
                }
            }
            Ok(Some((count, has_running)))
        }
    }
    deserializer.deserialize_any(StepsSummaryVisitor)
}

#[derive(Default, Deserialize)]
pub(crate) struct TrajectoryStepsCountWire {
    #[serde(default, deserialize_with = "deserialize_steps_summary")]
    pub(crate) steps: Option<(u64, bool)>,
}

#[derive(Default, Deserialize)]
pub(crate) struct TrajectoryStatusWire {
    #[serde(
        default,
        rename = "numTotalSteps",
        deserialize_with = "lenient_opt_u64"
    )]
    pub(crate) num_total_steps_camel: Option<u64>,
    #[serde(
        default,
        rename = "num_total_steps",
        deserialize_with = "lenient_opt_u64"
    )]
    pub(crate) num_total_steps_snake: Option<u64>,
    #[serde(default, deserialize_with = "lenient_opt_string")]
    pub(crate) status: Option<String>,
    #[serde(default, deserialize_with = "lenient_opt_struct")]
    pub(crate) trajectory: Option<TrajectoryStepsCountWire>,
}

/// Minimal text-only projection of one Antigravity step used by read-only
/// desktop previews, skipping base64 images, diffs, and tool payloads on the wire.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct PreviewStepWire {
    #[serde(default, rename = "type", deserialize_with = "lenient_string")]
    pub(crate) step_type: String,
    #[serde(default, rename = "userInput", deserialize_with = "lenient_opt_struct")]
    pub(crate) user_input: Option<PreviewUserInputWire>,
    #[serde(
        default,
        rename = "plannerResponse",
        deserialize_with = "lenient_opt_struct"
    )]
    pub(crate) planner_response: Option<PreviewPlannerResponseWire>,
    #[serde(default, deserialize_with = "lenient_opt_string")]
    pub(crate) thinking: Option<String>,
    #[serde(default, deserialize_with = "lenient_opt_string")]
    pub(crate) response: Option<String>,
    #[serde(
        default,
        rename = "modifiedResponse",
        deserialize_with = "lenient_opt_string"
    )]
    pub(crate) modified_response: Option<String>,
    #[serde(default, deserialize_with = "lenient_opt_string")]
    pub(crate) content: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct PreviewUserInputWire {
    #[serde(
        default,
        rename = "userResponse",
        deserialize_with = "lenient_opt_string"
    )]
    pub(crate) user_response: Option<String>,
    #[serde(default, deserialize_with = "lenient_opt_string")]
    pub(crate) text: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct PreviewPlannerResponseWire {
    #[serde(default, deserialize_with = "lenient_opt_string")]
    pub(crate) thinking: Option<String>,
    #[serde(default, deserialize_with = "lenient_opt_string")]
    pub(crate) response: Option<String>,
    #[serde(
        default,
        rename = "modifiedResponse",
        deserialize_with = "lenient_opt_string"
    )]
    pub(crate) modified_response: Option<String>,
    #[serde(default, deserialize_with = "lenient_opt_string")]
    pub(crate) content: Option<String>,
}

#[derive(Default, Deserialize)]
pub(crate) struct PreviewStepsResponseWire {
    #[serde(default, deserialize_with = "lenient_vec")]
    pub(crate) steps: Vec<PreviewStepWire>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lenient_wire_projections_tolerate_nulls_and_mismatched_types() {
        let traj: AllTrajectoriesWire = serde_json::from_str(
            r#"{"trajectorySummaries":{"ok":{"status":"CASCADE_RUN_STATUS_RUNNING","stepCount":5,"workspaces":null},"bad":null,"weird":{"status":42,"stepCount":"bad","workspaces":["nope",{"workspaceFolderAbsoluteUri":123}]}}}"#,
        )
        .unwrap();
        assert_eq!(traj.trajectory_summaries.len(), 2);
        assert_eq!(traj.trajectory_summaries["ok"].step_count, 5);
        assert_eq!(traj.trajectory_summaries["weird"].step_count, 0);

        let status: TrajectoryStatusWire = serde_json::from_str(
            r#"{"status":"CASCADE_RUN_STATUS_IDLE","numTotalSteps":2,"trajectory":{"steps":[{"status":"CORTEX_STEP_STATUS_RUNNING","runCommand":"scalar","metadata":{"toolCall":{"argumentsJson":"{\"IsDaemon\":\"false\",\"is_daemon\":true}"}}},{"status":null,"generic":{"args":123}}]}}"#,
        )
        .unwrap();
        assert_eq!(status.trajectory.unwrap().steps, Some((2, false)));

        let preview: PreviewStepsResponseWire = serde_json::from_str(
            r#"{"steps":[{"type":"CORTEX_STEP_TYPE_GENERIC","content":{"nested":true}},{"type":"CORTEX_STEP_TYPE_PLANNER_RESPONSE","response":"flat reply","modifiedResponse":null}]}"#,
        )
        .unwrap();
        assert_eq!(preview.steps.len(), 2);
        assert_eq!(preview.steps[0].content, None);
        assert_eq!(preview.steps[1].response.as_deref(), Some("flat reply"));
    }

    #[test]
    fn compacted_cleared_and_unknown_step_statuses_never_pin_session_running() {
        let cleared: TrajectoryStatusWire = serde_json::from_str(
            r#"{"status":"CASCADE_RUN_STATUS_IDLE","numTotalSteps":5,"trajectory":{"steps":[{"status":"CORTEX_STEP_STATUS_CLEARED"},{"status":"CORTEX_STEP_STATUS_COMPACTED"},{"status":"CORTEX_STEP_STATUS_UNSPECIFIED"},{"status":"CORTEX_STEP_STATUS_FUTURE_NON_ACTIVE"},{"status":"CORTEX_STEP_STATUS_DONE"}]}}"#,
        )
        .unwrap();
        assert_eq!(cleared.trajectory.unwrap().steps, Some((5, false)));

        let active: TrajectoryStatusWire = serde_json::from_str(
            r#"{"status":"CASCADE_RUN_STATUS_IDLE","numTotalSteps":2,"trajectory":{"steps":[{"status":"CORTEX_STEP_STATUS_CLEARED"},{"status":"CORTEX_STEP_STATUS_RUNNING"}]}}"#,
        )
        .unwrap();
        assert_eq!(active.trajectory.unwrap().steps, Some((2, true)));

        let waiting: TrajectoryStatusWire = serde_json::from_str(
            r#"{"status":"CASCADE_RUN_STATUS_IDLE","numTotalSteps":1,"trajectory":{"steps":[{"status":"CORTEX_STEP_STATUS_WAITING"}]}}"#,
        )
        .unwrap();
        assert_eq!(waiting.trajectory.unwrap().steps, Some((1, true)));
    }
}
