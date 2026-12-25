#![cfg(windows)]
//! Pure `windows-sys` Host System Telemetry & Runner-Tunneled Remote Desktop Control.
//! Zero WebView2 / tray dependencies so `--no-default-features` headless
//! builds compile cleanly with full hardware telemetry, screen/window capture, and SendInput control.

use base64::Engine as _;
use serde_json::{Value, json};
use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::null_mut;
use std::thread;
use std::time::Duration;
use windows_sys::Win32::Foundation::{FILETIME, HWND, LPARAM, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CAPTUREBLT, CreateCompatibleDC, CreateDIBSection,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, GetDC, HALFTONE, ReleaseDC, SRCCOPY,
    SelectObject, SetStretchBltMode, StretchBlt,
};
use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use windows_sys::Win32::System::Registry::{
    HKEY, HKEY_LOCAL_MACHINE, KEY_READ, REG_DWORD, REG_EXPAND_SZ, REG_SZ, RegCloseKey,
    RegOpenKeyExW, RegQueryValueExW,
};
use windows_sys::Win32::System::SystemInformation::{
    GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX,
};
use windows_sys::Win32::System::Threading::GetSystemTimes;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetLastInputInfo, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    KEYEVENTF_UNICODE, LASTINPUTINFO, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END,
    VK_ESCAPE, VK_F1, VK_F12, VK_HOME, VK_LEFT, VK_LWIN, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN,
    VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetSystemMetrics, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, IsIconic, IsWindow, IsWindowVisible, SM_CXSCREEN, SM_CXVIRTUALSCREEN,
    SM_CYSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE,
    SetForegroundWindow, ShowWindow,
};
use windows_sys::core::BOOL;

const CF_UNICODETEXT_FMT: u32 = 13;
const PW_RENDERFULLCONTENT: u32 = 2;

unsafe extern "system" {
    fn PrintWindow(hwnd: HWND, hdcblt: *mut c_void, nflags: u32) -> BOOL;
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn read_hklm_sz(subkey: &str, value_name: &str) -> Option<String> {
    unsafe {
        let sub_w = to_wide_null(subkey);
        let val_w = to_wide_null(value_name);
        let mut hkey: HKEY = null_mut();
        if RegOpenKeyExW(HKEY_LOCAL_MACHINE, sub_w.as_ptr(), 0, KEY_READ, &mut hkey) != 0 {
            return None;
        }
        let mut reg_type: u32 = 0;
        let mut buf = [0u8; 2048];
        let mut len = buf.len() as u32;
        let status = RegQueryValueExW(
            hkey,
            val_w.as_ptr(),
            null_mut(),
            &mut reg_type,
            buf.as_mut_ptr(),
            &mut len,
        );
        RegCloseKey(hkey);
        if status != 0 || (reg_type != REG_SZ && reg_type != REG_EXPAND_SZ) || len < 2 {
            return None;
        }
        let mut wide: Vec<u16> = buf[..(len as usize / 2) * 2]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        while wide.last() == Some(&0) {
            wide.pop();
        }
        let s = String::from_utf16_lossy(&wide).trim().to_string();
        if s.is_empty() { None } else { Some(s) }
    }
}

fn read_hklm_dword(subkey: &str, value_name: &str) -> Option<u32> {
    unsafe {
        let sub_w = to_wide_null(subkey);
        let val_w = to_wide_null(value_name);
        let mut hkey: HKEY = null_mut();
        if RegOpenKeyExW(HKEY_LOCAL_MACHINE, sub_w.as_ptr(), 0, KEY_READ, &mut hkey) != 0 {
            return None;
        }
        let mut reg_type: u32 = 0;
        let mut raw: u32 = 0;
        let mut len = size_of::<u32>() as u32;
        let status = RegQueryValueExW(
            hkey,
            val_w.as_ptr(),
            null_mut(),
            &mut reg_type,
            (&mut raw as *mut u32).cast::<u8>(),
            &mut len,
        );
        RegCloseKey(hkey);
        if status == 0 && reg_type == REG_DWORD {
            Some(raw)
        } else {
            None
        }
    }
}

fn filetime_u64(ft: FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
}

pub(crate) fn collect_windows_system_status() -> Value {
    let hostname = std::env::var("COMPUTERNAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Windows-PC".to_string());
    let cpu_model = read_hklm_sz(
        r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
        "ProcessorNameString",
    )
    .unwrap_or_else(|| "Windows Processor".to_string());
    let logical_cores = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);

    let cpu_pct = unsafe {
        let (mut i1, mut k1, mut u1) = (
            FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            },
            FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            },
            FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            },
        );
        if GetSystemTimes(&mut i1, &mut k1, &mut u1) != 0 {
            thread::sleep(Duration::from_millis(160));
            let (mut i2, mut k2, mut u2) = (
                FILETIME {
                    dwLowDateTime: 0,
                    dwHighDateTime: 0,
                },
                FILETIME {
                    dwLowDateTime: 0,
                    dwHighDateTime: 0,
                },
                FILETIME {
                    dwLowDateTime: 0,
                    dwHighDateTime: 0,
                },
            );
            if GetSystemTimes(&mut i2, &mut k2, &mut u2) != 0 {
                let di = filetime_u64(i2).saturating_sub(filetime_u64(i1));
                let dk = filetime_u64(k2).saturating_sub(filetime_u64(k1));
                let du = filetime_u64(u2).saturating_sub(filetime_u64(u1));
                let total = dk.saturating_add(du);
                if total > 0 {
                    let busy = total.saturating_sub(di);
                    ((busy as f64 / total as f64) * 1000.0)
                        .clamp(0.0, 1000.0)
                        .round()
                        / 10.0
                } else {
                    0.0
                }
            } else {
                0.0
            }
        } else {
            0.0
        }
    };

    let (mem_total, mem_avail, mem_used, mem_pct) = unsafe {
        let mut ms: MEMORYSTATUSEX = std::mem::zeroed();
        ms.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut ms) != 0 && ms.ullTotalPhys > 0 {
            let total = ms.ullTotalPhys;
            let avail = ms.ullAvailPhys.min(total);
            let used = total.saturating_sub(avail);
            let pct = ((used as f64 / total as f64) * 1000.0).round() / 10.0;
            (total, avail, used, pct)
        } else {
            (0, 0, 0, 0.0)
        }
    };

    let drive = std::env::var("SystemDrive")
        .ok()
        .filter(|d| !d.trim().is_empty())
        .unwrap_or_else(|| "C:".to_string());
    let mount = if drive.ends_with('\\') {
        drive
    } else {
        format!("{drive}\\")
    };
    let (disk_total, disk_free, disk_used, disk_pct) = unsafe {
        let mw = to_wide_null(&mount);
        let (mut avail, mut total, mut tfree) = (0u64, 0u64, 0u64);
        if GetDiskFreeSpaceExW(mw.as_ptr(), &mut avail, &mut total, &mut tfree) != 0 && total > 0 {
            let free = avail.min(total);
            let used = total.saturating_sub(free);
            let pct = ((used as f64 / total as f64) * 1000.0).round() / 10.0;
            (total, free, used, pct)
        } else {
            (0, 0, 0, 0.0)
        }
    };

    let power = unsafe {
        let mut ps: SYSTEM_POWER_STATUS = std::mem::zeroed();
        if GetSystemPowerStatus(&mut ps) != 0 {
            let source = match ps.ACLineStatus {
                1 => "ac",
                0 => "battery",
                _ => "unknown",
            };
            let battery_pct = if ps.BatteryLifePercent <= 100 {
                Some(ps.BatteryLifePercent)
            } else {
                None
            };
            let charging = if ps.BatteryFlag == 255 || (ps.BatteryFlag & 128) != 0 {
                None
            } else {
                Some((ps.BatteryFlag & 8) != 0)
            };
            json!({ "source": source, "batteryPct": battery_pct, "charging": charging })
        } else {
            json!({ "source": "unknown", "batteryPct": Value::Null, "charging": Value::Null })
        }
    };

    let (activity_state, idle_secs) = unsafe {
        let mut lii = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if GetLastInputInfo(&mut lii) != 0 {
            let now_low32 = GetTickCount64() & 0xFFFF_FFFF;
            let last_ms = lii.dwTime as u64;
            let delta_ms = if now_low32 >= last_ms {
                now_low32 - last_ms
            } else {
                (0x1_0000_0000u64 - last_ms) + now_low32
            };
            let secs = delta_ms / 1000;
            (if secs < 300 { "active" } else { "idle" }, Some(secs))
        } else {
            ("unknown", None)
        }
    };

    let subkey = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let os_version = match (
        read_hklm_dword(subkey, "CurrentMajorVersionNumber"),
        read_hklm_dword(subkey, "CurrentMinorVersionNumber"),
        read_hklm_sz(subkey, "CurrentBuildNumber"),
    ) {
        (Some(maj), Some(min), Some(b)) => format!("{maj}.{min}.{b}"),
        (_, _, Some(b)) => format!("10.0.{b}"),
        _ => "Windows".to_string(),
    };

    json!({
        "ok": true,
        "source": "agenthub-runner",
        "hostname": hostname,
        "osName": "Windows",
        "osVersion": os_version,
        "arch": std::env::consts::ARCH,
        "activityState": activity_state,
        "idleSeconds": idle_secs,
        "power": power,
        "cpu": {
            "model": cpu_model,
            "logicalCores": logical_cores,
            "usagePct": cpu_pct,
        },
        "memory": {
            "totalBytes": mem_total,
            "availableBytes": mem_avail,
            "usedBytes": mem_used,
            "usedPct": mem_pct,
        },
        "disk": {
            "mount": mount,
            "totalBytes": disk_total,
            "freeBytes": disk_free,
            "usedBytes": disk_used,
            "usedPct": disk_pct,
        },
        "version": {
            "component": "agenthub-runner",
            "currentVersion": env!("CARGO_PKG_VERSION"),
        },
        "sampledAt": chrono::Utc::now().to_rfc3339(),
    })
}

pub(crate) fn dispatch_desktop_action(action: &str, params: &Value) -> Result<Value, String> {
    match action {
        "screen_info" => Ok(get_screen_info()),
        "list_windows" => Ok(json!({ "windows": list_visible_windows() })),
        "capture" => {
            let hwnd = params.get("hwnd").and_then(Value::as_u64).unwrap_or(0) as usize;
            let max_width = params
                .get("max_width")
                .and_then(Value::as_u64)
                .unwrap_or(1280)
                .clamp(320, 1920) as i32;
            let quality = params
                .get("quality")
                .and_then(Value::as_u64)
                .unwrap_or(65)
                .clamp(25, 90) as u8;
            let last_hash = params.get("last_hash").and_then(Value::as_str);
            capture_frame_jpeg(hwnd, max_width, quality, last_hash)
        }
        "focus_window" => {
            let hwnd = params.get("hwnd").and_then(Value::as_u64).unwrap_or(0) as usize;
            input::focus_window(hwnd)?;
            Ok(json!({ "focused": true, "hwnd": hwnd }))
        }
        "input" => {
            input::dispatch_input(params)?;
            Ok(json!({ "dispatched": true }))
        }
        "open_local_page" => {
            use windows_sys::Win32::UI::Shell::ShellExecuteW;
            use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
            let page = to_wide_null(params["url"].as_str().ok_or("invalid_local_page")?);
            let opened = unsafe {
                ShellExecuteW(
                    null_mut(),
                    windows_sys::w!("open"),
                    page.as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    SW_SHOWNORMAL,
                )
            };
            if opened as isize <= 32 {
                return Err("browser_unavailable".into());
            }
            Ok(json!({ "opened": true }))
        }
        "clipboard_get" => Ok(json!({ "text": read_clipboard_text().unwrap_or_default() })),
        "clipboard_set" => {
            let text = params.get("text").and_then(Value::as_str).unwrap_or("");
            write_clipboard_text(text)?;
            Ok(json!({ "written": true }))
        }
        _ => Err(format!("unsupported_desktop_action:{action}")),
    }
}

fn get_screen_info() -> Value {
    unsafe {
        let w = GetSystemMetrics(SM_CXSCREEN).max(1);
        let h = GetSystemMetrics(SM_CYSCREEN).max(1);
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(w);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(h);
        json!({
            "width": w,
            "height": h,
            "virtual_x": vx,
            "virtual_y": vy,
            "virtual_width": vw,
            "virtual_height": vh,
            "os": "windows",
        })
    }
}

fn list_visible_windows() -> Vec<Value> {
    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        unsafe {
            if IsWindowVisible(hwnd) == 0 || input::check_window(hwnd).is_err() {
                return 1;
            }
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return 1;
            }
            let mut buf = vec![0u16; (len as usize).min(256) + 1];
            let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if copied <= 0 {
                return 1;
            }
            let title = String::from_utf16_lossy(&buf[..copied as usize])
                .trim()
                .to_string();
            if title.is_empty() || title == "Program Manager" {
                return 1;
            }
            let mut rect: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut rect) == 0 {
                return 1;
            }
            let w = rect.right - rect.left;
            let h = rect.bottom - rect.top;
            let minimized = IsIconic(hwnd) != 0;
            if !minimized && (w < 80 || h < 60) {
                return 1;
            }
            let list = &mut *(lparam as *mut Vec<Value>);
            if list.len() < 32 {
                list.push(json!({
                    "hwnd": hwnd as usize,
                    "title": title,
                    "x": rect.left,
                    "y": rect.top,
                    "width": w.max(0),
                    "height": h.max(0),
                    "minimized": minimized,
                    "foreground": GetForegroundWindow() == hwnd,
                }));
            }
            1
        }
    }
    let mut windows: Vec<Value> = Vec::new();
    unsafe {
        EnumWindows(Some(enum_proc), (&mut windows as *mut Vec<Value>) as LPARAM);
    }
    windows
}

fn fnv1a_64_sampled(pixels: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    let step = (pixels.len() / 8192).max(1);
    let mut i = 0;
    while i < pixels.len() {
        hash ^= pixels[i] as u64;
        hash = hash.wrapping_mul(0x100000001b3);
        i += step;
    }
    hash
}

fn capture_frame_jpeg(
    hwnd_val: usize,
    max_width: i32,
    quality: u8,
    last_hash: Option<&str>,
) -> Result<Value, String> {
    unsafe {
        let (src_x, src_y, src_w, src_h, target_hwnd) = if hwnd_val > 0 {
            let hwnd = hwnd_val as HWND;
            input::check_window(hwnd)?;
            let mut rect: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut rect) == 0 {
                return Err("get_window_rect_failed".to_string());
            }
            let w = (rect.right - rect.left).max(1);
            let h = (rect.bottom - rect.top).max(1);
            (rect.left, rect.top, w, h, Some(hwnd))
        } else {
            let w = GetSystemMetrics(SM_CXSCREEN).max(1);
            let h = GetSystemMetrics(SM_CYSCREEN).max(1);
            (0, 0, w, h, None)
        };

        let (dst_w, dst_h) = if src_w > max_width {
            let scaled_h = ((src_h as i64 * max_width as i64) / src_w as i64).max(1) as i32;
            (max_width, scaled_h)
        } else {
            (src_w, src_h)
        };

        let screen_dc = GetDC(null_mut());
        if screen_dc.is_null() {
            return Err("get_dc_failed".to_string());
        }
        let dst_dc = CreateCompatibleDC(screen_dc);
        if dst_dc.is_null() {
            ReleaseDC(null_mut(), screen_dc);
            return Err("create_dc_failed".to_string());
        }

        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = dst_w;
        bmi.bmiHeader.biHeight = -dst_h;
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        let mut bits_ptr: *mut c_void = null_mut();
        let dib = CreateDIBSection(dst_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, null_mut(), 0);
        if dib.is_null() || bits_ptr.is_null() {
            DeleteDC(dst_dc);
            ReleaseDC(null_mut(), screen_dc);
            return Err("create_dib_failed".to_string());
        }
        let old_obj = SelectObject(dst_dc, dib);

        let blit_ok = if let Some(hwnd) = target_hwnd {
            let win_dc = CreateCompatibleDC(screen_dc);
            let mut w_bmi: BITMAPINFO = std::mem::zeroed();
            w_bmi.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            w_bmi.bmiHeader.biWidth = src_w;
            w_bmi.bmiHeader.biHeight = -src_h;
            w_bmi.bmiHeader.biPlanes = 1;
            w_bmi.bmiHeader.biBitCount = 32;
            w_bmi.bmiHeader.biCompression = BI_RGB;
            let mut w_bits: *mut c_void = null_mut();
            let w_dib =
                CreateDIBSection(win_dc, &w_bmi, DIB_RGB_COLORS, &mut w_bits, null_mut(), 0);
            if !win_dc.is_null() && !w_dib.is_null() {
                let w_old = SelectObject(win_dc, w_dib);
                let mut printed = PrintWindow(hwnd, win_dc, PW_RENDERFULLCONTENT) != 0;
                if !printed {
                    printed = PrintWindow(hwnd, win_dc, 0) != 0;
                }
                SetStretchBltMode(dst_dc, HALFTONE);
                let res = if printed {
                    StretchBlt(
                        dst_dc, 0, 0, dst_w, dst_h, win_dc, 0, 0, src_w, src_h, SRCCOPY,
                    ) != 0
                } else {
                    StretchBlt(
                        dst_dc,
                        0,
                        0,
                        dst_w,
                        dst_h,
                        screen_dc,
                        src_x,
                        src_y,
                        src_w,
                        src_h,
                        SRCCOPY | CAPTUREBLT,
                    ) != 0
                };
                SelectObject(win_dc, w_old);
                DeleteObject(w_dib);
                DeleteDC(win_dc);
                res
            } else {
                if !w_dib.is_null() {
                    DeleteObject(w_dib);
                }
                if !win_dc.is_null() {
                    DeleteDC(win_dc);
                }
                false
            }
        } else {
            SetStretchBltMode(dst_dc, HALFTONE);
            StretchBlt(
                dst_dc,
                0,
                0,
                dst_w,
                dst_h,
                screen_dc,
                src_x,
                src_y,
                src_w,
                src_h,
                SRCCOPY | CAPTUREBLT,
            ) != 0
        };

        GdiFlush();
        let px_len = (dst_w as usize) * (dst_h as usize) * 4;
        let bgra = std::slice::from_raw_parts(bits_ptr as *const u8, px_len);
        let hash_hex = format!("{:016x}", fnv1a_64_sampled(bgra));

        let result = if !blit_ok {
            Err("screen_capture_failed".to_string())
        } else if last_hash.is_some_and(|prev| prev == hash_hex) {
            Ok(json!({
                "unchanged": true,
                "hash": hash_hex,
                "width": src_w,
                "height": src_h,
                "scaled_width": dst_w,
                "scaled_height": dst_h,
                "origin_x": src_x,
                "origin_y": src_y,
            }))
        } else {
            let mut rgb = Vec::with_capacity((dst_w as usize) * (dst_h as usize) * 3);
            for chunk in bgra.chunks_exact(4) {
                rgb.push(chunk[2]);
                rgb.push(chunk[1]);
                rgb.push(chunk[0]);
            }
            let mut jpeg_buf: Vec<u8> = Vec::with_capacity(65_536);
            let encoder = jpeg_encoder::Encoder::new(&mut jpeg_buf, quality);
            encoder
                .encode(
                    &rgb,
                    dst_w as u16,
                    dst_h as u16,
                    jpeg_encoder::ColorType::Rgb,
                )
                .map_err(|e| format!("jpeg_encode_failed:{e}"))?;
            let data_b64 = base64::engine::general_purpose::STANDARD.encode(&jpeg_buf);
            Ok(json!({
                "unchanged": false,
                "mime": "image/jpeg",
                "data_b64": data_b64,
                "bytes": jpeg_buf.len(),
                "hash": hash_hex,
                "width": src_w,
                "height": src_h,
                "scaled_width": dst_w,
                "scaled_height": dst_h,
                "origin_x": src_x,
                "origin_y": src_y,
            }))
        };

        SelectObject(dst_dc, old_obj);
        DeleteObject(dib);
        DeleteDC(dst_dc);
        ReleaseDC(null_mut(), screen_dc);
        result
    }
}

#[path = "host_desktop_input.rs"]
mod input;
pub(super) use input::{check_window, release_button};

fn mouse_input(dx: i32, dy: i32, mouse_data: u32, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn key_input(vk: u16, scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn map_key_to_vk(key: &str, code: &str) -> Option<u16> {
    let k = key;
    let c = code.trim();
    match k {
        "Enter" => return Some(VK_RETURN),
        "Backspace" => return Some(VK_BACK),
        "Tab" => return Some(VK_TAB),
        "Escape" | "Esc" => return Some(VK_ESCAPE),
        "Delete" => return Some(VK_DELETE),
        "ArrowUp" => return Some(VK_UP),
        "ArrowDown" => return Some(VK_DOWN),
        "ArrowLeft" => return Some(VK_LEFT),
        "ArrowRight" => return Some(VK_RIGHT),
        "Home" => return Some(VK_HOME),
        "End" => return Some(VK_END),
        "PageUp" => return Some(VK_PRIOR),
        "PageDown" => return Some(VK_NEXT),
        " " | "Space" => return Some(VK_SPACE),
        "Control" => return Some(VK_CONTROL),
        "Alt" => return Some(VK_MENU),
        "Shift" => return Some(VK_SHIFT),
        "Meta" | "Win" => return Some(VK_LWIN),
        _ => {}
    }
    if let Some(rest) = k.strip_prefix('F').or_else(|| c.strip_prefix('F')) {
        if let Ok(n) = rest.parse::<u16>() {
            if (1..=12).contains(&n) {
                return Some(VK_F1 + (n - 1));
            }
        }
    }
    if let Some(ch) = c.strip_prefix("Key").and_then(|s| s.bytes().next()) {
        if ch.is_ascii_alphabetic() {
            return Some(ch.to_ascii_uppercase() as u16);
        }
    }
    if let Some(ch) = c.strip_prefix("Digit").and_then(|s| s.bytes().next()) {
        if ch.is_ascii_digit() {
            return Some(ch as u16);
        }
    }
    if k.len() == 1 {
        let b = k.as_bytes()[0];
        if b.is_ascii_alphanumeric() {
            return Some(b.to_ascii_uppercase() as u16);
        }
    }
    let _ = VK_F12;
    None
}

fn read_clipboard_text() -> Option<String> {
    unsafe {
        if OpenClipboard(null_mut()) == 0 {
            return None;
        }
        let handle = GetClipboardData(CF_UNICODETEXT_FMT);
        let text = if !handle.is_null() {
            let ptr = GlobalLock(handle) as *const u16;
            if !ptr.is_null() {
                let mut len = 0usize;
                while len < 65_536 && *ptr.add(len) != 0 {
                    len += 1;
                }
                let slice = std::slice::from_raw_parts(ptr, len);
                let s = String::from_utf16_lossy(slice);
                GlobalUnlock(handle);
                Some(s)
            } else {
                None
            }
        } else {
            None
        };
        CloseClipboard();
        text
    }
}

fn write_clipboard_text(text: &str) -> Result<(), String> {
    unsafe {
        if OpenClipboard(null_mut()) == 0 {
            return Err("open_clipboard_failed".to_string());
        }
        EmptyClipboard();
        let wide = to_wide_null(text);
        let bytes = wide.len() * size_of::<u16>();
        let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes);
        if hmem.is_null() {
            CloseClipboard();
            return Err("clipboard_alloc_failed".to_string());
        }
        let dst = GlobalLock(hmem) as *mut u16;
        if dst.is_null() {
            CloseClipboard();
            return Err("clipboard_lock_failed".to_string());
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
        GlobalUnlock(hmem);
        SetClipboardData(CF_UNICODETEXT_FMT, hmem);
        CloseClipboard();
        Ok(())
    }
}
