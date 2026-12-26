// Author: Tanner
// Osmat — Thread-Local COM & IUIAutomation Session Lifecycle with Lightweight Focus CacheRequest

use std::cell::RefCell;
use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationTreeWalker,
    UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId,
    UIA_InvokePatternId, UIA_IsPasswordPropertyId, UIA_NamePropertyId,
    UIA_NativeWindowHandlePropertyId, UIA_ProcessIdPropertyId, UIA_SelectionItemPatternId,
    UIA_TogglePatternId, UIA_ValuePatternId, UIA_ValueValuePropertyId,
};

struct ComInitRollback(bool);

impl Drop for ComInitRollback {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

pub(crate) struct CachedUiaSession {
    uia: Option<IUIAutomation>,
    walker: Option<IUIAutomationTreeWalker>,
    cache_req: Option<IUIAutomationCacheRequest>,
    focus_cache_req: Option<IUIAutomationCacheRequest>,
    needs_co_uninit: bool,
}

impl CachedUiaSession {
    pub(crate) fn refs(
        &self,
    ) -> (
        &IUIAutomation,
        &IUIAutomationTreeWalker,
        &IUIAutomationCacheRequest,
    ) {
        (
            self.uia.as_ref().expect("uia present"),
            self.walker.as_ref().expect("walker present"),
            self.cache_req.as_ref().expect("cache_req present"),
        )
    }

    pub(crate) fn focus_refs(&self) -> (&IUIAutomation, &IUIAutomationCacheRequest) {
        (
            self.uia.as_ref().expect("uia present"),
            self.focus_cache_req
                .as_ref()
                .expect("focus_cache_req present"),
        )
    }
}

impl Drop for CachedUiaSession {
    fn drop(&mut self) {
        // Release COM interfaces strictly BEFORE balancing CoUninitialize on thread teardown.
        drop(self.focus_cache_req.take());
        drop(self.cache_req.take());
        drop(self.walker.take());
        drop(self.uia.take());
        if self.needs_co_uninit {
            unsafe {
                CoUninitialize();
            }
            self.needs_co_uninit = false;
        }
    }
}

thread_local! {
    static THREAD_UIA: RefCell<Option<CachedUiaSession>> = const { RefCell::new(None) };
}

unsafe fn create_uia_session(needs_co_uninit: bool) -> Result<CachedUiaSession, String> {
    let mut rollback = ComInitRollback(needs_co_uninit);
    let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
        .map_err(|e| format!("CoCreateInstance(CUIAutomation) failed: {e}"))?;
    let walker = uia
        .ControlViewWalker()
        .map_err(|e| format!("ControlViewWalker failed: {e}"))?;
    let cache_req = uia
        .CreateCacheRequest()
        .map_err(|e| format!("CreateCacheRequest failed: {e}"))?;
    for prop in [
        UIA_ProcessIdPropertyId,
        UIA_IsPasswordPropertyId,
        UIA_NamePropertyId,
        UIA_ControlTypePropertyId,
        UIA_AutomationIdPropertyId,
        UIA_BoundingRectanglePropertyId,
        UIA_ValueValuePropertyId,
    ] {
        cache_req
            .AddProperty(prop)
            .map_err(|e| format!("CacheRequest::AddProperty failed: {e}"))?;
    }
    for pat in [
        UIA_InvokePatternId,
        UIA_TogglePatternId,
        UIA_SelectionItemPatternId,
        UIA_ValuePatternId,
    ] {
        cache_req
            .AddPattern(pat)
            .map_err(|e| format!("CacheRequest::AddPattern failed: {e}"))?;
    }
    let focus_cache_req = uia
        .CreateCacheRequest()
        .map_err(|e| format!("CreateCacheRequest(focus) failed: {e}"))?;
    for prop in [
        UIA_ProcessIdPropertyId,
        UIA_IsPasswordPropertyId,
        UIA_NativeWindowHandlePropertyId,
    ] {
        focus_cache_req
            .AddProperty(prop)
            .map_err(|e| format!("CacheRequest(focus)::AddProperty failed: {e}"))?;
    }
    rollback.0 = false;
    Ok(CachedUiaSession {
        uia: Some(uia),
        walker: Some(walker),
        cache_req: Some(cache_req),
        focus_cache_req: Some(focus_cache_req),
        needs_co_uninit,
    })
}

pub(crate) fn with_thread_uia<R, F>(f: F) -> Result<R, String>
where
    F: FnOnce(&CachedUiaSession) -> Result<R, String>,
{
    THREAD_UIA.with(|cell| {
        let mut slot = cell.borrow_mut();
        if let Some(ref cached) = *slot {
            return f(cached);
        }
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            if hr == RPC_E_CHANGED_MODE {
                // Foreign STA thread owns CoUninitialize(); release COM interfaces immediately instead of TLS caching.
                let transient = create_uia_session(false)?;
                let out = f(&transient);
                drop(transient);
                return out;
            }
            if hr != S_OK && hr != S_FALSE {
                return Err(format!("CoInitializeEx failed: {hr:?}"));
            }
            *slot = Some(create_uia_session(true)?);
        }
        f(slot.as_ref().expect("CachedUiaSession initialized"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use windows::Win32::System::Com::COINIT_APARTMENTTHREADED;

    #[test]
    fn uia_session_handles_mta_and_sta_rpc_changed_mode_cleanly() {
        // 1. Fresh MTA thread initializes COM (S_OK) and balances CoUninitialize on thread exit.
        let mta = thread::spawn(|| {
            with_thread_uia(|session| {
                let _ = session.focus_refs();
                Ok(())
            })
        })
        .join()
        .expect("mta join");
        assert!(mta.is_ok(), "MTA UIA init failed: {mta:?}");

        // 2. Pre-initialized STA thread triggers RPC_E_CHANGED_MODE without TLS caching or double-uninit.
        let sta = thread::spawn(|| unsafe {
            let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            assert!(hr == S_OK || hr == S_FALSE);
            let res = with_thread_uia(|session| {
                let _ = session.focus_refs();
                Ok(())
            });
            THREAD_UIA.with(|cell| {
                assert!(
                    cell.borrow().is_none(),
                    "Foreign STA session must not be cached in TLS"
                );
            });
            CoUninitialize();
            res
        })
        .join()
        .expect("sta join");
        assert!(
            sta.is_ok(),
            "STA RPC_E_CHANGED_MODE UIA init failed: {sta:?}"
        );
    }
}
