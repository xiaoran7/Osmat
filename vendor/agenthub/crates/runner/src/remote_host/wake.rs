use std::sync::{
    Arc, OnceLock, RwLock,
    atomic::{AtomicU64, Ordering},
};

type WakeCallback = Arc<dyn Fn() + Send + Sync>;

struct WakeSlot {
    token: u64,
    callback: WakeCallback,
}

static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);
static WAKE_SEQ: AtomicU64 = AtomicU64::new(0);

fn slot() -> &'static RwLock<Option<WakeSlot>> {
    static SLOT: OnceLock<RwLock<Option<WakeSlot>>> = OnceLock::new();
    SLOT.get_or_init(|| RwLock::new(None))
}

/// RAII handle that unregisters the runner wakeup callback when dropped.
pub(crate) struct WakeGuard {
    token: u64,
}

impl Drop for WakeGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = slot().write()
            && guard.as_ref().is_some_and(|s| s.token == self.token)
        {
            *guard = None;
        }
    }
}

/// Registers the active remote runner wakeup callback.
pub(crate) fn register(callback: impl Fn() + Send + Sync + 'static) -> WakeGuard {
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut guard) = slot().write() {
        *guard = Some(WakeSlot {
            token,
            callback: Arc::new(callback),
        });
    }
    WakeGuard { token }
}

/// Wakes the remote runner main loop immediately when a provider or watcher
/// enqueues new session output or state changes.
pub(crate) fn notify() {
    WAKE_SEQ.fetch_add(1, Ordering::Relaxed);
    let cb = slot()
        .read()
        .ok()
        .and_then(|guard| guard.as_ref().map(|s| s.callback.clone()));
    if let Some(cb) = cb {
        cb();
    }
}

#[cfg(test)]
pub(crate) fn sequence() -> u64 {
    WAKE_SEQ.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn register_and_notify_wakes_callback_until_guard_drops() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_cb = hits.clone();
        let before = sequence();
        {
            let _guard = register(move || {
                hits_cb.fetch_add(1, Ordering::Relaxed);
            });
            notify();
            assert!(sequence() > before);
            assert!(hits.load(Ordering::Relaxed) >= 1);
        }
        let after_drop = hits.load(Ordering::Relaxed);
        notify();
        assert_eq!(hits.load(Ordering::Relaxed), after_drop);
    }
}
