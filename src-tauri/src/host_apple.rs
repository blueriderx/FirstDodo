//! macOS·iOS 공통: CoreAudio 출력을 음원 루프(vst_host)의 소리 장치로 쓴다.
use crate::core_audio::{self, Output};
use crate::vst_host::{Player, Stats};
use std::{
    cell::Cell,
    sync::{atomic::Ordering::Relaxed, Arc, Mutex},
    time::Instant,
};

pub fn mix_rate() -> Option<u32> {
    core_audio::device().map(|d| d.1 as u32)
}
/// 장치와 샘플레이트를 함께 본다: 둘 중 하나가 바뀌면 다시 연다
pub fn device_id() -> Option<String> {
    core_audio::device().map(|(id, rate)| format!("{id}@{rate}"))
}
pub fn output(_asio: &mut String) -> ((), Option<f64>) {
    ((), mix_rate().map(f64::from))
}

pub struct Audio {
    out: Option<Output>,
    player: Arc<Mutex<Option<Player>>>,
    error: Option<String>,
    moved: Cell<bool>,
}
pub fn start(_: (), p: Player, stats: Arc<Stats>, _asio: &mut String) -> Audio {
    let rate = p.synth.rate();
    let player = Arc::new(Mutex::new(Some(p)));
    let inner = player.clone();
    let st = stats.clone();
    let opened = Output::open(Box::new(move |out, heard| {
        let began = Instant::now();
        // 멈추는 순간 말고는 아무도 이 자물쇠를 잡지 않는다
        let Ok(mut p) = inner.try_lock() else { return out.fill(0.0) };
        let Some(p) = p.as_mut() else { return out.fill(0.0) };
        p.render(out, 2, heard, &st);
        st.measure(began, out.len() / 2, rate);
        st.latency_us.store(heard.saturating_duration_since(began).as_micros() as u32, Relaxed);
    }));
    let (out, error) = match opened {
        Ok(o) => {
            stats.period_us.store((o.frames as f64 / o.rate * 1e6) as u32, Relaxed);
            (Some(o), None)
        }
        Err(e) => (None, Some(e)),
    };
    // 그새 장치의 샘플레이트가 바뀌었으면 다시 준비한다
    let moved = out.as_ref().is_some_and(|o| o.rate != rate);
    Audio { out, player, error, moved: Cell::new(moved) }
}
impl Audio {
    pub fn finished(&self) -> bool {
        self.moved.get() || self.out.is_none()
    }
    pub fn end(mut self) -> Result<(Player, Option<String>), String> {
        drop(self.out.take());
        let p = self.player.lock().ok().and_then(|mut p| p.take());
        Ok((p.ok_or("소리를 만드는 중에 플러그인이 멈췄습니다")?, self.error))
    }
    pub fn follow(&self, device: &Option<String>) {
        if device_id().is_some_and(|d| Some(d) != *device) {
            self.moved.set(true);
        }
    }
}
