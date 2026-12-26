//! VST3 플러그인 하나를 불러와 다룬다. 호스트 프로세스(vst_host.rs) 안에서만 쓴다.
#![cfg_attr(target_os = "ios", allow(dead_code))] // iOS는 AUv3만 쓰고 이 파일에서는 공통 타입만 쓴다
use std::{
    cell::{Cell, RefCell, UnsafeCell},
    collections::HashMap,
    ffi::{c_char, c_void, CStr, CString},
    path::Path,
    ptr::{null, null_mut},
    sync::mpsc::Sender,
};
use vst3::{Class, ComPtr, ComWrapper, Interface, Steinberg::Vst::*, Steinberg::*};
#[cfg(windows)]
use windows::{
    core::{s, HSTRING},
    Win32::{
        Foundation::HMODULE,
        System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH},
    },
};

pub const MAX_BLOCK: usize = 1024;

/// 오디오 스레드가 음원에 하는 일. VST3(Processor)와 AU가 같은 모양으로 따른다.
pub trait Synth: Send {
    fn note(&self, offset: usize, on: bool, pitch: i16, velocity: f32);
    fn param(&self, id: ParamID, value: ParamValue);
    /// n 프레임을 만든다. 결과는 channel()로 읽는다.
    fn run(&mut self, n: usize);
    fn channel(&self, i: usize) -> &[f32];
    fn rate(&self) -> f64;
    /// 페달을 스스로 처리하면 그 파라미터 번호. 없으면 호스트가 음을 붙잡아 둔다.
    fn pedal(&self) -> Option<ParamID>;
    fn finish(self: Box<Self>);
}

/// 오디오 스레드로 가는 명령
pub enum Msg {
    Note { on: bool, pitch: i16, velocity: f32 },
    Pedal(bool),
    /// 정해진 시각에 '들려야' 하는 음들
    Play(Vec<(std::time::Instant, bool, i16, f32)>),
    Stop,
    Gain(f32),
    /// 플러그인 창에서 돌린 손잡이
    Param(ParamID, ParamValue),
}

// ---------- 호스트가 플러그인에 내주는 객체 ----------
#[derive(Default)]
pub struct Stream {
    data: RefCell<Vec<u8>>,
    pos: Cell<usize>,
}
impl Stream {
    pub fn with(data: Vec<u8>) -> ComWrapper<Stream> {
        ComWrapper::new(Stream { data: RefCell::new(data), pos: Cell::new(0) })
    }
}
impl Class for Stream {
    type Interfaces = (IBStream,);
}
impl IBStreamTrait for Stream {
    unsafe fn read(&self, buffer: *mut c_void, n: int32, done: *mut int32) -> tresult {
        let data = self.data.borrow();
        let from = self.pos.get().min(data.len());
        let len = (n.max(0) as usize).min(data.len() - from);
        std::ptr::copy_nonoverlapping(data[from..].as_ptr(), buffer as *mut u8, len);
        self.pos.set(from + len);
        if !done.is_null() {
            *done = len as int32;
        }
        kResultOk
    }
    unsafe fn write(&self, buffer: *mut c_void, n: int32, done: *mut int32) -> tresult {
        let len = n.max(0) as usize;
        let mut data = self.data.borrow_mut();
        let end = self.pos.get() + len;
        if data.len() < end {
            data.resize(end, 0);
        }
        std::ptr::copy_nonoverlapping(buffer as *const u8, data[self.pos.get()..].as_mut_ptr(), len);
        self.pos.set(end);
        if !done.is_null() {
            *done = n;
        }
        kResultOk
    }
    unsafe fn seek(&self, pos: int64, mode: int32, result: *mut int64) -> tresult {
        let base = match mode {
            0 => 0,
            1 => self.pos.get() as i64,
            _ => self.data.borrow().len() as i64,
        };
        self.pos.set((base + pos).max(0) as usize);
        if !result.is_null() {
            *result = self.pos.get() as i64;
        }
        kResultOk
    }
    unsafe fn tell(&self, pos: *mut int64) -> tresult {
        *pos = self.pos.get() as i64;
        kResultOk
    }
}

enum Attr {
    Int(i64),
    Float(f64),
    Text(Vec<u16>),
    Bytes(Vec<u8>),
}
#[derive(Default)]
struct Attributes(RefCell<HashMap<CString, Attr>>);
impl Attributes {
    unsafe fn set(&self, id: *const c_char, v: Attr) -> tresult {
        self.0.borrow_mut().insert(CStr::from_ptr(id).to_owned(), v);
        kResultOk
    }
}
impl Class for Attributes {
    type Interfaces = (IAttributeList,);
}
impl IAttributeListTrait for Attributes {
    unsafe fn setInt(&self, id: *const c_char, value: int64) -> tresult {
        self.set(id, Attr::Int(value))
    }
    unsafe fn getInt(&self, id: *const c_char, value: *mut int64) -> tresult {
        match self.0.borrow().get(CStr::from_ptr(id)) {
            Some(Attr::Int(v)) => *value = *v,
            _ => return kResultFalse,
        }
        kResultOk
    }
    unsafe fn setFloat(&self, id: *const c_char, value: f64) -> tresult {
        self.set(id, Attr::Float(value))
    }
    unsafe fn getFloat(&self, id: *const c_char, value: *mut f64) -> tresult {
        match self.0.borrow().get(CStr::from_ptr(id)) {
            Some(Attr::Float(v)) => *value = *v,
            _ => return kResultFalse,
        }
        kResultOk
    }
    unsafe fn setString(&self, id: *const c_char, string: *const TChar) -> tresult {
        let mut len = 0;
        while *string.add(len) != 0 {
            len += 1;
        }
        self.set(id, Attr::Text(std::slice::from_raw_parts(string, len + 1).to_vec()))
    }
    unsafe fn getString(&self, id: *const c_char, string: *mut TChar, bytes: uint32) -> tresult {
        let map = self.0.borrow();
        let Some(Attr::Text(v)) = map.get(CStr::from_ptr(id)) else { return kResultFalse };
        let room = bytes as usize / 2;
        if room == 0 {
            return kResultFalse;
        }
        let n = v.len().min(room);
        std::ptr::copy_nonoverlapping(v.as_ptr(), string, n);
        *string.add(n - 1) = 0;
        kResultOk
    }
    unsafe fn setBinary(&self, id: *const c_char, data: *const c_void, n: uint32) -> tresult {
        let bytes = if n == 0 { Vec::new() } else { std::slice::from_raw_parts(data as *const u8, n as usize).to_vec() };
        self.set(id, Attr::Bytes(bytes))
    }
    unsafe fn getBinary(&self, id: *const c_char, data: *mut *const c_void, n: *mut uint32) -> tresult {
        match self.0.borrow().get(CStr::from_ptr(id)) {
            Some(Attr::Bytes(v)) => {
                *data = v.as_ptr() as *const c_void;
                *n = v.len() as u32;
                kResultOk
            }
            _ => kResultFalse,
        }
    }
}

struct Message {
    id: RefCell<CString>,
    attributes: ComPtr<IAttributeList>,
}
impl Class for Message {
    type Interfaces = (IMessage,);
}
impl IMessageTrait for Message {
    unsafe fn getMessageID(&self) -> FIDString {
        self.id.borrow().as_ptr()
    }
    unsafe fn setMessageID(&self, id: FIDString) {
        *self.id.borrow_mut() = if id.is_null() { CString::default() } else { CStr::from_ptr(id).to_owned() };
    }
    unsafe fn getAttributes(&self) -> *mut IAttributeList {
        self.attributes.as_ptr()
    }
}

struct Host;
impl Class for Host {
    type Interfaces = (IHostApplication,);
}
impl IHostApplicationTrait for Host {
    unsafe fn getName(&self, name: *mut String128) -> tresult {
        let text: Vec<u16> = "FirstDodo\0".encode_utf16().collect();
        (&mut *name)[..text.len()].copy_from_slice(&text);
        kResultOk
    }
    unsafe fn createInstance(&self, cid: *mut TUID, _iid: *mut TUID, obj: *mut *mut c_void) -> tresult {
        let id = &*(cid as *const [u8; 16]);
        let attributes = || ComWrapper::new(Attributes::default()).to_com_ptr::<IAttributeList>().unwrap();
        *obj = if *id == IMessage::IID {
            let m = Message { id: RefCell::default(), attributes: attributes() };
            ComWrapper::new(m).to_com_ptr::<IMessage>().unwrap().into_raw() as *mut c_void
        } else if *id == IAttributeList::IID {
            attributes().into_raw() as *mut c_void
        } else {
            *obj = null_mut();
            return kNoInterface;
        };
        kResultOk
    }
}

struct Handler(Sender<Msg>);
impl Class for Handler {
    type Interfaces = (IComponentHandler,);
}
impl IComponentHandlerTrait for Handler {
    unsafe fn beginEdit(&self, _: ParamID) -> tresult {
        kResultOk
    }
    unsafe fn performEdit(&self, id: ParamID, value: ParamValue) -> tresult {
        let _ = self.0.send(Msg::Param(id, value));
        kResultOk
    }
    unsafe fn endEdit(&self, _: ParamID) -> tresult {
        kResultOk
    }
    unsafe fn restartComponent(&self, _: int32) -> tresult {
        kResultOk
    }
}

// ---------- process()에 넘기는 목록. 오디오 스레드만 만진다 ----------
pub struct Events(UnsafeCell<Vec<Event>>);
impl Events {
    fn list(&self) -> &mut Vec<Event> {
        unsafe { &mut *self.0.get() }
    }
}
impl Class for Events {
    type Interfaces = (IEventList,);
}
impl IEventListTrait for Events {
    unsafe fn getEventCount(&self) -> int32 {
        self.list().len() as int32
    }
    unsafe fn getEvent(&self, index: int32, e: *mut Event) -> tresult {
        let Some(v) = self.list().get(index as usize) else { return kInvalidArgument };
        *e = *v;
        kResultOk
    }
    unsafe fn addEvent(&self, e: *mut Event) -> tresult {
        let list = self.list();
        if list.len() < list.capacity() {
            list.push(*e);
        }
        kResultOk
    }
}
struct Queue {
    id: Cell<ParamID>,
    points: UnsafeCell<Vec<(int32, ParamValue)>>,
}
impl Queue {
    fn points(&self) -> &mut Vec<(int32, ParamValue)> {
        unsafe { &mut *self.points.get() }
    }
}
impl Class for Queue {
    type Interfaces = (IParamValueQueue,);
}
impl IParamValueQueueTrait for Queue {
    unsafe fn getParameterId(&self) -> ParamID {
        self.id.get()
    }
    unsafe fn getPointCount(&self) -> int32 {
        self.points().len() as int32
    }
    unsafe fn getPoint(&self, index: int32, offset: *mut int32, value: *mut ParamValue) -> tresult {
        let Some(p) = self.points().get(index as usize) else { return kInvalidArgument };
        *offset = p.0;
        *value = p.1;
        kResultOk
    }
    unsafe fn addPoint(&self, offset: int32, value: ParamValue, index: *mut int32) -> tresult {
        let points = self.points();
        if points.len() == points.capacity() {
            points.pop(); // 가장 최근 값만 남으면 된다
        }
        points.push((offset, value));
        if !index.is_null() {
            *index = points.len() as int32 - 1;
        }
        kResultOk
    }
}
pub struct Changes {
    pool: Vec<(ComWrapper<Queue>, ComPtr<IParamValueQueue>)>,
    used: Cell<usize>,
}
impl Changes {
    fn new() -> ComWrapper<Changes> {
        let pool = (0..128)
            .map(|_| {
                let q = ComWrapper::new(Queue { id: Cell::new(0), points: UnsafeCell::new(Vec::with_capacity(16)) });
                let p = q.to_com_ptr::<IParamValueQueue>().unwrap();
                (q, p)
            })
            .collect();
        ComWrapper::new(Changes { pool, used: Cell::new(0) })
    }
    fn set(&self, id: ParamID, value: ParamValue) {
        unsafe {
            let q = self.addParameterData(&id, null_mut());
            if let Some(q) = vst3::ComRef::from_raw(q) {
                q.addPoint(0, value, null_mut());
            }
        }
    }
}
impl Class for Changes {
    type Interfaces = (IParameterChanges,);
}
impl IParameterChangesTrait for Changes {
    unsafe fn getParameterCount(&self) -> int32 {
        self.used.get() as int32
    }
    unsafe fn getParameterData(&self, index: int32) -> *mut IParamValueQueue {
        if (0..self.used.get() as int32).contains(&index) { self.pool[index as usize].1.as_ptr() } else { null_mut() }
    }
    unsafe fn addParameterData(&self, id: *const ParamID, index: *mut int32) -> *mut IParamValueQueue {
        let n = self.used.get();
        let at = (0..n).find(|i| self.pool[*i].0.id.get() == *id).unwrap_or(n);
        if at == self.pool.len() {
            return null_mut();
        }
        if at == n {
            self.pool[at].0.id.set(*id);
            self.pool[at].0.points().clear();
            self.used.set(n + 1);
        }
        if !index.is_null() {
            *index = at as int32;
        }
        self.pool[at].1.as_ptr()
    }
}

// ---------- 모듈 ----------
pub struct ClassEntry {
    pub cid: String,
    pub name: String,
    pub vendor: String,
}
pub struct Module {
    factory: ComPtr<IPluginFactory>,
}

type GetFactory = unsafe extern "system" fn() -> *mut IPluginFactory;

/// 파일 하나인 플러그인과 폴더 묶음(.vst3/Contents/x86_64-win/이름.vst3)을 모두 받는다
#[cfg(windows)]
fn binary(path: &Path) -> std::path::PathBuf {
    if path.is_dir() {
        let arch = if cfg!(target_arch = "aarch64") { "arm64-win" } else { "x86_64-win" };
        path.join("Contents").join(arch).join(path.file_name().unwrap_or_default())
    } else {
        path.to_owned()
    }
}
fn chars(s: &[c_char]) -> String {
    let bytes: Vec<u8> = s.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
    String::from_utf8_lossy(&bytes).into_owned()
}
fn hex(id: &TUID) -> String {
    id.iter().map(|b| format!("{:02x}", *b as u8)).collect()
}
fn unhex(s: &str) -> Option<TUID> {
    let mut id = [0 as c_char; 16];
    if s.len() != 32 || !s.is_ascii() {
        return None;
    }
    for (i, b) in id.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()? as c_char;
    }
    Some(id)
}

#[cfg(windows)]
unsafe fn entry(path: &Path) -> Result<GetFactory, String> {
    let file = binary(path);
    let lib: HMODULE = LoadLibraryExW(&HSTRING::from(file.as_path()), None, LOAD_WITH_ALTERED_SEARCH_PATH)
        .map_err(|e| format!("파일을 열지 못했습니다: {}", e.message()))?;
    if let Some(init) = GetProcAddress(lib, s!("InitDll")) {
        let init: unsafe extern "system" fn() -> bool = std::mem::transmute(init);
        if !init() {
            return Err("플러그인이 시작을 거부했습니다".into());
        }
    }
    let get = GetProcAddress(lib, s!("GetPluginFactory")).ok_or("VST3 플러그인이 아닙니다")?;
    Ok(std::mem::transmute::<_, GetFactory>(get))
}

/// macOS는 .vst3 폴더 묶음을 CFBundle로 연다. 바이너리는 Contents/MacOS 안에 있다.
#[cfg(target_os = "macos")]
unsafe fn entry(path: &Path) -> Result<GetFactory, String> {
    use objc2_core_foundation::*;
    use std::os::unix::ffi::OsStrExt;
    let bytes = path.as_os_str().as_bytes();
    let url = CFURL::from_file_system_representation(None, bytes.as_ptr(), bytes.len() as CFIndex, true).ok_or("파일을 열지 못했습니다")?;
    let bundle = CFBundle::new(None, Some(&url)).ok_or("VST3 플러그인이 아닙니다")?;
    let arch = if cfg!(target_arch = "aarch64") { kCFBundleExecutableArchitectureARM64 } else { kCFBundleExecutableArchitectureX86_64 };
    if let Some(list) = bundle.executable_architectures() {
        let fits = (0..list.count()).any(|i| {
            let mut v = 0i32;
            let n = &*(list.value_at_index(i) as *const CFNumber);
            n.value(CFNumberType::SInt32Type, &mut v as *mut i32 as *mut c_void) && v as u32 == arch
        });
        if !fits {
            return Err("이 Mac에서 돌지 않는 플러그인입니다 (Intel 전용일 수 있습니다)".into());
        }
    }
    if !bundle.load_executable_and_return_error(null_mut()) {
        return Err("파일을 열지 못했습니다".into());
    }
    let find = |name: &str| bundle.function_pointer_for_name(Some(&CFString::from_str(name)));
    let init = find("bundleEntry");
    if !init.is_null() {
        let init: unsafe extern "C" fn(*const CFBundle) -> bool = std::mem::transmute(init);
        if !init(&*bundle) {
            return Err("플러그인이 시작을 거부했습니다".into());
        }
    }
    let get = find("GetPluginFactory");
    if get.is_null() {
        return Err("VST3 플러그인이 아닙니다".into());
    }
    std::mem::forget(bundle); // 묶음은 프로세스가 끝날 때까지 내리지 않는다
    Ok(std::mem::transmute::<*mut c_void, GetFactory>(get))
}

/// iOS에는 VST3가 없다(악기는 AUv3)
#[cfg(target_os = "ios")]
unsafe fn entry(_: &Path) -> Result<GetFactory, String> {
    Err("VST3 플러그인이 아닙니다".into())
}

impl Module {
    pub fn load(path: &Path) -> Result<Module, String> {
        unsafe {
            let get = entry(path)?;
            let factory = ComPtr::from_raw(get()).ok_or("플러그인 목록을 얻지 못했습니다")?;
            Ok(Module { factory }) // DLL은 프로세스가 끝날 때까지 내리지 않는다
        }
    }

    /// 악기만 골라 준다 (이펙트는 건반으로 소리를 낼 수 없다)
    pub fn instruments(&self) -> Vec<ClassEntry> {
        let mut list = Vec::new();
        unsafe {
            let Some(f2) = self.factory.cast::<IPluginFactory2>() else { return list };
            for i in 0..self.factory.countClasses() {
                let mut c: PClassInfo2 = std::mem::zeroed();
                if f2.getClassInfo2(i, &mut c) != kResultOk || chars(&c.category) != "Audio Module Class" {
                    continue;
                }
                if chars(&c.subCategories).split('|').any(|s| s == "Instrument") {
                    list.push(ClassEntry { cid: hex(&c.cid), name: chars(&c.name), vendor: chars(&c.vendor) });
                }
            }
        }
        list
    }

    fn create<I: Interface>(&self, cid: &TUID) -> Option<ComPtr<I>> {
        unsafe {
            let mut obj = null_mut();
            let r = self.factory.createInstance(cid.as_ptr(), I::IID.as_ptr() as *const c_char, &mut obj);
            if r != kResultOk { None } else { ComPtr::from_raw(obj as *mut I) }
        }
    }
}

// ---------- 플러그인 인스턴스 ----------
pub struct Plugin {
    component: ComPtr<IComponent>,
    pub controller: ComPtr<IEditController>,
    processor: ComPtr<IAudioProcessor>,
    _keep: (ComPtr<IHostApplication>, ComPtr<IComponentHandler>),
}

impl Plugin {
    pub fn open(module: &Module, cid: &str, state: Option<&[u8]>, tx: Sender<Msg>) -> Result<Plugin, String> {
        unsafe {
            let cid = unhex(cid).ok_or("잘못된 플러그인 번호")?;
            let host = ComWrapper::new(Host).to_com_ptr::<IHostApplication>().unwrap();
            let context = host.as_ptr() as *mut FUnknown;
            let component: ComPtr<IComponent> = module.create(&cid).ok_or("플러그인을 만들지 못했습니다")?;
            if component.initialize(context) != kResultOk {
                return Err("플러그인이 초기화되지 않았습니다. 정품 인증이 필요한지 단독 실행으로 확인해 주세요".into());
            }
            let controller = match component.cast::<IEditController>() {
                Some(c) => c,
                None => {
                    let mut id: TUID = [0; 16];
                    component.getControllerClassId(&mut id);
                    let c: ComPtr<IEditController> = module.create(&id).ok_or("플러그인 조작부를 만들지 못했습니다")?;
                    c.initialize(context);
                    if let (Some(a), Some(b)) = (component.cast::<IConnectionPoint>(), c.cast::<IConnectionPoint>()) {
                        a.connect(b.as_ptr());
                        b.connect(a.as_ptr());
                    }
                    c
                }
            };
            let handler = ComWrapper::new(Handler(tx)).to_com_ptr::<IComponentHandler>().unwrap();
            controller.setComponentHandler(handler.as_ptr());
            let processor = component.cast::<IAudioProcessor>().ok_or("소리를 만드는 플러그인이 아닙니다")?;
            let me = Plugin { component, controller, processor, _keep: (host, handler) };
            me.restore(state);
            Ok(me)
        }
    }

    unsafe fn restore(&self, state: Option<&[u8]>) {
        let split = state.and_then(|s| {
            let n = u32::from_le_bytes(s.get(..4)?.try_into().ok()?) as usize;
            Some((s.get(4..4 + n)?.to_vec(), s.get(4 + n..)?.to_vec()))
        });
        let read = |data: Vec<u8>| Stream::with(data).to_com_ptr::<IBStream>().unwrap();
        if let Some((a, b)) = split {
            self.component.setState(read(a.clone()).as_ptr());
            self.controller.setComponentState(read(a).as_ptr());
            if !b.is_empty() {
                self.controller.setState(read(b).as_ptr());
            }
        } else {
            let s = Stream::with(Vec::new());
            if self.component.getState(s.to_com_ptr::<IBStream>().unwrap().as_ptr()) == kResultOk {
                self.controller.setComponentState(read(s.data.take()).as_ptr());
            }
        }
    }

    /// 고른 음색을 다음에 그대로 되살리기 위한 상태
    pub fn state(&self) -> Option<Vec<u8>> {
        unsafe {
            let (a, b) = (Stream::with(Vec::new()), Stream::with(Vec::new()));
            if self.component.getState(a.to_com_ptr::<IBStream>().unwrap().as_ptr()) != kResultOk {
                return None;
            }
            self.controller.getState(b.to_com_ptr::<IBStream>().unwrap().as_ptr());
            let a = a.data.take();
            let mut out = (a.len() as u32).to_le_bytes().to_vec();
            out.extend(a);
            out.extend(b.data.take());
            Some(out)
        }
    }

    /// 출력 장치의 샘플레이트에 맞춰 준비한다. 장치가 바뀌면 다시 부른다.
    pub fn activate(&self, rate: f64) -> Result<Processor, String> {
        unsafe {
            let (audio, event) = (MediaTypes_::kAudio as MediaType, MediaTypes_::kEvent as MediaType);
            let (input, output) = (BusDirections_::kInput as BusDirection, BusDirections_::kOutput as BusDirection);
            self.component.setActive(0);
            let ins = self.component.getBusCount(audio, input);
            let outs = self.component.getBusCount(audio, output);
            if outs < 1 {
                return Err("소리 출력이 없는 플러그인입니다".into());
            }
            let arr = |dir, n: i32| -> Vec<SpeakerArrangement> {
                (0..n)
                    .map(|i| {
                        let mut a = SpeakerArr::kStereo;
                        self.processor.getBusArrangement(dir, i, &mut a);
                        a
                    })
                    .collect()
            };
            let (mut a_in, mut a_out) = (arr(input, ins), arr(output, outs));
            a_out[0] = SpeakerArr::kStereo;
            self.processor.setBusArrangements(a_in.as_mut_ptr(), ins, a_out.as_mut_ptr(), outs);
            let mut setup = ProcessSetup {
                processMode: ProcessModes_::kRealtime as int32,
                symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
                maxSamplesPerBlock: MAX_BLOCK as int32,
                sampleRate: rate,
            };
            if self.processor.setupProcessing(&mut setup) != kResultOk {
                return Err(format!("플러그인이 이 샘플레이트를 지원하지 않습니다: {rate} Hz"));
            }
            let width = |dir, i| {
                let mut b: BusInfo = std::mem::zeroed();
                self.component.getBusInfo(audio, dir, i, &mut b);
                b.channelCount.clamp(0, 64) as usize
            };
            let inputs: Vec<usize> = (0..ins).map(|i| width(input, i)).collect();
            let outputs: Vec<usize> = (0..outs).map(|i| width(output, i)).collect();
            self.component.activateBus(audio, output, 0, 1);
            if self.component.getBusCount(event, input) > 0 {
                self.component.activateBus(event, input, 0, 1);
            }
            if self.component.setActive(1) != kResultOk {
                return Err("플러그인을 켜지 못했습니다".into());
            }
            let mut id = 0;
            let pedal = self
                .controller
                .cast::<IMidiMapping>()
                .filter(|m| m.getMidiControllerAssignment(0, 0, 64, &mut id) == kResultOk)
                .map(|_| id);
            Ok(Processor::new(self.processor.clone(), inputs, outputs, rate, pedal))
        }
    }

    pub fn latency_samples(&self) -> u32 {
        unsafe { self.processor.getLatencySamples() }
    }
    pub fn close(&self) {
        unsafe {
            self.component.setActive(0);
            self.controller.setComponentHandler(null_mut());
            if self.component.cast::<IEditController>().is_none() {
                self.controller.terminate();
            }
            self.component.terminate();
        }
    }
}

/// 오디오 스레드에서 도는 부분. 여기서는 메모리를 새로 잡지 않는다.
pub struct Processor {
    processor: ComPtr<IAudioProcessor>,
    bufs: Vec<Vec<f32>>,
    _ptrs: Vec<Vec<*mut f32>>,
    inputs: Vec<AudioBusBuffers>,
    outputs: Vec<AudioBusBuffers>,
    events: (ComWrapper<Events>, ComPtr<IEventList>),
    params: (ComWrapper<Changes>, ComPtr<IParameterChanges>),
    params_out: (ComWrapper<Changes>, ComPtr<IParameterChanges>),
    context: ProcessContext,
    first_out: usize,
    pub channels: usize,
    pub rate: f64,
    pub pedal_param: Option<ParamID>,
}
// 플러그인 규약상 process()는 전용 스레드 하나에서만 부른다
unsafe impl Send for Processor {}

impl Processor {
    fn new(processor: ComPtr<IAudioProcessor>, ins: Vec<usize>, outs: Vec<usize>, rate: f64, pedal_param: Option<ParamID>) -> Self {
        let mut bufs: Vec<Vec<f32>> = (0..ins.iter().chain(&outs).sum()).map(|_| vec![0.0; MAX_BLOCK]).collect();
        let mut all = bufs.iter_mut().map(|b| b.as_mut_ptr());
        let mut ptrs: Vec<Vec<*mut f32>> = ins.iter().chain(&outs).map(|n| all.by_ref().take(*n).collect()).collect();
        let mut buses = ptrs.iter_mut().map(|p| AudioBusBuffers {
            numChannels: p.len() as int32,
            silenceFlags: 0,
            __field0: AudioBusBuffers__type0 { channelBuffers32: p.as_mut_ptr() },
        });
        let inputs = buses.by_ref().take(ins.len()).collect();
        let outputs = buses.collect();
        let changes = || {
            let c = Changes::new();
            let p = c.to_com_ptr::<IParameterChanges>().unwrap();
            (c, p)
        };
        let events = ComWrapper::new(Events(UnsafeCell::new(Vec::with_capacity(512))));
        let events_ptr = events.to_com_ptr::<IEventList>().unwrap();
        let mut context: ProcessContext = unsafe { std::mem::zeroed() };
        context.state = (ProcessContext_::StatesAndFlags_::kTempoValid | ProcessContext_::StatesAndFlags_::kTimeSigValid | ProcessContext_::StatesAndFlags_::kContTimeValid) as u32;
        context.sampleRate = rate;
        context.tempo = 120.0;
        context.timeSigNumerator = 4;
        context.timeSigDenominator = 4;
        unsafe { processor.setProcessing(1) };
        Processor {
            processor,
            bufs,
            _ptrs: ptrs,
            inputs,
            outputs,
            events: (events, events_ptr),
            params: changes(),
            params_out: changes(),
            context,
            first_out: ins.iter().sum(),
            channels: outs[0],
            rate,
            pedal_param,
        }
    }

}

impl Synth for Processor {
    fn note(&self, offset: usize, on: bool, pitch: i16, velocity: f32) {
        let list = self.events.0.list();
        if list.len() == list.capacity() {
            return;
        }
        // 시각순으로 끼워 넣되, 같은 시각이면 들어온 순서를 지킨다 (정렬 함수는 메모리를 쓸 수 있다)
        let at = list.iter().rposition(|e| e.sampleOffset <= offset as int32).map_or(0, |i| i + 1);
        list.insert(at, Event {
            busIndex: 0,
            sampleOffset: offset as int32,
            ppqPosition: 0.0,
            flags: 0,
            r#type: if on { Event_::EventTypes_::kNoteOnEvent } else { Event_::EventTypes_::kNoteOffEvent } as u16,
            __field0: if on {
                Event__type0 { noteOn: NoteOnEvent { channel: 0, pitch, tuning: 0.0, velocity, length: 0, noteId: -1 } }
            } else {
                Event__type0 { noteOff: NoteOffEvent { channel: 0, pitch, velocity, noteId: -1, tuning: 0.0 } }
            },
        });
    }
    fn param(&self, id: ParamID, value: ParamValue) {
        self.params.0.set(id, value);
    }

    fn run(&mut self, n: usize) {
        unsafe {
            let mut data = ProcessData {
                processMode: ProcessModes_::kRealtime as int32,
                symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
                numSamples: n as int32,
                numInputs: self.inputs.len() as int32,
                numOutputs: self.outputs.len() as int32,
                inputs: if self.inputs.is_empty() { null_mut() } else { self.inputs.as_mut_ptr() },
                outputs: self.outputs.as_mut_ptr(),
                inputParameterChanges: self.params.1.as_ptr(),
                outputParameterChanges: self.params_out.1.as_ptr(),
                inputEvents: self.events.1.as_ptr(),
                outputEvents: null::<IEventList>() as *mut IEventList,
                processContext: &mut self.context,
            };
            for b in &mut self.bufs {
                b[..n].fill(0.0);
            }
            self.processor.process(&mut data);
            self.context.continousTimeSamples += n as i64;
            self.context.projectTimeSamples += n as i64;
        }
        self.events.0.list().clear();
        self.params.0.used.set(0);
        self.params_out.0.used.set(0);
    }
    fn channel(&self, i: usize) -> &[f32] {
        &self.bufs[self.first_out + i.min(self.channels.saturating_sub(1))]
    }
    fn rate(&self) -> f64 {
        self.rate
    }
    fn pedal(&self) -> Option<ParamID> {
        self.pedal_param
    }
    fn finish(self: Box<Self>) {
        unsafe { self.processor.setProcessing(0) };
    }
}
