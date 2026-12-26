import * as E from './engine.js';
import { PIECES, UNITS, LESSONS } from './curriculum.js';
import { parseScore, suggestHands, buildSong, ImportError, KEY_RANGES } from './importer.js';
import { renderScore } from './staff.js';
import { Audio } from './audio.js';
import { Input } from './input.js';
import { store, vst } from './platform.js';
import { T, lang, setLang, libraryText, nativeText } from './i18n.js';
import { SIGHT_LEVELS, DAILY, makeSight, sightCap, recordSight } from './sight.js';
import { parseYouTube, makeSync, syncTargets, VideoClock, createPlayer, videoTitle, watchUrl } from './youtube.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const main = $('#main');
document.title = T('도도');
$('#keys').ariaLabel = T('화면 건반');
const audio = new Audio();
const input = new Input();

// ================= 저장 =================
let progress = E.newProgress();
let songs = []; // 악보가 있는 곡 (영상이 붙을 수도 있다)
let shelf = []; // 함께 들어 있는 기본 악보 목록 (public/library/index.json)
let clips = []; // 악보 없이 영상만 있는 곡
let library = { ...PIECES }; // 레슨 곡 + 가져온 곡 + 그 구간
let canSave = false;
let saveTimer = 0;

let dataDir = '';
function save() {
  if (!canSave) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    saveTimer = 0;
    try { await store.saveProgress(progress); }
    catch (e) { console.error(e); toast(T('진도를 저장하지 못했습니다. 디스크 공간을 확인해 주세요.'), true); }
  }, 500);
}
addEventListener('pagehide', () => {
  if (saveTimer) store.saveProgress(progress);
});
function rebuildLibrary() {
  library = { ...PIECES };
  for (const s of songs) {
    s.sections = E.sectionsOf(s);
    s.long = s.sections.length > 0;
    library[s.id] = s;
    for (const x of s.sections) library[x.id] = x;
  }
}
const persist = ({ sections, ...song }) => store.saveSong(song);
const newSongId = () => `song-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const settings = () => progress.settings;
// 칸에 높이 제한이 있으면(휴대폰 가로) 한 단이 다 보이게 줄여 그린다. 16은 칸의 안쪽 여백과 스크롤 여유
const fit = (box) => ({ width: Math.max(320, box.clientWidth - 24), maxHeight: parseFloat(getComputedStyle(box).maxHeight) - 16 || Infinity });
// 연주 중에 다시 그려도 음표에 칠한 결과 색이 남게 옮겨 붙인다.
// 칸째 새로 끼운다. iOS는 화면을 돌리면 스크롤 칸을 예전 위치로 되돌려 엉뚱한 줄이나 빈 곳이 보인다.
const putScore = (box, svg) => {
  const of = (el) => el.dataset.note ?? `stem ${el.dataset.stem}`;
  const all = (el) => [...el.querySelectorAll('[data-note], [data-stem]')];
  const marks = new Map(all(box).map((el) => [of(el), ['current', 'perfect', 'good', 'loose', 'missed'].filter((c) => el.classList.contains(c))]));
  const fresh = box.cloneNode(false);
  fresh.innerHTML = svg;
  for (const el of all(fresh)) el.classList.add(...(marks.get(of(el)) ?? []));
  box.replaceWith(fresh);
};
// 휴대폰을 돌리거나 창 크기를 바꾸는 동안에는 기다렸다가 끝나면 부른다. 돌려주는 함수로 그만둔다.
const onResized = (fn) => {
  let timer = 0;
  const wait = () => { clearTimeout(timer); timer = setTimeout(fn, 200); };
  addEventListener('resize', wait);
  return () => { clearTimeout(timer); removeEventListener('resize', wait); };
};
// 커서(p)가 다른 줄로 넘어가면 악보를 그 줄로 옮기고 줄 번호를 돌려준다. last가 -1이면 막 그린 것이라 바로 옮긴다.
const follow = (p, last) => {
  if (p.system !== last) {
    const jump = last < 0 || matchMedia('(prefers-reduced-motion: reduce)').matches;
    $('.sheet', main).scrollTo({ top: Math.max(0, p.top - 8), behavior: jump ? 'auto' : 'smooth' });
  }
  return p.system;
};
function applySettings() {
  const s = settings();
  audio.enabled = s.sound;
  audio.setVolume(s.volume);
  input.octave = s.octave;
  syncSynth();
}

// ================= VST 음원 =================
const synth = { key: '', status: 'off', text: '', latency: 0, list: null }; // status: off | loading | ready | failed
function syncSynth() {
  if (!vst) return;
  const s = settings();
  const key = s.vst ? JSON.stringify([s.vst, s.vstOutput]) : '';
  if (key !== synth.key) {
    Object.assign(synth, { key, status: key ? 'loading' : 'off', text: '', latency: 0 });
    audio.setExternal(null); // 준비될 때까지는 내장 소리로 연주할 수 있다
    (key ? vst.open(s.vst, s.vstOutput) : vst.close()).catch((e) => synthFailed(String(e)));
    drawSynth();
  } else if (synth.status === 'ready') vst.live(true, s.octave);
}
// 플러그인 규격은 OS마다 다르다 (vst.os: windows | mac | ios)
const byOs = (windows, mac, ios) => ({ windows, mac, ios })[vst.os];
const synthKind = () => byOs(T('VST 음원'), T('VST·AU 음원'), T('AUv3 음원'));
function synthFailed(text) {
  text = nativeText(text);
  audio.setExternal(null);
  Object.assign(synth, { status: 'failed', text });
  toast(T('{0}을(를) 쓸 수 없어 내장 소리로 냅니다. {1}', settings().vst?.name ?? synthKind(), text), true);
  drawSynth();
}
function onSynth(e) {
  if (e.ev === 'ready') {
    synth.status = 'ready';
    if (settings().vstOutput && !e.asio) synth.text = T('ASIO를 열지 못해 Windows 기본 소리로 내고 있습니다.');
    const send = (m) => vst.send(m).catch(console.error);
    audio.setExternal(send);
    vst.live(true, settings().octave);
    setTimeout(() => send({ c: 'status' }), 1200);
  } else if (e.ev === 'status') synth.latency = e.latency;
  else if (e.ev === 'warn') toast(nativeText(e.text), true);
  else if (e.ev === 'error') synth.text = nativeText(e.text);
  else if (e.ev === 'exit') return synthFailed(synth.text || T('음원이 갑자기 멈췄습니다.'));
  drawSynth();
}
// 설정 창의 음원 부분. 창이 닫혀 있으면 아무 일도 하지 않는다.
function drawSynth() {
  const el = $('#synth');
  if (!el) return;
  const s = settings();
  const { plugins = [], outputs = [] } = synth.list ?? {};
  const pick = $('[name=sound]');
  const same = (p) => s.vst?.cid === p.cid && s.vst.path === p.path;
  const shown = s.vst && !plugins.some(same) ? [s.vst, ...plugins] : plugins;
  pick.innerHTML = `<option value="on">${T('내장 피아노')}</option><option value="off">${T('끄기 (다른 프로그램으로 소리를 낼 때)')}</option>${shown.length ? `<optgroup label="${synthKind()}">${shown.map((p) => `<option value="${esc(JSON.stringify({ path: p.path, cid: p.cid, name: p.name }))}" ${same(p) ? 'selected' : ''}>${esc(p.vendor ? `${p.name} (${p.vendor})` : p.name)}</option>`).join('')}</optgroup>` : ''}`;
  if (!s.vst) pick.value = s.sound ? 'on' : 'off';
  const line = !synth.list ? byOs(T('설치된 VST 음원을 찾는 중입니다. 처음에는 조금 걸립니다.'), T('설치된 VST3·AU 음원을 찾는 중입니다. 처음에는 조금 걸립니다.'), T('설치된 AUv3 음원을 찾는 중입니다.'))
    : synth.status === 'loading' ? T('음원을 불러오는 중입니다.')
      : synth.status === 'failed' ? T('음원을 쓸 수 없습니다. {0}', synth.text)
        : synth.status === 'ready' ? [synth.text, synth.latency ? T('건반을 누르고 약 {0}ms 뒤에 소리가 납니다.', Math.round(synth.latency)) : '',
          synth.latency > 25 && !s.vstOutput && outputs.length ? T('늦게 느껴지면 소리 출력을 내 오디오 장치의 ASIO로 바꾸세요.') : '',
          T('소리가 안 나면 음원 창에서 악기를 고르세요.')].filter(Boolean).join(' ')
          : plugins.length ? '' : byOs(T('설치된 VST3 악기를 찾지 못했습니다.'), T('설치된 VST3·AU 악기를 찾지 못했습니다.'), T('설치된 AUv3 악기가 없습니다. App Store에서 AUv3 악기 앱을 설치하면 여기에 나옵니다.'));
  el.innerHTML = `${s.vst ? `<div class="row">${vst.os === 'windows' ? `<label>${T('소리 출력')} <select name="vstOutput"><option value="">${T('Windows 기본')}</option>${outputs.map((o) => `<option value="${esc(o.id)}" ${o.id === s.vstOutput ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select></label>` : ''}
    ${synth.status === 'ready' ? `<button type="button" data-act="synthWindow">${T('음원 창 열기')}</button>` : ''}${synth.status === 'failed' ? `<button type="button" data-act="synthRetry">${T('다시 켜기')}</button>` : ''}</div>` : ''}
    <p class="dim" role="status">${esc(line)}</p>`;
}

let toastTimer;
function toast(text, bad = false) {
  const t = $('#toast');
  t.textContent = text;
  t.className = bad ? 'show bad' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, bad ? 6000 : 3000);
}

// ================= 화면 건반 =================
const keys = {
  lo: 48, hi: 72, el: $('#keys'),
  range(lo, hi) {
    lo = Math.floor(lo / 12) * 12;
    hi = Math.ceil(hi / 12) * 12;
    while (hi - lo < 24) { if (lo > 48 || hi >= 84) lo -= 12; else hi += 12; }
    Object.assign(this, { lo, hi });
    const whites = [];
    for (let m = lo; m <= hi; m++) if (!E.isBlack(m)) whites.push(m);
    const w = 100 / whites.length;
    document.documentElement.style.setProperty('--whites', whites.length); // 건반 높이를 폭에 맞춘다(--keys-h)
    let html = '';
    whites.forEach((m, i) => { html += `<div class="key white" data-midi="${m}" style="left:${i * w}%;width:${w}%"><b></b><span></span></div>`; });
    whites.forEach((m, i) => {
      if (m < hi && E.isBlack(m + 1)) html += `<div class="key black" data-midi="${m + 1}" style="left:${(i + 1) * w - w * 0.3}%;width:${w * 0.6}%"><b></b></div>`;
    });
    this.el.innerHTML = `<div class="felt"></div><div class="board">${html}</div>`;
    this.labels(false);
  },
  key(m) { return $(`[data-midi="${m}"]`, this.el); },
  labels(all) {
    for (const k of this.el.querySelectorAll('.white')) {
      const m = Number(k.dataset.midi);
      $('span', k).textContent = all ? E.midiLabel(m, settings().naming) : m === 60 ? (this.hi - this.lo > 24 ? E.midiLabel(60, settings().naming) : T('가운데 도')) : '';
    }
  },
  down(m, on) { this.key(m)?.classList.toggle('down', on); },
  flash(m, cls) {
    const k = this.key(m);
    if (!k) return;
    k.classList.remove('good', 'wrong');
    void k.offsetWidth;
    k.classList.add(cls);
    setTimeout(() => k.classList.remove(cls), 350);
  },
  // notes: [{midi, hand, finger}]
  hint(notes = []) {
    for (const k of this.el.querySelectorAll('.hint')) { k.classList.remove('hint', 'R', 'L'); $('b', k).textContent = ''; }
    for (const n of notes) {
      const k = this.key(n.midi);
      if (!k) continue;
      k.classList.add('hint', n.hand ?? 'R');
      $('b', k).textContent = n.finger ?? '';
    }
  },
};
{
  const held = new Map();
  const up = (e) => {
    const m = held.get(e.pointerId);
    if (m === undefined) return;
    held.delete(e.pointerId);
    input.emit(false, m, 0, performance.now(), 'screen');
  };
  keys.el.addEventListener('pointerdown', (e) => {
    const k = e.target.closest('[data-midi]');
    if (!k) return;
    e.preventDefault();
    const m = Number(k.dataset.midi);
    held.set(e.pointerId, m);
    input.emit(true, m, 85, e.timeStamp || performance.now(), 'screen');
  });
  addEventListener('pointerup', up);
  addEventListener('pointercancel', up);
}

// ================= 입력 분배 =================
let view = {};
let lastNoteAt = 0;
addEventListener('pointerdown', () => audio.resume(), { capture: true });
addEventListener('keydown', () => audio.resume(), { capture: true });

input.addEventListener('note', ({ detail: d }) => {
  keys.down(d.midi, d.on);
  if (!d.on) { audio.noteOff(d.midi, d.source === 'midi'); view.noteOff?.(d); return; }
  if (d.source === 'midi' && !audio.running) audio.resume();
  audio.noteOn(d.midi, d.velocity, d.source === 'midi');
  const quiet = d.time - lastNoteAt;
  if (lastNoteAt) {
    const wall = Date.now();
    E.addPracticeTime(progress, wall - quiet, wall);
    save();
  }
  lastNoteAt = d.time;
  view.note?.(d, quiet);
});
input.addEventListener('pedal', ({ detail }) => audio.setPedal(detail.down));
input.addEventListener('devices', () => { renderBar(); view.devices?.(); });

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const fn = view.actions?.[b.dataset.act] ?? globalActions[b.dataset.act];
  fn?.(b.dataset.arg, b);
});
addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.target.closest?.('input, select, textarea, button, a, dialog')) return;
  if (view.primary) { e.preventDefault(); view.primary(); }
});

// ================= 위쪽 막대 =================
function deviceText() {
  switch (input.state) {
    case 'ready': return input.names.length ? input.names.join(', ') : input.busy.length ? T('다른 프로그램이 사용 중') : T('키보드를 찾지 못함');
    case 'asking': return T('연결 허용을 기다리는 중');
    case 'denied': return T('연결이 차단됨');
    case 'unsupported': return T('이 브라우저는 MIDI 미지원');
    default: return T('연결 안 됨');
  }
}
function renderBar() {
  const on = input.state === 'ready' && input.names.length;
  const at = (h) => (location.hash.startsWith(h) ? 'aria-current="page"' : '');
  $('#bar').innerHTML = `
    <a class="brand" href="#/"><img src="icon.svg" alt="">${T('도도')}</a>
    <nav><a href="#/" ${location.hash === '' || location.hash === '#/' ? 'aria-current="page"' : ''}>${T('오늘')}</a><a href="#/songs" ${at('#/song') || at('#/video')}>${T('내 악보')}</a><a href="#/free" ${at('#/free')}>${T('자유 연주')}</a></nav>
    <button class="device ${on ? 'on' : ''}" data-act="device"><i></i>${esc(deviceText())}</button>
    <button class="plain" data-act="settings">${T('설정')}</button>`;
}
const globalActions = {
  go: (hash) => { location.hash = hash; },
  settings: openSettings,
  device: openDevice,
  close: () => $('#dialog').close(),
  connect: async () => { await input.connect(); openDevice(); },
};

function openDevice() {
  const d = $('#dialog');
  const on = input.state === 'ready' && input.names.length;
  const help = {
    unsupported: `<p>${T('크롬이나 엣지에서 열어 주세요. 이 브라우저는 MIDI 키보드를 읽지 못합니다.')}</p>`,
    denied: `<p>${T('주소창 왼쪽의 사이트 설정에서 “MIDI 기기”를 허용한 뒤 다시 연결을 누르세요.')}</p>`,
  }[input.state] ?? (on ? `<p><strong>${esc(input.names.join(', '))}</strong> ${T('연결됨. 건반을 누르면 아래 화면 건반이 함께 눌립니다.')}</p>`
    : input.busy.length ? `<p><strong>${esc(input.busy.join(', '))}</strong>${T('을(를) 다른 프로그램이 쓰고 있습니다. 큐베이스 같은 음악 프로그램을 닫으면 자동으로 연결됩니다.')}</p>`
    : `<p>${T('USB 케이블이나 오디오 인터페이스의 MIDI IN에 키보드를 연결하고 전원을 켜 주세요. 연결하면 자동으로 잡힙니다.')}</p>`);
  d.innerHTML = `<h2>${T('마스터 키보드 연결')}</h2>${help}
    <ul class="points"><li>${T('연결했는데 반응이 없으면 큐베이스 같은 음악 프로그램을 닫아 보세요. 키보드를 먼저 차지하고 있을 수 있습니다.')}</li>
    <li>${T('소리는 유선 스피커나 헤드폰으로 들으세요. 블루투스 이어폰은 소리가 늦어 박자 연습에 맞지 않습니다.')}</li>
    <li>${T('키보드가 없을 때는 자판 A S D F G H J K(가운데 도부터)나 화면 건반으로 해볼 수 있습니다.')}</li></ul>
    <div class="row"><button class="primary" data-act="close">${T('닫기')}</button><button data-act="connect">${T('다시 연결')}</button><button data-act="setup">${T('가운데 도·박자 맞추기')}</button></div>`;
  if (!d.open) d.showModal();
}
globalActions.synthWindow = () => vst.send({ c: 'editor' });
globalActions.synthRetry = () => { synth.key = ''; syncSynth(); };
let setupBack = ''; // 결과 화면에서 박자 맞추기로 갔을 때 돌아올 주소
globalActions.setup = (arg) => { $('#dialog').close(); setupBack = arg === 'back' ? location.hash : ''; location.hash = '#/setup'; };

async function changeLang(value) {
  settings().naming = value === 'en' ? 'en' : 'ko'; // 레슨 설명이 쓰는 음 이름과 맞춘다. 설정에서 다시 바꿀 수 있다.
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (canSave) {
    try { await store.saveProgress(progress); }
    catch (e) { console.error(e); return toast(T('진도를 저장하지 못했습니다. 디스크 공간을 확인해 주세요.'), true); }
  }
  setLang(value);
  location.reload();
}
function openSettings() {
  const s = settings();
  const d = $('#dialog');
  const opt = (v, t, cur) => `<option value="${v}" ${String(v) === String(cur) ? 'selected' : ''}>${t}</option>`;
  // 제목에 초점을 준다: 첫 칸(언어)에 가면 iOS가 목록을 저절로 펼친다
  d.innerHTML = `<h2 tabindex="-1" autofocus>${T('설정')}</h2><form class="fields">
    <label>${T('언어')}<select name="lang">${opt('ko', '한국어', lang)}${opt('en', 'English', lang)}</select></label>
    <label>${T('피아노 소리')}<select name="sound">${opt('on', T('내장 피아노'), s.sound ? 'on' : 'off')}${opt('off', T('끄기 (다른 프로그램으로 소리를 낼 때)'), s.sound ? 'on' : 'off')}</select></label>
    <label>${T('음량')}<input type="range" name="volume" min="0" max="1" step="0.05" value="${s.volume}"></label>
    <label>${T('음 이름')}<select name="naming">${opt('ko', T('도레미'), s.naming)}${opt('en', 'CDE', s.naming)}</select></label>
    <label>${T('건반 힌트')}<select name="hint">${opt('auto', T('막힐 때만 (권장)'), s.hint)}${opt('always', T('항상'), s.hint)}${opt('off', T('끄기'), s.hint)}</select></label>
    <label>${T('내 키보드 건반 수')}<select name="keys">${Object.keys(KEY_RANGES).map((k) => opt(k, T('{0}건반', k), s.keys)).join('')}</select></label>
    <label>${T('박자 보정(ms)')}<input type="number" name="latency" min="-200" max="400" value="${s.latency}"></label>
    ${vst ? '<div id="synth"></div>' : ''}
  </form><div class="row"><button class="primary" data-act="close">${T('닫기')}</button><button data-act="setup">${T('가운데 도·박자 맞추기')}</button></div>
  <p class="dim">${T('진도와 악보가 저장되는 곳: {0}. 다른 컴퓨터로 옮기거나 백업하려면 이 폴더를 복사하세요.', esc(dataDir))}</p>
  <p class="dim">${T('내장 피아노 소리: {0} (Zenph Studios 녹음, FreePats 제작, {1}). 길이와 음량, 음높이를 고쳐 썼습니다.',
    '<a href="https://freepats.zenvoid.org/Piano/acoustic-grand-piano.html" target="_blank">YDP Grand Piano</a>',
    '<a href="https://creativecommons.org/licenses/by/3.0/" target="_blank">CC BY 3.0</a>')}</p>
  <p class="dim"><a href="about.html#${lang}">${T('도도 정보')}</a> · <a href="privacy.html#${lang}">${T('개인정보처리방침')}</a></p>`;
  $('form', d).onsubmit = (e) => e.preventDefault();
  $('form', d).oninput = (e) => {
    const { name, value } = e.target;
    if (name === 'lang') return void changeLang(value);
    if (name === 'sound') {
      s.vst = value.startsWith('{') ? JSON.parse(value) : null;
      s.sound = value !== 'off';
    } else if (name === 'vstOutput') s.vstOutput = value;
    else if (name === 'naming' || name === 'hint') s[name] = value;
    else if (Number.isFinite(Number(value)) && value !== '') s[name] = Number(value);
    applySettings();
    save();
  };
  d.onclose = () => { d.onclose = null; route(); };
  if (!d.open) d.showModal();
  if (!vst) return;
  drawSynth();
  vst.list().then((l) => { synth.list = l; }, (e) => { console.error(e); synth.list ??= {}; }).then(drawSynth);
}

// ================= 첫 화면 =================
const minutes = (sec) => Math.round(sec / 60);
function weekStrip() {
  const now = new Date();
  const days = Array.from({ length: 7 }, (_, i) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6 + i));
  return `<div class="week" aria-label="${T('최근 7일 연습 시간')}">${days.map((d, i) => {
    const m = minutes(progress.log[E.dayKey(d.getTime())] ?? 0);
    return `<div class="${i === 6 ? 'today' : ''}"><div class="col"><i style="height:${Math.min(100, (m / 20) * 100)}%"></i></div><b>${m || '·'}</b><span>${T('일월화수목금토')[d.getDay()]}</span></div>`;
  }).join('')}</div>`;
}
const sectionName = (p) => (p.range ? T('{0}–{1}마디', p.range[0], p.range[1]) : T('전체'));
function daysAgo(ms) {
  const n = Math.round((new Date(E.dayKey(Date.now())) - new Date(E.dayKey(ms))) / 86400000);
  return n <= 0 ? T('오늘') : n === 1 ? T('어제') : T('{0}일 전', n);
}
function lessonParts(l) {
  return l.activities.map((a, i) => {
    const done = E.activityDone(progress, l, i, library);
    const full = a.type === 'piece' && E.stepDone(progress, a.id, 'r100');
    return `<i class="${done ? 'done' : ''} ${full ? 'full' : ''}"></i>`;
  }).join('');
}

const sightLimit = () => sightCap((id) => E.lessonDone(progress, LESSONS.find((l) => l.id === id), library));
const todayPlan = () => E.buildToday(progress, LESSONS, library, Date.now(), songs);
// 보정 전인데 한쪽으로 크게 치우치면 사람보다 기기 지연일 수 있다. shortcut: 60ms는 실제 키보드로 재기 전의 값, 재 보고 고친다
const lagHint = (r) => (settings().latency === 0 && Math.abs(r.bias) >= 60 && r.hits >= 5
  ? T('평균 {0}ms {1}. 기기 소리가 늦거나 이른 것일 수 있으니 박자 맞추기를 해 보세요.', Math.abs(r.bias), r.bias > 0 ? T('늦습니다') : T('빠릅니다')) : '');
const lagButton = `<button data-act="setup" data-arg="back">${T('박자 맞추기')}</button>`;
function viewHome() {
  keys.range(48, 72);
  const plan = E.buildToday(progress, LESSONS, library, Date.now(), songs, { cap: sightLimit(), daily: DAILY });
  const next = plan.find((p) => !p.done);
  const item = (p) => {
    const t = {
      warmup: () => [T('손풀기'), T('음표 읽기 복습'), p.done ? T('오늘 완료') : T('복습할 음 {0}개, 약 2분', p.count), '#/drill/warmup'],
      lesson: () => [T('새로 배우기'), p.lesson.title, p.done ? T('오늘 완료') : p.lesson.goal, `#/lesson/${p.lesson.id}`],
      song: () => [T('내 곡'), `${p.piece.title}, ${sectionName(p.piece)}`, p.done ? T('오늘 완료') : E.nextStep(progress, p.piece).title, `#/play/${p.piece.id}`],
      sight: () => [T('바로 읽기'), T('처음 보는 악보'), p.done ? T('오늘 완료') : T('짧은 악보 {0}개 중 {1}개 함, 약 3분', p.total, p.count), '#/sight'],
      review: () => [T('다시 치기'), p.piece.title + (p.piece.range ? `, ${sectionName(p.piece)}` : ''), p.done ? T('오늘 완료') : T('마지막 연습 {0}', daysAgo(p.last)), `#/play/${p.piece.id}`],
    }[p.kind]();
    return `<li class="${p.done ? 'done' : ''}"><span class="kind">${t[0]}</span><div><strong>${esc(t[1])}</strong><span class="dim">${esc(t[2])}</span></div>
      <button class="${p === next ? 'primary' : ''}" data-act="go" data-arg="${t[3]}">${p.done ? T('한 번 더') : T('시작')}</button></li>`;
  };
  const today = LESSONS.find((l) => !E.lessonDone(progress, l, library));
  main.innerHTML = `<div class="page home">
    <section class="today-box"><h1>${T('오늘의 연습')}</h1><ol class="plan">${plan.map(item).join('')}</ol>
      ${plan.length && !next ? `<div class="row"><p>${T('오늘 분량을 마쳤습니다. 더 하고 싶으면 다음 레슨을 미리 해도 됩니다.')}</p>${today ? `<button data-act="go" data-arg="#/lesson/${today.id}">${T('다음: {0}', today.title)}</button>` : ''}</div>` : ''}
      <p class="dim">${T('하루 15분이면 충분합니다. 한 번에 오래 하는 것보다 매일 조금씩이 빨리 늡니다.')}</p></section>
    <aside><h2>${T('이번 주 연습(분)')}</h2>${weekStrip()}
      <h2>${T('더 연습하기')}</h2><div class="stack"><button data-act="go" data-arg="#/sight">${T('처음 보는 악보 읽기')}</button><button data-act="go" data-arg="#/drill/read">${T('음표 읽기 훈련')}</button><button data-act="go" data-arg="#/drill/ear">${T('듣고 맞히기')}</button><button data-act="go" data-arg="#/songs">${T('악보 파일로 원하는 곡 배우기')}</button></div></aside>
    <section class="course"><h2>${T('전체 과정')}</h2>${UNITS.map((u) => `<div class="unit"><h3>${u.title}</h3><ul>${u.lessons.map((l) => `
      <li><a href="#/lesson/${l.id}" class="${l === today ? 'now' : ''}"><span>${l.title}</span><span class="marks">${lessonParts(l)}</span></a></li>`).join('')}</ul></div>`).join('')}</section></div>`;
  view = { primary: () => $('.plan .primary')?.click() };
}

// ================= 레슨 =================
const FIGURES = {
  hands: () => {
    const hand = (nums, name) => `<div><div class="fingers">${nums.map((n) => `<i class="f${n}">${n}</i>`).join('')}</div><span>${name}</span></div>`;
    return `<div class="figure hands">${hand([5, 4, 3, 2, 1], T('왼손'))}${hand([1, 2, 3, 4, 5], T('오른손'))}</div>`;
  },
  values: () => `<div class="figure values">${[[T('온음표'), 4], [T('2분음표'), 2], [T('4분음표'), 1]].map(([n, len]) =>
    `<div><span>${T('{0}, {1}박', n, len)}</span><div class="beats">${Array.from({ length: 4 / len }, () => `<i style="flex:${len}"></i>`).join('')}</div></div>`).join('')}</div>`,
};
function activityInfo(a) {
  if (a.type === 'piece') return { title: PIECES[a.id].title, sub: PIECES[a.id].tap ? T('박자만 연습') : E.stepsFor(PIECES[a.id]).map((s) => s.title).join(' → ') };
  return { title: a.title, sub: { setup: T('키보드와 프로그램을 맞춥니다'), find: T('이름을 보고 건반 찾기'), read: T('악보를 보고 건반 찾기') }[a.type] };
}
function viewLesson(id) {
  const l = LESSONS.find((x) => x.id === id);
  if (!l) return void (location.hash = '#/');
  keys.range(48, 72);
  const next = l.activities.findIndex((_, i) => !E.activityDone(progress, l, i, library));
  const after = LESSONS[LESSONS.indexOf(l) + 1];
  main.innerHTML = `<div class="page lesson"><a class="back" href="#/">${T('오늘')}</a><h1>${l.title}</h1><p class="lead">${T('목표: {0}', l.goal)}</p>
    ${l.figure ? FIGURES[l.figure]() : ''}<ul class="points">${l.points.map((p) => `<li>${p}</li>`).join('')}</ul>
    <ol class="plan">${l.activities.map((a, i) => {
      const t = activityInfo(a);
      const done = E.activityDone(progress, l, i, library);
      return `<li class="${done ? 'done' : ''}"><span class="kind">${done ? T('완료') : T('{0}단계', i + 1)}</span><div><strong>${t.title}</strong><span class="dim">${t.sub}</span></div>
        <button class="${i === next ? 'primary' : ''}" data-act="start" data-arg="${i}">${done ? T('다시') : T('시작')}</button></li>`;
    }).join('')}</ol>
    ${next < 0 ? `<div class="row"><p>${T('이 레슨을 마쳤습니다.')}</p>${after ? `<button class="primary" data-act="go" data-arg="#/lesson/${after.id}">${T('다음: {0}', after.title)}</button>` : ''}<button data-act="go" data-arg="#/">${T('오늘은 여기까지')}</button></div>` : ''}</div>`;
  if (l.show) { keys.labels(true); keys.hint(l.show.map((midi) => ({ midi }))); }
  const start = (i) => {
    const a = l.activities[i];
    location.hash = a.type === 'piece' ? `#/play/${a.id}` : a.type === 'setup' ? `#/setup/${l.id}:${i}` : `#/drill/${l.id}:${i}`;
  };
  view = { actions: { start }, primary: () => (next >= 0 ? start(next) : $('.primary', main)?.click()) };
}

// ================= 가운데 도·박자 맞추기 =================
function viewSetup(ref) {
  const back = ref ? `#/lesson/${ref.split(':')[0]}` : setupBack || '#/';
  setupBack = '';
  keys.range(48, 72);
  keys.hint([{ midi: 60 }]);
  let found = false;
  let tapping = null;
  let msg = '';
  const draw = () => {
    main.innerHTML = `<div class="page narrow"><a class="back" href="${back}">${T('돌아가기')}</a><h1>${T('키보드 맞추기')}</h1>
      <section class="card ${found ? 'ok' : ''}"><h2>${T('1. 가운데 도')}</h2>
        <p>${T('키보드 한가운데에서 검은 건반 2개 묶음을 찾고, 그 바로 왼쪽 흰 건반을 누르세요. 앞으로 이 건반이 “가운데 도”입니다.')}</p>
        <p class="status">${msg || (input.names.length ? T('건반을 기다리고 있습니다.') : T('키보드가 아직 연결되지 않았습니다. 화면 건반이나 자판 A로도 진행할 수 있습니다.'))}</p></section>
      <section class="card ${tapping?.done ? 'ok' : ''}"><h2>${T('2. 박자 (선택)')}</h2>
        <p>${T('컴퓨터마다 소리가 조금씩 늦게 나옵니다. 클릭 소리에 맞춰 아무 건반이나 치면 그만큼 보정합니다. 현재 보정값은 {0}ms입니다.', settings().latency)}</p>
        <p class="status">${tapping?.text ?? T('처음 네 번은 듣기만 하고, 그다음부터 여덟 번 칩니다.')}</p>
        <div class="row"><button data-act="tap" ${tapping?.running ? 'disabled' : ''}>${T('박자 맞추기 시작')}</button></div></section>
      <div class="row"><button class="${found ? 'primary' : ''}" data-act="done" ${found || !ref ? '' : 'disabled'}>${T('완료')}</button></div></div>`;
  };
  const finishTap = () => {
    const r = E.measureLatency(tapping.taps, tapping.start, tapping.beat);
    if (!r) tapping = { text: T('친 횟수가 부족합니다. 다시 해 보세요.') };
    else if (!r.reliable || Math.abs(r.offset) > 250) tapping = { text: T('박자가 들쭉날쭉해서 값을 정하지 못했습니다. 클릭을 몇 번 더 듣고 다시 해 보세요.') };
    else {
      settings().latency = r.offset;
      save();
      tapping = { done: true, text: T('맞췄습니다. {0}ms를 보정합니다.', r.offset) };
    }
    draw();
  };
  view = {
    devices: draw,
    destroy: () => { clearTimeout(tapping?.timer); if (audio.ctx) audio.stopScheduled(); },
    note: (d) => {
      if (tapping?.running) { if (d.time > tapping.start - tapping.beat / 2) tapping.taps.push(d.time); return; }
      const raw = d.raw;
      if (raw % 12) msg = T('그 건반은 {0}입니다. 검은 건반 2개 묶음의 바로 왼쪽을 찾아 보세요.', E.midiLabel(raw, settings().naming));
      else {
        if (d.source === 'midi') { settings().octave = (60 - raw) / 12; applySettings(); }
        found = d.source === 'midi' || raw === 60;
        msg = found ? T('맞습니다. 이 건반이 가운데 도입니다.') : T('도는 맞지만 가운데가 아닙니다. 빨간 표시가 된 도를 눌러 보세요.');
        if (found) save();
      }
      draw();
    },
    actions: {
      tap: async () => {
        if (!(await audio.resume())) return toast(T('소리를 켤 수 없습니다. 화면을 한 번 클릭한 뒤 다시 시도하세요.'), true);
        const beat = 60000 / 90;
        const at = audio.ctx.currentTime + 0.3;
        for (let i = 0; i < 12; i++) audio.click(at + (i * beat) / 1000, i % 4 === 0);
        tapping = { running: true, beat, start: audio.heardAt(at) + 4 * beat, taps: [], text: T('들으세요. 다섯 번째 클릭부터 함께 칩니다.') };
        tapping.timer = setTimeout(finishTap, 300 + 12.5 * beat + 300);
        draw();
      },
      done: () => {
        if (ref) { const plan = todayPlan(); progress.activities[ref] = Date.now(); E.markToday(progress, plan, library, Date.now()); save(); }
        location.hash = back;
      },
    },
  };
  draw();
}

// ================= 음 찾기 훈련 =================
const LETTER = { 48: 'C3' };
const noteName = (m) => LETTER[m] ?? (() => { const p = E.pitchOfMidi(m); return `${p.letter}${p.acc}${Math.floor(m / 12) - 1}`; })();
function viewDrill(ref) {
  keys.range(48, 72);
  let lesson = null;
  let cards;
  let title;
  if (ref === 'ear') {
    title = T('듣고 맞히기');
    cards = [60, 62, 64, 65, 67].map((m) => `ear:R:${m}`);
  } else if (ref === 'warmup' || ref === 'read') {
    title = T('음표 읽기');
    cards = Object.keys(progress.srs).filter((k) => k.startsWith('read:'));
    if (!cards.length) cards = LESSONS.find((l) => l.id === 'treble').activities[0].keys;
  } else {
    const [lid, i] = ref.split(':');
    lesson = LESSONS.find((l) => l.id === lid);
    const a = lesson?.activities[i];
    if (!a || a.type === 'piece') return void (location.hash = '#/');
    title = a.title;
    cards = a.type === 'find' ? a.pcs.map((p) => `find:R:${60 + p}`) : a.keys;
  }
  const TOTAL = Math.max(12, Math.min(16, cards.length * 2));
  let card = null;
  let n = 0;
  let good = 0;
  let missed = false;
  let shownAt = 0;
  let locked = false;
  let timer = 0;
  const times = [];
  const back = lesson ? `#/lesson/${lesson.id}` : '#/';

  const sound = async () => {
    if (!(await audio.resume())) return;
    const t = audio.ctx.currentTime + 0.05;
    audio.stopScheduled();
    audio.play(60, t, 0.7);
    audio.play(card.midi, t + 0.9, 1.2);
  };
  const ask = () => {
    if (n >= TOTAL) return finish();
    const key = E.pickCard(cards, progress.srs, Date.now(), card?.key);
    const [kind, hand, midi] = key.split(':');
    card = { key, kind, hand, midi: Number(midi) };
    n++;
    missed = false;
    locked = false;
    keys.hint();
    const prompt = kind === 'find' ? `<div class="big">${E.midiLabel(card.midi, settings().naming)}</div>`
      : kind === 'ear' ? `<div class="big">♪</div><button data-act="again">${T('다시 듣기')}</button>`
      : `<div class="single">${renderScore(E.makePiece({ id: 'card', bpm: 60, title: T('음표'), [hand]: `${noteName(card.midi)}w` }), { width: 230, fingers: false, single: true }).svg}</div>`;
    const ask_ = { find: T('이 음을 찾아 누르세요. 어느 옥타브든 괜찮습니다.'), ear: T('먼저 도가 울리고, 다음에 울리는 음을 찾아 누르세요.'), read: T('이 음표의 건반을 누르세요.') }[kind];
    main.innerHTML = `<div class="page narrow drill"><a class="back" href="${back}">${T('그만하기')}</a><h1>${title}</h1>
      <div class="meterbar"><i style="width:${((n - 1) / TOTAL) * 100}%"></i></div><div class="prompt">${prompt}</div><p class="status" id="say">${ask_}</p></div>`;
    if (kind === 'ear') sound();
    shownAt = performance.now();
  };
  const finish = () => {
    const score = Math.round((100 * good) / TOTAL);
    const pass = score >= E.PASS.drill;
    if (lesson && pass) { const plan = todayPlan(); progress.activities[ref] = Date.now(); E.markToday(progress, plan, library, Date.now()); }
    if (ref === 'warmup' || ref === 'read') progress.drillDay = E.dayKey(Date.now());
    save();
    card = null;
    const avg = times.length ? (E.median(times) / 1000).toFixed(1) : '-';
    main.innerHTML = `<div class="page narrow drill"><h1>${pass ? T('좋아요, 통과입니다') : T('한 번 더 해 볼까요')}</h1>
      <p class="lead">${T('{0}개 중 {1}개를 한 번에 맞혔고, 보통 {2}초 걸렸습니다.', TOTAL, good, avg)}</p>
      <p>${pass ? T('틀렸거나 느렸던 음은 다음 손풀기에 다시 나옵니다.') : T('80%를 넘으면 통과합니다. 헷갈린 음이 먼저 나옵니다.')}</p>
      <div class="row"><button class="${pass ? '' : 'primary'}" data-act="restart">${T('다시 하기')}</button><button class="${pass ? 'primary' : ''}" data-act="go" data-arg="${back}">${lesson ? T('레슨으로') : T('돌아가기')}</button></div></div>`;
    view.primary = () => $('.primary', main)?.click();
  };
  view = {
    destroy: () => { clearTimeout(timer); if (audio.ctx) audio.stopScheduled(); },
    actions: { again: sound, restart: () => { n = 0; good = 0; times.length = 0; view.primary = null; ask(); } },
    note: (d) => {
      if (!card || locked) return;
      const ok = card.kind === 'find' ? d.midi % 12 === card.midi % 12 : d.midi === card.midi;
      const say = $('#say');
      if (!ok) {
        keys.flash(d.midi, 'wrong');
        const same = d.midi % 12 === card.midi % 12;
        say.textContent = same ? T('이름은 맞지만 옥타브가 다릅니다. 더 {0} 쪽입니다.', d.midi < card.midi ? T('높은') : T('낮은')) : T('방금 누른 건 {0}입니다. 표시된 건반을 눌러 보세요.', E.midiLabel(d.midi, settings().naming));
        say.className = 'status bad';
        if (!missed) progress.srs[card.key] = E.gradeCard(progress.srs[card.key], false, 0, Date.now());
        missed = true;
        const near = card.kind === 'find' ? [card.midi - 12, card.midi, card.midi + 12] : [card.midi];
        keys.hint(near.map((midi) => ({ midi, hand: card.hand })));
        return;
      }
      locked = true;
      keys.flash(d.midi, 'good');
      if (!missed) {
        const ms = d.time - shownAt;
        good++;
        times.push(ms);
        progress.srs[card.key] = E.gradeCard(progress.srs[card.key], true, ms, Date.now());
      }
      say.textContent = missed ? T('네, 여기가 {0}입니다.', E.midiLabel(card.midi, settings().naming)) : T('맞습니다.');
      say.className = 'status good';
      save();
      timer = setTimeout(ask, card.kind === 'ear' ? 1100 : missed ? 900 : 450);
    },
  };
  ask();
}

// ================= 곡 연습 =================
// ================= 처음 보는 악보 읽기 =================
// 훑어보기 → 한 번만 치기 → 결과. 같은 악보를 되풀이하면 외워서 치게 되므로 다시 치기는 두지 않는다.
const LOOK_SECONDS = 20;
function viewSight() {
  const s = progress.sight;
  let piece;
  let score;
  let judge = null;
  let phase = 'look'; // look | playing | listening | result
  let run = null;
  let timer = 0;
  let resultAt = 0;
  let auto = false; // 첫 악보는 직접 시작한다. 그 뒤로는 손을 건반에 둔 채 기다리면 시작한다.
  const panel = (html) => { $('#panel').innerHTML = html; };
  const stop = () => {
    clearInterval(timer);
    if (audio.ctx) audio.stopScheduled();
    run = null;
  };
  let resultHtml = '';
  let lastSystem = -1;
  const cursor = (beat) => {
    const p = score.locate(beat);
    const c = $('.cursor', main);
    c.setAttribute('x', p.x - 11);
    c.setAttribute('y', p.y + 6);
    c.setAttribute('height', p.height - 10);
    // 치는 동안 다음 줄이 칸에 다 안 들어오면 0.7박 먼저 바로 넘겨 읽을 틈을 준다. 넷째 박 음의 판정(250ms)이 끝난 뒤라 치던 음은 가리지 않는다.
    const ahead = score.locate(beat + 0.7);
    const early = !run.listen && ahead.system !== p.system && ahead.top + ahead.height - p.top > $('.sheet', main).clientHeight;
    lastSystem = early ? follow(ahead, ahead.system === lastSystem ? lastSystem : -1) : follow(p, lastSystem);
  };
  const draw = () => {
    const box = $('.sheet', main);
    const names = phase === 'result' || phase === 'listening'; // 계이름은 치고 난 뒤에만 보여 준다
    score = renderScore(piece, { ...fit(box), names, naming: settings().naming });
    putScore(box, score.svg);
    lastSystem = -1;
  };
  const paint = () => {
    for (const e of judge.expected) for (const el of main.querySelectorAll(`[data-note="${e.note.id}"], [data-stem~="${e.note.id}"]`)) el.classList.add(e.hit?.grade ?? 'missed');
  };
  const today = () => (s.day === E.dayKey(Date.now()) ? s.count : 0);

  function look() {
    stop();
    phase = 'look';
    judge = null;
    keys.hint();
    piece = makeSight(s.level, Math.random, s.recent);
    const midis = piece.notes.map((n) => n.midi);
    keys.range(Math.min(48, ...midis), Math.max(72, ...midis));
    keys.labels(false);
    const cap = sightLimit();
    main.innerHTML = `<div class="play"><div class="playhead"><a class="back" href="#/">${T('오늘')}</a>
      <h1>${T('처음 보는 악보')}<small>${esc(SIGHT_LEVELS[s.level - 1].title)}</small></h1>
      <label class="inline">${T('단계')} <select id="level">${SIGHT_LEVELS.map((l, i) => `<option value="${i + 1}" ${i + 1 === s.level ? 'selected' : ''}>${i + 1}. ${esc(l.title)}${i + 1 > cap ? T(' (아직 안 배움)') : ''}</option>`).join('')}</select></label></div>
      <div class="sheet"></div><div id="panel" aria-live="polite"></div></div>`;
    draw();
    $('#level').onchange = (e) => { Object.assign(s, { level: Number(e.target.value), run: [] }); save(); auto = false; e.target.blur(); look(); };
    const tips = [
      piece.fifths ? T('조표를 보세요. {0}{1} 붙습니다.', E.label({ letter: piece.fifths > 0 ? 'F' : 'B', acc: '' }, settings().naming), piece.fifths > 1 ? T('와 {0}에 모두 ♯이', E.label({ letter: 'C', acc: '' }, settings().naming)) : piece.fifths > 0 ? T('에 모두 ♯이') : T('에 모두 ♭이')) : '',
      piece.hands.map((h) => {
        const n = piece.notes.find((x) => x.hand === h);
        return T('{0} 첫 음{1}.', h === 'R' ? T('오른손') : T('왼손'), n.finger ? T('은 {0}번 손가락입니다', n.finger) : T('을 찾으세요'));
      }).join(' '),
      T('음이 올라가는지 내려가는지, 짧은 음이 어디 있는지 눈으로 따라가세요.'),
    ].filter(Boolean);
    panel(`<p><strong>${T('치지 말고 먼저 훑어보세요.')}</strong> ${tips.join(' ')}</p>
      <div class="row"><button class="primary" data-act="start">${T('시작')}</button><span class="dim" id="wait">${auto ? '' : T('한 마디를 세어 준 뒤 {0} BPM으로 한 번만 칩니다. 틀려도 멈추지 마세요.', piece.bpm)}</span></div>`);
    if (!auto) return;
    const until = performance.now() + LOOK_SECONDS * 1000;
    const count = () => {
      const left = Math.ceil((until - performance.now()) / 1000);
      if (left <= 0) return begin();
      const text = T('손을 첫 음에 올려 두세요. {0}초 뒤에 시작합니다.', left);
      if ($('#wait').textContent !== text) $('#wait').textContent = text;
    };
    timer = setInterval(count, 200);
    count();
  }

  async function begin(listen = false) {
    if (phase === 'playing' || phase === 'listening') return;
    clearInterval(timer);
    const before = phase;
    phase = listen ? 'listening' : 'playing';
    if (!(await audio.resume())) {
      phase = before;
      return toast(T('소리를 켤 수 없습니다. 시작 버튼을 한 번 눌러 주세요.'), true);
    }
    if (phase !== (listen ? 'listening' : 'playing') || !main.contains($('.play'))) return;
    const ms = 60000 / piece.bpm;
    const spb = ms / 1000;
    const at = audio.ctx.currentTime + 0.25;
    const lead = listen ? 0 : piece.bars[0].len;
    const music = at + lead * spb;
    const total = E.pieceBeats(piece);
    for (let b = 0; b < lead + (listen ? 0 : total); b++) audio.click(at + b * spb, b % 4 === 0);
    if (listen) for (const n of piece.notes) audio.play(n.midi, music + n.start * spb, n.dur * spb, n.hand === 'L' ? 62 : 82);
    run = { heard: audio.heardAt(music), ms, total, listen, lead };
    if (!listen) {
      judge = new E.RhythmJudge(piece, run.heard + settings().latency, ms);
      panel('<p class="count" id="say">1</p>');
      $('#level').disabled = true;
    } else { // 듣는 동안에는 결과 글을 접어 악보가 다 보이게 한다
      resultHtml = $('#panel').innerHTML;
      panel(`<p>${T('듣는 중입니다.')}</p><div class="row"><button data-act="stop">${T('멈추기')}</button></div>`);
    }
    $('.sheet', main).scrollIntoView({ block: 'nearest' });
    timer = setInterval(tick, 16);
  }
  function tick() {
    const beat = (performance.now() - run.heard) / run.ms;
    if (beat < 0) {
      cursor(0);
      const say = $('#say');
      const text = String(Math.max(1, Math.min(run.lead, Math.floor(beat + run.lead) + 1)));
      if (!run.listen && say.textContent !== text) say.textContent = text;
      return;
    }
    cursor(Math.min(beat, run.total));
    if (run.listen) keys.hint(piece.notes.filter((n) => n.start <= beat && beat < n.start + n.dur));
    else {
      // 치는 동안에는 맞고 틀림을 보여 주지 않는다. 지나간 음을 돌아보지 않고 앞을 읽게 한다.
      const say = $('#say');
      if (say.classList.contains('count')) { say.classList.remove('count'); say.textContent = T('지금 치는 음보다 한두 음 앞을 보세요.'); }
    }
    if (beat > run.total + (run.listen ? 0.2 : 300 / run.ms)) {
      if (run.listen) endListen(); else finish();
    }
  }
  function endListen() {
    stop();
    keys.hint();
    phase = 'result';
    resultAt = performance.now();
    panel(resultHtml);
  }
  function finish() {
    stop();
    phase = 'result';
    resultAt = performance.now();
    auto = true;
    $('#level').disabled = false;
    const r = judge.result();
    const cap = sightLimit();
    if (!judge.expected.some((e) => e.hit) && !r.extras) {
      // 자리를 비웠을 때 단계가 내려가지 않게, 한 음도 치지 않았으면 세지 않는다
      auto = false;
      panel(`<p>${T('친 음이 없어 기록하지 않았습니다.')}</p><div class="row"><button class="primary" data-act="next">${T('새 악보')}</button></div>`);
      return;
    }
    const change = recordSight(s, piece, r.score, cap, E.dayKey(Date.now()), Date.now());
    save();
    draw();
    paint();
    $('#level').value = s.level;
    const lesson = LESSONS.find((l) => l.id === SIGHT_LEVELS[s.level]?.need);
    const wrong = r.missed && r.extras >= r.missed / 2;
    const advice = change === 'up' ? T('잘 읽습니다. {0}단계로 올라갑니다: {1}.', s.level, SIGHT_LEVELS[s.level - 1].title)
      : change === 'down' ? T('조금 어려웠습니다. {0}단계로 내려가 다시 다집니다.', s.level)
        : change === 'locked' ? T('이 단계는 충분합니다. “{0}” 레슨을 마치면 다음 단계가 열립니다.', lesson.title)
          : r.score >= 85 ? T('한 번 더 이렇게 치면 다음 단계로 갑니다.')
            : wrong ? T('음을 잘못 읽은 곳이 많습니다. 다음에는 첫 음에서 몇 칸 움직이는지 세어 보세요.')
              : r.extras > 1 ? T('악보에 없는 건반이 함께 눌렸습니다. 첫 음에서 손 모양을 잡고 옆 손가락은 건반 위에 가볍게 두세요.')
              : r.missed ? T('놓친 음이 있습니다. 놓쳐도 다음 박으로 바로 넘어가면 됩니다.') : T('읽기는 됐습니다. 클릭에 맞춰 치는 데 집중해 보세요.');
    const n = today();
    panel(`<div class="result ${r.score >= 70 ? 'pass' : ''}"><b>${r.score}<small>${T('점')}</small></b><div><p>${T('{0}개 중 {1}개를 쳤습니다.{2}{3}', r.total, r.hits, r.extras ? ` ${T('다른 음이 {0}번 섞였습니다.', r.extras)}` : '', lagHint(r) ? ` ${lagHint(r)}` : Math.abs(r.bias) >= 40 ? ` ${T('평균 {0}ms {1}', Math.abs(r.bias), r.bias > 0 ? T('늦습니다.') : T('빠릅니다.'))}` : '')}</p>
      <p class="dim">${advice}</p></div></div>
      <div class="row"><button class="primary" data-act="next">${T('다음 새 악보')}</button>${lagHint(r) ? lagButton : ''}<button data-act="listen">${T('이 악보 들어 보기')}</button><button data-act="go" data-arg="#/">${n >= DAILY ? T('오늘 분량 끝내기') : T('그만하기')}</button>
      <span class="dim">${T('오늘 {0}개{1}. 건반의 “도”로도 넘어갑니다.', n, n < DAILY ? ` ${T('(권장 {0}개)', DAILY)}` : T(' 했습니다'))}</span></div>`);
  }

  const offResize = onResized(() => {
    draw();
    if (run) $('.sheet', main).scrollIntoView({ block: 'nearest' });
  });
  const next = () => { if (phase === 'result' || phase === 'listening') look(); };
  view = {
    primary: () => (phase === 'look' ? begin() : next()),
    actions: { start: () => { if (phase === 'look') begin(); }, next, listen: () => { if (phase === 'result') begin(true); }, stop: () => { if (run?.listen) endListen(); } },
    destroy: () => { stop(); offResize(); },
    noteOff: (d) => { if (phase === 'playing') judge?.noteOff(d.midi, d.time); },
    note: (d, quiet) => {
      if (phase === 'playing') judge?.noteOn(d.midi, d.time);
      else if (phase === 'result' && performance.now() - resultAt > 1200 && quiet >= 700 && d.midi % 12 === 0) next();
    },
  };
  look();
}
function viewPlay(pieceId, stepId) {
  const base = library[pieceId];
  if (!base) return void (location.hash = '#/');
  const steps = E.stepsFor(base);
  const startId = steps.some((s) => s.id === stepId) ? stepId : E.nextStep(progress, base).id;
  let step = steps.find((s) => s.id === startId); // steps 안의 객체여야 현재 단계 표시와 다음 단계가 맞는다
  let range = null;   // 약한 마디만 연습할 때 {from,to}
  let slow = 1;       // 구간 연습에서 더 늦추는 비율
  let solo = '';      // 박자 단계에서 한 손만 칠 때 'R' | 'L' (반대 손은 자동 반주)
  let piece;
  let score;
  let judge = null;
  let phase = 'ready'; // ready | playing | result
  let run = null;
  let names = null;   // 사용자가 직접 켜고 끈 계이름 표시
  let timer = 0;
  let hintTimer = 0;
  let resultAt = 0;
  let primary = null;
  const lesson = LESSONS.find((l) => l.activities.some((a) => a.id === pieceId));
  const back = base.songId || base.imported ? [`#/song/${base.songId ?? base.id}`, base.title] : lesson ? [`#/lesson/${lesson.id}`, lesson.title] : ['#/', T('오늘')];

  const stop = () => {
    clearInterval(timer);
    clearTimeout(hintTimer);
    if (audio.ctx) audio.stopScheduled();
    run = null;
  };
  const mark = (id, ...cls) => {
    for (const el of main.querySelectorAll(`[data-note="${id}"], [data-stem~="${id}"]`)) {
      el.classList.remove('current', 'perfect', 'good', 'loose', 'missed');
      el.classList.add(...cls);
    }
  };
  let lastSystem = -1;
  let at = 0; // 커서가 있는 박
  const cursor = (beat) => {
    at = beat;
    const p = score.locate(beat);
    const c = $('.cursor', main);
    c.setAttribute('x', p.x - 11);
    c.setAttribute('y', p.y + 6);
    c.setAttribute('height', p.height - 10);
    lastSystem = follow(p, lastSystem);
  };
  const bpm = () => Math.max(20, Math.round(base.bpm * (step.tempo ?? 1) * slow));
  const panel = (html) => { $('#panel').innerHTML = html; };

  function draw() {
    const box = $('.sheet', main);
    // 계이름 없이 치는 단계의 레슨 곡은 손 자리가 바뀌는 곳에만 번호를 두어 악보를 읽게 한다
    const few = step.names === false && !(names ?? step.names) && PIECES[base.id] === base && !base.before;
    score = renderScore(piece, { ...fit(box), names: !base.tap && (names ?? step.names), naming: settings().naming, fingers: !base.tap && (few ? E.movedFingers(piece) : true) });
    putScore(box, score.svg);
    lastSystem = -1;
  }
  function setup() {
    stop();
    phase = 'ready';
    judge = null;
    piece = E.selectHand(base, step.hand);
    if (range) piece = E.slicePiece(piece, range.from, range.to);
    const showNames = !base.tap && (names ?? step.names);
    const midis = piece.notes.map((n) => n.midi);
    keys.range(Math.min(48, ...midis), Math.max(72, ...midis));
    keys.labels(step.mode !== 'rhythm' && showNames);
    main.innerHTML = `<div class="play"><div class="playhead"><a class="back" href="${back[0]}">${esc(back[1])}</a>
        <h1>${esc(base.title)}${base.range ? `<small>${sectionName(base)}</small>` : base.note && !base.imported ? `<small>${esc(base.note)}</small>` : ''}</h1>
        ${base.tap ? '' : `<label class="check"><input type="checkbox" id="names" ${showNames ? 'checked' : ''}>${T('계이름')}</label>`}</div>
      <ol class="steps">${steps.map((s) => `<li><button data-act="step" data-arg="${s.id}" class="${s === step ? 'now' : ''} ${E.stepDone(progress, base.id, s.id) ? 'done' : ''}">${s.title}</button></li>`).join('')}</ol>
      <div class="sheet"></div><div id="panel" aria-live="polite"></div></div>`;
    draw();
    $('#names')?.addEventListener('change', (e) => { names = e.target.checked; e.target.blur(); setup(); });
    $('.steps .now', main).scrollIntoView({ block: 'nearest', inline: 'center' }); // 휴대폰에서는 단계가 옆으로 넘친다
    if (step.mode === 'wait') startWait();
    else ready();
  }

  function ready() {
    const listen = step.mode === 'listen';
    primary = () => begin();
    panel(`<p>${range ? `<strong>${T('{0}–{1}마디만 연습합니다.', range.from + base.firstMeasure + 1, range.to + base.firstMeasure + 1)}</strong> ` : ''}${listen ? T('손을 쉬고 어떤 곡인지 먼저 들어 보세요. 악보의 움직임을 눈으로 따라갑니다.')
        : base.tap ? T('아무 건반이나 하나로 칩니다. 한 마디를 세어 준 뒤 시작합니다.')
        : T('한 마디를 세어 준 뒤 시작합니다. 틀려도 멈추지 말고 박자를 따라가세요.')}</p>
      <div class="row"><button class="primary" data-act="primary">${listen ? T('듣기') : T('시작')}</button>${listen ? `<button data-act="skip">${T('건너뛰기')}</button>` : range ? `<button data-act="preview">${T('먼저 들어 보기')}</button><button data-act="full">${T('곡 전체로')}</button>` : pickable() ? `<button data-act="pick">${T('마디 고르기')}</button>` : ''}
      ${!listen && piece.hands.length === 2 ? `<label class="inline">${T('칠 손')} <select id="solo">${[['', T('양손')], ['R', T('오른손만 (왼손은 자동 반주)')], ['L', T('왼손만 (오른손은 자동 반주)')]].map(([v, t]) => `<option value="${v}" ${v === solo ? 'selected' : ''}>${t}</option>`).join('')}</select></label>` : ''}<span class="dim">${T('{0} BPM. 스페이스 키나 아무 “도” 건반으로도 시작합니다.', bpm())}</span></div>`);
    const sel = $('#solo');
    if (sel) sel.onchange = () => { solo = sel.value; sel.blur(); };
  }

  function showStep() {
    const s = judge.current;
    if (!s) return;
    keys.hint();
    for (const n of s.notes) mark(n.id, 'current');
    cursor(s.start);
    clearTimeout(hintTimer);
    const h = settings().hint;
    if (h === 'always') keys.hint(s.notes);
    else if (h === 'auto') hintTimer = setTimeout(() => keys.hint(s.notes), 3000);
  }
  function startWait() {
    judge = new E.WaitJudge(piece);
    phase = 'playing';
    primary = null;
    const both = piece.hands.length === 2;
    panel(`<p id="say">${T('{0}{1}맞는 음을 누를 때까지 기다립니다. 서두르지 말고 악보를 먼저 보세요. 3초 동안 막히면 건반에 표시가 나옵니다.', range ? `<strong>${T('{0}–{1}마디만 연습합니다.', range.from + base.firstMeasure + 1, range.to + base.firstMeasure + 1)}</strong> ` : '', both ? T('세로로 겹친 음은 두 손으로 함께 누르세요. ') : '')}</p>${range ? `<div class="row"><button data-act="preview">${T('먼저 들어 보기')}</button><button data-act="full">${T('곡 전체로 돌아가기')}</button></div>` : pickable() ? `<div class="row"><button data-act="pick">${T('마디 고르기')}</button></div>` : ''}`);
    // 휴대폰 가로에서는 시작 단추가 악보 아래에 있어, 누르면 악보가 위로 밀려나 있다. (다 보이는 화면에서는 아무 일도 안 한다.)
    $('.sheet', main).scrollIntoView({ block: 'nearest' });
    showStep();
  }

  async function begin(preview = false) {
    if (phase === 'playing') return;
    phase = 'playing';
    primary = null;
    if (!(await audio.resume())) {
      phase = 'ready';
      primary = () => begin();
      return toast(T('브라우저가 소리를 막고 있습니다. 화면의 시작 버튼을 한 번 눌러 주세요.'), true);
    }
    if (phase !== 'playing' || !main.contains($('.play'))) return;
    const listen = preview === true || step.mode === 'listen';
    const mine = solo && !listen ? E.selectHand(piece, solo) : piece;
    const ms = 60000 / bpm();
    const spb = ms / 1000;
    const pulse = piece.pulse;
    // 못갖춘마디로 시작해도 예비박은 온전한 한 마디로 센다
    const countBeats = listen ? 0 : Math.max(...piece.bars.map((b) => b.len));
    const at = audio.ctx.currentTime + 0.25;
    const music = at + countBeats * spb;
    const total = E.pieceBeats(piece);
    for (let b = 0; b < countBeats - 1e-6; b += pulse) audio.click(at + b * spb, b === 0);
    if (listen) for (const n of piece.notes) audio.play(n.midi, music + n.start * spb, n.dur * spb, n.hand === 'L' ? 62 : 82);
    else if (mine !== piece) for (const n of piece.notes) if (n.hand !== solo) audio.play(n.midi, music + n.start * spb, n.dur * spb, 45); // 내 소리를 가리지 않게 작게
    if (!listen) for (const bar of piece.bars) for (let b = 0; b < bar.len - 1e-6; b += pulse) audio.click(music + (bar.start + b) * spb, b === 0);
    const heard = audio.heardAt(music);
    run = { heard, ms, total, listen, preview: preview === true, missed: new Set(), shown: null };
    if (!listen) judge = new E.RhythmJudge(mine, heard + settings().latency, ms);
    panel(listen ? `<p>${T('듣는 중입니다.')}</p><div class="row"><button data-act="stop">${T('멈추기')}</button></div>` : `<p class="count" id="say">${T('준비')}</p><div class="row"><button data-act="stop">${T('멈추기')}</button></div>`);
    $('.sheet', main).scrollIntoView({ block: 'nearest' });
    timer = setInterval(tick, 16);
  }
  function tick() {
    const beat = (performance.now() - run.heard) / run.ms;
    if (beat < 0) {
      cursor(0);
      const left = Math.ceil(-beat / piece.pulse - 1e-6);
      const text = String(Math.max(1, Math.round(Math.max(...piece.bars.map((b) => b.len)) / piece.pulse) - left + 1));
      const say = $('#say');
      if (say && !run.listen && say.textContent !== text) say.textContent = text;
      return;
    }
    cursor(beat);
    if (run.listen) {
      const now = piece.notes.filter((n) => n.start <= beat && beat < n.start + n.dur);
      const id = now.map((n) => n.id).join();
      if (id !== run.shown) { run.shown = id; keys.hint(now); }
    } else {
      const say = $('#say');
      if (say?.classList.contains('count')) { say.classList.remove('count'); say.textContent = ''; }
      for (const n of judge.missedBy(performance.now())) if (!run.missed.has(n.id)) { run.missed.add(n.id); mark(n.id, 'missed'); }
    }
    if (beat > run.total + (run.listen ? 0.2 : 300 / run.ms)) finish();
  }

  function finish() {
    if (run?.preview) return setup();
    const wasListen = step.mode === 'listen';
    stop();
    keys.hint();
    phase = 'result';
    resultAt = performance.now();
    if (wasListen) {
      E.recordStep(progress, base.id, 'listen', 100, true, Date.now());
      save();
      const next = steps[1];
      primary = () => go(next.id);
      panel(`<p>${T('멜로디가 귀에 익을 때까지 몇 번 더 들어도 좋습니다.')}</p><div class="row"><button class="primary" data-act="primary">${T('다음: {0}', next.title)}</button><button data-act="retry">${T('다시 듣기')}</button></div>`);
      return;
    }
    const r = judge.result();
    const pass = r.score >= E.PASS[r.mode];
    const partial = range || (solo && step.mode === 'rhythm'); // 일부만 친 결과는 진도에 넣지 않는다
    if (!partial) {
      const plan = todayPlan();
      E.recordStep(progress, base.id, step.id, r.score, pass, Date.now());
      E.markToday(progress, plan, library, Date.now(), { id: base.id, rhythm: pass && step.mode === 'rhythm' });
      save();
      for (const b of main.querySelectorAll('.steps button')) if (b.dataset.arg === step.id && pass) b.classList.add('done');
    }
    const spot = E.weakSpot(r, piece.measures);
    const usable = spot && piece.notes.some((n) => n.measure >= spot.from && n.measure <= spot.to);
    const next = steps[steps.indexOf(step) + 1];
    const off = piece.firstMeasure + 1;
    const detail = r.mode === 'wait' ? T('{0}번 중 {1}번을 한 번에 맞혔습니다.', r.total, r.clean)
      : T('{0}개 중 {1}개를 쳤고{2} {3}{4}', r.total, r.hits, r.extras ? T(', 다른 음이 {0}번 섞였고', r.extras) : '', lagHint(r) || (Math.abs(r.bias) < 25 ? T('박자도 잘 맞습니다.') : T('평균 {0}ms {1}', Math.abs(r.bias), r.bias > 0 ? T('늦습니다. 클릭을 기다리지 말고 함께 치세요.') : T('빠릅니다. 클릭을 끝까지 듣고 치세요.'))), r.short ? ` ${T('긴 음 {0}개를 일찍 뗐습니다. 다음 음이 올 때까지 누르고 있으세요.', r.short)}` : '');
    const buttons = [];
    const retry = ['retry', T('다시 하기')];
    const weak = usable && !range ? ['weak', T('{0}–{1}마디만 연습', spot.from + off, spot.to + off)] : null;
    let advice;
    if (solo && step.mode === 'rhythm' && !range) {
      if (pass) buttons.push(['both', T('이제 양손으로')]);
      buttons.push(retry);
      if (weak) buttons.push(weak);
      advice = T('한 손 연습 결과는 진도에 넣지 않습니다. 양손으로 통과하면 다음 단계로 갑니다.');
    } else if (range) {
      if (pass && slow < 1) { buttons.push(['faster', T('조금 더 빠르게 ({0} BPM)', Math.round(base.bpm * step.tempo * faster()))], retry, ['full', T('곡 전체로 돌아가기')]); advice = T('이 속도는 됩니다. 원래 속도까지 한 단계씩 올려 보세요.'); }
      else if (pass) { buttons.push(['full', T('곡 전체로 돌아가기')], retry); advice = T('이 구간이 풀렸습니다. 다시 곡에 붙여 보세요.'); }
      else { buttons.push(retry, ['full', T('곡 전체로 돌아가기')]); advice = T('아직 손에 덜 익었습니다. 같은 구간을 몇 번 더 반복하세요.'); }
    } else if (pass) {
      const optional = next && !next.required && !base.tap;
      const early = optional && next.id !== 'r100'; // 박자 레슨 전의 곡: 박자 단계는 나중에 와서 한다
      if (early) buttons.push(['leave', T('여기까지 하기')]);
      if (next) buttons.push(['next', T('다음: {0}', next.title)]);
      else buttons.push(['leave', T('완성! 돌아가기')]);
      if (weak) buttons.push(weak);
      buttons.push(retry);
      advice = !next ? (base.tap ? T('박자 감각이 잡혔습니다.') : T('이 곡을 완성했습니다. 며칠 뒤 다시 치기에 나옵니다.'))
        : early ? T('이 곡의 필수 단계를 마쳤습니다. 박자에 맞춰 치기는 박자 레슨을 배운 뒤에 다시 와서 해도 됩니다.')
          : optional ? T('이 곡의 필수 단계를 마쳤습니다. 100%는 지금 해도 되고, 며칠 뒤 복습 때 해도 됩니다.') : '';
      if (optional && !early) buttons.push(['leave', T('여기까지 하기')]);
    } else {
      if (weak && r.score >= 40) buttons.push(weak, retry);
      else buttons.push(retry, ...(weak ? [weak] : []));
      const prev = steps[steps.indexOf(step) - 1];
      if (prev && prev.mode !== 'listen' && r.score < 60) buttons.push(['prev', T('이전: {0}', prev.title)]);
      advice = T('{0}점을 넘으면 다음 단계로 갑니다. {1}', E.PASS[r.mode], weak ? T('전체를 반복하기보다 막히는 마디만 떼어 연습하는 편이 빠릅니다.') : '');
    }
    const act = buttons[0][0];
    primary = () => actions[act]();
    weakRange = usable ? spot : null;
    panel(`<div class="result ${pass ? 'pass' : ''}"><b>${r.score}<small>${T('점')}</small></b><div><p>${detail}</p><p class="dim">${advice}</p></div></div>
      <div class="row">${buttons.map(([a, t], i) => `<button class="${i ? '' : 'primary'}" data-act="${a}">${t}</button>`).join('')}${r.mode === 'rhythm' && lagHint(r) ? lagButton : ''}</div>
      <p class="dim">${T('건반으로 고르기: 도 = {0}{1}', buttons[0][1], buttons[0] === retry ? '' : T(', 레 = 다시 하기'))}</p>`);
  }
  let weakRange = null;
  const pickable = () => base.measures >= 8 && !base.tap && step.mode !== 'listen';
  // 원하는 마디만 고르기. 마디 번호는 악보에 적힌 번호와 같다.
  function pick() {
    stop(); keys.hint(); judge = null; phase = 'ready'; primary = null;
    const opts = (sel) => Array.from({ length: base.measures }, (_, i) => `<option value="${i}" ${i === sel ? 'selected' : ''}>${i + base.firstMeasure + 1}</option>`).join('');
    panel(`<div class="row"><label class="inline">${T('시작 마디')} <select id="from">${opts(0)}</select></label><label class="inline">${T('끝 마디')} <select id="to">${opts(Math.min(3, base.measures - 1))}</select></label>
      <button class="primary" data-act="pickGo">${T('이 마디만 연습')}</button><button data-act="stop">${T('취소')}</button></div>`);
    const from = $('#from');
    const to = $('#to');
    const check = () => {
      if (+to.value < +from.value) to.value = from.value;
      $('[data-act="pickGo"]', main).disabled = !piece.notes.some((n) => n.measure >= +from.value && n.measure <= +to.value);
    };
    from.onchange = to.onchange = check;
    check();
  }
  const faster = () => (slow < 0.9 ? 0.9 : 1);
  const go = (id) => { step = steps.find((s) => s.id === id); range = null; slow = 1; names = null; setup(); };
  const actions = {
    primary: () => primary?.(),
    preview: () => { stop(); keys.hint(); judge = null; phase = 'ready'; begin(true); },
    both: () => { solo = ''; setup(); },
    faster: () => { slow = faster(); setup(); begin(); },
    step: (id) => go(id),
    skip: () => go(steps[1].id),
    stop: () => setup(),
    retry: () => { setup(); if (step.mode !== 'wait') begin(); },
    next: () => go(steps[steps.indexOf(step) + 1].id),
    prev: () => go(steps[steps.indexOf(step) - 1].id),
    leave: () => { location.hash = back[0]; },
    weak: () => { range = weakRange; slow = step.mode === 'rhythm' ? 0.75 : 1; setup(); },
    full: () => { range = null; slow = 1; setup(); },
    pick,
    pickGo: () => { range = { from: +$('#from').value, to: +$('#to').value }; slow = step.mode === 'rhythm' ? 0.75 : 1; setup(); },
  };

  const offResize = onResized(() => {
    if (phase === 'ready') return setup();
    draw();
    cursor(at);
    if (phase === 'playing') $('.sheet', main).scrollIntoView({ block: 'nearest' });
  });
  view = {
    actions,
    primary: () => primary?.(),
    destroy: () => { stop(); offResize(); },
    noteOff: (d) => { if (phase === 'playing') judge?.noteOff(d.midi, d.time); },
    note: (d, quiet) => {
      if (phase !== 'playing') {
        // 양손이 건반에 있으므로 도/레 건반으로 진행한다. 치던 음과 헷갈리지 않게 잠깐 쉰 뒤에만 받는다.
        if (phase === 'result' && (performance.now() - resultAt < 1200 || quiet < 700)) return;
        if (d.midi % 12 === 0) primary?.();
        else if (phase === 'result' && d.midi % 12 === 2) actions.retry();
        return;
      }
      if (!judge) return;
      if (step.mode === 'wait') {
        const r = judge.noteOn(d.midi);
        if (r.type === 'wrong') {
          keys.flash(d.midi, 'wrong');
          if (settings().hint !== 'off') keys.hint(r.step.notes);
          const want = r.step.notes.find((n) => n.midi % 12 === d.midi % 12);
          $('#say').textContent = want ? T('이름은 맞지만 옥타브가 다릅니다. 더 {0} 쪽입니다.', d.midi < want.midi ? T('높은') : T('낮은'))
            : T('방금 누른 건 {0}, 쳐야 할 음은 {1}입니다.', E.midiLabel(d.midi, settings().naming), r.step.notes.map((n) => E.label(n, settings().naming)).join('·'));
        } else if (r.type === 'correct') {
          for (const n of r.step.notes) mark(n.id, r.step.errors ? 'loose' : 'perfect');
          if (r.finished) finish();
          else showStep();
        }
      } else {
        const r = judge.noteOn(d.midi, d.time);
        if (r.type === 'hit') {
          mark(r.note.id, r.grade);
          $('#say').textContent = r.grade === 'perfect' ? T('정확해요') : r.delta > 0 ? T('조금 늦어요') : T('조금 빨라요');
        } else if (r.type === 'extra') keys.flash(d.midi, 'wrong');
      }
    },
  };
  setup();
}

// ================= 내 악보 =================
const LEVEL = ['', T('아주 쉬움'), T('쉬움'), T('보통'), T('어려움'), T('아주 어려움')];
let pending = null; // 읽었지만 아직 저장하지 않은 악보

function viewSongs() {
  keys.range(48, 72);
  main.innerHTML = `<div class="page"><h1>${T('내 악보')}</h1>
    <label class="drop" id="drop"><strong>${T('배우고 싶은 곡의 악보 파일을 넣으세요')}</strong>
      <span>${T('여기로 끌어다 놓거나 눌러서 고릅니다. MusicXML(.musicxml .mxl .xml), MIDI(.mid)')}</span>
      <input type="file" id="file" accept=".musicxml,.mxl,.xml,.mid,.midi,.kar,.pdf,.mscz"></label>
    <form class="row link" id="yt"><input name="url" type="text" inputmode="url" placeholder="${T('유튜브 링크 붙여넣기')}" aria-label="${T('유튜브 링크')}"><button>${T('영상으로 배우기')}</button></form>
    <p class="status bad" id="err" role="alert"></p>
    ${clips.length ? `<ol class="plan">${clips.map((c) => `<li><span class="kind">${T('영상')}</span><div><strong>${esc(c.title)}</strong><span class="dim">${T('악보 없음, 보며 따라 치기')}</span></div><button data-act="go" data-arg="#/video/${c.id}">${T('열기')}</button></li>`).join('')}</ol>` : ''}
    ${songs.length ? `<ol class="plan">${songs.map((s) => {
      const parts = s.sections.length ? s.sections : [s];
      const n = parts.filter((p) => E.nextInSong(progress, { ...p, sections: [p] }) === null).length;
      return `<li><span class="kind">${LEVEL[E.difficulty(s)]}</span><div><strong>${esc(s.title)}</strong><span class="dim">${T('{0}마디, 구간 {1}개 중 {2}개 익힘{3}', s.measures, parts.length, n, s.video ? T(', 영상 연결됨') : '')}</span></div><button data-act="go" data-arg="#/song/${s.id}">${T('열기')}</button></li>`;
    }).join('')}</ol>` : ''}
    ${shelf.length ? `<h2>${T('기본 악보')}</h2><p class="dim">${T('저작권이 끝난 곡을 자유 이용 허락된 악보로 모았습니다. 쉬운 곡부터 나옵니다.')}</p>
    <ol class="plan">${shelf.map((x, i) => {
      const own = songs.find((s) => s.shelf === x.file);
      return `<li class="${own ? 'done' : ''}"><span class="kind">${LEVEL[x.level]}</span><div><strong>${esc(libraryText(x.title))}</strong><span class="dim">${esc(libraryText(x.composer))}. <a href="${esc(x.page)}" target="_blank" rel="noreferrer">${esc(x.source)}</a>, ${esc(x.license)}</span></div>
        <button data-act="${own ? 'go' : 'shelf'}" data-arg="${own ? `#/song/${own.id}` : i}">${own ? T('열기') : T('담기')}</button></li>`;
    }).join('')}</ol>` : ''}
    <details><summary>${T('악보 파일은 어디서 구하나요?')}</summary><ul class="points">
      <li>${T('MuseScore, 시벨리우스, 피날레 같은 악보 프로그램에서 “내보내기 → MusicXML”로 저장합니다.')}</li>
      <li>${T('PDF나 종이 악보는 Audiveris(무료) 같은 악보 인식 프로그램으로 MusicXML을 만든 뒤 넣습니다. 인식이 틀릴 수 있으니 미리보기로 확인하세요.')}</li>
      <li>${T('MIDI 파일에는 손가락 번호와 정확한 표기가 없어서 MusicXML 쪽이 더 좋습니다.')}</li></ul></details></div>`;
  $('#file').onchange = (e) => { if (e.target.files[0]) readFile(e.target.files[0]); };
  $('#yt').onsubmit = async (e) => {
    e.preventDefault();
    const v = parseYouTube(e.target.url.value);
    if (!v) { $('#err').textContent = T('유튜브 영상 주소가 아닙니다. 영상 페이지의 주소나 공유 링크를 그대로 붙여넣어 주세요.'); return; }
    const clip = { id: newSongId(), title: (await videoTitle(v.id)).slice(0, 80) || T('유튜브 영상'), added: Date.now(), video: v };
    try { await persist(clip); }
    catch { return toast(T('저장하지 못했습니다.'), true); }
    clips.push(clip);
    location.hash = `#/video/${clip.id}`;
  };
  view = {
    actions: {
      shelf: async (i) => {
        const x = shelf[i];
        try {
          const r = await fetch(`library/${x.file}`);
          if (!r.ok) throw new Error(String(r.status));
          await readFile(new File([await r.arrayBuffer()], x.file), null, x);
        } catch (e) { console.error(e); toast(T('기본 악보를 열지 못했습니다.'), true); }
      },
    },
  };
}
async function readFile(file, clip = null, item = null) {
  const err = $('#err');
  if (err) err.textContent = '';
  try {
    const parsed = await parseScore(new Uint8Array(await file.arrayBuffer()), file.name);
    pending = { parsed, assign: suggestHands(parsed), title: item ? libraryText(item.title) : parsed.title, bpm: Math.round(parsed.bpm), clip, item };
    if (location.hash === '#/songs/new') route();
    else location.hash = '#/songs/new';
  } catch (e) {
    if (!(e instanceof ImportError)) console.error(e);
    const text = e instanceof ImportError ? e.message : T('이 파일을 읽지 못했습니다. 파일이 손상되지 않았는지 확인해 주세요.');
    if (err) { err.textContent = text; const f = $('#file'); if (f) f.value = ''; }
    else toast(text, true);
  }
}
addEventListener('dragover', (e) => { e.preventDefault(); $('#drop')?.classList.add('over'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('#drop')?.classList.remove('over'); });
addEventListener('drop', (e) => {
  e.preventDefault();
  $('#drop')?.classList.remove('over');
  const f = e.dataTransfer?.files[0];
  if (f) readFile(f);
});

function viewImport() {
  if (!pending) return void (location.hash = '#/songs');
  const { parsed } = pending;
  const opt = (v, t, cur) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${t}</option>`;
  main.innerHTML = `<div class="page"><a class="back" href="#/songs">${T('내 악보')}</a><h1>${T('악보 확인')}</h1>
    <form class="fields" id="form">
      <label>${T('제목')}<input name="title" maxlength="80" value="${esc(pending.title)}"></label>
      <label>${T('원래 빠르기(BPM)')}<input name="bpm" type="number" min="20" max="300" value="${pending.bpm}"></label>
      <label>${T('내 키보드 건반 수')}<select name="keys">${Object.keys(KEY_RANGES).map((k) => `<option ${Number(k) === settings().keys ? 'selected' : ''} value="${k}">${T('{0}건반', k)}</option>`).join('')}</select></label>
      ${parsed.voices.map((v, i) => `<label>${esc(v.name)} <span class="dim">${T('음 {0}개', v.notes.length)}</span><select name="voice" data-i="${i}">
        ${opt('R', T('오른손'), pending.assign[i])}${opt('L', T('왼손'), pending.assign[i])}${opt('split', T('양손으로 나누기'), pending.assign[i])}${opt('', T('쓰지 않음'), pending.assign[i])}</select></label>`).join('')}
    </form><div id="info"></div><div class="row"><button class="primary" data-act="saveSong">${T('이 곡 배우기')}</button><button data-act="go" data-arg="#/songs">${T('취소')}</button></div>
    <h2>${T('처음 몇 마디')}</h2><div class="sheet preview"></div></div>`;
  let built = null;
  const refresh = () => {
    const notes = [...parsed.warnings];
    const btn = $('[data-act="saveSong"]');
    try {
      built = buildSong(parsed, pending.assign, { id: 'song-preview', title: pending.title, keys: settings().keys, bpm: pending.bpm });
      const [lo, hi] = built.range;
      const need = Object.entries(KEY_RANGES).find(([, [a, b]]) => a <= lo && hi <= b)?.[0] ?? 88;
      if (built.folded) notes.push(T('이 곡은 {0}건반이 필요합니다. 범위를 벗어나는 음 {1}개는 옥타브를 옮겨 칠 수 있게 했습니다.', need, built.folded));
      if (built.song.staves.length === 1 && parsed.voices.length > 1) notes.push(T('한 손만 배정했습니다. 양손으로 치려면 다른 파트에 왼손을 골라 주세요.'));
      const s = built.song;
      notes.unshift(T('{0}마디, 난이도 {1}', s.measures, LEVEL[E.difficulty(s)]));
      const cut = E.slicePiece(s, 0, Math.min(7, s.measures - 1));
      const box = $('.sheet', main);
      box.innerHTML = renderScore(cut, { ...fit(box), naming: settings().naming }).svg;
      const m = s.notes.map((n) => n.midi);
      keys.range(Math.min(48, ...m), Math.max(72, ...m));
      btn.disabled = false;
    } catch (e) {
      if (!(e instanceof ImportError)) throw e;
      built = null;
      notes.unshift(e.message);
      $('.sheet', main).innerHTML = '';
      btn.disabled = true;
    }
    $('#info').innerHTML = `<ul class="points">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`;
  };
  $('#form').onsubmit = (e) => e.preventDefault();
  $('#form').onchange = (e) => {
    const t = e.target;
    if (t.name === 'voice') pending.assign[Number(t.dataset.i)] = t.value;
    if (t.name === 'title') pending.title = t.value.trim() || parsed.title;
    if (t.name === 'bpm') pending.bpm = Number(t.value) || parsed.bpm;
    if (t.name === 'keys') { settings().keys = Number(t.value); save(); }
    refresh();
  };
  view = {
    actions: {
      saveSong: async (_, btn) => {
        if (!built) return;
        btn.disabled = true;
        const { clip } = pending; // 영상에 악보를 붙이는 경우 같은 항목을 이어 쓴다
        const id = clip?.id ?? newSongId();
        const song = { ...built.song, id, added: Date.now(), ...(clip && { video: clip.video }),
          ...(pending.item && { shelf: pending.item.file, note: T('{0}. 악보: {1}, {2}', libraryText(pending.item.composer), pending.item.source, pending.item.license) }) };
        try { await persist(song); }
        catch { btn.disabled = false; return toast(T('악보를 저장하지 못했습니다.'), true); }
        songs.push(song);
        clips = clips.filter((c) => c !== clip);
        rebuildLibrary();
        pending = null;
        location.hash = clip ? `#/video/${id}` : `#/song/${id}`;
      },
    },
  };
  refresh();
}

function viewSong(id) {
  const s = songs.find((x) => x.id === id);
  if (!s) return void (location.hash = '#/songs');
  keys.range(48, 72);
  const next = E.nextInSong(progress, s);
  const need = E.skillsNeeded(s).map((x) => LESSONS.find((l) => l.id === x)).filter((l) => !E.lessonDone(progress, l, library));
  const parts = [...s.sections, s];
  let asking = false;
  const row = (p) => {
    const steps = E.stepsFor(p);
    const done = steps.filter((x) => E.stepDone(progress, p.id, x.id)).length;
    return `<li class="${done === steps.length ? 'done' : ''}"><span class="kind">${p === s && s.sections.length ? T('전체') : sectionName(p)}</span>
      <div><strong>${done === steps.length ? T('완성') : done ? T('다음: {0}', E.nextStep(progress, p).title) : p === s && s.sections.length ? T('이어서 치기') : T('아직 시작 전')}</strong>
      <span class="dim">${LEVEL[E.difficulty(p)]}<span class="marks">${steps.map((x) => `<i class="${E.stepDone(progress, p.id, x.id) ? 'done' : ''}"></i>`).join('')}</span></span></div>
      <button class="${p === next ? 'primary' : ''}" data-act="go" data-arg="#/play/${p.id}">${T('연습')}</button></li>`;
  };
  main.innerHTML = `<div class="page"><a class="back" href="#/songs">${T('내 악보')}</a><h1>${esc(s.title)}</h1>
    <p class="lead">${T('{0}마디, 난이도 {1}. {2}', s.measures, LEVEL[E.difficulty(s)], s.sections.length ? T('네 마디씩 익힌 뒤 마지막에 이어 붙입니다.') : T('짧은 곡이라 통째로 익힙니다.'))}</p>${s.shelf ? `<p class="dim">${esc(s.note)}</p>` : ''}
    ${need.length ? `<section class="card"><h2>${T('먼저 배우면 수월한 레슨')}</h2><p>${T('이 곡에 나오는 기술입니다. 바로 시작해도 되지만, 막히면 여기부터 해 보세요.')}</p><div class="row">${need.map((l) => `<a class="chip" href="#/lesson/${l.id}">${l.title}</a>`).join('')}</div></section>` : ''}
    <ol class="plan">${parts.map(row).join('')}</ol>
    <section class="card"><h2>${T('유튜브 영상')}</h2>${s.video
      ? `<p>${s.video.anchors ? T('악보와 맞춰져 있습니다.') : T('아직 악보와 맞추지 않았습니다.')}</p><div class="row"><button data-act="go" data-arg="#/video/${s.id}">${T('영상과 함께 치기')}</button><button class="plain" data-act="unlink">${T('영상 연결 해제')}</button></div>`
      : `<p>${T('연주 영상을 연결하면 악보가 영상을 따라 움직입니다.')}</p><form class="row link" id="yt"><input name="url" type="text" inputmode="url" placeholder="${T('유튜브 링크 붙여넣기')}" aria-label="${T('유튜브 링크')}"><button>${T('연결')}</button></form>`}</section>
    <div class="row"><label class="inline">${T('목표 빠르기')} <input type="number" id="bpm" min="20" max="300" value="${s.bpm}"> BPM</label><button class="plain danger" data-act="remove">${T('이 악보 삭제')}</button></div></div>`;
  $('#bpm').onchange = async (e) => {
    const v = Math.round(Number(e.target.value));
    if (!(v >= 20 && v <= 300)) { e.target.value = s.bpm; return; }
    s.bpm = v;
    rebuildLibrary();
    try { await persist(s); toast(T('빠르기를 바꿨습니다.')); }
    catch { toast(T('저장하지 못했습니다.'), true); }
  };
  $('#yt')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const v = parseYouTube(e.target.url.value);
    if (!v) return toast(T('유튜브 영상 주소가 아닙니다. 영상 페이지의 주소를 그대로 붙여넣어 주세요.'), true);
    s.video = v;
    try { await persist(s); location.hash = `#/video/${s.id}`; }
    catch { delete s.video; toast(T('저장하지 못했습니다.'), true); }
  });
  view = {
    primary: () => $('.plan .primary')?.click(),
    actions: {
      unlink: async () => {
        const old = s.video;
        delete s.video;
        try { await persist(s); route(); }
        catch { s.video = old; toast(T('저장하지 못했습니다.'), true); }
      },
      remove: async (_, btn) => {
        if (!asking) { asking = true; btn.textContent = T('정말 삭제할까요? 연습 기록도 지워집니다'); return; }
        try { await store.deleteSong(s.id); }
        catch { return toast(T('삭제하지 못했습니다.'), true); }
        for (const p of [s, ...s.sections]) delete progress.pieces[p.id];
        songs = songs.filter((x) => x !== s);
        rebuildLibrary();
        save();
        location.hash = '#/songs';
      },
    },
  };
}

// ================= 영상과 함께 =================
function viewVideo(id) {
  const item = songs.find((x) => x.id === id) ?? clips.find((x) => x.id === id);
  if (!item?.video) return void (location.hash = '#/songs');
  const piece = item.notes ? item : null;
  const v = item.video;
  const clock = new VideoClock();
  const midis = piece ? piece.notes.map((n) => n.midi) : [48, 72];
  keys.range(Math.min(48, ...midis), Math.max(72, ...midis));
  keys.labels(!piece);
  let player = null;
  let playing = false;
  let rate = 1;
  let loop = null;    // {a, b} 초
  let sync = piece && v.anchors ? makeSync(v.anchors, piece.bpm) : null;
  let tapping = null; // 맞추는 중: {targets, anchors}
  let judge = null;
  let shown = '';
  let missed = new Set();
  let lastSystem = -1;
  let score = null;
  let dead = false;

  const mmss = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
  main.innerHTML = `<div class="play video ${piece ? 'withscore' : ''}"><div class="playhead"><a class="back" href="${piece ? `#/song/${id}` : '#/songs'}">${piece ? T('구간 연습') : T('내 악보')}</a><h1>${esc(item.title)}</h1></div>
    <div class="stage"><div class="screen"></div>
      <div class="controls">
        <div class="row"><button class="primary" data-act="toggle" id="toggle" disabled>${T('재생')}</button><button data-act="back5">${T('5초 뒤로')}</button>
          <label class="inline">${T('속도')} <select id="rate"><option value="0.5">50%</option><option value="0.75">75%</option><option value="1" selected>100%</option></select></label></div>
        <div class="row">${piece && item.sections.length ? `<label class="inline" id="bars">${T('구간')} <select id="section"><option value="">${T('전체')}</option>${item.sections.map((x, i) => `<option value="${i}">${sectionName(x)}</option>`).join('')}</select></label>` : ''}
          <button data-act="setA">${T('반복 시작점')}</button><button data-act="setB">${T('반복 끝점')}</button><button class="plain" data-act="clear">${T('반복 해제')}</button><span class="dim" id="loop"></span></div>
        <div id="panel" aria-live="polite"></div></div></div>
    ${piece ? '<div class="sheet"></div>' : ''}</div>`;

  const drawScore = () => {
    if (!piece) return;
    const box = $('.sheet', main);
    score = renderScore(piece, { ...fit(box), naming: settings().naming });
    putScore(box, score.svg);
    lastSystem = -1;
  };
  drawScore();
  const offResize = onResized(drawScore);
  const paint = (id_, cls) => {
    for (const el of main.querySelectorAll(`[data-note="${id_}"], [data-stem~="${id_}"]`)) {
      el.classList.remove('perfect', 'good', 'loose', 'missed');
      if (cls) el.classList.add(cls);
    }
  };
  const cursor = (beat) => {
    const p = score.locate(beat);
    const c = $('.cursor', main);
    c.setAttribute('x', p.x - 11);
    c.setAttribute('y', p.y + 6);
    c.setAttribute('height', p.height - 10);
    if (p.system !== lastSystem) { lastSystem = p.system; $('.sheet', main).scrollTo({ top: Math.max(0, p.top - 8) }); }
  };
  function draw(extra = '') {
    $('#loop').textContent = loop ? `${mmss(loop.a)} ~ ${loop.b ? mmss(loop.b) : T('끝점을 정하세요')}` : '';
    if ($('#bars')) $('#bars').hidden = !sync;
    const el = $('#panel');
    if (tapping) {
      const n = tapping.anchors.length;
      el.innerHTML = `<p><strong>${n ? T('{0}번 맞췄습니다. 마디 첫 박마다 계속 두드리세요.', n) : T('악보의 첫 음이 들리는 순간 두드리세요.')}</strong> ${T('아무 건반이나 치거나 아래 버튼을 누릅니다. 노란 표시가 다음에 두드릴 자리입니다.')}</p>
        <div class="row"><button class="primary" data-act="tap">${T('지금')}</button><button data-act="endSync">${n ? T('여기까지 맞추기') : T('취소')}</button></div>`;
    } else if (!piece) {
      el.innerHTML = `<p>${T('영상을 보며 따라 칩니다. 짧은 구간을 반복 지점으로 잡고 50%부터 시작하세요. 악보 파일을 더하면 악보가 영상을 따라 움직이고 건반 안내와 점수도 나옵니다.')}</p>
        <div class="row"><label class="button">${T('악보 파일 더하기')}<input type="file" id="addscore" accept=".musicxml,.mxl,.xml,.mid,.midi"></label><button class="plain danger" data-act="remove">${T('이 영상 삭제')}</button></div>`;
      $('#addscore').onchange = (e) => { if (e.target.files[0]) readFile(e.target.files[0], item); };
    } else if (!sync) {
      el.innerHTML = `<p>${T('영상과 악보를 한 번 맞춰야 합니다. 영상을 틀어 놓고 첫 음과 마디 첫 박마다 두드리면 됩니다. 도돌이표로 되돌아가는 곳이 있으면 그 앞까지만 맞추세요.')}</p><div class="row"><button class="primary" data-act="startSync">${T('영상과 악보 맞추기')}</button></div>`;
    } else {
      el.innerHTML = `${extra || `<p>${T('재생하면 악보가 따라갑니다. 함께 치면 멈추거나 구간이 끝날 때 참고 점수가 나옵니다.')}</p>`}
        <div class="row"><button data-act="earlier">${T('악보를 0.1초 앞으로')}</button><button data-act="later">${T('0.1초 뒤로')}</button><button class="plain" data-act="startSync">${T('다시 맞추기')}</button></div>`;
    }
  }

  // 한 번의 재생(또는 반복 한 바퀴)을 채점한다. 유튜브 시각은 아주 정밀하지 않아 진도에는 넣지 않는다.
  function startPass(t) {
    judge = null;
    missed = new Set();
    for (const n of piece?.notes ?? []) paint(n.id);
    if (!sync) return;
    const notes = piece.notes.filter((n) => { const x = sync.timeAt(n.start); return x >= t - 0.05 && (!loop?.b || x < loop.b - 0.05); });
    if (!notes.length) return;
    judge = new E.RhythmJudge({ ...piece, notes }, 0, 0, { toTime: (b) => (sync.timeAt(b) * 1000) / rate, toBeat: (ms) => sync.beatAt((ms * rate) / 1000) });
    judge.played = 0;
  }
  function endPass(t) {
    if (!judge) return;
    const j = judge;
    judge = null;
    if (!j.played) return;
    j.expected = j.expected.filter((e) => e.hit || e.time < (t * 1000) / rate - 250);
    if (!j.expected.length) return;
    const r = j.result();
    draw(`<div class="result ${r.score >= E.PASS.rhythm ? 'pass' : ''}"><b>${r.score}<small>${T('점')}</small></b><p>${T('{0}개 중 {1}개를 영상에 맞춰 쳤습니다.{2}', r.total, r.hits, Math.abs(r.bias) >= 60 ? ` ${T('평균 {0}ms {1}. 계속 같은 쪽이면 아래 버튼으로 악보를 옮기세요.', Math.abs(r.bias), r.bias > 0 ? T('늦습니다') : T('빠릅니다'))}` : '')}</p></div>`);
  }
  const seek = (t) => player.seek(t);

  function tick() {
    if (!player) return;
    const now = performance.now();
    const jumped = clock.update(player.time(), playing, rate, now);
    const t = clock.read(now);
    if (loop?.b && playing && t >= loop.b) { endPass(loop.b); seek(loop.a); clock.update(loop.a, false, rate, now); startPass(loop.a); return; }
    if (jumped && playing && !tapping) { endPass(t); startPass(t); }
    if (!piece) return;
    if (tapping) return cursor(tapping.targets[tapping.anchors.length] ?? 0);
    if (!sync) return;
    const beat = sync.beatAt(t);
    cursor(beat);
    const cur = settings().hint === 'off' || !playing ? [] : piece.notes.filter((n) => n.start <= beat && beat < n.start + n.dur);
    const k = cur.map((n) => n.id).join();
    if (k !== shown) { shown = k; keys.hint(cur); }
    if (judge?.played) for (const n of judge.missedBy((t * 1000) / rate)) if (!missed.has(n.id)) { missed.add(n.id); paint(n.id, 'missed'); }
  }
  const timer = setInterval(tick, 16);

  const tapNow = (time) => {
    if (!playing) return toast(T('먼저 영상을 재생하세요.'));
    const t = clock.read(time);
    const last = tapping.anchors.at(-1);
    if (last && t - last.t < 0.25) return;
    tapping.anchors.push({ beat: tapping.targets[tapping.anchors.length], t: Math.round(t * 1000) / 1000 });
    if (tapping.anchors.length === tapping.targets.length) actions.endSync();
    else draw();
  };
  const saveSync = async () => {
    sync = makeSync(v.anchors, piece.bpm);
    try { await persist(item); } catch { toast(T('맞춘 내용을 저장하지 못했습니다.'), true); }
  };
  const nudge = async (d) => {
    v.anchors = v.anchors.map((a) => ({ ...a, t: Math.round((a.t + d) * 1000) / 1000 }));
    await saveSync();
    if (playing) startPass(clock.read(performance.now()));
  };
  let asking = false;
  const actions = {
    toggle: () => { if (!player) return; if (playing) player.pause(); else player.play(); },
    back5: () => player && seek(clock.read(performance.now()) - 5),
    setA: () => { loop = { a: clock.read(performance.now()), b: null }; draw(); },
    setB: () => {
      const b = clock.read(performance.now());
      if (!loop) loop = { a: 0, b: null };
      if (b - loop.a < 0.5) return toast(T('끝점은 시작점보다 뒤여야 합니다.'));
      loop.b = b;
      draw();
    },
    clear: () => { loop = null; if ($('#section')) $('#section').value = ''; draw(); },
    startSync: () => { tapping = { targets: syncTargets(piece), anchors: [] }; judge = null; loop = null; keys.hint(); if (player) { seek(v.start || 0); player.play(); } draw(); },
    tap: () => tapNow(performance.now()),
    endSync: async () => {
      const { anchors } = tapping;
      tapping = null;
      if (anchors.length) { v.anchors = anchors; await saveSync(); seek(sync.timeAt(0) - 1); toast(T('맞췄습니다. 어긋나면 0.1초씩 옮길 수 있습니다.')); }
      if (!dead) draw();
    },
    earlier: () => nudge(-0.1),
    later: () => nudge(0.1),
    remove: async (_, btn) => {
      if (!asking) { asking = true; btn.textContent = T('정말 삭제할까요?'); return; }
      try { await store.deleteSong(id); } catch { return toast(T('삭제하지 못했습니다.'), true); }
      clips = clips.filter((c) => c !== item);
      location.hash = '#/songs';
    },
  };
  $('#rate').onchange = (e) => { player?.rate(Number(e.target.value)); e.target.blur(); };
  if ($('#section')) $('#section').onchange = (e) => {
    const s = item.sections[e.target.value];
    e.target.blur();
    if (!s) return actions.clear();
    const from = piece.bars[s.range[0] - 1];
    const to = piece.bars[s.range[1] - 1];
    loop = { a: Math.max(0, sync.timeAt(from.start) - 0.4), b: sync.timeAt(to.start + to.len) + 0.1 };
    if (player) seek(loop.a);
    draw();
  };
  view = {
    actions,
    primary: () => (tapping ? tapNow(performance.now()) : actions.toggle()),
    destroy: () => { dead = true; clearInterval(timer); offResize(); player?.destroy(); },
    note: (d) => {
      if (tapping) return tapNow(d.time);
      if (!judge || !playing) return;
      judge.played++;
      const r = judge.noteOn(d.midi, (clock.read(d.time) * 1000) / rate - settings().latency);
      if (r.type === 'hit') paint(r.note.id, r.grade);
      else if (r.type === 'extra') keys.flash(d.midi, 'wrong');
    },
  };
  draw();
  createPlayer($('.screen', main), v, {
    ready: (p) => {
      if (dead) return p.destroy();
      player = p;
      $('#toggle').disabled = false;
    },
    state: (st) => {
      if (dead || !player) return;
      const was = playing;
      playing = st === 1;
      rate = player.getRate();
      $('#toggle').textContent = playing ? T('멈춤') : T('재생');
      const now = performance.now();
      if (playing && !was) { clock.update(player.time(), false, rate, now); if (!tapping && !judge) startPass(player.time()); }
      else if (!playing && was && (st === 2 || st === 0)) endPass(clock.read(now));
    },
    error: (text) => { if (!dead) $('.screen', main).innerHTML = `<div><p class="status">${text}</p><a href="${watchUrl(v, v.start)}" target="_blank" rel="noreferrer">${T('유튜브에서 보기')}</a></div>`; },
  }).catch((e) => { if (!dead) $('.screen', main).innerHTML = `<div><p class="status">${esc(e.message)}</p><a href="${watchUrl(v, v.start)}" target="_blank" rel="noreferrer">${T('유튜브에서 보기')}</a></div>`; });
}

// ================= 자유 연주 =================
const CHORDS = { '0,4,7': '', '0,3,7': 'm', '0,4,7,10': '7', '0,4,7,11': 'maj7', '0,3,7,10': 'm7', '0,3,6': 'dim', '0,5,7': 'sus4', '0,2,7': 'sus2' };
function chordName(midis) {
  const pcs = [...new Set(midis.map((m) => m % 12))];
  const bass = Math.min(...midis) % 12;
  for (const root of [bass, ...pcs.filter((p) => p !== bass)]) {
    const k = pcs.map((p) => (p - root + 12) % 12).sort((a, b) => a - b).join();
    if (k in CHORDS) return E.midiLabel(root + 60, 'en') + CHORDS[k];
  }
  return '';
}
function viewFree() {
  const [lo, hi] = KEY_RANGES[settings().keys];
  keys.range(Math.max(36, lo), Math.min(84, hi));
  keys.labels(true);
  const held = new Set();
  main.innerHTML = `<div class="page narrow drill"><h1>${T('자유 연주')}</h1><div class="prompt"><div class="big" id="now">♪</div></div><p class="status" id="chord">${T('건반을 누르면 음 이름이, 세 음 이상 함께 누르면 코드 이름이 나옵니다.')}</p></div>`;
  const draw = () => {
    const list = [...held].sort((a, b) => a - b);
    if (!list.length) return;
    $('#now').textContent = list.map((m) => E.midiLabel(m, settings().naming)).join(' ');
    $('#chord').textContent = list.length > 2 ? (chordName(list) ? T('코드: {0}', chordName(list)) : T('아는 이름이 없는 조합입니다.')) : '';
  };
  view = { note: (d) => { held.add(d.midi); draw(); }, noteOff: (d) => held.delete(d.midi) };
}

// ================= 주소 =================
function route() {
  view.destroy?.();
  view = {};
  keys.hint();
  const [, name = '', a, b] = location.hash.split('/').map(decodeURIComponent);
  renderBar();
  main.scrollTop = 0;
  if (name === 'lesson') viewLesson(a);
  else if (name === 'play') viewPlay(a, b);
  else if (name === 'drill' && a) viewDrill(a);
  else if (name === 'sight') viewSight();
  else if (name === 'setup') viewSetup(a);
  else if (name === 'songs' && a === 'new') viewImport();
  else if (name === 'songs') viewSongs();
  else if (name === 'song') viewSong(a);
  else if (name === 'video') viewVideo(a);
  else if (name === 'free') viewFree();
  else viewHome();
}

try {
  const { progress: p, songs: s, dir, broken, badSongs } = await store.load();
  dataDir = dir;
  progress = E.loadProgress(p);
  s.sort((x, y) => x.added - y.added);
  songs = s.filter((x) => x.notes);
  clips = s.filter((x) => !x.notes && x.video);
  canSave = true;
  const lost = [broken && T('연습 기록 파일이 깨져 새로 시작합니다. 원래 파일은 {0}(으)로 남겨 두었습니다.', broken), badSongs && T('읽지 못한 악보 파일이 {0}개 있습니다.', badSongs)].filter(Boolean);
  if (lost.length) toast(lost.join(' '), true);
} catch (e) {
  console.error(e);
  toast(T('저장된 진도를 불러오지 못했습니다. 지금은 진도가 저장되지 않으니 앱을 다시 실행해 주세요.'), true);
}
shelf = await fetch('library/index.json').then((r) => (r.ok ? r.json() : [])).catch(() => []);
rebuildLibrary();
await vst?.listen(onSynth);
applySettings();
addEventListener('hashchange', route);
route();
input.connect();
