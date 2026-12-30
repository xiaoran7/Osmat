use super::*;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::thread;

#[test]
fn links_only_allow_web_and_mail() {
    for value in [
        "file:///C:/test",
        "javascript:alert(1)",
        "ms-settings:",
        "https://a\nb",
    ] {
        assert!(external_url(value).is_none());
    }
    assert!(external_url("mailto:example@example.org").is_some());
    assert!(external_url("https://example.org/a?x=1&y=2").is_some());
}

#[test]
fn sta_com_guard_decision_table_matches_win32_contract() {
    assert_eq!(sta_com_should_uninit(S_OK), Some(true));
    assert_eq!(sta_com_should_uninit(S_FALSE), Some(true));
    assert_eq!(sta_com_should_uninit(RPC_E_CHANGED_MODE), Some(false));
    assert_eq!(
        sta_com_should_uninit(windows::Win32::Foundation::E_FAIL),
        None
    );
}

#[test]
fn dispatch_external_open_rejects_invalid_urls_without_dispatching() {
    tauri::async_runtime::block_on(async {
        for choose in [false, true] {
            let blocking_called = Arc::new(AtomicBool::new(false));
            let choose_called = Arc::new(AtomicBool::new(false));
            let blocking_flag = Arc::clone(&blocking_called);
            let choose_flag = Arc::clone(&choose_called);

            let opened = dispatch_external_open(
                "file:///C:/secret.txt",
                choose,
                move |_| {
                    blocking_flag.store(true, Ordering::SeqCst);
                    true
                },
                move |_, tx| -> Result<(), &'static str> {
                    choose_flag.store(true, Ordering::SeqCst);
                    let _ = tx.try_send(true);
                    Ok(())
                },
            )
            .await;

            assert!(!opened);
            assert!(!blocking_called.load(Ordering::SeqCst));
            assert!(!choose_called.load(Ordering::SeqCst));
        }
    });
}

#[test]
fn dispatch_external_open_blocking_runs_off_caller_thread_and_maps_panics_to_false() {
    tauri::async_runtime::block_on(async {
        let caller_id = thread::current().id();
        let ran_off_thread = dispatch_external_open(
            "https://example.org/docs",
            false,
            move |target| {
                assert_eq!(target, "https://example.org/docs");
                thread::current().id() != caller_id
            },
            |_, _| -> Result<(), &'static str> {
                panic!("choose path must not run when choose is false");
            },
        )
        .await;
        assert!(ran_off_thread);

        let returned_false = dispatch_external_open(
            "https://example.org/docs",
            false,
            |_| false,
            |_, _| -> Result<(), &'static str> { Ok(()) },
        )
        .await;
        assert!(!returned_false);

        let panicked = dispatch_external_open(
            "https://example.org/docs",
            false,
            |_| -> bool {
                panic!("simulated blocking external open panic");
            },
            |_, _| -> Result<(), &'static str> { Ok(()) },
        )
        .await;
        assert!(!panicked);
    });
}

#[test]
fn dispatch_external_open_choose_maps_channel_results_dropped_sender_and_dispatch_errors() {
    tauri::async_runtime::block_on(async {
        let sent_true = dispatch_external_open(
            "https://example.org/open-with",
            true,
            |_| panic!("blocking path must not run when choose is true"),
            |target, tx| -> Result<(), &'static str> {
                assert_eq!(target, "https://example.org/open-with");
                let _ = tx.try_send(true);
                Ok(())
            },
        )
        .await;
        assert!(sent_true);

        let sent_false = dispatch_external_open(
            "mailto:example@example.org",
            true,
            |_| panic!("blocking path must not run when choose is true"),
            |target, tx| -> Result<(), &'static str> {
                assert_eq!(target, "mailto:example@example.org");
                let _ = tx.try_send(false);
                Ok(())
            },
        )
        .await;
        assert!(!sent_false);

        let dropped_sender = dispatch_external_open(
            "https://example.org/dropped",
            true,
            |_| true,
            |_, tx| -> Result<(), &'static str> {
                drop(tx);
                Ok(())
            },
        )
        .await;
        assert!(!dropped_sender);

        let dispatch_err = dispatch_external_open(
            "https://example.org/closed-window",
            true,
            |_| true,
            |_, _| Err("window closed"),
        )
        .await;
        assert!(!dispatch_err);
    });
}

#[test]
fn toast_treats_message_as_text() {
    let target = DesktopNotificationTarget {
        session_id: Some("ah:r1::s1".into()),
        approval_id: Some("ap&1".into()),
        runner_id: Some("r1".into()),
        hub_session_id: None,
        question_id: Some("q&1".into()),
    };
    let content = toast_xml("A & B", "</text>\0\n<actions/>", Some(&target), false);
    assert!(content.contains("A &amp; B"));
    assert!(content.contains("&lt;/text&gt;  &lt;actions/&gt;"));
    assert!(content.contains(r#"<toast launch=""#));
    assert!(content.contains("&quot;sessionId&quot;:&quot;ah:r1::s1&quot;"));
    assert!(content.contains("&quot;approvalId&quot;:&quot;ap&amp;1&quot;"));
    assert!(!content.contains("<audio"));
    let xml = XmlDocument::new().unwrap();
    xml.LoadXml(&HSTRING::from(content)).unwrap();
    ToastNotification::CreateToastNotification(&xml).unwrap();
}

#[test]
fn toast_xml_emits_silent_audio_element_only_when_silent() {
    let silent_content = toast_xml("Reply Ready", "Task finished", None, true);
    assert!(silent_content.contains(r#"<audio silent="true"/>"#));
    let silent_xml = XmlDocument::new().unwrap();
    silent_xml.LoadXml(&HSTRING::from(silent_content)).unwrap();
    ToastNotification::CreateToastNotification(&silent_xml).unwrap();

    let audible_content = toast_xml("Reply Ready", "Task finished", None, false);
    assert!(!audible_content.contains("<audio"));
    let audible_xml = XmlDocument::new().unwrap();
    audible_xml
        .LoadXml(&HSTRING::from(audible_content))
        .unwrap();
    ToastNotification::CreateToastNotification(&audible_xml).unwrap();
}

#[test]
fn prune_recent_bmp_captures_retains_at_most_16_bmp_files_and_preserves_pinned() {
    let dir = env::temp_dir().join(format!("osmat-captures-prune-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp captures dir");

    for idx in 0..22 {
        let file_path = dir.join(format!("window-{idx}.bmp"));
        fs::write(&file_path, b"BM").expect("write dummy bmp");
    }
    let non_bmp = dir.join("note.txt");
    fs::write(&non_bmp, b"keep").expect("write non-bmp");

    let pinned = dir.join("window-0.bmp");
    prune_recent_bmp_captures(&dir, Some(&pinned), MAX_RECENT_BMP_CAPTURES);

    let remaining_bmps: Vec<PathBuf> = fs::read_dir(&dir)
        .expect("read_dir")
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("bmp"))
        .collect();
    assert_eq!(remaining_bmps.len(), MAX_RECENT_BMP_CAPTURES);
    assert!(pinned.is_file(), "Pinned newest capture must be preserved");
    assert!(non_bmp.is_file(), "Non-bmp file must not be deleted");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn notification_target_normalizes_and_roundtrips_pending_slot() {
    let _ = take_pending_notification_target();
    assert!(DesktopNotificationTarget {
        session_id: Some("   ".into()),
        approval_id: Some("  ".into()),
        runner_id: None,
        hub_session_id: Some("".into()),
        question_id: None,
    }
    .normalize()
    .is_none());

    store_pending_notification_target(DesktopNotificationTarget {
        session_id: Some(" ah:r1::s1 ".into()),
        approval_id: Some(" ap-9 ".into()),
        runner_id: Some(" r1 ".into()),
        hub_session_id: Some(" s1 ".into()),
        question_id: Some(" q-42 ".into()),
    });
    let taken = take_pending_notification_target().expect("pending target");
    assert_eq!(taken.session_id.as_deref(), Some("ah:r1::s1"));
    assert_eq!(taken.approval_id.as_deref(), Some("ap-9"));
    assert_eq!(taken.runner_id.as_deref(), Some("r1"));
    assert_eq!(taken.hub_session_id.as_deref(), Some("s1"));
    assert_eq!(taken.question_id.as_deref(), Some("q-42"));
    assert!(take_pending_notification_target().is_none());
}

#[test]
fn desktop_notification_click_script_serializes_camel_case_payload() {
    let target = DesktopNotificationTarget {
        session_id: None,
        approval_id: Some("ap1".into()),
        runner_id: Some("r1".into()),
        hub_session_id: Some("s1".into()),
        question_id: Some("q1".into()),
    };
    let script = desktop_notification_click_script(&target).expect("script");
    assert!(script.contains("osmat-desktop-notification-click"));
    assert!(script.contains("\"approvalId\":\"ap1\""));
    assert!(script.contains("\"runnerId\":\"r1\""));
    assert!(script.contains("\"hubSessionId\":\"s1\""));
    assert!(script.contains("\"questionId\":\"q1\""));
    assert!(!script.contains("sessionId"));
}

fn encode_utf16_le_nul(s: &str) -> Vec<u8> {
    s.encode_utf16()
        .chain(std::iter::once(0))
        .flat_map(u16::to_le_bytes)
        .collect()
}

fn is_valid_cmd(is_reg_sz: bool, cmd: &str, expected_exe: &Path) -> bool {
    is_valid_launch_at_login_entry(is_reg_sz, &encode_utf16_le_nul(cmd), expected_exe)
}

#[test]
fn launch_at_login_command_parsing_and_file_existence_check() {
    let dir = env::temp_dir().join(format!("osmat-autostart-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    let existing_exe = dir.join("osmat desktop.exe");
    fs::write(&existing_exe, b"MZ").expect("write dummy exe");
    let missing_exe = dir.join("removed.exe");

    let valid_cmd = format_launch_at_login_command(&existing_exe);
    assert_eq!(
        parse_launch_at_login_exe(&valid_cmd),
        Some(existing_exe.clone())
    );
    assert!(is_valid_cmd(true, &valid_cmd, &existing_exe));
    // Non-REG_SZ type must be rejected even when the binary exists and matches.
    assert!(!is_valid_cmd(false, &valid_cmd, &existing_exe));

    // Relocated or deleted portable binary must report disabled.
    let missing_cmd = format_launch_at_login_command(&missing_exe);
    assert_eq!(
        parse_launch_at_login_exe(&missing_cmd),
        Some(missing_exe.clone())
    );
    assert!(!is_valid_cmd(true, &missing_cmd, &missing_exe));
    assert!(!is_valid_cmd(true, &missing_cmd, &existing_exe));

    // Malformed commands and invalid UTF-16 byte lengths must be rejected.
    for bad in [
        "",
        "\"\" --headless-tray",
        "C:\\Osmat\\osmat-desktop.exe --headless-tray",
        "\"C:\\Osmat\\osmat-desktop.exe\"",
        "\"C:\\Osmat\\osmat-desktop.exe\" --other",
    ] {
        assert_eq!(
            parse_launch_at_login_exe(bad),
            None,
            "should reject {bad:?}"
        );
    }
    assert!(!is_valid_launch_at_login_entry(
        true,
        &[0u8; 3],
        &existing_exe
    ));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn launch_at_login_rejects_stale_binary_and_matches_windows_path_variants() {
    let dir = env::temp_dir().join(format!("osmat-autostart-stale-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let old_dir = dir.join("v1");
    let new_dir = dir.join("v2");
    fs::create_dir_all(&old_dir).expect("create old dir");
    fs::create_dir_all(&new_dir).expect("create new dir");
    let old_exe = old_dir.join("osmat-desktop.exe");
    let new_exe = new_dir.join("osmat-desktop.exe");
    fs::write(&old_exe, b"MZ").expect("write old exe");
    fs::write(&new_exe, b"MZ").expect("write new exe");

    // Stale binary left on disk after a portable upgrade must report disabled.
    let old_cmd = format_launch_at_login_command(&old_exe);
    assert!(!is_valid_cmd(true, &old_cmd, &new_exe));

    // Matching current executable must report enabled.
    let new_cmd = format_launch_at_login_command(&new_exe);
    assert!(is_valid_cmd(true, &new_cmd, &new_exe));

    #[cfg(windows)]
    {
        let canon_new = fs::canonicalize(&new_exe).expect("canonicalize new exe");
        let canon_str = canon_new.to_string_lossy();
        let plain_str = canon_str.strip_prefix(r"\\?\").unwrap_or(&canon_str);
        let plain_new = PathBuf::from(plain_str);

        // Case-variant paths must match on Windows.
        let upper_cmd = format_launch_at_login_command(Path::new(&plain_str.to_uppercase()));
        assert!(is_valid_cmd(true, &upper_cmd, &plain_new));

        // \\?\ extended-length prefix variants must match plain drive paths in both directions.
        let verbatim_cmd = format_launch_at_login_command(&canon_new);
        let plain_cmd = format_launch_at_login_command(&plain_new);
        assert!(is_valid_cmd(true, &verbatim_cmd, &plain_new));
        assert!(is_valid_cmd(true, &plain_cmd, &canon_new));
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn normalize_exe_path_strips_verbatim_prefixes_and_normalizes_slashes() {
    let plain =
        normalize_exe_path_for_compare(Path::new(r"C:\Program Files\Osmat\osmat-desktop.exe"));
    let verbatim =
        normalize_exe_path_for_compare(Path::new(r"\\?\C:\Program Files\Osmat\osmat-desktop.exe"));
    let forward_slash =
        normalize_exe_path_for_compare(Path::new("C:/Program Files/Osmat/osmat-desktop.exe"));
    assert_eq!(verbatim, plain);
    assert_eq!(forward_slash, plain);

    let unc =
        normalize_exe_path_for_compare(Path::new(r"\\fileserver\share\Osmat\osmat-desktop.exe"));
    let verbatim_unc = normalize_exe_path_for_compare(Path::new(
        r"\\?\UNC\fileserver\share\Osmat\osmat-desktop.exe",
    ));
    let lower_verbatim_unc = normalize_exe_path_for_compare(Path::new(
        r"\\?\unc\fileserver\share\Osmat\osmat-desktop.exe",
    ));
    assert_eq!(verbatim_unc, unc);
    assert_eq!(lower_verbatim_unc, unc);

    #[cfg(windows)]
    {
        let lower_plain =
            normalize_exe_path_for_compare(Path::new(r"c:\program files\osmat\osmat-desktop.exe"));
        assert_eq!(lower_plain, plain);
    }
}

#[test]
fn disable_launch_at_login_maps_success_and_not_found_to_ok_and_propagates_real_errors() {
    assert_eq!(
        map_disable_registry_error(WIN32_ERROR_SUCCESS, "RegDeleteValueW"),
        Ok(false)
    );
    assert_eq!(
        map_disable_registry_error(WIN32_ERROR_FILE_NOT_FOUND, "RegDeleteValueW"),
        Ok(false)
    );
    let access_denied = map_disable_registry_error(5, "RegDeleteValueW");
    assert!(access_denied.is_err());
    assert!(access_denied.unwrap_err().contains("5"));
}

fn should_reconcile_cmd(is_reg_sz: bool, cmd: &str, current_exe: &Path) -> bool {
    should_reconcile_launch_at_login_entry(is_reg_sz, &encode_utf16_le_nul(cmd), current_exe)
}

#[test]
fn reconcile_launch_at_login_migrates_stale_and_deleted_portable_entries() {
    let dir = env::temp_dir().join(format!("osmat-autostart-reconcile-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let old_dir = dir.join("Osmat-v2.11.6");
    let new_dir = dir.join("Osmat-v2.11.7");
    let deleted_dir = dir.join("Osmat-v2.11.5");
    fs::create_dir_all(&old_dir).expect("create old dir");
    fs::create_dir_all(&new_dir).expect("create new dir");

    let old_exe = old_dir.join("osmat-desktop.exe");
    let new_exe = new_dir.join("osmat-desktop.exe");
    let deleted_exe = deleted_dir.join("osmat-desktop.exe");
    fs::write(&old_exe, b"MZ").expect("write old exe");
    fs::write(&new_exe, b"MZ").expect("write new exe");

    // Stale sibling portable binary still on disk should reconcile to current_exe.
    let old_cmd = format_launch_at_login_command(&old_exe);
    assert!(should_reconcile_cmd(true, &old_cmd, &new_exe));

    // Deleted old portable binary should also reconcile to current_exe.
    let deleted_cmd = format_launch_at_login_command(&deleted_exe);
    assert!(should_reconcile_cmd(true, &deleted_cmd, &new_exe));

    // Case-variant filename in registry entry should still be recognized as osmat-desktop.exe.
    let upper_name_cmd = format_launch_at_login_command(&deleted_dir.join("OSMAT-DESKTOP.EXE"));
    assert!(should_reconcile_cmd(true, &upper_name_cmd, &new_exe));

    // Already matching current_exe must not trigger a write.
    let new_cmd = format_launch_at_login_command(&new_exe);
    assert!(!should_reconcile_cmd(true, &new_cmd, &new_exe));

    // Extended-length prefix and slash variants of current_exe must not trigger a write.
    let current_win = Path::new(r"C:\Apps\Osmat-v2.11.7\osmat-desktop.exe");
    assert!(!should_reconcile_cmd(
        true,
        r#""\\?\C:\Apps\Osmat-v2.11.7\osmat-desktop.exe" --headless-tray"#,
        current_win
    ));
    assert!(!should_reconcile_cmd(
        true,
        r#""C:/Apps/Osmat-v2.11.7/osmat-desktop.exe" --headless-tray"#,
        current_win
    ));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn reconcile_launch_at_login_rejects_invalid_non_osmat_and_dev_target_entries() {
    let portable_current = Path::new(r"C:\Apps\Osmat-v2.11.7\osmat-desktop.exe");
    let stale_osmat_cmd = r#""C:\Apps\Osmat-v2.11.6\osmat-desktop.exe" --headless-tray"#;

    // Non-REG_SZ registry values and invalid UTF-16 payloads must be left untouched.
    assert!(!should_reconcile_cmd(
        false,
        stale_osmat_cmd,
        portable_current
    ));
    assert!(!should_reconcile_launch_at_login_entry(
        true,
        &[0u8; 3],
        portable_current
    ));

    // Malformed or custom commands must not be overwritten.
    for bad in [
        "",
        "\"\" --headless-tray",
        r"C:\Apps\Osmat-v2.11.6\osmat-desktop.exe --headless-tray",
        r#""C:\Apps\Osmat-v2.11.6\osmat-desktop.exe""#,
        r#""C:\Apps\Osmat-v2.11.6\osmat-desktop.exe" --other"#,
    ] {
        assert!(
            !should_reconcile_cmd(true, bad, portable_current),
            "should not reconcile malformed command {bad:?}"
        );
    }

    // Non-Osmat executables must never be overwritten.
    for other_exe in [
        r#""C:\Apps\Other\other-app.exe" --headless-tray"#,
        r#""C:\Apps\Osmat\osmat-desktop-old.exe" --headless-tray"#,
        r#""C:\Apps\Osmat\osmat-desktop.exe\" --headless-tray"#,
    ] {
        assert!(
            !should_reconcile_cmd(true, other_exe, portable_current),
            "should not reconcile non-Osmat target {other_exe:?}"
        );
    }

    // Local Cargo debug/release builds must never hijack an installed portable autostart entry.
    for dev_exe in [
        r"C:\src\Osmat\apps\desktop-win\target\debug\osmat-desktop.exe",
        r"C:\src\Osmat\apps\desktop-win\target\release\osmat-desktop.exe",
        r"C:\src\Osmat\apps\desktop-win\target\x86_64-pc-windows-msvc\release\osmat-desktop.exe",
        "/tmp/osmat/target/debug/osmat-desktop.exe",
        "/tmp/osmat/target/release/osmat-desktop.exe",
    ] {
        assert!(
            !should_reconcile_cmd(true, stale_osmat_cmd, Path::new(dev_exe)),
            "should not reconcile from dev build {dev_exe:?}"
        );
    }
}
