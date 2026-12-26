// 화면·소리와 무관한 순수 로직: 악보 해석, 채점, 간격 반복, 오늘의 연습 구성.
// test/engine.test.mjs 가 이 파일을 Node에서 그대로 검사한다.

import { T, lang } from './i18n.js';
const SEMITONE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const LETTERS = 'CDEFGAB';
const DURATION = { w: 4, 'h.': 3, h: 2, 'q.': 1.5, q: 1, e: 0.5 };
const KO = { C: T('도'), D: T('레'), E: T('미'), F: T('파'), G: T('솔'), A: T('라'), B: T('시') };
const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const DAY = 86400000;

// ---------- 음 이름 ----------
export function parsePitch(text) {
  const m = /^([A-G])([#b]?)(\d)$/.exec(text);
  if (!m) throw new Error(`잘못된 음: ${text}`);
  const [, letter, acc, oct] = m;
  const midi = (Number(oct) + 1) * 12 + SEMITONE[letter] + (acc === '#' ? 1 : acc === 'b' ? -1 : 0);
  return { midi, letter, acc, diatonic: Number(oct) * 7 + LETTERS.indexOf(letter) };
}
export const pitchOfMidi = (midi) => parsePitch(SHARP_NAMES[midi % 12] + (Math.floor(midi / 12) - 1));
// 조표에 맞는 이름으로 적는다 (샵 계열은 ♯, 플랫 계열은 ♭)
export function spell(midi, fifths = 0) {
  const n = pitchOfMidi(midi);
  if (!n.acc || fifths >= 0) return n;
  const up = pitchOfMidi(midi + 1);
  return { midi, letter: up.letter, acc: 'b', diatonic: up.diatonic };
}
// 조표가 붙는 글자: { F: '#' } 꼴
export function keyAccidentals(fifths) {
  const order = fifths >= 0 ? 'FCGDAEB' : 'BEADGCF';
  return Object.fromEntries([...order].slice(0, Math.abs(fifths)).map((l) => [l, fifths > 0 ? '#' : 'b']));
}
export const isBlack = (midi) => SHARP_NAMES[midi % 12].length > 1;
export function label(note, naming = 'ko') {
  const acc = note.acc.replaceAll('#', '♯').replaceAll('b', '♭');
  return (naming === 'ko' ? KO[note.letter] : note.letter) + acc;
}
export const midiLabel = (midi, naming) => label(pitchOfMidi(midi), naming);

// ---------- 악보 ----------
// 표기: "E4q3 C3+E3+G3w531 Rh |" = 음(+음…) 길이(w h. h q. q e) 손가락번호. R은 쉼표.
function parsePart(text, hand, beats) {
  const notes = [];
  const rests = [];
  const bars = text.trim().split('|').map((b) => b.trim());
  bars.forEach((bar, measure) => {
    let at = 0;
    for (const token of bar.split(/\s+/)) {
      const m = /^(R|[A-G][#b]?\d(?:\+[A-G][#b]?\d)*)(w|h\.|h|q\.|q|e)([1-5]*)$/.exec(token);
      if (!m) throw new Error(`해석할 수 없는 음표: "${token}"`);
      const dur = DURATION[m[2]];
      const start = measure * beats + at;
      if (m[1] === 'R') rests.push({ start, dur, hand, measure });
      else {
        const pitches = m[1].split('+');
        if (m[3] && m[3].length !== pitches.length) throw new Error(`손가락 수가 다름: "${token}"`);
        pitches.forEach((p, i) =>
          notes.push({ ...parsePitch(p), start, dur, hand, measure, finger: m[3] ? Number(m[3][i]) : null }));
      }
      at += dur;
    }
    if (at !== beats) throw new Error(`${hand} ${measure + 1}번째 마디의 길이가 ${at}박 (${beats}박이어야 함)`);
  });
  return { notes, rests, measures: bars.length };
}

export function makePiece(def) {
  const beats = def.beats ?? 4;
  const parts = ['R', 'L'].filter((h) => def[h]).map((h) => parsePart(def[h], h, beats));
  if (parts.length === 2 && parts[0].measures !== parts[1].measures) {
    throw new Error(`${def.id}: 양손 마디 수가 다름 (${parts[0].measures} / ${parts[1].measures})`);
  }
  const hands = ['R', 'L'].filter((h) => def[h]);
  const notes = sortNotes(parts.flatMap((p) => p.notes)).map((n, id) => ({ ...n, id }));
  return {
    ...def,
    meter: [beats, 4],
    pulse: 1,
    fifths: { C: 0, G: 1, D: 2, F: -1 }[def.key ?? 'C'],
    hands,
    staves: hands,
    measures: parts[0].measures,
    bars: Array.from({ length: parts[0].measures }, (_, i) => ({ start: i * beats, len: beats })),
    firstMeasure: 0,
    notes,
    glyphs: notes.map((n) => ({ ...n, noteId: n.id })),
    rests: parts.flatMap((p) => p.rests),
  };
}
export const sortNotes = (list) => list.sort((a, b) => a.start - b.start || a.midi - b.midi);
export const pieceBeats = (piece) => piece.bars.at(-1).start + piece.bars.at(-1).len;
export function barAt(piece, beat) {
  let i = 0;
  while (i < piece.bars.length - 1 && beat >= piece.bars[i + 1].start - 1e-6) i++;
  return i;
}

// 길이(박) → 음표 모양. base: 4 온 2 이분 1 사분 .5 팔분 .25 …
export function shapeOf(dur) {
  let best = null;
  for (const tuplet of [1, 1.5]) for (const dots of [0, 1, 2]) for (const base of [8, 4, 2, 1, 0.5, 0.25, 0.125]) {
    const err = Math.abs((base * [1, 1.5, 1.75][dots]) / tuplet - dur);
    if (!best || err < best.err - 1e-3) best = { base, dots, tuplet: tuplet > 1, err };
  }
  return best;
}

export function selectHand(piece, hand) {
  if (!hand || piece.hands.length === 1) return piece;
  return {
    ...piece,
    hands: [hand],
    staves: [hand],
    notes: piece.notes.filter((n) => n.hand === hand),
    glyphs: piece.glyphs.filter((n) => n.hand === hand),
    rests: piece.rests.filter((n) => n.hand === hand),
  };
}

// from~to 마디(0부터, 끝 포함)만 잘라 처음부터 시작하는 짧은 곡으로 만든다.
export function slicePiece(piece, from, to) {
  const offset = piece.bars[from].start;
  const cut = (list) =>
    list.filter((n) => n.measure >= from && n.measure <= to)
      .map((n) => ({ ...n, start: round(n.start - offset), measure: n.measure - from }));
  const notes = cut(piece.notes);
  return {
    ...piece,
    notes, glyphs: cut(piece.glyphs), rests: cut(piece.rests),
    hands: piece.hands.filter((h) => notes.some((n) => n.hand === h)), // 이 구간에서 쉬는 손은 연습 단계에서 뺀다
    bars: piece.bars.slice(from, to + 1).map((b) => ({ start: round(b.start - offset), len: b.len })),
    measures: to - from + 1,
    firstMeasure: piece.firstMeasure + from,
  };
}
export const round = (x) => Math.round(x * 1e4) / 1e4;

// 긴 곡을 한 번에 배우지 않도록 네 마디씩 나눈다. 각 구간은 독립된 곡처럼 진도를 기록한다.
export function sectionsOf(piece, size = 4) {
  if (piece.measures <= size + 2) return [];
  const out = [];
  for (let from = 0; from < piece.measures; from += size) {
    let to = Math.min(from + size, piece.measures) - 1;
    if (piece.measures - 1 - to === 1) to++; // 끝에 한 마디만 남으면 합친다
    const s = slicePiece(piece, from, to);
    if (s.notes.length) out.push({ ...s, id: `${piece.id}.${from}`, songId: piece.id, title: piece.title, long: false, range: [from + 1, to + 1] });
    if (to === piece.measures - 1) break;
  }
  return out;
}

// 곡이 요구하는 기술 → 먼저 배워 두면 좋은 레슨 id
export function skillsNeeded(piece) {
  const need = [];
  const { notes } = piece;
  const groups = new Map();
  for (const n of notes) {
    const k = n.hand + n.start;
    groups.set(k, [...(groups.get(k) ?? []), n.midi]);
  }
  const span = (h) => {
    const m = notes.filter((n) => n.hand === h).map((n) => n.midi);
    return m.length ? Math.max(...m) - Math.min(...m) : 0;
  };
  need.push(piece.hands.includes('R') ? 'treble' : 'bass');
  if (piece.hands.length === 2) need.push('bass', 'echo');
  if (notes.some((n) => n.dur < 1)) need.push('ode2');
  if (span('R') > 7 || span('L') > 7) need.push('scale');
  if (notes.some((n) => isBlack(n.midi))) need.push('black');
  if ([...groups.values()].some((g) => g.length >= 3)) need.push('chords');
  return need;
}
// 초보자 기준 난이도 1(쉬움)~5: 초당 타건 수, 동시음, 도약, 검은 건반
export function difficultyValue(piece) {
  const seconds = (pieceBeats(piece) * 60) / piece.bpm;
  const onsets = new Set(piece.notes.map((n) => n.hand + n.start)).size;
  const chords = piece.notes.length / onsets - 1;
  const black = piece.notes.filter((n) => isBlack(n.midi)).length / piece.notes.length;
  let leap = 0;
  for (const h of piece.hands) {
    const m = piece.notes.filter((n) => n.hand === h);
    for (let i = 1; i < m.length; i++) if (m[i].start !== m[i - 1].start && Math.abs(m[i].midi - m[i - 1].midi) > 7) leap++;
  }
  return onsets / seconds + chords * 0.8 + black + (leap / onsets) * 3 + (piece.hands.length - 1) * 0.5;
}
// 경계는 레슨 곡과 실제 악보 46곡의 값으로 정했다: 동요 < 양손 동요 < 바흐 미뉴에트 < 부르크뮐러 앞부분 < 빠른 연습곡
const LEVEL_FROM = [1.7, 3.2, 5.9, 8.1];
export const difficulty = (piece) => 1 + LEVEL_FROM.filter((v) => difficultyValue(piece) >= v).length;

// ---------- 연습 단계: 도움을 조금씩 걷어낸다 ----------
export function stepsFor(piece) {
  const listen = { id: 'listen', mode: 'listen', title: T('듣기'), names: true };
  if (piece.tap) return [listen, { id: 'r100', mode: 'rhythm', title: T('박자 치기'), tempo: 1, required: true }];
  const wait = piece.hands.length === 2 && !piece.long // 긴 곡의 '전체'는 구간에서 이미 손을 나눠 익혔다
    ? [
        { id: 'waitR', mode: 'wait', title: T('오른손'), hand: 'R', names: true, required: true },
        { id: 'waitL', mode: 'wait', title: T('왼손'), hand: 'L', names: true, required: true },
        { id: 'wait', mode: 'wait', title: T('양손 천천히'), names: true, required: true },
      ]
    : [{ id: 'wait', mode: 'wait', title: T('천천히'), names: true, required: true }];
  return [
    listen,
    ...wait,
    // 박자 레슨보다 앞의 곡은 박자 단계를 나중에 해도 된다
    { id: 'r60', mode: 'rhythm', title: T('박자 60%'), tempo: 0.6, names: true, required: piece.before !== 'beat' },
    { id: 'r80', mode: 'rhythm', title: T('박자 80%'), tempo: 0.8, names: false, required: piece.before !== 'beat' },
    { id: 'r100', mode: 'rhythm', title: T('완성 100%'), tempo: 1, names: false },
  ];
}
export const PASS = { wait: 85, rhythm: 80, drill: 80 };

// 손 자리가 바뀌는 묶음의 음 id. 자리 = 온음계 위치 − 손가락(왼손은 +), 임시표는 보지 않는다.
export function movedFingers(piece) {
  const keep = new Set();
  for (const hand of piece.hands) {
    const groups = new Map();
    for (const n of piece.notes) if (n.hand === hand && n.finger && !n.tied) groups.set(n.start, [...(groups.get(n.start) ?? []), n]);
    let last = null;
    for (const g of groups.values()) {
      const at = [...new Set(g.map((n) => n.diatonic + (hand === 'L' ? n.finger : -n.finger)))].sort((a, b) => a - b).join();
      if (at !== last) for (const n of g) keep.add(n.id);
      last = at;
    }
  }
  return keep;
}

// ---------- 채점: 기다려주는 모드 ----------
export class WaitJudge {
  constructor(piece) {
    this.steps = [];
    for (const n of piece.notes) {
      const last = this.steps.at(-1);
      if (last && last.start === n.start) last.notes.push(n);
      else this.steps.push({ start: n.start, measure: n.measure, notes: [n], errors: 0 });
    }
    this.index = 0;
    this.down = new Set();
  }
  get current() { return this.steps[this.index] ?? null; }
  get finished() { return this.index >= this.steps.length; }

  // 화음은 구성음을 모두 '함께 누르고 있어야' 통과한다.
  noteOn(midi) {
    const step = this.current;
    if (!step) return { type: 'ignored' };
    if (!step.notes.some((n) => n.midi === midi)) {
      step.errors++;
      return { type: 'wrong', step };
    }
    this.down.add(midi);
    if (!step.notes.every((n) => this.down.has(n.midi))) return { type: 'partial', step };
    this.index++;
    this.down.clear();
    return { type: 'correct', step, finished: this.finished };
  }
  noteOff(midi) { this.down.delete(midi); }

  result() {
    const errors = {};
    for (const s of this.steps) if (s.errors) errors[s.measure] = (errors[s.measure] ?? 0) + 1;
    const clean = this.steps.filter((s) => !s.errors).length;
    return { mode: 'wait', score: Math.round((100 * clean) / this.steps.length), total: this.steps.length, clean, errors };
  }
}

// ---------- 채점: 박자 모드 ----------
export class RhythmJudge {
  // startMs: 첫 박이 '들리는' 시각, msPerBeat: 한 박 길이. 빠르기가 일정하지 않으면(영상) clock으로 변환을 넘긴다.
  constructor(piece, startMs, msPerBeat, clock) {
    this.piece = piece;
    this.clock = clock ?? { toTime: (b) => startMs + b * msPerBeat, toBeat: (t) => (t - startMs) / msPerBeat };
    this.expected = piece.notes.map((note) => ({ note, time: this.clock.toTime(note.start), hit: null }));
    this.extras = [];
    this.held = new Map(); // 누르고 있는 건반 → 판정된 음
    // 같은 음이 연달아 나올 때 판정 구간이 겹치지 않도록 이웃 간격의 절반 아래로 제한
    const last = new Map();
    for (const e of this.expected) {
      e.window = 250;
      const k = piece.tap ? 0 : e.note.midi;
      const prev = last.get(k);
      if (prev) {
        const w = (e.time - prev.time) * 0.48;
        prev.window = Math.min(prev.window, w);
        e.window = Math.min(e.window, w);
      }
      last.set(k, e);
    }
  }
  noteOn(midi, timeMs) {
    let best = null;
    for (const e of this.expected) {
      if (e.hit || (!this.piece.tap && e.note.midi !== midi)) continue;
      const d = Math.abs(timeMs - e.time);
      if (d <= e.window && (!best || d < Math.abs(timeMs - best.time))) best = e;
    }
    if (!best) {
      const beat = this.clock.toBeat(timeMs);
      if (beat < -0.5) return { type: 'early' }; // 예비박 중에 만져본 음은 벌점 없음
      const measure = barAt(this.piece, beat);
      this.extras.push({ midi, measure });
      return { type: 'extra' };
    }
    const delta = timeMs - best.time;
    const abs = Math.abs(delta);
    this.held.set(midi, { hit: best, at: timeMs });
    best.hit = { delta, grade: abs <= 70 ? 'perfect' : abs <= 140 ? 'good' : 'loose' };
    return { type: 'hit', note: best.note, ...best.hit };
  }
  // 한 박 이상인 음을 절반도 누르지 않고 떼면 기록한다. 점수에는 넣지 않고 알려만 준다.
  noteOff(midi, timeMs) {
    const h = this.held.get(midi);
    if (!h) return;
    this.held.delete(midi);
    const { note } = h.hit;
    const full = this.clock.toTime(note.start + note.dur) - this.clock.toTime(note.start);
    h.hit.short = note.dur >= 1 && timeMs - h.at < full * 0.5;
  }
  missedBy(timeMs) {
    return this.expected.filter((e) => !e.hit && timeMs > e.time + e.window).map((e) => e.note);
  }
  result() {
    const credit = { perfect: 1, good: 0.85, loose: 0.5 };
    const errors = {};
    const add = (m, v) => { errors[m] = (errors[m] ?? 0) + v; };
    let sum = 0;
    const deltas = [];
    for (const e of this.expected) {
      if (!e.hit) { add(e.note.measure, 1); continue; }
      sum += credit[e.hit.grade];
      deltas.push(e.hit.delta);
      if (e.hit.grade === 'loose') add(e.note.measure, 0.5);
    }
    for (const x of this.extras) add(x.measure, 0.5);
    const total = this.expected.length;
    // 틀린 음 하나는 놓침과 여분으로 함께 잡히므로, 놓친 수를 넘는 여분만 깎는다
    const score = Math.max(0, Math.round((100 * (sum - Math.max(0, this.extras.length - (total - deltas.length)) * 0.5)) / total));
    return {
      mode: 'rhythm', score, total, errors,
      hits: deltas.length, missed: total - deltas.length, extras: this.extras.length,
      short: this.expected.filter((e) => e.short).length,
      bias: deltas.length ? Math.round(median(deltas)) : 0,
    };
  }
}

export function median(list) {
  const s = [...list].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// 오류가 가장 몰린 연속 두 마디. 곡이 짧거나 오류가 없으면 null.
export function weakSpot(result, measures) {
  if (measures <= 2) return null;
  let best = null;
  for (let m = 0; m < measures - 1; m++) {
    const v = (result.errors[m] ?? 0) + (result.errors[m + 1] ?? 0);
    if (v > 0 && (!best || v > best.v)) best = { from: m, to: m + 1, v };
  }
  return best && { from: best.from, to: best.to };
}

// 손목·화음 입력 지연 보정용: 두드린 시각과 가장 가까운 박의 차이의 중앙값
export function measureLatency(taps, startMs, msPerBeat) {
  if (taps.length < 5) return null;
  const d = taps.map((t) => {
    const x = (t - startMs) / msPerBeat;
    return (x - Math.round(x)) * msPerBeat;
  });
  const mid = median(d);
  const spread = median(d.map((v) => Math.abs(v - mid)));
  return { offset: Math.round(mid), spread: Math.round(spread), reliable: spread <= 45 };
}

// ---------- 간격 반복(SRS) ----------
const INTERVAL_DAYS = [0, 1, 2, 4, 8, 16, 32];
export const FAST_MS = 4000;
export function gradeCard(card, correct, ms, now) {
  const c = card ?? { box: 0, due: 0 };
  if (!correct) return { box: Math.max(0, c.box - 2), due: now };
  // 느리게 맞힌 음은 아직 자동화되지 않은 것이므로 승급하지 않는다. 같은 날 반복 승급도 막는다.
  if (ms > FAST_MS || now < c.due) return { ...c };
  const box = Math.min(c.box + 1, INTERVAL_DAYS.length - 1);
  return { box, due: now + INTERVAL_DAYS[box] * DAY };
}
export function pickCard(keys, srs, now, lastKey, rng = Math.random) {
  const pool = keys.length > 1 ? keys.filter((k) => k !== lastKey) : keys;
  const rank = (k) => {
    const c = srs[k] ?? { box: 0, due: 0 };
    return (c.due <= now ? 0 : 10) + c.box;
  };
  const sorted = pool.map((k) => [rank(k), rng(), k]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return sorted[Math.floor(rng() * Math.min(4, sorted.length))][2];
}

// ---------- 진도 ----------
export const dayKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
export function newProgress() {
  return {
    v: 1, pieces: {}, activities: {}, srs: {}, log: {}, drillDay: null, todayDone: { day: null },
    sight: { level: 1, run: [], day: null, count: 0, recent: [], log: [] },
    settings: { octave: 0, latency: 0, sound: true, volume: 0.8, keys: 61, naming: lang === 'en' ? 'en' : 'ko', hint: 'auto', vst: null, vstOutput: '' },
  };
}
export function loadProgress(raw) {
  const base = newProgress();
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return base;
  return { ...base, ...raw, settings: { ...base.settings, ...raw.settings }, sight: { ...base.sight, ...raw.sight } };
}
export function recordStep(progress, pieceId, stepId, score, passed, now) {
  const p = (progress.pieces[pieceId] ??= { done: {}, best: {}, last: 0 });
  p.best[stepId] = Math.max(p.best[stepId] ?? 0, score);
  if (passed) p.done[stepId] ??= now;
  p.last = now;
}
export const stepDone = (progress, pieceId, stepId) => Boolean(progress.pieces[pieceId]?.done[stepId]);
export function nextStep(progress, piece) {
  const steps = stepsFor(piece);
  return steps.find((s) => !stepDone(progress, piece.id, s.id)) ?? steps.at(-1);
}
const learned = (progress, p) => stepsFor(p).filter((s) => s.required).every((s) => stepDone(progress, p.id, s.id));
export function activityDone(progress, lesson, index, pieces) {
  const a = lesson.activities[index];
  if (a.type === 'piece') return learned(progress, pieces[a.id]);
  return Boolean(progress.activities[`${lesson.id}:${index}`]);
}
export const lessonDone = (progress, lesson, pieces) =>
  lesson.activities.every((_, i) => activityDone(progress, lesson, i, pieces));

// 오늘의 연습 = 복습 카드 → 새 레슨 → 예전 곡. 섞고(인터리빙) 띄우는(간격) 구성.
export function buildToday(progress, lessons, pieces, now, songs = [], sight = null) {
  const today = dayKey(now);
  const plan = [];
  const due = Object.keys(progress.srs).filter((k) => k.startsWith('read:') && progress.srs[k].due <= now);
  const drilled = progress.drillDay === today;
  if (due.length || drilled) plan.push({ kind: 'warmup', count: due.length, done: drilled });
  const t = progress.todayDone?.day === today ? progress.todayDone : {};
  const doneLesson = t.lesson && lessons.find((l) => l.id === t.lesson);
  const lesson = doneLesson || lessons.find((l) => !lessonDone(progress, l, pieces));
  if (lesson) plan.push({ kind: 'lesson', lesson, done: Boolean(doneLesson) });
  const current = new Set((lesson?.activities ?? []).filter((a) => a.type === 'piece').map((a) => a.id));
  const doneSong = t.song && songs.flatMap((s) => [...s.sections, s]).find((p) => p.id === t.song);
  const song = doneSong ? null : songs
    .map((s) => ({ s, next: nextInSong(progress, s), last: Math.max(s.added ?? 0, ...s.sections.map((x) => progress.pieces[x.id]?.last ?? 0)) }))
    .filter((x) => x.next).sort((a, b) => b.last - a.last)[0];
  if (doneSong || song) {
    plan.push({ kind: 'song', piece: doneSong || song.next, done: Boolean(doneSong) });
    current.add((doneSong || song.next).id);
  }
  // 처음 보는 악보는 음표 읽기를 배운 뒤부터. sight: { cap, daily }
  if (sight?.cap) {
    const count = progress.sight.day === today ? progress.sight.count : 0;
    plan.push({ kind: 'sight', count, total: sight.daily, done: count >= sight.daily });
  }
  const old = Object.entries(progress.pieces)
    .filter(([id, p]) => pieces[id] && !pieces[id].tap && !current.has(id)
      && (pieces[id].before === 'beat' ? p.done.wait && progress.pieces.tap1?.done.r100 : p.done.r80))
    .map(([id, p]) => ({ piece: pieces[id], last: p.last, mastered: Boolean(p.done.r100) }))
    .sort((a, b) => a.last - b.last);
  const waiting = old.filter((o) => dayKey(o.last) !== today);
  // 완성하지 못한 곡을 먼저, 그다음 가장 오래 안 친 곡
  const review = waiting.find((o) => !o.mastered) ?? waiting[0];
  if (t.review && pieces[t.review]) plan.push({ kind: 'review', piece: pieces[t.review], last: progress.pieces[t.review].last, done: true });
  else if (review) plan.push({ kind: 'review', piece: review.piece, last: review.last, done: false });
  return plan;
}
// 기록하기 전의 오늘 계획(plan)에서 이번 기록으로 처음 끝난 칸을 오늘 날짜와 함께 남긴다.
// played: 방금 친 곡 { id, rhythm: 박자 단계를 통과했는지 }
export function markToday(progress, plan, pieces, now, played = null) {
  const day = dayKey(now);
  if (progress.todayDone?.day !== day) progress.todayDone = { day };
  const t = progress.todayDone;
  for (const x of plan) {
    if (x.done) continue;
    if (x.kind === 'lesson' && lessonDone(progress, x.lesson, pieces)) t.lesson = x.lesson.id;
    if (x.kind === 'song' && learned(progress, x.piece)) t.song = x.piece.id;
    if (x.kind === 'review' && played?.rhythm && played.id === x.piece.id) t.review = x.piece.id;
  }
}

// 가져온 곡에서 다음에 할 구간. 구간을 모두 마치면 전체를 잇는다.
export function nextInSong(progress, song) {
  return [...song.sections, song].find((p) => !learned(progress, p)) ?? null;
}

// 실제로 건반을 치고 있던 시간만 센다 (10초 넘게 쉬면 제외)
export function addPracticeTime(progress, prevMs, nowMs) {
  const gap = nowMs - prevMs;
  if (gap <= 0 || gap > 10000) return;
  const k = dayKey(nowMs);
  progress.log[k] = (progress.log[k] ?? 0) + gap / 1000;
}
