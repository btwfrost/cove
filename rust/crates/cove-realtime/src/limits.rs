//! Socket caps, handshake budget and message windows, ported from Node
//! `realtime/state.mjs` and `rate.mjs`.

use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub const MAX_SOCKETS_PER_USER: usize = 20;
pub const MAX_SOCKETS_PER_IP: usize = 100;
pub const MAX_MESSAGES_PER_WINDOW: u32 = 40;
pub const MAX_RTC_PER_WINDOW: u32 = 320;
pub const MESSAGE_WINDOW_MS: u64 = 10_000;
pub const HANDSHAKE_LIMIT: u32 = 240;
pub const HANDSHAKE_WINDOW_MS: u64 = 60_000;
pub const RING_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Clone, Copy)]
struct Window {
    count: u32,
    started_at: u64,
    window_ms: u64,
}

#[derive(Default)]
struct LimitInner {
    by_user: HashMap<String, usize>,
    by_ip: HashMap<String, usize>,
    live: usize,
    slow_down_closes: u64,
    windows: HashMap<String, Window>,
}

/// Shared live socket counts and fixed-window rate limits.
#[derive(Default)]
pub struct Limits {
    inner: Mutex<LimitInner>,
}

/// Holds one counted socket slot and gives it back when the task ends.
pub struct SocketSlot {
    limits: Arc<Limits>,
    user_id: String,
    ip: String,
}

impl Drop for SocketSlot {
    fn drop(&mut self) {
        self.limits.unregister_socket(&self.user_id, &self.ip);
    }
}

impl Limits {
    pub fn new() -> Self {
        Self::default()
    }

    /// Atomically checks both caps and takes the slot, so concurrent
    /// handshakes cannot all pass the same free place.
    pub fn try_reserve_socket(self: &Arc<Self>, user_id: &str, ip: &str) -> Option<SocketSlot> {
        let mut inner = self.lock();
        let user_count = inner.by_user.get(user_id).copied().unwrap_or(0);
        let ip_count = inner.by_ip.get(ip).copied().unwrap_or(0);
        if user_count >= MAX_SOCKETS_PER_USER || ip_count >= MAX_SOCKETS_PER_IP {
            return None;
        }
        *inner.by_user.entry(user_id.to_string()).or_insert(0) += 1;
        *inner.by_ip.entry(ip.to_string()).or_insert(0) += 1;
        inner.live += 1;
        Some(SocketSlot {
            limits: Arc::clone(self),
            user_id: user_id.to_string(),
            ip: ip.to_string(),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, LimitInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Node `canOpenSocket`: both the person and the address are under cap.
    pub fn can_open_socket(&self, user_id: &str, ip: &str) -> bool {
        let inner = self.lock();
        let user_count = inner.by_user.get(user_id).copied().unwrap_or(0);
        let ip_count = inner.by_ip.get(ip).copied().unwrap_or(0);
        user_count < MAX_SOCKETS_PER_USER && ip_count < MAX_SOCKETS_PER_IP
    }

    pub fn register_socket(&self, user_id: &str, ip: &str) {
        let mut inner = self.lock();
        *inner.by_user.entry(user_id.to_string()).or_insert(0) += 1;
        *inner.by_ip.entry(ip.to_string()).or_insert(0) += 1;
        inner.live += 1;
    }

    pub fn unregister_socket(&self, user_id: &str, ip: &str) {
        let mut inner = self.lock();
        Self::decrement(&mut inner.by_user, user_id);
        Self::decrement(&mut inner.by_ip, ip);
        inner.live = inner.live.saturating_sub(1);
    }

    fn decrement(map: &mut HashMap<String, usize>, key: &str) {
        if let Some(count) = map.get_mut(key) {
            if *count <= 1 {
                map.remove(key);
            } else {
                *count -= 1;
            }
        }
    }

    pub fn connection_count(&self) -> usize {
        self.lock().live
    }

    pub fn slow_down_close_count(&self) -> u64 {
        self.lock().slow_down_closes
    }

    pub fn note_slow_down_close(&self) {
        self.lock().slow_down_closes += 1;
    }

    /// Fixed-window budget matching Node `take(key, max, windowMs)`.
    pub fn take(&self, key: &str, max: u32, window_ms: u64, now: u64) -> bool {
        let mut inner = self.lock();
        if inner.windows.len() > 5000 {
            inner
                .windows
                .retain(|_, entry| now.saturating_sub(entry.started_at) < entry.window_ms);
        }
        let entry = inner.windows.entry(key.to_string()).or_insert(Window {
            count: 0,
            started_at: now,
            window_ms,
        });
        if now.saturating_sub(entry.started_at) >= entry.window_ms {
            entry.count = 0;
            entry.started_at = now;
            entry.window_ms = window_ms;
        }
        // A refused use still counts, like Node `take`.
        entry.count += 1;
        entry.count <= max
    }
}

/// Per-socket frame budget with separate windows for chat and call setup.
pub struct SocketWindow {
    started_at: u64,
    messages: u32,
    rtc_started_at: u64,
    rtc_messages: u32,
}

#[derive(Clone, Copy)]
pub enum FrameVerdict {
    Allow,
    DropFrame,
    SlowDown,
}

impl SocketWindow {
    pub fn new(now: u64) -> Self {
        Self {
            started_at: now,
            messages: 0,
            rtc_started_at: now,
            rtc_messages: 0,
        }
    }

    pub fn check(&mut self, frame_type: &str, now: u64) -> FrameVerdict {
        if frame_type == "rtc" {
            if now.saturating_sub(self.rtc_started_at) >= MESSAGE_WINDOW_MS {
                self.rtc_started_at = now;
                self.rtc_messages = 0;
            }
            self.rtc_messages += 1;
            if self.rtc_messages > MAX_RTC_PER_WINDOW {
                return FrameVerdict::DropFrame;
            }
            return FrameVerdict::Allow;
        }
        if now.saturating_sub(self.started_at) >= MESSAGE_WINDOW_MS {
            self.started_at = now;
            self.messages = 0;
        }
        self.messages += 1;
        if self.messages > MAX_MESSAGES_PER_WINDOW {
            return FrameVerdict::SlowDown;
        }
        FrameVerdict::Allow
    }
}

/// JavaScript `String(value ?? '')` for small JSON values (null and missing
/// become the empty string).
pub fn js_string_or_empty(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| js_string_or_empty(Some(item)))
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_caps_match_node_constants() {
        let limits = Limits::new();
        for _ in 0..MAX_SOCKETS_PER_USER {
            assert!(limits.can_open_socket("u1", "1.1.1.1"));
            limits.register_socket("u1", "1.1.1.1");
        }
        assert!(!limits.can_open_socket("u1", "1.1.1.1"));
        assert!(limits.can_open_socket("u2", "1.1.1.1"));
        assert_eq!(limits.connection_count(), 20);
        for _ in 0..20 {
            limits.unregister_socket("u1", "1.1.1.1");
        }
        assert_eq!(limits.connection_count(), 0);
        assert!(limits.can_open_socket("u1", "1.1.1.1"));
        assert_eq!(limits.by_user_len_for_test(), 0);
    }

    impl Limits {
        fn by_user_len_for_test(&self) -> usize {
            self.lock().by_user.len()
        }
    }

    #[test]
    fn socket_reservations_are_atomic_and_release_on_drop() {
        let limits = Arc::new(Limits::new());
        let mut slots = Vec::new();
        for _ in 0..MAX_SOCKETS_PER_USER {
            slots.push(
                limits
                    .try_reserve_socket("u1", "1.1.1.1")
                    .expect("free slot"),
            );
        }
        assert!(limits.try_reserve_socket("u1", "1.1.1.1").is_none());
        assert_eq!(limits.connection_count(), MAX_SOCKETS_PER_USER);
        slots.pop();
        assert_eq!(limits.connection_count(), MAX_SOCKETS_PER_USER - 1);
        assert!(limits.try_reserve_socket("u1", "1.1.1.1").is_some());
    }

    #[test]
    fn ip_cap_is_independent_of_user_cap() {
        let limits = Limits::new();
        for index in 0..MAX_SOCKETS_PER_IP {
            assert!(limits.can_open_socket(&format!("u{index}"), "2.2.2.2"));
            limits.register_socket(&format!("u{index}"), "2.2.2.2");
        }
        assert!(!limits.can_open_socket("other", "2.2.2.2"));
        assert!(limits.can_open_socket("other", "3.3.3.3"));
    }

    #[test]
    fn fixed_window_rate_matches_node_take() {
        let limits = Limits::new();
        assert!(limits.take("k", 2, 1000, 100));
        assert!(limits.take("k", 2, 1000, 200));
        assert!(!limits.take("k", 2, 1000, 300));
        assert!(limits.take("k", 2, 1000, 1100));
        assert!(limits.take("k", 2, 1000, 1200));
        assert!(!limits.take("k", 2, 1000, 1300));
    }

    #[test]
    fn frame_windows_are_separate_for_rtc() {
        let mut window = SocketWindow::new(0);
        for _ in 0..MAX_MESSAGES_PER_WINDOW {
            assert!(matches!(window.check("heartbeat", 1), FrameVerdict::Allow));
        }
        assert!(matches!(
            window.check("heartbeat", 1),
            FrameVerdict::SlowDown
        ));
        for _ in 0..MAX_RTC_PER_WINDOW {
            assert!(matches!(window.check("rtc", 1), FrameVerdict::Allow));
        }
        assert!(matches!(window.check("rtc", 1), FrameVerdict::DropFrame));
        assert!(matches!(window.check("rtc", 20_000), FrameVerdict::Allow));
    }

    #[test]
    fn js_string_matches_node_coercion() {
        assert_eq!(js_string_or_empty(None), "");
        assert_eq!(js_string_or_empty(Some(&Value::Null)), "");
        assert_eq!(js_string_or_empty(Some(&Value::Bool(true))), "true");
        assert_eq!(js_string_or_empty(Some(&serde_json::json!(12))), "12");
        assert_eq!(
            js_string_or_empty(Some(&serde_json::json!(["a", 2]))),
            "a,2"
        );
        assert_eq!(
            js_string_or_empty(Some(&serde_json::json!({ "a": 1 }))),
            "[object Object]"
        );
    }
}
