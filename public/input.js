// 건반 입력을 한 곳으로 모은다: MIDI 키보드, 화면 건반(마우스·터치), 컴퓨터 자판
// 이벤트: note {on, midi, velocity, time, source}, pedal {down}, devices {names, state}
import { T } from './i18n.js';
import { nativeMidi, refreshMidi } from './platform.js';

const TYPING = { KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7, KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11, KeyK: 12 };

export class Input extends EventTarget {
  constructor() {
    super();
    this.octave = 0;
    this.access = null;
    this.state = 'idle'; // idle | asking | ready | denied | unsupported
    this.names = [];
    this.busy = []; // 다른 프로그램이 차지해 열지 못한 키보드
    this.native = null;
    this.typing = new Map();
    addEventListener('keydown', (e) => this.key(e, true));
    addEventListener('keyup', (e) => this.key(e, false));
    addEventListener('blur', () => { for (const m of this.typing.values()) this.emit(false, m, 0, performance.now(), 'typing'); this.typing.clear(); });
  }
  emit(on, midi, velocity, time, source, raw = midi) {
    if (midi < 0 || midi > 127) return;
    this.dispatchEvent(new CustomEvent('note', { detail: { on, midi, velocity, time, source, raw } }));
  }
  key(e, on) {
    if (!(e.code in TYPING) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (on && (e.repeat || e.target.closest?.('input, select, textarea, dialog'))) return;
    if (on) {
      const midi = 60 + TYPING[e.code] - (e.shiftKey ? 12 : 0);
      this.typing.set(e.code, midi);
      this.emit(true, midi, 85, e.timeStamp || performance.now(), 'typing');
    } else if (this.typing.has(e.code)) {
      this.emit(false, this.typing.get(e.code), 0, performance.now(), 'typing');
      this.typing.delete(e.code);
    }
  }
  setState(state) {
    this.state = state;
    this.dispatchEvent(new CustomEvent('devices'));
  }
  async connect() {
    if (this.native) return void (await refreshMidi());
    this.native ??= await nativeMidi({
      message: (data, time) => this.message(data, time),
      devices: ({ names, busy }) => { this.names = names; this.busy = busy; this.setState('ready'); },
    }).catch((e) => { console.error(e); return false; });
    if (this.native) return;
    if (!navigator.requestMIDIAccess) return this.setState('unsupported');
    this.setState('asking');
    try {
      this.access = await navigator.requestMIDIAccess();
    } catch {
      return this.setState('denied');
    }
    this.access.onstatechange = () => this.scan();
    this.scan();
  }
  scan() {
    const inputs = [...this.access.inputs.values()].filter((i) => i.state !== 'disconnected');
    for (const i of inputs) i.onmidimessage = (e) => this.message(e.data, e.timeStamp || performance.now());
    this.names = inputs.map((i) => i.name || T('MIDI 키보드'));
    this.setState('ready');
  }
  message([status, a, b], time) {
    const kind = status & 0xf0;
    const midi = a + this.octave * 12;
    if (kind === 0x90 && b > 0) this.emit(true, midi, b, time, 'midi', a);
    else if (kind === 0x80 || kind === 0x90) this.emit(false, midi, 0, time, 'midi', a);
    else if (kind === 0xb0 && a === 64) this.dispatchEvent(new CustomEvent('pedal', { detail: { down: b >= 64 } }));
  }
}
