use std::collections::BTreeSet;
use std::sync::{Mutex, OnceLock};

static PARKED_LABELS: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();

fn parked_labels() -> &'static Mutex<BTreeSet<String>> {
    PARKED_LABELS.get_or_init(|| Mutex::new(BTreeSet::new()))
}

pub(crate) fn is_background_parked(label: &str) -> bool {
    parked_labels()
        .lock()
        .map(|labels| labels.contains(label))
        .unwrap_or(false)
}

pub(crate) fn forget_parked_window(label: &str) {
    if let Ok(mut labels) = parked_labels().lock() {
        labels.remove(label);
    }
}

fn mark_parked_window(label: &str) {
    if let Ok(mut labels) = parked_labels().lock() {
        labels.insert(label.to_string());
    }
}

/// Disables macOS App Nap so background WebViews and message pumps stay responsive.
pub(crate) fn disable_macos_app_nap() {
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            let reason = NSString::from_str(
                "Keep WhatsApp sync and Muse background webviews responsive",
            );
            let options = NSActivityOptions::UserInitiatedAllowingIdleSystemSleep
                | NSActivityOptions::LatencyCritical;
            let activity = NSProcessInfo::processInfo()
                .beginActivityWithOptions_reason(options, &reason);
            // Intentionally leak the activity assertion for the lifetime of the process.
            std::mem::forget(activity);
        });
    }
}

#[cfg(target_os = "macos")]
fn apply_macos_background_parking(ns_win: &objc2_app_kit::NSWindow) {
    use objc2_app_kit::NSWindowCollectionBehavior;
    // Keep alpha strictly > 0.0 so macOS WindowServer treats the window as non-occluded
    // and WebKit completes React/Hatch hydration while remaining visually invisible.
    ns_win.setAlphaValue(0.005);
    ns_win.setHasShadow(false);
    ns_win.setIgnoresMouseEvents(true);
    ns_win.setExcludedFromWindowsMenu(true);
    ns_win.setCanHide(false);
    ns_win.setCollectionBehavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::Stationary
            | NSWindowCollectionBehavior::IgnoresCycle
            | NSWindowCollectionBehavior::Transient,
    );
    ns_win.orderBack(None);
}

#[cfg(target_os = "macos")]
fn reset_macos_foreground_window(ns_win: &objc2_app_kit::NSWindow) {
    use objc2_app_kit::NSWindowCollectionBehavior;
    ns_win.setAlphaValue(1.0);
    ns_win.setHasShadow(true);
    ns_win.setIgnoresMouseEvents(false);
    ns_win.setExcludedFromWindowsMenu(false);
    ns_win.setCanHide(true);
    ns_win.setCollectionBehavior(NSWindowCollectionBehavior::Default);
}

/// Parks a background Muse window into stealth compositor mode on macOS without hiding it.
pub(crate) fn park_background_window(window: &tauri::WebviewWindow) {
    disable_macos_app_nap();
    #[cfg(target_os = "macos")]
    {
        mark_parked_window(window.label());
        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(ptr) = win.ns_window() {
                if !ptr.is_null() {
                    let ns_win = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
                    apply_macos_background_parking(ns_win);
                }
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
}

/// Restores a Muse window to normal foreground visibility and focus.
pub(crate) fn restore_foreground_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    forget_parked_window(window.label());
    #[cfg(target_os = "macos")]
    {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(ptr) = win.ns_window() {
                    if !ptr.is_null() {
                        let ns_win = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
                        reset_macos_foreground_window(ns_win);
                    }
                }
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            })
            .map_err(|error| error.to_string())?;
        return Ok(());
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.show().map_err(|error| error.to_string())?;
        window.unminimize().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        Ok(())
    }
}

/// Parks a Muse window in the background on macOS or hides it on other platforms.
pub(crate) fn hide_or_park_window(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    park_background_window(window);
    #[cfg(not(target_os = "macos"))]
    let _ = window.hide();
}

/// Re-applies macOS stealth window ordering when retrying a stalled background connection.
pub(crate) fn wake_if_background_parked(webview: &tauri::Webview) {
    #[cfg(target_os = "macos")]
    {
        let win = webview.window();
        if is_background_parked(win.label()) {
            let win_for_thread = win.clone();
            let _ = win.run_on_main_thread(move || {
                if let Ok(ptr) = win_for_thread.ns_window() {
                    if !ptr.is_null() {
                        let ns_win = unsafe { &*(ptr as *const objc2_app_kit::NSWindow) };
                        apply_macos_background_parking(ns_win);
                    }
                }
            });
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = webview;
}

/// Decides whether a failed unsubmitted background Muse window should be destroyed and recreated.
pub(crate) fn should_recycle_stalled_window(
    error: &str,
    may_have_submitted: bool,
    background_only: bool,
) -> bool {
    if may_have_submitted || !background_only {
        return false;
    }
    error.contains("Muse 后台连接超时")
        || error.contains("Muse 网页响应超时")
        || error.contains("Muse 自动重连失败")
}

/// Decides whether a failed unsubmitted background Muse window stuck on login should be destroyed.
pub(crate) fn should_recycle_unauthenticated_background_window(
    error: &str,
    may_have_submitted: bool,
    background_only: bool,
) -> bool {
    if may_have_submitted || !background_only {
        return false;
    }
    error.contains("请先登录 Muse 网页版")
        || error.contains("请先在 Muse 窗口完成登录")
        || error.contains("请在 Muse 窗口完成登录")
        || error.contains("Muse 当前需要登录")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parked_label_tracking_marks_and_forgets_windows() {
        let label = format!("muse-web-test-{}", uuid::Uuid::new_v4());
        assert!(!is_background_parked(&label));
        mark_parked_window(&label);
        assert!(is_background_parked(&label));
        forget_parked_window(&label);
        assert!(!is_background_parked(&label));
    }

    #[test]
    fn stalled_window_recycling_guards_submitted_and_foreground_windows() {
        assert!(should_recycle_stalled_window(
            "Muse 后台连接超时：Muse 正在恢复后台连接，请稍候",
            false,
            true
        ));
        assert!(should_recycle_stalled_window(
            "Muse 网页响应超时",
            false,
            true
        ));
        assert!(should_recycle_stalled_window(
            "Muse 自动重连失败",
            false,
            true
        ));
        assert!(!should_recycle_stalled_window(
            "Muse 后台连接超时：Muse 正在恢复后台连接，请稍候",
            true,
            true
        ));
        assert!(!should_recycle_stalled_window(
            "Muse 后台连接超时：Muse 正在恢复后台连接，请稍候",
            false,
            false
        ));
        assert!(!should_recycle_stalled_window(
            "请先在 Muse 窗口完成登录",
            false,
            true
        ));
    }

    #[test]
    fn unauthenticated_background_window_recycling_only_targets_unsubmitted_hidden_login_errors() {
        for message in [
            "请先登录 Muse 网页版",
            "请先在 Muse 窗口完成登录",
            "请在 Muse 窗口完成登录",
            "Muse 当前需要登录，请在 AI 设置中打开 Muse 完成登录",
        ] {
            assert!(should_recycle_unauthenticated_background_window(
                message, false, true
            ));
            assert!(!should_recycle_unauthenticated_background_window(
                message, true, true
            ));
            assert!(!should_recycle_unauthenticated_background_window(
                message, false, false
            ));
        }
        assert!(!should_recycle_unauthenticated_background_window(
            "Muse 网页提示额度不足，请在 Muse 窗口查看",
            false,
            true
        ));
    }
}
