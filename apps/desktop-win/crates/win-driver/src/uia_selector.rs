// Author: Tanner
// Osmat — Pure Rust UIA Conjunctive Selector & Code-Point Value Readback Verification

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValueReadbackError {
    InvalidUtf16 {
        actual_utf16_units: usize,
    },
    Mismatch {
        expected_code_points: usize,
        actual_code_points: usize,
    },
}

impl ValueReadbackError {
    pub fn format_error(&self) -> String {
        match self {
            Self::InvalidUtf16 { actual_utf16_units } => format!(
                "VALUE_READBACK_INVALID_UTF16: Readback BSTR contained invalid UTF-16 ({actual_utf16_units} code units)."
            ),
            Self::Mismatch {
                expected_code_points,
                actual_code_points,
            } => format!(
                "VALUE_READBACK_MISMATCH: Readback value differed from written value (expected {expected_code_points} code points, got {actual_code_points})."
            ),
        }
    }
}

fn eq_codepoints_ascii_case_insensitive(a: &str, b: &str) -> bool {
    let mut ca = a.chars();
    let mut cb = b.chars();
    loop {
        match (ca.next(), cb.next()) {
            (Some(x), Some(y)) if x.eq_ignore_ascii_case(&y) => continue,
            (None, None) => return true,
            _ => return false,
        }
    }
}

/// Conjunctive (AND) UIA selector matching: every supplied non-empty field
/// (`ref_id`, `automation_id`, `name`) must match the same UIA node.
/// Rejects matching when no non-empty selector field is provided.
pub fn matches_uia_selector(
    target_ref: Option<&str>,
    target_auto: Option<&str>,
    target_name: Option<&str>,
    node_ref: &str,
    node_auto: &str,
    node_name: &str,
) -> bool {
    let target_ref = target_ref.map(str::trim).filter(|s| !s.is_empty());
    let target_auto = target_auto.map(str::trim).filter(|s| !s.is_empty());
    let target_name = target_name.map(str::trim).filter(|s| !s.is_empty());

    if target_ref.is_none() && target_auto.is_none() && target_name.is_none() {
        return false;
    }

    if let Some(r) = target_ref {
        if !r.eq_ignore_ascii_case(node_ref) {
            return false;
        }
    }
    if let Some(a) = target_auto {
        if node_auto.is_empty() || !node_auto.eq_ignore_ascii_case(a) {
            return false;
        }
    }
    if let Some(n) = target_name {
        if node_name.is_empty() || !eq_codepoints_ascii_case_insensitive(node_name, n) {
            return false;
        }
    }
    true
}

/// Compares expected written text against raw UTF-16 UIA ValuePattern readback
/// without lossy BSTR decoding, failing closed on unpaired UTF-16 surrogates.
pub fn verify_value_readback_utf16(
    expected: &str,
    actual_utf16: &[u16],
) -> Result<(), ValueReadbackError> {
    if expected.encode_utf16().eq(actual_utf16.iter().copied()) {
        return Ok(());
    }
    match String::from_utf16(actual_utf16) {
        Ok(actual) => Err(ValueReadbackError::Mismatch {
            expected_code_points: expected.chars().count(),
            actual_code_points: actual.chars().count(),
        }),
        Err(_) => Err(ValueReadbackError::InvalidUtf16 {
            actual_utf16_units: actual_utf16.len(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_or_whitespace_only_selectors() {
        assert!(!matches_uia_selector(
            None, None, None, "@e1", "btnSave", "Save"
        ));
        assert!(!matches_uia_selector(
            Some("  "),
            Some(""),
            Some("\t"),
            "@e1",
            "btnSave",
            "Save"
        ));
    }

    #[test]
    fn single_field_selectors_preserve_ascii_case_and_unicode_semantics() {
        assert!(matches_uia_selector(
            Some("@E5"),
            None,
            None,
            "@e5",
            "btnSave",
            "Save"
        ));
        assert!(!matches_uia_selector(
            Some("@e6"),
            None,
            None,
            "@e5",
            "btnSave",
            "Save"
        ));

        assert!(matches_uia_selector(
            None,
            Some("BTNSAVE"),
            None,
            "@e5",
            "btnSave",
            "Save"
        ));
        assert!(!matches_uia_selector(
            None,
            Some("btnSave"),
            None,
            "@e5",
            "",
            "Save"
        ));

        assert!(matches_uia_selector(
            None,
            None,
            Some("save"),
            "@e5",
            "btnSave",
            "Save"
        ));
        assert!(matches_uia_selector(
            None,
            None,
            Some("保存文档"),
            "@e5",
            "btnSave",
            "保存文档"
        ));
        assert!(!matches_uia_selector(
            None,
            None,
            Some("保存文档"),
            "@e5",
            "btnSave",
            "保存"
        ));
        assert!(!matches_uia_selector(
            None,
            None,
            Some("café"),
            "@e5",
            "btnSave",
            "cafÉ"
        ));
    }

    #[test]
    fn conjunctive_and_rejects_stale_ref_with_mismatched_name() {
        // Stale @e5 shifted from "Save" to "Delete"
        assert!(!matches_uia_selector(
            Some("@e5"),
            None,
            Some("Save"),
            "@e5",
            "btnDelete",
            "Delete",
        ));
        // Another node named "Save" at @e2 must not match refId @e5
        assert!(!matches_uia_selector(
            Some("@e5"),
            None,
            Some("Save"),
            "@e2",
            "btnSave",
            "Save",
        ));
        // Matching both refId and name succeeds
        assert!(matches_uia_selector(
            Some("@e5"),
            None,
            Some("Save"),
            "@e5",
            "btnSave",
            "Save",
        ));
    }

    #[test]
    fn conjunctive_and_covers_all_multi_field_combinations() {
        assert!(matches_uia_selector(
            Some("@e3"),
            Some("EditorInput"),
            Some("正文输入框"),
            "@e3",
            "editorinput",
            "正文输入框",
        ));
        assert!(!matches_uia_selector(
            Some("@e3"),
            Some("EditorInput"),
            Some("正文输入框"),
            "@e3",
            "otherId",
            "正文输入框",
        ));
        assert!(!matches_uia_selector(
            None,
            Some("EditorInput"),
            Some("正文输入框"),
            "@e3",
            "EditorInput",
            "标题输入框",
        ));
        // Redacted password node (empty name) still matches ref-only so caller hits BLOCKED_PASSWORD_FIELD
        assert!(matches_uia_selector(
            Some("@e9"),
            None,
            None,
            "@e9",
            "pwdBox",
            ""
        ));
        // Redacted password node fails closed if name is also supplied
        assert!(!matches_uia_selector(
            Some("@e9"),
            None,
            Some("Password"),
            "@e9",
            "pwdBox",
            ""
        ));
    }

    fn to_utf16(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn value_readback_verifies_exact_unicode_and_reports_truncation() {
        assert_eq!(verify_value_readback_utf16("", &[]), Ok(()));
        assert_eq!(
            verify_value_readback_utf16("Hello Osmat", &to_utf16("Hello Osmat")),
            Ok(())
        );
        assert_eq!(
            verify_value_readback_utf16(
                "测试中文输入：你好世界 🚀 café",
                &to_utf16("测试中文输入：你好世界 🚀 café")
            ),
            Ok(())
        );

        let truncated =
            verify_value_readback_utf16("测试中文输入🚀", &to_utf16("测试中文")).unwrap_err();
        assert_eq!(
            truncated,
            ValueReadbackError::Mismatch {
                expected_code_points: 7,
                actual_code_points: 4,
            }
        );
        assert!(truncated
            .format_error()
            .starts_with("VALUE_READBACK_MISMATCH:"));
        assert!(truncated
            .format_error()
            .contains("expected 7 code points, got 4"));

        let substituted = verify_value_readback_utf16("你好", &to_utf16("世界")).unwrap_err();
        assert_eq!(
            substituted,
            ValueReadbackError::Mismatch {
                expected_code_points: 2,
                actual_code_points: 2,
            }
        );
        assert!(verify_value_readback_utf16("Save", &to_utf16("save")).is_err());
    }

    #[test]
    fn value_readback_accepts_legitimate_fffd_and_rejects_lone_surrogates() {
        // Legitimate U+FFFD written and read back intact must succeed
        assert_eq!(verify_value_readback_utf16("\u{FFFD}", &[0xFFFD]), Ok(()));
        assert_eq!(
            verify_value_readback_utf16("前\u{FFFD}后", &[0x524D, 0xFFFD, 0x540E]),
            Ok(())
        );

        // Unpaired high surrogate must fail closed even when expected text is U+FFFD
        let lone_high = verify_value_readback_utf16("\u{FFFD}", &[0xD83D]).unwrap_err();
        assert_eq!(
            lone_high,
            ValueReadbackError::InvalidUtf16 {
                actual_utf16_units: 1,
            }
        );
        let msg = lone_high.format_error();
        assert!(msg.starts_with("VALUE_READBACK_INVALID_UTF16:"));
        assert!(msg.contains("1 code units"));
        assert!(!msg.contains('\u{FFFD}'));

        // Unpaired low surrogate, embedded lone surrogate, truncated or swapped surrogate pair
        assert_eq!(
            verify_value_readback_utf16("\u{FFFD}", &[0xDC00]),
            Err(ValueReadbackError::InvalidUtf16 {
                actual_utf16_units: 1,
            })
        );
        assert_eq!(
            verify_value_readback_utf16("A\u{FFFD}B", &[0x0041, 0xD83D, 0x0042]),
            Err(ValueReadbackError::InvalidUtf16 {
                actual_utf16_units: 3,
            })
        );
        assert_eq!(
            verify_value_readback_utf16("🚀", &[0xD83D]),
            Err(ValueReadbackError::InvalidUtf16 {
                actual_utf16_units: 1,
            })
        );
        assert_eq!(
            verify_value_readback_utf16("🚀", &[0xDE80, 0xD83D]),
            Err(ValueReadbackError::InvalidUtf16 {
                actual_utf16_units: 2,
            })
        );
    }
}
