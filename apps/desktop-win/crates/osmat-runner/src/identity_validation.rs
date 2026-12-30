// Author: Tanner
// Osmat Native Runner Core — Full Ed25519 Device Identity Contract Validation
// Upstream contract reference: vendor/agenthub/crates/runner/src/device.rs

use chrono::DateTime;
use ed25519_dalek::SigningKey;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const IDENTITY_VERSION: u64 = 1;

fn is_hex_32_bytes(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn device_id_for_public_key(public_key: &[u8; 32]) -> String {
    let digest = Sha256::digest(public_key);
    format!("dev_{}", hex::encode(&digest[..16]))
}

/// Validates a parsed `identity.json` object against the upstream `DeviceIdentity::load` contract:
/// - `version == 1`
/// - non-empty `device_id`
/// - 64-char hex `public_key` and `private_key` (32 bytes each)
/// - Ed25519 public key derived from `private_key` equals `public_key` (zeroizing private key bytes)
/// - `device_id == "dev_" + sha256(public_key)[0..32]`
/// - valid RFC 3339 `created_at`
///
/// Never logs raw private keys or identity contents.
pub(crate) fn is_valid_runner_identity_obj(
    obj: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    if obj.get("version").and_then(|v| v.as_u64()) != Some(IDENTITY_VERSION) {
        return false;
    }
    let Some(device_id) = obj.get("device_id").and_then(|v| v.as_str()) else {
        return false;
    };
    if device_id.is_empty() {
        return false;
    }
    let Some(public_key_hex) = obj.get("public_key").and_then(|v| v.as_str()) else {
        return false;
    };
    if !is_hex_32_bytes(public_key_hex) {
        return false;
    }
    let Some(private_key_hex) = obj.get("private_key").and_then(|v| v.as_str()) else {
        return false;
    };
    if !is_hex_32_bytes(private_key_hex) {
        return false;
    }
    let Some(created_at) = obj.get("created_at").and_then(|v| v.as_str()) else {
        return false;
    };
    if DateTime::parse_from_rfc3339(created_at).is_err() {
        return false;
    }

    let mut expected_public_key = [0u8; 32];
    if hex::decode_to_slice(public_key_hex, &mut expected_public_key).is_err() {
        return false;
    }
    let mut private_key_bytes = Zeroizing::new([0u8; 32]);
    if hex::decode_to_slice(private_key_hex, private_key_bytes.as_mut()).is_err() {
        return false;
    }

    let signing_key = SigningKey::from_bytes(&private_key_bytes);
    drop(private_key_bytes);
    let actual_public_key = signing_key.verifying_key().to_bytes();
    if actual_public_key != expected_public_key {
        return false;
    }
    device_id == device_id_for_public_key(&actual_public_key)
}

#[cfg(test)]
pub(crate) fn make_test_runner_identity_json(seed: [u8; 32]) -> (String, String) {
    let signing_key = SigningKey::from_bytes(&seed);
    let public_key = signing_key.verifying_key().to_bytes();
    let device_id = device_id_for_public_key(&public_key);
    let json = serde_json::json!({
        "version": 1,
        "device_id": device_id,
        "public_key": hex::encode(public_key),
        "private_key": hex::encode(seed),
        "created_at": "2026-01-15T12:00:00Z"
    })
    .to_string();
    (device_id, json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_obj(raw: &str) -> serde_json::Map<String, serde_json::Value> {
        serde_json::from_str::<serde_json::Value>(raw)
            .expect("valid json")
            .as_object()
            .expect("json object")
            .clone()
    }

    #[test]
    fn accepts_valid_ed25519_identity_and_uppercase_hex() {
        let (_, json) = make_test_runner_identity_json([0x11; 32]);
        let mut obj = parse_obj(&json);
        assert!(is_valid_runner_identity_obj(&obj));

        // Uppercase hex keys and offset RFC 3339 timestamps are also valid
        let upper_pub = obj["public_key"].as_str().unwrap().to_ascii_uppercase();
        let upper_priv = obj["private_key"].as_str().unwrap().to_ascii_uppercase();
        obj.insert("public_key".into(), serde_json::Value::String(upper_pub));
        obj.insert("private_key".into(), serde_json::Value::String(upper_priv));
        obj.insert(
            "created_at".into(),
            serde_json::Value::String("2026-01-15T20:00:00+08:00".into()),
        );
        assert!(is_valid_runner_identity_obj(&obj));
    }

    #[test]
    fn rejects_invalid_version_hex_keypair_device_id_and_created_at() {
        let (_, json) = make_test_runner_identity_json([0x22; 32]);
        let (_, other_json) = make_test_runner_identity_json([0x33; 32]);
        let other_obj = parse_obj(&other_json);

        // Wrong version
        let mut wrong_version = parse_obj(&json);
        wrong_version.insert("version".into(), serde_json::json!(2));
        assert!(!is_valid_runner_identity_obj(&wrong_version));

        // Malformed hex (short & non-hex)
        let mut short_pub = parse_obj(&json);
        short_pub.insert("public_key".into(), serde_json::json!("abcd"));
        assert!(!is_valid_runner_identity_obj(&short_pub));

        let mut bad_priv = parse_obj(&json);
        bad_priv.insert("private_key".into(), serde_json::json!("z".repeat(64)));
        assert!(!is_valid_runner_identity_obj(&bad_priv));

        // Mismatched Ed25519 keypair (public_key from another key)
        let mut mismatched_pair = parse_obj(&json);
        mismatched_pair.insert("public_key".into(), other_obj["public_key"].clone());
        assert!(!is_valid_runner_identity_obj(&mismatched_pair));

        // Mismatched device_id
        let mut wrong_id = parse_obj(&json);
        wrong_id.insert(
            "device_id".into(),
            serde_json::json!("dev_00000000000000000000000000000000"),
        );
        assert!(!is_valid_runner_identity_obj(&wrong_id));

        // Invalid RFC 3339 created_at
        let mut bad_ts = parse_obj(&json);
        bad_ts.insert("created_at".into(), serde_json::json!("not-a-timestamp"));
        assert!(!is_valid_runner_identity_obj(&bad_ts));

        // Partial object with only device_id (legacy weak-validator bypass)
        let partial = parse_obj(r#"{"device_id":"dev-partial-only"}"#);
        assert!(!is_valid_runner_identity_obj(&partial));
    }
}
