//! Shared request and response types for the Rust Cove services.
//!
//! These are the Phase 0 and Phase 1 account types. Their camelCase field
//! names match the live Node API for the routes built so far; they are not the
//! full API contract yet. Later phases add the remaining fields and event types.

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

/// Public configuration for `GET /api/config`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigResponse {
    pub turnstile_site_key: String,
    pub site_origin: Option<String>,
    pub support_email: String,
    pub operator_name: String,
    pub email_signup: bool,
    pub desktop_version: String,
    pub desktop_minimum: String,
    pub download_url: String,
    pub rust_desktop_version: String,
    pub rust_download_url: String,
    pub desktop_outdated: bool,
}

/// A Discord-style custom status, or `null` in the account object when unset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomStatus {
    pub text: String,
    pub emoji: Option<String>,
}

/// Signed-in account answer for `GET /api/me`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeResponse {
    pub user: AccountUser,
}

/// The signed-in account object from the live Node `/api/me` route.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountUser {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_color: String,
    pub status: String,
    pub tag: String,
    pub accent: Option<String>,
    pub bio: Option<String>,
    pub custom_status: Option<CustomStatus>,
    pub avatar_url: Option<String>,
    pub banner_url: Option<String>,
    pub background_url: Option<String>,
    pub two_factor_enabled: bool,
    pub email: Option<String>,
    pub plan: String,
    pub plan_renews_at: Option<i64>,
    pub stripe_customer_id: Option<String>,
    pub stripe_subscription_id: Option<String>,
    pub onboarding_dismissed: bool,
    pub email_verified: bool,
    pub pending_email: Option<String>,
}

/// Public user shape sent by login and other API answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicUser {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub avatar_color: String,
    pub status: String,
    pub tag: String,
    pub accent: Option<String>,
    pub bio: Option<String>,
    pub custom_status: Option<CustomStatus>,
    pub avatar_url: Option<String>,
    pub banner_url: Option<String>,
    pub background_url: Option<String>,
    pub is_bot: bool,
    pub plan: String,
}

/// Answer for `POST /api/auth/login`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LoginResponse {
    User {
        user: Box<PublicUser>,
    },
    TwoFactor {
        #[serde(rename = "twoFactor")]
        two_factor: bool,
        challenge: String,
    },
    VerifyEmail {
        #[serde(rename = "verifyEmail")]
        verify_email: bool,
        username: String,
        email: String,
    },
}

/// Small success body, used by logout and other write routes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OkResponse {
    pub ok: bool,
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

    #[test]
    fn config_uses_the_node_camel_case_fields() {
        let config = ConfigResponse {
            turnstile_site_key: String::new(),
            site_origin: None,
            support_email: "support@covevoice.com".to_string(),
            operator_name: "the operator".to_string(),
            email_signup: false,
            desktop_version: "1.0.20".to_string(),
            desktop_minimum: "1.0.11".to_string(),
            download_url: "/download/windows".to_string(),
            rust_desktop_version: "1.0.33".to_string(),
            rust_download_url: "/download/rust".to_string(),
            desktop_outdated: false,
        };
        let json = serde_json::to_value(&config).expect("config serializes");
        assert_eq!(
            json,
            serde_json::json!({
                "turnstileSiteKey": "",
                "siteOrigin": null,
                "supportEmail": "support@covevoice.com",
                "operatorName": "the operator",
                "emailSignup": false,
                "desktopVersion": "1.0.20",
                "desktopMinimum": "1.0.11",
                "downloadUrl": "/download/windows",
                "rustDesktopVersion": "1.0.33",
                "rustDownloadUrl": "/download/rust",
                "desktopOutdated": false
            })
        );
        let back: ConfigResponse = serde_json::from_value(json).expect("config reads back");
        assert_eq!(back, config);
    }

    #[test]
    fn account_user_uses_the_node_me_fields_and_nulls() {
        let response = MeResponse {
            user: AccountUser {
                id: "u1".to_string(),
                username: "ada".to_string(),
                display_name: "Ada".to_string(),
                avatar_color: "#123456".to_string(),
                status: "online".to_string(),
                tag: "1234".to_string(),
                accent: None,
                bio: None,
                custom_status: Some(CustomStatus {
                    text: "Heads down".to_string(),
                    emoji: None,
                }),
                avatar_url: Some("/api/media/a1".to_string()),
                banner_url: None,
                background_url: None,
                two_factor_enabled: false,
                email: Some("ada@example.test".to_string()),
                plan: "free".to_string(),
                plan_renews_at: None,
                stripe_customer_id: None,
                stripe_subscription_id: None,
                onboarding_dismissed: false,
                email_verified: true,
                pending_email: None,
            },
        };
        let json = serde_json::to_value(&response).expect("me serializes");
        let user = &json["user"];
        assert_eq!(user["displayName"], "Ada");
        assert_eq!(
            user["customStatus"],
            serde_json::json!({ "text": "Heads down", "emoji": null })
        );
        assert_eq!(user["twoFactorEnabled"], false);
        assert_eq!(user["emailVerified"], true);
        assert_eq!(user["pendingEmail"], serde_json::Value::Null);
        assert!(user.get("display_name").is_none());
        assert!(user.get("two_factor_enabled").is_none());
        let back: MeResponse = serde_json::from_value(json).expect("me reads back");
        assert_eq!(back, response);
    }

    #[test]
    fn login_responses_use_the_node_variant_fields() {
        let user = PublicUser {
            id: "u1".to_string(),
            username: "ada".to_string(),
            display_name: "Ada".to_string(),
            avatar_color: "#123456".to_string(),
            status: "online".to_string(),
            tag: "1234".to_string(),
            accent: None,
            bio: None,
            custom_status: None,
            avatar_url: None,
            banner_url: None,
            background_url: None,
            is_bot: false,
            plan: "pro".to_string(),
        };
        let success = LoginResponse::User {
            user: Box::new(user),
        };
        let json = serde_json::to_value(&success).expect("login user serializes");
        assert_eq!(json["user"]["isBot"], false);
        assert_eq!(json["user"]["plan"], "pro");
        assert_eq!(
            serde_json::to_value(LoginResponse::TwoFactor {
                two_factor: true,
                challenge: "abc".to_string(),
            })
            .expect("2fa serializes"),
            serde_json::json!({ "twoFactor": true, "challenge": "abc" })
        );
        assert_eq!(
            serde_json::to_value(LoginResponse::VerifyEmail {
                verify_email: true,
                username: "ada".to_string(),
                email: "ada@example.test".to_string(),
            })
            .expect("verify email serializes"),
            serde_json::json!({
                "verifyEmail": true,
                "username": "ada",
                "email": "ada@example.test"
            })
        );
    }
}
