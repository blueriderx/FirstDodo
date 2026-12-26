import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from '../public/youtube.js';
import * as E from '../public/engine.js';
import { PIECES } from '../public/curriculum.js';

test('유튜브 링크: 여러 형태를 읽고 다른 주소는 거부', () => {
  const id = 'dQw4w9WgXcQ';
  for (const u of [`https://www.youtube.com/watch?v=${id}&list=abc`, `https://youtu.be/${id}?si=x`, `youtube.com/shorts/${id}`, `https://m.youtube.com/watch?app=x&v=${id}`, `https://music.youtube.com/watch?v=${id}`, ` https://www.youtube.com/live/${id} `]) {
    assert.equal(Y.parseYouTube(u)?.id, id, u);
  }
  assert.equal(Y.parseYouTube(`https://youtu.be/${id}?t=1m30s`).start, 90);
  assert.equal(Y.parseYouTube(`https://youtu.be/${id}?t=75`).start, 75);
  for (const u of ['', '환희의 송가', 'https://evil.com/watch?v=' + id, 'https://youtube.com.evil.com/watch?v=' + id, 'https://youtu.be/short', 'https://www.youtube.com/@channel']) {
    assert.equal(Y.parseYouTube(u), null, u);
  }
});

test('영상 맞추기: 흔들리는 빠르기에서 박과 시각이 서로 되돌아온다', () => {
  const s = Y.makeSync([{ beat: 0, t: 5 }, { beat: 4, t: 7 }, { beat: 8, t: 10 }], 100);
  assert.equal(s.timeAt(2), 6);
  assert.equal(s.timeAt(6), 8.5);
  for (const b of [-3, 0, 1.5, 4, 7.9, 8, 20]) assert.ok(Math.abs(s.beatAt(s.timeAt(b)) - b) < 1e-9);
  assert.equal(Y.makeSync([{ beat: 0, t: 5 }], 120).timeAt(4), 7);
});

test('맞출 지점: 쉼표로 시작하면 첫 음, 이후 마디 첫 박', () => {
  assert.deepEqual(Y.syncTargets(PIECES.saints).slice(0, 3), [1, 4, 8]);
  assert.deepEqual(Y.syncTargets(PIECES.ode).slice(0, 3), [0, 4, 8]);
});

test('영상 시계: 띄엄띄엄 오는 시각을 부드럽게 잇고 이동은 바로 따라간다', () => {
  const c = new Y.VideoClock();
  let worst = 0;
  let prev = -1;
  c.update(10, false, 1, 0);
  for (let ms = 0; ms <= 5000; ms += 16) {
    const truth = 10 + ms / 1000;
    c.update(10 + Math.floor(ms / 250) * 0.25, true, 1, ms); // 250ms마다만 갱신
    const got = c.read(ms);
    assert.ok(got >= prev, '뒤로 가지 않는다');
    prev = got;
    worst = Math.max(worst, Math.abs(got - truth));
  }
  assert.ok(worst < 0.03, `최대 오차 ${worst}`);
  assert.equal(c.update(60, true, 1, 5016), true);
  assert.equal(c.read(5016), 60);
});

test('영상에 맞춘 채점: 빠르기가 흔들려도 영상 기준으로 채점한다', () => {
  const p = PIECES.ode;
  const s = Y.makeSync([{ beat: 0, t: 3 }, { beat: 8, t: 8 }, { beat: 16, t: 14 }, { beat: 32, t: 24 }], 100);
  const j = new E.RhythmJudge(p, 0, 0, { toTime: (b) => s.timeAt(b) * 1000, toBeat: (t) => s.beatAt(t / 1000) });
  for (const n of p.notes) j.noteOn(n.midi, s.timeAt(n.start) * 1000 + 40);
  const r = j.result();
  assert.equal(r.score, 100);
  assert.equal(r.bias, 40);
});

test('네이티브 MIDI 시계: 화면이 바빠 늦게 도착해도 친 시각을 되찾는다', async () => {
  globalThis.window ??= {};
  const { ClockBridge } = await import('../public/platform.js');
  const c = new ClockBridge();
  const base = 5000; // 두 시계의 차이
  assert.equal(c.toLocal(100, base + 100 + 2), base + 102);
  assert.equal(c.toLocal(600, base + 600 + 80), base + 602, '80ms 늦게 도착');
  assert.equal(c.toLocal(900, base + 900 + 1), base + 901);
});
