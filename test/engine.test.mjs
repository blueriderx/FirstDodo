import test from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../public/engine.js';
import { PIECES, UNITS, LESSONS } from '../public/curriculum.js';

const DAY = 86400000;
const NOW = new Date(2026, 0, 10, 12).getTime();
const piece = (R, extra = {}) => E.makePiece({ id: 't', title: 't', bpm: 60, R, ...extra });

test('음 이름과 MIDI 번호', () => {
  assert.equal(E.parsePitch('C4').midi, 60);
  assert.equal(E.parsePitch('F#4').midi, 66);
  assert.equal(E.parsePitch('Bb3').midi, 58);
  assert.equal(E.midiLabel(66, 'ko'), '파♯');
});

test('마디 길이가 틀린 악보는 거부한다', () => {
  assert.throws(() => piece('C4q C4q C4q'), /3박/);
  assert.throws(() => piece('C4x'), /해석/);
  assert.throws(() => piece('C4w', { L: 'C3w | C3w' }), /마디 수/);
});

test('모든 곡: 25건반 범위, 손가락 번호, 양손 충돌 없음', () => {
  for (const p of Object.values(PIECES)) {
    for (const n of p.notes) {
      assert.ok(n.midi >= 48 && n.midi <= 72, `${p.id} ${n.midi}`);
      if (!p.tap) assert.ok(n.finger, `${p.id} ${n.measure + 1}마디 손가락 번호 없음`);
    }
    for (const a of p.notes) for (const b of p.notes) {
      if (a === b || a.midi !== b.midi) continue;
      assert.ok(a.start + a.dur <= b.start || b.start + b.dur <= a.start, `${p.id}: ${a.measure + 1}마디 같은 건반 겹침`);
    }
  }
});

test('모든 곡: 손가락 순서가 손 모양과 맞는다', () => {
  // 화음 안에서 오른손은 높은 음일수록 번호가 크고, 왼손은 반대. 같은 음을 연타할 때는 같은 손가락.
  for (const p of Object.values(PIECES)) for (const hand of p.hands) {
    const notes = p.notes.filter((n) => n.hand === hand && n.finger);
    for (let i = 1; i < notes.length; i++) {
      const [a, b] = [notes[i - 1], notes[i]];
      if (a.start === b.start) assert.ok(hand === 'R' ? b.finger > a.finger : b.finger < a.finger, `${p.id} ${a.measure + 1}마디 화음`);
      else if (a.midi !== b.midi) assert.ok(a.finger !== b.finger || a.start + a.dur <= b.start, `${p.id} ${a.measure + 1}마디`);
    }
  }
});

test('커리큘럼: id가 고유하고 모든 곡이 쓰인다', () => {
  assert.equal(new Set(LESSONS.map((l) => l.id)).size, LESSONS.length);
  const used = LESSONS.flatMap((l) => l.activities).filter((a) => a.type === 'piece').map((a) => a.id);
  assert.deepEqual([...used].sort(), Object.keys(PIECES).sort());
  assert.ok(UNITS.every((u) => u.lessons.length));
});

test('기다리기 채점: 모든 곡을 완벽히 치면 100점', () => {
  for (const p of Object.values(PIECES)) {
    const j = new E.WaitJudge(p);
    while (!j.finished) for (const n of [...j.current.notes]) j.noteOn(n.midi);
    assert.equal(j.result().score, 100, p.id);
  }
});

test('기다리기 채점: 틀리면 멈추고 같은 자리는 한 번만 감점', () => {
  const j = new E.WaitJudge(piece('C4q D4q E4q F4q'));
  assert.equal(j.noteOn(61).type, 'wrong');
  assert.equal(j.noteOn(61).type, 'wrong');
  assert.equal(j.index, 0);
  for (const m of [60, 62, 64, 65]) assert.equal(j.noteOn(m).type, 'correct');
  assert.equal(j.result().score, 75);
});

test('기다리기 채점: 화음은 함께 눌러야 한다', () => {
  const j = new E.WaitJudge(piece('C4+E4+G4w'));
  j.noteOn(60); j.noteOff(60); j.noteOn(64);
  assert.equal(j.noteOn(67).type, 'partial');
  assert.equal(j.noteOn(60).type, 'correct');
});

test('박자 채점: 모든 곡이 정확히 치면 100점, 균일하게 30ms 늦어도 100점', () => {
  for (const p of Object.values(PIECES)) for (const late of [0, 30]) {
    const j = new E.RhythmJudge(p, 1000, 60000 / p.bpm);
    for (const n of p.notes) j.noteOn(n.midi, 1000 + (n.start * 60000) / p.bpm + late);
    const r = j.result();
    assert.equal(r.score, 100, p.id);
    assert.equal(r.bias, late);
  }
});

test('박자 채점: 무작위 난타와 무연주는 통과할 수 없다', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (const p of Object.values(PIECES)) {
    assert.equal(new E.RhythmJudge(p, 0, 60000 / p.bpm).result().score, 0);
    const j = new E.RhythmJudge(p, 0, 60000 / p.bpm);
    const len = (p.measures * p.beats * 60000) / p.bpm;
    for (let t = 0; t < len; t += 80) j.noteOn(48 + Math.floor(rnd() * 25), t);
    assert.ok(j.result().score < E.PASS.rhythm, p.id);
  }
});

test('박자 채점: 빠뜨림·늦음·군더더기', () => {
  const p = piece('C4q D4q E4q F4q');
  const j = new E.RhythmJudge(p, 0, 1000);
  assert.equal(j.noteOn(60, -3000).type, 'early');
  assert.equal(j.noteOn(60, 0).grade, 'perfect');
  assert.equal(j.noteOn(62, 1120).grade, 'good');
  assert.equal(j.noteOn(64, 2200).grade, 'loose');
  assert.equal(j.noteOn(70, 2300).type, 'extra');
  const r = j.result();
  assert.equal(r.missed, 1);
  assert.equal(r.score, Math.round((100 * (1 + 0.85 + 0.5)) / 4), '놓친 파 자리에 누른 다른 음은 한 번만 깎는다');
});

test('박자 채점: 빠른 연타에서 판정이 옆 음을 훔치지 않는다', () => {
  const p = piece('G4e G4e G4e G4e G4e G4e G4e G4e', { tap: true });
  const j = new E.RhythmJudge(p, 0, 600);
  for (let i = 1; i < 8; i++) j.noteOn(60, i * 300); // 첫 음만 빠뜨림
  assert.equal(j.result().missed, 1);
  assert.equal(j.result().extras, 0);
});

test('음 길이: 긴 음을 일찍 떼면 알려 주되 점수는 깎지 않는다', () => {
  const p = piece('C4q D4q E4h');
  const j = new E.RhythmJudge(p, 0, 1000);
  j.noteOn(60, 0); j.noteOff(60, 900);
  j.noteOn(62, 1000); j.noteOff(62, 1200); // 짧음
  j.noteOn(64, 2000); j.noteOff(64, 2700); // 두 박인데 0.7박
  assert.equal(j.result().short, 2);
  assert.equal(j.result().score, 100);
});

test('약한 마디 찾기와 자르기', () => {
  const p = PIECES.butterfly2;
  const spot = E.weakSpot({ errors: { 4: 1, 5: 2, 9: 1 } }, p.measures);
  assert.deepEqual(spot, { from: 4, to: 5 });
  assert.equal(E.weakSpot({ errors: {} }, 8), null);
  const s = E.slicePiece(p, 4, 5);
  assert.equal(s.measures, 2);
  assert.equal(s.firstMeasure, 4);
  assert.equal(s.notes[0].start, 0);
  assert.ok(s.notes.every((n) => n.start < 8));
});

test('지연 보정: 일정한 지연을 찾아내고 들쭉날쭉하면 거부', () => {
  const taps = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => 500 + i * 600 + 85);
  assert.equal(E.measureLatency(taps, 500, 600).offset, 85);
  assert.equal(E.measureLatency([1, 2], 0, 600), null);
  assert.equal(E.measureLatency([0, 750, 1050, 1950, 2200, 3150], 0, 600).reliable, false);
});

test('간격 반복: 빠른 정답만 승급하고 하루에 한 번만', () => {
  const a = E.gradeCard(undefined, true, 1500, NOW);
  assert.equal(a.box, 1);
  assert.equal(a.due, NOW + DAY);
  assert.equal(E.gradeCard(a, true, 1500, NOW + 1000).box, 1);
  assert.equal(E.gradeCard(a, true, 9000, NOW + 2 * DAY).box, 1);
  assert.equal(E.gradeCard(a, true, 1500, NOW + 2 * DAY).box, 2);
  assert.deepEqual(E.gradeCard({ box: 4, due: 0 }, false, 0, NOW), { box: 2, due: NOW });
});

test('카드 고르기: 직전 카드를 피하고 약한 카드를 우선', () => {
  const srs = { a: { box: 0, due: 0 }, b: { box: 5, due: NOW + 9 * DAY }, c: { box: 0, due: 0 } };
  for (let i = 0; i < 50; i++) assert.notEqual(E.pickCard(['a', 'b', 'c'], srs, NOW, 'a'), 'a');
  assert.equal(E.pickCard(['a'], srs, NOW, 'a'), 'a');
});

test('진도: 단계 순서, 레슨 완료, 오늘의 연습', () => {
  const prog = E.newProgress();
  let plan = E.buildToday(prog, LESSONS, PIECES, NOW);
  assert.deepEqual(plan.map((x) => x.kind), ['lesson']);
  assert.equal(plan[0].lesson.id, 'map');

  for (let i = 0; i < 3; i++) prog.activities[`map:${i}`] = NOW;
  assert.ok(E.lessonDone(prog, LESSONS[0], PIECES));
  assert.equal(E.nextStep(prog, PIECES.five).id, 'listen');
  E.recordStep(prog, 'five', 'listen', 100, true, NOW - 3 * DAY);
  E.recordStep(prog, 'five', 'wait', 60, false, NOW - 3 * DAY);
  assert.equal(E.nextStep(prog, PIECES.five).id, 'wait');
  for (const s of ['wait', 'r60', 'r80']) E.recordStep(prog, 'five', s, 90, true, NOW - 3 * DAY);
  assert.ok(E.lessonDone(prog, LESSONS[1], PIECES), '100% 단계는 복습으로 남기고 다음 레슨으로');

  E.recordStep(prog, 'tap1', 'r100', 90, true, NOW - 3 * DAY); // 박자 레슨 전 곡은 박자를 배운 뒤에 다시 치기로 나온다
  prog.srs['read:R:60'] = { box: 1, due: NOW - 1 };
  plan = E.buildToday(prog, LESSONS, PIECES, NOW);
  assert.deepEqual(plan.map((x) => x.kind), ['warmup', 'lesson', 'review']);
  assert.equal(plan[2].piece.id, 'five');
  E.recordStep(prog, 'five', 'r100', 90, true, NOW);
  assert.ok(!E.buildToday(prog, LESSONS, PIECES, NOW).some((x) => x.kind === 'review'), '오늘 친 곡은 다시 권하지 않음');
});

test('연습 시간은 실제로 친 구간만 센다', () => {
  const p = E.newProgress();
  E.addPracticeTime(p, NOW, NOW + 4000);
  E.addPracticeTime(p, NOW + 4000, NOW + 600000);
  assert.equal(p.log[E.dayKey(NOW)], 4);
});

test('손상되거나 오래된 저장 데이터는 기본값으로 복구', () => {
  assert.deepEqual(E.loadProgress(null), E.newProgress());
  assert.deepEqual(E.loadProgress('x'), E.newProgress());
  assert.equal(E.loadProgress({ v: 1, settings: { octave: 1 } }).settings.sound, true);
});

test('손가락 번호: 손 자리가 바뀌는 곳에만 남긴다', () => {
  const kept = (id) => PIECES[id].notes.filter((n) => E.movedFingers(PIECES[id]).has(n.id));
  assert.equal(kept('butterfly').length, 1);
  assert.equal(kept('echo').length, 2);
  assert.deepEqual(kept('scaleR').map((n) => `${n.letter}${n.finger}`), ['C1', 'F1', 'E3'], '시작, 엄지 넘기기, 돌아오기');
});

test('첫 두 곡은 천천히까지만 필수, 박자를 배운 뒤 다시 치기에 나온다', () => {
  const need = (id) => E.stepsFor(PIECES[id]).filter((s) => s.required).map((s) => s.id);
  assert.deepEqual(need('five'), ['wait']);
  assert.deepEqual(need('buns'), ['wait']);
  assert.deepEqual(need('plane'), ['wait', 'r60', 'r80']);
  const prog = E.newProgress();
  for (const s of ['listen', 'wait']) E.recordStep(prog, 'five', s, 90, true, NOW - 3 * DAY);
  const reviews = () => E.buildToday(prog, LESSONS, PIECES, NOW).filter((x) => x.kind === 'review').map((x) => x.piece.id);
  assert.deepEqual(reviews(), []);
  E.recordStep(prog, 'tap1', 'r100', 90, true, NOW - 2 * DAY);
  assert.deepEqual(reviews(), ['five']);
  const old = E.newProgress();
  for (const s of ['wait', 'r60', 'r80']) E.recordStep(old, 'plane', s, 90, true, NOW);
  for (const s of ['wait', 'r60', 'r80']) E.recordStep(old, 'five', s, 90, true, NOW);
  assert.ok(E.activityDone(old, LESSONS.find((l) => l.id === 'fingers'), 0, PIECES), '이미 r80까지 마친 기록은 그대로 완료');
  assert.ok(E.activityDone(old, LESSONS.find((l) => l.id === 'plane'), 0, PIECES));
});

test('박자 채점: 틀린 음은 한 번만, 덤으로 누른 음은 0.5음씩, 마구 누르면 낙제', () => {
  const p = piece('C4q D4q E4q F4q');
  const play = (fn) => { const j = new E.RhythmJudge(p, 0, 1000); fn(j); return j.result().score; };
  assert.equal(play((j) => { j.noteOn(60, 0); j.noteOn(63, 1000); j.noteOn(64, 2000); j.noteOn(65, 3000); }), 75);
  assert.equal(play((j) => { for (const [m, t] of [[60, 0], [62, 1000], [64, 2000], [65, 3000]]) j.noteOn(m, t); j.noteOn(70, 500); j.noteOn(70, 2500); }), 75);
  assert.ok(play((j) => { for (let b = 0; b < 4; b++) for (const m of [60, 62, 64, 65, 67]) j.noteOn(m, b * 1000); }) < E.PASS.rhythm);
});

test('오늘의 연습: 마친 칸은 그날 done, 옛 곡을 다시 쳐도 새 레슨은 끝나지 않는다', () => {
  const prog = E.newProgress();
  prog.activities['map:0'] = prog.activities['map:1'] = NOW;
  let plan = E.buildToday(prog, LESSONS, PIECES, NOW);
  prog.activities['map:2'] = NOW;
  E.markToday(prog, plan, PIECES, NOW);
  plan = E.buildToday(prog, LESSONS, PIECES, NOW);
  assert.deepEqual([plan[0].lesson.id, plan[0].done], ['map', true]);
  plan = E.buildToday(prog, LESSONS, PIECES, NOW + DAY);
  assert.deepEqual([plan[0].lesson.id, plan[0].done], ['fingers', false]);
  E.recordStep(prog, 'five', 'wait', 90, true, NOW + DAY); // fingers 를 마친 날
  plan = E.buildToday(prog, LESSONS, PIECES, NOW + 2 * DAY);
  assert.equal(plan[0].lesson.id, 'first');
  E.recordStep(prog, 'five', 'r60', 90, true, NOW + 2 * DAY);
  E.markToday(prog, plan, PIECES, NOW + 2 * DAY, { id: 'five', rhythm: true });
  assert.equal(E.buildToday(prog, LESSONS, PIECES, NOW + 2 * DAY)[0].done, false);
  const opened = E.loadProgress({ v: 1, pieces: {} });
  assert.deepEqual(opened.todayDone, { day: null });
  assert.equal(E.buildToday(opened, LESSONS, PIECES, NOW)[0].done, false);
});
