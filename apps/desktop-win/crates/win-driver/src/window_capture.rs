// Author: Tanner
// Osmat v0.5.0 (M2) — Non-Focus-Stealing PrintWindow DIB BMP Capture & Two-Hop Barrier Probe

use crate::uia_and_capture::check_hwnd_safety_gate;
use serde::Serialize;
use std::ffi::c_void;
use std::fs::{self, File};
use std::io::Write;
use std::mem::size_of;
use std::os::windows::fs::MetadataExt;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC, GetUpdateRect,
    InvalidateRect, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    HBITMAP, HDC, HGDIOBJ,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowRect, IsWindow};

const MAX_CAPTURE_DIM: i64 = 16_384;
const MAX_CAPTURE_BYTES: usize = 256 * 1024 * 1024;
const FILE_ATTRIBUTE_REPARSE_POINT_MASK: u32 = 0x0000_0400;

pub(crate) fn validate_no_reparse_point_in_lineage(output_path: &Path) -> Result<(), String> {
    for ancestor in output_path.ancestors() {
        if ancestor.as_os_str().is_empty() {
            break;
        }
        if let Ok(meta) = fs::symlink_metadata(ancestor) {
            if meta.file_type().is_symlink()
                || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT_MASK) != 0
            {
                return Err(format!(
                    "Refusing capture path traversing symlink or NTFS reparse point: {}",
                    ancestor.display()
                ));
            }
        }
    }
    Ok(())
}

struct GdiCaptureGuard {
    screen_dc: HDC,
    mem_dc: HDC,
    dib: HBITMAP,
    old_obj: HGDIOBJ,
}

impl Drop for GdiCaptureGuard {
    fn drop(&mut self) {
        unsafe {
            if !self.mem_dc.is_invalid()
                && !self.old_obj.is_invalid()
                && (self.old_obj.0 as isize) != -1
            {
                let _ = SelectObject(self.mem_dc, self.old_obj);
            }
            if !self.dib.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(self.dib.0));
            }
            if !self.mem_dc.is_invalid() {
                let _ = DeleteDC(self.mem_dc);
            }
            if !self.screen_dc.is_invalid() {
                let _ = ReleaseDC(None, self.screen_dc);
            }
        }
    }
}

fn validate_capture_dimensions(rect: RECT) -> Result<(i32, i32, usize), (i32, i32, String)> {
    let width_i64 = (rect.right as i64) - (rect.left as i64);
    let height_i64 = (rect.bottom as i64) - (rect.top as i64);
    let clamp_i32 = |v: i64| v.clamp(i32::MIN as i64, i32::MAX as i64) as i32;
    let rep_w = clamp_i32(width_i64);
    let rep_h = clamp_i32(height_i64);

    if width_i64 <= 0
        || height_i64 <= 0
        || width_i64 > MAX_CAPTURE_DIM
        || height_i64 > MAX_CAPTURE_DIM
    {
        return Err((
            rep_w,
            rep_h,
            format!(
                "Window dimensions {width_i64}x{height_i64} outside safe range 1..={MAX_CAPTURE_DIM}"
            ),
        ));
    }

    let width = width_i64 as i32;
    let height = height_i64 as i32;
    let Some(pixel_bytes_len) = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .filter(|&bytes| bytes > 0 && bytes <= MAX_CAPTURE_BYTES)
    else {
        return Err((
            width,
            height,
            format!(
                "Capture pixel buffer exceeds {MAX_CAPTURE_BYTES} byte limit for {width}x{height}"
            ),
        ));
    };

    Ok((width, height, pixel_bytes_len))
}

fn build_bmp_header(width: i32, height: i32, pixel_bytes_len: usize) -> [u8; 54] {
    let file_size = (54 + pixel_bytes_len) as u32;
    let mut h = [0u8; 54];
    h[0..2].copy_from_slice(b"BM");
    h[2..6].copy_from_slice(&file_size.to_le_bytes());
    h[10..14].copy_from_slice(&54u32.to_le_bytes());
    h[14..18].copy_from_slice(&40u32.to_le_bytes());
    h[18..22].copy_from_slice(&width.to_le_bytes());
    h[22..26].copy_from_slice(&height.to_le_bytes());
    h[26..28].copy_from_slice(&1u16.to_le_bytes());
    h[28..30].copy_from_slice(&32u16.to_le_bytes());
    h[34..38].copy_from_slice(&(pixel_bytes_len as u32).to_le_bytes());
    h[38..42].copy_from_slice(&3780i32.to_le_bytes());
    h[42..46].copy_from_slice(&3780i32.to_le_bytes());
    h
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPrintWindowResult {
    pub ok: bool,
    pub hwnd: usize,
    pub width: i32,
    pub height: i32,
    pub bytes_written: usize,
    pub output_path: String,
    pub foreground_unchanged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn capture_window_printwindow(hwnd_val: usize, output_path: &Path) -> DesktopPrintWindowResult {
    let hwnd = HWND(hwnd_val as *mut c_void);
    let out_str = output_path.to_string_lossy().to_string();
    if let Err(reason) = check_hwnd_safety_gate(hwnd) {
        return DesktopPrintWindowResult {
            ok: false,
            hwnd: hwnd_val,
            width: 0,
            height: 0,
            bytes_written: 0,
            output_path: out_str,
            foreground_unchanged: true,
            error: Some(reason),
        };
    }

    unsafe {
        let fg_before = GetForegroundWindow();
        let mut rect = RECT::default();
        if let Err(e) = GetWindowRect(hwnd, &mut rect) {
            return DesktopPrintWindowResult {
                ok: false,
                hwnd: hwnd_val,
                width: 0,
                height: 0,
                bytes_written: 0,
                output_path: out_str,
                foreground_unchanged: GetForegroundWindow() == fg_before,
                error: Some(format!("GetWindowRect failed: {e}")),
            };
        }

        let (width, height, pixel_bytes_len) = match validate_capture_dimensions(rect) {
            Ok(valid) => valid,
            Err((rep_w, rep_h, msg)) => {
                return DesktopPrintWindowResult {
                    ok: false,
                    hwnd: hwnd_val,
                    width: rep_w,
                    height: rep_h,
                    bytes_written: 0,
                    output_path: out_str,
                    foreground_unchanged: GetForegroundWindow() == fg_before,
                    error: Some(msg),
                };
            }
        };

        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return DesktopPrintWindowResult {
                ok: false,
                hwnd: hwnd_val,
                width,
                height,
                bytes_written: 0,
                output_path: out_str,
                foreground_unchanged: GetForegroundWindow() == fg_before,
                error: Some("GetDC(None) returned invalid HDC".to_string()),
            };
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        if mem_dc.is_invalid() {
            let _ = ReleaseDC(None, screen_dc);
            return DesktopPrintWindowResult {
                ok: false,
                hwnd: hwnd_val,
                width,
                height,
                bytes_written: 0,
                output_path: out_str,
                foreground_unchanged: GetForegroundWindow() == fg_before,
                error: Some("CreateCompatibleDC returned invalid HDC".to_string()),
            };
        }
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: pixel_bytes_len as u32,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut bits_ptr: *mut c_void = std::ptr::null_mut();
        let dib = match CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0)
        {
            Ok(bmp) if !bmp.is_invalid() && !bits_ptr.is_null() => bmp,
            err => {
                let _ = DeleteDC(mem_dc);
                let _ = ReleaseDC(None, screen_dc);
                return DesktopPrintWindowResult {
                    ok: false,
                    hwnd: hwnd_val,
                    width,
                    height,
                    bytes_written: 0,
                    output_path: out_str,
                    foreground_unchanged: GetForegroundWindow() == fg_before,
                    error: Some(format!("CreateDIBSection failed: {err:?}")),
                };
            }
        };

        let old_obj = SelectObject(mem_dc, HGDIOBJ(dib.0));
        if old_obj.is_invalid() || (old_obj.0 as isize) == -1 {
            let _cleanup = GdiCaptureGuard {
                screen_dc,
                mem_dc,
                dib,
                old_obj: HGDIOBJ::default(),
            };
            return DesktopPrintWindowResult {
                ok: false,
                hwnd: hwnd_val,
                width,
                height,
                bytes_written: 0,
                output_path: out_str,
                foreground_unchanged: GetForegroundWindow() == fg_before,
                error: Some("SelectObject failed for DIB section".to_string()),
            };
        }
        let _gdi_guard = GdiCaptureGuard {
            screen_dc,
            mem_dc,
            dib,
            old_obj,
        };

        // PW_RENDERFULLCONTENT = 2 renders DWM DirectComposition / background windows cleanly
        let mut rendered = PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(2)).as_bool();
        if !rendered {
            rendered = PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(0)).as_bool();
        }

        let fg_after = GetForegroundWindow();
        if !rendered {
            return DesktopPrintWindowResult {
                ok: false,
                hwnd: hwnd_val,
                width,
                height,
                bytes_written: 0,
                output_path: out_str,
                foreground_unchanged: fg_before == fg_after,
                error: Some("PrintWindow returned FALSE".to_string()),
            };
        }

        if let Err(reparse_err) = validate_no_reparse_point_in_lineage(output_path) {
            return DesktopPrintWindowResult {
                ok: false,
                hwnd: hwnd_val,
                width,
                height,
                bytes_written: 0,
                output_path: out_str,
                foreground_unchanged: fg_before == fg_after,
                error: Some(reparse_err),
            };
        }

        if let Some(parent) = output_path.parent() {
            if !parent.as_os_str().is_empty() {
                let _ = fs::create_dir_all(parent);
            }
        }

        if let Err(reparse_err) = validate_no_reparse_point_in_lineage(output_path) {
            return DesktopPrintWindowResult {
                ok: false,
                hwnd: hwnd_val,
                width,
                height,
                bytes_written: 0,
                output_path: out_str,
                foreground_unchanged: fg_before == fg_after,
                error: Some(reparse_err),
            };
        }

        // Flush GDI command batch before reading raw DIB memory directly to disk.
        let _ = GdiFlush();
        let header = build_bmp_header(width, height, pixel_bytes_len);
        let raw_pixels = std::slice::from_raw_parts(bits_ptr as *const u8, pixel_bytes_len);
        let write_res = File::create(output_path).and_then(|mut f| {
            f.write_all(&header)?;
            f.write_all(raw_pixels)
        });
        match write_res {
            Ok(()) => DesktopPrintWindowResult {
                ok: true,
                hwnd: hwnd_val,
                width,
                height,
                bytes_written: 54 + pixel_bytes_len,
                output_path: out_str,
                foreground_unchanged: fg_before == fg_after,
                error: None,
            },
            Err(e) => DesktopPrintWindowResult {
                ok: false,
                hwnd: hwnd_val,
                width,
                height,
                bytes_written: 0,
                output_path: out_str,
                foreground_unchanged: fg_before == fg_after,
                error: Some(format!("Failed writing BMP output: {e}")),
            },
        }
    }
}

pub fn two_hop_barrier_probe(hwnd_val: usize) -> bool {
    if hwnd_val == 0 {
        return false;
    }
    let hwnd = HWND(hwnd_val as *mut c_void);
    if check_hwnd_safety_gate(hwnd).is_err() {
        return false;
    }
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return false;
        }
        let probe = RECT {
            left: 0,
            top: 0,
            right: 1,
            bottom: 1,
        };
        let _ = InvalidateRect(Some(hwnd), Some(&probe), false);
        let deadline = Instant::now() + Duration::from_millis(150);
        let mut sleep_ms = 2u64;
        while Instant::now() < deadline {
            if !GetUpdateRect(hwnd, None, false).as_bool() {
                return true;
            }
            thread::sleep(Duration::from_millis(sleep_ms));
            sleep_ms = (sleep_ms * 2).min(8);
        }
        !GetUpdateRect(hwnd, None, false).as_bool()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_dimension_validation_guards_i32_overflow_and_byte_cap() {
        let ok = validate_capture_dimensions(RECT {
            left: 100,
            top: 100,
            right: 2020,
            bottom: 1180,
        })
        .expect("1920x1080 must succeed");
        assert_eq!(ok, (1920, 1080, 1920 * 1080 * 4));

        // i32 subtraction overflow: i32::MAX - (-100) must not panic or wrap
        assert!(validate_capture_dimensions(RECT {
            left: -100,
            top: 0,
            right: i32::MAX,
            bottom: 400,
        })
        .is_err());

        // Exceeds 16_384 dimension limit
        assert!(validate_capture_dimensions(RECT {
            left: 0,
            top: 0,
            right: 16_385,
            bottom: 100,
        })
        .is_err());

        // Within 16_384 per side, but 16_384 * 16_384 * 4 = 1 GiB > 256 MiB cap
        assert!(validate_capture_dimensions(RECT {
            left: 0,
            top: 0,
            right: 16_384,
            bottom: 16_384,
        })
        .is_err());

        // Zero / negative dimensions rejected
        assert!(validate_capture_dimensions(RECT {
            left: 50,
            top: 50,
            right: 50,
            bottom: 100,
        })
        .is_err());
    }

    #[test]
    fn barrier_probe_and_capture_reject_null_hwnd_and_ntfs_junction_ancestors() {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        assert!(!two_hop_barrier_probe(0));
        let res = capture_window_printwindow(0, Path::new("unused.bmp"));
        assert!(!res.ok);
        assert!(res.error.is_some());

        let base = std::env::temp_dir().join(format!("osmat-reparse-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let real_target = base.join("real_dir");
        let junction_dir = base.join("junction_dir");
        fs::create_dir_all(&real_target).expect("create real_target");

        assert!(validate_no_reparse_point_in_lineage(&real_target.join("ok.bmp")).is_ok());

        let status = Command::new("cmd.exe")
            .args([
                "/d",
                "/c",
                "mklink",
                "/J",
                &junction_dir.to_string_lossy(),
                &real_target.to_string_lossy(),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .status();

        if status.map(|s| s.success()).unwrap_or(false) {
            let nested = junction_dir.join("sub").join("escaped.bmp");
            assert!(
                validate_no_reparse_point_in_lineage(&nested).is_err(),
                "NTFS junction ancestor must be rejected"
            );
            let _ = fs::remove_dir(&junction_dir);
        }
        let _ = fs::remove_dir_all(&base);
    }
}
