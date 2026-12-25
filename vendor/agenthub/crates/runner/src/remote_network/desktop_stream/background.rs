use super::super::*;
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};

/// Runs work that may never return on its own thread, one request at a time.
/// Dropping this does not wait: a stuck thread exits once its work returns.
pub(super) struct Background<T> {
    ask: SyncSender<()>,
    answer: Receiver<T>,
    waiting: bool,
}

impl<T: Send + 'static> Background<T> {
    /// `start` runs on the new thread, so the work may own thread-bound handles.
    pub(super) fn spawn<W: FnMut() -> T>(start: impl FnOnce() -> W + Send + 'static) -> Self {
        let (ask, asked) = sync_channel(1);
        let (reply, answer) = sync_channel(1);
        thread::spawn(move || {
            let mut work = start();
            while asked.recv().is_ok() && reply.send(work()).is_ok() {}
        });
        Self {
            ask,
            answer,
            waiting: false,
        }
    }

    /// `Ok(None)` while the work is still running after `timeout`.
    pub(super) fn poll(&mut self, timeout: Duration) -> Result<Option<T>> {
        if !self.waiting {
            self.ask.send(())?;
            self.waiting = true;
        }
        match self.answer.recv_timeout(timeout) {
            Ok(answer) => {
                self.waiting = false;
                Ok(Some(answer))
            }
            Err(RecvTimeoutError::Timeout) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }
}
