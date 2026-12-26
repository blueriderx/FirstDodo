//! 연결된 모든 MIDI 입력을 열어 화면으로 보낸다. 꽂고 빼는 것은 1초마다 확인한다.
//! 이벤트: "midi" { t: 시작 후 ms, data: [상태, 값, 값] }, "midi-devices" { names, busy }
use midir::{Ignore, MidiInput, MidiInputConnection};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

static STARTED: AtomicBool = AtomicBool::new(false);
static ANNOUNCE: AtomicBool = AtomicBool::new(false);
const CLIENT: &str = "FirstDodo";

pub fn start(app: AppHandle) {
    // 화면이 새로 고쳐졌거나 "다시 연결"을 누르면 장치 목록을 다시 알린다
    ANNOUNCE.store(true, Ordering::SeqCst);
    if !STARTED.swap(true, Ordering::SeqCst) {
        thread::spawn(move || watch(app));
    }
}

fn watch(app: AppHandle) {
    let epoch = Instant::now();
    let mut open: HashMap<String, MidiInputConnection<()>> = HashMap::new();
    let mut last = None;
    loop {
        if let Ok(probe) = MidiInput::new(CLIENT) {
            let mut keys: Vec<String> = Vec::new();
            let mut names = Vec::new();
            let mut busy = Vec::new();
            for port in &probe.ports() {
                let Ok(name) = probe.port_name(port) else { continue };
                if name.starts_with("Midi Through") {
                    continue; // Linux의 가상 통로
                }
                // 같은 이름의 키보드 두 대를 구분한다
                let nth = names.iter().chain(&busy).filter(|n| **n == name).count();
                let key = format!("{name}#{nth}");
                if !open.contains_key(&key) {
                    let Ok(mut input) = MidiInput::new(CLIENT) else { continue };
                    input.ignore(Ignore::All); // SysEx·클록·액티브 센싱
                    let out = app.clone();
                    let connected = input.connect(
                        port,
                        "first-dodo-in",
                        move |_, data, _| {
                            // 건반과 서스테인 페달만 쓴다. 가만히 있어도 피치 휠 값을 쉬지 않고 보내는 키보드가 있다.
                            let used = matches!(data, [s, ..] if matches!(s & 0xf0, 0x80 | 0x90)) || matches!(data, [s, 64, _] if s & 0xf0 == 0xb0);
                            if !used {
                                return;
                            }
                            #[cfg(any(windows, target_os = "macos", target_os = "ios"))]
                            crate::vst::midi(data); // 소리는 화면을 거치지 않고 먼저 보낸다
                            let t = epoch.elapsed().as_secs_f64() * 1000.0;
                            let _ = out.emit("midi", json!({ "t": t, "data": data }));
                        },
                        (),
                    );
                    match connected {
                        Ok(c) => {
                            open.insert(key.clone(), c);
                        }
                        Err(_) => {
                            busy.push(name); // 다른 프로그램이 차지하고 있다: 다음 바퀴에 다시 시도
                            continue;
                        }
                    }
                }
                keys.push(key);
                names.push(name);
            }
            open.retain(|k, _| keys.contains(k));
            let now = Some((names.clone(), busy.clone()));
            if ANNOUNCE.swap(false, Ordering::SeqCst) || now != last {
                let _ = app.emit("midi-devices", json!({ "names": names, "busy": busy }));
                last = now;
            }
        }
        thread::sleep(Duration::from_secs(1));
    }
}
