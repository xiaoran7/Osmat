use std::{fs, os::windows::ffi::OsStrExt, path::Path};
use tauri::WebviewWindow;
use windows::{
    core::{HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{HWND, POINT},
        UI::{
            Controls::Dialogs::{
                CommDlgExtendedError, GetSaveFileNameW, OFN_EXPLORER, OFN_NOCHANGEDIR,
                OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST, OPENFILENAMEW,
            },
            Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems},
            WindowsAndMessaging::{
                AppendMenuW, CreatePopupMenu, DestroyMenu, GetCursorPos, TrackPopupMenu,
                MF_DISABLED, MF_SEPARATOR, MF_STRING, TPM_RETURNCMD, TPM_RIGHTBUTTON,
            },
        },
    },
};

const OPEN: i32 = 1;
const CHOOSE: i32 = 2;
const SAVE: i32 = 3;
const COPY_PATH: i32 = 4;
const COPY_TEXT: i32 = 5;
const REVEAL: i32 = 6;

fn local_file_path(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() > 3
        && bytes[0].is_ascii_alphabetic()
        && &bytes[1..3] == b":\\"
        && !raw.chars().any(char::is_control)
        && raw[3..].split('\\').all(|part| {
            !part.is_empty()
                && !part.ends_with(['.', ' '])
                && !part.contains([':', '/', '"', '<', '>', '|', '*', '?'])
        })
}

fn can_open(path: &Path) -> bool {
    let ext = path.extension().unwrap_or_default().to_ascii_lowercase();
    matches!(
        ext.to_str().unwrap_or_default(),
        "html"
            | "htm"
            | "pdf"
            | "txt"
            | "md"
            | "csv"
            | "json"
            | "log"
            | "xml"
            | "docx"
            | "xlsx"
            | "pptx"
            | "doc"
            | "xls"
            | "ppt"
            | "rtf"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "svg"
            | "bmp"
            | "mp3"
            | "wav"
            | "mp4"
            | "webm"
            | "mov"
            | "zip"
    )
}

// Only the native menu can request file contents or a destination for a copy.
fn file_menu(owner: HWND, path: &Path, en: bool) -> windows::core::Result<i32> {
    unsafe {
        let mut point = POINT::default();
        GetCursorPos(&mut point)?;
        let menu = CreatePopupMenu()?;
        let result = (|| {
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .replace('&', "&&");
            AppendMenuW(menu, MF_DISABLED, 0, &HSTRING::from(name))?;
            for (id, zh, english) in [
                (OPEN, "打开文件", "Open file"),
                (CHOOSE, "打开方式…", "Open with…"),
                (0, "", ""),
                (SAVE, "另存为…", "Save as…"),
                (COPY_PATH, "复制路径", "Copy path"),
                (COPY_TEXT, "复制文件内容", "Copy file contents"),
                (REVEAL, "在资源管理器中显示", "Show in File Explorer"),
            ] {
                let flags = if id == 0 {
                    MF_SEPARATOR
                } else if matches!(id, OPEN | CHOOSE) && !can_open(path) {
                    MF_DISABLED
                } else {
                    MF_STRING
                };
                let label = HSTRING::from(if en { english } else { zh });
                AppendMenuW(menu, flags, id as usize, &label)?;
            }
            Ok(TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON,
                point.x,
                point.y,
                None,
                owner,
                None,
            )
            .0)
        })();
        let _ = DestroyMenu(menu);
        result
    }
}

fn save_as(owner: HWND, path: &Path) -> Result<(), String> {
    let mut buffer = vec![0u16; 32768];
    let name = path
        .file_name()
        .ok_or("path")?
        .encode_wide()
        .collect::<Vec<_>>();
    if name.len() >= buffer.len() {
        return Err("path".into());
    }
    buffer[..name.len()].copy_from_slice(&name);
    let extension = HSTRING::from(path.extension().unwrap_or_default());
    let mut dialog = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner,
        lpstrFile: PWSTR(buffer.as_mut_ptr()),
        nMaxFile: buffer.len() as u32,
        lpstrDefExt: PCWSTR(extension.as_ptr()),
        Flags: OFN_EXPLORER | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_OVERWRITEPROMPT,
        ..Default::default()
    };
    if !unsafe { GetSaveFileNameW(&mut dialog).as_bool() } {
        return if unsafe { CommDlgExtendedError().0 } == 0 {
            Ok(())
        } else {
            Err("save".into())
        };
    }
    let end = buffer.iter().position(|c| *c == 0).ok_or("path")?;
    let dest = String::from_utf16(&buffer[..end]).map_err(|_| "path")?;
    let target = Path::new(&dest);
    if !target
        .extension()
        .unwrap_or_default()
        .eq_ignore_ascii_case(path.extension().unwrap_or_default())
    {
        return Err("extension".into());
    }
    if target != path {
        fs::copy(path, target).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn osmat_file_link(
    window: WebviewWindow,
    path: String,
    menu: bool,
    en: bool,
) -> Result<Option<String>, String> {
    if !local_file_path(&path) {
        return Err("path".into());
    }
    let owner = HWND(window.hwnd().map_err(|e| e.to_string())?.0);
    let file = Path::new(&path);
    let action = if menu || !can_open(file) {
        file_menu(owner, file, en).map_err(|e| e.to_string())?
    } else {
        OPEN
    };
    if action == 0 {
        return Ok(None);
    }
    if action == COPY_PATH {
        return Ok(Some(path));
    }
    if !file.is_file() {
        return Err("missing".into());
    }
    let name = HSTRING::from(&path);
    match action {
        OPEN | CHOOSE if can_open(file) => {
            let result =
                crate::desktop_actions::shell_open(Some(owner), &name, action == CHOOSE, false);
            if let Err(error) = result {
                if error.code() != windows::Win32::Foundation::ERROR_CANCELLED.to_hresult() {
                    return Err("open".into());
                }
            }
        }
        SAVE => save_as(owner, file)?,
        COPY_TEXT => {
            if file.metadata().map_err(|e| e.to_string())?.len() > 2 * 1024 * 1024 {
                return Err("size".into());
            }
            let text = fs::read_to_string(file).map_err(|_| "text")?;
            if text.contains('\0') || text.is_empty() {
                return Err("text".into());
            }
            return Ok(Some(text));
        }
        REVEAL => unsafe {
            let id = ILCreateFromPathW(&name);
            if id.is_null() {
                return Err("path".into());
            }
            let result = SHOpenFolderAndSelectItems(id, None, 0);
            ILFree(Some(id));
            result.map_err(|e| e.to_string())?;
        },
        _ => return Err("path".into()),
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restricts_shell_open_to_local_documents() {
        assert!(local_file_path(r"D:\reports\报告 (1).html"));
        assert!(can_open(Path::new("REPORT.HTML")));
        for path in [
            r"\\host\file.html",
            r"\\?\C:\file.html",
            r"C:\x:stream.txt",
            r"C:\..\x.pdf",
            r"C:\x.txt ",
            "C:\\a\0b.txt",
        ] {
            assert!(!local_file_path(path));
        }
        for name in ["x.html.lnk", "x.cmd", "x.url", "x.exe", "x.ps1", "x.hta"] {
            assert!(!can_open(Path::new(name)));
        }
    }
}
