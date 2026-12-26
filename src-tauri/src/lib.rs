#[cfg(not(target_os = "android"))]
mod midi;
mod store;
#[cfg(windows)]
mod asio;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod au;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod core_audio;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod host_apple;
#[cfg(target_os = "ios")]
mod host_ios;
#[cfg(target_os = "macos")]
mod host_mac;
#[cfg(windows)]
mod host_win;
#[cfg(any(windows, target_os = "macos", target_os = "ios"))]
mod vst;
#[cfg(any(windows, target_os = "macos", target_os = "ios"))]
pub mod vst_host;
#[cfg(any(windows, target_os = "macos", target_os = "ios"))]
mod vst_plugin;

use std::sync::Mutex;

/// 네이티브 MIDI를 시작한다. 지원하지 않는 플랫폼이면 false.
#[tauri::command]
fn midi_start(app: tauri::AppHandle) -> bool {
    #[cfg(not(target_os = "android"))]
    {
        midi::start(app);
        true
    }
    #[cfg(target_os = "android")]
    {
        let _ = app;
        false
    }
}

/// 작업 표시줄을 뺀 화면 안에 창을 맞춰 가운데 놓는다. 자리를 잡은 뒤에 보여 주어 깜빡이지 않게 한다.
#[cfg(desktop)]
fn place(w: &tauri::WebviewWindow) -> tauri::Result<()> {
    let monitor = w.current_monitor()?.or(w.primary_monitor()?);
    if let Some(m) = monitor {
        let area = m.work_area();
        let (outer, inner) = (w.outer_size()?, w.inner_size()?);
        let frame = (outer.width.saturating_sub(inner.width), outer.height.saturating_sub(inner.height));
        let width = outer.width.min(area.size.width);
        let height = outer.height.min(area.size.height);
        w.set_size(tauri::PhysicalSize::new(width.saturating_sub(frame.0), height.saturating_sub(frame.1)))?;
        let x = area.position.x + (area.size.width - width) as i32 / 2;
        let y = area.position.y + (area.size.height - height) as i32 / 2;
        w.set_position(tauri::PhysicalPosition::new(x, y))?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        use tauri::Manager;
        // 반드시 첫 플러그인이어야 한다: 두 번째 실행은 이미 떠 있는 창을 앞으로 가져온다
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }));
    }
    builder
        .plugin(tauri_plugin_opener::init())
        .setup(|_app| {
            #[cfg(desktop)]
            {
                use tauri::Manager;
                if let Some(w) = _app.get_webview_window("main") {
                    let _ = place(&w); // 화면 정보를 못 얻어도 창은 띄운다
                    w.show()?;
                }
            }
            Ok(())
        })
        .manage(store::Lock(Mutex::new(())))
        .invoke_handler(tauri::generate_handler![
            midi_start,
            store::load_all,
            store::save_progress,
            store::save_song,
            store::delete_song,
            #[cfg(any(windows, target_os = "macos", target_os = "ios"))]
            vst::vst_list,
            #[cfg(any(windows, target_os = "macos", target_os = "ios"))]
            vst::vst_open,
            #[cfg(any(windows, target_os = "macos", target_os = "ios"))]
            vst::vst_close,
            #[cfg(any(windows, target_os = "macos", target_os = "ios"))]
            vst::vst_send,
            #[cfg(any(windows, target_os = "macos", target_os = "ios"))]
            vst::vst_live
        ])
        .run(tauri::generate_context!())
        .expect("앱을 시작하지 못했습니다");
}
