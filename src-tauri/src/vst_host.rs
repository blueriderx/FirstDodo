//! VST3·AU 음원을 돌리는 별도 프로세스. 플러그인이 죽거나 멈춰도 앱과 진도는 무사하다.
//!   FirstDodo --vst-host <플러그인 또는 au> <클래스 번호> <상태 파일> [ASIO 드라이버 번호]
//!   FirstDodo --vst-outputs
//!   FirstDodo --vst-scan <플러그인>
//! 표준 입력으로 한 줄에 하나씩 JSON 명령을 받고, 표준 출력으로 JSON 이벤트를 보낸다. 입력이 닫히면 저장하고 끝난다.
//! 소리 장치와 창은 OS마다 다르다: host_win.rs, host_mac.rs
#[cfg(target_os = "ios")]
use crate::host_ios as os;
#[cfg(target_os = "macos")]
use crate::host_mac as os;
#[cfg(windows)]
use crate::host_win as os;
use crate::vst_plugin::{Module, Msg, Plugin, Synth, MAX_BLOCK};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering::Relaxed},
        mpsc::{Receiver, Sender},
        Arc,
    },
    time::{Duration, Instant},
};

/// 이벤트를 받는 곳. 데스크톱은 표준 출력이고, iOS는 앱 안에서 돌아 화면으로 바로 보낸다.
pub(crate) type Out = Arc<dyn Fn(Value) + Send + Sync>;
thread_local! {
    static OUT: RefCell<Option<Out>> = const { RefCell::new(None) };
}
/// 이 스레드의 이벤트를 out으로 보낸다
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) fn set_out(out: Out) {
    OUT.with(|o| *o.borrow_mut() = Some(out));
}
/// 다른 스레드(예: 메인 스레드의 창)가 같은 곳으로 보내도록 건네준다
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) fn out() -> Out {
    OUT.with(|o| o.borrow().clone()).unwrap_or_else(|| Arc::new(say))
}
pub(crate) fn say(v: Value) {
    if let Some(f) = OUT.with(|o| o.borrow().clone()) {
        return f(v);
    }
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

/// 플러그인 창을 닫았거나 앱이 뒤로 갔다: 고른 음색을 저장한다
pub(crate) static SAVE: AtomicBool = AtomicBool::new(false);

/// 이 프로세스가 음원용으로 불렸으면 일을 마치고 true
#[cfg(not(target_os = "ios"))]
pub fn main() -> bool {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let text = |i: usize| args.get(i).map(|a| a.to_string_lossy().into_owned()).unwrap_or_default();
    match text(0).as_str() {
        "--vst-scan" => {
            os::scan_init();
            let list = Module::load(Path::new(&text(1))).map(|m| m.instruments()).unwrap_or_default();
            say(json!(list.iter().map(|c| json!({ "cid": c.cid, "name": c.name, "vendor": c.vendor })).collect::<Vec<_>>()));
            std::process::exit(0); // 어떤 플러그인은 DLL을 내리다 멈춘다
        }
        "--vst-outputs" => {
            say(os::outputs());
            true
        }
        "--vst-host" => {
            if let Err(e) = host(Path::new(&text(1)), &text(2), PathBuf::from(text(3)), text(4)) {
                say(json!({ "ev": "error", "text": e }));
            }
            std::process::exit(0);
        }
        _ => false,
    }
}


// ---------- 명령 ----------
pub(crate) enum Ui {
    Editor,
    Status,
    Quit,
}
fn parse(line: &str) -> Option<Result<Msg, Ui>> {
    let v: Value = serde_json::from_str(line).ok()?;
    let pitch = |v: &Value| v.as_i64().filter(|p| (0..128).contains(p)).map(|p| p as i16);
    let velocity = |v: &Value| (v.as_f64().unwrap_or(80.0) / 127.0).clamp(0.01, 1.0) as f32;
    Some(Ok(match v["c"].as_str()? {
        "note" => Msg::Note { on: v["on"].as_bool()?, pitch: pitch(&v["m"])?, velocity: velocity(&v["v"]) },
        "pedal" => Msg::Pedal(v["down"].as_bool()?),
        "stop" => Msg::Stop,
        "gain" => Msg::Gain(v["v"].as_f64()?.clamp(0.0, 1.0) as f32),
        "play" => {
            // [음, 몇 ms 뒤에 들릴지, 길이 ms, 세기]
            let now = Instant::now();
            let after = |ms: f64| now + Duration::from_secs_f64((ms / 1000.0).clamp(0.0, 36000.0));
            let mut list = Vec::new();
            for n in v["notes"].as_array()? {
                let (p, at, dur) = (pitch(&n[0])?, n[1].as_f64()?, n[2].as_f64()?);
                list.push((after(at), true, p, velocity(&n[3])));
                list.push((after(at + dur.max(30.0)), false, p, 0.0));
            }
            Msg::Play(list)
        }
        "editor" => return Some(Err(Ui::Editor)),
        "status" => return Some(Err(Ui::Status)),
        _ => return None,
    }))
}

// ---------- 오디오 ----------
#[derive(Default)]
pub(crate) struct Stats {
    pub peak: AtomicU32,
    pub slow: AtomicU32,
    pub load: AtomicU32,
    pub latency_us: AtomicU32,
    pub period_us: AtomicU32,
}

impl Stats {
    /// 소리 n 프레임을 만드는 데 그 길이의 몇 배가 걸렸나. 1을 넘으면 끊긴다.
    pub fn measure(&self, began: Instant, n: usize, rate: f64) {
        let load = began.elapsed().as_secs_f64() * rate / n as f64;
        self.load.fetch_max((load * 1000.0) as u32, Relaxed);
        if load > 1.0 {
            self.slow.fetch_add(1, Relaxed);
        }
    }
}

pub(crate) struct Player {
    pub synth: Box<dyn Synth>,
    rx: Receiver<Msg>,
    plan: Vec<(Instant, bool, i16, f32)>, // 가장 이른 것이 맨 뒤
    live: [bool; 128],
    planned: [bool; 128],
    pedal: bool,
    held: [bool; 128], // 페달을 직접 처리하는 플러그인이 아닐 때 붙잡아 둔 음
    gain: f32,
    target: f32,
}
impl Player {
    fn key(&mut self, offset: usize, on: bool, pitch: i16, velocity: f32, planned: bool) {
        let i = pitch as usize;
        let sounding = self.live[i] || self.planned[i] || self.held[i];
        if planned { self.planned[i] = on } else { self.live[i] = on }
        if on {
            if sounding {
                self.synth.note(offset, false, pitch, 0.0);
            }
            self.held[i] = false;
            self.synth.note(offset, true, pitch, velocity);
        } else if sounding && !self.live[i] && !self.planned[i] {
            if self.pedal && self.synth.pedal().is_none() {
                self.held[i] = true;
            } else {
                self.synth.note(offset, false, pitch, 0.0);
            }
        }
    }
    fn commands(&mut self) {
        let mut order = 0; // 한 묶음 안에서 눌렀다 뗀 순서를 지킨다
        while let Ok(m) = self.rx.try_recv() {
            match m {
                Msg::Note { on, pitch, velocity } => {
                    self.key(order, on, pitch, velocity, false);
                    order = (order + 1).min(31);
                }
                Msg::Pedal(down) => {
                    self.pedal = down;
                    if let Some(id) = self.synth.pedal() {
                        self.synth.param(id, if down { 1.0 } else { 0.0 });
                    } else if !down {
                        for i in 0..128 {
                            if std::mem::take(&mut self.held[i]) {
                                self.synth.note(order, false, i as i16, 0.0);
                            }
                        }
                    }
                }
                Msg::Play(list) => {
                    self.plan.extend(list);
                    // 같은 시각이면 떼기가 먼저 나오도록 뒤에 둔다
                    self.plan.sort_unstable_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
                }
                Msg::Stop => {
                    self.plan.clear();
                    for i in 0..128 {
                        if self.planned[i] {
                            self.key(order, false, i as i16, 0.0, true);
                        }
                    }
                }
                Msg::Gain(v) => self.target = v,
                Msg::Param(id, v) => self.synth.param(id, v),
            }
        }
    }
    /// heard: 이 묶음의 첫 샘플이 스피커에서 들리는 시각
    pub fn render(&mut self, out: &mut [f32], channels: usize, heard: Instant, stats: &Stats) {
        let rate = self.synth.rate();
        let mut done = 0;
        let total = out.len() / channels;
        let mut peak = f32::from_bits(stats.peak.load(Relaxed));
        while done < total {
            let n = (total - done).min(MAX_BLOCK);
            self.commands();
            let start = heard + Duration::from_secs_f64(done as f64 / rate);
            let end = start + Duration::from_secs_f64(n as f64 / rate);
            while self.plan.last().is_some_and(|e| e.0 < end) {
                let (at, on, pitch, velocity) = self.plan.pop().unwrap();
                let offset = (at.saturating_duration_since(start).as_secs_f64() * rate) as usize;
                self.key(offset.min(n - 1), on, pitch, velocity, true);
            }
            self.synth.run(n);
            let step = (self.target - self.gain) / n as f32;
            for i in 0..n {
                self.gain += step;
                let frame = &mut out[(done + i) * channels..][..channels];
                for (c, s) in frame.iter_mut().enumerate() {
                    *s = if c < 2 { (self.synth.channel(c)[i] * self.gain).clamp(-1.0, 1.0) } else { 0.0 };
                    peak = peak.max(s.abs());
                }
            }
            self.gain = self.target;
            done += n;
        }
        stats.peak.store(peak.to_bits(), Relaxed);
    }
}

/// 연 음원. VST3는 모듈을 함께 붙잡아 둔다(플러그인을 먼저 내린다).
pub(crate) enum Instrument {
    Vst(Plugin, #[allow(dead_code)] Module),
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    Au(crate::au::Unit),
}
impl Instrument {
    fn open(path: &Path, cid: &str, state: Option<&[u8]>, tx: Sender<Msg>) -> Result<(Instrument, String), String> {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if path == Path::new("au") {
            let name = crate::au::list().into_iter().find(|c| c.cid == cid).map(|c| c.name).ok_or("이 파일에 그 음원이 없습니다")?;
            return Ok((Instrument::Au(crate::au::Unit::open(cid, state)?), name));
        }
        let module = Module::load(path)?;
        let name = module.instruments().into_iter().find(|c| c.cid == cid).map(|c| c.name).ok_or("이 파일에 그 음원이 없습니다")?;
        let plugin = Plugin::open(&module, cid, state, tx)?;
        Ok((Instrument::Vst(plugin, module), name))
    }
    fn activate(&self, rate: f64) -> Result<Box<dyn Synth>, String> {
        Ok(match self {
            Instrument::Vst(p, _) => Box::new(p.activate(rate)?),
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            Instrument::Au(u) => Box::new(u.activate(rate, MAX_BLOCK)?),
        })
    }
    fn state(&self) -> Option<Vec<u8>> {
        match self {
            Instrument::Vst(p, _) => p.state(),
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            Instrument::Au(u) => u.state(),
        }
    }
    fn latency_samples(&self) -> u32 {
        match self {
            Instrument::Vst(p, _) => p.latency_samples(),
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            Instrument::Au(u) => u.latency_samples(),
        }
    }
    fn close(&self) {
        match self {
            Instrument::Vst(p, _) => p.close(),
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            Instrument::Au(u) => u.close(),
        }
    }
}

// AU는 Param 명령을 받지 않는다(창에서 바꾼 값은 AU 안에서 바로 쓰인다). 페달만 CC로 이 길을 탄다.
#[cfg(any(target_os = "macos", target_os = "ios"))]
impl Synth for crate::au::Render {
    fn note(&self, offset: usize, on: bool, pitch: i16, velocity: f32) {
        self.note(offset, on, pitch, velocity)
    }
    fn param(&self, id: u32, value: f64) {
        self.cc(id, value)
    }
    fn run(&mut self, n: usize) {
        self.run(n)
    }
    fn channel(&self, i: usize) -> &[f32] {
        self.channel(i)
    }
    fn rate(&self) -> f64 {
        self.rate
    }
    fn pedal(&self) -> Option<u32> {
        Some(64)
    }
    fn finish(self: Box<Self>) {}
}

// ---------- 전체 ----------
fn save(plugin: &Instrument, file: &Path) {
    let Some(state) = plugin.state() else { return };
    if let Some(d) = file.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let tmp = file.with_extension("tmp");
    if std::fs::write(&tmp, state).and_then(|_| std::fs::rename(&tmp, file)).is_err() {
        say(json!({ "ev": "warn", "text": "음색 설정을 저장하지 못했습니다" }));
    }
}

/// 명령 한 줄을 오디오 스레드나 주 루프로 보낸다
pub(crate) fn dispatch(line: &str, audio: &Sender<Msg>, ui: &Sender<Ui>) {
    match parse(line) {
        Some(Ok(m)) => drop(audio.send(m)),
        Some(Err(m)) => drop(ui.send(m)),
        None => {}
    }
}

#[cfg(not(target_os = "ios"))]
fn listen(audio: Sender<Msg>, ui: Sender<Ui>) {
    use std::io::BufRead;
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            dispatch(&line, &audio, &ui);
        }
        let _ = ui.send(Ui::Quit);
        // 플러그인이 정리하다 멈춰도 프로세스를 남기지 않는다
        std::thread::sleep(Duration::from_secs(5));
        std::process::exit(0);
    });
}

#[cfg(not(target_os = "ios"))]
fn host(path: &Path, cid: &str, state_file: PathBuf, asio: String) -> Result<(), String> {
    os::init();
    let began = Instant::now();
    let (tx, rx) = std::sync::mpsc::channel();
    let (ui_tx, ui) = std::sync::mpsc::channel();
    listen(tx.clone(), ui_tx);
    run(path, cid, state_file, asio, began, tx, rx, ui)
}

/// 음원을 열고 입력이 끝날 때까지 돌린다. 데스크톱은 자식 프로세스의 메인 스레드, iOS는 앱 안의 스레드에서 부른다.
#[allow(clippy::too_many_arguments)]
pub(crate) fn run(path: &Path, cid: &str, state_file: PathBuf, mut asio: String, began: Instant, tx: Sender<Msg>, rx: Receiver<Msg>, ui: Receiver<Ui>) -> Result<(), String> {
    let state = std::fs::read(&state_file).ok();
    let (plugin, name) = Instrument::open(path, cid, state.as_deref(), tx)?;

    let stats = Arc::new(Stats::default());
    let mut player = Some(Player {
        synth: plugin.activate(os::mix_rate().unwrap_or(48000) as f64)?,
        rx,
        plan: Vec::with_capacity(8192),
        live: [false; 128],
        planned: [false; 128],
        held: [false; 128],
        pedal: false,
        gain: 0.0,
        target: 0.8,
    });
    let mut audio: Option<os::Audio> = None;
    let mut device = None;
    let mut checked = Instant::now();
    let mut told = false;
    loop {
        // 소리 장치: 처음 열기, 빠졌을 때 다시 열기, 기본 장치가 바뀌면 옮겨 가기
        if audio.as_ref().is_some_and(|a| a.finished()) {
            let (p, error) = audio.take().unwrap().end()?;
            if let Some(e) = error {
                say(json!({ "ev": "warn", "text": format!("소리 장치가 끊겼습니다: {e}") }));
            }
            player = Some(p);
            checked = Instant::now(); // 바로 되풀이하지 않는다
        }
        if player.is_some() && (!told || checked.elapsed() > Duration::from_secs(1)) {
            checked = Instant::now();
            let (driver, rate) = os::output(&mut asio);
            if let Some(rate) = rate {
                let mut p = player.take().unwrap();
                if rate != p.synth.rate() {
                    let fresh = plugin.activate(rate)?;
                    std::mem::replace(&mut p.synth, fresh).finish();
                    p.live = [false; 128];
                    p.planned = [false; 128];
                    p.held = [false; 128];
                }
                device = os::device_id();
                audio = Some(os::start(driver, p, stats.clone(), &mut asio));
                if !told {
                    told = true;
                    say(json!({ "ev": "ready", "name": name, "asio": !asio.is_empty(), "ms": began.elapsed().as_millis() as u64 }));
                }
            }
        } else if checked.elapsed() > Duration::from_secs(1) {
            checked = Instant::now();
            if let Some(a) = &audio {
                a.follow(&device);
            }
        }

        os::pump();
        while let Ok(cmd) = ui.try_recv() {
            match cmd {
                Ui::Editor => {
                    if let Err(e) = os::open_editor(&plugin, &name) {
                        say(json!({ "ev": "warn", "text": e }));
                    }
                }
                Ui::Status => say(json!({
                    "ev": "status",
                    "peak": f32::from_bits(stats.peak.swap(0, Relaxed)),
                    "slow": stats.slow.swap(0, Relaxed),
                    "load": stats.load.swap(0, Relaxed) as f64 / 1000.0,
                    "period": stats.period_us.load(Relaxed) as f64 / 1000.0,
                    "latency": stats.latency_us.load(Relaxed) as f64 / 1000.0,
                    "plugin": plugin.latency_samples(),
                })),
                Ui::Quit => {
                    os::close_editor();
                    save(&plugin, &state_file);
                    if let Some(a) = audio.take() {
                        player = a.end().ok().map(|r| r.0);
                    }
                    if let Some(p) = player.take() {
                        p.synth.finish();
                    }
                    plugin.close();
                    return Ok(());
                }
            }
        }
        if SAVE.swap(false, Relaxed) {
            save(&plugin, &state_file);
        }
        // AU가 렌더를 거듭 실패했거나 iOS가 AUv3 프로세스를 끝냈다
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if crate::au::DEAD.swap(false, Relaxed) {
            return Err("음원이 갑자기 멈췄습니다".into());
        }
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_checked() {
        assert!(matches!(parse(r#"{"c":"note","on":true,"m":60,"v":127}"#), Some(Ok(Msg::Note { on: true, pitch: 60, velocity: 1.0 }))));
        for bad in ["", "{", r#"{"c":"note","on":true,"m":128}"#, r#"{"c":"note","m":60}"#, r#"{"c":"play","notes":[[60]]}"#, r#"{"c":"gain"}"#] {
            assert!(parse(bad).is_none(), "{bad}");
        }
        let Some(Ok(Msg::Play(list))) = parse(r#"{"c":"play","notes":[[60,100,200,80],[62,300,200,80]]}"#) else { panic!() };
        assert_eq!(list.len(), 4);
        assert_eq!(list[1].0 - list[0].0, Duration::from_millis(200));
        assert_eq!(list[1].0, list[2].0); // 이어지는 음은 앞 음이 끝나는 순간 시작한다
    }

    /// 이 PC의 플러그인을 소리 장치 없이 돌려 본다: VST_PLUGIN=경로 cargo test --lib -- --ignored --nocapture offline
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn offline() {
        use crate::vst_plugin::Processor;
        use std::{sync::mpsc::channel, thread};
        use windows::Win32::{System::Ole::OleInitialize, UI::WindowsAndMessaging::*};
        let path = PathBuf::from(std::env::var_os("VST_PLUGIN").expect("VST_PLUGIN"));
        let wait: u64 = std::env::var("VST_WAIT").ok().and_then(|v| v.parse().ok()).unwrap_or(2);
        unsafe { OleInitialize(None).unwrap() };
        let (tx, _rx) = channel();
        let module = Module::load(&path).unwrap();
        let plugin = Plugin::open(&module, &module.instruments()[0].cid, None, tx).unwrap();
        let mut p = plugin.activate(48000.0).unwrap();
        println!("channels {} pedal {:?} latency {}", p.channels, p.pedal_param, plugin.latency_samples());
        let pump = |p: &mut Processor, blocks: usize, out: &mut Vec<f32>| {
            for _ in 0..blocks {
                p.run(480);
                out.extend_from_slice(&p.channel(0)[..480]);
                unsafe {
                    let mut m = MSG::default();
                    while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
                        DispatchMessageW(&m);
                    }
                }
                thread::sleep(Duration::from_millis(5));
            }
        };
        pump(&mut p, wait as usize * 200, &mut Vec::new());
        for (pitch, v) in [(72, 0.87), (72, 0.4), (48, 0.87)] {
            let mut out = Vec::new();
            p.note(0, true, pitch, v);
            pump(&mut p, 50, &mut out);
            let peak = out.iter().fold(0f32, |a, b| a.max(b.abs()));
            let at = |k: f32| out.iter().position(|s| s.abs() > peak * k).unwrap_or(0) as f64 / 48.0;
            println!("pitch {pitch} v {v}: peak {peak:.4}, 1% {:.1} ms, 5% {:.1} ms, 15% {:.1} ms, 50% {:.1} ms", at(0.01), at(0.05), at(0.15), at(0.5));
            p.note(0, false, pitch, 0.0);
            pump(&mut p, 100, &mut out);
        }
        Box::new(p).finish();
    }
}

