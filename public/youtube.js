// 유튜브 링크 해석, 영상 시각 ↔ 악보 박 변환, 플레이어 불러오기

import { T } from './i18n.js';
export function parseYouTube(text) {
  let u;
  try { u = new URL(/^https?:\/\//i.test(text.trim()) ? text.trim() : `https://${text.trim()}`); }
  catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  let id;
  if (host === 'youtu.be') id = u.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const [, kind, x] = u.pathname.split('/');
    id = kind === 'watch' ? u.searchParams.get('v') : ['shorts', 'embed', 'live', 'v'].includes(kind) ? x : null;
  }
  if (!/^[\w-]{11}$/.test(id ?? '')) return null;
  const t = u.searchParams.get('t') ?? u.searchParams.get('start') ?? '';
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(t);
  return { id, start: m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0 };
}

// anchors: [{beat, t(초)}] 오름차순. 점 사이는 직선으로 잇고, 바깥은 평균 빠르기(점이 하나면 bpm)로 늘인다.
export function makeSync(anchors, bpm) {
  const a = anchors;
  const z = a.at(-1);
  const spb = a.length > 1 ? (z.t - a[0].t) / (z.beat - a[0].beat) : 60 / bpm;
  const map = (x, from, to, slope) => {
    if (x <= a[0][from]) return a[0][to] + (x - a[0][from]) * slope;
    if (x >= z[from]) return z[to] + (x - z[from]) * slope;
    let i = 1;
    while (a[i][from] < x) i++;
    const p = a[i - 1];
    const q = a[i];
    return p[to] + ((q[to] - p[to]) * (x - p[from])) / (q[from] - p[from]);
  };
  return { timeAt: (beat) => map(beat, 'beat', 't', spb), beatAt: (t) => map(t, 't', 'beat', 1 / spb) };
}
// 맞추기에서 차례로 두드릴 지점: 첫 음, 그다음부터 매 마디 첫 박
export function syncTargets(piece) {
  const first = piece.notes[0].start;
  return [first, ...piece.bars.map((b) => b.start).filter((b) => b > first)];
}

// 플레이어가 알려 주는 시각은 띄엄띄엄 갱신되므로 그 사이를 이어 부드러운 시계를 만든다
export class VideoClock {
  constructor() { this.raw = -1; this.t = 0; this.at = 0; this.playing = false; this.rate = 1; }
  update(raw, playing, rate, now) {
    const guess = this.read(now);
    const changed = raw !== this.raw;
    const jump = Math.abs(raw - guess) > 0.35;
    this.raw = raw;
    if (!playing || !this.playing) this.t = raw;
    else if (changed) this.t = jump ? raw : guess + (raw - guess) * 0.15;
    else this.t = guess;
    this.at = now;
    this.playing = playing;
    this.rate = rate;
    return changed && jump;
  }
  read(now) { return this.playing ? this.t + ((now - this.at) / 1000) * this.rate : this.t; }
}

export const PLAYER_ERRORS = {
  2: T('링크가 올바르지 않습니다.'),
  5: T('이 영상을 재생할 수 없습니다.'),
  100: T('삭제되었거나 비공개인 영상입니다.'),
  101: T('올린 사람이 다른 곳에서의 재생을 막아 둔 영상입니다. 같은 곡의 다른 영상을 넣어 주세요.'),
  150: T('올린 사람이 다른 곳에서의 재생을 막아 둔 영상입니다. 같은 곡의 다른 영상을 넣어 주세요.'),
  153: T('유튜브가 재생을 거부했습니다. 주소가 http://localhost 로 시작하는지 확인해 주세요.'),
};
let loading;
function loadApi() {
  loading ??= new Promise((resolve, reject) => {
    const fail = () => { loading = null; reject(new Error(T('유튜브에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.'))); };
    const timer = setTimeout(fail, 12000);
    window.onYouTubeIframeAPIReady = () => { clearTimeout(timer); resolve(window.YT); };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => { clearTimeout(timer); fail(); };
    document.head.append(s);
  });
  return loading;
}
// 아래 플레이어 다루는 방식은 GPView(app/src/media.js)에서 검증된 것을 따른다.
export const watchUrl = (video, sec = 0) => `https://www.youtube.com/watch?v=${video.id}&t=${Math.max(0, Math.floor(sec))}s`;

// 영상 제목 (유튜브 oEmbed). 비공개이거나 오프라인이면 ''
export async function videoTitle(id) {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}&format=json`);
    return r.ok ? String((await r.json()).title || '').trim() : '';
  } catch { return ''; }
}

export async function createPlayer(box, video, { ready, state, error }) {
  // macOS·Linux 앱은 tauri:// 주소라 유튜브가 재생을 거부한다(오류 153). Windows 앱은 http라 괜찮다.
  if (!/^https?:$/.test(location.protocol)) throw new Error(T('이 운영체제의 앱 안에서는 아직 유튜브를 재생할 수 없습니다.'));
  const YT = await loadApi();
  if (!box.isConnected) return;
  // iframe을 직접 만들어 referrer 정책을 정한다. referrer가 없으면 유튜브가 오류 153으로 거부한다.
  const el = document.createElement('iframe');
  el.src = `https://www.youtube.com/embed/${video.id}?enablejsapi=1&autoplay=0&playsinline=1&rel=0&start=${video.start || 0}&origin=${encodeURIComponent(location.origin)}`;
  el.allow = 'autoplay; encrypted-media; picture-in-picture';
  el.referrerPolicy = 'strict-origin-when-cross-origin';
  el.title = T('유튜브 영상');
  box.replaceChildren(el);
  let wanted = false; // 재생하려는 중: 자리를 옮기는 사이에 보낸 재생 명령은 유튜브가 흘려버린다
  const yt = new YT.Player(el, {
    events: {
      onReady: () => ready({
        play: () => { wanted = true; yt.playVideo(); },
        pause: () => { wanted = false; yt.pauseVideo(); },
        // 시작 전(-1, 5)에 seekTo를 부르면 저절로 재생되므로 그 자리에 대기시킨다
        seek: (t) => {
          const s = yt.getPlayerState();
          if (s === -1 || s === 5) yt.cueVideoById({ videoId: video.id, startSeconds: Math.max(0, t) });
          else yt.seekTo(Math.max(0, t), true);
        },
        time: () => yt.getCurrentTime?.() || 0,
        rate: (r) => yt.setPlaybackRate(r),
        getRate: () => yt.getPlaybackRate?.() || 1,
        destroy: () => { yt.destroy?.(); el.remove(); },
      }),
      onStateChange: (e) => {
        if (document.activeElement === el) el.blur(); // 영상을 클릭해도 스페이스·자판 건반이 계속 듣게
        if (e.data === 5 && wanted) yt.playVideo();
        if (e.data === 0 || e.data === 2) wanted = false;
        state(e.data);
      },
      onError: (e) => error(PLAYER_ERRORS[e.data] ?? T('영상을 재생하지 못했습니다.')),
    },
  });
}
