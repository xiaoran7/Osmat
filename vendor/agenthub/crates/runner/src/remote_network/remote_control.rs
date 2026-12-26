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

struct HostStatus {
    generation: String,
    workspaces: Vec<PathBuf>,
    remote_enabled: bool,
    updated: Instant,
}

#[derive(Default)]
pub struct RemoteControl {
    status: Mutex<Option<HostStatus>>,
    pub stopped: AtomicBool,
    pub connected: AtomicBool,
    pub ready: AtomicBool,
    pub(crate) rejected_epoch: AtomicU64,
    diagnostics: Mutex<RemoteDiagnostics>,
    policy_strikes: Mutex<(i64, u32)>,
}

impl RemoteControl {
    // Status probes must not queue behind transcript reads or journal writes.
    // Only the host loop can refresh this heartbeat.
    pub(crate) fn publish_status(
        &self,
        generation: &str,
        workspaces: &[PathBuf],
        remote_enabled: bool,
    ) {
        let mut slot = self.status.lock().unwrap();
        if let Some(state) = slot.as_mut()
            && state.generation == generation
            && state.workspaces == workspaces
        {
            state.updated = Instant::now();
            state.remote_enabled = remote_enabled;
        } else {
            *slot = Some(HostStatus {
                generation: generation.into(),
                workspaces: workspaces.to_vec(),
                remote_enabled,
                updated: Instant::now(),
            });
        }
    }

    pub(crate) fn status(&self) -> Result<(String, Vec<PathBuf>, bool, bool), String> {
        let slot = self.status.lock().unwrap();
        let Some(state) = slot.as_ref() else {
            return Err("daemon_starting".into());
        };
        if self.stopped.load(Ordering::Acquire)
            || state.updated.elapsed() >= LOCAL_HOST_QUERY_TIMEOUT
        {
            return Err("host_not_running".into());
        }
        Ok((
            state.generation.clone(),
            state.workspaces.clone(),
            state.remote_enabled,
            self.connected.load(Ordering::Acquire),
        ))
    }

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

#[test]
fn status_tracks_host_progress_and_expires_without_it() {
    let control = RemoteControl::default();
    control.publish_status("generation", &[], false);
    assert_eq!(
        control.status().unwrap(),
        ("generation".into(), vec![], false, false)
    );
    let roots = vec![PathBuf::from("workspace")];
    control.publish_status("generation", &roots, true);
    control.connected.store(true, Ordering::Release);
    assert_eq!(
        control.status().unwrap(),
        ("generation".into(), roots, true, true)
    );
    control.status.lock().unwrap().as_mut().unwrap().updated -= LOCAL_HOST_QUERY_TIMEOUT;
    assert!(control.status().is_err());
    control.publish_status("generation", &[], false);
    control.stopped.store(true, Ordering::Release);
    assert!(control.status().is_err());
}
