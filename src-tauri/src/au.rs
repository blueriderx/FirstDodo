//! Audio Unit 악기 (macOS·iOS): 목록, 열기, 건반·페달, 렌더, 음색 저장.
//! 목록의 cid는 type·subtype·manufacturer 12바이트 + 0 4바이트를 32자리 hex로 쓴다(VST3 cid와 같은 모양).
use crate::core_audio::check;
use block2::RcBlock;
use objc2_audio_toolbox::*;
use objc2_core_audio_types::*;
use objc2_core_foundation::*;
use std::{
    cell::Cell,
    ffi::c_void,
    ptr::{null, null_mut, NonNull},
    sync::{
        atomic::{AtomicBool, Ordering::Relaxed},
        mpsc,
    },
};

/// 악기가 더는 소리를 만들지 못한다(렌더가 거듭 실패했거나 iOS가 AUv3 프로세스를 끝냈다). 음원 루프가 보고 끝낸다.
pub static DEAD: AtomicBool = AtomicBool::new(false);

pub struct Entry {
    pub cid: String,
    pub name: String,
    pub vendor: String,
}

fn cid(d: &AudioComponentDescription) -> String {
    format!("{:08x}{:08x}{:08x}00000000", d.componentType, d.componentSubType, d.componentManufacturer)
}
/// AU 이름은 "제조사: 이름"이다
fn split(full: &str) -> (String, String) {
    match full.split_once(':') {
        Some((v, n)) => (v.trim().into(), n.trim().into()),
        None => (String::new(), full.trim().into()),
    }
}
/// Apple 악기 중 쓸 것. AUSampler·AUMIDISynth는 악기 파일을 따로 불러와야 해서 그대로는 소리가 쓸모없다.
fn wanted(d: &AudioComponentDescription) -> bool {
    if d.componentManufacturer != kAudioUnitManufacturer_Apple {
        return true;
    }
    #[cfg(target_os = "macos")]
    return d.componentSubType == 0x646c7320; // 'dls ' DLSMusicDevice
    #[cfg(target_os = "ios")]
    return cfg!(debug_assertions) && d.componentSubType == 0x73616d70; // 'samp' 시험용 AUSampler
}

fn each(mut f: impl FnMut(AudioComponent, &AudioComponentDescription)) {
    let any = AudioComponentDescription { componentType: kAudioUnitType_MusicDevice, componentSubType: 0, componentManufacturer: 0, componentFlags: 0, componentFlagsMask: 0 };
    unsafe {
        let mut c = null_mut();
        loop {
            c = AudioComponentFindNext(c, NonNull::from(&any));
            if c.is_null() {
                break;
            }
            let mut d = any;
            if AudioComponentGetDescription(c, NonNull::from(&mut d)) == 0 && wanted(&d) {
                f(c, &d);
            }
        }
    }
}

/// 설치된 악기. 플러그인을 열지 않는다.
pub fn list() -> Vec<Entry> {
    let mut out = Vec::new();
    each(|c, d| unsafe {
        let mut name: *const CFString = null();
        if AudioComponentCopyName(c, NonNull::from(&mut name)) != 0 {
            return;
        }
        let Some(name) = NonNull::new(name as *mut CFString) else { return };
        let (vendor, name) = split(&CFRetained::from_raw(name).to_string());
        out.push(Entry { cid: cid(d), name, vendor });
    });
    out
}

/// 연 악기. 메인 스레드에서 다룬다.
pub struct Unit {
    pub unit: AudioUnit,
    rate: Cell<f64>,
}

impl Unit {
    pub fn open(id: &str, state: Option<&[u8]>) -> Result<Unit, String> {
        let mut found = None;
        each(|c, d| {
            if cid(d) == id {
                found.get_or_insert(c);
            }
        });
        let unit = instantiate(found.ok_or("이 파일에 그 음원이 없습니다")?)?;
        let me = Unit { unit, rate: Cell::new(48000.0) };
        unsafe { check(AudioUnitInitialize(unit), "플러그인을 켜지 못했습니다")? };
        if let Some(s) = state {
            me.restore(s);
        }
        Ok(me)
    }

    /// 출력 샘플레이트에 맞춰 준비한다. 장치가 바뀌면 다시 부른다.
    pub fn activate(&self, rate: f64, max: usize) -> Result<Render, String> {
        unsafe {
            AudioUnitUninitialize(self.unit);
            let format = AudioStreamBasicDescription {
                mSampleRate: rate,
                mFormatID: kAudioFormatLinearPCM,
                mFormatFlags: kAudioFormatFlagsNativeFloatPacked | kAudioFormatFlagIsNonInterleaved,
                mBytesPerPacket: 4,
                mFramesPerPacket: 1,
                mBytesPerFrame: 4,
                mChannelsPerFrame: 2,
                mBitsPerChannel: 32,
                mReserved: 0,
            };
            let set = |id, data: *const c_void, size: usize, scope| AudioUnitSetProperty(self.unit, id, scope, 0, data, size as u32);
            if set(kAudioUnitProperty_StreamFormat, &format as *const _ as _, size_of_val(&format), kAudioUnitScope_Output) != 0 {
                return Err(format!("플러그인이 이 샘플레이트를 지원하지 않습니다: {rate} Hz"));
            }
            let frames = max as u32;
            set(kAudioUnitProperty_MaximumFramesPerSlice, &frames as *const u32 as _, 4, kAudioUnitScope_Global);
            check(AudioUnitInitialize(self.unit), "플러그인을 켜지 못했습니다")?;
        }
        self.rate.set(rate);
        Ok(Render::new(self.unit, rate, max))
    }

    /// 고른 음색(ClassInfo)을 바이너리 plist로
    pub fn state(&self) -> Option<Vec<u8>> {
        unsafe {
            let mut plist: *const CFType = null();
            let mut size = size_of_val(&plist) as u32;
            if AudioUnitGetProperty(self.unit, kAudioUnitProperty_ClassInfo, kAudioUnitScope_Global, 0, NonNull::from(&mut plist).cast(), NonNull::from(&mut size)) != 0 {
                return None;
            }
            let plist = CFRetained::from_raw(NonNull::new(plist as *mut CFType)?);
            let data = CFPropertyListCreateData(None, Some(&plist), CFPropertyListFormat::BinaryFormat_v1_0, 0, null_mut())?;
            Some(std::slice::from_raw_parts(data.byte_ptr(), data.length() as usize).to_vec())
        }
    }
    fn restore(&self, bytes: &[u8]) {
        unsafe {
            let Some(data) = CFData::new(None, bytes.as_ptr(), bytes.len() as CFIndex) else { return };
            let Some(plist) = CFPropertyListCreateWithData(None, Some(&data), 0, null_mut(), null_mut()) else { return };
            let p: *const CFType = &*plist;
            AudioUnitSetProperty(self.unit, kAudioUnitProperty_ClassInfo, kAudioUnitScope_Global, 0, &p as *const _ as _, size_of_val(&p) as u32);
        }
    }
    pub fn latency_samples(&self) -> u32 {
        unsafe {
            let mut s = 0f64;
            let mut size = 8u32;
            AudioUnitGetProperty(self.unit, kAudioUnitProperty_Latency, kAudioUnitScope_Global, 0, NonNull::from(&mut s).cast(), NonNull::from(&mut size));
            (s * self.rate.get()).max(0.0) as u32
        }
    }
    pub fn close(&self) {
        unsafe {
            AudioUnitUninitialize(self.unit);
            AudioComponentInstanceDispose(self.unit);
        }
    }
}

/// AUv3는 비동기로만 만들 수 있다. 알림이 메인 run loop로 올 수 있어 돌리면서 기다린다.
fn instantiate(c: AudioComponent) -> Result<AudioUnit, String> {
    let (tx, rx) = mpsc::channel::<(usize, i32)>();
    let done = RcBlock::new(move |u: AudioComponentInstance, status: i32| {
        let _ = tx.send((u as usize, status));
    });
    unsafe { AudioComponentInstantiate(c, AudioComponentInstantiationOptions(0), &done) };
    let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while std::time::Instant::now() < end {
        // 다른 스레드(iOS)에서는 돌 run loop 소스가 없어 run_in_mode가 바로 돌아오므로 여기서 기다린다
        match rx.recv_timeout(std::time::Duration::from_millis(1)) {
            Ok((u, 0)) if u != 0 => return Ok(u as AudioUnit),
            Ok((_, status)) => return check(status.min(-1), "플러그인을 만들지 못했습니다").map(|_| null_mut()),
            Err(_) => {
                CFRunLoop::run_in_mode(unsafe { kCFRunLoopDefaultMode }, 0.01, true);
            }
        }
    }
    Err("플러그인을 만들지 못했습니다".into())
}

#[repr(C)]
struct Buffers {
    count: u32,
    list: [AudioBuffer; 2],
}

/// 오디오 스레드에서 도는 부분. 여기서는 메모리를 새로 잡지 않는다.
pub struct Render {
    unit: AudioUnit,
    bufs: Vec<Vec<f32>>,
    io: Buffers,
    time: AudioTimeStamp,
    pub rate: f64,
    n: usize,
    /// 잇달아 실패한 렌더 수
    failed: u32,
}
// AU 규약상 렌더는 한 스레드에서만 부른다
unsafe impl Send for Render {}

impl Render {
    fn new(unit: AudioUnit, rate: f64, max: usize) -> Render {
        let mut bufs = vec![vec![0f32; max]; 2];
        let buffer = |b: &mut Vec<f32>| AudioBuffer { mNumberChannels: 1, mDataByteSize: 0, mData: b.as_mut_ptr().cast() };
        let io = Buffers { count: 2, list: [buffer(&mut bufs[0]), buffer(&mut bufs[1])] };
        let mut time: AudioTimeStamp = unsafe { std::mem::zeroed() };
        time.mFlags = AudioTimeStampFlags::SampleTimeValid;
        Render { unit, bufs, io, time, rate, n: 0, failed: 0 }
    }
    pub fn note(&self, offset: usize, on: bool, pitch: i16, velocity: f32) {
        let v = if on { ((velocity * 127.0).round() as u32).clamp(1, 127) } else { 0 };
        unsafe { MusicDeviceMIDIEvent(self.unit, if on { 0x90 } else { 0x80 }, pitch as u32, v, offset as u32) };
    }
    /// MIDI CC (값 0..1)
    pub fn cc(&self, number: u32, value: f64) {
        unsafe { MusicDeviceMIDIEvent(self.unit, 0xb0, number & 127, (value * 127.0).round().clamp(0.0, 127.0) as u32, 0) };
    }
    pub fn run(&mut self, n: usize) {
        for (b, buf) in self.io.list.iter_mut().zip(&mut self.bufs) {
            b.mDataByteSize = (n * 4) as u32;
            b.mData = buf.as_mut_ptr().cast();
        }
        let mut flags = AudioUnitRenderActionFlags(0);
        let r = unsafe { AudioUnitRender(self.unit, &mut flags, NonNull::from(&self.time), 0, n as u32, NonNull::from(&mut self.io).cast()) };
        self.failed = if r == 0 { 0 } else { self.failed + 1 };
        if self.failed == 20 {
            DEAD.store(true, Relaxed);
        }
        if r != 0 {
            for (b, buf) in self.io.list.iter_mut().zip(&mut self.bufs) {
                buf[..n].fill(0.0);
                b.mData = buf.as_mut_ptr().cast();
            }
        }
        self.time.mSampleTime += n as f64;
        self.n = n;
    }
    pub fn channel(&self, i: usize) -> &[f32] {
        // AU가 자기 버퍼를 가리키게 바꿔 놓을 수 있어 목록의 포인터를 읽는다
        unsafe { std::slice::from_raw_parts(self.io.list[i.min(1)].mData as *const f32, self.n) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_ids() {
        assert_eq!(split("Apple: DLSMusicDevice"), ("Apple".into(), "DLSMusicDevice".into()));
        assert_eq!(split("Solo"), (String::new(), "Solo".into()));
        let d = AudioComponentDescription { componentType: 0x61756d75, componentSubType: 0x646c7320, componentManufacturer: 0x6170706c, componentFlags: 0, componentFlagsMask: 0 };
        let id = cid(&d);
        assert_eq!(id, "61756d75646c73206170706c00000000");
        assert!(id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())); // vst_open이 받는 모양
    }
}
