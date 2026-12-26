// 배포판에서 검은 콘솔 창이 뜨지 않게 한다
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(any(windows, target_os = "macos"))]
    if first_dodo_lib::vst_host::main() {
        return;
    }
    first_dodo_lib::run();
}
