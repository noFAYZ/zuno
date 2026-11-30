// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "windows")]
fn set_windows_app_identity() {
    use windows::{core::w, Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID};

    if let Err(error) =
        unsafe { SetCurrentProcessExplicitAppUserModelID(w!("com.zuno.desktop")) }
    {
        eprintln!("[internal][tauri][warn] unable to set Windows AppUserModelID: {error}");
    }
}

fn main() {
    #[cfg(target_os = "windows")]
    set_windows_app_identity();

    // Some dev setups enable WebView2 "Visual Diagnostics" via environment variables,
    // which shows an annoying size/diagnostics label overlay in the top-left.
    // Ensure the app never inherits that overlay.
    std::env::remove_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS");

    #[cfg(target_os = "linux")]
    {
        // Widen explicit sync suppression to all non-Hyprland Wayland sessions on NVIDIA (#140, #280210).
        // Disabling explicit sync avoids Error 71 while keeping DMA-BUF hardware acceleration active.
        let is_hyprland = std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some();
        let is_wayland = webkit2gtk_nvidia_quirk::is_wayland_session();

        let disable_nv_sync = is_wayland
            && !is_hyprland
            && webkit2gtk_nvidia_quirk::is_primary_gpu_nvidia();

        let options = webkit2gtk_nvidia_quirk::ApplyWorkaroundOptions::default()
            .force_disable_nv_explicit_sync(disable_nv_sync);
        webkit2gtk_nvidia_quirk::apply_workaround_with_options(options);
    }

    zuno_lib::run()
}
