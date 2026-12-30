// Author: Tanner
// Osmat Gate-4 Protected Vault/UAC Blacklist & SelfSet Binary Policy Lists

pub const PROTECTED_VAULT_BLACKLIST: &[&str] = &[
    "keepassxc.exe",
    "keepass.exe",
    "consent.exe",
    "logonui.exe",
    "1password.exe",
    "bitwarden.exe",
    "credentialuibroker.exe",
    "smartscreen.exe",
    "enpass.exe",
    "dashlane.exe",
    "nordpass.exe",
    "protonpass.exe",
    "roboform.exe",
    "keeper.exe",
    "bioiso.exe",
    "ngciso.exe",
    "pinentry.exe",
    "pinentry-w32.exe",
    "git-credential-manager.exe",
    "ssh-askpass.exe",
    "msmpeng.exe",
    "securityhealthui.exe",
    "securityhealthsystray.exe",
    "lsass.exe",
];

pub const SELF_OSMAT_BINARIES: &[&str] = &[
    "osmat.exe",
    "osmat-desktop.exe",
    "osmat-win-driver.exe",
    "osmat-runner.exe",
    "agenthub-runner.exe",
];
