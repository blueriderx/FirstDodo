//! 측정 도구: 스피커로 나가는 소리를 녹음해 시각과 함께 저장한다.
//!   cargo run --example loopback -- <초> <출력 파일>   (32비트 실수 모노, 표준 출력에 샘플레이트와 시작 시각)
#[cfg(not(windows))]
fn main() {}
#[cfg(windows)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
    use windows::Win32::{Media::Audio::*, System::Com::*, System::Performance::*};
    let args: Vec<String> = std::env::args().collect();
    let secs: f64 = args[1].parse()?;
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        let all: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let client: IAudioClient = all.GetDefaultAudioEndpoint(eRender, eConsole)?.Activate(CLSCTX_ALL, None)?;
        let f = client.GetMixFormat()?;
        let (ch, rate) = ((*f).nChannels as usize, (*f).nSamplesPerSec as f64);
        client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 5_000_000, 0, f, None)?;
        let cap: IAudioCaptureClient = client.GetService()?;
        let (mut hz, mut q) = (0, 0);
        QueryPerformanceFrequency(&mut hz)?;
        QueryPerformanceCounter(&mut q)?;
        let zero = q as f64 / hz as f64;
        let wall = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs_f64() * 1000.0;
        client.Start()?;
        println!("{{\"rate\":{rate},\"start\":{wall:.3}}}");
        let mut out = vec![0f32; (secs * rate) as usize];
        let mut next = 0usize;
        let began = Instant::now();
        while began.elapsed().as_secs_f64() < secs {
            std::thread::sleep(Duration::from_millis(5));
            while cap.GetNextPacketSize()? > 0 {
                let (mut p, mut n, mut flags, mut pos, mut qpc) = (std::ptr::null_mut(), 0, 0, 0u64, 0u64);
                cap.GetBuffer(&mut p, &mut n, &mut flags, Some(&mut pos), Some(&mut qpc))?;
                // 아무 소리도 없으면 묶음이 오지 않으므로, 시각이 크게 어긋날 때만 자리를 옮긴다
                let at = ((qpc as f64 / 1e7 - zero) * rate).max(0.0) as usize;
                if at.abs_diff(next) > (rate * 0.005) as usize {
                    next = at;
                }
                let data = std::slice::from_raw_parts(p as *const f32, n as usize * ch);
                for i in 0..n as usize {
                    if next + i < out.len() && flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 == 0 {
                        out[next + i] = (data[i * ch] + data[i * ch + 1.min(ch - 1)]) / 2.0;
                    }
                }
                next += n as usize;
                cap.ReleaseBuffer(n)?;
            }
        }
        std::fs::write(&args[2], out.iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>())?;
    }
    Ok(())
}
