//! Bounded, privacy-safe image extraction for conversation transcripts and live prompts.
//!
//! Extracts compact base64 raster image previews (`media_type`, `data`, harmless basename `name`)
//! from Antigravity, Claude Code, Codex, and AgentHub prompt attachments while enforcing:
//! - strict raster-only MIME & file-header magic-byte verification (no SVG/HTML/arbitrary files),
//! - strict RFC 4648 base64 validation,
//! - canonical directory confinement + symlink/UNC rejection on local reads, and
//! - UTF-16 bounded display names aligned with Gateway validation.

use std::{
    collections::HashMap,
    fs::{self, File},
    io::Read,
    path::{Component, Path, PathBuf},
    sync::{OnceLock, RwLock},
    time::UNIX_EPOCH,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageReader, Limits, codecs::jpeg::JpegEncoder};
use serde_json::{Value, json};

pub(crate) const LIVE_IMAGE_BUDGET: usize = 400 * 1024;
pub(crate) const MAX_IMAGE_RAW_BYTES: usize = 192 * 1024;
pub(crate) const MAX_IMAGE_B64_CHARS: usize = 262_144;
pub(crate) const HISTORY_IMAGE_BUDGET: usize = 448 * 1024;
const IMAGE_PREVIEW_CACHE_CAP: usize = 96;

#[derive(Clone)]
struct CachedPreview {
    len: u64,
    mtime_secs: u64,
    value: Option<Value>,
}

fn preview_cache() -> &'static RwLock<HashMap<String, CachedPreview>> {
    static CACHE: OnceLock<RwLock<HashMap<String, CachedPreview>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

pub(crate) fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let (chunks, rem) = bytes.as_chunks::<3>();
    for chunk in chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
    }
    match rem.len() {
        1 => {
            let n = (rem[0] as u32) << 16;
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Zero-allocation strict RFC 4648 base64 validator (no embedded whitespace, valid padding).
pub(crate) fn is_valid_strict_base64(input: &str) -> bool {
    let bytes = input.as_bytes();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return false;
    }
    let pad = if bytes.ends_with(b"==") {
        2
    } else if bytes.ends_with(b"=") {
        1
    } else {
        0
    };
    let data_len = bytes.len() - pad;
    if data_len == 0 {
        return false;
    }
    bytes[..data_len].iter().all(|&b| b64_val(b).is_some())
}

/// Decodes at most `max_bytes` from the front of a validated base64 string (O(1) allocation).
fn decode_base64_prefix(input: &str, max_bytes: usize) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    if bytes.len() < 4 || !bytes.len().is_multiple_of(4) {
        return None;
    }
    let quads = (max_bytes.div_ceil(3) * 4).min(bytes.len());
    let mut out = Vec::with_capacity(max_bytes.min(bytes.len()));
    for chunk in bytes[..quads].as_chunks::<4>().0 {
        let a = b64_val(chunk[0])?;
        let b = b64_val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] == b'=' {
            if chunk[3] != b'=' {
                return None;
            }
            break;
        }
        let c = b64_val(chunk[2])?;
        out.push((b << 4) | (c >> 2));
        if chunk[3] == b'=' {
            break;
        }
        let d = b64_val(chunk[3])?;
        out.push((c << 6) | d);
    }
    Some(out)
}

/// Verifies raster image magic bytes and returns the canonical MIME type.
pub(crate) fn sniff_image_magic_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 6 && &bytes[..2] == b"BM" {
        return Some("image/bmp");
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if brand == b"avif" || brand == b"avis" {
            return Some("image/avif");
        }
        if (brand == b"mif1" || brand == b"msf1") && bytes.len() >= 16 {
            for compat in bytes[12..bytes.len().min(36)].as_chunks::<4>().0 {
                if compat == b"avif" || compat == b"avis" {
                    return Some("image/avif");
                }
            }
        }
    }
    None
}

pub(crate) fn is_supported_image_mime(mime: &str) -> bool {
    let lower = mime.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "image/jpeg"
            | "image/jpg"
            | "image/png"
            | "image/webp"
            | "image/gif"
            | "image/bmp"
            | "image/avif"
    )
}

/// Bounds image display names to `<= 128` UTF-16 code units (matching Gateway JS `.length`).
pub(crate) fn safe_image_name(raw: &str) -> Option<String> {
    let base = raw.trim().rsplit(['/', '\\']).next().unwrap_or("").trim();
    if base.is_empty() {
        return None;
    }
    let mut clean = String::new();
    let mut utf16_len = 0usize;
    for ch in base.chars().filter(|c| !c.is_control()) {
        let step = ch.len_utf16();
        if utf16_len + step > 128 {
            break;
        }
        clean.push(ch);
        utf16_len += step;
    }
    (!clean.is_empty()).then_some(clean)
}

/// Returns `true` only when `map` is a strict validated image object (`{media_type, data, name?}`)
/// with a supported raster MIME, valid RFC 4648 base64 string `data`, and real image magic bytes.
pub(crate) fn is_verified_image_object(map: &serde_json::Map<String, Value>) -> bool {
    if map.len() < 2 || map.len() > 3 {
        return false;
    }
    if !map
        .keys()
        .all(|k| matches!(k.as_str(), "media_type" | "data" | "name"))
    {
        return false;
    }
    let Some(mime) = map.get("media_type").and_then(Value::as_str) else {
        return false;
    };
    if !is_supported_image_mime(mime) {
        return false;
    }
    if let Some(name) = map.get("name")
        && !name.is_string()
    {
        return false;
    }
    let Some(data) = map.get("data").and_then(Value::as_str) else {
        return false;
    };
    if data.is_empty() || data.len() > MAX_IMAGE_B64_CHARS || !is_valid_strict_base64(data) {
        return false;
    }
    decode_base64_prefix(data, 36)
        .and_then(|head| sniff_image_magic_mime(&head))
        .is_some()
}

pub(crate) fn build_image_entry(media_type: &str, data: &str, name: Option<&str>) -> Option<Value> {
    if !is_supported_image_mime(media_type) {
        return None;
    }
    // O(1) length guard before scanning so multi-megabyte inline images in Claude/Codex
    // transcripts are rejected immediately without allocating or iterating every byte.
    let trimmed = data.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_IMAGE_B64_CHARS + 8192 {
        return None;
    }
    let clean_b64 = if trimmed.bytes().any(|b| b.is_ascii_whitespace()) {
        let filtered: String = trimmed
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect();
        if filtered.is_empty() || filtered.len() > MAX_IMAGE_B64_CHARS {
            return None;
        }
        filtered
    } else {
        if trimmed.len() > MAX_IMAGE_B64_CHARS {
            return None;
        }
        trimmed.to_owned()
    };
    if !is_valid_strict_base64(&clean_b64) {
        return None;
    }
    let prefix = decode_base64_prefix(&clean_b64, 36)?;
    let verified_mime = sniff_image_magic_mime(&prefix)?;
    let mut obj = serde_json::Map::new();
    obj.insert("media_type".into(), json!(verified_mime));
    obj.insert("data".into(), json!(clean_b64));
    if let Some(n) = name.and_then(safe_image_name) {
        obj.insert("name".into(), json!(n));
    }
    Some(Value::Object(obj))
}

pub(crate) fn inline_image_limit(blocks: &[Value]) -> usize {
    let count = blocks
        .iter()
        .filter(|block| {
            matches!(
                block["type"].as_str(),
                Some("input_image" | "image_url" | "image" | "local_image" | "localImage")
            )
        })
        .count();
    preview_limit(HISTORY_IMAGE_BUDGET, count)
}

pub(crate) fn preview_limit(budget: usize, count: usize) -> usize {
    (budget / count.max(1))
        .saturating_sub(192)
        .clamp(1024, MAX_IMAGE_B64_CHARS)
}

pub(crate) fn fit_preview(image: Value, remaining: &mut usize) -> Option<Value> {
    let cost = image["data"].as_str()?.len()
        + image["media_type"].as_str()?.len()
        + image.get("name").map_or(0, |name| name.to_string().len())
        + 48;
    *remaining = remaining.checked_sub(cost)?;
    Some(image)
}

fn parse_image_data_uri(uri: &str, name: Option<&str>, limit: usize) -> Option<Value> {
    let rest = uri.trim().strip_prefix("data:")?;
    let (meta, payload) = rest.split_once(',')?;
    let mime = meta.split(';').next()?.trim();
    if !meta.to_ascii_lowercase().contains(";base64") {
        return None;
    }
    build_preview(mime, payload, name, limit)
}

pub(crate) fn build_preview(
    mime: &str,
    payload: &str,
    name: Option<&str>,
    limit: usize,
) -> Option<Value> {
    if !is_supported_image_mime(mime) {
        return None;
    }
    if payload.len() <= limit {
        return build_image_entry(mime, payload, name);
    }
    if payload.len() > 16 * 1024 * 1024 {
        return None;
    }
    let bytes = STANDARD.decode(payload).ok()?;
    let mut reader = ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(96 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?;
    let mut edge = image.width().max(image.height()).min(1440);
    loop {
        let preview = image.thumbnail(edge, edge).into_rgb8();
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 82)
            .encode_image(&preview)
            .ok()?;
        if jpeg.len().div_ceil(3) * 4 <= limit {
            return build_image_entry("image/jpeg", &STANDARD.encode(jpeg), name);
        }
        if edge <= 48 {
            return None;
        }
        edge = edge * 3 / 4;
    }
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            let decoded = ((hi << 4) | lo) as u8;
            if decoded == 0 {
                return None;
            }
            out.push(decoded);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn decode_local_image_path(raw_path: &str) -> Option<PathBuf> {
    let trimmed = raw_path
        .trim()
        .trim_matches(|c| matches!(c, '"' | '\'' | '`'));
    if trimmed.is_empty() || trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
        return None;
    }
    let resolved = if let Some(rest) = trimmed
        .strip_prefix("file://")
        .or_else(|| trimmed.strip_prefix("FILE://"))
    {
        let after_host = if let Some(stripped) = rest.strip_prefix("localhost/") {
            format!("/{stripped}")
        } else if rest.starts_with('/') {
            rest.to_owned()
        } else {
            // Reject remote host file://server/share/... (UNC/SMB SSRF)
            return None;
        };
        let decoded = percent_decode_utf8(&after_host)?;
        // On Windows `file:///C:/foo` -> strip leading `/` only before drive letter.
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            decoded[1..].to_owned()
        } else {
            decoded
        }
    } else {
        trimmed.to_owned()
    };
    if resolved.starts_with("\\\\") || resolved.starts_with("//") {
        return None;
    }
    let path = PathBuf::from(&resolved);
    if !path.is_absolute() {
        return None;
    }
    for comp in path.components() {
        match comp {
            Component::ParentDir => return None,
            Component::Prefix(p) => {
                use std::path::Prefix;
                if matches!(
                    p.kind(),
                    Prefix::UNC(_, _) | Prefix::VerbatimUNC(_, _) | Prefix::DeviceNS(_)
                ) {
                    return None;
                }
            }
            _ => {}
        }
    }
    Some(path)
}

fn allowed_local_image_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(home) = crate::collectors::home_dir() {
        for rel in [
            [".gemini", "antigravity", "brain"].as_slice(),
            [".agenthub", "tmp", "attachments"].as_slice(),
            [".claude"].as_slice(),
            [".codex"].as_slice(),
        ] {
            let mut p = home.clone();
            for seg in rel {
                p.push(seg);
            }
            if let Ok(canon) = dunce::canonicalize(&p) {
                roots.push(canon);
            }
        }
    }
    roots
}

fn is_under_allowed_roots(canon: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| {
        if !canon.starts_with(root) {
            return false;
        }
        // Within `.gemini/antigravity/brain`, strictly confine reads to `.user_uploaded` or `browser_sandbox`.
        if root.file_name().and_then(|n| n.to_str()) == Some("brain")
            && root
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                == Some("antigravity")
        {
            return canon
                .strip_prefix(root)
                .ok()
                .and_then(|rel| rel.components().nth(1))
                .and_then(|c| c.as_os_str().to_str())
                .is_some_and(|dir| dir == ".user_uploaded");
        }
        true
    })
}

pub(crate) fn read_local_image_preview_in_roots(
    raw_path: &str,
    name_hint: Option<&str>,
    allowed_roots: &[PathBuf],
) -> Option<Value> {
    let path = decode_local_image_path(raw_path)?;
    // Reject symlinks before canonicalize/open to block symlink-to-secret exfiltration.
    let sym_meta = fs::symlink_metadata(&path).ok()?;
    if sym_meta.file_type().is_symlink() || !sym_meta.is_file() {
        return None;
    }
    if sym_meta.len() == 0 || sym_meta.len() as usize > MAX_IMAGE_RAW_BYTES {
        return None;
    }
    let canon = dunce::canonicalize(&path).ok()?;
    if !is_under_allowed_roots(&canon, allowed_roots) {
        return None;
    }
    let mtime_secs = sym_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let cache_key = canon.to_string_lossy().into_owned();
    if let Ok(guard) = preview_cache().read()
        && let Some(hit) = guard.get(&cache_key)
        && hit.len == sym_meta.len()
        && hit.mtime_secs == mtime_secs
    {
        return hit.value.clone();
    }
    let file = File::open(&canon).ok()?;
    let mut bytes = Vec::with_capacity((sym_meta.len() as usize).min(MAX_IMAGE_RAW_BYTES));
    file.take(MAX_IMAGE_RAW_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_RAW_BYTES {
        return None;
    }
    let mime = sniff_image_magic_mime(&bytes)?;
    let b64 = encode_base64(&bytes);
    let display_name = name_hint.or_else(|| canon.file_name().and_then(|n| n.to_str()));
    let built = build_image_entry(mime, &b64, display_name);
    if let Ok(mut guard) = preview_cache().write() {
        if guard.len() >= IMAGE_PREVIEW_CACHE_CAP {
            guard.clear();
        }
        guard.insert(
            cache_key,
            CachedPreview {
                len: sym_meta.len(),
                mtime_secs,
                value: built.clone(),
            },
        );
    }
    built
}

pub(crate) fn read_local_image_preview(raw_path: &str, name_hint: Option<&str>) -> Option<Value> {
    let roots = allowed_local_image_roots();
    if roots.is_empty() {
        return None;
    }
    read_local_image_preview_in_roots(raw_path, name_hint, &roots)
}

/// Extracts bounded image previews from Antigravity `USER_INPUT` records, supporting
/// both live daemon `userInput.media[]` (with built-in JPEG `thumbnail`) and on-disk
/// `transcript.jsonl` `<ADDITIONAL_METADATA>` uploaded image paths.
pub(crate) fn extract_antigravity_user_images(raw_text: &str, record: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let mut remaining = HISTORY_IMAGE_BUDGET;
    let media_arr = record
        .pointer("/userInput/media")
        .or_else(|| record.get("media"))
        .and_then(Value::as_array);
    if let Some(entries) = media_arr {
        for entry in entries {
            if remaining < 48 {
                break;
            }
            let mime = entry
                .get("mimeType")
                .or_else(|| entry.get("mime_type"))
                .and_then(Value::as_str)
                .unwrap_or("image/jpeg");
            if !is_supported_image_mime(mime) {
                continue;
            }
            let name = entry
                .get("description")
                .or_else(|| entry.get("name"))
                .and_then(Value::as_str);
            let uri = entry.get("uri").and_then(Value::as_str).unwrap_or("");
            let inline_data = entry
                .get("inlineData")
                .or_else(|| entry.get("data"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let thumb = entry.get("thumbnail").and_then(Value::as_str).unwrap_or("");
            let preview = (!uri.trim().is_empty())
                .then(|| read_local_image_preview(uri, name))
                .flatten()
                .or_else(|| build_image_entry(mime, inline_data, name))
                .or_else(|| build_image_entry("image/jpeg", thumb, name));
            if let Some(img) = preview.and_then(|image| fit_preview(image, &mut remaining)) {
                out.push(img);
            }
        }
    }
    if !out.is_empty() {
        return out;
    }

    // Parse `<ADDITIONAL_METADATA>` ONLY after `</USER_REQUEST>` (or at the strict tail)
    // so untrusted prompt text inside `<USER_REQUEST>` cannot spoof upload metadata.
    let search_slice = if let Some(req_end) = raw_text.rfind("</USER_REQUEST>") {
        &raw_text[req_end + "</USER_REQUEST>".len()..]
    } else if raw_text.trim_end().ends_with("</ADDITIONAL_METADATA>") {
        raw_text
    } else {
        return out;
    };
    let Some(start) = search_slice.rfind("<ADDITIONAL_METADATA>") else {
        return out;
    };
    let meta_slice = &search_slice[start..];
    let meta_body = meta_slice
        .find("</ADDITIONAL_METADATA>")
        .map(|end| &meta_slice[..end])
        .unwrap_or(meta_slice);
    let mut in_upload_section = false;
    for line in meta_body.lines() {
        let trimmed = line.trim();
        if trimmed.contains("uploaded") && trimmed.contains("image") {
            in_upload_section = true;
            continue;
        }
        if !in_upload_section {
            continue;
        }
        let Some(candidate) = trimmed.strip_prefix("- ") else {
            if !trimmed.is_empty() {
                in_upload_section = false;
            }
            continue;
        };
        if remaining < 48 {
            break;
        }
        if let Some(img) = read_local_image_preview(candidate, None)
            .and_then(|image| fit_preview(image, &mut remaining))
        {
            out.push(img);
        }
    }
    out
}

/// Extracts a bounded image preview from a single Claude Code / Codex content block.
pub(crate) fn extract_single_content_block_image(block: &Value, limit: usize) -> Option<Value> {
    let btype = block
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match btype {
        "image" => {
            let source = block.get("source").unwrap_or(block);
            let mime = source
                .get("media_type")
                .or_else(|| source.get("mimeType"))
                .or_else(|| source.get("mime_type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let data = source.get("data").and_then(Value::as_str).unwrap_or("");
            let name = block.get("name").and_then(Value::as_str);
            build_preview(mime, data, name, limit)
        }
        "input_image" | "image_url" => {
            let raw_url = block
                .get("image_url")
                .and_then(|v| v.as_str().or_else(|| v.get("url").and_then(Value::as_str)))
                .or_else(|| block.get("url").and_then(Value::as_str))
                .unwrap_or("");
            if raw_url.starts_with("data:") {
                parse_image_data_uri(raw_url, block.get("name").and_then(Value::as_str), limit)
            } else {
                None
            }
        }
        "localImage" | "local_image" => block
            .get("path")
            .and_then(Value::as_str)
            .and_then(|p| read_local_image_preview(p, None)),
        _ => None,
    }
}

/// Bounds a message `images` array to safe wire limits before emitting into the journal.
pub(crate) fn sanitize_wire_images(raw: Option<&Value>, budget_bytes: &mut usize) -> Vec<Value> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut kept = Vec::new();
    for entry in arr {
        if *budget_bytes < 48 {
            break;
        }
        let Some(mime) = entry.get("media_type").and_then(Value::as_str) else {
            continue;
        };
        let Some(data) = entry.get("data").and_then(Value::as_str) else {
            continue;
        };
        let name = entry.get("name").and_then(Value::as_str);
        if let Some(clean) =
            build_image_entry(mime, data, name).and_then(|image| fit_preview(image, budget_bytes))
        {
            kept.push(clean);
        }
    }
    kept
}
