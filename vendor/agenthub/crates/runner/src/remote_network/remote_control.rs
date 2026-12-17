use super::*;

#[derive(Debug, Clone, Default)]
pub struct RemoteDiagnostics {
    pub active_endpoint: Option<String>,
    pub active_transport: Option<String>,
    pub last_error: Option<String>,
}

static LATEST_REMOTE_DIAGNOSTICS: std::sync::OnceLock<Mutex<RemoteDiagnostics>> =
    std::sync::OnceLock::new();

fn diagnostics_cell() -> &'static Mutex<RemoteDiagnostics> {
    LATEST_REMOTE_DIAGNOSTICS.get_or_init(|| Mutex::new(RemoteDiagnostics::default()))
}

pub fn latest_remote_diagnostics() -> RemoteDiagnostics {
    diagnostics_cell()
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default()
}

#[derive(Default)]
pub struct RemoteControl {
    pub stopped: AtomicBool,
    pub connected: AtomicBool,
    pub ready: AtomicBool,
    pub(crate) rejected_epoch: AtomicU64,
    diagnostics: Mutex<RemoteDiagnostics>,
    policy_strikes: Mutex<(i64, u32)>,
}

impl RemoteControl {
    pub(crate) fn note_policy_rejection(&self, seq: i64) -> u32 {
        let Ok(mut guard) = self.policy_strikes.lock() else {
            return 1;
        };
        if guard.0 == seq {
            guard.1 = guard.1.saturating_add(1);
        } else {
            *guard = (seq, 1);
        }
        guard.1
    }

    pub(crate) fn clear_policy_rejection_through(&self, seq: i64) {
        if let Ok(mut guard) = self.policy_strikes.lock()
            && guard.0 <= seq
        {
            *guard = (0, 0);
        }
    }

    pub(crate) fn set_last_error(&self, err: Option<String>) {
        if let Ok(mut guard) = self.diagnostics.lock() {
            guard.last_error = err.clone();
        }
        if let Ok(mut global) = diagnostics_cell().lock() {
            global.last_error = err;
        }
    }

    pub(crate) fn set_active_endpoint(&self, endpoint: Option<String>, transport: Option<&str>) {
        let transport_owned = transport.map(ToOwned::to_owned);
        if let Ok(mut guard) = self.diagnostics.lock() {
            guard.active_endpoint = endpoint.clone();
            guard.active_transport = transport_owned.clone();
        }
        if let Ok(mut global) = diagnostics_cell().lock() {
            global.active_endpoint = endpoint;
            global.active_transport = transport_owned;
        }
    }

    pub fn diagnostics(&self) -> RemoteDiagnostics {
        self.diagnostics
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

pub(crate) struct StopOnExit(pub(crate) Arc<RemoteControl>);
impl Drop for StopOnExit {
    fn drop(&mut self) {
        self.0.stopped.store(true, Ordering::Release);
        self.0.connected.store(false, Ordering::Release);
        self.0.ready.store(false, Ordering::Release);
    }
}
