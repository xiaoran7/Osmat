use std::sync::{Arc, Mutex};

use super::*;

pub struct AcpPermissionOption {
    pub option_id: String,
    pub kind: String,
}

pub struct PendingPermissionRequest {
    pub raw_id: Value,
    pub options: Vec<AcpPermissionOption>,
    pub session_id: String,
    pub created_at: Instant,
}

#[derive(Debug, Clone)]
pub struct PendingPromptInfo {
    pub turn_id: String,
    pub session_id: String,
}

#[derive(Debug, Clone)]
pub struct AcpPendingTool {
    pub id: String,
    pub session_id: String,
    pub turn_id: String,
    pub item_type: String,
    pub name: String,
    pub command: Option<String>,
    pub path: Option<String>,
    pub input: Option<String>,
    pub background: bool,
}

#[derive(Debug, Clone, Default)]
pub struct AcpTurnSegment {
    pub msg_seq: u32,
    pub think_seq: u32,
    pub seg_has_text: bool,
    pub seg_has_thought: bool,
}

pub struct AcpAppServer {
    pub(crate) program: String,
    pub(crate) child: Child,
    pub(crate) stdin: BufWriter<ChildStdin>,
    pub(crate) receiver: Receiver<ProtocolRead>,
    pub(crate) reader: Option<JoinHandle<()>>,
    pub(crate) stderr_reader: Option<JoinHandle<()>>,
    pub(crate) stderr_buf: Arc<Mutex<String>>,
    pub(crate) pending_messages: VecDeque<Value>,
    pub(crate) next_request_id: u64,
    pub(crate) response_timeout: Duration,
    pub(crate) job: Option<ChildJob>,
    pub(crate) pending_prompts: HashMap<u64, PendingPromptInfo>,
    pub(crate) pending_permissions: HashMap<String, PendingPermissionRequest>,
    pub(crate) active_turns: HashMap<String, String>,
    pub(crate) active_tools: HashMap<String, AcpPendingTool>,
    pub(crate) available_commands: std::collections::HashSet<String>,
    pub(crate) turn_segments: HashMap<String, AcpTurnSegment>,
    pub(crate) eof_reached: bool,
    pub(crate) deferred_read_error: Option<CollectorError>,
}
