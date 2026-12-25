// Author: Tanner
// Regression tests for cross-device / unattributed legacy migration guards and
// architecture-strict Windows runner binary discovery.

use std::env;
use std::fs;
use std::path::Path;

use crate::config::{
    discover_osmat_runner_binary_full, discover_osmat_runner_binary_in,
    discover_osmat_runner_binary_in_for_triple, inspect_runner_meta, migrate_legacy_config_between,
};

#[test]
fn guards_cross_device_and_unattributed_legacy_migration() {
    let base = env::temp_dir().join(format!("osmat-runner-guard-mig-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let osmat_dir = base.join(".Osmat").join("runner");
    let legacy_dir = base.join(".agenthub");
    for d in [&osmat_dir, &legacy_dir] {
        fs::create_dir_all(d).unwrap();
    }

    fs::write(
        osmat_dir.join("identity.json"),
        r#"{"device_id":"dev-osmat"}"#,
    )
    .unwrap();
    fs::write(
        osmat_dir.join("device.json"),
        r#"{"device_name":"Osmat-PC"}"#,
    )
    .unwrap();
    fs::write(
        osmat_dir.join("binding.json"),
        r#"{"device_id":"dev-osmat","gateway":"https://osmat.test"}"#,
    )
    .unwrap();

    let future = std::time::SystemTime::now() + std::time::Duration::from_secs(10);
    let write_newer = |p: &Path, c: &str| {
        fs::write(p, c).unwrap();
        fs::File::options()
            .write(true)
            .open(p)
            .unwrap()
            .set_modified(future)
            .unwrap();
    };

    // 1. Cross-device legacy files must be ignored and skipped
    write_newer(
        &legacy_dir.join("identity.json"),
        r#"{"device_id":"dev-legacy"}"#,
    );
    write_newer(
        &legacy_dir.join("device.json"),
        r#"{"device_name":"Legacy-PC"}"#,
    );
    write_newer(
        &legacy_dir.join("binding.json"),
        r#"{"device_id":"dev-legacy","gateway":"https://legacy.test"}"#,
    );

    let meta = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(meta.device_name.as_deref(), Some("Osmat-PC"));
    assert_eq!(meta.bound_gateway.as_deref(), Some("https://osmat.test"));
    assert!(!meta.legacy_migration_available);
    let (migrated, skipped) = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    assert!(migrated.is_empty());
    assert_eq!(skipped.len(), 3);

    // 2. Local identity present, legacy identity missing, and legacy config lacks device_id:
    // unproven legacy files must not overwrite or shadow local config, and remain preserved on disk.
    fs::remove_file(legacy_dir.join("identity.json")).unwrap();
    write_newer(
        &legacy_dir.join("device.json"),
        r#"{"device_name":"Unattributed-PC"}"#,
    );
    write_newer(
        &legacy_dir.join("binding.json"),
        r#"{"gateway":"https://unattributed.test"}"#,
    );

    let meta_unattributed = inspect_runner_meta(&osmat_dir, &legacy_dir);
    assert_eq!(meta_unattributed.device_name.as_deref(), Some("Osmat-PC"));
    assert_eq!(
        meta_unattributed.bound_gateway.as_deref(),
        Some("https://osmat.test")
    );
    assert!(!meta_unattributed.legacy_migration_available);
    let (mig_unattr, skip_unattr) = migrate_legacy_config_between(&osmat_dir, &legacy_dir);
    assert!(mig_unattr.is_empty());
    assert_eq!(
        skip_unattr,
        vec!["device.json".to_string(), "binding.json".to_string()]
    );
    assert!(legacy_dir.join("device.json").is_file());
    assert!(legacy_dir.join("binding.json").is_file());
    assert_eq!(
        fs::read_to_string(osmat_dir.join("device.json")).unwrap(),
        r#"{"device_name":"Osmat-PC"}"#
    );

    // 3. First-time migration into an empty osmat_dir is unaffected even without legacy identity.json
    let empty_osmat = base.join("empty-osmat");
    fs::create_dir_all(&empty_osmat).unwrap();
    let (mig_first, skip_first) = migrate_legacy_config_between(&empty_osmat, &legacy_dir);
    assert_eq!(
        mig_first,
        vec!["device.json".to_string(), "binding.json".to_string()]
    );
    assert!(skip_first.is_empty());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn discovers_runner_binary_strictly_by_target_arch_and_path_priority() {
    let base = env::temp_dir().join(format!("osmat-runner-guard-bin-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let osmat_dir = base.join(".Osmat").join("runner");
    let legacy_dir = base.join(".agenthub");
    let exe_dir = base.join("exe");
    let bins_dir = exe_dir.join("binaries");
    let path_a = base.join("path-a");
    let path_b = base.join("path-b");
    for d in [
        &osmat_dir,
        &legacy_dir,
        &exe_dir,
        &bins_dir,
        &path_a,
        &path_b,
    ] {
        fs::create_dir_all(d).unwrap();
    }

    // osmat-runner.exe in osmat_runner_dir must precede legacy agenthub-runner.exe in exe_dir
    let exe_legacy = exe_dir.join("agenthub-runner.exe");
    let osmat_bin = osmat_dir.join("osmat-runner.exe");
    fs::write(&exe_legacy, b"legacy").unwrap();
    fs::write(&osmat_bin, b"osmat").unwrap();
    assert_eq!(
        discover_osmat_runner_binary_in(Some(&exe_dir), &osmat_dir, &legacy_dir).as_deref(),
        Some(osmat_bin.as_path())
    );

    // Pure x64 directory test: arm64 binary in exe_dir/binaries must be skipped on x64 and fall back
    // to osmat_runner_dir/osmat-runner.exe; x64 binary is selected ahead of osmat_runner_dir.
    let arm64_bin = bins_dir.join("osmat-runner-aarch64-pc-windows-msvc.exe");
    fs::write(&arm64_bin, b"arm64").unwrap();
    assert_eq!(
        discover_osmat_runner_binary_in_for_triple(
            Some(&exe_dir),
            &osmat_dir,
            &legacy_dir,
            "x86_64-pc-windows-msvc.exe"
        )
        .as_deref(),
        Some(osmat_bin.as_path())
    );
    assert_eq!(
        discover_osmat_runner_binary_in_for_triple(
            Some(&exe_dir),
            &osmat_dir,
            &legacy_dir,
            "aarch64-pc-windows-msvc.exe"
        )
        .as_deref(),
        Some(arm64_bin.as_path())
    );

    // Pure arm64 directory test: x64-only binary in exe_dir/binaries must be skipped on arm64 and
    // fall back to osmat_runner_dir/osmat-runner.exe; x64 target selects x64 binary.
    fs::remove_file(&arm64_bin).unwrap();
    let x64_bin = bins_dir.join("osmat-runner-x86_64-pc-windows-msvc.exe");
    fs::write(&x64_bin, b"x64").unwrap();
    assert_eq!(
        discover_osmat_runner_binary_in_for_triple(
            Some(&exe_dir),
            &osmat_dir,
            &legacy_dir,
            "aarch64-pc-windows-msvc.exe"
        )
        .as_deref(),
        Some(osmat_bin.as_path())
    );
    assert_eq!(
        discover_osmat_runner_binary_in_for_triple(
            Some(&exe_dir),
            &osmat_dir,
            &legacy_dir,
            "x86_64-pc-windows-msvc.exe"
        )
        .as_deref(),
        Some(x64_bin.as_path())
    );

    // PATH search prefers osmat-runner.exe in later PATH dir over agenthub-runner.exe in earlier PATH dir
    fs::write(path_a.join("agenthub-runner.exe"), b"legacy-path").unwrap();
    let path_osmat = path_b.join("osmat-runner.exe");
    fs::write(&path_osmat, b"osmat-path").unwrap();
    let prev_path = env::var_os("PATH");
    let joined = env::join_paths([&path_a, &path_b]).unwrap();
    env::set_var("PATH", &joined);
    let empty = base.join("empty");
    fs::create_dir_all(&empty).unwrap();
    let found = discover_osmat_runner_binary_full(None, &empty, &empty);
    match prev_path {
        Some(v) => env::set_var("PATH", v),
        None => env::remove_var("PATH"),
    }
    assert_eq!(found.as_deref(), Some(path_osmat.as_path()));

    let _ = fs::remove_dir_all(&base);
}
