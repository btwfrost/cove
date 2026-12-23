//! Shared request and response types for the Rust Cove services.
//!
//! These are the Phase 0 types. Their camelCase field names match the live
//! Node API for the routes built so far; they are not the full API contract
//! yet. Later phases add the remaining fields and event types.

use serde::{Deserialize, Serialize};

/// Answer for `GET /api/status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusResponse {
    pub ok: bool,
    pub version: String,
    pub region: Option<String>,
    pub region_name: Option<String>,
    pub uptime_seconds: u64,
    pub database: String,
    pub checked_at: u64,
}

/// Answer for `GET /api/health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthResponse {
    pub ok: bool,
}

/// Answer for `GET /api/push/key`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushKeyResponse {
    pub enabled: bool,
    pub public_key: Option<String>,
}

/// Error body used by JSON API routes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiError {
    pub error: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_uses_the_same_camel_case_fields_as_the_node_api() {
        let status = StatusResponse {
            ok: true,
            version: "0.1.0".to_string(),
            region: Some("lhr".to_string()),
            region_name: Some("London".to_string()),
            uptime_seconds: 12,
            database: "up".to_string(),
            checked_at: 1_700_000_000_000,
        };
        let json = serde_json::to_value(&status).expect("status serializes");
        assert_eq!(json["ok"], true);
        assert_eq!(json["version"], "0.1.0");
        assert_eq!(json["uptimeSeconds"], 12);
        assert_eq!(json["regionName"], "London");
        assert_eq!(json["database"], "up");
        assert_eq!(json["checkedAt"], 1_700_000_000_000_u64);
        let back: StatusResponse = serde_json::from_value(json).expect("status reads back");
        assert_eq!(back, status);
    }

    #[test]
    fn push_key_returns_null_when_push_is_off_like_the_node_api() {
        let off = PushKeyResponse {
            enabled: false,
            public_key: None,
        };
        let json = serde_json::to_value(&off).expect("push key serializes");
        assert_eq!(
            json,
            serde_json::json!({ "enabled": false, "publicKey": null })
        );

        let on = PushKeyResponse {
            enabled: true,
            public_key: Some("test-key".to_string()),
        };
        let json = serde_json::to_value(&on).expect("push key serializes");
        assert_eq!(
            json,
            serde_json::json!({ "enabled": true, "publicKey": "test-key" })
        );
    }
}
