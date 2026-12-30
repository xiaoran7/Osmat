use super::*;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};
use std::thread;

fn unique_test_dir(tag: &str) -> PathBuf {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("osmat-file-links-{tag}-{}-{n}", std::process::id()))
}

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

#[test]
fn normalizes_single_leading_slash_windows_drive_paths_and_preserves_rejections() {
    assert_eq!(
        strip_leading_slash_windows_drive("/D:/repo/a.ts"),
        "D:/repo/a.ts"
    );
    assert_eq!(
        strip_leading_slash_windows_drive(r"\D:\repo\a.ts"),
        r"D:\repo\a.ts"
    );
    assert_eq!(
        strip_leading_slash_windows_drive("//server/share/a.ts"),
        "//server/share/a.ts"
    );
    assert_eq!(
        strip_leading_slash_windows_drive(r"\\server\share\a.ts"),
        r"\\server\share\a.ts"
    );

    for raw in ["/D:/repo/a.ts", r"\D:\repo\a.ts", r"D:/repo/a.ts"] {
        let normalized = normalize_local_file_path(raw);
        assert_eq!(normalized, r"D:\repo\a.ts");
        assert!(local_file_path(&normalized));
    }

    for invalid in [
        "//server/share/a.ts",
        r"\\server\share\a.ts",
        "//D:/repo/a.ts",
        r"\\D:\repo\a.ts",
        r"D:\repo\a.ts:stream",
        "/D:/repo/a.ts:stream",
        "/d/repo/a.ts",
    ] {
        let normalized = normalize_local_file_path(invalid);
        assert!(!local_file_path(&normalized), "should reject {invalid}");
    }
}

#[test]
fn builds_double_nul_save_filter_for_four_char_extensions() {
    let html = build_save_filter(Path::new(r"D:\reports\index.html")).expect("html filter");
    let expected_html: Vec<u16> = "*.html\0*.html\0\0".encode_utf16().collect();
    assert_eq!(html, expected_html);

    let json = build_save_filter(Path::new(r"D:\data\config.json")).expect("json filter");
    let expected_json: Vec<u16> = "*.json\0*.json\0\0".encode_utf16().collect();
    assert_eq!(json, expected_json);

    assert!(build_save_filter(Path::new(r"D:\notes\README")).is_none());
}

#[test]
fn resolves_and_validates_save_target_extensions() {
    let html_src = Path::new(r"D:\reports\index.html");
    assert_eq!(
        resolve_save_target(html_src, Path::new(r"D:\out\copy")),
        Ok((PathBuf::from(r"D:\out\copy.html"), true))
    );
    assert_eq!(
        resolve_save_target(html_src, Path::new(r"D:\out\copy.HTML")),
        Ok((PathBuf::from(r"D:\out\copy.HTML"), false))
    );
    assert_eq!(
        resolve_save_target(html_src, Path::new(r"D:\out\copy.htm")),
        Err("extension".into())
    );

    let json_src = Path::new(r"D:\data\payload.json");
    assert_eq!(
        resolve_save_target(json_src, Path::new(r"D:\out\payload")),
        Ok((PathBuf::from(r"D:\out\payload.json"), true))
    );
    assert_eq!(
        resolve_save_target(json_src, Path::new(r"D:\out\payload.jso")),
        Err("extension".into())
    );

    let no_ext_src = Path::new(r"D:\notes\Makefile");
    assert_eq!(
        resolve_save_target(no_ext_src, Path::new(r"D:\out\Makefile")),
        Ok((PathBuf::from(r"D:\out\Makefile"), false))
    );
    assert_eq!(
        resolve_save_target(no_ext_src, Path::new(r"D:\out\Makefile.txt")),
        Err("extension".into())
    );
}

#[test]
fn detects_same_file_by_file_identity_and_guards_appended_overwrite() {
    let dir = unique_test_dir("same-file");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create test dir");

    let src = dir.join("Report.html");
    fs::write(&src, b"<html>ok</html>").expect("write source");

    // Same file (including case-variant in a default case-insensitive dir and hard links)
    // must match by underlying file identity and be a no-op without failing.
    assert!(is_same_file(&src, &src));
    assert_eq!(copy_saved_file(&src, &src, false), Ok(()));

    let variant = dir.join("report.HTML");
    assert!(is_same_file(&src, &variant));
    assert_eq!(copy_saved_file(&src, &variant, false), Ok(()));
    assert_eq!(copy_saved_file(&src, &variant, true), Ok(()));

    let hardlink = dir.join("alias.html");
    fs::hard_link(&src, &hardlink).expect("create hard link");
    assert!(is_same_file(&src, &hardlink));
    assert_eq!(copy_saved_file(&src, &hardlink, false), Ok(()));
    assert_eq!(copy_saved_file(&src, &hardlink, true), Ok(()));

    // Post-dialog extension append must not silently overwrite an existing different file.
    let existing = dir.join("existing.html");
    fs::write(&existing, b"keep-me").expect("write existing");
    assert!(!is_same_file(&src, &existing));
    assert_eq!(copy_saved_file(&src, &existing, true), Err("save".into()));
    assert_eq!(fs::read(&existing).expect("read existing"), b"keep-me");

    // Copying to a non-existent target reports false for is_same_file and creates the file.
    let fresh = dir.join("fresh.html");
    assert!(!is_same_file(&src, &fresh));
    assert_eq!(copy_saved_file(&src, &fresh, true), Ok(()));
    assert_eq!(fs::read(&fresh).expect("read fresh"), b"<html>ok</html>");
    assert!(!is_same_file(&src, &fresh));

    // If NTFS per-directory case sensitivity is available on this host, verify that
    // saving Report.html to a non-existent report.html creates a distinct file.
    let cs_dir = dir.join("case-sensitive");
    fs::create_dir_all(&cs_dir).expect("create case-sensitive dir");
    if std::process::Command::new("fsutil.exe")
        .args(["file", "setCaseSensitiveInfo"])
        .arg(&cs_dir)
        .arg("enable")
        .output()
        .is_ok_and(|out| out.status.success())
    {
        let cs_src = cs_dir.join("Report.html");
        let cs_lower = cs_dir.join("report.html");
        fs::write(&cs_src, b"<html>case</html>").expect("write cs source");
        assert!(!cs_lower.exists());
        assert!(!is_same_file(&cs_src, &cs_lower));
        assert_eq!(copy_saved_file(&cs_src, &cs_lower, false), Ok(()));
        assert_eq!(
            fs::read(&cs_lower).expect("read cs target"),
            b"<html>case</html>"
        );
        assert!(!is_same_file(&cs_src, &cs_lower));
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn map_shell_open_result_treats_cancelled_as_ok_and_other_errors_as_open() {
    assert_eq!(map_shell_open_result(Ok(())), Ok(()));
    assert_eq!(
        map_shell_open_result(Err(windows::Win32::Foundation::ERROR_CANCELLED
            .to_hresult()
            .into())),
        Ok(())
    );
    assert_eq!(
        map_shell_open_result(Err(windows::Win32::Foundation::E_FAIL.into())),
        Err("open".into())
    );
}

#[test]
fn run_with_sta_com_fails_fast_when_enter_returns_none_and_drops_guard_after_task() {
    let task_called = AtomicBool::new(false);
    let err = run_with_sta_com(
        || None::<()>,
        || {
            task_called.store(true, Ordering::SeqCst);
            Ok(())
        },
    );
    assert_eq!(err, Err("com".into()));
    assert!(!task_called.load(Ordering::SeqCst));

    struct DropFlag(Arc<AtomicBool>);
    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    let dropped = Arc::new(AtomicBool::new(false));
    let dropped_ref = Arc::clone(&dropped);
    let ok = run_with_sta_com(
        || Some(DropFlag(Arc::clone(&dropped_ref))),
        || {
            assert!(!dropped_ref.load(Ordering::SeqCst));
            Ok(())
        },
    );
    assert_eq!(ok, Ok(()));
    assert!(dropped.load(Ordering::SeqCst));
}

#[test]
fn dispatch_file_action_runs_open_and_reveal_off_caller_thread() {
    tauri::async_runtime::block_on(async {
        let caller_id = thread::current().id();
        let open_ran_off_thread = Arc::new(AtomicBool::new(false));
        let open_flag = Arc::clone(&open_ran_off_thread);

        let open_res = dispatch_file_action(
            OPEN,
            true,
            r"D:\reports\index.html".into(),
            FileActionHandlers {
                open_blocking: move |target| {
                    assert_eq!(target, r"D:\reports\index.html");
                    open_flag.store(thread::current().id() != caller_id, Ordering::SeqCst);
                    Ok(())
                },
                choose_on_main: |_| async {
                    panic!("choose_on_main must not run for non-chooser OPEN");
                },
                save_prompt_on_main: |_| async {
                    panic!("save_prompt_on_main must not run for OPEN");
                },
                save_copy_blocking: |_, _, _| panic!("save_copy_blocking must not run for OPEN"),
                copy_text_blocking: |_| panic!("copy_text_blocking must not run for OPEN"),
                reveal_blocking: |_| panic!("reveal_blocking must not run for OPEN"),
            },
        )
        .await;
        assert_eq!(open_res, Ok(None));
        assert!(open_ran_off_thread.load(Ordering::SeqCst));

        let reveal_ran_off_thread = Arc::new(AtomicBool::new(false));
        let reveal_flag = Arc::clone(&reveal_ran_off_thread);

        let reveal_res = dispatch_file_action(
            REVEAL,
            false,
            r"D:\reports\secret.bin".into(),
            FileActionHandlers {
                open_blocking: |_| panic!("open_blocking must not run for REVEAL"),
                choose_on_main: |_| async {
                    panic!("choose_on_main must not run for REVEAL");
                },
                save_prompt_on_main: |_| async {
                    panic!("save_prompt_on_main must not run for REVEAL");
                },
                save_copy_blocking: |_, _, _| panic!("save_copy_blocking must not run for REVEAL"),
                copy_text_blocking: |_| panic!("copy_text_blocking must not run for REVEAL"),
                reveal_blocking: move |target| {
                    assert_eq!(target, r"D:\reports\secret.bin");
                    reveal_flag.store(thread::current().id() != caller_id, Ordering::SeqCst);
                    Ok(())
                },
            },
        )
        .await;
        assert_eq!(reveal_res, Ok(None));
        assert!(reveal_ran_off_thread.load(Ordering::SeqCst));
    });
}

#[test]
fn dispatch_file_action_routes_choose_and_save_prompt_to_main_dispatcher() {
    tauri::async_runtime::block_on(async {
        let caller_id = thread::current().id();
        let choose_called = Arc::new(AtomicBool::new(false));
        let choose_flag = Arc::clone(&choose_called);

        let choose_res = dispatch_file_action(
            CHOOSE,
            true,
            r"D:\reports\index.html".into(),
            FileActionHandlers {
                open_blocking: |_| panic!("open_blocking must not run for CHOOSE"),
                choose_on_main: move |target| async move {
                    assert_eq!(target, r"D:\reports\index.html");
                    choose_flag.store(true, Ordering::SeqCst);
                    Ok(())
                },
                save_prompt_on_main: |_| async {
                    panic!("save_prompt_on_main must not run for CHOOSE");
                },
                save_copy_blocking: |_, _, _| panic!("save_copy_blocking must not run for CHOOSE"),
                copy_text_blocking: |_| panic!("copy_text_blocking must not run for CHOOSE"),
                reveal_blocking: |_| panic!("reveal_blocking must not run for CHOOSE"),
            },
        )
        .await;
        assert_eq!(choose_res, Ok(None));
        assert!(choose_called.load(Ordering::SeqCst));

        let save_prompt_called = Arc::new(AtomicBool::new(false));
        let save_prompt_flag = Arc::clone(&save_prompt_called);
        let save_copy_off_thread = Arc::new(AtomicBool::new(false));
        let save_copy_flag = Arc::clone(&save_copy_off_thread);

        let save_res = dispatch_file_action(
            SAVE,
            false,
            r"D:\reports\index.html".into(),
            FileActionHandlers {
                open_blocking: |_| panic!("open_blocking must not run for SAVE"),
                choose_on_main: |_| async {
                    panic!("choose_on_main must not run for SAVE");
                },
                save_prompt_on_main: move |prompt_path| async move {
                    assert_eq!(prompt_path, PathBuf::from(r"D:\reports\index.html"));
                    save_prompt_flag.store(true, Ordering::SeqCst);
                    Ok(Some(PathBuf::from(r"D:\out\copy")))
                },
                save_copy_blocking: move |source: PathBuf, target: PathBuf, appended: bool| {
                    assert_eq!(source, PathBuf::from(r"D:\reports\index.html"));
                    assert_eq!(target, PathBuf::from(r"D:\out\copy.html"));
                    assert!(appended);
                    save_copy_flag.store(thread::current().id() != caller_id, Ordering::SeqCst);
                    Ok(())
                },
                copy_text_blocking: |_| panic!("copy_text_blocking must not run for SAVE"),
                reveal_blocking: |_| panic!("reveal_blocking must not run for SAVE"),
            },
        )
        .await;
        assert_eq!(save_res, Ok(None));
        assert!(save_prompt_called.load(Ordering::SeqCst));
        assert!(save_copy_off_thread.load(Ordering::SeqCst));

        // Cancelled SAVE dialog returns Ok(None) without invoking blocking copy.
        let save_cancel_res = dispatch_file_action(
            SAVE,
            false,
            r"D:\reports\index.html".into(),
            FileActionHandlers {
                open_blocking: |_| panic!("open_blocking must not run for SAVE"),
                choose_on_main: |_| async { panic!("choose_on_main must not run for SAVE") },
                save_prompt_on_main: |_| async { Ok(None) },
                save_copy_blocking: |_, _, _| {
                    panic!("save_copy_blocking must not run when SAVE is cancelled")
                },
                copy_text_blocking: |_| panic!("copy_text_blocking must not run for SAVE"),
                reveal_blocking: |_| panic!("reveal_blocking must not run for SAVE"),
            },
        )
        .await;
        assert_eq!(save_cancel_res, Ok(None));
    });
}

#[test]
fn dispatch_file_action_rejects_disallowed_open_and_choose_without_dispatching() {
    tauri::async_runtime::block_on(async {
        for action in [OPEN, CHOOSE] {
            let res = dispatch_file_action(
                action,
                false,
                r"D:\bin\tool.exe".into(),
                FileActionHandlers {
                    open_blocking: |_| panic!("open_blocking must not run when allow_open=false"),
                    choose_on_main: |_| async {
                        panic!("choose_on_main must not run when allow_open=false");
                    },
                    save_prompt_on_main: |_| async {
                        panic!("save_prompt_on_main must not run for disallowed open");
                    },
                    save_copy_blocking: |_, _, _| {
                        panic!("save_copy_blocking must not run for disallowed open")
                    },
                    copy_text_blocking: |_| {
                        panic!("copy_text_blocking must not run for disallowed open")
                    },
                    reveal_blocking: |_| panic!("reveal_blocking must not run for disallowed open"),
                },
            )
            .await;
            assert_eq!(res, Err("path".into()));
        }
    });
}
