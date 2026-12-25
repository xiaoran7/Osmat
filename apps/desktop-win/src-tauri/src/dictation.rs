use serde_json::json;
use std::sync::{mpsc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use tauri::{Manager, State, WebviewWindow};
use windows::core::{w, Interface, Result, HRESULT, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::E_ACCESSDENIED;
use windows::Win32::Globalization::{GetLocaleInfoW, LocaleNameToLCID, LOCALE_SISO639LANGNAME};
use windows::Win32::Media::Audio::WAVE_MAPPER;
use windows::Win32::Media::Speech::*;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_MULTITHREADED,
};

enum Signal {
    Stop,
    Cancel,
}

const CONTROL_POLL_MS: u32 = 80;

#[derive(Default)]
struct DictationState {
    active: Option<(String, mpsc::Sender<Signal>)>,
    worker: Option<JoinHandle<()>>,
}

#[derive(Default)]
pub(crate) struct Dictation(Mutex<DictationState>);

impl Dictation {
    fn lock_state(&self) -> MutexGuard<'_, DictationState> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn cancel(&self) {
        if let Some((_, sender)) = self.lock_state().active.take() {
            let _ = sender.send(Signal::Cancel);
        }
    }

    fn finish(&self, id: &str, cancel: bool) {
        if let Some((key, sender)) = self.lock_state().active.as_ref() {
            if key == id {
                let _ = sender.send(if cancel { Signal::Cancel } else { Signal::Stop });
            }
        }
    }

    fn clear_active(&self, id: &str) {
        let mut state = self.lock_state();
        if state.active.as_ref().is_some_and(|(key, _)| key == id) {
            state.active = None;
        }
    }

    fn start_worker(
        &self,
        id: String,
        run: impl FnOnce(mpsc::Receiver<Signal>) + Send + 'static,
    ) {
        let (sender, receiver) = mpsc::channel();
        let mut state = self.lock_state();
        if let Some((_, prior_sender)) = state.active.take() {
            let _ = prior_sender.send(Signal::Cancel);
        }
        let previous = state.worker.take();
        let handle = std::thread::spawn(move || {
            if let Some(previous) = previous {
                let _ = previous.join();
            }
            run(receiver);
        });
        state.active = Some((id, sender));
        state.worker = Some(handle);
    }
}

fn handle_early_signal(receiver: &mpsc::Receiver<Signal>, emit: &impl Fn(&str, &str)) -> bool {
    match receiver.try_recv() {
        Ok(Signal::Stop) => {
            emit("final", "");
            true
        }
        Ok(Signal::Cancel) | Err(mpsc::TryRecvError::Disconnected) => true,
        Err(mpsc::TryRecvError::Empty) => false,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum DrainStep {
    Continue,
    Done,
}

fn drain_queued_events<T, E>(
    receiver: &mpsc::Receiver<Signal>,
    mut on_stop: impl FnMut() -> std::result::Result<(), E>,
    mut next_event: impl FnMut() -> std::result::Result<Option<T>, E>,
    mut handle_event: impl FnMut(T) -> std::result::Result<DrainStep, E>,
) -> std::result::Result<DrainStep, E> {
    loop {
        match receiver.try_recv() {
            Ok(Signal::Cancel) | Err(mpsc::TryRecvError::Disconnected) => {
                return Ok(DrainStep::Done);
            }
            Ok(Signal::Stop) => on_stop()?,
            Err(mpsc::TryRecvError::Empty) => {}
        }
        let Some(event) = next_event()? else {
            return Ok(DrainStep::Continue);
        };
        if handle_event(event)? == DrainStep::Done {
            return Ok(DrainStep::Done);
        }
    }
}

#[tauri::command]
pub(crate) fn osmat_start_dictation(
    window: WebviewWindow,
    state: State<'_, Dictation>,
    id: String,
    language: String,
) {
    state.start_worker(id.clone(), move |receiver| {
        let emit = |phase: &str, text: &str| {
            let detail = json!({ "id": id, "phase": phase, "text": text });
            let _ = window.eval(&format!(
                "window.dispatchEvent(new CustomEvent('osmat-dictation',{{detail:{detail}}}))"
            ));
        };
        if !handle_early_signal(&receiver, &emit) {
            let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
                .ok()
                .and_then(|()| {
                    let result = listen(&language, receiver, &emit);
                    unsafe { CoUninitialize() };
                    result
                });
            if let Err(error) = result {
                let reason = if error.code() == E_ACCESSDENIED {
                    "not-allowed"
                } else {
                    "failed"
                };
                emit("error", reason);
            }
        }
        window.state::<Dictation>().clear_active(&id);
    });
}

#[tauri::command]
pub(crate) fn osmat_finish_dictation(state: State<'_, Dictation>, id: String, cancel: bool) {
    state.finish(&id, cancel);
}

unsafe fn take_text(value: PWSTR) -> Result<String> {
    let text = value.to_string();
    CoTaskMemFree(Some(value.0.cast()));
    Ok(text?)
}

fn matches_language(locale: u32, language: &str) -> bool {
    let primary = language.split('-').next().unwrap_or_default();
    let mut name = vec![0; primary.len() + 1];
    let length = unsafe { GetLocaleInfoW(locale, LOCALE_SISO639LANGNAME, Some(&mut name)) };
    length > 1
        && String::from_utf16_lossy(&name[..length as usize - 1]).eq_ignore_ascii_case(primary)
}

fn recognizer_for(language: &str) -> Result<Option<ISpObjectToken>> {
    unsafe {
        let category: ISpObjectTokenCategory =
            CoCreateInstance(&SpObjectTokenCategory, None, CLSCTX_INPROC_SERVER)?;
        category.SetId(SPCAT_RECOGNIZERS, false)?;
        let locale = LocaleNameToLCID(&HSTRING::from(language), 0);
        let tokens = category.EnumTokens(PCWSTR::null(), PCWSTR::null())?;
        let mut count = 0;
        tokens.GetCount(&mut count)?;
        let mut fallback = None;
        for index in 0..count {
            let token = tokens.Item(index)?;
            let Ok(value) = token
                .OpenKey(SPTOKENKEY_ATTRIBUTES)
                .and_then(|key| key.GetStringValue(w!("Language")))
            else {
                continue;
            };
            for tag in take_text(value)?.split(';') {
                let Ok(candidate) = u32::from_str_radix(tag.trim(), 16) else {
                    continue;
                };
                if candidate == locale && locale != 0 {
                    return Ok(Some(token));
                }
                if fallback.is_none() && matches_language(candidate, language) {
                    fallback = Some(token.clone());
                }
            }
        }
        Ok(fallback)
    }
}

fn listen(
    language: &str,
    receiver: mpsc::Receiver<Signal>,
    emit: impl Fn(&str, &str),
) -> Result<()> {
    unsafe {
        let Some(token) = recognizer_for(language)? else {
            emit("error", "language-not-supported");
            return Ok(());
        };
        let engine: ISpRecognizer =
            CoCreateInstance(&SpInprocRecognizer, None, CLSCTX_INPROC_SERVER)?;
        engine.SetRecognizer(&token)?;
        let microphone: ISpMMSysAudio = CoCreateInstance(&SpMMAudioIn, None, CLSCTX_INPROC_SERVER)?;
        microphone.SetDeviceId(WAVE_MAPPER)?;
        engine.SetInput(&microphone, true)?;
        recognize(&engine, receiver, emit)
    }
}

fn phrase_separator(previous: u8, current: u8) -> &'static str {
    if current & SPAF_CONSUME_LEADING_SPACES.0 as u8 != 0 {
        ""
    } else if previous & SPAF_TWO_TRAILING_SPACES.0 as u8 != 0 {
        "  "
    } else if previous & SPAF_ONE_TRAILING_SPACE.0 as u8 != 0 {
        " "
    } else {
        ""
    }
}

fn recognize(
    engine: &ISpRecognizer,
    receiver: mpsc::Receiver<Signal>,
    emit: impl Fn(&str, &str),
) -> Result<()> {
    unsafe {
        let context = engine.CreateRecoContext()?;
        let interest = [
            SPEI_RESERVED1,
            SPEI_RESERVED2,
            SPEI_RECOGNITION,
            SPEI_HYPOTHESIS,
            SPEI_END_SR_STREAM,
        ]
        .iter()
        .fold(0u64, |mask, kind| mask | (1 << kind.0));
        context.SetNotifyWin32Event()?;
        context.SetInterest(interest, interest)?;
        let grammar = context.CreateGrammar(0)?;
        grammar.LoadDictation(PCWSTR::null(), SPLO_STATIC)?;
        if handle_early_signal(&receiver, &emit) {
            return Ok(());
        }
        grammar.SetDictationState(SPRS_ACTIVE)?;
        emit("listening", "");
        let mut text = String::new();
        let mut previous = 0;
        loop {
            match receiver.try_recv() {
                Ok(Signal::Cancel) | Err(mpsc::TryRecvError::Disconnected) => return Ok(()),
                Ok(Signal::Stop) => engine.SetRecoState(SPRST_INACTIVE)?,
                Err(mpsc::TryRecvError::Empty) => {}
            }
            context.WaitForNotifyEvent(CONTROL_POLL_MS)?;
            let step = drain_queued_events(
                &receiver,
                || unsafe { engine.SetRecoState(SPRST_INACTIVE) },
                || {
                    let mut event = SPEVENT::default();
                    let mut count = 0;
                    unsafe { context.GetEvents(1, &mut event, &mut count)? };
                    Ok((count > 0).then_some(event))
                },
                |event| {
                    let kind = SPEVENTENUM(event._bitfield & 0xffff);
                    if kind == SPEI_END_SR_STREAM {
                        if HRESULT(event.lParam.0 as i32).is_err() {
                            emit("error", "audio-capture");
                        } else {
                            emit("final", &text);
                        }
                        return Ok(DrainStep::Done);
                    }
                    if event.lParam.0 == 0 || event._bitfield >> 16 != SPET_LPARAM_IS_OBJECT.0 {
                        return Ok(DrainStep::Continue);
                    }
                    let result = unsafe { ISpRecoResult::from_raw(event.lParam.0 as _) };
                    let mut phrase = PWSTR::null();
                    let mut attributes = 0;
                    unsafe {
                        result.GetText(
                            0,
                            SPPR_ALL_ELEMENTS.0 as u32,
                            true,
                            &mut phrase,
                            Some(&mut attributes),
                        )?;
                    }
                    let value = unsafe { take_text(phrase)? };
                    let join = phrase_separator(previous, attributes);
                    let preview = format!("{text}{join}{value}");
                    emit("partial", &preview);
                    if kind == SPEI_RECOGNITION {
                        text = preview;
                        previous = attributes;
                    }
                    Ok(DrainStep::Continue)
                },
            )?;
            if step == DrainStep::Done {
                return Ok(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_another_region_only_for_the_requested_language() {
        let locale = unsafe { LocaleNameToLCID(w!("en-GB"), 0) };
        assert!(matches_language(locale, "en-AU"));
        assert!(!matches_language(locale, "zh-Hant-HK"));
    }

    #[test]
    fn honors_the_engines_spacing_and_punctuation_flags() {
        let space = SPAF_ONE_TRAILING_SPACE.0 as u8;
        assert_eq!(phrase_separator(0, space), "");
        assert_eq!(phrase_separator(space, 0), " ");
        assert_eq!(phrase_separator(SPAF_TWO_TRAILING_SPACES.0 as u8, 0), "  ");
        assert_eq!(
            phrase_separator(space, SPAF_CONSUME_LEADING_SPACES.0 as u8),
            ""
        );
    }

    #[test]
    fn early_stop_emits_empty_final_while_cancel_and_disconnect_stay_silent() {
        let emitted = Mutex::new(Vec::<(String, String)>::new());
        let emit = |phase: &str, text: &str| {
            emitted
                .lock()
                .unwrap()
                .push((phase.to_string(), text.to_string()));
        };

        let (tx_empty, rx_empty) = mpsc::channel();
        assert!(!handle_early_signal(&rx_empty, &emit));
        assert!(emitted.lock().unwrap().is_empty());
        drop(tx_empty);

        let (tx_stop, rx_stop) = mpsc::channel();
        tx_stop.send(Signal::Stop).unwrap();
        assert!(handle_early_signal(&rx_stop, &emit));
        assert_eq!(
            *emitted.lock().unwrap(),
            vec![("final".to_string(), String::new())]
        );

        emitted.lock().unwrap().clear();
        let (tx_cancel, rx_cancel) = mpsc::channel();
        tx_cancel.send(Signal::Cancel).unwrap();
        assert!(handle_early_signal(&rx_cancel, &emit));
        assert!(emitted.lock().unwrap().is_empty());

        let (tx_drop, rx_drop) = mpsc::channel::<Signal>();
        drop(tx_drop);
        assert!(handle_early_signal(&rx_drop, &emit));
        assert!(emitted.lock().unwrap().is_empty());
    }

    #[test]
    fn rapid_restarts_and_cancel_then_start_serialize_workers() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::Duration;

        let dictation = Arc::new(Dictation::default());
        let active_workers = Arc::new(AtomicUsize::new(0));
        let max_concurrent = Arc::new(AtomicUsize::new(0));
        let log = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let enter_worker = |active: &AtomicUsize, max: &AtomicUsize| {
            let now = active.fetch_add(1, Ordering::SeqCst) + 1;
            max.fetch_max(now, Ordering::SeqCst);
        };

        // Start worker 1 and wait until it is running.
        let (w1_started_tx, w1_started_rx) = mpsc::channel();
        let (w1_release_tx, w1_release_rx) = mpsc::channel();
        {
            let active = Arc::clone(&active_workers);
            let max = Arc::clone(&max_concurrent);
            let log = Arc::clone(&log);
            let d = Arc::clone(&dictation);
            dictation.start_worker("1".to_string(), move |rx| {
                enter_worker(&active, &max);
                log.lock().unwrap().push("w1-start");
                w1_started_tx.send(()).unwrap();
                assert!(matches!(
                    rx.recv_timeout(Duration::from_secs(2)),
                    Ok(Signal::Cancel)
                ));
                w1_release_rx.recv_timeout(Duration::from_secs(2)).unwrap();
                log.lock().unwrap().push("w1-end");
                active.fetch_sub(1, Ordering::SeqCst);
                d.clear_active("1");
            });
        }
        w1_started_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        // Rapidly start worker 2 and worker 3 while worker 1 is still active.
        {
            let active = Arc::clone(&active_workers);
            let max = Arc::clone(&max_concurrent);
            let log = Arc::clone(&log);
            let d = Arc::clone(&dictation);
            dictation.start_worker("2".to_string(), move |rx| {
                enter_worker(&active, &max);
                assert!(handle_early_signal(&rx, &|_, _| panic!("unexpected emit")));
                log.lock().unwrap().push("w2-cancelled-early");
                active.fetch_sub(1, Ordering::SeqCst);
                d.clear_active("2");
            });
        }

        let (w3_started_tx, w3_started_rx) = mpsc::channel();
        let (w3_release_tx, w3_release_rx) = mpsc::channel();
        {
            let active = Arc::clone(&active_workers);
            let max = Arc::clone(&max_concurrent);
            let log = Arc::clone(&log);
            let d = Arc::clone(&dictation);
            dictation.start_worker("3".to_string(), move |rx| {
                enter_worker(&active, &max);
                assert!(!handle_early_signal(&rx, &|_, _| panic!("unexpected emit")));
                log.lock().unwrap().push("w3-start");
                w3_started_tx.send(()).unwrap();
                assert!(matches!(
                    rx.recv_timeout(Duration::from_secs(2)),
                    Ok(Signal::Cancel)
                ));
                w3_release_rx.recv_timeout(Duration::from_secs(2)).unwrap();
                log.lock().unwrap().push("w3-end");
                active.fetch_sub(1, Ordering::SeqCst);
                d.clear_active("3");
            });
        }

        // Release worker 1; worker 2 should exit early and then worker 3 should start.
        w1_release_tx.send(()).unwrap();
        w3_started_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        // Dictation::cancel must return without blocking on worker 3, yet keep worker handle for handoff.
        dictation.cancel();
        assert!(dictation.lock_state().active.is_none());
        assert!(dictation.lock_state().worker.is_some());

        let (w4_done_tx, w4_done_rx) = mpsc::channel();
        {
            let active = Arc::clone(&active_workers);
            let max = Arc::clone(&max_concurrent);
            let log = Arc::clone(&log);
            let d = Arc::clone(&dictation);
            dictation.start_worker("4".to_string(), move |_rx| {
                enter_worker(&active, &max);
                log.lock().unwrap().push("w4-run");
                active.fetch_sub(1, Ordering::SeqCst);
                d.clear_active("4");
                w4_done_tx.send(()).unwrap();
            });
        }

        // Worker 4 must wait until worker 3 exits.
        assert!(w4_done_rx.recv_timeout(Duration::from_millis(50)).is_err());
        w3_release_tx.send(()).unwrap();
        w4_done_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        if let Some(handle) = dictation.lock_state().worker.take() {
            handle.join().unwrap();
        }
        assert_eq!(max_concurrent.load(Ordering::SeqCst), 1);
        assert_eq!(
            *log.lock().unwrap(),
            vec!["w1-start", "w1-end", "w2-cancelled-early", "w3-start", "w3-end", "w4-run"]
        );
    }

    #[test]
    fn drain_queued_events_drains_burst_handles_stop_and_exits_on_cancel_or_done() {
        use std::collections::VecDeque;

        // 1. Drains an entire burst in one call and stops when queue empties.
        let (_tx, rx) = mpsc::channel::<Signal>();
        let mut queue = VecDeque::from([1, 2, 3]);
        let mut handled = Vec::new();
        let step = drain_queued_events::<i32, ()>(
            &rx,
            || panic!("unexpected stop"),
            || Ok(queue.pop_front()),
            |item| {
                handled.push(item);
                Ok(DrainStep::Continue)
            },
        )
        .unwrap();
        assert_eq!(step, DrainStep::Continue);
        assert_eq!(handled, vec![1, 2, 3]);

        // 2. Exits immediately when an event returns DrainStep::Done.
        let mut queue = VecDeque::from([10, 20, 30]);
        let mut handled = Vec::new();
        let step = drain_queued_events::<i32, ()>(
            &rx,
            || panic!("unexpected stop"),
            || Ok(queue.pop_front()),
            |item| {
                handled.push(item);
                Ok(if item == 20 {
                    DrainStep::Done
                } else {
                    DrainStep::Continue
                })
            },
        )
        .unwrap();
        assert_eq!(step, DrainStep::Done);
        assert_eq!(handled, vec![10, 20]);
        assert_eq!(queue, VecDeque::from([30]));

        // 3. Checks Cancel inside the drain loop and exits without popping further events.
        let (tx_cancel, rx_cancel) = mpsc::channel();
        let mut queue = VecDeque::from([1, 2, 3]);
        let mut handled = Vec::new();
        let step = drain_queued_events::<i32, ()>(
            &rx_cancel,
            || panic!("unexpected stop"),
            || Ok(queue.pop_front()),
            |item| {
                handled.push(item);
                if item == 1 {
                    tx_cancel.send(Signal::Cancel).unwrap();
                }
                Ok(DrainStep::Continue)
            },
        )
        .unwrap();
        assert_eq!(step, DrainStep::Done);
        assert_eq!(handled, vec![1]);
        assert_eq!(queue, VecDeque::from([2, 3]));

        // 4. Forwards Signal::Stop inside the drain loop without swallowing it.
        let (tx_stop, rx_stop) = mpsc::channel();
        let mut queue = VecDeque::from([1, 2]);
        let mut handled = Vec::new();
        let mut stop_count = 0usize;
        let step = drain_queued_events::<i32, ()>(
            &rx_stop,
            || {
                stop_count += 1;
                Ok(())
            },
            || Ok(queue.pop_front()),
            |item| {
                handled.push(item);
                if item == 1 {
                    tx_stop.send(Signal::Stop).unwrap();
                }
                Ok(DrainStep::Continue)
            },
        )
        .unwrap();
        assert_eq!(step, DrainStep::Continue);
        assert_eq!(stop_count, 1);
        assert_eq!(handled, vec![1, 2]);
    }

    #[test]
    fn poisoned_mutex_recovers_for_cancel_finish_start_and_cleanup() {
        use std::sync::Arc;
        use std::time::Duration;

        let dictation = Arc::new(Dictation::default());
        let (stale_tx, stale_rx) = mpsc::channel();
        let poisoned_ref = Arc::clone(&dictation);
        let _ = std::thread::spawn(move || {
            let mut guard = poisoned_ref.0.lock().unwrap();
            guard.active = Some(("stale".to_string(), stale_tx));
            panic!("simulate panic while holding dictation mutex");
        })
        .join();
        assert!(dictation.0.is_poisoned());

        // Dictation::cancel recovers from poison and cancels stale sender.
        dictation.cancel();
        assert!(matches!(
            stale_rx.recv_timeout(Duration::from_secs(1)),
            Ok(Signal::Cancel)
        ));

        // start_worker, finish, and clear_active all recover cleanly.
        let (done_tx, done_rx) = mpsc::channel();
        let d = Arc::clone(&dictation);
        dictation.start_worker("fresh".to_string(), move |rx| {
            let signal = rx.recv_timeout(Duration::from_secs(2)).unwrap();
            d.clear_active("fresh");
            done_tx.send(matches!(signal, Signal::Stop)).unwrap();
        });
        dictation.finish("fresh", false);
        assert!(done_rx.recv_timeout(Duration::from_secs(2)).unwrap());
        if let Some(handle) = dictation.lock_state().worker.take() {
            handle.join().unwrap();
        }
        assert!(dictation.lock_state().active.is_none());
    }
}
