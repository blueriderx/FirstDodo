//! ASIO 드라이버로 바로 소리를 낸다. Windows 공유 모드보다 지연이 훨씬 짧다.
//! 드라이버는 COM 객체 하나이고 콜백에 사용자 포인터가 없어서, 프로세스에 하나만 열 수 있다.
use std::{
    ffi::{c_char, c_void},
    ptr::null_mut,
    sync::{
        atomic::{AtomicBool, AtomicPtr, Ordering::*},
    },
};
use windows::{
    core::{w, GUID, HRESULT, PCWSTR, PWSTR},
    Win32::{
        Foundation::ERROR_SUCCESS,
        System::{
            Com::{CoGetClassObject, IClassFactory, CLSCTX_INPROC_SERVER},
            Registry::*,
        },
    },
};

#[repr(C)]
struct Vtbl {
    query: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT,
    add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
    init: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
    name: unsafe extern "system" fn(*mut c_void, *mut c_char),
    version: unsafe extern "system" fn(*mut c_void) -> i32,
    error: unsafe extern "system" fn(*mut c_void, *mut c_char),
    start: unsafe extern "system" fn(*mut c_void) -> i32,
    stop: unsafe extern "system" fn(*mut c_void) -> i32,
    channels: unsafe extern "system" fn(*mut c_void, *mut i32, *mut i32) -> i32,
    latencies: unsafe extern "system" fn(*mut c_void, *mut i32, *mut i32) -> i32,
    buffer_size: unsafe extern "system" fn(*mut c_void, *mut i32, *mut i32, *mut i32, *mut i32) -> i32,
    can_rate: unsafe extern "system" fn(*mut c_void, f64) -> i32,
    rate: unsafe extern "system" fn(*mut c_void, *mut f64) -> i32,
    set_rate: unsafe extern "system" fn(*mut c_void, f64) -> i32,
    clocks: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut i32) -> i32,
    set_clock: unsafe extern "system" fn(*mut c_void, i32) -> i32,
    position: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut c_void) -> i32,
    channel_info: unsafe extern "system" fn(*mut c_void, *mut ChannelInfo) -> i32,
    create: unsafe extern "system" fn(*mut c_void, *mut BufferInfo, i32, i32, *const Callbacks) -> i32,
    dispose: unsafe extern "system" fn(*mut c_void) -> i32,
    panel: unsafe extern "system" fn(*mut c_void) -> i32,
    future: unsafe extern "system" fn(*mut c_void, i32, *mut c_void) -> i32,
    ready: unsafe extern "system" fn(*mut c_void) -> i32,
}
#[repr(C, packed(4))]
struct BufferInfo {
    input: i32,
    channel: i32,
    buffers: [*mut c_void; 2],
}
#[repr(C)]
struct ChannelInfo {
    channel: i32,
    input: i32,
    active: i32,
    group: i32,
    kind: i32,
    name: [c_char; 32],
}
#[repr(C)]
struct Callbacks {
    switch: unsafe extern "system" fn(i32, i32),
    rate_changed: unsafe extern "system" fn(f64),
    message: unsafe extern "system" fn(i32, i32, *mut c_void, *mut f64) -> i32,
    switch_time: unsafe extern "system" fn(*mut c_void, i32, i32) -> *mut c_void,
}
static CALLBACKS: Callbacks = Callbacks { switch: on_switch, rate_changed: on_rate, message: on_message, switch_time: on_switch_time };

/// 프레임 수만큼 좌우 소리를 채우는 함수 (좌, 우)
pub type Fill = Box<dyn FnMut(&mut [f32], &mut [f32]) + Send>;
struct Running {
    fill: Fill,
    left: Vec<f32>,
    right: Vec<f32>,
    out: [[*mut c_void; 2]; 2],
    kind: i32,
    driver: *mut c_void,
    ready: bool,
}
static RUNNING: AtomicPtr<Running> = AtomicPtr::new(null_mut());
static BUSY: AtomicBool = AtomicBool::new(false);
static RESET: AtomicBool = AtomicBool::new(false);

unsafe fn vtbl(driver: *mut c_void) -> &'static Vtbl {
    &**(driver as *const *const Vtbl)
}
unsafe extern "system" fn on_switch(index: i32, _direct: i32) {
    BUSY.store(true, SeqCst);
    let running = RUNNING.load(SeqCst);
    if !running.is_null() {
        let r = &mut *running;
        (r.fill)(&mut r.left, &mut r.right);
        for (side, data) in [&r.left, &r.right].into_iter().enumerate() {
            write(r.out[side][(index & 1) as usize], r.kind, data);
        }
        if r.ready {
            (vtbl(r.driver).ready)(r.driver);
        }
    }
    BUSY.store(false, SeqCst);
}
unsafe extern "system" fn on_switch_time(_time: *mut c_void, index: i32, direct: i32) -> *mut c_void {
    on_switch(index, direct);
    null_mut()
}
unsafe extern "system" fn on_rate(_: f64) {
    RESET.store(true, SeqCst);
}
unsafe extern "system" fn on_message(what: i32, value: i32, _: *mut c_void, _: *mut f64) -> i32 {
    match what {
        1 => matches!(value, 1 | 2 | 3 | 5) as i32, // 이 중에 처리할 수 있는 것이 있는가
        2 => 2,                                     // ASIO 2
        3 | 5 => {
            // 버퍼 크기나 장치가 바뀌었다: 다시 연다
            RESET.store(true, SeqCst);
            1
        }
        _ => 0,
    }
}
const INT16: i32 = 16;
const INT24: i32 = 17;
const INT32: i32 = 18;
const FLOAT32: i32 = 19;
unsafe fn write(to: *mut c_void, kind: i32, data: &[f32]) {
    match kind {
        INT16 => data.iter().enumerate().for_each(|(i, v)| (to as *mut i16).add(i).write_unaligned((v * 32767.0) as i16)),
        INT24 => data.iter().enumerate().for_each(|(i, v)| {
            let b = ((v * 8388607.0) as i32).to_le_bytes();
            std::ptr::copy_nonoverlapping(b.as_ptr(), (to as *mut u8).add(i * 3), 3);
        }),
        INT32 => data.iter().enumerate().for_each(|(i, v)| (to as *mut i32).add(i).write_unaligned((*v as f64 * 2147483647.0) as i32)),
        _ => std::ptr::copy_nonoverlapping(data.as_ptr(), to as *mut f32, data.len()),
    }
}

/// 설치된 드라이버 (이름, 클래스 번호)
pub fn drivers() -> Vec<(String, String)> {
    let mut list = Vec::new();
    unsafe {
        let mut root = HKEY::default();
        if RegOpenKeyExW(HKEY_LOCAL_MACHINE, w!("SOFTWARE\\ASIO"), None, KEY_READ, &mut root) != ERROR_SUCCESS {
            return list;
        }
        for i in 0.. {
            let mut name = [0u16; 256];
            let mut n = name.len() as u32;
            if RegEnumKeyExW(root, i, Some(PWSTR(name.as_mut_ptr())), &mut n, None, None, None, None) != ERROR_SUCCESS {
                break;
            }
            let mut id = [0u16; 64];
            let mut bytes = 126;
            if RegGetValueW(root, PCWSTR(name.as_ptr()), w!("CLSID"), RRF_RT_REG_SZ, None, Some(id.as_mut_ptr() as *mut c_void), Some(&mut bytes)) == ERROR_SUCCESS {
                let text = |s: &[u16]| String::from_utf16_lossy(s.split(|c| *c == 0).next().unwrap_or(&[]));
                list.push((text(&name), text(&id)));
            }
        }
        let _ = RegCloseKey(root);
    }
    list
}

pub struct Asio {
    driver: *mut c_void,
    pub rate: f64,
    running: bool,
}
impl Asio {
    /// 메시지 루프가 도는 STA 스레드에서 부른다
    pub fn open(id: &str) -> Result<Asio, String> {
        unsafe {
            let id = GUID::try_from(id.trim_matches(['{', '}'])).map_err(|_| "잘못된 드라이버 번호")?;
            let factory: IClassFactory = CoGetClassObject(&id, CLSCTX_INPROC_SERVER, None).map_err(|e| e.message())?;
            // ASIO는 클래스 번호를 인터페이스 번호로도 쓴다
            let mut driver = null_mut();
            let raw = windows::core::Interface::as_raw(&factory);
            let table = windows::core::Interface::vtable(&factory);
            (table.CreateInstance)(raw, null_mut(), &id, &mut driver).ok().map_err(|e| e.message())?;
            if driver.is_null() {
                return Err("드라이버를 만들지 못했습니다".into());
            }
            let mut me = Asio { driver, rate: 0.0, running: false };
            if (vtbl(driver).init)(driver, null_mut()) != 1 {
                return Err(me.error("장치가 연결되어 있지 않거나 다른 프로그램이 쓰고 있습니다"));
            }
            if (vtbl(driver).rate)(driver, &mut me.rate) != 0 || me.rate < 8000.0 {
                return Err(me.error("샘플레이트를 읽지 못했습니다"));
            }
            Ok(me)
        }
    }
    unsafe fn error(&self, or: &str) -> String {
        let mut text = [0 as c_char; 256];
        (vtbl(self.driver).error)(self.driver, text.as_mut_ptr());
        let text: Vec<u8> = text.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
        if text.is_empty() { or.into() } else { format!("{or} ({})", String::from_utf8_lossy(&text)) }
    }

    /// 시작하고 (버퍼 프레임, 출력 지연 프레임)을 돌려준다
    pub fn start(&mut self, make: impl FnOnce(usize, usize) -> Fill) -> Result<(usize, usize), String> {
        unsafe {
            let (d, t) = (self.driver, vtbl(self.driver));
            let (mut ins, mut outs) = (0, 0);
            if (t.channels)(d, &mut ins, &mut outs) != 0 || outs < 1 {
                return Err(self.error("출력 채널이 없습니다"));
            }
            let (mut min, mut max, mut preferred, mut step) = (0, 0, 0, 0);
            if (t.buffer_size)(d, &mut min, &mut max, &mut preferred, &mut step) != 0 {
                return Err(self.error("버퍼 크기를 읽지 못했습니다"));
            }
            // 제어판에서 고른 크기를 따르되, 연주하기에 너무 길면 256으로 줄여 본다
            let fits = (min..=max).contains(&256) && (step <= 0 || (256 - min) % step == 0);
            let sizes = if preferred > 256 && fits { vec![256, preferred] } else { vec![preferred] };
            let right = if outs > 1 { 1 } else { 0 };
            let mut info = [0, right].map(|channel| BufferInfo { input: 0, channel, buffers: [null_mut(); 2] });
            let count = right + 1;
            let Some(size) = sizes.into_iter().find(|s| (t.create)(d, info.as_mut_ptr(), count, *s, &CALLBACKS) == 0) else {
                return Err(self.error("버퍼를 만들지 못했습니다"));
            };
            let mut c = ChannelInfo { channel: 0, input: 0, active: 0, group: 0, kind: -1, name: [0; 32] };
            (t.channel_info)(d, &mut c);
            if ![INT16, INT24, INT32, FLOAT32].contains(&c.kind) {
                (t.dispose)(d);
                return Err(format!("지원하지 않는 소리 형식입니다 ({})", c.kind));
            }
            let (mut in_delay, mut out_delay) = (0, 0);
            (t.latencies)(d, &mut in_delay, &mut out_delay);
            let (size, out_delay) = (size as usize, out_delay.max(size) as usize);
            let out = [info[0].buffers, info[right as usize].buffers];
            let running = Box::new(Running {
                fill: make(size, out_delay),
                left: vec![0.0; size],
                right: vec![0.0; size],
                out,
                kind: c.kind,
                driver: d,
                ready: (t.ready)(d) == 0,
            });
            RESET.store(false, SeqCst);
            RUNNING.store(Box::into_raw(running), SeqCst);
            self.running = true;
            if (t.start)(d) != 0 {
                let e = self.error("소리를 시작하지 못했습니다");
                self.stop();
                return Err(e);
            }
            Ok((size, out_delay))
        }
    }
    pub fn needs_reset(&self) -> bool {
        RESET.load(SeqCst)
    }
    /// 돌아온 뒤에는 콜백이 fill을 다시 부르지 않는다
    pub fn stop(&mut self) {
        if !std::mem::take(&mut self.running) {
            return;
        }
        unsafe {
            let t = vtbl(self.driver);
            (t.stop)(self.driver);
            let running = RUNNING.swap(null_mut(), SeqCst);
            while BUSY.load(SeqCst) {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            (t.dispose)(self.driver);
            if !running.is_null() {
                drop(Box::from_raw(running));
            }
        }
    }
}
impl Drop for Asio {
    fn drop(&mut self) {
        self.stop();
        unsafe { (vtbl(self.driver).release)(self.driver) };
    }
}
