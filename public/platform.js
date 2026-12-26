// 앱(Tauri)과 개발용 브라우저의 차이를 여기에서만 다룬다: 저장, 네이티브 MIDI, 바깥 링크
const T = window.__TAURI__;
export const native = Boolean(T);

const api = async (method, path, data) => {
  const r = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status}`);
  return r.json();
};
export const store = native
  ? {
      load: () => T.core.invoke('load_all'),
      saveProgress: (value) => T.core.invoke('save_progress', { value }),
      saveSong: (value) => T.core.invoke('save_song', { id: value.id, value }),
      deleteSong: (id) => T.core.invoke('delete_song', { id }),
    }
  : {
      load: async () => {
        const [progress, songs] = await Promise.all([api('GET', '/api/progress'), api('GET', '/api/songs')]);
        return { progress, songs, dir: 'data (dev)' };
      },
      saveProgress: (value) => api('PUT', '/api/progress', value),
      saveSong: (value) => api('PUT', `/api/songs/${value.id}`, value),
      deleteSong: (id) => api('DELETE', `/api/songs/${id}`),
    };

// 네이티브 쪽 시계와 화면 시계를 잇는다. 전달이 가장 빨랐던 순간을 기준으로 삼으면
// 화면이 바빠 늦게 도착한 음도 실제로 친 시각으로 되돌릴 수 있다.
export class ClockBridge {
  constructor() { this.offset = Infinity; }
  toLocal(remote, arrived) {
    this.offset = Math.min(this.offset, arrived - remote);
    return remote + this.offset;
  }
}

// 네이티브 MIDI가 있으면 연결하고 true
export async function nativeMidi({ message, devices }) {
  if (!native) return false;
  const clock = new ClockBridge();
  await T.event.listen('midi', ({ payload }) => message(payload.data, clock.toLocal(payload.t, performance.now())));
  await T.event.listen('midi-devices', ({ payload }) => devices(payload));
  return T.core.invoke('midi_start');
}

// 플러그인 음원: Windows는 VST3, macOS는 VST3·AU, iOS는 AUv3. 데스크톱은 별도 프로세스, iOS는 앱 안에서 돌고,
// 마스터 키보드 소리는 Rust가 바로 보낸다. iPadOS 웹뷰는 userAgent가 Macintosh로 나올 수 있어 터치로 가른다.
const ua = navigator.userAgent;
const os = ua.includes('Windows') ? 'windows'
  : /iPhone|iPad|iPod/.test(ua) || (ua.includes('Macintosh') && navigator.maxTouchPoints > 0) ? 'ios'
    : ua.includes('Macintosh') ? 'mac' : '';
export const vst = native && os
  ? {
      os,
      list: () => T.core.invoke('vst_list'),
      open: ({ path, cid }, output) => T.core.invoke('vst_open', { path, cid, output }),
      close: () => T.core.invoke('vst_close'),
      send: (message) => T.core.invoke('vst_send', { message }),
      live: (on, octave) => T.core.invoke('vst_live', { on, octave }),
      listen: (fn) => T.event.listen('vst', ({ payload }) => fn(payload)),
    }
  : null;
export const refreshMidi = () => T.core.invoke('midi_start');

// iPadOS는 줄인 창의 왼쪽 위에 창 단추를 얹는데 웹뷰에는 그 자리를 알리는 값이 없다. 화면보다 작으면 줄인 창이다.
// 켜질 때는 작게 잡혔다가 resize 이벤트 없이 커지므로, 화면 높이를 따르는 body를 지켜본다.
if (native && os === 'ios') {
  new ResizeObserver(() => document.documentElement.classList.toggle('windowed', innerWidth * innerHeight < screen.width * screen.height)).observe(document.body);
}

if (native) {
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[target="_blank"]');
    if (!a) return;
    e.preventDefault();
    T.opener.openUrl(a.href);
  });
}
