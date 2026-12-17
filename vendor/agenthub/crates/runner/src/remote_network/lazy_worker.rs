//! Race-free, panic-safe, lazy-spawning single-worker bounded queue.
//!
//! Spawns a dedicated OS thread on first submission and exits cleanly after
//! `idle_exit` of inactivity, while holding the state mutex across `try_send`
//! so an exiting idle worker can never silently drop a freshly submitted item.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc::{self, SyncSender},
    },
    thread,
    time::Duration,
};

struct WorkerSlot<T> {
    generation: u64,
    tx: SyncSender<T>,
}

struct WorkerExitGuard<T> {
    state: Arc<Mutex<Option<WorkerSlot<T>>>>,
    generation: u64,
}

impl<T> Drop for WorkerExitGuard<T> {
    fn drop(&mut self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .is_some_and(|slot| slot.generation == self.generation)
        {
            *guard = None;
        }
    }
}

pub(crate) struct LazySingleWorker<T: Send + 'static> {
    state: Arc<Mutex<Option<WorkerSlot<T>>>>,
    next_generation: AtomicU64,
    thread_name: &'static str,
    queue_cap: usize,
    idle_exit: Duration,
    stack_size: usize,
}

impl<T: Send + 'static> Drop for LazySingleWorker<T> {
    fn drop(&mut self) {
        // Clear the stored SyncSender so any idle worker wakes immediately with Disconnected.
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }
}

impl<T: Send + 'static> LazySingleWorker<T> {
    pub(crate) fn new(
        thread_name: &'static str,
        queue_cap: usize,
        idle_exit: Duration,
        stack_size: usize,
    ) -> Self {
        Self {
            state: Arc::new(Mutex::new(None)),
            next_generation: AtomicU64::new(1),
            thread_name,
            queue_cap: queue_cap.max(1),
            idle_exit,
            stack_size,
        }
    }

    /// Submits `item` without blocking. Serializes `try_send` under the state lock
    /// against idle-timeout exit so commands are never silently lost or rejected on
    /// an idle pool. `make_handler` returns a closure returning `false` to stop.
    pub(crate) fn submit<F, H>(&self, mut item: T, make_handler: F) -> Result<(), T>
    where
        F: FnOnce() -> H,
        H: FnMut(T) -> bool + Send + 'static,
    {
        let mut slot = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = slot.as_ref() {
            match existing.tx.try_send(item) {
                Ok(()) => return Ok(()),
                Err(mpsc::TrySendError::Full(returned)) => return Err(returned),
                Err(mpsc::TrySendError::Disconnected(recovered)) => {
                    *slot = None;
                    item = recovered;
                }
            }
        }

        let (tx, rx) = mpsc::sync_channel::<T>(self.queue_cap);
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);
        let state_ref = Arc::clone(&self.state);
        let idle_exit = self.idle_exit;
        let mut handler = make_handler();
        if thread::Builder::new()
            .name(self.thread_name.to_owned())
            .stack_size(self.stack_size)
            .spawn(move || {
                let _exit_guard = WorkerExitGuard {
                    state: Arc::clone(&state_ref),
                    generation,
                };
                loop {
                    match rx.recv_timeout(idle_exit) {
                        Ok(work) => {
                            if !handler(work) {
                                break;
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            let mut guard = state_ref.lock().unwrap_or_else(|e| e.into_inner());
                            if let Ok(work) = rx.try_recv() {
                                drop(guard);
                                if !handler(work) {
                                    break;
                                }
                            } else {
                                if guard.as_ref().is_some_and(|s| s.generation == generation) {
                                    *guard = None;
                                }
                                break;
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            })
            .is_err()
        {
            return Err(item);
        }
        // `slot` is still locked and `queue_cap >= 1`, so even if the new thread
        // immediately hit `Timeout`, it blocks on `state_ref` until `item` is queued.
        if let Err(err) = tx.try_send(item) {
            return Err(match err {
                mpsc::TrySendError::Full(i) | mpsc::TrySendError::Disconnected(i) => i,
            });
        }
        *slot = Some(WorkerSlot { generation, tx });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn lazy_worker_respawns_after_idle_exit_and_after_panic() {
        struct SignalOnDrop(mpsc::Sender<()>);
        impl Drop for SignalOnDrop {
            fn drop(&mut self) {
                let _ = self.0.send(());
            }
        }

        let pool = LazySingleWorker::<u32>::new(
            "test-lazy-worker",
            4,
            Duration::from_millis(30),
            512 * 1024,
        );
        let (tx, rx) = mpsc::channel();
        let (exited1_tx, exited1_rx) = mpsc::channel();
        let tx1 = tx.clone();
        pool.submit(1, move || {
            let _on_exit = SignalOnDrop(exited1_tx);
            move |v| {
                let _ = &_on_exit;
                let _ = tx1.send(v);
                true
            }
        })
        .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), 1);

        // Wait deterministically for worker #1 to complete its idle exit
        // (`_exit_guard` runs before captured `handler` drops).
        exited1_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        let (exited2_tx, exited2_rx) = mpsc::channel();
        let tx2 = tx.clone();
        pool.submit(2, move || {
            let _on_exit = SignalOnDrop(exited2_tx);
            move |v| {
                let _ = &_on_exit;
                if v == 2 {
                    panic!("simulated worker panic");
                }
                let _ = tx2.send(v);
                true
            }
        })
        .unwrap();
        exited2_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        // Pool must recover cleanly after a worker panic instead of staying bricked.
        let tx3 = tx.clone();
        pool.submit(3, move || {
            move |v| {
                let _ = tx3.send(v);
                true
            }
        })
        .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), 3);
    }

    #[test]
    fn dropping_lazy_worker_wakes_idle_thread_immediately() {
        let exited = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = mpsc::channel();
        {
            let pool = LazySingleWorker::<u32>::new(
                "test-lazy-drop",
                4,
                Duration::from_secs(60),
                512 * 1024,
            );
            let flag = Arc::clone(&exited);
            struct OnDrop(Arc<AtomicUsize>);
            impl Drop for OnDrop {
                fn drop(&mut self) {
                    self.0.fetch_add(1, Ordering::SeqCst);
                }
            }
            pool.submit(1, move || {
                let _guard = OnDrop(flag);
                move |_| {
                    let _ = _guard.0.load(Ordering::Relaxed);
                    let _ = started_tx.send(());
                    true
                }
            })
            .unwrap();
            started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        }
        // Must exit far faster than the 60s idle timeout.
        for _ in 0..40 {
            if exited.load(Ordering::SeqCst) == 1 {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(exited.load(Ordering::SeqCst), 1);
    }
}
