use serde::Serialize;
use windows::core::PWSTR;
use windows::Win32::System::RemoteDesktop::{
    WTSActive, WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW,
    WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK, WTS_SESSIONSTATE_UNLOCK,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopSession {
    Ready,
    Locked,
    Disconnected,
    Unknown,
}

impl DesktopSession {
    fn classify(active: bool, flags: u32) -> Self {
        match (active, flags) {
            (false, _) => Self::Disconnected,
            (true, WTS_SESSIONSTATE_LOCK) => Self::Locked,
            (true, WTS_SESSIONSTATE_UNLOCK) => Self::Ready,
            _ => Self::Unknown,
        }
    }

    pub fn current() -> Self {
        let mut buffer = PWSTR::null();
        let mut bytes = 0;
        // WTS owns the returned buffer. Read only level 1, then release it on every path.
        unsafe {
            if WTSQuerySessionInformationW(
                None,
                WTS_CURRENT_SESSION,
                WTSSessionInfoEx,
                &mut buffer,
                &mut bytes,
            )
            .is_err()
                || buffer.is_null()
            {
                return Self::Unknown;
            }
            let info = buffer.0.cast::<WTSINFOEXW>();
            let state = if bytes as usize >= std::mem::size_of::<WTSINFOEXW>() && (*info).Level == 1
            {
                let session = &(*info).Data.WTSInfoExLevel1;
                Self::classify(
                    session.SessionState == WTSActive,
                    session.SessionFlags as u32,
                )
            } else {
                Self::Unknown
            };
            WTSFreeMemory(buffer.0.cast());
            state
        }
    }

    pub fn require_ready(self) -> Result<(), String> {
        let error = match self {
            Self::Ready => return Ok(()),
            Self::Locked => "DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。",
            Self::Disconnected => "DESKTOP_DISCONNECTED: 请重新连接 Windows 会话后重试。",
            Self::Unknown => "DESKTOP_SESSION_UNKNOWN: 无法确认桌面状态，请重新检测。",
        };
        Err(error.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_active_unlocked_session_allows_control() {
        assert!(DesktopSession::classify(true, 1).require_ready().is_ok());
        for (active, flags, code) in [
            (true, 0, "DESKTOP_LOCKED"),
            (false, 1, "DESKTOP_DISCONNECTED"),
            (true, u32::MAX, "DESKTOP_SESSION_UNKNOWN"),
        ] {
            let state = DesktopSession::classify(active, flags);
            assert!(state.require_ready().unwrap_err().starts_with(code));
        }
    }
}
