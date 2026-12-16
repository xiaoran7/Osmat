use serde_json::json;
use std::sync::{mpsc, Mutex};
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
pub(crate) struct Dictation(Mutex<Option<(String, mpsc::Sender<Signal>)>>);

impl Dictation {
    pub fn cancel(&self) {
        if let Some((_, sender)) = self.0.lock().unwrap().take() {
            let _ = sender.send(Signal::Cancel);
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
    let (sender, receiver) = mpsc::channel();
    state.cancel();
    *state.0.lock().unwrap() = Some((id.clone(), sender));
    std::thread::spawn(move || {
        let emit = |phase: &str, text: &str| {
            let detail = json!({ "id": id, "phase": phase, "text": text });
            let _ = window.eval(&format!(
                "window.dispatchEvent(new CustomEvent('osmat-dictation',{{detail:{detail}}}))"
            ));
        };
        let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
            .ok()
            .and_then(|()| {
                let result = listen(&language, receiver, emit);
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
        let state = window.state::<Dictation>();
        let mut active = state.0.lock().unwrap();
        if active.as_ref().is_some_and(|(key, _)| key == &id) {
            *active = None;
        }
    });
}

#[tauri::command]
pub(crate) fn osmat_finish_dictation(state: State<'_, Dictation>, id: String, cancel: bool) {
    if let Some((key, sender)) = state.0.lock().unwrap().as_ref() {
        if *key == id {
            let _ = sender.send(if cancel { Signal::Cancel } else { Signal::Stop });
        }
    }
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
        if receiver.try_recv().is_ok() {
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
            let mut event = SPEVENT::default();
            let mut count = 0;
            context.GetEvents(1, &mut event, &mut count)?;
            if count == 0 {
                continue;
            }
            let kind = SPEVENTENUM(event._bitfield & 0xffff);
            if kind == SPEI_END_SR_STREAM {
                if HRESULT(event.lParam.0 as i32).is_err() {
                    emit("error", "audio-capture");
                } else {
                    emit("final", &text);
                }
                return Ok(());
            }
            if event.lParam.0 == 0 || event._bitfield >> 16 != SPET_LPARAM_IS_OBJECT.0 {
                continue;
            }
            let result = ISpRecoResult::from_raw(event.lParam.0 as _);
            let mut phrase = PWSTR::null();
            let mut attributes = 0;
            result.GetText(
                0,
                SPPR_ALL_ELEMENTS.0 as u32,
                true,
                &mut phrase,
                Some(&mut attributes),
            )?;
            let value = take_text(phrase)?;
            let join = phrase_separator(previous, attributes);
            let preview = format!("{text}{join}{value}");
            emit("partial", &preview);
            if kind == SPEI_RECOGNITION {
                text = preview;
                previous = attributes;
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
}
