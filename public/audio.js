// 내장 피아노 음원과 메트로놈. 피아노는 녹음 샘플(public/piano, tools/piano-samples.mjs)로 내고,
// 샘플을 읽기 전이거나 읽지 못하면 합성음으로 낸다.
const PIANO = new URL('./piano/', import.meta.url);
const SAMPLE_GAIN = 0.7; // 합성음과 음량이 비슷하도록 잰 값
const SAMPLE_SHARP = 0.13; // 녹음한 피아노가 A=443Hz라 반음의 0.13만큼 높다. 영상·다른 악기와 맞게 440Hz로 내린다

// midi·세기에 맞는 샘플 구간. 구간은 SF2의 건반·세기 범위를 그대로 따른다.
export function pickZone(zones, midi, velocity) {
  const v = Math.min(127, Math.max(0, Math.round(velocity)));
  return zones.find((z) => midi >= z.key[0] && midi <= z.key[1] && v >= z.vel[0] && v <= z.vel[1]);
}

export class Audio {
  constructor() {
    this.ctx = null;
    this.enabled = true;
    this.volume = 0.8;
    this.live = new Map(); // 지금 누르고 있는 건반
    this.sustained = new Set();
    this.pedal = false;
    this.scheduled = new Set();
    this.external = null; // VST 음원에 명령을 보내는 함수. 있으면 음은 그쪽에서 내고 메트로놈만 여기서 낸다
    this.batch = [];
    this.samples = null;
    this.buffers = new Map();
    if (typeof OfflineAudioContext === 'function') setTimeout(() => this.loadSamples().catch((e) => console.warn('piano samples: using synth', e)));
  }
  // 앱이 켜지면 뒤에서 하나씩 읽는다(한꺼번에 디코드하면 느린 기기가 멈칫한다). 자주 쓰는 가운데 음부터.
  // 소리를 낼 AudioContext는 클릭 뒤에야 만들 수 있어서, 디코드는 파일과 같은 샘플레이트의 OfflineAudioContext로 한다.
  async loadSamples() {
    const get = async (name) => {
      const r = await fetch(new URL(name, PIANO));
      if (!r.ok) throw new Error(`${name}: ${r.status}`);
      return r;
    };
    const list = await (await get('samples.json')).json();
    this.samples = list;
    const files = [...new Map(list.zones.map((z) => [z.file, z])).values()].sort((a, b) => Math.abs(a.root - 64) - Math.abs(b.root - 64));
    const decoders = {};
    for (const z of files) {
      decoders[z.rate] ??= new OfflineAudioContext(1, 1, z.rate);
      const data = await (await get(z.file)).arrayBuffer();
      this.buffers.set(z.file, await decoders[z.rate].decodeAudioData(data));
    }
  }
  init() {
    if (this.ctx) return;
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    const c = this.ctx;
    this.master = c.createGain();
    this.master.gain.value = this.volume;
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 4;
    this.master.connect(comp).connect(c.destination);
    // 음역마다 배음 구성을 조금 달리한다: 낮은 음은 배음이 많고 높은 음은 맑다
    this.waves = [28, 16, 9, 5].map((n) => {
      const imag = new Float32Array(n + 1);
      for (let k = 1; k <= n; k++) imag[k] = (1 / k ** 1.25) * (k % 7 === 0 ? 0.25 : 1);
      return c.createPeriodicWave(new Float32Array(n + 1), imag);
    });
    const len = Math.floor(c.sampleRate * 0.03);
    this.noise = c.createBuffer(1, len, c.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
  }
  // 브라우저는 클릭 같은 조작이 있어야 소리를 허용한다. 허용되면 true.
  async resume() {
    this.init();
    if (this.ctx.state !== 'running') {
      await Promise.race([this.ctx.resume(), new Promise((r) => setTimeout(r, 400))]);
    }
    return this.ctx.state === 'running';
  }
  get running() { return this.ctx?.state === 'running'; }
  setVolume(v) {
    this.volume = v;
    if (this.master) this.master.gain.value = v;
    this.external?.({ c: 'gain', v });
  }
  setExternal(send) {
    this.external = send;
    this.batch = [];
    send?.({ c: 'gain', v: this.volume });
  }

  // 오디오 시각 t의 소리가 스피커에서 '들리는' performance 시각(ms)
  heardAt(t) {
    const ts = this.ctx.getOutputTimestamp?.();
    if (ts?.contextTime > 0 && ts.performanceTime > 0) return ts.performanceTime + (t - ts.contextTime) * 1000;
    return performance.now() + (t - this.ctx.currentTime + this.ctx.baseLatency + (this.ctx.outputLatency || 0)) * 1000;
  }

  voice(midi, velocity, at) {
    const z = this.samples && pickZone(this.samples.zones, midi, velocity);
    const buffer = z && this.buffers.get(z.file);
    if (!buffer) return this.synth(midi, velocity, at);
    const c = this.ctx;
    const src = c.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = 2 ** ((midi - z.root - SAMPLE_SHARP) / 12);
    const out = c.createGain();
    out.gain.value = SAMPLE_GAIN * z.gain * (velocity / 127) ** 1.3; // 합성음과 같은 곡선. SF2 기본값(제곱)이면 여린 반주가 묻힌다
    src.connect(out).connect(this.master);
    src.start(at);
    const { release } = this.samples; // SF2 release: 100dB 줄어드는 시간. 댐퍼가 닿은 듯 짧게 사라진다
    return {
      midi,
      release: (t) => {
        if (out.gain.cancelAndHoldAtTime) out.gain.cancelAndHoldAtTime(t);
        else out.gain.cancelScheduledValues(t);
        out.gain.setTargetAtTime(0, t, release / 11.5);
        src.stop(t + release);
      },
      ended: (fn) => { src.onended = fn; },
    };
  }
  synth(midi, velocity, at) {
    const c = this.ctx;
    const f = 440 * 2 ** ((midi - 69) / 12);
    const v = Math.max(0.05, velocity / 127);
    const out = c.createGain();
    const lp = c.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(Math.min(14000, f * (2.5 + 9 * v) + 500), at);
    lp.frequency.exponentialRampToValueAtTime(Math.min(9000, f * 2 + 250), at + 1.2);
    lp.connect(out).connect(this.master);
    const wave = this.waves[midi < 48 ? 0 : midi < 62 ? 1 : midi < 76 ? 2 : 3];
    const nodes = [-1.3, 1.3].map((cents) => {
      const o = c.createOscillator();
      o.setPeriodicWave(wave);
      o.frequency.value = f;
      o.detune.value = cents;
      o.connect(lp);
      o.start(at);
      return o;
    });
    const n = c.createBufferSource();
    n.buffer = this.noise;
    const ng = c.createGain();
    ng.gain.value = 0.25 * v;
    n.connect(ng).connect(lp);
    n.start(at);
    const peak = 0.3 * v ** 1.3;
    const decay = Math.min(9, Math.max(0.8, 5.5 * 2 ** ((55 - midi) / 18)));
    out.gain.setValueAtTime(0, at);
    out.gain.linearRampToValueAtTime(peak, at + 0.004);
    out.gain.exponentialRampToValueAtTime(peak * 0.45, at + 0.25);
    out.gain.exponentialRampToValueAtTime(0.0004, at + decay);
    for (const o of nodes) o.stop(at + decay + 0.05);
    return {
      midi,
      release: (t) => {
        if (out.gain.cancelAndHoldAtTime) out.gain.cancelAndHoldAtTime(t);
        else out.gain.cancelScheduledValues(t);
        out.gain.setTargetAtTime(0, t, 0.06);
        for (const o of nodes) o.stop(t + 0.5);
      },
      ended: (fn) => { nodes[0].onended = fn; },
    };
  }

  // direct: 마스터 키보드 음은 네이티브 쪽이 이미 VST로 보냈다
  noteOn(midi, velocity = 90, direct = false) {
    if (this.external) {
      if (!direct) this.external({ c: 'note', on: true, m: midi, v: velocity });
      return;
    }
    if (!this.enabled || !this.running) return;
    this.live.get(midi)?.release(this.ctx.currentTime);
    this.live.set(midi, this.voice(midi, velocity, this.ctx.currentTime));
  }
  noteOff(midi, direct = false) {
    if (this.external && !direct) this.external({ c: 'note', on: false, m: midi });
    const v = this.live.get(midi);
    if (!v) return;
    this.live.delete(midi);
    if (this.pedal) this.sustained.add(v);
    else v.release(this.ctx.currentTime);
  }
  setPedal(down) {
    this.pedal = down;
    if (down) return;
    for (const v of this.sustained) v.release(this.ctx.currentTime);
    this.sustained.clear();
  }

  // 듣기용 예약 연주
  play(midi, at, dur, velocity = 78) {
    if (!this.ctx) return;
    if (this.external) {
      if (this.batch.push([midi, at, Math.max(0.1, dur * 0.95), velocity]) === 1) queueMicrotask(() => this.flush());
      return;
    }
    const v = this.voice(midi, velocity, at);
    v.release(at + Math.max(0.1, dur * 0.95));
    this.scheduled.add(v);
    v.ended(() => this.scheduled.delete(v));
  }
  // 한꺼번에 예약한 음은 같은 기준 시각으로 보내야 서로 어긋나지 않는다. 메트로놈이 '들리는' 시각에 맞춘다.
  flush() {
    if (!this.batch.length || !this.external) return;
    const base = this.heardAt(0) - performance.now();
    this.external({ c: 'play', notes: this.batch.map(([m, at, dur, v]) => [m, base + at * 1000, dur * 1000, v]) });
    this.batch = [];
  }
  click(at, strong) {
    const c = this.ctx;
    const o = c.createOscillator();
    const g = c.createGain();
    o.frequency.value = strong ? 1760 : 1180;
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(strong ? 0.35 : 0.2, at + 0.001);
    g.gain.exponentialRampToValueAtTime(0.0005, at + 0.05);
    o.connect(g).connect(this.master);
    o.start(at);
    o.stop(at + 0.06);
    const item = { release: () => { try { o.stop(); } catch { /* 이미 끝남 */ } } };
    this.scheduled.add(item);
    o.onended = () => this.scheduled.delete(item);
  }
  stopScheduled() {
    this.batch = [];
    this.external?.({ c: 'stop' });
    for (const v of this.scheduled) v.release(this.ctx.currentTime);
    this.scheduled.clear();
  }
}
