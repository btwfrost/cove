//! Media upload and read routes, ported from Node.
//!
//! With the four `R2_*` variables set, bytes go to a private R2 bucket and the
//! row stores the object key in `url`. Without them, bytes stay in PostgreSQL.

use crate::account::read_token;
use crate::auth::{auth_account, error, take_rate_limit, truncate_utf16};
use crate::middleware::{decode_body, DecodeError};
use crate::preferences::is_uuid;
use crate::r2;
use crate::util::js_trim;
use crate::{now_ms, AppState};
use axum::body::{to_bytes, Body};
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use sqlx::{PgPool, Row};
use uuid::Uuid;

const MAX_IMAGE: usize = 10 * 1024 * 1024;
const MAX_VIDEO: usize = 8 * 1024 * 1024;
const MAX_EMOJI: usize = 512 * 1024;
const MAX_STICKER: usize = 1024 * 1024;
const MAX_SOUND: usize = 1024 * 1024;
const MAX_SOUND_SECONDS: f64 = 10.0;
const SOUND_SECONDS_TOLERANCE: f64 = 0.05;
const MEDIA_KINDS: [&str; 13] = [
    "avatar",
    "banner",
    "icon",
    "server-banner",
    "background",
    "message",
    "video",
    "file",
    "bot-avatar",
    "bot-banner",
    "emoji",
    "sticker",
    "sound",
];

fn is_chat_media(kind: &str) -> bool {
    matches!(kind, "message" | "video" | "file")
}

fn plan_upload_bytes(plan: &str) -> usize {
    match plan {
        "plus" => 20 * 1024 * 1024,
        "pro" => 30 * 1024 * 1024,
        _ => 10 * 1024 * 1024,
    }
}

fn media_cap(kind: &str, plan: &str) -> (usize, String) {
    let chat_limit = if is_chat_media(kind) {
        plan_upload_bytes(plan)
    } else {
        MAX_IMAGE
    };
    let limit_mb = (chat_limit as f64 / (1024.0 * 1024.0)).round() as usize;
    match kind {
        "emoji" => (MAX_EMOJI, "Keep an emoji under 512 KB.".to_string()),
        "sticker" => (MAX_STICKER, "Keep a sticker under 1 MB.".to_string()),
        "sound" => (MAX_SOUND, "Keep a sound under 1 MB.".to_string()),
        "video" => (
            MAX_VIDEO.min(chat_limit),
            format!(
                "That video is too large. Keep it under {} MB.",
                8usize.min(limit_mb)
            ),
        ),
        "file" => (
            chat_limit,
            format!("That file is too large. Keep it under {limit_mb} MB."),
        ),
        _ => (
            chat_limit,
            format!("That image is too large. Keep it under {limit_mb} MB."),
        ),
    }
}

#[derive(Clone)]
enum QueryPiece {
    Text(String),
    Object,
}

impl QueryPiece {
    fn stringify(&self) -> String {
        match self {
            QueryPiece::Text(value) => value.clone(),
            QueryPiece::Object => "[object Object]".to_string(),
        }
    }
}

pub(crate) fn query_value(query: &str, name: &str) -> Option<String> {
    let mut pieces: Vec<QueryPiece> = Vec::new();
    let mut indexed: Vec<(usize, QueryPiece)> = Vec::new();
    let mut root_object = false;
    let mut saw = false;
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        if key == name {
            saw = true;
            pieces.push(QueryPiece::Text(value.into_owned()));
            continue;
        }
        let Some(rest) = key.strip_prefix(name) else {
            continue;
        };
        if !rest.starts_with('[') {
            continue;
        }
        let mut segments: Vec<&str> = Vec::new();
        let mut pos = 0usize;
        let mut valid = true;
        while pos < rest.len() {
            if rest.as_bytes()[pos] != b'[' {
                valid = false;
                break;
            }
            let Some(end_rel) = rest[pos + 1..].find(']') else {
                valid = false;
                break;
            };
            let end = pos + 1 + end_rel;
            let segment = &rest[pos + 1..end];
            if segment.contains('[') {
                valid = false;
                break;
            }
            segments.push(segment);
            pos = end + 1;
        }
        if !valid || segments.is_empty() {
            continue;
        }
        saw = true;
        let first = segments[0];
        if first.is_empty() {
            pieces.push(QueryPiece::Text(value.into_owned()));
            continue;
        }
        let numeric = first.bytes().all(|byte| byte.is_ascii_digit());
        let index = if numeric {
            first.parse::<usize>().ok().filter(|index| *index < 20)
        } else {
            None
        };
        if segments.len() == 1 && index.is_some() {
            indexed.push((
                index.unwrap_or_default(),
                QueryPiece::Text(value.into_owned()),
            ));
            continue;
        }
        let piece = QueryPiece::Object;
        if let Some(index) = index {
            if segments.len() > 1 {
                indexed.push((index, piece));
                continue;
            }
        }
        root_object = true;
        pieces.push(piece);
    }
    if !saw {
        return None;
    }
    let has_text = pieces
        .iter()
        .any(|piece| matches!(piece, QueryPiece::Text(_)));
    if root_object && !has_text {
        return Some("[object Object]".to_string());
    }
    if !indexed.is_empty() {
        indexed.sort_by_key(|(index, _)| *index);
        pieces.extend(indexed.into_iter().map(|(_, piece)| piece));
    }
    if pieces.is_empty() {
        return Some("[object Object]".to_string());
    }
    Some(
        pieces
            .iter()
            .map(QueryPiece::stringify)
            .collect::<Vec<_>>()
            .join(","),
    )
}

fn u16_le(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]])
}

fn u32_le(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn u32_be(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn u64_be(bytes: &[u8], at: usize) -> u64 {
    u64::from_be_bytes([
        bytes[at],
        bytes[at + 1],
        bytes[at + 2],
        bytes[at + 3],
        bytes[at + 4],
        bytes[at + 5],
        bytes[at + 6],
        bytes[at + 7],
    ])
}

fn u24_be(bytes: &[u8], at: usize) -> usize {
    ((bytes[at] as usize) << 16) | ((bytes[at + 1] as usize) << 8) | bytes[at + 2] as usize
}

fn i64_le(bytes: &[u8], at: usize) -> i64 {
    i64::from_le_bytes([
        bytes[at],
        bytes[at + 1],
        bytes[at + 2],
        bytes[at + 3],
        bytes[at + 4],
        bytes[at + 5],
        bytes[at + 6],
        bytes[at + 7],
    ])
}

pub(crate) fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() > 8
        && bytes[0] == 0x89
        && bytes[1] == 0x50
        && bytes[2] == 0x4e
        && bytes[3] == 0x47
    {
        return Some("image/png");
    }
    if bytes.len() > 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF89a" || &bytes[..6] == b"GIF87a") {
        return Some("image/gif");
    }
    if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

pub(crate) fn video_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() > 12 && &bytes[4..8] == b"ftyp" {
        return Some("video/mp4");
    }
    if bytes.len() > 4
        && bytes[0] == 0x1a
        && bytes[1] == 0x45
        && bytes[2] == 0xdf
        && bytes[3] == 0xa3
    {
        return Some("video/webm");
    }
    None
}

pub(crate) fn audio_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() > 3 && &bytes[..3] == b"ID3" {
        return Some("audio/mpeg");
    }
    if bytes.len() > 2 && bytes[0] == 0xff && (bytes[1] & 0xe0) == 0xe0 {
        return Some("audio/mpeg");
    }
    if bytes.len() > 4 && &bytes[..4] == b"OggS" {
        return Some("audio/ogg");
    }
    if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return Some("audio/wav");
    }
    if bytes.len() > 12 && &bytes[4..8] == b"ftyp" {
        return Some("audio/mp4");
    }
    if bytes.len() > 4
        && bytes[0] == 0x1a
        && bytes[1] == 0x45
        && bytes[2] == 0xdf
        && bytes[3] == 0xa3
    {
        return Some("audio/webm");
    }
    if bytes.len() > 4 && &bytes[..4] == b"fLaC" {
        return Some("audio/flac");
    }
    None
}

pub(crate) fn image_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 10 {
        return None;
    }
    if bytes.len() >= 24
        && bytes[0] == 0x89
        && bytes[1] == 0x50
        && bytes[2] == 0x4e
        && bytes[3] == 0x47
    {
        return Some((u32_be(bytes, 16), u32_be(bytes, 20)));
    }
    let head = &bytes[..6];
    if head == b"GIF89a" || head == b"GIF87a" {
        return Some((u16_le(bytes, 6) as u32, u16_le(bytes, 8) as u32));
    }
    if bytes[0] == 0xff && bytes[1] == 0xd8 {
        let mut offset = 2usize;
        while offset + 9 < bytes.len() {
            if bytes[offset] != 0xff {
                offset += 1;
                continue;
            }
            let mut marker = bytes[offset + 1];
            while marker == 0xff && offset + 2 < bytes.len() {
                offset += 1;
                marker = bytes[offset + 1];
            }
            offset += 2;
            if marker == 0xd8 || marker == 0xd9 || (0xd0..=0xd7).contains(&marker) {
                continue;
            }
            if offset + 2 > bytes.len() {
                return None;
            }
            let length = u16::from_be_bytes([bytes[offset], bytes[offset + 1]]) as usize;
            if length < 2 {
                return None;
            }
            let is_start = matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf);
            if is_start {
                if offset + 7 > bytes.len() {
                    return None;
                }
                let height = u16::from_be_bytes([bytes[offset + 3], bytes[offset + 4]]) as u32;
                let width = u16::from_be_bytes([bytes[offset + 5], bytes[offset + 6]]) as u32;
                return Some((width, height));
            }
            offset = offset.saturating_add(length);
        }
        return None;
    }
    if bytes.len() >= 30 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        let kind = &bytes[12..16];
        if kind == b"VP8 " {
            return Some((
                (u16_le(bytes, 26) & 0x3fff) as u32,
                (u16_le(bytes, 28) & 0x3fff) as u32,
            ));
        }
        if kind == b"VP8L" {
            let bits = u32_le(bytes, 21);
            return Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1));
        }
        if kind == b"VP8X" {
            let width = 1 + (bytes[24] as u32 | (bytes[25] as u32) << 8 | (bytes[26] as u32) << 16);
            let height =
                1 + (bytes[27] as u32 | (bytes[28] as u32) << 8 | (bytes[29] as u32) << 16);
            return Some((width, height));
        }
        return None;
    }
    None
}

pub(crate) fn audio_seconds(bytes: &[u8]) -> Option<f64> {
    if bytes.len() < 4 {
        return None;
    }
    let seconds = if &bytes[..4] == b"fLaC" {
        flac_seconds(bytes)
    } else if &bytes[..4] == b"OggS" {
        ogg_seconds(bytes)
    } else if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        wav_seconds(bytes)
    } else if bytes.len() > 8 && &bytes[4..8] == b"ftyp" {
        mp4_seconds(bytes)
    } else if bytes[0] == 0x1a && bytes[1] == 0x45 && bytes[2] == 0xdf && bytes[3] == 0xa3 {
        webm_seconds(bytes)
    } else {
        mp3_seconds(bytes)
    };
    seconds.filter(|value| value.is_finite() && *value >= 0.0)
}

pub(crate) fn sound_within_limit(seconds: f64) -> bool {
    seconds <= MAX_SOUND_SECONDS + SOUND_SECONDS_TOLERANCE
}

/* -------------------------------------------------------------------- wav */

fn wav_seconds(bytes: &[u8]) -> Option<f64> {
    let mut offset = 12usize;
    let mut byte_rate = 0u32;
    let mut data_bytes: Option<u32> = None;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32_le(bytes, offset + 4);
        let body = offset + 8;
        if id == b"fmt " {
            if body + 16 > bytes.len() {
                return None;
            }
            let channels = u16_le(bytes, body + 2);
            let sample_rate = u32_le(bytes, body + 4);
            byte_rate = u32_le(bytes, body + 8);
            let block_align = u16_le(bytes, body + 12);
            if channels == 0
                || sample_rate == 0
                || block_align == 0
                || byte_rate as u64 != sample_rate as u64 * block_align as u64
            {
                return None;
            }
        } else if id == b"data" {
            let available = bytes.len().saturating_sub(body) as u32;
            let size = if size == 0 || size == u32::MAX {
                available
            } else {
                size.min(available)
            };
            data_bytes = Some(size);
            break;
        }
        if size == 0 {
            break;
        }
        offset = body
            .saturating_add(size as usize)
            .saturating_add((size & 1) as usize);
    }
    let data_bytes = data_bytes?;
    if byte_rate == 0 || data_bytes == 0 {
        return None;
    }
    Some(data_bytes as f64 / byte_rate as f64)
}

/* ------------------------------------------------------------------- flac */

fn flac_seconds(bytes: &[u8]) -> Option<f64> {
    let mut offset = 4usize;
    for _ in 0..16 {
        if offset + 4 > bytes.len() {
            break;
        }
        let header = bytes[offset];
        let last = header & 0x80 != 0;
        let kind = header & 0x7f;
        let size = u24_be(bytes, offset + 1);
        let body = offset + 4;
        if kind == 0 {
            if size < 34 || body + 18 > bytes.len() {
                return None;
            }
            let rate = ((bytes[body + 10] as u32) << 12)
                | ((bytes[body + 11] as u32) << 4)
                | (bytes[body + 12] as u32 >> 4);
            let total = ((bytes[body + 13] & 0x0f) as u64) * 0x1_0000_0000
                + u32_be(bytes, body + 14) as u64;
            if rate == 0 || total == 0 {
                return None;
            }
            return Some(total as f64 / rate as f64);
        }
        if size == 0 {
            return None;
        }
        offset = body.saturating_add(size);
        if last {
            break;
        }
    }
    None
}

/* -------------------------------------------------------------------- ogg */

struct OggPage {
    header_type: u8,
    granule: i64,
    payload: usize,
    length: usize,
    end: usize,
}

fn ogg_page(bytes: &[u8], offset: usize) -> Option<OggPage> {
    if offset + 27 > bytes.len() {
        return None;
    }
    if &bytes[offset..offset + 4] != b"OggS" {
        return None;
    }
    if bytes[offset + 4] != 0 {
        return None;
    }
    let segments = bytes[offset + 26] as usize;
    let table = offset + 27;
    if table + segments > bytes.len() {
        return None;
    }
    let mut length = 0usize;
    for index in 0..segments {
        length += bytes[table + index] as usize;
    }
    let payload = table + segments;
    if payload + length > bytes.len() {
        return None;
    }
    Some(OggPage {
        header_type: bytes[offset + 5],
        granule: i64_le(bytes, offset + 6),
        payload,
        length,
        end: payload + length,
    })
}

fn ogg_seconds(bytes: &[u8]) -> Option<f64> {
    if bytes.len() < 28 {
        return None;
    }
    let first = ogg_page(bytes, 0)?;
    if first.header_type & 0x02 == 0 {
        return None;
    }
    let mut rate = 0u32;
    let mut pre_skip = 0u16;
    if first.length >= 16 {
        let payload = &bytes[first.payload..first.payload + first.length];
        if &payload[..8] == b"OpusHead" {
            rate = 48000;
            if payload.len() >= 12 {
                pre_skip = u16::from_le_bytes([payload[10], payload[11]]);
            }
        } else if payload[0] == 1 && &payload[1..7] == b"vorbis" {
            rate = u32_le(payload, 12);
        }
    }
    if rate == 0 {
        return None;
    }
    let mut offset = 0usize;
    let mut last_granule: Option<i64> = None;
    let mut ended = false;
    for _ in 0..20_000 {
        if offset >= bytes.len() {
            break;
        }
        let page = ogg_page(bytes, offset)?;
        if page.granule >= 0 {
            last_granule = Some(page.granule);
        }
        offset = page.end;
        if page.header_type & 0x04 != 0 {
            ended = true;
            break;
        }
    }
    if !ended {
        return None;
    }
    let last_granule = last_granule.filter(|value| *value > 0)?;
    let samples = last_granule - pre_skip as i64;
    if samples <= 0 {
        return None;
    }
    Some(samples as f64 / rate as f64)
}

/* -------------------------------------------------------------------- mp3 */

#[derive(Clone, Copy)]
struct Mp3Header {
    version: f64,
    layer: i32,
    sample_rate: f64,
    samples_per_frame: u32,
    frame_bytes: usize,
}

fn mp3_header(bytes: &[u8], offset: usize) -> Option<Mp3Header> {
    if offset + 4 > bytes.len() {
        return None;
    }
    if bytes[offset] != 0xff {
        return None;
    }
    let b1 = bytes[offset + 1];
    let b2 = bytes[offset + 2];
    if b1 & 0xe0 != 0xe0 {
        return None;
    }
    let version_bits = (b1 >> 3) & 0x03;
    let layer_bits = (b1 >> 1) & 0x03;
    if version_bits == 1 || layer_bits == 0 {
        return None;
    }
    let version = if version_bits == 3 {
        1.0
    } else if version_bits == 2 {
        2.0
    } else {
        2.5
    };
    let layer = 4 - layer_bits as i32;
    let bitrate_index = (b2 >> 4) & 0x0f;
    let rate_index = (b2 >> 2) & 0x03;
    if bitrate_index == 0 || bitrate_index == 15 || rate_index == 3 {
        return None;
    }
    let base_rates = [44100u32, 48000, 32000];
    let mut sample_rate = base_rates[rate_index as usize] as f64;
    if version == 2.0 {
        sample_rate /= 2.0;
    }
    if version == 2.5 {
        sample_rate /= 4.0;
    }
    let mpeg1_layer1: [u32; 16] = [
        0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0,
    ];
    let mpeg1_layer2: [u32; 16] = [
        0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0,
    ];
    let mpeg1_layer3: [u32; 16] = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
    ];
    let mpeg2_layer1: [u32; 16] = [
        0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0,
    ];
    let mpeg2_other: [u32; 16] = [
        0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
    ];
    let kbps = if version == 1.0 {
        match layer {
            1 => mpeg1_layer1[bitrate_index as usize],
            2 => mpeg1_layer2[bitrate_index as usize],
            _ => mpeg1_layer3[bitrate_index as usize],
        }
    } else {
        match layer {
            1 => mpeg2_layer1[bitrate_index as usize],
            _ => mpeg2_other[bitrate_index as usize],
        }
    };
    if kbps == 0 {
        return None;
    }
    let padding = ((b2 >> 1) & 0x01) as f64;
    let samples_per_frame: u32 = if layer == 1 {
        384
    } else if layer == 2 || version == 1.0 {
        1152
    } else {
        576
    };
    let coefficient: f64 = if layer == 1 {
        0.0
    } else if layer == 2 || version == 1.0 {
        144.0
    } else {
        72.0
    };
    let frame_bytes = if layer == 1 {
        (((12.0 * kbps as f64 * 1000.0 / sample_rate) + padding) * 4.0).floor() as usize
    } else {
        ((coefficient * kbps as f64 * 1000.0 / sample_rate).floor() as usize) + padding as usize
    };
    if frame_bytes < 4 {
        return None;
    }
    Some(Mp3Header {
        version,
        layer,
        sample_rate,
        samples_per_frame,
        frame_bytes,
    })
}

fn mp3_seconds(bytes: &[u8]) -> Option<f64> {
    let mut start = 0usize;
    if bytes.len() >= 10 && &bytes[..3] == b"ID3" {
        let size = (((bytes[6] & 0x7f) as usize) << 21)
            | (((bytes[7] & 0x7f) as usize) << 14)
            | (((bytes[8] & 0x7f) as usize) << 7)
            | (bytes[9] & 0x7f) as usize;
        start = 10 + size + if bytes[5] & 0x10 != 0 { 10 } else { 0 };
        if start >= bytes.len() {
            return None;
        }
    }
    let mut end = bytes.len();
    if end.saturating_sub(start) > 128 && &bytes[end - 128..end - 125] == b"TAG" {
        end -= 128;
    }
    let mut first: Option<(Mp3Header, usize)> = None;
    if end >= 4 {
        let scan_limit = (end - 4).min(start.saturating_add(4096));
        if start <= scan_limit {
            for offset in start..=scan_limit {
                if let Some(header) = mp3_header(bytes, offset) {
                    if offset + header.frame_bytes <= end {
                        first = Some((header, offset));
                        break;
                    }
                }
            }
        }
    }
    let (first, first_offset) = first?;
    let mut offset = first_offset;
    let mut frames = 0u64;
    let mut samples = 0u64;
    while offset + 4 <= end {
        let Some(header) = mp3_header(bytes, offset) else {
            break;
        };
        if header.sample_rate != first.sample_rate
            || header.version != first.version
            || header.layer != first.layer
        {
            break;
        }
        if offset + header.frame_bytes > end {
            break;
        }
        frames += 1;
        samples += header.samples_per_frame as u64;
        offset += header.frame_bytes;
        if frames > 100_000 {
            return None;
        }
        if samples as f64 / first.sample_rate > 3600.0 {
            return None;
        }
    }
    if frames < 2 {
        return None;
    }
    if end.saturating_sub(offset) > 4096 {
        return None;
    }
    Some(samples as f64 / first.sample_rate)
}

/* --------------------------------------------------------------- mp4 / m4a */

fn mp4_seconds(bytes: &[u8]) -> Option<f64> {
    let mut offset = 0usize;
    let mut moov_at: Option<(usize, usize)> = None;
    let mut mdat_bytes = 0u64;
    while offset + 8 <= bytes.len() {
        let mut size = u32_be(bytes, offset) as u64;
        let kind = &bytes[offset + 4..offset + 8];
        let mut header_size = 8u64;
        if size == 1 {
            if offset + 16 > bytes.len() {
                return None;
            }
            let big = u64_be(bytes, offset + 8);
            size = if big > bytes.len() as u64 {
                bytes.len() as u64
            } else {
                big
            };
            header_size = 16;
        } else if size == 0 {
            size = (bytes.len() - offset) as u64;
        }
        if size < header_size || offset as u64 + size > bytes.len() as u64 {
            return None;
        }
        if kind == b"moov" {
            moov_at = Some((offset + header_size as usize, offset + size as usize));
        } else if kind == b"mdat" {
            mdat_bytes += size - header_size;
        }
        offset += size as usize;
    }
    let (start, end) = moov_at?;
    let seconds = mp4_mvhd_seconds(bytes, start, end)?;
    if !seconds.is_finite() || seconds <= 0.0 {
        return None;
    }
    if mdat_bytes as f64 > seconds * 250_000.0 + 65_536.0 {
        return None;
    }
    Some(seconds)
}

fn mp4_mvhd_seconds(bytes: &[u8], start: usize, end: usize) -> Option<f64> {
    let mut offset = start;
    while offset + 8 <= end {
        let size = u32_be(bytes, offset) as u64;
        let kind = &bytes[offset + 4..offset + 8];
        if size < 8 || offset as u64 + size > end as u64 {
            return None;
        }
        if kind == b"mvhd" {
            let body = offset + 8;
            if body + 20 > end {
                return None;
            }
            if bytes[body] == 1 {
                if body + 32 > end {
                    return None;
                }
                let timescale = u32_be(bytes, body + 20) as u64;
                let duration = u64_be(bytes, body + 24);
                if timescale == 0 || duration == u64::MAX {
                    return None;
                }
                return Some(duration as f64 / timescale as f64);
            }
            let timescale = u32_be(bytes, body + 12) as u64;
            let duration = u32_be(bytes, body + 16) as u64;
            if timescale == 0 || duration == u32::MAX as u64 {
                return None;
            }
            return Some(duration as f64 / timescale as f64);
        }
        offset += size as usize;
    }
    None
}

/* ------------------------------------------------------------------- webm */

fn read_vint(bytes: &[u8], offset: usize, end: usize) -> Option<(usize, u64, bool)> {
    if offset >= end {
        return None;
    }
    let first = bytes[offset];
    if first == 0 {
        return None;
    }
    let mut length = 1usize;
    let mut mask = 0x80u16;
    while length <= 8 && (first as u16 & mask) == 0 {
        mask >>= 1;
        length += 1;
    }
    if length > 8 || offset + length > end {
        return None;
    }
    let mut value = (first as u16 & (mask - 1)) as u64;
    for index in 1..length {
        value = value * 256 + bytes[offset + index] as u64;
    }
    let unknown = length == 1 && value == 0x7f;
    Some((length, value, unknown))
}

fn read_element_id(bytes: &[u8], offset: usize, end: usize) -> Option<(usize, u64)> {
    if offset >= end {
        return None;
    }
    let first = bytes[offset];
    if first == 0 {
        return None;
    }
    let mut length = 1usize;
    let mut mask = 0x80u16;
    while length <= 4 && (first as u16 & mask) == 0 {
        mask >>= 1;
        length += 1;
    }
    if length > 4 || offset + length > end {
        return None;
    }
    let mut id = first as u64;
    for index in 1..length {
        id = id * 256 + bytes[offset + index] as u64;
    }
    Some((length, id))
}

fn webm_seconds(bytes: &[u8]) -> Option<f64> {
    let info_id = [0x15u8, 0x49, 0xa9, 0x66];
    let mut search_from = 4usize;
    while search_from < bytes.len() {
        let remaining = &bytes[search_from..];
        let Some(relative) = remaining.windows(4).position(|window| window == info_id) else {
            break;
        };
        let at = search_from + relative;
        if let Some((size_len, size_value, unknown)) = read_vint(bytes, at + 4, bytes.len()) {
            let start = at + 4 + size_len;
            let end = if unknown {
                bytes.len()
            } else {
                bytes.len().min(start.saturating_add(size_value as usize))
            };
            if end > start {
                if let Some(seconds) = parse_webm_info(bytes, start, end) {
                    return Some(seconds);
                }
            }
        }
        search_from = at + 4;
    }
    None
}

fn parse_webm_info(bytes: &[u8], start: usize, end: usize) -> Option<f64> {
    let mut offset = start;
    let mut scale = 1_000_000u64;
    let mut duration: Option<f64> = None;
    while offset < end {
        let Some((id_len, id)) = read_element_id(bytes, offset, end) else {
            break;
        };
        let Some((size_len, size_value, unknown)) = read_vint(bytes, offset + id_len, end) else {
            break;
        };
        let body = offset + id_len + size_len;
        if body > end {
            break;
        }
        let body_end = if unknown {
            end
        } else {
            end.min(body.saturating_add(size_value as usize))
        };
        let fits = (body as u64).saturating_add(size_value) <= end as u64;
        if id == 0x2ad7b1 && (1..=8).contains(&size_value) && fits {
            let mut next = 0u64;
            for index in 0..size_value as usize {
                next = next * 256 + bytes[body + index] as u64;
            }
            if next > 0 {
                scale = next;
            }
        } else if id == 0x4489 && fits {
            if size_value == 4 {
                let raw = [
                    bytes[body],
                    bytes[body + 1],
                    bytes[body + 2],
                    bytes[body + 3],
                ];
                duration = Some(f32::from_be_bytes(raw) as f64);
            } else if size_value == 8 {
                duration = Some(f64::from_be_bytes([
                    bytes[body],
                    bytes[body + 1],
                    bytes[body + 2],
                    bytes[body + 3],
                    bytes[body + 4],
                    bytes[body + 5],
                    bytes[body + 6],
                    bytes[body + 7],
                ]));
            }
        }
        offset = body_end;
    }
    let duration = duration.filter(|value| value.is_finite() && *value > 0.0)?;
    if scale == 0 {
        return None;
    }
    Some(duration * scale as f64 / 1e9)
}

fn clean_file_name(value: &str) -> String {
    let mut removed = String::new();
    for ch in value.chars() {
        let code = ch as u32;
        if code <= 0x1f || code == 0x7f {
            continue;
        }
        if ch == '\\' || ch == '/' {
            removed.push(' ');
        } else {
            removed.push(ch);
        }
    }
    let trimmed = js_trim(&removed);
    let capped = truncate_utf16(trimmed, 120);
    if capped.is_empty() {
        "file".to_string()
    } else {
        capped
    }
}

pub(crate) fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric()
            || matches!(ch, '-' | '_' | '.' | '!' | '~' | '*' | '\'' | '(' | ')')
        {
            out.push(ch);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(crate) fn attachment_header(name: Option<&str>) -> String {
    let raw = name.unwrap_or("file");
    let mut cleaned = String::new();
    for ch in raw.chars() {
        if !matches!(ch, '\r' | '\n' | '"' | '\\' | '/') {
            cleaned.push(ch);
        }
    }
    let trimmed = js_trim(&cleaned);
    let capped = truncate_utf16(trimmed, 120);
    let clean = if capped.is_empty() {
        "file".to_string()
    } else {
        capped
    };
    let mut ascii = String::new();
    for unit in clean.encode_utf16() {
        let value = unit as u32;
        if (0x20..=0x7e).contains(&value) && value != b'"' as u32 {
            ascii.push(char::from(value as u8));
        } else {
            ascii.push('_');
        }
    }
    format!(
        "attachment; filename=\"{}\"; filename*=UTF-8''{}",
        ascii,
        encode_uri_component(&clean)
    )
}

enum RangeResult {
    Full,
    Partial(usize, usize),
    Unsatisfiable,
}

fn parse_range(value: Option<&str>, len: usize) -> RangeResult {
    let Some(value) = value else {
        return RangeResult::Full;
    };
    let Some(rest) = value.strip_prefix("bytes=") else {
        return RangeResult::Full;
    };
    if rest.matches('-').count() != 1 {
        return RangeResult::Full;
    }
    let Some((first, second)) = rest.split_once('-') else {
        return RangeResult::Full;
    };
    if !first.bytes().all(|byte| byte.is_ascii_digit())
        || !second.bytes().all(|byte| byte.is_ascii_digit())
    {
        return RangeResult::Full;
    }
    if len == 0 {
        return RangeResult::Full;
    }
    let total = len as f64;
    let mut start = if first.is_empty() {
        0.0
    } else {
        match first.parse::<f64>() {
            Ok(value) => value,
            Err(_) => return RangeResult::Unsatisfiable,
        }
    };
    let mut end = if second.is_empty() {
        total - 1.0
    } else {
        match second.parse::<f64>() {
            Ok(value) => value,
            Err(_) => return RangeResult::Unsatisfiable,
        }
    };
    if first.is_empty() && !second.is_empty() {
        start = (total - end).max(0.0);
        end = total - 1.0;
    }
    if start.is_finite() && end.is_finite() && start <= end && start < total {
        end = end.min(total - 1.0);
        RangeResult::Partial(start as usize, end as usize)
    } else {
        RangeResult::Unsatisfiable
    }
}

fn header_value(value: &str) -> HeaderValue {
    HeaderValue::from_str(value).unwrap_or_else(|_| HeaderValue::from_static(""))
}

fn set_common_media_headers(
    headers: &mut HeaderMap,
    mime: &str,
    kind: &str,
    name: Option<&str>,
    private_media: bool,
) {
    headers.insert(header::CONTENT_TYPE, header_value(mime));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(if private_media {
            "private, max-age=86400"
        } else {
            "public, max-age=31536000, immutable"
        }),
    );
    if kind == "file" {
        headers.insert(
            header::CONTENT_DISPOSITION,
            header_value(&attachment_header(name)),
        );
    } else {
        headers.insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_static("inline"),
        );
    }
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
}

fn serve_bytes(
    bytes: Vec<u8>,
    mime: &str,
    kind: &str,
    name: Option<&str>,
    private_media: bool,
    range_header: Option<&str>,
) -> Response {
    let total = bytes.len();
    let (status, payload, content_range) = match parse_range(range_header, total) {
        RangeResult::Full => (StatusCode::OK, bytes, None),
        RangeResult::Partial(start, end) => {
            let slice = bytes[start..=end].to_vec();
            let value = format!("bytes {start}-{end}/{total}");
            (StatusCode::PARTIAL_CONTENT, slice, Some(value))
        }
        RangeResult::Unsatisfiable => (
            StatusCode::RANGE_NOT_SATISFIABLE,
            Vec::new(),
            Some(format!("bytes */{total}")),
        ),
    };
    let length = payload.len();
    let mut response = Response::new(Body::from(payload));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    set_common_media_headers(headers, mime, kind, name, private_media);
    headers.insert(header::CONTENT_LENGTH, header_value(&length.to_string()));
    if let Some(value) = content_range {
        headers.insert(header::CONTENT_RANGE, header_value(&value));
    }
    response
}

fn serve_r2(
    object: r2::RemoteObject,
    mime: &str,
    kind: &str,
    name: Option<&str>,
    private_media: bool,
) -> Response {
    let status = if object.status == 206 {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let mut response = Response::new(Body::from(object.body));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    set_common_media_headers(headers, mime, kind, name, private_media);
    if let Some(length) = object.content_length.filter(|value| !value.is_empty()) {
        headers.insert(header::CONTENT_LENGTH, header_value(&length));
    }
    if let Some(range) = object.content_range.filter(|value| !value.is_empty()) {
        headers.insert(header::CONTENT_RANGE, header_value(&range));
    }
    response
}

fn upload_json(id: &str, mime: &str, file: Option<(&str, usize)>) -> Response {
    let url = format!("/api/media/{id}");
    let media = match file {
        Some((name, size)) => {
            json!({"id": id, "url": url, "mime": mime, "name": name, "size": size})
        }
        None => json!({"id": id, "url": url, "mime": mime}),
    };
    (StatusCode::CREATED, Json(json!({"media": media}))).into_response()
}

struct NewMedia<'a> {
    id: &'a str,
    owner_id: &'a str,
    kind: &'a str,
    mime: &'a str,
    bytes: &'a [u8],
    created_at: u64,
    name: Option<&'a str>,
}

async fn save_media(pool: &PgPool, media: NewMedia<'_>) -> Result<(), String> {
    if let Some(config) = r2::R2Config::from_env() {
        let key = format!("media/{}", media.id);
        r2::put_object_with(&config, &key, media.bytes, media.mime, 15_000)
            .await
            .map_err(|error| error.to_string())?;
        let result = sqlx::query(
            "INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at, name)
             VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8)",
        )
        .bind(media.id)
        .bind(media.owner_id)
        .bind(media.kind)
        .bind(media.mime)
        .bind(&key)
        .bind(media.bytes.len() as i32)
        .bind(media.created_at as i64)
        .bind(media.name)
        .execute(pool)
        .await;
        return match result {
            Ok(_) => Ok(()),
            Err(db_error) => {
                let _ = r2::delete_object_with(&config, &key, 10_000).await;
                Err(db_error.to_string())
            }
        };
    }
    sqlx::query(
        "INSERT INTO media (id, owner_id, kind, mime, bytes, size, created_at, name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(media.id)
    .bind(media.owner_id)
    .bind(media.kind)
    .bind(media.mime)
    .bind(media.bytes)
    .bind(media.bytes.len() as i32)
    .bind(media.created_at as i64)
    .bind(media.name)
    .execute(pool)
    .await
    .map(|_| ())
    .map_err(|error| error.to_string())
}

/// Saves a bot upload through the same storage path as a person's upload
/// (R2 when configured, PostgreSQL bytes otherwise), matching Node saveMedia.
pub(crate) async fn save_bot_media(
    pool: &PgPool,
    id: &str,
    owner_id: &str,
    kind: &str,
    mime: &str,
    bytes: &[u8],
    created_at: u64,
) -> Result<(), String> {
    save_media(
        pool,
        NewMedia {
            id,
            owner_id,
            kind,
            mime,
            bytes,
            created_at,
            name: None,
        },
    )
    .await
}

/// Saves a fetched GIF as a message picture, through the same storage path
/// as an upload (R2 when configured, PostgreSQL bytes otherwise).
pub(crate) async fn save_gif_media(
    pool: &PgPool,
    id: &str,
    owner_id: &str,
    mime: &str,
    bytes: &[u8],
    created_at: u64,
) -> Result<(), String> {
    save_media(
        pool,
        NewMedia {
            id,
            owner_id,
            kind: "message",
            mime,
            bytes,
            created_at,
            name: None,
        },
    )
    .await
}

pub(crate) async fn upload(State(state): State<AppState>, request: Request) -> Response {
    let headers = request.headers().clone();
    let query = request.uri().query().unwrap_or("").to_string();
    let now = now_ms();
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Database is not available.",
        );
    };
    let authed = match auth_account(pool, &headers, now).await {
        Ok(authed) => authed,
        Err(response) => return response,
    };
    if !take_rate_limit(&format!("media:{}", authed.user_id), 20, 60 * 60_000, now) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many uploads. Try again later.",
        );
    }
    let kind = query_value(&query, "kind").unwrap_or_default();
    if !MEDIA_KINDS.contains(&kind.as_str()) {
        return error(
            StatusCode::BAD_REQUEST,
            "Pick avatar, banner, icon, background, message, video, file, emoji, sticker or sound.",
        );
    }
    let plan = match sqlx::query_scalar::<_, Option<String>>("SELECT plan FROM users WHERE id = $1")
        .bind(&authed.user_id)
        .fetch_optional(pool)
        .await
    {
        Ok(Some(Some(plan))) => plan,
        Ok(_) => "free".to_string(),
        Err(db_error) => {
            tracing::error!(%db_error, "could not load upload plan");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            );
        }
    };
    let (cap, cap_error) = media_cap(&kind, &plan);
    let stated = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<f64>().ok())
        .unwrap_or(0.0);
    if stated.is_finite() && stated > cap as f64 {
        return error(StatusCode::PAYLOAD_TOO_LARGE, &cap_error);
    }
    let raw = match to_bytes(request.into_body(), cap.saturating_add(1)).await {
        Ok(bytes) => bytes,
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, &cap_error),
    };
    if raw.len() > cap {
        return error(StatusCode::PAYLOAD_TOO_LARGE, &cap_error);
    }
    if raw.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Send a file.");
    }
    let body = match decode_body(&headers, &raw, cap) {
        Ok(bytes) => bytes,
        Err(DecodeError::TooLarge) => return error(StatusCode::PAYLOAD_TOO_LARGE, &cap_error),
        Err(DecodeError::Unsupported) => {
            return error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Bad request.")
        }
        Err(DecodeError::Invalid) => return error(StatusCode::BAD_REQUEST, "Bad request."),
    };
    if body.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Send a file.");
    }
    let id = Uuid::new_v4().to_string();
    let (mime, name): (&'static str, Option<String>) = match kind.as_str() {
        "video" => {
            let Some(mime) = video_mime(&body) else {
                return error(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "Use an MP4 or WebM video.",
                );
            };
            (mime, None)
        }
        "emoji" => {
            let Some(mime) = image_mime(&body) else {
                return error(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "Use a PNG, JPEG, WebP or GIF image.",
                );
            };
            (mime, None)
        }
        "sticker" => {
            let Some(mime) = image_mime(&body) else {
                return error(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "Use a PNG, JPEG, WebP or GIF picture.",
                );
            };
            let Some((width, height)) = image_size(&body) else {
                return error(
                    StatusCode::BAD_REQUEST,
                    "That sticker picture could not be read.",
                );
            };
            if width < 1 || height < 1 {
                return error(
                    StatusCode::BAD_REQUEST,
                    "That sticker picture could not be read.",
                );
            }
            if width > 512 || height > 512 {
                return error(
                    StatusCode::BAD_REQUEST,
                    "Keep a sticker up to 512 by 512 pixels.",
                );
            }
            (mime, None)
        }
        "sound" => {
            let Some(mime) = audio_mime(&body) else {
                return error(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "Use an MP3, OGG, WAV, M4A, WebM or FLAC sound.",
                );
            };
            let Some(seconds) = audio_seconds(&body) else {
                return error(
                    StatusCode::BAD_REQUEST,
                    "That sound could not be read. Use a short clip in a common audio format.",
                );
            };
            if !sound_within_limit(seconds) {
                return error(
                    StatusCode::BAD_REQUEST,
                    "Keep sounds to 10 seconds or less.",
                );
            }
            (mime, None)
        }
        "file" => {
            let stored_name = query_value(&query, "name")
                .map(|raw| clean_file_name(&raw))
                .unwrap_or_else(|| "file".to_string());
            ("application/octet-stream", Some(stored_name))
        }
        _ => {
            let Some(mime) = image_mime(&body) else {
                return error(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "Use a PNG, JPEG, WebP or GIF image.",
                );
            };
            (mime, None)
        }
    };
    if let Err(db_error) = save_media(
        pool,
        NewMedia {
            id: &id,
            owner_id: &authed.user_id,
            kind: &kind,
            mime,
            bytes: &body,
            created_at: now,
            name: name.as_deref(),
        },
    )
    .await
    {
        tracing::error!(%db_error, "could not store media");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Something went wrong on the server.",
        );
    }
    let kept = matches!(
        kind.as_str(),
        "message"
            | "file"
            | "icon"
            | "server-banner"
            | "background"
            | "bot-avatar"
            | "bot-banner"
            | "emoji"
            | "sticker"
            | "sound"
    );
    if !kept {
        if let Err(db_error) =
            sqlx::query("DELETE FROM media WHERE owner_id = $1 AND kind = $2 AND id <> $3")
                .bind(&authed.user_id)
                .bind(&kind)
                .bind(&id)
                .execute(pool)
                .await
        {
            tracing::error!(%db_error, "could not prune old media");
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Something went wrong on the server.",
            );
        }
    }
    match name.as_deref() {
        Some(stored_name) => upload_json(&id, mime, Some((stored_name, body.len()))),
        None => upload_json(&id, mime, None),
    }
}

async fn media_viewer(pool: &PgPool, headers: &HeaderMap, now: u64) -> Option<String> {
    read_token(headers)?;
    auth_account(pool, headers, now)
        .await
        .ok()
        .map(|authed| authed.user_id)
}

const VIEW_CHANNEL_BIT: i64 = 128;
const BASE_BITS_OWNER_OR_ADMIN: i64 = 8191;
const BASE_BITS_MEMBER: i64 = 1159;

async fn can_view_channel(
    pool: &PgPool,
    channel_id: &str,
    guild_id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let member: Option<(String, Option<i64>)> = sqlx::query_as(
        "SELECT gm.role,
                COALESCE((
                  SELECT bit_or(r.permissions)::bigint
                    FROM guild_member_roles mr
                    JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
                   WHERE mr.guild_id = gm.guild_id AND mr.user_id = gm.user_id
                ), 0) AS extra
           FROM guild_members gm
          WHERE gm.guild_id = $1 AND gm.user_id = $2",
    )
    .bind(guild_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let Some((role, extra)) = member else {
        return Ok(false);
    };
    let base = if role == "owner" || role == "admin" {
        BASE_BITS_OWNER_OR_ADMIN
    } else {
        BASE_BITS_MEMBER
    };
    let mut bits = base | extra.unwrap_or(0);
    if role == "owner" || role == "admin" {
        return Ok(bits & VIEW_CHANNEL_BIT != 0);
    }
    if let Some((allow, deny)) = sqlx::query_as::<_, (i32, i32)>(
        "SELECT allow, deny FROM channel_overrides WHERE channel_id = $1 AND role_id = $2",
    )
    .bind(channel_id)
    .bind(&role)
    .fetch_optional(pool)
    .await?
    {
        bits = (bits | allow as i64) & !(deny as i64);
    }
    let rows: Vec<(i32, i32)> = sqlx::query_as(
        "SELECT o.allow, o.deny
           FROM guild_member_roles mr
           JOIN guild_roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
           JOIN channel_overrides o ON o.channel_id = $3 AND o.role_id = mr.role_id
          WHERE mr.guild_id = $1 AND mr.user_id = $2
          ORDER BY r.position ASC, r.created_at ASC",
    )
    .bind(guild_id)
    .bind(user_id)
    .bind(channel_id)
    .fetch_all(pool)
    .await?;
    for (allow, deny) in rows {
        bits = (bits | allow as i64) & !(deny as i64);
    }
    Ok(bits & VIEW_CHANNEL_BIT != 0)
}

fn server_error(db_error: sqlx::Error, what: &str) -> Response {
    tracing::error!(%db_error, what, "media database error");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Something went wrong on the server.",
    )
}

pub(crate) async fn serve(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if !is_uuid(&id) {
        return error(StatusCode::NOT_FOUND, "No such file.");
    }
    let Some(pool) = state.db.as_ref() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Database is not available.",
        );
    };
    let now = now_ms();
    let row =
        match sqlx::query("SELECT mime, bytes, url, kind, owner_id, name FROM media WHERE id = $1")
            .bind(&id)
            .fetch_optional(pool)
            .await
        {
            Ok(Some(row)) => row,
            Ok(None) => return error(StatusCode::NOT_FOUND, "No such file."),
            Err(db_error) => return server_error(db_error, "media lookup"),
        };
    let mime: String = row.try_get("mime").unwrap_or_default();
    let bytes: Option<Vec<u8>> = row.try_get("bytes").unwrap_or_default();
    let url: Option<String> = row.try_get("url").unwrap_or_default();
    let kind: String = row.try_get("kind").unwrap_or_default();
    let owner_id: String = row.try_get("owner_id").unwrap_or_default();
    let name: Option<String> = row.try_get("name").unwrap_or_default();
    let chat = is_chat_media(&kind);
    let sent = if chat {
        false
    } else {
        match sqlx::query_scalar::<_, i32>(
            "SELECT 1 FROM messages WHERE media_id = $1 OR $1 = ANY(media_ids)
             UNION ALL
             SELECT 1 FROM dm_messages WHERE media_id = $1 OR $1 = ANY(media_ids)
             LIMIT 1",
        )
        .bind(&id)
        .fetch_optional(pool)
        .await
        {
            Ok(value) => value.is_some(),
            Err(db_error) => return server_error(db_error, "media sent lookup"),
        }
    };
    let private_one = chat || sent;
    let mut viewer: Option<String> = None;
    if private_one {
        let Some(current) = media_viewer(pool, &headers, now).await else {
            return error(StatusCode::UNAUTHORIZED, "Sign in first.");
        };
        let channels: Vec<(String, Option<String>)> = match sqlx::query_as(
            "SELECT DISTINCT c.id, c.guild_id
               FROM messages m
               JOIN channels c ON c.id = m.channel_id
              WHERE m.media_id = $1 OR $1 = ANY(m.media_ids)",
        )
        .bind(&id)
        .fetch_all(pool)
        .await
        {
            Ok(rows) => rows,
            Err(db_error) => return server_error(db_error, "media channel lookup"),
        };
        let dm = match sqlx::query_scalar::<_, i32>(
            "SELECT 1 AS ok
               FROM dm_messages m
               JOIN dms d ON d.id = m.dm_id
              WHERE (m.media_id = $1 OR $1 = ANY(m.media_ids))
                AND (EXISTS (SELECT 1 FROM dm_members dm WHERE dm.dm_id = d.id AND dm.user_id = $2)
                     OR d.user_a = $2 OR d.user_b = $2)
              LIMIT 1",
        )
        .bind(&id)
        .bind(&current)
        .fetch_optional(pool)
        .await
        {
            Ok(value) => value.is_some(),
            Err(db_error) => return server_error(db_error, "media direct message lookup"),
        };
        if !channels.is_empty() {
            let mut allowed = false;
            for (channel_id, guild_id) in channels {
                let Some(guild_id) = guild_id else {
                    continue;
                };
                match can_view_channel(pool, &channel_id, &guild_id, &current).await {
                    Ok(true) => {
                        allowed = true;
                        break;
                    }
                    Ok(false) => {}
                    Err(db_error) => return server_error(db_error, "channel permission lookup"),
                }
            }
            if !allowed {
                return error(StatusCode::FORBIDDEN, "Not yours to see.");
            }
        } else if !dm && owner_id != current {
            return error(StatusCode::FORBIDDEN, "Not yours to see.");
        }
        viewer = Some(current);
    }

    let server_table = match kind.as_str() {
        "emoji" => Some("guild_emojis"),
        "sticker" => Some("guild_stickers"),
        "sound" => Some("guild_sounds"),
        _ => None,
    };
    if let Some(table) = server_table {
        let live = match sqlx::query_scalar::<_, i32>(&format!(
            "SELECT 1 AS ok FROM {table} WHERE media_id = $1 LIMIT 1"
        ))
        .bind(&id)
        .fetch_optional(pool)
        .await
        {
            Ok(value) => value.is_some(),
            Err(db_error) => return server_error(db_error, "server asset lookup"),
        };
        if live {
            let current = match viewer.clone() {
                Some(current) => current,
                None => match media_viewer(pool, &headers, now).await {
                    Some(current) => current,
                    None => return error(StatusCode::UNAUTHORIZED, "Sign in first."),
                },
            };
            let member = match sqlx::query_scalar::<_, i32>(&format!(
                "SELECT 1 AS ok
                   FROM {table} e
                   JOIN guild_members m ON m.guild_id = e.guild_id
                  WHERE e.media_id = $1 AND m.user_id = $2"
            ))
            .bind(&id)
            .bind(&current)
            .fetch_optional(pool)
            .await
            {
                Ok(value) => value.is_some(),
                Err(db_error) => return server_error(db_error, "server asset member lookup"),
            };
            if !member {
                return error(StatusCode::FORBIDDEN, "Not yours to see.");
            }
        } else if !sent {
            return error(StatusCode::NOT_FOUND, "No such file.");
        }
    }

    let private_media = private_one || server_table.is_some();
    if let Some(key) = url.as_deref().filter(|value| !value.is_empty()) {
        let range = headers
            .get(header::RANGE)
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty());
        return match r2::get_object_from_env(key, range).await {
            r2::GetObjectResult::Missing => error(StatusCode::NOT_FOUND, "No such file."),
            r2::GetObjectResult::Failed => {
                error(StatusCode::BAD_GATEWAY, "The picture store did not answer.")
            }
            r2::GetObjectResult::Found(object) => {
                serve_r2(object, &mime, &kind, name.as_deref(), private_media)
            }
        };
    }
    let Some(bytes) = bytes else {
        return error(StatusCode::NOT_FOUND, "No such file.");
    };
    let range = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    serve_bytes(
        bytes,
        &mime,
        &kind,
        name.as_deref(),
        private_media,
        range.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav(seconds: f64) -> Vec<u8> {
        let byte_rate = 8000u32;
        let data_bytes = (seconds * byte_rate as f64).round() as u32;
        let mut out = vec![0u8; 44 + data_bytes as usize];
        out[0..4].copy_from_slice(b"RIFF");
        out[4..8].copy_from_slice(&(36 + data_bytes).to_le_bytes());
        out[8..12].copy_from_slice(b"WAVE");
        out[12..16].copy_from_slice(b"fmt ");
        out[16..20].copy_from_slice(&16u32.to_le_bytes());
        out[20..22].copy_from_slice(&1u16.to_le_bytes());
        out[22..24].copy_from_slice(&1u16.to_le_bytes());
        out[24..28].copy_from_slice(&byte_rate.to_le_bytes());
        out[28..32].copy_from_slice(&byte_rate.to_le_bytes());
        out[32..34].copy_from_slice(&1u16.to_le_bytes());
        out[34..36].copy_from_slice(&8u16.to_le_bytes());
        out[36..40].copy_from_slice(b"data");
        out[40..44].copy_from_slice(&data_bytes.to_le_bytes());
        out
    }

    fn flac(seconds: f64) -> Vec<u8> {
        let rate = 44100u64;
        let total = (seconds * rate as f64).round() as u64;
        let mut out = vec![0u8; 42];
        out[0..4].copy_from_slice(b"fLaC");
        out[4] = 0x80;
        out[5..8].copy_from_slice(&[0, 0, 34]);
        let body = 8usize;
        let rate = rate as u32;
        out[body + 10] = ((rate >> 12) & 0xff) as u8;
        out[body + 11] = ((rate >> 4) & 0xff) as u8;
        out[body + 12] = (((rate & 0x0f) << 4) | (1 << 1)) as u8;
        out[body + 13] = 0xf0;
        out[body + 14..body + 18].copy_from_slice(&(total as u32).to_be_bytes());
        out
    }

    fn opus_ogg(seconds: f64) -> Vec<u8> {
        let pre_skip = 312u16;
        let mut first_payload = vec![0u8; 19];
        first_payload[0..8].copy_from_slice(b"OpusHead");
        first_payload[8] = 1;
        first_payload[9] = 1;
        first_payload[10..12].copy_from_slice(&pre_skip.to_le_bytes());
        first_payload[12..16].copy_from_slice(&48000u32.to_le_bytes());
        let mut first = vec![0u8; 27 + 1 + 19];
        first[0..4].copy_from_slice(b"OggS");
        first[5] = 0x02;
        first[26] = 1;
        first[27] = 19;
        first[28..28 + 19].copy_from_slice(&first_payload);
        let mut last = vec![0u8; 27];
        last[0..4].copy_from_slice(b"OggS");
        last[5] = 0x04;
        let granule = (seconds * 48000.0).round() as i64 + pre_skip as i64;
        last[6..14].copy_from_slice(&granule.to_le_bytes());
        let mut out = first;
        out.extend_from_slice(&last);
        out
    }

    fn mp3(seconds: f64) -> Vec<u8> {
        let sample_rate: f64 = 44100.0;
        let frame_bytes = ((144.0_f64 * 128.0 * 1000.0) / sample_rate).floor() as usize;
        let frames = ((seconds * sample_rate) / 1152.0).round().max(2.0) as usize;
        let mut out = vec![0u8; frames * frame_bytes];
        for index in 0..frames {
            let at = index * frame_bytes;
            out[at] = 0xff;
            out[at + 1] = 0xfb;
            out[at + 2] = 0x90;
            out[at + 3] = 0x00;
        }
        out
    }

    fn m4a(seconds: f64) -> Vec<u8> {
        let timescale = 1000u32;
        let mut ftyp = vec![0u8; 20];
        ftyp[0..4].copy_from_slice(&20u32.to_be_bytes());
        ftyp[4..8].copy_from_slice(b"ftyp");
        ftyp[8..12].copy_from_slice(b"M4A ");
        ftyp[16..20].copy_from_slice(b"isom");
        let mut mvhd = vec![0u8; 28];
        mvhd[0..4].copy_from_slice(&28u32.to_be_bytes());
        mvhd[4..8].copy_from_slice(b"mvhd");
        mvhd[20..24].copy_from_slice(&timescale.to_be_bytes());
        mvhd[24..28].copy_from_slice(&((seconds * timescale as f64).round() as u32).to_be_bytes());
        let mut moov = vec![0u8; 8];
        moov[0..4].copy_from_slice(&36u32.to_be_bytes());
        moov[4..8].copy_from_slice(b"moov");
        let mut out = ftyp;
        out.extend_from_slice(&moov);
        out.extend_from_slice(&mvhd);
        out
    }

    fn webm(seconds: f64) -> Vec<u8> {
        let mut info = Vec::new();
        info.extend_from_slice(&[0x2a, 0xd7, 0xb1, 0x83]);
        info.extend_from_slice(&[0x0f, 0x42, 0x40]);
        info.extend_from_slice(&[0x44, 0x89, 0x88]);
        info.extend_from_slice(&(seconds * 1000.0).to_be_bytes());
        let mut out = vec![
            0x1a,
            0x45,
            0xdf,
            0xa3,
            0x15,
            0x49,
            0xa9,
            0x66,
            0x80 | info.len() as u8,
        ];
        out.extend_from_slice(&info);
        out
    }

    #[test]
    fn mime_detection_matches_node() {
        let mut png = vec![0u8; 24];
        png[0..4].copy_from_slice(&[0x89, b'P', b'N', b'G']);
        assert_eq!(image_mime(&png), Some("image/png"));
        assert_eq!(image_mime(b"GIF89a...."), Some("image/gif"));
        assert_eq!(
            image_mime(b"RIFF\x00\x00\x00\x00WEBP...."),
            Some("image/webp")
        );
        assert_eq!(image_mime(b"\xff\xd8\xffrest"), Some("image/jpeg"));
        assert_eq!(image_mime(b"<svg></svg>"), None);
        assert_eq!(
            video_mime(b"\x00\x00\x00\x18ftypisom\x00"),
            Some("video/mp4")
        );
        assert_eq!(
            video_mime(&[0x1a, 0x45, 0xdf, 0xa3, 0, 0]),
            Some("video/webm")
        );
        assert_eq!(audio_mime(b"ID3...."), Some("audio/mpeg"));
        assert_eq!(audio_mime(&wav(1.0)), Some("audio/wav"));
        assert_eq!(audio_mime(b"nope"), None);
    }

    #[test]
    fn image_size_reads_png_gif_and_webp() {
        let mut png = vec![0u8; 24];
        png[0..4].copy_from_slice(&[0x89, b'P', b'N', b'G']);
        png[16..20].copy_from_slice(&640u32.to_be_bytes());
        png[20..24].copy_from_slice(&480u32.to_be_bytes());
        assert_eq!(image_size(&png), Some((640, 480)));
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&12u16.to_le_bytes());
        gif.extend_from_slice(&34u16.to_le_bytes());
        gif.extend_from_slice(&[0; 4]);
        assert_eq!(image_size(&gif), Some((12, 34)));
        let mut webp = vec![0u8; 30];
        webp[0..4].copy_from_slice(b"RIFF");
        webp[8..12].copy_from_slice(b"WEBP");
        webp[12..16].copy_from_slice(b"VP8X");
        webp[24..27].copy_from_slice(&[0x3f, 0x00, 0x00]);
        webp[27..30].copy_from_slice(&[0x1f, 0x00, 0x00]);
        assert_eq!(image_size(&webp), Some((64, 32)));
        assert_eq!(image_size(b"tiny"), None);
    }

    #[test]
    fn audio_duration_reads_accepted_containers() {
        for (label, bytes) in [
            ("wav", wav(3.0)),
            ("flac", flac(3.0)),
            ("opus", opus_ogg(3.0)),
            ("mp3", mp3(3.0)),
            ("m4a", m4a(3.0)),
            ("webm", webm(3.0)),
        ] {
            let seconds = audio_seconds(&bytes).unwrap_or_else(|| panic!("{label} length missing"));
            assert!((seconds - 3.0).abs() < 0.12, "{label} length was {seconds}");
            assert!(sound_within_limit(seconds), "{label} should fit");
        }
        for (label, bytes) in [
            ("wav", wav(12.0)),
            ("flac", flac(12.0)),
            ("opus", opus_ogg(12.0)),
            ("mp3", mp3(12.0)),
            ("m4a", m4a(12.0)),
            ("webm", webm(12.0)),
        ] {
            let seconds =
                audio_seconds(&bytes).unwrap_or_else(|| panic!("{label} long length missing"));
            assert!(
                seconds > MAX_SOUND_SECONDS,
                "{label} long clip slipped through"
            );
            assert!(!sound_within_limit(seconds), "{label} long clip must fail");
        }
    }

    #[test]
    fn audio_duration_refuses_bad_and_lying_files() {
        assert_eq!(audio_seconds(&[]), None);
        assert_eq!(audio_seconds(b"not audio at all"), None);
        assert_eq!(audio_seconds(b"RIFF\x00\x00\x00\x00WAVEjunk"), None);
        let mut lying = wav(1.0);
        lying[40..44].copy_from_slice(&u32::MAX.to_le_bytes());
        let seconds = audio_seconds(&lying).expect("lying wav");
        assert!((seconds - 1.0).abs() < 0.001);
        let mut wrong = wav(3.0);
        wrong[28..32].copy_from_slice(&1000u32.to_le_bytes());
        assert_eq!(audio_seconds(&wrong), None);
        assert_eq!(audio_seconds(&m4a(0.0)), None);
        assert_eq!(audio_seconds(&webm(0.0)), None);
        let mut cut = opus_ogg(3.0);
        cut.truncate(cut.len() - 5);
        assert_eq!(audio_seconds(&cut), None);
        let mut appended = opus_ogg(12.0);
        let mut fake = vec![0u8; 27];
        fake[0..4].copy_from_slice(b"OggS");
        fake[6..14].copy_from_slice(&48000i64.to_le_bytes());
        appended.extend_from_slice(&fake);
        let long_ogg = audio_seconds(&appended).expect("long ogg");
        assert!(long_ogg > MAX_SOUND_SECONDS);
        let mut big_mdat = m4a(0.1);
        big_mdat.extend_from_slice(&300_000u32.to_be_bytes());
        big_mdat.extend_from_slice(b"mdat");
        big_mdat.resize(big_mdat.len() + 300_000 - 8, 0);
        assert_eq!(audio_seconds(&big_mdat), None);
    }

    #[test]
    fn query_values_follow_node_qs_coercion() {
        assert_eq!(
            query_value("kind=avatar&kind=bad", "kind").as_deref(),
            Some("avatar,bad")
        );
        assert_eq!(query_value("name=a&name=b", "name").as_deref(), Some("a,b"));
        assert_eq!(
            query_value("name[x]=y", "name").as_deref(),
            Some("[object Object]")
        );
        assert_eq!(query_value("name[]=a", "name").as_deref(), Some("a"));
        assert_eq!(
            query_value("name[]=a&name[]=b", "name").as_deref(),
            Some("a,b")
        );
        assert_eq!(
            query_value("name[0]=a&name[1]=b", "name").as_deref(),
            Some("a,b")
        );
        assert_eq!(
            query_value("name[4]=a&name[2]=b", "name").as_deref(),
            Some("b,a")
        );
        assert_eq!(
            query_value("name[0][x]=y", "name").as_deref(),
            Some("[object Object]")
        );
        assert_eq!(
            query_value("name=a&name[x]=b", "name").as_deref(),
            Some("a,[object Object]")
        );
        assert_eq!(
            query_value("name[x]=y&name=a", "name").as_deref(),
            Some("[object Object],a")
        );
        assert_eq!(
            query_value("name[x]=y&name[z]=w", "name").as_deref(),
            Some("[object Object]")
        );
        assert_eq!(
            query_value("name[0]=a&name[x]=b", "name").as_deref(),
            Some("[object Object]")
        );
        assert_eq!(
            query_value("name[20]=a", "name").as_deref(),
            Some("[object Object]")
        );
        assert_eq!(query_value("other=a&other=b", "name"), None);
    }

    #[test]
    fn upload_caps_and_helpers_match_node() {
        assert_eq!(
            media_cap("emoji", "free"),
            (MAX_EMOJI, "Keep an emoji under 512 KB.".into())
        );
        assert_eq!(
            media_cap("sticker", "pro"),
            (MAX_STICKER, "Keep a sticker under 1 MB.".into())
        );
        assert_eq!(
            media_cap("sound", "plus"),
            (MAX_SOUND, "Keep a sound under 1 MB.".into())
        );
        assert_eq!(
            media_cap("file", "free"),
            (
                10 * 1024 * 1024,
                "That file is too large. Keep it under 10 MB.".into()
            )
        );
        assert_eq!(
            media_cap("file", "plus"),
            (
                20 * 1024 * 1024,
                "That file is too large. Keep it under 20 MB.".into()
            )
        );
        assert_eq!(
            media_cap("video", "pro"),
            (
                MAX_VIDEO,
                "That video is too large. Keep it under 8 MB.".into()
            )
        );
        assert_eq!(
            media_cap("avatar", "pro"),
            (
                MAX_IMAGE,
                "That image is too large. Keep it under 10 MB.".into()
            )
        );
        assert_eq!(
            attachment_header(Some("my/\"file\".png")),
            "attachment; filename=\"myfile.png\"; filename*=UTF-8''myfile.png"
        );
        assert_eq!(
            attachment_header(Some("a b+c.txt")),
            "attachment; filename=\"a b+c.txt\"; filename*=UTF-8''a%20b%2Bc.txt"
        );
        assert_eq!(
            attachment_header(None),
            "attachment; filename=\"file\"; filename*=UTF-8''file"
        );
        assert_eq!(clean_file_name("  ../a\\b\n\u{0}.txt "), ".. a b.txt");
        let bytes = b"0123456789".to_vec();
        let full = serve_bytes(bytes.clone(), "image/png", "avatar", None, false, None);
        assert_eq!(full.status(), StatusCode::OK);
        let partial = serve_bytes(
            bytes.clone(),
            "image/png",
            "avatar",
            None,
            false,
            Some("bytes=2-5"),
        );
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            partial.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 2-5/10"
        );
        let suffix = serve_bytes(
            bytes.clone(),
            "image/png",
            "avatar",
            None,
            false,
            Some("bytes=-3"),
        );
        assert_eq!(suffix.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            suffix.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 7-9/10"
        );
        let bad = serve_bytes(
            bytes,
            "image/png",
            "avatar",
            None,
            false,
            Some("bytes=50-60"),
        );
        assert_eq!(bad.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            bad.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes */10"
        );
    }
}
