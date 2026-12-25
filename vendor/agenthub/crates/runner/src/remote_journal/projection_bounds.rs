use super::*;

pub(super) fn bound_utf8_string(mut text: String, max_bytes: usize) -> String {
    if text.len() > max_bytes {
        crate::collectors::truncate_utf8_bytes(&mut text, max_bytes);
    }
    text
}

pub(super) fn bound_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

pub(super) fn json_escaped_byte_len(text: &str) -> usize {
    let mut len = 2usize; // surrounding quotes
    for byte in text.bytes() {
        len += match byte {
            b'"' | b'\\' | b'\x08' | b'\x0c' | b'\n' | b'\r' | b'\t' => 2,
            0x00..=0x1f => 6, // \u00XX
            _ => 1,
        };
    }
    len
}

pub(super) fn bound_utf8_json_escaped(
    mut text: String,
    max_escaped_bytes: usize,
) -> (String, bool) {
    if json_escaped_byte_len(&text) <= max_escaped_bytes {
        return (text, false);
    }
    let budget = max_escaped_bytes.saturating_sub(2);
    let mut acc = 0usize;
    let mut cut = 0usize;
    for (idx, ch) in text.char_indices() {
        let ch_json_len = if ch.is_ascii() {
            match ch as u8 {
                b'"' | b'\\' | b'\x08' | b'\x0c' | b'\n' | b'\r' | b'\t' => 2,
                0x00..=0x1f => 6,
                _ => 1,
            }
        } else {
            ch.len_utf8()
        };
        if acc.saturating_add(ch_json_len) > budget {
            break;
        }
        acc += ch_json_len;
        cut = idx + ch.len_utf8();
    }
    text.truncate(cut);
    (text, true)
}

pub(super) fn bound_json_strings(
    value: &mut Value,
    max_per_string: usize,
    remaining_bytes: &mut usize,
) {
    match value {
        Value::String(text) => {
            let cap = max_per_string.min(*remaining_bytes);
            if json_escaped_byte_len(text) > cap {
                let (bounded, _) = bound_utf8_json_escaped(std::mem::take(text), cap);
                *text = bounded;
            }
            *remaining_bytes = remaining_bytes.saturating_sub(json_escaped_byte_len(text));
        }
        Value::Array(items) => {
            for item in items {
                bound_json_strings(item, max_per_string, remaining_bytes);
            }
        }
        Value::Object(map) => {
            // Never truncate schema-validated image objects in place (which would corrupt
            // `media_type`/`data` and trigger Gateway `unsafe_provider_event`); drop `images` instead.
            map.remove("images");
            for (key, val) in map.iter_mut() {
                if matches!(
                    key.as_str(),
                    "type" | "kind" | "role" | "status" | "media_type"
                ) {
                    continue;
                }
                bound_json_strings(val, max_per_string, remaining_bytes);
            }
        }
        _ => {}
    }
}
