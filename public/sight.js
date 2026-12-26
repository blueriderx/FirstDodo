// 처음 보는 악보 읽기: 단계에 맞는 짧은 악보를 그때그때 만들고, 결과에 따라 단계를 옮긴다.
// 단계는 레슨에서 배운 것만 쓴다. need: 이 단계에 필요한 것을 가르치는 레슨.
import { T } from './i18n.js';
import { makePiece } from './engine.js';

const Q = [['q', 'q', 'q', 'q'], ['h', 'q', 'q'], ['q', 'q', 'h'], ['h', 'h']];
const DOT = [['h.', 'q'], ['w']];
const REST = [['q', 'q', 'q', 'Rq'], ['h', 'q', 'Rq'], ['q', 'Rq', 'h']];
const EIGHTH = [['e', 'e', 'q', 'h'], ['q', 'e', 'e', 'q', 'q'], ['q', 'q', 'e', 'e', 'q'], ['q.', 'e', 'h']];

export const SIGHT_LEVELS = [
  { need: 'treble', title: T('오른손 다섯 음, 이웃한 음으로'), hands: 'R', rhythms: Q, leap: 1, bpm: 60 },
  { need: 'butterfly', title: T('오른손, 한 음 건너뛰기'), hands: 'R', rhythms: [...Q, ...DOT], leap: 2, bpm: 66 },
  { need: 'bass', title: T('왼손 다섯 음'), hands: 'L', rhythms: Q, leap: 2, bpm: 60 },
  { need: 'echo', title: T('두 손이 번갈아, 쉼표'), hands: 'echo', rhythms: [...Q, ...REST], leap: 2, bpm: 63 },
  { need: 'ode2', title: T('두 손 함께, 왼손은 길게'), hands: 'both', left: 'long', rhythms: [...Q, ...EIGHTH], leap: 2, bpm: 60 },
  { need: 'scale', title: T('오른손 여덟 음, 넓은 도약'), hands: 'R', wide: true, rhythms: [...Q, ...REST, ...EIGHTH], leap: 4, bpm: 69 },
  { need: 'black', title: T('조표와 검은 건반'), hands: 'both', left: 'long', keys: ['D', 'F'], rhythms: [...Q, ...EIGHTH], leap: 3, bpm: 60 },
  { need: 'chords', title: T('왼손 코드'), hands: 'both', left: 'chords', wide: true, rhythms: [...Q, ...DOT, ...EIGHTH], leap: 3, bpm: 60 },
  { need: 'canon', title: T('두 손이 모두 움직이기'), hands: 'both', left: 'moving', keys: ['C', 'D', 'F'], rhythms: [...Q, ...REST, ...EIGHTH], leap: 4, bpm: 66 },
];
const FIVE = { C: ['C4', 'D4', 'E4', 'F4', 'G4'], D: ['D4', 'E4', 'F#4', 'G4', 'A4'], F: ['F4', 'G4', 'A4', 'Bb4', 'C5'] };
const EIGHT = ['C4', 'D4', 'E4', 'F4', 'G4', 'A4', 'B4', 'C5'];
const lower = (p) => p.slice(0, -1) + (Number(p.at(-1)) - 1);
const CHORD = { I: 'C3+E3+G3', IV: 'C3+F3+A3', V: 'D3+G3+B3' };
const BARS = 4;
const pick = (list, rng) => list[Math.floor(rng() * list.length)];

// 음계 안을 걷는 선율. 마지막은 반드시 으뜸음이고, 거기까지 한 번에 닿을 수 있는 음만 고른다.
function walk(count, size, leap, rng) {
  const homes = size > 5 ? [0, 7] : [0];
  const home = pick(homes, rng);
  const out = [];
  let same = 0;
  for (let i = 0; i < count; i++) {
    const left = count - 1 - i;
    if (!left) { out.push(home); break; }
    const prev = out.at(-1);
    const options = [];
    for (let d = 0; d < size; d++) {
      if (Math.abs(d - home) > leap * left) continue;
      if (prev === undefined) { if ([0, 2, 4].includes(d % 7)) options.push([d, 1]); continue; } // 으뜸화음의 음에서 시작
      const move = Math.abs(d - prev);
      if (move > leap || (move === 0 && same >= 1)) continue;
      if (left === 1 && move === 0 && d === home) continue; // 끝 음까지 세 번 이어지지 않게
      options.push([d, move === 0 ? 0.6 : move === 1 ? 4 : move === 2 ? 2 : 0.8]);
    }
    let at = rng() * options.reduce((a, o) => a + o[1], 0);
    const d = (options.find((o) => (at -= o[1]) < 0) ?? options.at(-1))[0];
    same = d === prev ? same + 1 : 0;
    out.push(d);
  }
  return out;
}

const signature = (p) => p.notes.map((n) => `${n.midi}@${n.start}`).join();

/** level: 1부터. recent: 최근에 나온 악보의 sign 목록. 같은 악보는 다시 내지 않는다. */
export function makeSight(level, rng = Math.random, recent = []) {
  let piece;
  for (let tries = 0; tries < 50; tries++) {
    piece = compose(level, rng);
    const melody = piece.notes.filter((n) => n.hand === (piece.hands.includes('R') ? 'R' : 'L'));
    const varied = new Set(melody.map((n) => n.midi)).size >= 3 && new Set(piece.notes.map((n) => n.dur)).size >= 2;
    if (varied && !recent.includes(piece.sign)) break;
  }
  return piece;
}
function compose(level, rng) {
  const L = SIGHT_LEVELS[level - 1];
  const key = pick(L.keys ?? ['C'], rng);
  const scale = L.wide && key === 'C' ? EIGHT : FIVE[key];
  const bars = Array.from({ length: BARS - 1 }, () => pick(L.rhythms, rng));
  bars.push(pick([['h', 'h'], ['q', 'q', 'h'], ['w']], rng)); // 끝은 길게 맺는다
  const count = bars.flat().filter((d) => d[0] !== 'R').length;
  const degrees = walk(count, scale.length, L.leap, rng);
  let i = 0;
  const line = bars.map((bar) => bar.map((d) => (d[0] === 'R' ? { rest: d } : { deg: degrees[i++], dur: d })));
  const first = (bar) => (bar.find((x) => !x.rest)?.deg ?? 0) % 7;
  const text = (list, name) => list.map((x) => (x.rest ? x.rest : name(x.deg) + x.dur)).join(' ');
  const right = (deg) => scale[deg];
  const def = { id: 'sight', title: T('처음 보는 악보'), key, bpm: L.bpm };

  if (L.hands === 'R') def.R = line.map((b) => text(b, right)).join(' | ');
  else if (L.hands === 'L') def.L = line.map((b) => text(b, (d) => lower(right(d)))).join(' | ');
  else if (L.hands === 'echo') {
    const lead = rng() < 0.5 ? 0 : 1;
    def.R = line.map((b, m) => (m % 2 === lead ? text(b, right) : 'Rw')).join(' | ');
    def.L = line.map((b, m) => (m % 2 === lead ? 'Rw' : text(b, (d) => lower(right(d))))).join(' | ');
  } else {
    def.R = line.map((b) => text(b, right)).join(' | ');
    const base = FIVE[key].map(lower);
    def.L = line.map((b, m) => {
      // 마디 첫 음에 어울리는 화음: 도·미·솔 → I, 파·라 → IV, 레·시 → V
      const chord = m === BARS - 1 ? 'I' : { 1: 'V', 6: 'V', 3: 'IV', 5: 'IV' }[first(b)] ?? 'I';
      if (L.left === 'chords') return `${CHORD[chord]}w`;
      const root = { I: 0, IV: 3, V: 4 }[chord];
      if (L.left === 'long') return `${base[root]}w`;
      if (m === BARS - 1) return `${base[4]}h ${base[0]}h`;
      const other = { I: [2, 4], IV: [0, 2], V: [1, 2] }[chord];
      const [a, c] = rng() < 0.5 ? other : [...other].reverse();
      return rng() < 0.5 ? `${base[root]}h ${base[a]}h` : `${base[root]}q ${base[a]}q ${base[c]}h`;
    }).join(' | ');
  }
  const piece = makePiece(def);
  // 손가락 번호는 손을 어디에 놓을지 알려 주는 첫 음에만 적는다. 나머지는 스스로 읽는다.
  if (!(L.wide && scale === EIGHT)) {
    for (const hand of piece.hands) {
      const n = piece.notes.find((x) => x.hand === hand);
      const at = FIVE[key].map((p) => (hand === 'L' ? lower(p) : p)).findIndex((p) => p === n.letter + n.acc + Math.floor(n.diatonic / 7));
      for (const x of [n, ...piece.glyphs.filter((g) => g.noteId === n.id)]) x.finger = hand === 'R' ? at + 1 : 5 - at;
    }
  }
  return { ...piece, level, sign: signature(piece) };
}

// ---------- 단계 조절 ----------
export const DAILY = 3; // 하루 권장 악보 수
/** 레슨을 어디까지 마쳤는지로 정하는 상한. 0이면 아직 읽기를 배우기 전. */
export function sightCap(done) {
  const i = SIGHT_LEVELS.findIndex((l) => !done(l.need));
  return i < 0 ? SIGHT_LEVELS.length : i;
}
/** 한 악보의 결과를 반영하고 'up' | 'down' | 'locked'(다음 단계 레슨을 아직 안 배움) | 'stay' */
export function recordSight(s, piece, score, cap, today, now) {
  if (s.day !== today) Object.assign(s, { day: today, count: 0 });
  s.count++;
  s.recent = [...s.recent, piece.sign].slice(-30);
  s.log = [...s.log, { t: now, level: piece.level, score }].slice(-100);
  s.run = [...s.run, score].slice(-2);
  const [a, b] = s.run;
  if (s.run.length === 2 && a >= 85 && b >= 85) {
    if (s.level >= SIGHT_LEVELS.length) return 'stay';
    if (s.level >= cap) return 'locked';
    s.level++;
    s.run = [];
    return 'up';
  }
  if (s.level > 1 && (score < 50 || (s.run.length === 2 && a < 70 && b < 70))) {
    s.level--;
    s.run = [];
    return 'down';
  }
  return 'stay';
}
