//! Windows 쪽 음원 프로세스: WASAPI 출력, ASIO, 플러그인 창, 메시지 펌프.
use crate::asio::{self, Asio};
use crate::vst_host::{say, Instrument, Player, Stats, SAVE};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    ptr::null_mut,
    sync::{
        atomic::{AtomicBool, Ordering::Relaxed},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use vst3::{
    Class, ComPtr, ComWrapper,
    Steinberg::{Vst::IEditControllerTrait, *},
};
use windows::{
    core::{w, HSTRING, PCWSTR},
    Win32::{
        Foundation::*,
        Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        Media::Audio::*,
        System::{
            Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED},
            Diagnostics::Debug::{SetErrorMode, SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX},
            LibraryLoader::GetModuleHandleW,
            Ole::OleInitialize,
            Performance::{QueryPerformanceCounter, QueryPerformanceFrequency},
            Threading::{AvSetMmThreadCharacteristicsW, CreateEventW, WaitForSingleObject},
        },
        UI::{
            HiDpi::{AdjustWindowRectExForDpi, GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
            WindowsAndMessaging::*,
        },
    },
};

/// --vst-scan: 플러그인이 띄우는 오류 상자를 막는다
pub fn scan_init() {
    unsafe {
        SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
        let _ = OleInitialize(None);
    }
}
pub fn init() {
    unsafe {
        SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = OleInitialize(None);
    }
}
/// --vst-outputs: 고를 수 있는 ASIO 드라이버
pub fn outputs() -> Value {
    json!(asio::drivers().iter().map(|(name, id)| json!({ "name": name, "id": id })).collect::<Vec<_>>())
}

struct Device {
    client: IAudioClient,
    render: IAudioRenderClient,
    clock: IAudioClock,
    event: HANDLE,
    channels: usize,
    rate: u32,
    period: u32,
    size: u32,
}
fn default_device() -> windows::core::Result<IMMDevice> {
    unsafe {
        let all: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        all.GetDefaultAudioEndpoint(eRender, eConsole)
    }
}
pub fn device_id() -> Option<String> {
    unsafe {
        let id = default_device().ok()?.GetId().ok()?;
        let text = id.to_string().ok();
        CoTaskMemFree(Some(id.0 as *const _));
        text
    }
}
pub fn mix_rate() -> windows::core::Result<u32> {
    unsafe {
        let client: IAudioClient = default_device()?.Activate(CLSCTX_ALL, None)?;
        let f = client.GetMixFormat()?;
        let rate = (*f).nSamplesPerSec;
        CoTaskMemFree(Some(f as *const _));
        Ok(rate)
    }
}
impl Device {
    /// 드라이버가 허락하는 가장 짧은 주기로 공유 모드를 연다. 다른 프로그램 소리와 함께 난다.
    fn open() -> windows::core::Result<Device> {
        unsafe {
            let device = default_device()?;
            let client: IAudioClient3 = device.Activate(CLSCTX_ALL, None)?;
            let format = client.GetMixFormat()?;
            let (channels, rate) = ((*format).nChannels as usize, (*format).nSamplesPerSec);
            let (mut normal, mut unit, mut min, mut max) = (0, 0, 0, 0);
            let mut period = 0;
            let mut result = client.GetSharedModeEnginePeriod(format, &mut normal, &mut unit, &mut min, &mut max);
            if result.is_ok() {
                period = min;
                result = client.InitializeSharedAudioStream(AUDCLNT_STREAMFLAGS_EVENTCALLBACK, min, format, None);
            }
            let client: IAudioClient = if result.is_ok() {
                client.into()
            } else {
                let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
                client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, 0, 0, format, None)?;
                let mut hns = 0;
                client.GetDevicePeriod(Some(&mut hns), None)?;
                period = (hns as u64 * rate as u64 / 10_000_000) as u32;
                client
            };
            CoTaskMemFree(Some(format as *const _));
            let event = CreateEventW(None, false, false, None)?;
            client.SetEventHandle(event)?;
            let size = client.GetBufferSize()?;
            let render = client.GetService()?;
            let clock = client.GetService()?;
            Ok(Device { client, render, clock, event, channels, rate, period, size })
        }
    }
    fn run(&self, player: &mut Player, stop: &AtomicBool, stats: &Stats) -> windows::core::Result<()> {
        unsafe {
            // 짧은 주기에서는 두 주기를 채워 끊김을 막고, 10ms 주기에서는 한 주기만 채워 늦어지지 않게 한다
            let want = (self.period * (self.rate / 200).div_ceil(self.period.max(1)).max(1)).min(self.size);
            let clock_hz = self.clock.GetFrequency()? as f64;
            let mut counter = 0;
            QueryPerformanceFrequency(&mut counter)?;
            let counter_hz = counter as f64;
            let mut written = 0u64;
            // 스트림의 0번 샘플이 스피커에서 나간 시각(초, 성능 카운터 기준). 장치가 알려 주는 값이 조금씩 흔들려 고르게 편다
            let mut origin: Option<f64> = None;
            stats.period_us.store((self.period as u64 * 1_000_000 / self.rate as u64) as u32, Relaxed);
            self.client.Start()?;
            while !stop.load(Relaxed) {
                if WaitForSingleObject(self.event, 500) != WAIT_OBJECT_0 {
                    self.client.GetCurrentPadding()?; // 장치가 사라졌으면 여기서 오류가 난다
                    continue;
                }
                let padding = self.client.GetCurrentPadding()?;
                let n = want.saturating_sub(padding);
                if n == 0 {
                    continue;
                }
                let began = Instant::now();
                QueryPerformanceCounter(&mut counter)?;
                let now = counter as f64 / counter_hz;
                let (mut pos, mut at) = (0, 0);
                if self.clock.GetPosition(&mut pos, Some(&mut at)).is_ok() && pos > 0 {
                    let seen = at as f64 / 1e7 - pos as f64 / clock_hz;
                    origin = Some(match origin {
                        Some(o) if (seen - o).abs() < 0.02 => o + (seen - o) * 0.02,
                        _ => seen,
                    });
                }
                let ahead = match origin {
                    Some(o) => (o + written as f64 / self.rate as f64 - now).clamp(0.0, 1.0),
                    None => padding as f64 / self.rate as f64,
                };
                let ahead = Duration::from_secs_f64(ahead);
                written += n as u64;
                let data = self.render.GetBuffer(n)? as *mut f32;
                let out = std::slice::from_raw_parts_mut(data, n as usize * self.channels);
                player.render(out, self.channels, began + ahead, stats);
                self.render.ReleaseBuffer(n, 0)?;
                stats.measure(began, n as usize, self.rate as f64);
                stats.latency_us.store(ahead.as_micros() as u32, Relaxed);
            }
            let _ = self.client.Stop();
            Ok(())
        }
    }
}
impl Drop for Device {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.event);
        }
    }
}
pub enum Audio {
    Windows { stop: Arc<AtomicBool>, thread: thread::JoinHandle<(Player, Option<String>)> },
    Asio { driver: Asio, player: Arc<Mutex<Option<Player>>> },
}
impl Audio {
    pub fn finished(&self) -> bool {
        match self {
            Audio::Windows { thread, .. } => thread.is_finished(),
            Audio::Asio { driver, .. } => driver.needs_reset(),
        }
    }
    pub fn end(self) -> Result<(Player, Option<String>), String> {
        match self {
            Audio::Windows { stop, thread } => {
                stop.store(true, Relaxed);
                thread.join().map_err(|_| "소리를 만드는 중에 플러그인이 멈췄습니다".into())
            }
            Audio::Asio { mut driver, player } => {
                driver.stop();
                let p = player.lock().ok().and_then(|mut p| p.take());
                Ok((p.ok_or("소리를 만드는 중에 플러그인이 멈췄습니다")?, None))
            }
        }
    }
    /// 기본 장치가 바뀌면 멈춰서 다시 열게 한다
    pub fn follow(&self, device: &Option<String>) {
        if let Audio::Windows { stop, .. } = self {
            if device_id().is_some_and(|d| Some(d) != *device) {
                stop.store(true, Relaxed);
            }
        }
    }
}
fn play_asio(mut driver: Asio, player: Player, stats: Arc<Stats>) -> Result<Audio, (Player, String)> {
    let rate = driver.rate;
    let shared = Arc::new(Mutex::new(Some(player)));
    let inner = shared.clone();
    let started = driver.start(move |size, delay| {
        let us = |frames: usize| (frames as f64 / rate * 1e6) as u32;
        stats.period_us.store(us(size), Relaxed);
        stats.latency_us.store(us(delay), Relaxed);
        let mut mixed = vec![0.0; size * 2];
        Box::new(move |left, right| {
            let began = Instant::now();
            // 멈추는 순간 말고는 아무도 이 자물쇠를 잡지 않는다
            let Ok(mut p) = inner.try_lock() else { return };
            let Some(p) = p.as_mut() else { return };
            p.render(&mut mixed, 2, began + Duration::from_secs_f64(delay as f64 / rate), &stats);
            for (i, f) in mixed.chunks_exact(2).enumerate() {
                left[i] = f[0];
                right[i] = f[1];
            }
            stats.measure(began, left.len(), rate);
        })
    });
    match started {
        Ok(_) => Ok(Audio::Asio { driver, player: shared }),
        Err(e) => {
            drop(driver);
            let p = shared.lock().unwrap().take().unwrap();
            Err((p, e))
        }
    }
}
fn play(mut player: Player, stats: Arc<Stats>) -> Audio {
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let thread = thread::Builder::new()
        .name("audio".into())
        .spawn(move || {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                let _ = AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut 0);
            }
            let rate = player.synth.rate();
            let result = Device::open().and_then(|d| {
                if d.rate as f64 == rate { d.run(&mut player, &flag, &stats) } else { Ok(()) } // 그새 장치가 바뀌었다: 다시 준비
            });
            (player, result.err().map(|e| e.message()))
        })
        .unwrap();
    Audio::Windows { stop, thread }
}

/// 열 장치와 그 샘플레이트. ASIO를 못 열면 asio를 비우고 Windows 소리로 간다.
pub fn output(asio: &mut String) -> (Option<Asio>, Option<f64>) {
    let mut driver = None;
    if !asio.is_empty() {
        match Asio::open(asio) {
            Ok(d) => driver = Some(d),
            Err(e) => {
                say(json!({ "ev": "warn", "text": format!("ASIO를 열지 못해 Windows 소리로 냅니다: {e}") }));
                asio.clear();
            }
        }
    }
    let rate = driver.as_ref().map(|d| d.rate).or(mix_rate().ok().map(f64::from));
    (driver, rate)
}
pub fn start(driver: Option<Asio>, p: Player, stats: Arc<Stats>, asio: &mut String) -> Audio {
    match driver {
        None => play(p, stats),
        Some(d) => match play_asio(d, p, stats.clone()) {
            Ok(a) => a,
            Err((p, e)) => {
                say(json!({ "ev": "warn", "text": format!("ASIO를 열지 못해 Windows 소리로 냅니다: {e}") }));
                asio.clear();
                play(p, stats)
            }
        },
    }
}
/// 메시지를 처리하며 최대 15ms 기다린다
pub fn pump() {
    unsafe {
        MsgWaitForMultipleObjects(None, false, 15, QS_ALLINPUT);
        let mut m = MSG::default();
        while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
            let _ = TranslateMessage(&m);
            DispatchMessageW(&m);
        }
    }
}

// ---------- 플러그인 창 ----------
struct Editor {
    window: HWND,
    view: ComPtr<IPlugView>,
    _frame: ComPtr<IPlugFrame>,
}
thread_local! {
    static EDITOR: RefCell<Option<Editor>> = const { RefCell::new(None) };
}
struct Frame(HWND);
impl Class for Frame {
    type Interfaces = (IPlugFrame,);
}
impl IPlugFrameTrait for Frame {
    unsafe fn resizeView(&self, view: *mut IPlugView, size: *mut ViewRect) -> tresult {
        fit(self.0, &*size);
        if let Some(v) = vst3::ComRef::from_raw(view) {
            v.onSize(size);
        }
        kResultOk
    }
}
unsafe fn fit(window: HWND, size: &ViewRect) {
    let mut r = RECT { left: 0, top: 0, right: size.right - size.left, bottom: size.bottom - size.top };
    let style = WINDOW_STYLE(GetWindowLongW(window, GWL_STYLE) as u32);
    let _ = AdjustWindowRectExForDpi(&mut r, style, false, WINDOW_EX_STYLE(0), GetDpiForWindow(window));
    let _ = SetWindowPos(window, None, 0, 0, r.right - r.left, r.bottom - r.top, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
}
/// 작업 표시줄에 가리지 않게 가운데 놓는다. 화면보다 크면 제목 표시줄이 보이도록 왼쪽 위에 맞춘다.
unsafe fn center(window: HWND) {
    let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
    let mut r = RECT::default();
    if GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &mut info).as_bool() && GetWindowRect(window, &mut r).is_ok() {
        let a = info.rcWork;
        let x = a.left + ((a.right - a.left - (r.right - r.left)) / 2).max(0);
        let y = a.top + ((a.bottom - a.top - (r.bottom - r.top)) / 2).max(0);
        let _ = SetWindowPos(window, None, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    }
}
unsafe extern "system" fn window_proc(window: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_CLOSE => {
            close_editor();
            return LRESULT(0);
        }
        WM_SIZE => {
            // 플러그인이 스스로 크기를 바꾸는 중이면 이미 빌려 간 상태라 건너뛴다
            EDITOR.with(|e| {
                if let Ok(e) = e.try_borrow() {
                    if let Some(e) = e.as_ref().filter(|e| e.view.canResize() == kResultTrue) {
                        let (width, height) = ((l.0 & 0xffff) as i32, (l.0 >> 16 & 0xffff) as i32);
                        let mut r = ViewRect { left: 0, top: 0, right: width, bottom: height };
                        if width > 0 && height > 0 {
                            e.view.onSize(&mut r);
                        }
                    }
                }
            });
        }
        _ => {}
    }
    DefWindowProcW(window, msg, w, l)
}
pub fn close_editor() {
    let Some(e) = EDITOR.with(|e| e.borrow_mut().take()) else { return };
    unsafe {
        e.view.setFrame(null_mut());
        e.view.removed();
        let _ = DestroyWindow(e.window);
    }
    SAVE.store(true, Relaxed); // 창을 닫을 때마다 고른 음색을 저장한다
    say(json!({ "ev": "editor", "open": false }));
}
pub fn open_editor(plugin: &Instrument, name: &str) -> Result<(), String> {
    unsafe {
        if let Some(w) = EDITOR.with(|e| e.borrow().as_ref().map(|e| e.window)) {
            let _ = ShowWindow(w, SW_RESTORE);
            let _ = SetForegroundWindow(w);
            return Ok(());
        }
        let Instrument::Vst(plugin, _) = plugin;
        let view = ComPtr::from_raw(plugin.controller.createView(Vst::ViewType::kEditor)).ok_or("이 플러그인에는 조작 창이 없습니다")?;
        if view.isPlatformTypeSupported(kPlatformTypeHWND) != kResultTrue {
            return Err("이 플러그인의 창은 Windows에서 열 수 없습니다".into());
        }
        let instance: HINSTANCE = GetModuleHandleW(None).map_err(|e| e.message())?.into();
        let class = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: instance,
            lpszClassName: w!("FirstDodoVst"),
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            hIcon: LoadIconW(Some(instance), PCWSTR(32512 as *const u16)).unwrap_or_default(), // Tauri가 넣은 앱 아이콘
            ..Default::default()
        };
        RegisterClassW(&class); // 두 번째부터는 이미 있다는 오류인데 그대로 쓰면 된다
        let mut style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN;
        if view.canResize() == kResultTrue {
            style |= WS_THICKFRAME | WS_MAXIMIZEBOX;
        }
        let window = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            w!("FirstDodoVst"),
            &HSTRING::from(format!("{name} - FirstDodo")),
            style,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            800,
            600,
            None,
            None,
            Some(instance),
            None,
        )
        .map_err(|e| e.message())?;
        if let Some(s) = view.cast::<IPlugViewContentScaleSupport>() {
            s.setContentScaleFactor(GetDpiForWindow(window) as f32 / 96.0);
        }
        let frame = ComWrapper::new(Frame(window)).to_com_ptr::<IPlugFrame>().unwrap();
        view.setFrame(frame.as_ptr());
        let mut size = ViewRect { left: 0, top: 0, right: 800, bottom: 600 };
        view.getSize(&mut size);
        fit(window, &size);
        if view.attached(window.0, kPlatformTypeHWND) != kResultOk {
            let _ = DestroyWindow(window);
            return Err("플러그인 창을 열지 못했습니다".into());
        }
        if view.getSize(&mut size) == kResultOk {
            fit(window, &size);
        }
        center(window);
        let _ = ShowWindow(window, SW_SHOW);
        let _ = SetForegroundWindow(window);
        EDITOR.with(|e| *e.borrow_mut() = Some(Editor { window, view, _frame: frame }));
        say(json!({ "ev": "editor", "open": true }));
        Ok(())
    }
}

