//! Main window placement: restored from the data file, or sized to fit the
//! screen on first start, and saved again when the window closes.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent};

use crate::AppState;

/// Saved in the data file under "window". Physical pixels; the size is the
/// inner (content) size. `x`/`y`/`width`/`height` are the normal bounds,
/// kept even while the window is maximized.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

/// First start: the window takes this share of the screen's work area in
/// each direction, centred, leaving a 20% margin on all four sides.
const SHARE: f64 = 0.6;
/// Never smaller than this (logical pixels; matches minWidth/minHeight).
const MIN_SIZE: (f64, f64) = (800.0, 500.0);

/// Last normal (not maximized, not minimized) bounds, tracked while running.
#[derive(Default)]
pub struct Tracker(Mutex<Option<WindowState>>);

/// Places the window before it is shown, then shows it.
pub fn restore(window: &WebviewWindow) {
    let saved = window.state::<AppState>().store.window_state();
    let monitors = window.available_monitors().unwrap_or_default();

    let areas: Vec<Area> = monitors.iter().map(area).collect();
    // Older versions could save the maximized bounds as the normal ones: then
    // un-maximizing would give a full-screen window, so use the default size.
    let usable = |s: &WindowState| fits_on_screen(s, &areas) && !areas.iter().any(|a| fills_area(s.x, s.y, s.width, a));
    match saved.filter(usable) {
        Some(s) => {
            let _ = window.set_size(PhysicalSize::new(s.width, s.height));
            let _ = window.set_position(PhysicalPosition::new(s.x, s.y));
            remember(window, s);
            if s.maximized {
                let _ = window.maximize();
            }
        }
        None => {
            let monitor = window.primary_monitor().ok().flatten().or_else(|| monitors.first().cloned());
            if let Some(m) = monitor {
                let s = default_placement(area(&m), m.scale_factor());
                let _ = window.set_size(PhysicalSize::new(s.width, s.height));
                let _ = window.set_position(PhysicalPosition::new(s.x, s.y));
                remember(window, s);
                if saved.is_some_and(|s| s.maximized) {
                    let _ = window.maximize();
                }
            }
        }
    }
    let _ = window.show();
    let _ = window.set_focus();
}

/// Keeps the tracker current and saves the state when the window closes.
pub fn on_event(window: &tauri::Window, event: &WindowEvent) {
    let Some(webview) = window.get_webview_window(window.label()) else { return };
    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            let maximized = webview.is_maximized().unwrap_or(false);
            let minimized = webview.is_minimized().unwrap_or(false);
            if !maximized && !minimized {
                if let (Ok(pos), Ok(size)) = (webview.outer_position(), webview.inner_size()) {
                    // While maximizing, Windows reports the new bounds before the
                    // window counts as maximized: never take a full-screen rect
                    // as the normal size.
                    let full = webview.current_monitor().ok().flatten().is_some_and(|m| {
                        let outer = webview.outer_size().map(|o| o.width).unwrap_or(size.width);
                        fills_area(pos.x, pos.y, outer, &area(&m))
                    });
                    if size.width > 0 && size.height > 0 && !full {
                        remember(&webview, WindowState { x: pos.x, y: pos.y, width: size.width, height: size.height, maximized: false });
                    }
                }
            }
        }
        WindowEvent::CloseRequested { .. } => save(&webview),
        _ => {}
    }
}

fn remember(window: &WebviewWindow, s: WindowState) {
    if let Ok(mut last) = window.state::<Tracker>().0.lock() {
        *last = Some(WindowState { maximized: false, ..s });
    }
}

fn save(window: &WebviewWindow) {
    let Some(mut s) = window.state::<Tracker>().0.lock().ok().and_then(|l| *l) else { return };
    s.maximized = window.is_maximized().unwrap_or(false);
    let _ = window.state::<AppState>().store.save_window_state(s);
}

/// A monitor's work area (without the taskbar): x, y, width, height.
type Area = (i32, i32, u32, u32);

fn area(m: &Monitor) -> Area {
    let a = m.work_area();
    (a.position.x, a.position.y, a.size.width, a.size.height)
}

/// True when a window at (x, y) this wide covers a monitor's whole work area
/// from its top-left corner: how a maximized window looks (Windows puts it a
/// few pixels outside the edges).
fn fills_area(x: i32, y: i32, width: u32, &(ax, ay, aw, _): &Area) -> bool {
    // 32px slack: the inner width leaves out the window borders.
    x <= ax && y <= ay && x + width as i32 + 32 >= ax + aw as i32
}

/// True when the title bar area is on some screen, so the window can be
/// grabbed (a monitor may have been unplugged since it was saved).
fn fits_on_screen(s: &WindowState, areas: &[Area]) -> bool {
    if s.width < 200 || s.height < 150 {
        return false;
    }
    // A strip along the top of the window, where the title bar is.
    let (left, right, top, bottom) = (s.x + 40, s.x + s.width as i32 - 40, s.y, s.y + 30);
    areas.iter().any(|&(ml, mt, mw, mh)| {
        let (mr, mb) = (ml + mw as i32, mt + mh as i32);
        left.max(ml) + 100 <= right.min(mr) && top.max(mt) < bottom.min(mb)
    })
}

/// SHARE of the work area (but not below MIN_SIZE or above the area), centred.
fn default_placement((ax, ay, aw, ah): Area, scale: f64) -> WindowState {
    let fit = |share: f64, min: f64, avail: u32| ((avail as f64 * share) as u32).max((min * scale) as u32).min(avail);
    let width = fit(SHARE, MIN_SIZE.0, aw);
    let height = fit(SHARE, MIN_SIZE.1, ah);
    WindowState {
        x: ax + (aw.saturating_sub(width) / 2) as i32,
        y: ay + (ah.saturating_sub(height) / 2) as i32,
        width,
        height,
        maximized: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LAPTOP: Area = (0, 0, 1920, 1032); // 1080p minus the taskbar

    #[test]
    fn first_start_is_centred_with_margins() {
        // 60% of 2560x1400: 20% margin on each side.
        let s = default_placement((0, 0, 2560, 1400), 1.0);
        assert_eq!((s.x, s.y, s.width, s.height), (512, 280, 1536, 840));
        // A second monitor to the right: centred on that one.
        let s = default_placement((1920, 0, 2560, 1400), 1.0);
        assert_eq!(s.x, 1920 + 512);
        // 1080p at 150%: 60% would be under the minimum height, so it grows.
        let s = default_placement(LAPTOP, 1.5);
        assert_eq!((s.width, s.height), (1200, 750));
        assert_eq!((s.x, s.y), (360, 141));
        // Never bigger than the screen.
        let s = default_placement((0, 0, 1000, 600), 2.0);
        assert_eq!((s.width, s.height), (1000, 600));
    }

    #[test]
    fn saved_place_is_used_only_when_reachable() {
        let ok = WindowState { x: 100, y: 50, width: 1200, height: 700, maximized: false };
        assert!(fits_on_screen(&ok, &[LAPTOP]));
        // Saved on a second monitor to the right that is now unplugged.
        let gone = WindowState { x: 2200, ..ok };
        assert!(!fits_on_screen(&gone, &[LAPTOP]));
        assert!(fits_on_screen(&gone, &[LAPTOP, (1920, 0, 2560, 1400)]));
        // Title bar above the top of the screen.
        assert!(!fits_on_screen(&WindowState { y: -200, ..ok }, &[LAPTOP]));
        // Nonsense sizes.
        assert!(!fits_on_screen(&WindowState { width: 0, ..ok }, &[LAPTOP]));
    }

    #[test]
    fn maximized_bounds_are_recognised() {
        // What a maximized 1080p window reports: just outside the work area.
        assert!(fills_area(-11, -11, 1942, &LAPTOP));
        assert!(fills_area(-11, -11, 1920, &LAPTOP)); // inner width, as older versions saved it
        // A normal window, even a big one, is not.
        assert!(!fills_area(100, 50, 1200, &LAPTOP));
        assert!(!fills_area(0, 0, 1600, &LAPTOP));
        // Maximized on the second monitor.
        assert!(fills_area(1909, -11, 2582, &(1920, 0, 2560, 1400)));
        assert!(!fills_area(1909, -11, 2582, &LAPTOP));
    }
}
