// Author: Tanner
// Osmat — Shared Cached UIA ProcessId & Integrity Safety Gate

use crate::safety_gate::evaluate_window_gate;
use crate::uia_and_capture::{query_process_exe_name, resolve_target_integrity};
use std::collections::HashMap;

pub(crate) struct UiaPidGate<'a> {
    self_set_pids: &'a [u32],
    exe_by_pid: &'a HashMap<u32, String>,
    self_rid: u32,
    cache: HashMap<u32, Result<(), String>>,
}

impl<'a> UiaPidGate<'a> {
    pub(crate) fn new(
        self_set_pids: &'a [u32],
        exe_by_pid: &'a HashMap<u32, String>,
        self_rid: u32,
    ) -> Self {
        Self {
            self_set_pids,
            exe_by_pid,
            self_rid,
            cache: HashMap::with_capacity(4),
        }
    }

    pub(crate) fn verify_elem_pid(
        &mut self,
        pid_res: windows::core::Result<i32>,
    ) -> Result<(), String> {
        let pid_i32 = pid_res
            .map_err(|e| format!("Gate4_UiaProcessIdUnavailable: CachedProcessId failed: {e}"))?;
        if pid_i32 <= 0 {
            return Err("Gate4_UiaProcessIdInvalid: non-positive element ProcessId".to_string());
        }
        let elem_pid = pid_i32 as u32;
        self.cache
            .entry(elem_pid)
            .or_insert_with(|| {
                let exe_name = self
                    .exe_by_pid
                    .get(&elem_pid)
                    .cloned()
                    .unwrap_or_else(|| query_process_exe_name(elem_pid));
                let (_, target_rid) = resolve_target_integrity(elem_pid);
                let gate = evaluate_window_gate(
                    &exe_name,
                    "Windows.UI.Core.CoreWindow",
                    elem_pid,
                    target_rid,
                    self.self_rid,
                    self.self_set_pids,
                );
                if gate.gate_allowed {
                    Ok(())
                } else {
                    Err(gate.blocked_reason.unwrap_or_else(|| {
                        "Blocked by UIA CachedProcessId safety gate".to_string()
                    }))
                }
            })
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::core::Error;
    use windows::Win32::Foundation::E_FAIL;

    #[test]
    fn rejects_non_positive_and_unavailable_process_ids() {
        let self_set: Vec<u32> = Vec::new();
        let exe_by_pid: HashMap<u32, String> = HashMap::new();
        let mut gate = UiaPidGate::new(&self_set, &exe_by_pid, 0x2000);

        assert_eq!(
            gate.verify_elem_pid(Ok(0)),
            Err("Gate4_UiaProcessIdInvalid: non-positive element ProcessId".to_string())
        );
        assert_eq!(
            gate.verify_elem_pid(Ok(-42)),
            Err("Gate4_UiaProcessIdInvalid: non-positive element ProcessId".to_string())
        );

        let unavailable = gate
            .verify_elem_pid(Err(Error::from(E_FAIL)))
            .expect_err("COM failure must be rejected");
        assert!(
            unavailable.starts_with("Gate4_UiaProcessIdUnavailable: CachedProcessId failed: "),
            "unexpected error: {unavailable}"
        );
        assert!(gate.cache.is_empty());
    }

    #[test]
    fn reuses_cached_gate_decision_without_re_evaluating() {
        let self_set = vec![4242, 4243];
        let mut exe_by_pid = HashMap::new();
        exe_by_pid.insert(4242, "keepassxc.exe".to_string());
        exe_by_pid.insert(4243, "notepad.exe".to_string());
        let mut gate = UiaPidGate::new(&self_set, &exe_by_pid, 0x2000);

        gate.cache.insert(4242, Ok(()));
        gate.cache.insert(4243, Err("cached-block".to_string()));

        assert_eq!(gate.verify_elem_pid(Ok(4242)), Ok(()));
        assert_eq!(
            gate.verify_elem_pid(Ok(4243)),
            Err("cached-block".to_string())
        );
    }

    #[test]
    fn caches_evaluated_block_decision_across_repeated_calls() {
        let self_set = vec![777_777];
        let mut exe_by_pid = HashMap::new();
        exe_by_pid.insert(777_777, "notepad.exe".to_string());
        let mut gate = UiaPidGate::new(&self_set, &exe_by_pid, 0x2000);

        let first = gate.verify_elem_pid(Ok(777_777));
        assert!(first.is_err(), "SelfSet PID must be blocked");
        assert_eq!(gate.cache.get(&777_777), Some(&first));

        let second = gate.verify_elem_pid(Ok(777_777));
        assert_eq!(second, first);
    }
}
