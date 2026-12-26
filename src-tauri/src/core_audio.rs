//! CoreAudio 출력 (macOS·iOS). AudioUnit 하나에 렌더 콜백을 건다.
//! macOS는 기본 출력 장치를 그 장치의 샘플레이트로 연다(AUHAL). iOS는 RemoteIO.
#![cfg_attr(target_os = "ios", allow(dead_code))]
use objc2_audio_toolbox::*;
use objc2_core_audio_types::*;
use std::{
    ffi::c_void,
    ptr::{null_mut, NonNull},
    time::{Duration, Instant},
};

/// 인터리브 스테레오 버퍼와 그 첫 프레임이 스피커에서 들리는 시각을 받아 채운다. 오디오 스레드에서 불린다.
pub type Fill = Box<dyn FnMut(&mut [f32], Instant) + Send>;

struct Callback {
    fill: Fill,
    numer: u64,
    denom: u64,
    /// 장치가 받은 뒤 스피커까지 (장치 지연 + 스트림 지연)
    after: Duration,
}

pub struct Output {
    unit: AudioUnit,
    _callback: Box<Callback>,
    pub rate: f64,
    /// 한 번의 콜백이 채우는 프레임 수
    pub frames: u32,
}

extern "C" {
    fn mach_absolute_time() -> u64;
    fn mach_timebase_info(info: *mut [u32; 2]) -> i32;
}

pub(crate) fn check(status: i32, what: &str) -> Result<(), String> {
    if status == 0 { Ok(()) } else { Err(format!("{what} ({status})")) }
}

unsafe extern "C-unwind" fn render(
    refcon: NonNull<c_void>,
    _flags: NonNull<AudioUnitRenderActionFlags>,
    time: NonNull<AudioTimeStamp>,
    _bus: u32,
    frames: u32,
    data: *mut AudioBufferList,
) -> i32 {
    let cb = &mut *(refcon.as_ptr() as *mut Callback);
    let Some(list) = data.as_mut() else { return 0 };
    let b = &mut list.mBuffers[0];
    let n = (frames as usize * 2).min(b.mDataByteSize as usize / 4);
    let out = std::slice::from_raw_parts_mut(b.mData as *mut f32, n);
    let now = Instant::now();
    let t = time.as_ref();
    // mHostTime은 첫 프레임이 장치로 넘어가는 시각이다(안전 여유는 이미 들어 있다). 같은 시계(mach)라 지금과의 차이로 옮긴다.
    let ahead = if t.mFlags.contains(AudioTimeStampFlags::HostTimeValid) {
        let ticks = t.mHostTime.saturating_sub(mach_absolute_time());
        Duration::from_nanos((ticks as u128 * cb.numer as u128 / cb.denom.max(1) as u128) as u64)
    } else {
        Duration::ZERO
    };
    (cb.fill)(out, now + ahead + cb.after);
    0
}

impl Output {
    /// 지금 기본 출력 장치를 그 샘플레이트로 연다
    pub fn open(fill: Fill) -> Result<Output, String> {
        unsafe {
            #[cfg(target_os = "macos")]
            let (device, rate) = hal::device().ok_or("소리 장치가 없습니다")?;
            #[cfg(target_os = "macos")]
            let (frames, after) = (hal::short_buffer(device), hal::latency(device) as f64 / rate);
            #[cfg(target_os = "ios")]
            let (rate, frames, after) = session::start()?;
            let mut tb = [0u32; 2];
            mach_timebase_info(&mut tb);
            let mut callback = Box::new(Callback { fill, numer: tb[0] as u64, denom: tb[1] as u64, after: Duration::from_secs_f64(after.clamp(0.0, 1.0)) });
            let refcon = &mut *callback as *mut Callback as *mut c_void;

            let desc = AudioComponentDescription {
                componentType: kAudioUnitType_Output,
                #[cfg(target_os = "macos")]
                componentSubType: kAudioUnitSubType_HALOutput,
                #[cfg(target_os = "ios")]
                componentSubType: 0x72696f63, // 'rioc' RemoteIO
                componentManufacturer: kAudioUnitManufacturer_Apple,
                componentFlags: 0,
                componentFlagsMask: 0,
            };
            let component = AudioComponentFindNext(null_mut(), NonNull::from(&desc));
            if component.is_null() {
                return Err("소리 장치를 열지 못했습니다".into());
            }
            let mut unit: AudioUnit = null_mut();
            check(AudioComponentInstanceNew(component, NonNull::from(&mut unit)), "소리 장치를 열지 못했습니다")?;
            let out = Output { unit, _callback: callback, rate, frames }; // 실패하면 Drop이 유닛을 닫는다
            let set = |id, scope, data: *const c_void, size: usize| AudioUnitSetProperty(unit, id, scope, 0, data, size as u32);
            #[cfg(target_os = "macos")]
            check(set(kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, &device as *const u32 as _, 4), "소리 장치를 열지 못했습니다")?;
            let format = AudioStreamBasicDescription {
                mSampleRate: rate,
                mFormatID: kAudioFormatLinearPCM,
                mFormatFlags: kAudioFormatFlagsNativeFloatPacked,
                mBytesPerPacket: 8,
                mFramesPerPacket: 1,
                mBytesPerFrame: 8,
                mChannelsPerFrame: 2,
                mBitsPerChannel: 32,
                mReserved: 0,
            };
            check(set(kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, &format as *const _ as _, size_of_val(&format)), "지원하지 않는 소리 형식입니다")?;
            let proc_ = AURenderCallbackStruct { inputProc: Some(render), inputProcRefCon: refcon };
            check(set(kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, &proc_ as *const _ as _, size_of_val(&proc_)), "소리를 시작하지 못했습니다")?;
            check(AudioUnitInitialize(unit), "소리를 시작하지 못했습니다")?;
            check(AudioOutputUnitStart(unit), "소리를 시작하지 못했습니다")?;
            Ok(out)
        }
    }
}
impl Drop for Output {
    fn drop(&mut self) {
        unsafe {
            AudioOutputUnitStop(self.unit); // 돌던 콜백이 끝난 뒤에 돌아온다
            AudioUnitUninitialize(self.unit);
            AudioComponentInstanceDispose(self.unit);
        }
    }
}

/// 지금 출력 장치를 가리키는 값과 그 샘플레이트. 이것이 바뀌면 다시 연다. iOS는 소리가 중단된 동안 None.
pub fn device() -> Option<(String, f64)> {
    #[cfg(target_os = "macos")]
    return hal::device().map(|(id, rate)| (id.to_string(), rate));
    #[cfg(target_os = "ios")]
    return session::device();
}

#[cfg(target_os = "macos")]
mod hal {
    use objc2_core_audio::*;
    use objc2_core_audio_types::AudioValueRange;
    use std::ptr::{null, NonNull};

    fn address(selector: u32, scope: u32) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress { mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain }
    }
    fn get<T: Copy>(object: u32, selector: u32, scope: u32, mut value: T) -> Option<T> {
        let mut size = size_of::<T>() as u32;
        let a = address(selector, scope);
        let ok = unsafe { AudioObjectGetPropertyData(object, NonNull::from(&a), 0, null(), NonNull::from(&mut size), NonNull::from(&mut value).cast()) };
        (ok == 0).then_some(value)
    }
    pub fn device() -> Option<(u32, f64)> {
        let id = get(kAudioObjectSystemObject as u32, kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, 0u32).filter(|d| *d != 0)?;
        let rate = get(id, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, 0f64).filter(|r| *r > 0.0)?;
        Some((id, rate))
    }
    /// 장치가 허락하는 범위에서 버퍼를 128 프레임 정도로 줄인다. 못 바꾸면 원래 값.
    pub fn short_buffer(device: u32) -> u32 {
        let now = get(device, kAudioDevicePropertyBufferFrameSize, kAudioObjectPropertyScopeGlobal, 512u32).unwrap_or(512);
        let Some(range) = get(device, kAudioDevicePropertyBufferFrameSizeRange, kAudioObjectPropertyScopeGlobal, AudioValueRange { mMinimum: 0.0, mMaximum: 0.0 }) else { return now };
        let mut want = 128f64.clamp(range.mMinimum, range.mMaximum.max(range.mMinimum)) as u32;
        let a = address(kAudioDevicePropertyBufferFrameSize, kAudioObjectPropertyScopeGlobal);
        unsafe { AudioObjectSetPropertyData(device, NonNull::from(&a), 0, null(), 4, NonNull::from(&mut want).cast()) };
        get(device, kAudioDevicePropertyBufferFrameSize, kAudioObjectPropertyScopeGlobal, now).unwrap_or(now)
    }
    /// 장치가 받은 뒤 소리가 나기까지의 프레임 수: 장치 지연 + 첫 출력 스트림의 지연
    pub fn latency(device: u32) -> u32 {
        let own = get(device, kAudioDevicePropertyLatency, kAudioObjectPropertyScopeOutput, 0u32).unwrap_or(0);
        let stream = get(device, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput, 0u32)
            .and_then(|s| get(s, kAudioStreamPropertyLatency, kAudioObjectPropertyScopeGlobal, 0u32))
            .unwrap_or(0);
        own + stream
    }
}

/// iOS의 AVAudioSession. 음원을 쓸 때만 켠다. 화면의 WebAudio(메트로놈)와 함께 나도록 섞어 낸다.
#[cfg(target_os = "ios")]
pub mod session {
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2_avf_audio::*;
    use objc2_foundation::*;
    use std::{
        ptr::NonNull,
        sync::{
            atomic::{AtomicBool, AtomicU32, Ordering::Relaxed},
            Mutex, Once,
        },
        time::{Duration, Instant},
    };

    static INTERRUPTED: AtomicBool = AtomicBool::new(false);
    /// 중단이 끝나거나 미디어 서비스가 다시 시작될 때마다 늘린다: 장치 값이 바뀌어 다시 연다
    static GENERATION: AtomicU32 = AtomicU32::new(0);
    /// 켜지 못했으면 잠시 다시 시도하지 않는다(1초마다 오류 알림을 쏟아 내지 않게)
    static RETRY: Mutex<Option<Instant>> = Mutex::new(None);

    fn watch() {
        static ONCE: Once = Once::new();
        ONCE.call_once(|| unsafe {
            let center = NSNotificationCenter::defaultCenter();
            let observe = |name: Option<&NSString>, f: fn(&NSNotification)| {
                let block = RcBlock::new(move |n: NonNull<NSNotification>| f(n.as_ref()));
                std::mem::forget(center.addObserverForName_object_queue_usingBlock(name, None, None, &block));
            };
            observe(AVAudioSessionInterruptionNotification, |n| {
                let began = n
                    .userInfo()
                    .and_then(|u| u.objectForKey(AVAudioSessionInterruptionTypeKey.unwrap()))
                    .and_then(|v| v.downcast::<NSNumber>().ok())
                    .is_some_and(|v| v.unsignedIntegerValue() == 1);
                INTERRUPTED.store(began, Relaxed);
                if !began {
                    GENERATION.fetch_add(1, Relaxed);
                }
            });
            observe(AVAudioSessionMediaServicesWereResetNotification, |_| {
                GENERATION.fetch_add(1, Relaxed);
            });
        });
    }
    fn shared() -> Retained<AVAudioSession> {
        unsafe { AVAudioSession::sharedInstance() }
    }
    /// 켜고 (샘플레이트, 한 번에 채울 프레임, 출력 지연 초)
    pub fn start() -> Result<(f64, u32, f64), String> {
        watch();
        let s = shared();
        let on = unsafe {
            s.setCategory_withOptions_error(AVAudioSessionCategoryPlayback.unwrap(), AVAudioSessionCategoryOptions::MixWithOthers)
                .and_then(|_| {
                    let _ = s.setPreferredIOBufferDuration_error(0.005);
                    s.setActive_error(true)
                })
        };
        if let Err(e) = on {
            *RETRY.lock().unwrap() = Some(Instant::now() + Duration::from_secs(10));
            return Err(format!("소리 장치를 열지 못했습니다: {}", e.localizedDescription()));
        }
        let rate = unsafe { s.sampleRate() };
        Ok(unsafe { (rate, (s.IOBufferDuration() * rate).round() as u32, s.outputLatency()) })
    }
    pub fn stop() {
        let _ = unsafe { shared().setActive_withOptions_error(false, AVAudioSessionSetActiveOptions::NotifyOthersOnDeactivation) };
    }
    /// 출력 경로와 샘플레이트. 중단된 동안과 실패 뒤 잠시는 None이라 열지 않는다.
    pub fn device() -> Option<(String, f64)> {
        watch();
        let mut retry = RETRY.lock().unwrap();
        if retry.is_some_and(|t| Instant::now() < t) || INTERRUPTED.load(Relaxed) {
            return None;
        }
        *retry = None;
        let s = shared();
        let route = unsafe { s.currentRoute().outputs().firstObject().map(|p| p.UID().to_string()) }.unwrap_or_default();
        Some((format!("{route}#{}", GENERATION.load(Relaxed)), unsafe { s.sampleRate() }))
    }
}
