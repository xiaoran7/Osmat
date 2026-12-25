use super::*;
use windows_sys::Win32::Foundation::{CloseHandle, POINT};
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GA_ROOT, GetAncestor, GetWindowThreadProcessId, WindowFromPoint,
};

pub(in crate::remote_network) fn check_window(hwnd: HWND) -> Result<(), String> {
    unsafe {
        if IsWindow(hwnd) == 0 {
            return Err("window_not_found".into());
        }
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || pid == std::process::id() {
            return Err("window_protected".into());
        }
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return Err("window_protected".into());
        }
        let mut path = [0u16; 1024];
        let mut len = path.len() as u32;
        let queried = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut len);
        CloseHandle(process);
        if queried == 0 {
            return Err("window_protected".into());
        }
        let path = String::from_utf16_lossy(&path[..len as usize]).to_ascii_lowercase();
        match path.rsplit('\\').next() {
            Some(
                "keepassxc.exe"
                | "consent.exe"
                | "logonui.exe"
                | "osmat.exe"
                | "osmat-desktop.exe"
                | "osmat-runner.exe"
                | "osmat-win-driver.exe"
                | "agenthub-runner.exe",
            ) => Err("window_protected".into()),
            _ => Ok(()),
        }
    }
}

pub(super) fn focus_window(hwnd_val: usize) -> Result<(), String> {
    let hwnd = hwnd_val as HWND;
    check_window(hwnd)?;
    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        if GetForegroundWindow() != hwnd {
            SetForegroundWindow(hwnd);
        }
        if GetForegroundWindow() != hwnd || IsIconic(hwnd) != 0 {
            return Err("window_not_focused".into());
        }
    }
    Ok(())
}

fn mouse_position(params: &Value, hwnd: HWND) -> Result<INPUT, String> {
    let coordinate = |name: &str| {
        params[name]
            .as_f64()
            .filter(|value| (0.0..=1.0).contains(value))
            .ok_or("invalid_desktop_input")
    };
    unsafe {
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: GetSystemMetrics(SM_CXSCREEN),
            bottom: GetSystemMetrics(SM_CYSCREEN),
        };
        if !hwnd.is_null() && GetWindowRect(hwnd, &mut rect) == 0 {
            return Err("window_not_found".into());
        }
        let pixel = |start: i32, end: i32, ratio: f64| {
            start + (ratio * f64::from((end - start - 1).max(0))).round() as i32
        };
        let point = POINT {
            x: pixel(rect.left, rect.right, coordinate("x")?),
            y: pixel(rect.top, rect.bottom, coordinate("y")?),
        };
        let target = GetAncestor(WindowFromPoint(point), GA_ROOT);
        if !hwnd.is_null() && target != hwnd {
            return Err("window_obscured".into());
        }
        check_window(target)?;
        let absolute = |position: i32, origin: i32, size: i32| {
            ((f64::from(position - origin) + 0.5) * 65536.0 / f64::from(size.max(1))) as i32
        };
        Ok(mouse_input(
            absolute(
                point.x,
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
            ),
            absolute(
                point.y,
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            ),
            0,
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        ))
    }
}

fn keyboard_inputs(params: &Value) -> Result<Vec<INPUT>, String> {
    let (text, state) = if params["kind"] == "text" {
        (params["text"].as_str().unwrap_or_default(), "press")
    } else {
        let key = params["key"].as_str().unwrap_or_default();
        let code = params["code"].as_str().unwrap_or_default();
        let state = params["state"].as_str().unwrap_or("press");
        let modifiers = [
            ("ctrl", VK_CONTROL),
            ("alt", VK_MENU),
            ("shift", VK_SHIFT),
            ("meta", VK_LWIN),
        ];
        if let Some(vk) = map_key_to_vk(key, code) {
            let mut inputs = Vec::new();
            let held = modifiers
                .iter()
                .filter(|(name, modifier)| params[*name] == true && *modifier != vk);
            if state != "up" {
                inputs.extend(held.clone().map(|(_, modifier)| key_input(*modifier, 0, 0)));
                inputs.push(key_input(vk, 0, 0));
            }
            if state != "down" {
                inputs.push(key_input(vk, 0, KEYEVENTF_KEYUP));
                inputs.extend(
                    held.rev()
                        .map(|(_, modifier)| key_input(*modifier, 0, KEYEVENTF_KEYUP)),
                );
            }
            return Ok(inputs);
        }
        if key.chars().count() != 1
            || params["ctrl"] == true
            || params["alt"] == true
            || params["meta"] == true
        {
            return Err("unsupported_input_key".into());
        }
        (key, state)
    };
    if text.is_empty() || text.encode_utf16().count() > 2048 {
        return Err("invalid_desktop_input".into());
    }
    let mut inputs = Vec::new();
    for unit in text.encode_utf16() {
        if state != "up" {
            inputs.push(key_input(0, unit, KEYEVENTF_UNICODE));
        }
        if state != "down" {
            inputs.push(key_input(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
        }
    }
    Ok(inputs)
}

fn button_flags(params: &Value) -> Result<(u32, u32), String> {
    match params["button"].as_str().unwrap_or("left") {
        "right" => Ok((MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)),
        "middle" => Ok((MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP)),
        "left" => Ok((MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)),
        _ => Err("invalid_desktop_input".into()),
    }
}

fn prepare_inputs(params: &Value, hwnd: HWND) -> Result<Vec<INPUT>, String> {
    let kind = params["kind"].as_str().unwrap_or_default();
    if matches!(kind, "key" | "text") {
        return keyboard_inputs(params);
    }
    let (down, up) = button_flags(params)?;
    let mut inputs = vec![mouse_position(params, hwnd)?];
    match kind {
        "move" => {}
        "mousedown" => inputs.push(mouse_input(0, 0, 0, down)),
        "mouseup" => inputs.push(mouse_input(0, 0, 0, up)),
        "click" | "dblclick" => {
            for _ in 0..if kind == "click" { 1 } else { 2 } {
                inputs.push(mouse_input(0, 0, 0, down));
                inputs.push(mouse_input(0, 0, 0, up));
            }
        }
        "wheel" => {
            for (field, flag) in [
                ("delta_y", MOUSEEVENTF_WHEEL),
                ("delta_x", MOUSEEVENTF_HWHEEL),
            ] {
                if let Some(delta) = params[field].as_i64().filter(|delta| *delta != 0) {
                    inputs.push(mouse_input(0, 0, delta as u32, flag));
                }
            }
        }
        _ => return Err("unsupported_input_kind".into()),
    }
    Ok(inputs)
}

/// Lets go of a button this process pressed. It never moves the pointer or
/// targets a window, so callers must own the press.
pub(in crate::remote_network) fn release_button(params: &Value) -> Result<(), String> {
    send_inputs(&[mouse_input(0, 0, 0, button_flags(params)?.1)])
}

pub(super) fn dispatch_input(params: &Value) -> Result<(), String> {
    let hwnd = match params.get("hwnd") {
        None => null_mut(),
        Some(value) => value
            .as_u64()
            .filter(|id| *id > 0)
            .ok_or("window_not_found")? as HWND,
    };
    let inputs = prepare_inputs(params, hwnd)?;
    let foreground = unsafe { GetForegroundWindow() };
    if !hwnd.is_null() && foreground != hwnd {
        return Err("window_not_focused".into());
    }
    check_window(foreground)?;
    send_inputs(&inputs)
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), String> {
    let sent = unsafe {
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            size_of::<INPUT>() as i32,
        )
    };
    match sent as usize {
        0 => Err("desktop_input_blocked".into()),
        count if count != inputs.len() => Err("desktop_input_partial".into()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keyboard_sequences_and_invalid_targets() {
        let text = keyboard_inputs(&json!({"kind":"text","text":"测A"})).unwrap();
        assert_eq!(text.len(), 4);
        assert_eq!(unsafe { text[0].Anonymous.ki.wScan }, '测' as u16);
        let shortcut = keyboard_inputs(&json!({"kind":"key","key":"a","ctrl":true})).unwrap();
        assert_eq!(shortcut.len(), 4);
        assert!(keyboard_inputs(&json!({"kind":"key","key":"Unknown"})).is_err());
        assert!(focus_window(0).is_err());
        assert!(dispatch_input(&json!({"kind":"key","key":"Enter","hwnd":0})).is_err());
    }
}
