//! Reusable full-size BGRA surface for GDI screen and window capture.

use super::super::host_desktop_win::check_window;
use std::{ffi::c_void, ptr::null_mut};
use windows_sys::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleDC,
        CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, GetDC, HBITMAP, HDC,
        HGDIOBJ, ReleaseDC, SRCCOPY, SelectObject,
    },
    Storage::Xps::PrintWindow,
    UI::WindowsAndMessaging::{
        GetSystemMetrics, GetWindowRect, SM_CXSCREEN, SM_CYSCREEN, SMTO_ABORTIFHUNG,
        SendMessageTimeoutW, WM_NULL,
    },
};

const PW_RENDERFULLCONTENT: u32 = 2;
const RESPONSE_TIMEOUT_MS: u32 = 100;

/// `PrintWindow` waits for the window's own thread without a time limit.
pub(super) fn responds(hwnd: usize) -> bool {
    unsafe {
        SendMessageTimeoutW(
            hwnd as HWND,
            WM_NULL,
            0,
            0,
            SMTO_ABORTIFHUNG,
            RESPONSE_TIMEOUT_MS,
            null_mut(),
        ) != 0
    }
}

pub(super) struct GdiSurface {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *mut u8,
    size: (u32, u32),
}

impl GdiSurface {
    pub(super) fn source_size(hwnd: usize) -> Result<(u32, u32), String> {
        let extent = |from: i32, to: i32| (to - from).max(2) as u32;
        unsafe {
            if hwnd == 0 {
                return Ok((
                    extent(0, GetSystemMetrics(SM_CXSCREEN)),
                    extent(0, GetSystemMetrics(SM_CYSCREEN)),
                ));
            }
            check_window(hwnd as HWND)?;
            let mut rect: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd as HWND, &mut rect) == 0 {
                return Err("window_not_found".into());
            }
            Ok((extent(rect.left, rect.right), extent(rect.top, rect.bottom)))
        }
    }

    pub(super) fn new(size: (u32, u32)) -> Result<Self, String> {
        unsafe {
            let dc = CreateCompatibleDC(null_mut());
            if dc.is_null() {
                return Err("create_dc_failed".into());
            }
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = size.0 as i32;
            info.bmiHeader.biHeight = -(size.1 as i32);
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;
            let mut bits: *mut c_void = null_mut();
            let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
            if bitmap.is_null() || bits.is_null() {
                DeleteDC(dc);
                return Err("create_dib_failed".into());
            }
            Ok(Self {
                dc,
                bitmap,
                previous: SelectObject(dc, bitmap),
                bits: bits.cast(),
                size,
            })
        }
    }

    pub(super) fn size(&self) -> (u32, u32) {
        self.size
    }

    /// Captures into the surface and returns its tightly packed BGRA pixels.
    pub(super) fn grab(&mut self, hwnd: usize) -> Result<&[u8], String> {
        let (width, height) = self.size;
        unsafe {
            let drawn = if hwnd == 0 {
                let screen = GetDC(null_mut());
                let drawn = BitBlt(
                    self.dc,
                    0,
                    0,
                    width as i32,
                    height as i32,
                    screen,
                    0,
                    0,
                    SRCCOPY | CAPTUREBLT,
                );
                ReleaseDC(null_mut(), screen);
                drawn
            } else {
                PrintWindow(hwnd as HWND, self.dc, PW_RENDERFULLCONTENT)
            };
            if drawn == 0 {
                return Err("screen_capture_failed".into());
            }
            GdiFlush();
            Ok(std::slice::from_raw_parts(
                self.bits,
                width as usize * height as usize * 4,
            ))
        }
    }
}

impl Drop for GdiSurface {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.previous);
            DeleteObject(self.bitmap);
            DeleteDC(self.dc);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, WS_POPUP, WS_VISIBLE,
    };

    #[test]
    fn a_window_that_stops_responding_is_detected_without_waiting_for_it() {
        let (opened, window) = std::sync::mpsc::channel();
        let (close, closed) = std::sync::mpsc::channel::<()>();
        // The owning thread never reads its messages.
        let owner = std::thread::spawn(move || unsafe {
            let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
            let hwnd = CreateWindowExW(
                0,
                class.as_ptr(),
                class.as_ptr(),
                WS_POPUP | WS_VISIBLE,
                0,
                0,
                64,
                64,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            );
            opened.send(hwnd as usize).unwrap();
            let _ = closed.recv();
            DestroyWindow(hwnd);
        });
        let hwnd = window.recv().unwrap();
        assert_ne!(hwnd, 0);
        let (done, answer) = std::sync::mpsc::channel();
        std::thread::spawn(move || done.send(responds(hwnd)));
        let answer = answer.recv_timeout(std::time::Duration::from_secs(5));
        drop(close);
        owner.join().unwrap();
        assert_eq!(answer, Ok(false));
    }
}
