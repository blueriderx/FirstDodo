//! 앱 쪽 VST 관리: 음원 찾기, 음원 프로세스 켜고 끄기, 건반 신호를 화면을 거치지 않고 바로 보내기.
//! 음원 프로세스가 보내는 JSON은 "vst" 이벤트로 화면에 그대로 전한다. 뜻밖에 끝나면 { ev: "exit" }.
//! iOS는 자식 프로세스를 쓸 수 없어 같은 음원 루프를 앱 안의 스레드에서 돌리고, 명령과 이벤트는 그대로 쓴다.
#![cfg_attr(target_os = "ios", allow(dead_code, unused_imports))]
use crate::store;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering::SeqCst},
        Mutex, MutexGuard,
    },
    thread,
    time::{Duration, Instant, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter};

#[cfg(not(target_os = "ios"))]
struct Host {
    turn: u64,
    pid: u32,
    stdin: ChildStdin,
}
#[cfg(target_os = "ios")]
struct Host {
    turn: u64,
    audio: std::sync::mpsc::Sender<crate::vst_plugin::Msg>,
    ui: std::sync::mpsc::Sender<crate::vst_host::Ui>,
}
/// 내려놓으면 음원 루프가 음색을 저장하고 끝난다 (데스크톱에서 입력이 닫히는 것과 같다)
#[cfg(target_os = "ios")]
impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.ui.send(crate::vst_host::Ui::Quit);
    }
}
static HOST: Mutex<Option<Host>> = Mutex::new(None);
static TURN: AtomicU64 = AtomicU64::new(0);
static LIVE: AtomicBool = AtomicBool::new(false);
static OCTAVE: AtomicI32 = AtomicI32::new(0);
/// 누를 때 보낸 음. 누른 채로 옥타브 설정이 바뀌어도 같은 음을 뗀다.
static SENT: Mutex<[Option<i32>; 128]> = Mutex::new([None; 128]);

fn lock<T>(m: &'static Mutex<T>) -> MutexGuard<'static, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
/// 이 실행 파일을 음원용으로 다시 띄운다. Windows에서는 콘솔 창이 뜨지 않게 한다.
fn command(exe: PathBuf) -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(exe);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut c, 0x0800_0000); // CREATE_NO_WINDOW
    c
}
fn send(v: Value) {
    if let Some(h) = lock(&HOST).as_mut() {
        #[cfg(not(target_os = "ios"))]
        let _ = h.stdin.write_all(format!("{v}\n").as_bytes()); // 끊겼으면 읽는 쪽이 알아차린다
        #[cfg(target_os = "ios")]
        crate::vst_host::dispatch(&v.to_string(), &h.audio, &h.ui);
    }
}

/// MIDI 스레드에서 바로 부른다
pub fn midi(data: &[u8]) {
    let &[status, a, b] = data else { return };
    if !LIVE.load(SeqCst) || a > 127 {
        return;
    }
    let slot = |v| std::mem::replace(&mut lock(&SENT)[a as usize], v);
    match status & 0xf0 {
        0x90 if b > 0 => {
            let m = a as i32 + OCTAVE.load(SeqCst) * 12;
            if (0..128).contains(&m) {
                slot(Some(m));
                send(json!({ "c": "note", "on": true, "m": m, "v": b }));
            }
        }
        0x80 | 0x90 => {
            if let Some(m) = slot(None) {
                send(json!({ "c": "note", "on": false, "m": m }));
            }
        }
        0xb0 if a == 64 => send(json!({ "c": "pedal", "down": b >= 64 })),
        _ => {}
    }
}

// ---------- 음원 찾기 ----------
fn collect(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.extension().is_some_and(|x| x.eq_ignore_ascii_case("vst3")) {
            out.push(p); // 폴더 묶음이면 안쪽을 더 뒤지지 않는다
        } else if p.is_dir() && depth > 0 {
            collect(&p, depth - 1, out);
        }
    }
}
fn stamp(p: &Path) -> u64 {
    fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs())
}
fn ask(args: &[&std::ffi::OsStr]) -> Option<Value> {
    let mut child = command(std::env::current_exe().ok()?)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let reader = thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
    });
    let began = Instant::now();
    while child.try_wait().ok()?.is_none() {
        if began.elapsed() > Duration::from_secs(20) {
            let _ = child.kill(); // 인증 창을 띄우고 기다리는 플러그인도 있다
            let _ = child.wait();
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    // 플러그인이 스스로 찍는 글이 섞일 수 있어 마지막 줄만 본다
    reader.join().ok()?.lines().rev().find_map(|l| serde_json::from_str(l).ok())
}

/// 플러그인마다 별도 프로세스로 열어 보고 악기만 남긴다. 결과는 파일이 바뀌기 전까지 다시 쓴다.
#[tauri::command(async)]
pub fn vst_list(app: AppHandle) -> Result<Value, String> {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = lock(&ONE);
    #[allow(unused_mut)]
    let mut dirs: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        if let Some(p) = std::env::var_os("CommonProgramFiles") {
            dirs.push(PathBuf::from(p).join("VST3"));
        }
        if let Some(p) = std::env::var_os("LOCALAPPDATA") {
            dirs.push(PathBuf::from(p).join("Programs").join("Common").join("VST3"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        dirs.push(PathBuf::from("/Library/Audio/Plug-Ins/VST3"));
        if let Some(p) = std::env::var_os("HOME") {
            dirs.push(PathBuf::from(p).join("Library/Audio/Plug-Ins/VST3"));
        }
        // 개발·시험용 폴더. 배포판에서는 받지 않는다
        #[cfg(debug_assertions)]
        if let Some(p) = std::env::var_os("DODO_VST3_DIR") {
            dirs.push(PathBuf::from(p));
        }
    }
    let mut files = Vec::new();
    dirs.iter().for_each(|d| collect(d, 3, &mut files));
    files.sort();
    files.dedup();

    let cache_file = store::dir(&app)?.join("vst.json");
    let old: HashMap<String, Value> = store::read(&cache_file).ok().and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
    let jobs: Mutex<Vec<PathBuf>> = Mutex::new(files);
    let found: Mutex<HashMap<String, Value>> = Mutex::default();
    thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| loop {
                let Some(p) = jobs.lock().unwrap().pop() else { break };
                let (key, time) = (p.to_string_lossy().into_owned(), stamp(&p));
                let entry = match old.get(&key) {
                    Some(e) if e["time"] == time => e.clone(),
                    _ => json!({ "time": time, "list": ask(&["--vst-scan".as_ref(), p.as_os_str()]).unwrap_or(json!([])) }),
                };
                found.lock().unwrap().insert(key, entry);
            });
        }
    });
    #[allow(unused_mut)]
    let mut found = found.into_inner().unwrap();
    // AU는 열지 않고 목록만 얻으니 매번 새로 구한다. vst_open이 같은 목록으로 확인한다.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    found.insert("au".into(), json!({ "time": 0, "list": crate::au::list().iter().map(|c| json!({ "cid": c.cid, "name": c.name, "vendor": c.vendor })).collect::<Vec<_>>() }));
    store::write(&cache_file, &json!(found))?;
    let mut plugins = Vec::new();
    for (path, e) in &found {
        for c in e["list"].as_array().into_iter().flatten() {
            let folder = Path::new(path).parent().and_then(|d| d.file_name()).unwrap_or_default().to_string_lossy();
            let vendor = c["vendor"].as_str().filter(|v| !v.is_empty()).unwrap_or(if folder == "VST3" { "" } else { &folder });
            plugins.push(json!({ "path": path, "cid": c["cid"], "name": c["name"], "vendor": vendor }));
        }
    }
    plugins.sort_by_key(|p| (p["vendor"].to_string(), p["name"].to_string()));
    #[cfg(target_os = "ios")]
    let outputs = json!([]);
    #[cfg(not(target_os = "ios"))]
    let outputs = ask(&["--vst-outputs".as_ref()]).unwrap_or(json!([]));
    Ok(json!({ "plugins": plugins, "outputs": outputs }))
}

// ---------- 켜고 끄기 ----------
#[tauri::command(async)]
#[cfg_attr(target_os = "ios", allow(unused_variables))]
pub fn vst_open(app: AppHandle, path: String, cid: String, output: String) -> Result<(), String> {
    vst_close();
    // 화면이 아무 파일이나 실행하지 못하게, 찾아 둔 목록에 있는 것만 연다
    let base = store::dir(&app)?;
    let known = store::read(&base.join("vst.json")).map_err(|e| e.to_string())?;
    let listed = known[&path]["list"].as_array().is_some_and(|l| l.iter().any(|c| c["cid"] == cid.as_str()));
    if !listed || cid.len() != 32 || !cid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("찾아 둔 음원이 아닙니다".into());
    }
    let state = base.join("vst").join(format!("{cid}.state"));
    #[cfg(target_os = "ios")]
    return run_here(app, path, cid, state);
    #[cfg(not(target_os = "ios"))]
    run_child(app, path, cid, state, output)
}
#[cfg(not(target_os = "ios"))]
fn run_child(app: AppHandle, path: String, cid: String, state: PathBuf, output: String) -> Result<(), String> {
    let mut child: Child = command(std::env::current_exe().map_err(|e| e.to_string())?)
        .arg("--vst-host")
        .arg(&path)
        .arg(&cid)
        .arg(&state)
        .arg(&output)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let turn = TURN.fetch_add(1, SeqCst) + 1;
    let (stdin, stdout) = (child.stdin.take().unwrap(), child.stdout.take().unwrap());
    *lock(&HOST) = Some(Host { turn, pid: child.id(), stdin });
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if TURN.load(SeqCst) == turn {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    let _ = app.emit("vst", v);
                }
            }
        }
        let _ = child.wait();
        let mut host = lock(&HOST);
        if host.as_ref().is_some_and(|h| h.turn == turn) {
            *host = None;
            LIVE.store(false, SeqCst);
            let _ = app.emit("vst", json!({ "ev": "exit" }));
        }
    });
    Ok(())
}
/// iOS: 음원 루프를 앱 안의 스레드에서 돌린다. 끝나면 데스크톱의 자식 프로세스가 끝났을 때와 같이 알린다.
#[cfg(target_os = "ios")]
fn run_here(app: AppHandle, path: String, cid: String, state: PathBuf) -> Result<(), String> {
    use std::sync::{mpsc::channel, Arc};
    let turn = TURN.fetch_add(1, SeqCst) + 1;
    let (tx, rx) = channel();
    let (ui_tx, ui) = channel();
    *lock(&HOST) = Some(Host { turn, audio: tx.clone(), ui: ui_tx });
    let emit = move |v: Value| {
        if TURN.load(SeqCst) == turn {
            let _ = app.emit("vst", v);
        }
    };
    let out: crate::vst_host::Out = Arc::new(emit.clone());
    thread::Builder::new()
        .name("instrument".into())
        .spawn(move || {
            crate::vst_host::set_out(out);
            crate::host_ios::init();
            let result = crate::vst_host::run(Path::new(&path), &cid, state, String::new(), Instant::now(), tx, rx, ui);
            crate::core_audio::session::stop();
            if let Err(e) = result {
                emit(json!({ "ev": "error", "text": e }));
            }
            let mut host = lock(&HOST);
            if host.as_ref().is_some_and(|h| h.turn == turn) {
                *host = None;
                LIVE.store(false, SeqCst);
                drop(host);
                emit(json!({ "ev": "exit" }));
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command]
pub fn vst_close() {
    LIVE.store(false, SeqCst);
    TURN.fetch_add(1, SeqCst); // 지금 도는 것의 소식은 이제 전하지 않는다
    *lock(&HOST) = None; // 입력이 닫히면 음색을 저장하고 스스로 끝난다
}
#[tauri::command]
pub fn vst_send(message: Value) {
    #[cfg(windows)]
    if message["c"] == "editor" {
        if let Some(h) = lock(&HOST).as_ref() {
            unsafe { let _ = windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(h.pid); }
        }
    }
    #[cfg(target_os = "macos")]
    if message["c"] == "editor" {
        if let (Some(h), Some(mtm)) = (lock(&HOST).as_ref(), objc2::MainThreadMarker::new()) {
            use objc2_app_kit::{NSApplication, NSRunningApplication};
            use objc2_foundation::NSObjectProtocol;
            // macOS 14부터는 앞에 있는 앱이 차례를 넘겨줘야 음원 창이 앞으로 온다
            let me = NSApplication::sharedApplication(mtm);
            if let Some(child) = NSRunningApplication::runningApplicationWithProcessIdentifier(h.pid as i32) {
                if me.respondsToSelector(objc2::sel!(yieldActivationToApplication:)) {
                    me.yieldActivationToApplication(&child);
                }
            }
        }
    }
    send(message);
}
/// 마스터 키보드로 친 음을 음원으로 바로 보낼지
#[tauri::command]
pub fn vst_live(on: bool, octave: i32) {
    OCTAVE.store(octave.clamp(-5, 5), SeqCst);
    LIVE.store(on, SeqCst);
}
