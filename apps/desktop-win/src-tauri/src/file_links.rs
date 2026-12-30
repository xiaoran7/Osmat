use std::{
    fs, io,
    os::windows::{ffi::OsStrExt, io::AsRawHandle},
    path::{Path, PathBuf},
};
use tauri::WebviewWindow;
use windows::{
    core::{HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{HANDLE, HWND, POINT},
        Storage::FileSystem::{
            FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
            BY_HANDLE_FILE_INFORMATION, FILE_ID_INFO,
        },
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

fn strip_leading_slash_windows_drive(raw: &str) -> &str {
    let bytes = raw.as_bytes();
    if bytes.len() >= 4
        && matches!(bytes[0], b'/' | b'\\')
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && matches!(bytes[3], b'/' | b'\\')
    {
        &raw[1..]
    } else {
        raw
    }
}

fn normalize_local_file_path(raw: &str) -> String {
    strip_leading_slash_windows_drive(raw).replace('/', "\\")
}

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

fn build_save_filter(path: &Path) -> Option<Vec<u16>> {
    let ext = path.extension()?.to_str()?;
    if ext.is_empty() || ext.contains('\0') {
        return None;
    }
    let pattern = format!("*.{ext}");
    let mut filter = Vec::with_capacity((pattern.len() + 1) * 2 + 1);
    filter.extend(pattern.encode_utf16());
    filter.push(0);
    filter.extend(pattern.encode_utf16());
    filter.push(0);
    filter.push(0);
    Some(filter)
}

fn resolve_save_target(source: &Path, raw_target: &Path) -> Result<(PathBuf, bool), String> {
    if raw_target.file_name().is_none() {
        return Err("path".into());
    }
    let source_ext = source.extension().filter(|ext| !ext.is_empty());
    let target_ext = raw_target.extension().filter(|ext| !ext.is_empty());
    match (source_ext, target_ext) {
        (None, Some(_)) => Err("extension".into()),
        (None, None) => Ok((raw_target.to_path_buf(), false)),
        (Some(src_ext), None) => Ok((raw_target.with_extension(src_ext), true)),
        (Some(src_ext), Some(tgt_ext)) if tgt_ext.eq_ignore_ascii_case(src_ext) => {
            Ok((raw_target.to_path_buf(), false))
        }
        (Some(_), Some(_)) => Err("extension".into()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FileIdentity {
    Id128 {
        volume_serial: u64,
        file_id: [u8; 16],
    },
    Index64 {
        volume_serial: u32,
        file_index_high: u32,
        file_index_low: u32,
    },
}

fn file_identity(file: &fs::File) -> Option<FileIdentity> {
    let handle = HANDLE(file.as_raw_handle());
    let mut id_info = FILE_ID_INFO::default();
    if unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            (&mut id_info as *mut FILE_ID_INFO).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    }
    .is_ok()
    {
        return Some(FileIdentity::Id128 {
            volume_serial: id_info.VolumeSerialNumber,
            file_id: id_info.FileId.Identifier,
        });
    }
    let mut legacy = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(handle, &mut legacy) }.is_ok() {
        return Some(FileIdentity::Index64 {
            volume_serial: legacy.dwVolumeSerialNumber,
            file_index_high: legacy.nFileIndexHigh,
            file_index_low: legacy.nFileIndexLow,
        });
    }
    None
}

fn is_same_file(source: &Path, target: &Path) -> bool {
    let Ok(src_file) = fs::File::open(source) else {
        return false;
    };
    let Ok(tgt_file) = fs::File::open(target) else {
        return false;
    };
    matches!(
        (file_identity(&src_file), file_identity(&tgt_file)),
        (Some(src_id), Some(tgt_id)) if src_id == tgt_id
    )
}

fn copy_saved_file(source: &Path, target: &Path, appended_ext: bool) -> Result<(), String> {
    if is_same_file(source, target) {
        return Ok(());
    }
    if appended_ext {
        let mut src = fs::File::open(source).map_err(|error| error.to_string())?;
        let mut dst = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)
            .map_err(|error| {
                if error.kind() == io::ErrorKind::AlreadyExists {
                    "save".to_string()
                } else {
                    error.to_string()
                }
            })?;
        if let Err(error) = io::copy(&mut src, &mut dst) {
            drop(dst);
            let _ = fs::remove_file(target);
            return Err(error.to_string());
        }
    } else {
        fs::copy(source, target).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn read_copyable_text(file: &Path) -> Result<String, String> {
    if file.metadata().map_err(|e| e.to_string())?.len() > 2 * 1024 * 1024 {
        return Err("size".into());
    }
    let text = fs::read_to_string(file).map_err(|_| "text")?;
    if text.contains('\0') || text.is_empty() {
        return Err("text".into());
    }
    Ok(text)
}

fn prompt_save_as(owner: HWND, path: &Path) -> Result<Option<PathBuf>, String> {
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
    let filter = build_save_filter(path);
    let extension = path
        .extension()
        .filter(|ext| !ext.is_empty())
        .map(HSTRING::from);
    let mut dialog = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner,
        lpstrFilter: filter
            .as_ref()
            .map_or(PCWSTR::null(), |buf| PCWSTR(buf.as_ptr())),
        nFilterIndex: if filter.is_some() { 1 } else { 0 },
        lpstrFile: PWSTR(buffer.as_mut_ptr()),
        nMaxFile: buffer.len() as u32,
        lpstrDefExt: extension
            .as_ref()
            .map_or(PCWSTR::null(), |ext| PCWSTR(ext.as_ptr())),
        Flags: OFN_EXPLORER | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_OVERWRITEPROMPT,
        ..Default::default()
    };
    if !unsafe { GetSaveFileNameW(&mut dialog).as_bool() } {
        return if unsafe { CommDlgExtendedError().0 } == 0 {
            Ok(None)
        } else {
            Err("save".into())
        };
    }
    let end = buffer.iter().position(|c| *c == 0).ok_or("path")?;
    let dest = String::from_utf16(&buffer[..end]).map_err(|_| "path")?;
    Ok(Some(PathBuf::from(dest)))
}

async fn run_on_main<T, F>(window: &WebviewWindow, task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(HWND) -> Result<T, String> + Send + 'static,
{
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    let win = window.clone();
    window
        .run_on_main_thread(move || {
            let result = win
                .hwnd()
                .map_err(|e| e.to_string())
                .and_then(|handle| task(HWND(handle.0)));
            let _ = tx.try_send(result);
        })
        .map_err(|e| e.to_string())?;
    rx.recv()
        .await
        .ok_or_else(|| "main thread task cancelled".to_string())?
}

async fn run_blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| format!("spawn_blocking failed: {e}"))?
}

fn map_shell_open_result(result: windows::core::Result<()>) -> Result<(), String> {
    if let Err(error) = result {
        if error.code() != windows::Win32::Foundation::ERROR_CANCELLED.to_hresult() {
            return Err("open".into());
        }
    }
    Ok(())
}

fn run_with_sta_com<G, F>(enter_com: impl FnOnce() -> Option<G>, task: F) -> Result<(), String>
where
    F: FnOnce() -> Result<(), String>,
{
    let Some(_com_guard) = enter_com() else {
        return Err("com".into());
    };
    task()
}

fn open_file_blocking(path: &str) -> Result<(), String> {
    run_with_sta_com(crate::desktop_actions::StaComGuard::enter, || {
        let name = HSTRING::from(path);
        map_shell_open_result(crate::desktop_actions::shell_open(
            None, &name, false, false,
        ))
    })
}

fn choose_file_on_main(owner: HWND, path: &str) -> Result<(), String> {
    let name = HSTRING::from(path);
    map_shell_open_result(crate::desktop_actions::shell_open(
        Some(owner),
        &name,
        true,
        false,
    ))
}

fn reveal_file_blocking(path: &str) -> Result<(), String> {
    run_with_sta_com(crate::desktop_actions::StaComGuard::enter, || unsafe {
        let name = HSTRING::from(path);
        let id = ILCreateFromPathW(&name);
        if id.is_null() {
            return Err("path".into());
        }
        let result = SHOpenFolderAndSelectItems(id, None, 0);
        ILFree(Some(id));
        result.map_err(|e| e.to_string())
    })
}

struct FileActionHandlers<FOpen, FChoose, FSavePrompt, FSaveCopy, FCopyText, FReveal> {
    open_blocking: FOpen,
    choose_on_main: FChoose,
    save_prompt_on_main: FSavePrompt,
    save_copy_blocking: FSaveCopy,
    copy_text_blocking: FCopyText,
    reveal_blocking: FReveal,
}

async fn dispatch_file_action<
    FOpen,
    FChoose,
    FutChoose,
    FSavePrompt,
    FutSavePrompt,
    FSaveCopy,
    FCopyText,
    FReveal,
>(
    action: i32,
    allow_open: bool,
    path: String,
    handlers: FileActionHandlers<FOpen, FChoose, FSavePrompt, FSaveCopy, FCopyText, FReveal>,
) -> Result<Option<String>, String>
where
    FOpen: FnOnce(String) -> Result<(), String> + Send + 'static,
    FChoose: FnOnce(String) -> FutChoose,
    FutChoose: std::future::Future<Output = Result<(), String>>,
    FSavePrompt: FnOnce(PathBuf) -> FutSavePrompt,
    FutSavePrompt: std::future::Future<Output = Result<Option<PathBuf>, String>>,
    FSaveCopy: FnOnce(PathBuf, PathBuf, bool) -> Result<(), String> + Send + 'static,
    FCopyText: FnOnce(PathBuf) -> Result<String, String> + Send + 'static,
    FReveal: FnOnce(String) -> Result<(), String> + Send + 'static,
{
    let FileActionHandlers {
        open_blocking,
        choose_on_main,
        save_prompt_on_main,
        save_copy_blocking,
        copy_text_blocking,
        reveal_blocking,
    } = handlers;

    match action {
        OPEN if allow_open => {
            run_blocking(move || open_blocking(path)).await?;
        }
        CHOOSE if allow_open => {
            choose_on_main(path).await?;
        }
        SAVE => {
            let prompt_path = PathBuf::from(&path);
            let Some(raw_target) = save_prompt_on_main(prompt_path).await? else {
                return Ok(None);
            };
            let source = PathBuf::from(&path);
            let (target, appended) = resolve_save_target(&source, &raw_target)?;
            run_blocking(move || save_copy_blocking(source, target, appended)).await?;
        }
        COPY_TEXT => {
            let read_path = PathBuf::from(&path);
            let text = run_blocking(move || copy_text_blocking(read_path)).await?;
            return Ok(Some(text));
        }
        REVEAL => {
            run_blocking(move || reveal_blocking(path)).await?;
        }
        _ => return Err("path".into()),
    }
    Ok(None)
}

#[tauri::command]
pub async fn osmat_file_link(
    window: WebviewWindow,
    path: String,
    menu: bool,
    en: bool,
) -> Result<Option<String>, String> {
    let path = normalize_local_file_path(&path);
    if !local_file_path(&path) {
        return Err("path".into());
    }
    let allow_open = can_open(Path::new(&path));
    let action = if menu || !allow_open {
        let menu_path = path.clone();
        run_on_main(&window, move |owner| {
            file_menu(owner, Path::new(&menu_path), en).map_err(|e| e.to_string())
        })
        .await?
    } else {
        OPEN
    };
    if action == 0 {
        return Ok(None);
    }
    if action == COPY_PATH {
        return Ok(Some(path));
    }
    let check_path = PathBuf::from(&path);
    let exists = run_blocking(move || Ok(check_path.is_file())).await?;
    if !exists {
        return Err("missing".into());
    }
    dispatch_file_action(
        action,
        allow_open,
        path,
        FileActionHandlers {
            open_blocking: |open_path: String| open_file_blocking(&open_path),
            choose_on_main: |choose_path: String| {
                let win = window.clone();
                async move {
                    run_on_main(&win, move |owner| choose_file_on_main(owner, &choose_path)).await
                }
            },
            save_prompt_on_main: |prompt_path: PathBuf| {
                let win = window.clone();
                async move {
                    run_on_main(&win, move |owner| prompt_save_as(owner, &prompt_path)).await
                }
            },
            save_copy_blocking: |source: PathBuf, target: PathBuf, appended: bool| {
                copy_saved_file(&source, &target, appended)
            },
            copy_text_blocking: |read_path: PathBuf| read_copyable_text(&read_path),
            reveal_blocking: |reveal_path: String| reveal_file_blocking(&reveal_path),
        },
    )
    .await
}

#[cfg(test)]
#[path = "file_links_tests.rs"]
mod tests;
