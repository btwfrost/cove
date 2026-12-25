#![cfg_attr(
    all(windows, feature = "gui", not(debug_assertions)),
    windows_subsystem = "windows"
)]

fn main() {
    #[cfg(all(windows, feature = "gui"))]
    {
        cove_desktop::app::run();
    }
    #[cfg(not(all(windows, feature = "gui")))]
    {
        eprintln!(
            "Cove desktop GUI is built for Windows with `cargo run -p cove-desktop --features gui`. \
             The Electron app in desktop/ is still the production desktop client."
        );
    }
}
