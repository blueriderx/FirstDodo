import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import fs from 'node:fs';
import * as I from '../public/importer.js';
import * as E from '../public/engine.js';

const enc = (s) => new TextEncoder().encode(s);
const note = (p, dur, { voice = 1, staff = 1, extra = '', chord = false } = {}) => {
  const [, s, a, o] = /^([A-G])(#|b)?(\d)$/.exec(p);
  return `<note>${chord ? '<chord/>' : ''}<pitch><step>${s}</step>${a ? `<alter>${a === '#' ? 1 : -1}</alter>` : ''}<octave>${o}</octave></pitch><duration>${dur}</duration>${extra}<voice>${voice}</voice><staff>${staff}</staff></note>`;
};
// 못갖춘마디 + 3/4 + 붙임줄 + 셋잇단 + 화음 + 플랫 조표 + 두 보표
export const XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="4.0"><work><work-title>시험 &amp; 왈츠</work-title></work>
<part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
<part id="P1">
<measure number="0"><attributes><divisions>6</divisions><key><fifths>-1</fifths></key><time><beats>3</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>
<direction><sound tempo="96"/></direction>${note('C4', 6)}<backup><duration>6</duration></backup><note><rest/><duration>6</duration><voice>5</voice><staff>2</staff></note></measure>
<measure number="1">${note('F4', 12)}${note('A4', 6, { extra: '<tie type="start"/>' })}<backup><duration>18</duration></backup>${note('F3', 18, { voice: 5, staff: 2 })}${note('A3', 18, { voice: 5, staff: 2, chord: true })}</measure>
<measure number="2">${note('A4', 6, { extra: '<tie type="stop"/>' })}${note('Bb4', 2)}${note('A4', 2)}${note('G4', 2)}<note><grace/><pitch><step>C</step><octave>5</octave></pitch></note>${note('F4', 6)}<backup><duration>18</duration></backup>${note('C3', 18, { voice: 5, staff: 2 })}</measure>
</part></score-partwise>`;

const build = (parsed, opts) => I.buildSong(parsed, I.suggestHands(parsed), { id: 'song-t', ...opts });

test('MusicXML: 못갖춘마디·붙임줄·셋잇단·화음·조표', async () => {
  const p = await I.parseScore(enc(XML), 'a.musicxml');
  assert.equal(p.title, '시험 & 왈츠');
  assert.equal(p.bpm, 96);
  assert.equal(p.fifths, -1);
  assert.deepEqual(p.bars, [{ start: 0, len: 1 }, { start: 1, len: 3 }, { start: 4, len: 3 }]);
  assert.deepEqual(I.suggestHands(p), ['R', 'L']);
  const { song } = build(p);
  const R = song.notes.filter((n) => n.hand === 'R');
  assert.deepEqual(R.map((n) => n.midi), [60, 65, 69, 70, 69, 67, 65]);
  assert.equal(R[2].dur, 2, '붙임줄은 한 번만 친다');
  assert.equal(song.glyphs.filter((g) => g.noteId === R[2].id).length, 2, '악보에는 두 음표로 보인다');
  assert.ok(E.shapeOf(R[4].dur).tuplet);
  assert.equal(song.notes.filter((n) => n.hand === 'L' && n.start === 1).length, 2);
});

function zip(files) {
  const chunks = []; const central = []; let off = 0;
  for (const [name, text] of files) {
    const raw = Buffer.from(text); const data = zlib.deflateRawSync(raw); const n = Buffer.from(name);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50); l.writeUInt16LE(8, 8); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(8, 10); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    chunks.push(l, n, data); central.push(c, n); off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central); const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...chunks, cd, e]));
}
test('압축 MusicXML(.mxl)과 UTF-16', async () => {
  const container = '<container><rootfiles><rootfile full-path="s/score.xml"/></rootfiles></container>';
  const a = await I.parseScore(zip([['META-INF/container.xml', container], ['s/score.xml', XML]]), 'a.mxl');
  assert.equal(a.voices.length, 2);
  const b = await I.parseScore(new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(XML, 'utf16le')])), 'a.xml');
  assert.equal(b.voices[0].notes.length, 7);
});

function midi(tracks, ppq = 480) {
  const v = (x) => { const o = [x & 127]; while ((x >>= 7)) o.unshift((x & 127) | 128); return o; };
  const out = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, tracks.length, ppq >> 8, ppq & 255];
  for (const evs of tracks) {
    const d = []; let t = 0;
    for (const [tick, ...b] of evs) { d.push(...v(tick - t), ...b); t = tick; }
    d.push(0, 0xff, 0x2f, 0);
    out.push(0x4d, 0x54, 0x72, 0x6b, 0, 0, d.length >> 8, d.length & 255, ...d);
  }
  return new Uint8Array(out);
}
const play = (list, ch = 0) => list.flatMap(([m, s, e]) => [[s, 0x90 | ch, m, 80], [e, 0x90 | ch, m, 0]]).sort((a, b) => a[0] - b[0] || a[3] - b[3]);

test('MIDI: 두 트랙, 템포, 살짝 흔들린 박자, 마디를 넘는 음', async () => {
  const meta = [[0, 0xff, 0x51, 3, 0x09, 0x27, 0xc0], [0, 0xff, 0x58, 4, 4, 2, 24, 8]]; // 100bpm
  const bytes = midi([
    [...meta, ...play([[60, 5, 440], [64, 478, 930], [67, 962, 1400], [72, 1445, 2870]])],
    play([[48, 0, 1900], [43, 1920, 3800], [35, 1920, 3800]], 1),
  ]);
  const p = await I.parseScore(bytes, '내 곡.mid');
  assert.equal(p.title, '내 곡');
  assert.equal(Math.round(p.bpm), 100);
  assert.equal(p.bars.length, 2);
  const { song } = build(p);
  assert.deepEqual(song.notes.filter((n) => n.hand === 'R').map((n) => [n.midi, n.start, n.dur]), [[60, 0, 1], [64, 1, 1], [67, 2, 1], [72, 3, 3]]);
  const tied = song.glyphs.filter((g) => g.midi === 72);
  assert.deepEqual(tied.map((g) => [g.measure, g.dur]), [[0, 1], [1, 2]]);
});

test('MIDI: 한 트랙이면 가운데 도에서 양손으로 나눈다', async () => {
  const p = await I.parseScore(midi([play([[72, 0, 480], [48, 0, 960], [71, 480, 960]])]), 'x.mid');
  assert.deepEqual(I.suggestHands(p), ['split']);
  assert.deepEqual(build(p).song.hands, ['R', 'L']);
});

test('건반 수가 적으면 옥타브를 접고, 겹친 음은 하나로', async () => {
  const p = await I.parseScore(midi([play([[84, 0, 480], [72, 0, 480], [36, 480, 960]])]), 'x.mid');
  const { song, folded } = I.buildSong(p, ['split'], { id: 's', keys: 25 });
  assert.equal(folded, 2);
  assert.deepEqual(song.notes.map((n) => n.midi), [72, 48]);
  const j = new E.RhythmJudge(song, 0, 600);
  j.noteOn(72, 0); j.noteOn(48, 600);
  assert.equal(j.result().score, 100);
});

test('구간 나누기: 진도와 채점이 구간 단위로 돌아간다', async () => {
  const list = Array.from({ length: 36 }, (_, i) => [60 + (i % 5), i * 480, i * 480 + 470]);
  const { song } = build(await I.parseScore(midi([play(list)]), 'long.mid'));
  assert.equal(song.measures, 9);
  const sections = E.sectionsOf(song);
  assert.deepEqual(sections.map((s) => s.range), [[1, 4], [5, 9]]);
  assert.equal(sections.reduce((a, s) => a + s.notes.length, 0), song.notes.length);
  for (const s of [...sections, song]) {
    const j = new E.RhythmJudge(s, 0, 500);
    for (const n of s.notes) j.noteOn(n.midi, n.start * 500);
    assert.equal(j.result().score, 100);
    assert.ok(E.difficulty(s) >= 1);
  }
  const twoHands = build(await I.parseScore(midi([play(list), play(list.map(([m, a, b]) => [m - 12, a, b]), 1)]), 'two.mid')).song;
  const part = E.sectionsOf(twoHands)[0];
  assert.deepEqual(E.stepsFor(part).map((s) => s.id), ['listen', 'waitR', 'waitL', 'wait', 'r60', 'r80', 'r100'], '구간에서는 손을 나눠 익힌다');
  assert.deepEqual(E.stepsFor({ ...twoHands, long: true }).map((s) => s.id), ['listen', 'wait', 'r60', 'r80', 'r100']);
  const prog = E.newProgress();
  const withSections = { ...song, sections };
  assert.equal(E.nextInSong(prog, withSections).id, sections[0].id);
  for (const st of ['wait', 'r60', 'r80']) E.recordStep(prog, sections[0].id, st, 90, true, 1);
  assert.equal(E.nextInSong(prog, withSections).id, sections[1].id);
  assert.ok(E.buildToday(prog, [], {}, 2, [withSections]).some((x) => x.kind === 'song'));
});

test('읽을 수 없는 파일은 이유를 알려 준다', async () => {
  const fails = async (b, n, re) => assert.rejects(I.parseScore(b, n), (e) => e instanceof I.ImportError && re.test(e.message));
  await fails(enc('%PDF-1.7'), 'a.pdf', /PDF/);
  await fails(enc('PK'), 'a.mscz', /내보내기/);
  await fails(enc('PK\x03\x04 broken'), 'a.mxl', /손상/);
  await fails(enc('hello'), 'a.xml', /MusicXML 악보가 아닙니다/);
  await fails(enc(XML.slice(0, 900)), 'a.xml', /끊겨/);
  await fails(midi([[[0, 0xff, 0x51, 3, 9, 0x27, 0xc0]]]), 'a.mid', /음표를 찾지/);
});

test('기본 악보: 모두 읽히고, 완벽히 치면 100점이며, 난이도가 한쪽으로 몰리지 않는다', async () => {
  const dir = new URL('../public/library/', import.meta.url);
  const index = JSON.parse(fs.readFileSync(new URL('index.json', dir)));
  assert.ok(index.length >= 40);
  const count = {};
  for (const x of index) {
    assert.equal(x.license, 'Public Domain');
    const { song } = build(await I.parseScore(new Uint8Array(fs.readFileSync(new URL(x.file, dir))), x.file));
    const j = new E.RhythmJudge(song, 0, 500);
    for (const n of song.notes) j.noteOn(n.midi, n.start * 500);
    assert.equal(j.result().score, 100, x.title);
    count[x.level] = (count[x.level] ?? 0) + 1;
  }
  assert.ok(Math.max(...Object.values(count)) <= index.length / 2, JSON.stringify(count));
});
