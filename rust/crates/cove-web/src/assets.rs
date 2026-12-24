//! Static CSS and JavaScript served by the Rust web UI crate.

pub const APP_CSS: &str = include_str!("../static/app.css");
pub const APP_JS: &str = include_str!("../static/app.js");
/// LiveKit browser SDK (Apache-2.0, see `static/livekit-client.LICENSE`).
/// Loaded only when the server has SFU voice configured.
pub const LIVEKIT_JS: &str = include_str!("../static/livekit-client.js");
