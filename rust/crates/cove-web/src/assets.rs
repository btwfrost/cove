//! Static CSS and JavaScript served by the Rust web UI crate.

pub const APP_CSS: &str = include_str!("../static/app.css");
pub const APP_JS: &str = include_str!("../static/app.js");
/// Operator inbox page assets. The API still checks the operator account.
pub const ADMIN_CSS: &str = include_str!("../static/admin.css");
pub const ADMIN_JS: &str = include_str!("../static/admin.js");
/// LiveKit browser SDK (Apache-2.0, see `static/livekit-client.LICENSE`).
/// Loaded only when the server has SFU voice configured.
pub const LIVEKIT_JS: &str = include_str!("../static/livekit-client.js");
