use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

const TRAY_ID: &str = "aiming-cookie-main";
const OPEN_MENU_ID: &str = "open-main-window";
const EXIT_MENU_ID: &str = "exit-application";

pub(crate) fn install<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    app.manage(Mutex::new(false));

    let open_item = MenuItem::with_id(
        app,
        OPEN_MENU_ID,
        "显示主窗口 / Show window",
        true,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let exit_item = MenuItem::with_id(
        app,
        EXIT_MENU_ID,
        "退出 / Exit",
        true,
        None::<&str>,
    )?;
    let menu = Menu::with_items(app, &[&open_item, &separator, &exit_item])?;
    let icon = tauri::include_image!("icons/icon.png");

    let tray = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN_MENU_ID => show_main_window(app),
            EXIT_MENU_ID => request_exit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(event, TrayIconEvent::DoubleClick { .. }) {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    tray.set_visible(false)?;

    Ok(())
}

pub(crate) fn set_close_to_tray<R: Runtime>(
    app: &AppHandle<R>,
    enabled: bool,
) -> Result<(), &'static str> {
    let state = app
        .try_state::<Mutex<bool>>()
        .ok_or("tray.preference_unavailable")?;
    let mut current = state.lock().map_err(|_| "tray.preference_lock_failed")?;
    match app.tray_by_id(TRAY_ID) {
        Some(tray) => tray
            .set_visible(enabled)
            .map_err(|_| "tray.visibility_failed")?,
        None if enabled => return Err("tray.unavailable"),
        None => {}
    }
    *current = enabled;
    Ok(())
}

pub(crate) fn close_to_tray_enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<Mutex<bool>>()
        .and_then(|state| state.lock().ok().map(|enabled| *enabled))
        .unwrap_or(false)
}

fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        crate::dlog!("tray: main window is unavailable");
        return;
    };
    if let Err(error) = window.show() {
        crate::dlog!("tray: failed to show main window: {error}");
        return;
    }
    if let Err(error) = window.set_focus() {
        crate::dlog!("tray: failed to focus main window: {error}");
    }
}

fn request_exit<R: Runtime>(app: &AppHandle<R>) {
    let previous_enabled = app.try_state::<Mutex<bool>>().and_then(|state| {
        let mut enabled = state.lock().ok()?;
        let previous = *enabled;
        *enabled = false;
        Some(previous)
    });
    let Some(window) = app.get_webview_window("main") else {
        restore_close_to_tray(app, previous_enabled);
        crate::dlog!("tray: main window is unavailable for exit");
        return;
    };
    if let Err(error) = window.close() {
        restore_close_to_tray(app, previous_enabled);
        crate::dlog!("tray: failed to close main window for exit: {error}");
    }
}

fn restore_close_to_tray<R: Runtime>(app: &AppHandle<R>, enabled: Option<bool>) {
    let (Some(enabled), Some(state)) = (enabled, app.try_state::<Mutex<bool>>()) else {
        return;
    };
    if let Ok(mut current) = state.lock() {
        *current = enabled;
    };
}
