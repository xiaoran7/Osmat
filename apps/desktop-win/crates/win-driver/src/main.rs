// Author: Tanner
// Osmat v0.5.0 (M2) — osmat-win-driver CLI & Unit Verification Suite

use osmat_win_driver::{
    build_doctor_report, capture_window_printwindow, click_window_point, collect_system_snapshot,
    drag_window_point, exec_jailed_command, focus_desktop_window, init_per_monitor_dpi_v2,
    inspect_window_uia, invoke_window_uia, list_desktop_windows, scroll_window_point,
    send_window_keys, set_value_window_uia, verify_floor_job_kernel_reap, LiveDesktopWindowInfo,
    UiaElementSelector,
};
use serde::Serialize;
use std::env;
use std::io::{self, BufWriter, Write};
use std::path::PathBuf;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowListEnvelope {
    ok: bool,
    count: usize,
    windows: Vec<LiveDesktopWindowInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CliErrorEnvelope {
    ok: bool,
    error: String,
}

fn parse_u64_arg(raw: &str) -> Result<u64, String> {
    let trimmed = raw.trim();
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        u64::from_str_radix(hex, 16).map_err(|e| format!("Invalid hex integer '{raw}': {e}"))
    } else {
        trimmed
            .parse::<u64>()
            .map_err(|e| format!("Invalid integer '{raw}': {e}"))
    }
}

fn emit_json<T: Serialize>(value: &T) {
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(16 * 1024, stdout.lock());
    if let Err(e) = serde_json::to_writer(&mut out, value) {
        let _ = write!(
            out,
            "{{\"ok\":false,\"error\":\"json encode failed: {e}\"}}"
        );
    }
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

fn emit_err_and_exit(msg: impl Into<String>) -> ! {
    emit_json(&CliErrorEnvelope {
        ok: false,
        error: msg.into(),
    });
    std::process::exit(1);
}

fn main() {
    let _ = init_per_monitor_dpi_v2();
    let args: Vec<String> = env::args().skip(1).collect();
    let Some(subcmd) = args.first().map(|s| s.as_str()) else {
        emit_err_and_exit(
            "Missing subcommand. Expected: doctor | system-status | desktop-session | list-windows | inspect-uia | capture-window | focus-window | invoke-uia | set-value-uia | click-point | send-keys | verify-floor-job | exec-jailed",
        );
    };

    match subcmd {
        "--version" | "-V" => println!(concat!("osmat-win-driver ", env!("CARGO_PKG_VERSION"))),
        "doctor" => {
            let report = build_doctor_report(Some(false));
            emit_json(&report);
        }
        "system-status" => {
            let snap = collect_system_snapshot();
            emit_json(&snap);
        }
        "desktop-session" => {
            let state = osmat_win_driver::desktop_session::DesktopSession::current();
            let error = state.require_ready().err();
            emit_json(&serde_json::json!({"ok":error.is_none(), "state":state, "error":error}));
        }
        "list-windows" => match list_desktop_windows() {
            Ok(windows) => emit_json(&WindowListEnvelope {
                ok: true,
                count: windows.len(),
                windows,
                error: None,
            }),
            Err(err) => {
                emit_json(&WindowListEnvelope {
                    ok: false,
                    count: 0,
                    windows: Vec::new(),
                    error: Some(err),
                });
                std::process::exit(1);
            }
        },
        "inspect-uia" => {
            let mut hwnd: Option<u64> = None;
            let mut max_nodes: usize = 40;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--hwnd" => {
                        i += 1;
                        let Some(val) = args.get(i) else {
                            emit_err_and_exit("--hwnd requires a value");
                        };
                        hwnd = Some(parse_u64_arg(val).unwrap_or_else(|e| emit_err_and_exit(e)));
                    }
                    "--max-nodes" => {
                        i += 1;
                        let Some(val) = args.get(i) else {
                            emit_err_and_exit("--max-nodes requires a value");
                        };
                        max_nodes = val.parse::<usize>().unwrap_or_else(|e| {
                            emit_err_and_exit(format!("Invalid --max-nodes: {e}"))
                        });
                    }
                    other => emit_err_and_exit(format!("Unknown inspect-uia flag: {other}")),
                }
                i += 1;
            }
            let Some(hwnd_val) = hwnd else {
                emit_err_and_exit("inspect-uia requires --hwnd <u64>");
            };
            let result = inspect_window_uia(hwnd_val as usize, max_nodes);
            let ok = result.ok;
            emit_json(&result);
            if !ok {
                std::process::exit(1);
            }
        }
        "capture-window" => {
            let mut hwnd: Option<u64> = None;
            let mut out_path: Option<PathBuf> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--hwnd" => {
                        i += 1;
                        let Some(val) = args.get(i) else {
                            emit_err_and_exit("--hwnd requires a value");
                        };
                        hwnd = Some(parse_u64_arg(val).unwrap_or_else(|e| emit_err_and_exit(e)));
                    }
                    "--out" => {
                        i += 1;
                        let Some(val) = args.get(i) else {
                            emit_err_and_exit("--out requires a path");
                        };
                        out_path = Some(PathBuf::from(val));
                    }
                    other => emit_err_and_exit(format!("Unknown capture-window flag: {other}")),
                }
                i += 1;
            }
            let Some(hwnd_val) = hwnd else {
                emit_err_and_exit("capture-window requires --hwnd <u64>");
            };
            let Some(dest) = out_path else {
                emit_err_and_exit("capture-window requires --out <path>");
            };
            let result = capture_window_printwindow(hwnd_val as usize, &dest);
            let ok = result.ok;
            emit_json(&result);
            if !ok {
                std::process::exit(1);
            }
        }
        "focus-window" => {
            let mut hwnd: Option<u64> = None;
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--hwnd" {
                    i += 1;
                    let val = args
                        .get(i)
                        .unwrap_or_else(|| emit_err_and_exit("--hwnd requires a value"));
                    hwnd = Some(parse_u64_arg(val).unwrap_or_else(|e| emit_err_and_exit(e)));
                } else {
                    emit_err_and_exit(format!("Unknown focus-window flag: {}", args[i]));
                }
                i += 1;
            }
            let hwnd_val =
                hwnd.unwrap_or_else(|| emit_err_and_exit("focus-window requires --hwnd <u64>"));
            let res = focus_desktop_window(hwnd_val as usize);
            let ok = res.ok;
            emit_json(&res);
            if !ok {
                std::process::exit(1);
            }
        }
        "invoke-uia" | "set-value-uia" => {
            let mut hwnd: Option<u64> = None;
            let mut selector = UiaElementSelector::default();
            let mut value = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--hwnd" => {
                        i += 1;
                        let val = args
                            .get(i)
                            .unwrap_or_else(|| emit_err_and_exit("--hwnd requires a value"));
                        hwnd = Some(parse_u64_arg(val).unwrap_or_else(|e| emit_err_and_exit(e)));
                    }
                    "--ref" => {
                        i += 1;
                        selector.ref_id = args.get(i).cloned();
                    }
                    "--automation-id" => {
                        i += 1;
                        selector.automation_id = args.get(i).cloned();
                    }
                    "--name" => {
                        i += 1;
                        selector.name = args.get(i).cloned();
                    }
                    "--value" => {
                        i += 1;
                        value = args.get(i);
                    }
                    other => emit_err_and_exit(format!("Unknown {subcmd} flag: {other}")),
                }
                i += 1;
            }
            let hwnd_val = hwnd
                .unwrap_or_else(|| emit_err_and_exit(format!("{subcmd} requires --hwnd <u64>")));
            let res = if subcmd == "invoke-uia" {
                invoke_window_uia(hwnd_val as usize, &selector)
            } else {
                let value = value
                    .unwrap_or_else(|| emit_err_and_exit("set-value-uia requires --value <text>"));
                set_value_window_uia(hwnd_val as usize, &selector, value)
            };
            let ok = res.ok;
            emit_json(&res);
            if !ok {
                std::process::exit(1);
            }
        }
        "click-point" => {
            let mut hwnd: Option<u64> = None;
            let mut x: Option<i32> = None;
            let mut y: Option<i32> = None;
            let mut button = "left".to_string();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--hwnd" => {
                        i += 1;
                        hwnd =
                            Some(
                                parse_u64_arg(args.get(i).unwrap_or_else(|| {
                                    emit_err_and_exit("--hwnd requires a value")
                                }))
                                .unwrap_or_else(|e| emit_err_and_exit(e)),
                            );
                    }
                    "--x" => {
                        i += 1;
                        x = Some(
                            args.get(i)
                                .unwrap_or_else(|| emit_err_and_exit("--x requires i32"))
                                .parse::<i32>()
                                .unwrap_or_else(|e| emit_err_and_exit(format!("Invalid --x: {e}"))),
                        );
                    }
                    "--y" => {
                        i += 1;
                        y = Some(
                            args.get(i)
                                .unwrap_or_else(|| emit_err_and_exit("--y requires i32"))
                                .parse::<i32>()
                                .unwrap_or_else(|e| emit_err_and_exit(format!("Invalid --y: {e}"))),
                        );
                    }
                    "--button" => {
                        i += 1;
                        button = args
                            .get(i)
                            .cloned()
                            .unwrap_or_else(|| emit_err_and_exit("--button requires a value"));
                    }
                    other => emit_err_and_exit(format!("Unknown click-point flag: {other}")),
                }
                i += 1;
            }
            let res = click_window_point(
                hwnd.unwrap_or_else(|| emit_err_and_exit("click-point requires --hwnd <u64>"))
                    as usize,
                x.unwrap_or_else(|| emit_err_and_exit("click-point requires --x <i32>")),
                y.unwrap_or_else(|| emit_err_and_exit("click-point requires --y <i32>")),
                &button,
            );
            let ok = res.ok;
            emit_json(&res);
            if !ok {
                std::process::exit(1);
            }
        }
        "scroll-point" => {
            let mut hwnd: Option<u64> = None;
            let mut x: Option<i32> = None;
            let mut y: Option<i32> = None;
            let mut delta_y: i32 = 0;
            let mut delta_x: i32 = 0;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--hwnd" => {
                        i += 1;
                        hwnd =
                            Some(
                                parse_u64_arg(args.get(i).unwrap_or_else(|| {
                                    emit_err_and_exit("--hwnd requires a value")
                                }))
                                .unwrap_or_else(|e| emit_err_and_exit(e)),
                            );
                    }
                    "--x" => {
                        i += 1;
                        x = Some(
                            args.get(i)
                                .unwrap_or_else(|| emit_err_and_exit("--x requires i32"))
                                .parse::<i32>()
                                .unwrap_or_else(|e| emit_err_and_exit(format!("Invalid --x: {e}"))),
                        );
                    }
                    "--y" => {
                        i += 1;
                        y = Some(
                            args.get(i)
                                .unwrap_or_else(|| emit_err_and_exit("--y requires i32"))
                                .parse::<i32>()
                                .unwrap_or_else(|e| emit_err_and_exit(format!("Invalid --y: {e}"))),
                        );
                    }
                    "--delta-y" => {
                        i += 1;
                        delta_y = args
                            .get(i)
                            .unwrap_or_else(|| emit_err_and_exit("--delta-y requires i32"))
                            .parse::<i32>()
                            .unwrap_or_else(|e| {
                                emit_err_and_exit(format!("Invalid --delta-y: {e}"))
                            });
                    }
                    "--delta-x" => {
                        i += 1;
                        delta_x = args
                            .get(i)
                            .unwrap_or_else(|| emit_err_and_exit("--delta-x requires i32"))
                            .parse::<i32>()
                            .unwrap_or_else(|e| {
                                emit_err_and_exit(format!("Invalid --delta-x: {e}"))
                            });
                    }
                    other => emit_err_and_exit(format!("Unknown scroll-point flag: {other}")),
                }
                i += 1;
            }
            let res = scroll_window_point(
                hwnd.unwrap_or_else(|| emit_err_and_exit("scroll-point requires --hwnd <u64>"))
                    as usize,
                x.unwrap_or_else(|| emit_err_and_exit("scroll-point requires --x <i32>")),
                y.unwrap_or_else(|| emit_err_and_exit("scroll-point requires --y <i32>")),
                delta_y,
                delta_x,
            );
            let ok = res.ok;
            emit_json(&res);
            if !ok {
                std::process::exit(1);
            }
        }
        "drag-point" => {
            let mut hwnd: Option<u64> = None;
            let mut x: Option<i32> = None;
            let mut y: Option<i32> = None;
            let mut to_x: Option<i32> = None;
            let mut to_y: Option<i32> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--hwnd" => {
                        i += 1;
                        hwnd =
                            Some(
                                parse_u64_arg(args.get(i).unwrap_or_else(|| {
                                    emit_err_and_exit("--hwnd requires a value")
                                }))
                                .unwrap_or_else(|e| emit_err_and_exit(e)),
                            );
                    }
                    "--x" => {
                        i += 1;
                        x = Some(
                            args.get(i)
                                .unwrap_or_else(|| emit_err_and_exit("--x requires i32"))
                                .parse::<i32>()
                                .unwrap_or_else(|e| emit_err_and_exit(format!("Invalid --x: {e}"))),
                        );
                    }
                    "--y" => {
                        i += 1;
                        y = Some(
                            args.get(i)
                                .unwrap_or_else(|| emit_err_and_exit("--y requires i32"))
                                .parse::<i32>()
                                .unwrap_or_else(|e| emit_err_and_exit(format!("Invalid --y: {e}"))),
                        );
                    }
                    "--to-x" => {
                        i += 1;
                        to_x = Some(
                            args.get(i)
                                .unwrap_or_else(|| emit_err_and_exit("--to-x requires i32"))
                                .parse::<i32>()
                                .unwrap_or_else(|e| {
                                    emit_err_and_exit(format!("Invalid --to-x: {e}"))
                                }),
                        );
                    }
                    "--to-y" => {
                        i += 1;
                        to_y = Some(
                            args.get(i)
                                .unwrap_or_else(|| emit_err_and_exit("--to-y requires i32"))
                                .parse::<i32>()
                                .unwrap_or_else(|e| {
                                    emit_err_and_exit(format!("Invalid --to-y: {e}"))
                                }),
                        );
                    }
                    other => emit_err_and_exit(format!("Unknown drag-point flag: {other}")),
                }
                i += 1;
            }
            let res = drag_window_point(
                hwnd.unwrap_or_else(|| emit_err_and_exit("drag-point requires --hwnd <u64>"))
                    as usize,
                x.unwrap_or_else(|| emit_err_and_exit("drag-point requires --x <i32>")),
                y.unwrap_or_else(|| emit_err_and_exit("drag-point requires --y <i32>")),
                to_x.unwrap_or_else(|| emit_err_and_exit("drag-point requires --to-x <i32>")),
                to_y.unwrap_or_else(|| emit_err_and_exit("drag-point requires --to-y <i32>")),
            );
            let ok = res.ok;
            emit_json(&res);
            if !ok {
                std::process::exit(1);
            }
        }
        "send-keys" => {
            let mut hwnd: Option<u64> = None;
            let mut keys = String::new();
            let mut mode = "text".to_string();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--hwnd" => {
                        i += 1;
                        hwnd =
                            Some(
                                parse_u64_arg(args.get(i).unwrap_or_else(|| {
                                    emit_err_and_exit("--hwnd requires a value")
                                }))
                                .unwrap_or_else(|e| emit_err_and_exit(e)),
                            );
                    }
                    "--keys" => {
                        i += 1;
                        keys = args.get(i).cloned().unwrap_or_default();
                    }
                    "--mode" => {
                        i += 1;
                        mode = args
                            .get(i)
                            .cloned()
                            .unwrap_or_else(|| emit_err_and_exit("--mode requires a value"));
                    }
                    other => emit_err_and_exit(format!("Unknown send-keys flag: {other}")),
                }
                i += 1;
            }
            let hwnd_val =
                hwnd.unwrap_or_else(|| emit_err_and_exit("send-keys requires --hwnd <u64>"));
            let res = send_window_keys(hwnd_val as usize, &keys, &mode);
            let ok = res.ok;
            emit_json(&res);
            if !ok {
                std::process::exit(1);
            }
        }
        "verify-floor-job" => {
            let res = verify_floor_job_kernel_reap();
            let ok = res.ok;
            emit_json(&res);
            if !ok {
                std::process::exit(1);
            }
        }
        "exec-jailed" => {
            let mut timeout_ms: u64 = 15_000;
            let mut cwd: Option<PathBuf> = None;
            let mut cmd_start: Option<usize> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--timeout-ms" => {
                        i += 1;
                        let Some(val) = args.get(i) else {
                            emit_err_and_exit("--timeout-ms requires a value");
                        };
                        timeout_ms = parse_u64_arg(val).unwrap_or_else(|e| emit_err_and_exit(e));
                    }
                    "--cwd" => {
                        i += 1;
                        let Some(val) = args.get(i) else {
                            emit_err_and_exit("--cwd requires a directory");
                        };
                        cwd = Some(PathBuf::from(val));
                    }
                    "--" => {
                        cmd_start = Some(i + 1);
                        break;
                    }
                    other => emit_err_and_exit(format!("Unknown exec-jailed flag: {other}")),
                }
                i += 1;
            }
            let Some(idx) = cmd_start else {
                emit_err_and_exit("exec-jailed requires '-- <cmd...>'");
            };
            if idx >= args.len() {
                emit_err_and_exit("exec-jailed missing command after '--'");
            }
            let program = &args[idx];
            let cmd_args = &args[(idx + 1)..];
            match exec_jailed_command(program, cmd_args, cwd.as_deref(), timeout_ms) {
                Ok(result) => {
                    let ok = result.ok;
                    emit_json(&result);
                    if !ok {
                        std::process::exit(1);
                    }
                }
                Err(err) => emit_err_and_exit(err),
            }
        }
        other => emit_err_and_exit(format!("Unsupported subcommand: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use osmat_win_driver::{
        collect_self_set_pids, evaluate_window_gate, init_per_monitor_dpi_v2,
        take_process_snapshot, verify_floor_job_kernel_reap,
    };

    #[test]
    fn dpi_v2_and_self_set_include_self_and_parent() {
        let dpi = init_per_monitor_dpi_v2();
        assert_eq!(dpi, "PerMonitorAwareV2");

        let my_pid = std::process::id();
        let snap = take_process_snapshot();
        let parent_pid = snap
            .iter()
            .find(|r| r.pid == my_pid)
            .map(|r| r.parent_pid)
            .expect("current PID must exist in Toolhelp32 snapshot");

        let self_set = collect_self_set_pids();
        assert!(
            self_set.contains(&my_pid),
            "SelfSet must contain current PID"
        );
        assert!(
            self_set.contains(&parent_pid),
            "SelfSet must contain immediate parent PID ({parent_pid})"
        );
    }

    #[test]
    fn protected_vault_and_uac_are_fail_closed() {
        let my_pid = std::process::id();
        let self_set = vec![my_pid];

        let keepass = evaluate_window_gate(
            "C:\\Program Files\\KeePassXC\\KeePassXC.exe",
            "Qt653QWindowIcon",
            99_991,
            0x2000,
            0x2000,
            &self_set,
        );
        assert!(!keepass.gate_allowed);
        assert!(keepass.is_protected_blacklisted);
        assert_eq!(keepass.normalized_class, "ProtectedVaultWindow");
        assert_eq!(keepass.selected_route, "BLOCKED_FAIL_CLOSED");

        let consent = evaluate_window_gate(
            "consent.exe",
            "Credential Dialog Xaml Host",
            99_992,
            0x4000,
            0x2000,
            &self_set,
        );
        assert!(!consent.gate_allowed);
        assert!(consent.is_protected_blacklisted);
        assert_eq!(consent.selected_route, "BLOCKED_FAIL_CLOSED");

        let uipi =
            evaluate_window_gate("notepad.exe", "Notepad", 99_993, 0x3000, 0x2000, &self_set);
        assert!(!uipi.gate_allowed);
        assert_eq!(uipi.selected_route, "BLOCKED_FAIL_CLOSED");

        let browser = evaluate_window_gate(
            "msedge.exe",
            "Chrome_WidgetWin_1",
            99_994,
            0x2000,
            0x2000,
            &self_set,
        );
        assert!(browser.gate_allowed);
        assert_eq!(browser.selected_route, "L0_CDP_DOM_Ref");
    }

    #[test]
    fn floor_job_reaps_grandchild_ping_on_handle_close() {
        let res = verify_floor_job_kernel_reap();
        assert!(res.ok, "FloorJob verification failed: {}", res.detail);
        assert!(res.job_kill_on_close_armed);
        assert!(!res.breakaway_allowed);
        assert!(res.windows_hide_applied);
        assert!(res.spawned_grandchild_pid.is_some());
        assert_eq!(res.surviving_processes_after_close, 0);
    }
}
