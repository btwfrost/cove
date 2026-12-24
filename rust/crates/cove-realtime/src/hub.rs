//! Local socket registry and presence, ported from the in-process parts of
//! Node `hub.mjs`. Multi-region forwarding and bot gateway frames stay in Node.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use tokio::sync::mpsc::UnboundedSender;

#[derive(Default)]
struct HubInner {
    sockets: HashMap<String, HashMap<u64, UnboundedSender<Value>>>,
    presence: HashMap<String, String>,
    next_id: u64,
}

/// Tracks open sockets per account, their presence and local delivery.
#[derive(Default)]
pub struct Hub {
    inner: Mutex<HubInner>,
}

impl Hub {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HubInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Adds one socket. The bool is true when it is the account's first one.
    pub fn register(&self, user_id: &str, sender: UnboundedSender<Value>) -> (u64, bool) {
        let mut inner = self.lock();
        inner.next_id += 1;
        let id = inner.next_id;
        let set = inner.sockets.entry(user_id.to_string()).or_default();
        let first = set.is_empty();
        set.insert(id, sender);
        (id, first)
    }

    /// Removes one socket. The bool is true when it was the account's last one.
    pub fn unregister(&self, user_id: &str, connection_id: u64) -> bool {
        let mut inner = self.lock();
        let Some(set) = inner.sockets.get_mut(user_id) else {
            return true;
        };
        set.remove(&connection_id);
        if set.is_empty() {
            inner.sockets.remove(user_id);
            inner.presence.remove(user_id);
            true
        } else {
            false
        }
    }

    pub fn has_sockets(&self, user_id: &str) -> bool {
        self.lock().sockets.contains_key(user_id)
    }

    pub fn online_user_count(&self) -> usize {
        self.lock().sockets.len()
    }

    /// Sets the custom presence while a socket is open.
    pub fn set_presence(&self, user_id: &str, status: &str) {
        self.lock()
            .presence
            .insert(user_id.to_string(), status.to_string());
    }

    /// Node `getPresence`: saved custom status, else online when connected.
    pub fn get_presence(&self, user_id: &str) -> String {
        let inner = self.lock();
        if let Some(status) = inner.presence.get(user_id) {
            return status.clone();
        }
        if inner.sockets.contains_key(user_id) {
            "online".to_string()
        } else {
            "offline".to_string()
        }
    }

    /// Node `presenceSnapshot`: local online users from the given id list.
    pub fn presence_snapshot(&self, user_ids: &[String], at: u64) -> Vec<Value> {
        let inner = self.lock();
        user_ids
            .iter()
            .filter(|id| inner.sockets.contains_key(*id))
            .map(|id| {
                let status = inner
                    .presence
                    .get(id)
                    .cloned()
                    .unwrap_or_else(|| "online".to_string());
                json!({ "userId": id, "status": status, "at": at, "stale": false })
            })
            .collect()
    }

    fn deliver_on(inner: &HubInner, ids: &[String], payload: &Value, skip: Option<u64>) -> usize {
        let mut sent = 0;
        let mut seen: Vec<&str> = Vec::new();
        for id in ids {
            if seen.contains(&id.as_str()) {
                continue;
            }
            seen.push(id.as_str());
            let Some(set) = inner.sockets.get(id) else {
                continue;
            };
            for (connection_id, sender) in set {
                if Some(*connection_id) == skip {
                    continue;
                }
                if sender.send(payload.clone()).is_ok() {
                    sent += 1;
                }
            }
        }
        sent
    }

    /// Sends one payload to every socket of one account.
    pub fn send_to_user(&self, user_id: &str, payload: &Value) -> usize {
        let inner = self.lock();
        Self::deliver_on(&inner, &[user_id.to_string()], payload, None)
    }

    /// Sends one payload to every socket of each listed account.
    pub fn send_to_users(&self, user_ids: &[String], payload: &Value) -> usize {
        let inner = self.lock();
        Self::deliver_on(&inner, user_ids, payload, None)
    }

    /// Sends to all sockets except one connection (used for typing echoes).
    pub fn send_to_users_except(
        &self,
        user_ids: &[String],
        payload: &Value,
        connection_id: u64,
    ) -> usize {
        let inner = self.lock();
        Self::deliver_on(&inner, user_ids, payload, Some(connection_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    #[test]
    fn register_and_last_socket_drive_presence() {
        let hub = Hub::new();
        let (tx, _rx) = mpsc::unbounded_channel();
        let (first_id, first) = hub.register("u1", tx);
        assert!(first);
        assert!(hub.has_sockets("u1"));
        assert_eq!(hub.get_presence("u1"), "online");
        let (tx2, _rx2) = mpsc::unbounded_channel();
        let (second_id, second) = hub.register("u1", tx2);
        assert!(!second);
        hub.set_presence("u1", "dnd");
        assert_eq!(hub.get_presence("u1"), "dnd");
        assert!(!hub.unregister("u1", first_id));
        assert_eq!(hub.get_presence("u1"), "dnd");
        assert!(hub.unregister("u1", second_id));
        assert_eq!(hub.get_presence("u1"), "offline");
    }

    #[test]
    fn delivery_reaches_every_socket_of_the_target() {
        let hub = Hub::new();
        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        hub.register("u1", tx1);
        hub.register("u1", tx2);
        let payload = json!({ "type": "presence", "userId": "u1", "status": "online" });
        assert_eq!(hub.send_to_user("u1", &payload), 2);
        assert_eq!(rx1.try_recv().expect("first socket"), payload);
        assert_eq!(rx2.try_recv().expect("second socket"), payload);
    }

    #[test]
    fn snapshot_only_lists_local_online_users() {
        let hub = Hub::new();
        let (tx, _rx) = mpsc::unbounded_channel();
        hub.register("u1", tx);
        let ids = vec!["u1".to_string(), "u2".to_string()];
        let snapshot = hub.presence_snapshot(&ids, 500);
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0]["userId"], "u1");
        assert_eq!(snapshot[0]["status"], "online");
        assert_eq!(snapshot[0]["at"], 500);
        assert_eq!(snapshot[0]["stale"], false);
    }
}
