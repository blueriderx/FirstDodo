//! 측정 도구: 출력 장치마다 공유·독점 모드의 주기와 실제 지연을 잰다. 무음만 내보낸다.
#[cfg(not(windows))]
fn main() {}
#[cfg(windows)]
fn main() -> windows::core::Result<()> {
    use windows::Win32::{Devices::FunctionDiscovery::PKEY_Device_FriendlyName, Foundation::*, Media::Audio::*, System::{Com::*, Performance::*, Threading::*}};
    unsafe fn run(client: &IAudioClient, rate: f64, whole: bool) -> windows::core::Result<(u32, f64)> {
        let event = CreateEventW(None, false, false, None)?;
        client.SetEventHandle(event)?;
        let size = client.GetBufferSize()?;
        let render: IAudioRenderClient = client.GetService()?;
        let clock: IAudioClock = client.GetService()?;
        let hz = clock.GetFrequency()? as f64;
        let (mut c, mut f, mut written, mut sum, mut n) = (0, 0, 0u64, 0.0, 0.0);
        QueryPerformanceFrequency(&mut f)?;
        if whole { render.GetBuffer(size)?; render.ReleaseBuffer(size, 2)?; written += size as u64; }
        client.Start()?;
        for i in 0..150 {
            WaitForSingleObject(event, 200);
            let room = if whole { size } else { (rate as u32 / 100).saturating_sub(client.GetCurrentPadding()?) };
            let (mut pos, mut at) = (0, 0);
            clock.GetPosition(&mut pos, Some(&mut at))?;
            QueryPerformanceCounter(&mut c)?;
            if i > 60 && pos > 0 { sum += written as f64 / rate - pos as f64 / hz - (c as f64 / f as f64 - at as f64 / 1e7); n += 1.0; }
            if room > 0 { render.GetBuffer(room)?; render.ReleaseBuffer(room, 2)?; written += room as u64; }
        }
        client.Stop()?;
        CloseHandle(event)?;
        Ok((size, sum / n * 1000.0))
    }
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        let all: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let default = all.GetDefaultAudioEndpoint(eRender, eConsole)?.GetId()?.to_string().unwrap();
        let list = all.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
        for i in 0..list.GetCount()? {
            let d = list.Item(i)?;
            let name = d.OpenPropertyStore(STGM_READ)?.GetValue(&PKEY_Device_FriendlyName)?;
            println!("{}{name}", if d.GetId()?.to_string().unwrap() == default { "* " } else { "  " });
            let c3: IAudioClient3 = d.Activate(CLSCTX_ALL, None)?;
            let f = c3.GetMixFormat()?;
            let rate = (*f).nSamplesPerSec as f64;
            let (mut a, mut b, mut lo, mut hi) = (0, 0, 0, 0);
            c3.GetSharedModeEnginePeriod(f, &mut a, &mut b, &mut lo, &mut hi)?;
            print!("    shared {rate} Hz, period {lo}..{hi}: ");
            println!("{:?}", c3.InitializeSharedAudioStream(AUDCLNT_STREAMFLAGS_EVENTCALLBACK, lo, f, None).and_then(|_| run(&c3.into(), rate, false)));
            for bits in [32u16, 24, 16] {
                let c: IAudioClient = d.Activate(CLSCTX_ALL, None)?;
                let align = bits / 8 * 2;
                let w = WAVEFORMATEX { wFormatTag: 1, nChannels: 2, nSamplesPerSec: rate as u32, nAvgBytesPerSec: rate as u32 * align as u32, nBlockAlign: align, wBitsPerSample: bits, cbSize: 0 };
                let mut x = WAVEFORMATEXTENSIBLE { Format: w, ..Default::default() };
                x.Format.wFormatTag = 0xFFFE;
                x.Format.cbSize = 22;
                x.Samples.wValidBitsPerSample = bits;
                x.dwChannelMask = 3;
                x.SubFormat = windows::core::GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
                let p = &x as *const _ as *const WAVEFORMATEX;
                let (mut normal, mut min) = (0, 0);
                c.GetDevicePeriod(Some(&mut normal), Some(&mut min))?;
                let mut r = c.Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, min, min, p, None);
                let mut c = c;
                if r.as_ref().is_err_and(|e| e.code() == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED) {
                    let n = c.GetBufferSize()?;
                    let hns = (1e7 * n as f64 / rate + 0.5) as i64;
                    c = d.Activate(CLSCTX_ALL, None)?;
                    r = c.Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, hns, hns, p, None);
                }
                println!("    exclusive {bits}bit min {:.1} ms: {:?}", min as f64 / 1e4, r.and_then(|_| run(&c, rate, true)).map_err(|e| e.message()));
            }
        }
    }
    Ok(())
}
