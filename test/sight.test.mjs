import test from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../public/engine.js';
import * as S from '../public/sight.js';
import { LESSONS, PIECES } from '../public/curriculum.js';
import { renderScore } from '../public/staff.js';

// 결과를 되풀이할 수 있는 난수
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const each = (fn) => S.SIGHT_LEVELS.forEach((L, i) => {
  const rng = random(i + 1);
  for (let k = 0; k < 400; k++) fn(S.makeSight(i + 1, rng), L, i + 1);
});
const line = (p, hand) => p.notes.filter((n) => n.hand === hand);

test('만든 악보는 모두 네 마디이고 25건반 안에 들며 그려지고 100점이 가능하다', () => {
  each((p, L, level) => {
    assert.equal(p.measures, 4);
    assert.ok(p.notes.every((n) => n.midi >= 48 && n.midi <= 72), `${level}: ${p.sign}`);
    const j = new E.RhythmJudge(p, 0, 1000);
    for (const n of p.notes) j.noteOn(n.midi, n.start * 1000);
    assert.equal(j.result().score, 100);
  });
  for (let l = 1; l <= S.SIGHT_LEVELS.length; l++) assert.doesNotMatch(renderScore(S.makeSight(l), { width: 900 }).svg, /NaN|undefined/);
});

test('선율은 단계가 허락한 도약만 쓰고, 으뜸음으로 끝나며, 단조롭지 않다', () => {
  each((p, L, level) => {
    const m = L.hands === 'echo' ? p.notes.map((n) => ({ ...n, diatonic: n.hand === 'L' ? n.diatonic + 7 : n.diatonic })) : line(p, L.hands === 'L' ? 'L' : 'R');
    for (let i = 1; i < m.length; i++) assert.ok(Math.abs(m[i].diatonic - m[i - 1].diatonic) <= L.leap, `${level}: ${p.sign}`);
    assert.equal(m.at(-1).letter, p.key);
    assert.ok(new Set(m.map((n) => n.midi)).size >= 3);
    for (let i = 2; i < m.length; i++) assert.ok(!(m[i].midi === m[i - 1].midi && m[i].midi === m[i - 2].midi), '같은 음은 두 번까지');
  });
});

test('손: 단계마다 정한 손만 쓰고, 두 손의 음이 겹치지 않는다', () => {
  each((p, L) => {
    assert.deepEqual(p.hands, { R: ['R'], L: ['L'], echo: ['R', 'L'], both: ['R', 'L'] }[L.hands]);
    if (p.hands.length === 2) assert.ok(Math.max(...line(p, 'L').map((n) => n.midi)) <= Math.min(...line(p, 'R').map((n) => n.midi)));
    if (L.hands === 'echo') for (const b of [0, 1, 2, 3]) assert.equal(new Set(p.notes.filter((n) => n.measure === b).map((n) => n.hand)).size, 1);
    const marked = p.notes.filter((n) => n.finger !== null);
    assert.ok(marked.length <= p.hands.length);
    assert.ok(marked.every((n) => n.finger >= 1 && n.finger <= 5));
  });
});

// viewSight의 cursor가 줄을 0.7박 먼저 넘긴다
test('마디의 마지막 박 뒤에 시작하는 음이 없어, 줄을 먼저 넘겨도 안 친 음이 가려지지 않는다', () => each((p) => {
  for (const n of p.notes) assert.ok(n.start - p.bars[n.measure].start <= p.bars[n.measure].len - 1);
}));

test('최근에 나온 악보는 다시 나오지 않는다',() => {
  const rng = random(9);
  const recent = [];
  for (let i = 0; i < 200; i++) {
    const p = S.makeSight(1, rng, recent.slice(-30));
    assert.ok(!recent.slice(-30).includes(p.sign));
    recent.push(p.sign);
  }
});

test('단계는 음과 박자가 점점 많아진다', () => {
  const load = S.SIGHT_LEVELS.map((L, i) => {
    const rng = random(3);
    const list = Array.from({ length: 200 }, () => S.makeSight(i + 1, rng));
    return list.reduce((a, p) => a + E.difficultyValue(p), 0) / list.length;
  });
  assert.ok(load[1] >= load[0] * 0.8 && load[4] > load[1] && load[8] > load[4], load.map((v) => v.toFixed(2)).join());
});

test('단계 조절: 잘하면 오르고, 어려우면 내리고, 안 배운 단계는 열지 않는다', () => {
  const s = E.newProgress().sight;
  const play = (score, cap = 9) => S.recordSight(s, S.makeSight(s.level), score, cap, 'd1', 0);
  assert.equal(play(90), 'stay');
  assert.equal(play(90), 'up');
  assert.equal(s.level, 2);
  assert.equal(play(95, 2), 'stay');
  assert.equal(play(95, 2), 'locked');
  assert.equal(s.level, 2);
  assert.equal(play(65), 'stay');
  assert.equal(play(65), 'down');
  assert.equal(play(10), 'stay', '1단계 아래는 없다');
  assert.equal(s.level, 1);
  assert.equal(s.count, 7);
  S.recordSight(s, S.makeSight(1), 80, 9, 'd2', 0);
  assert.equal(s.count, 1, '날이 바뀌면 다시 센다');
});

// 실력이 고정된 가상 학습자는 자기에게 맞는 단계에 머물러야 한다
test('가상 학습자: 실력에 맞는 단계로 모인다', () => {
  for (const skill of [2, 5, 8]) {
    const rng = random(skill);
    const s = E.newProgress().sight;
    const seen = [];
    for (let i = 0; i < 300; i++) {
      const score = Math.max(0, Math.min(100, 88 - (s.level - skill) * 14 + (rng() - 0.5) * 16));
      S.recordSight(s, S.makeSight(s.level, rng), score, 9, 'd', i);
      if (i > 60) seen.push(s.level);
    }
    const mean = seen.reduce((a, b) => a + b, 0) / seen.length;
    assert.ok(Math.abs(mean - skill) <= 1, `실력 ${skill} → 평균 단계 ${mean.toFixed(1)}`);
  }
});

test('오늘의 연습: 읽기를 배운 뒤에 나오고, 정한 수를 채우면 끝난다', () => {
  const p = E.newProgress();
  const cap = () => S.sightCap((id) => E.lessonDone(p, LESSONS.find((l) => l.id === id), PIECES));
  const item = () => E.buildToday(p, LESSONS, PIECES, 0, [], { cap: cap(), daily: S.DAILY }).find((x) => x.kind === 'sight');
  assert.ok(S.SIGHT_LEVELS.every((l) => LESSONS.some((x) => x.id === l.need)));
  const order = S.SIGHT_LEVELS.map((l) => LESSONS.findIndex((x) => x.id === l.need));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), '단계 순서는 레슨 순서를 따른다');
  assert.equal(cap(), 0);
  assert.equal(item(), undefined);
  p.activities['treble:0'] = 1;
  for (const s of ['wait', 'r60', 'r80']) E.recordStep(p, 'ode', s, 90, true, 1);
  assert.equal(cap(), 1);
  assert.equal(item().done, false);
  for (let i = 0; i < S.DAILY; i++) S.recordSight(p.sight, S.makeSight(1), 80, 1, E.dayKey(0), 0);
  assert.equal(item().done, true);
  assert.equal(E.loadProgress({ v: 1 }).sight.level, 1, '예전 저장 데이터에도 기본값이 생긴다');
});

test('양손 곡은 maxHeight에 맞춰 줄여 그리고, 줄이지 않으면 비율 1', () => {
  const two = Object.values(PIECES).filter((p) => p.staves.length === 2);
  assert.ok(two.length);
  for (const p of two) {
    const full = renderScore(p, { width: 640, names: true });
    assert.equal(full.locate(0).top, full.locate(0).y);
    const r = renderScore(p, { width: 640, names: true, maxHeight: 159 });
    const ratio = +/ width="([\d.]+)"/.exec(r.svg)[1] / +/viewBox="0 0 ([\d.]+) /.exec(r.svg)[1];
    assert.ok(ratio < 1 && ratio >= 0.5, `${p.id} 비율 ${ratio}`);
    for (let b = 0; b < E.pieceBeats(p); b += 0.5) {
      const l = r.locate(b);
      assert.ok(l.height * ratio <= 159.1, `${p.id} ${b}박 높이 ${l.height * ratio}`);
      assert.ok(Math.abs(l.top - l.y * ratio) < 1e-9);
    }
  }
});
