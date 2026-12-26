// 악보 파일 → 연습용 곡. MusicXML(.musicxml .xml .mxl)과 표준 MIDI(.mid)를 읽는다.
// 브라우저와 Node에서 똑같이 동작하도록 DOM을 쓰지 않는다.
import { T } from './i18n.js';
import { parsePitch, spell, round, sortNotes, shapeOf } from './engine.js';

export class ImportError extends Error {}
const KEY_CHANGE = T('중간에 조가 바뀝니다. 조표 대신 음표마다 ♯·♭을 붙여 표시합니다.');
const MAX_BYTES = 60 * 1024 * 1024;
const LETTER_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

// 결과: { title, bpm, fifths, meter, bars, voices:[{name, notes, rests}], warnings }
// voice 하나 = 한 손에 배정할 수 있는 단위(악기의 보표 하나 또는 MIDI 트랙 하나)
export async function parseScore(bytes, filename) {
  const ext = filename.toLowerCase().split('.').pop();
  const base = filename.replace(/\.[^.]+$/, '');
  if (bytes.length > MAX_BYTES) throw new ImportError(T('파일이 너무 큽니다.'));
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  if (ext === 'pdf' || magic === '%PDF' || ['png', 'jpg', 'jpeg', 'heic', 'webp'].includes(ext)) {
    throw new ImportError(T('PDF와 사진에는 음표 정보가 없어 바로 읽을 수 없습니다. Audiveris 같은 악보 인식 프로그램으로 MusicXML을 만든 뒤 넣어 주세요.'));
  }
  if (['mscz', 'mscx', 'sib', 'musx', 'gp', 'gp5', 'gpx'].includes(ext)) {
    throw new ImportError(T('악보 프로그램의 자체 형식입니다. 그 프로그램에서 “내보내기 → MusicXML”로 저장한 파일을 넣어 주세요.'));
  }
  let parsed;
  if (magic === 'MThd') parsed = parseMidi(bytes);
  else if (magic.startsWith('PK')) parsed = parseMusicXml(await readMxl(bytes));
  else parsed = parseMusicXml(decodeText(bytes));
  parsed.title = (parsed.title || base).trim().slice(0, 80);
  parsed.voices = parsed.voices.filter((v) => v.notes.length);
  if (!parsed.voices.length) throw new ImportError(T('파일에서 음표를 찾지 못했습니다.'));
  return parsed;
}

// ---------- 손 배정 ----------
export function suggestHands(parsed) {
  const v = parsed.voices;
  if (v.length === 1) return v[0].single ? ['split'] : ['R'];
  const mean = (x) => x.notes.reduce((a, n) => a + n.midi, 0) / x.notes.length;
  let pair = null;
  for (let i = 0; i < v.length - 1 && !pair; i++) if (v[i].part !== undefined && v[i].part === v[i + 1].part) pair = [i, i + 1]; // 피아노 큰보표
  if (!pair) {
    const piano = v.map((x, i) => i).filter((i) => /piano|피아노|keyboard|clavier|klavier|right|left|\brh\b|\blh\b/i.test(v[i].name));
    pair = piano.length >= 2 ? piano.slice(0, 2) : v.length === 2 ? [0, 1] : null;
  }
  const out = v.map(() => '');
  if (pair) {
    const [a, b] = mean(v[pair[0]]) >= mean(v[pair[1]]) ? pair : [pair[1], pair[0]];
    out[a] = 'R';
    out[b] = 'L';
  } else out[0] = 'R';
  return out;
}

export const KEY_RANGES = { 25: [48, 72], 32: [41, 72], 37: [48, 84], 49: [36, 84], 61: [36, 96], 73: [28, 100], 76: [28, 103], 88: [21, 108] };

// assign: voices와 같은 길이의 'R' | 'L' | 'split' | '' 배열
export function buildSong(parsed, assign, { id, title, keys = 88, bpm } = {}) {
  const [lo, hi] = KEY_RANGES[keys];
  const fifths = parsed.fifths;
  let folded = 0;
  const all = [];
  const rests = [];
  parsed.voices.forEach((v, vi) => {
    const a = assign[vi];
    if (!a) return;
    for (const n of v.notes) {
      let midi = n.midi;
      while (midi < lo) midi += 12;
      while (midi > hi) midi -= 12;
      if (midi !== n.midi) folded++;
      const oct = (midi - n.midi) / 12;
      const hand = a === 'split' ? (n.midi >= 60 ? 'R' : 'L') : a;
      all.push({ ...n, midi, diatonic: n.diatonic + oct * 7, hand, voice: `${vi}:${n.voice ?? 0}` });
    }
    if (a !== 'split') rests.push(...v.rests.map((r) => ({ ...r, hand: a })));
  });
  if (!all.length) throw new ImportError(T('오른손이나 왼손을 하나 이상 골라 주세요.'));

  // 같은 건반이 겹치면 하나로: 동시에 시작하면 하나만, 늦게 시작하면 앞 음을 짧게
  sortNotes(all);
  const notes = [];
  const last = new Map();
  for (const n of all) {
    const p = last.get(n.midi);
    if (p && p.start === n.start) { p.dur = Math.max(p.dur, n.dur); n.dupOf = p; continue; }
    if (p && p.start + p.dur > n.start) p.dur = round(n.start - p.start);
    const note = { ...n, id: notes.length, finger: n.finger ?? null };
    delete note.pieces;
    last.set(n.midi, note);
    notes.push(note);
    n.kept = note;
  }
  const glyphs = [];
  for (const n of all) {
    if (n.dupOf && n.dupOf.hand === n.hand) continue;
    const ref = n.kept ?? n.dupOf;
    n.pieces.forEach((g, i) => glyphs.push({
      midi: n.midi, letter: n.letter, acc: n.acc, diatonic: n.diatonic, hand: n.hand, voice: n.voice,
      finger: i === 0 ? n.finger ?? null : null, start: g.start, dur: g.dur, measure: g.measure, noteId: ref.id,
      tied: i > 0, tieNext: i < n.pieces.length - 1,
    }));
  }
  const hands = ['R', 'L'].filter((h) => notes.some((n) => n.hand === h));
  if (assign.includes('split')) for (const h of hands) rests.push(...fillRests(glyphs.filter((g) => g.hand === h), parsed.bars).map((r) => ({ ...r, hand: h })));

  // 앞뒤의 빈 마디는 연습할 것이 없으므로 잘라 낸다
  const used = glyphs.map((g) => g.measure);
  const first = Math.min(...used);
  const end = Math.max(...used);
  const off = parsed.bars[first].start;
  const shift = (list) => list.filter((n) => n.measure >= first && n.measure <= end)
    .map((n) => ({ ...n, start: round(n.start - off), measure: n.measure - first }));
  return {
    song: {
      id, title: title || parsed.title, note: T('내가 넣은 악보'),
      bpm: Math.min(300, Math.max(20, Math.round(bpm || parsed.bpm))),
      fifths, meter: parsed.meter, pulse: parsed.meter[1] === 8 && parsed.meter[0] % 3 === 0 ? 1.5 : 1,
      hands, staves: hands, measures: end - first + 1, firstMeasure: 0,
      bars: parsed.bars.slice(first, end + 1).map((b) => ({ start: round(b.start - off), len: b.len })),
      notes: shift(notes), glyphs: shift(glyphs), rests: shift(rests), imported: true,
    },
    folded,
    range: [Math.min(...parsed.voices.flatMap((v, i) => (assign[i] ? v.notes.map((n) => n.midi) : []))),
      Math.max(...parsed.voices.flatMap((v, i) => (assign[i] ? v.notes.map((n) => n.midi) : [])))],
  };
}

const NICE = [4, 3, 2, 1.5, 1, 0.75, 0.5, 0.25];
// 길이를 마디선과 표기 가능한 음표로 나눈다 (붙임줄로 잇는다)
function splitDuration(start, dur, bars) {
  const out = [];
  let at = start;
  const end = round(start + dur);
  for (let m = bars.findIndex((b) => at < b.start + b.len - 1e-6); m >= 0 && m < bars.length && at < end - 1e-3; m++) {
    const barEnd = bars[m].start + bars[m].len;
    while (at < Math.min(end, barEnd) - 1e-3) {
      const left = Math.min(end, barEnd) - at;
      const d = shapeOf(left).err < 0.02 && left <= 4 ? left : NICE.find((x) => x <= left + 1e-6) ?? left;
      out.push({ start: round(at), dur: round(d), measure: m });
      at = round(at + d);
    }
  }
  return out;
}
function fillRests(glyphs, bars) {
  const rests = [];
  bars.forEach((bar, measure) => {
    let at = bar.start;
    const gap = (to) => {
      if (to - at < 0.2) return;
      if (to - at > bar.len - 1e-6) rests.push({ start: at, dur: bar.len, measure, full: true });
      else rests.push(...splitDuration(at, to - at, bars));
    };
    for (const g of glyphs.filter((x) => x.measure === measure).sort((a, b) => a.start - b.start)) {
      gap(g.start);
      at = Math.max(at, g.start + g.dur);
    }
    gap(bar.start + bar.len);
  });
  return rests;
}

// ---------- MusicXML ----------
export function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return new TextDecoder('utf-8').decode(bytes);
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(#x?[\da-f]+|\w+);/gi, (all, e) => {
  if (e[0] !== '#') return ENTITIES[e] ?? all;
  const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return code <= 0x10ffff ? String.fromCodePoint(code) : '';
});
// 작은 XML 해석기: 외부 엔티티를 아예 처리하지 않는다
export function parseXml(text) {
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?[^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  for (const m of text.matchAll(re)) {
    const top = stack.at(-1);
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) {
      if (stack.length < 2 || top.name !== m[2]) throw new ImportError(T('XML 구조가 깨져 있습니다. 파일을 다시 내보내 주세요.'));
      stack.pop();
    } else if (m[3]) {
      const node = { name: m[3], attrs: {}, children: [], text: '' };
      for (const a of m[4].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[a[1]] = unescapeXml(a[2] ?? a[3]);
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6]) top.text += unescapeXml(m[6]);
  }
  if (stack.length !== 1) throw new ImportError(T('XML이 중간에 끊겨 있습니다. 파일을 다시 내보내 주세요.'));
  return root;
}
const kid = (n, name) => n?.children.find((c) => c.name === name);
const kids = (n, name) => n?.children.filter((c) => c.name === name) ?? [];
const textOf = (n, name) => kid(n, name)?.text.trim();
const numOf = (n, name) => { const v = parseFloat(textOf(n, name)); return Number.isFinite(v) ? v : undefined; };
function* walk(n, name) {
  for (const c of n?.children ?? []) { if (c.name === name) yield c; yield* walk(c, name); }
}

export function parseMusicXml(text) {
  const doc = parseXml(text);
  if (kid(doc, 'score-timewise')) throw new ImportError(T('timewise 형식의 MusicXML입니다. 일반(partwise) MusicXML로 내보내 주세요.'));
  const score = kid(doc, 'score-partwise');
  if (!score) throw new ImportError(T('MusicXML 악보가 아닙니다. .musicxml, .mxl, .mid 파일을 넣어 주세요.'));

  const names = Object.fromEntries(kids(kid(score, 'part-list'), 'score-part').map((p) => [p.attrs.id, textOf(p, 'part-name') || '']));
  const warnings = [];
  const parts = kids(score, 'part');
  if (!parts.length) throw new ImportError(T('악보에 연주 파트가 없습니다.'));
  let bpm;
  let fifths;
  let meter;

  // 1) 마디 길이: 모든 파트 중 실제로 채워진 가장 긴 길이 (못갖춘마디와 변박을 그대로 반영)
  const raw = parts.map((part) => {
    let divisions = 1;
    let time = [4, 4];
    let transpose = 0;
    return kids(part, 'measure').map((measure) => {
      let at = 0;
      let max = 0;
      let lastStart = 0;
      const events = [];
      for (const el of measure.children) {
        if (el.name === 'attributes') {
          divisions = numOf(el, 'divisions') || divisions;
          const k = numOf(kid(el, 'key'), 'fifths');
          if (k !== undefined) {
            if (fifths === undefined) fifths = k;
            else if (fifths !== k && transpose === 0 && !warnings.includes(KEY_CHANGE)) warnings.push(KEY_CHANGE);
          }
          const t = kid(el, 'time');
          if (t && numOf(t, 'beats')) {
            time = [textOf(t, 'beats').split('+').reduce((a, b) => a + Number(b), 0), numOf(t, 'beat-type') || 4];
            meter ??= time;
          }
          const tr = kid(el, 'transpose');
          if (tr) transpose = (numOf(tr, 'chromatic') || 0) + 12 * (numOf(tr, 'octave-change') || 0);
        } else if (el.name === 'backup') at -= (numOf(el, 'duration') || 0) / divisions;
        else if (el.name === 'forward') { at += (numOf(el, 'duration') || 0) / divisions; max = Math.max(max, at); }
        else if (el.name === 'note') {
          if (kid(el, 'grace') || kid(el, 'cue')) continue; // 꾸밈음은 초보 단계에서 뺀다
          const dur = (numOf(el, 'duration') || 0) / divisions;
          const chord = Boolean(kid(el, 'chord'));
          const start = chord ? lastStart : at;
          if (!chord) { lastStart = at; at += dur; max = Math.max(max, at); }
          const staff = numOf(el, 'staff') || 1;
          const voice = textOf(el, 'voice') || '1';
          const p = kid(el, 'pitch');
          if (p) {
            const alter = Math.round(numOf(p, 'alter') || 0);
            const letter = textOf(p, 'step');
            const octave = numOf(p, 'octave');
            if (!(letter in LETTER_SEMI) || octave === undefined) continue;
            let pitch = { ...parsePitch(letter + octave), acc: alter > 0 ? '#'.repeat(alter) : 'b'.repeat(-alter) };
            pitch.midi += alter;
            if (transpose) pitch = spell(pitch.midi + transpose, fifths ?? 0);
            const ties = kids(el, 'tie').map((t) => t.attrs.type);
            let finger;
            for (const f of walk(el, 'fingering')) finger ??= Number(/[1-5]/.exec(f.text)?.[0]) || undefined;
            if (dur > 0) events.push({ ...pitch, start, dur, staff, voice, finger, tieStart: ties.includes('start'), tieStop: ties.includes('stop') });
          } else if (kid(el, 'rest') && textOf(el, 'print-object') !== 'no' && el.attrs['print-object'] !== 'no' && dur > 0) {
            events.push({ rest: true, start, dur, staff, voice, full: kid(el, 'rest').attrs.measure === 'yes' });
          }
        }
        if (bpm === undefined) {
          for (const s of el.name === 'sound' ? [el] : walk(el, 'sound')) if (s.attrs.tempo) bpm ??= parseFloat(s.attrs.tempo);
          for (const m of walk(el, 'metronome')) {
            const unit = { half: 2, quarter: 1, eighth: 0.5 }[textOf(m, 'beat-unit')];
            const per = parseFloat(textOf(m, 'per-minute'));
            if (unit && per) bpm ??= per * unit * (kid(m, 'beat-unit-dot') ? 1.5 : 1);
          }
        }
      }
      return { events, len: max, nominal: (time[0] * 4) / time[1] };
    });
  });
  const count = Math.max(...raw.map((r) => r.length));
  const bars = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    const len = round(Math.max(...raw.map((r) => r[i]?.len ?? 0)) || raw[0][i]?.nominal || 4);
    bars.push({ start: at, len });
    at = round(at + len);
  }
  if ([...walk(score, 'repeat')].length) warnings.push(T('도돌이표가 있는 곡입니다. 반복은 펼치지 않고 한 번씩만 연습합니다.'));

  // 2) 파트·보표별로 모으고 붙임줄로 이어진 음을 하나의 타건으로 합친다
  const voices = [];
  parts.forEach((part, pi) => {
    const staves = new Map();
    raw[pi].forEach((m, mi) => {
      for (const e of m.events) {
        if (!staves.has(e.staff)) staves.set(e.staff, { notes: [], rests: [], open: new Map(), firstVoice: new Map() });
        const s = staves.get(e.staff);
        const start = round(bars[mi].start + e.start);
        if (!s.firstVoice.has(mi)) s.firstVoice.set(mi, e.voice);
        if (e.rest) {
          if (s.firstVoice.get(mi) === e.voice) s.rests.push({ start, dur: round(e.dur), measure: mi, full: e.full || e.dur >= bars[mi].len });
          continue;
        }
        const piece = { start, dur: round(e.dur), measure: mi };
        const open = s.open.get(e.midi);
        if (e.tieStop && open && Math.abs(open.start + open.dur - start) < 0.01) {
          open.dur = round(open.dur + e.dur);
          open.pieces.push(piece);
          if (!e.tieStart) s.open.delete(e.midi);
          continue;
        }
        const { midi, letter, acc, diatonic, voice, finger } = e;
        const note = { midi, letter, acc, diatonic, voice, finger, start, dur: piece.dur, measure: mi, pieces: [piece] };
        s.notes.push(note);
        if (e.tieStart) s.open.set(midi, note);
      }
    });
    const name = names[part.attrs.id] || T('파트 {0}', pi + 1);
    for (const [staff, s] of [...staves].sort((a, b) => a[0] - b[0])) {
      voices.push({
        name: staves.size > 1 ? `${name} (${staff === 1 ? T('위 보표') : staff === 2 ? T('아래 보표') : T('보표 {0}', staff)})` : name,
        part: staves.size > 1 ? pi : undefined, notes: s.notes, rests: s.rests,
      });
    }
  });
  const title = textOf(kid(score, 'work'), 'work-title') || textOf(score, 'movement-title');
  return { title, bpm: bpm || 90, fifths: Math.max(-7, Math.min(7, fifths ?? 0)), meter: meter ?? [4, 4], bars, voices, warnings };
}

// ---------- MXL (zip) ----------
async function readMxl(bytes) {
  const files = readZip(bytes);
  let path;
  if (files.has('META-INF/container.xml')) {
    const c = parseXml(decodeText(await inflate(files.get('META-INF/container.xml'))));
    path = [...walk(c, 'rootfile')][0]?.attrs['full-path'];
  }
  path = files.has(path) ? path : [...files.keys()].find((n) => /\.(musicxml|xml)$/i.test(n) && !n.startsWith('META-INF'));
  if (!path) throw new ImportError(T('압축 파일 안에 악보가 없습니다.'));
  return decodeText(await inflate(files.get(path)));
}
function readZip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let e = bytes.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new ImportError(T('압축 파일이 손상되었습니다.'));
  const files = new Map();
  let p = v.getUint32(e + 16, true);
  for (let i = v.getUint16(e + 10, true); i > 0 && v.getUint32(p, true) === 0x02014b50; i--) {
    const nameLen = v.getUint16(p + 28, true);
    const local = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    const data = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    files.set(name, { method: v.getUint16(p + 10, true), data: bytes.subarray(data, data + v.getUint32(p + 20, true)) });
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return files;
}
async function inflate({ method, data }) {
  if (method === 0) return data;
  if (method !== 8) throw new ImportError(T('지원하지 않는 압축 방식입니다.'));
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) { await reader.cancel(); throw new ImportError(T('압축을 푼 파일이 너무 큽니다.')); }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

// ---------- MIDI ----------
export function parseMidi(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ppq = v.getUint16(12);
  if (ppq & 0x8000) throw new ImportError(T('영상용(SMPTE) 시간 단위를 쓰는 MIDI라 박자를 알 수 없습니다.'));
  const tracks = [];
  const meters = [];
  let bpm;
  let fifths;
  let title = '';
  let p = 8 + v.getUint32(4);
  while (p + 8 <= bytes.length) {
    const isTrack = v.getUint32(p) === 0x4d54726b;
    const end = Math.min(bytes.length, p + 8 + v.getUint32(p + 4));
    if (isTrack) tracks.push(...readTrack(p + 8, end, tracks.length));
    p = end;
  }
  function readTrack(q, end) {
    const vlq = () => { let x = 0; let b; do { b = bytes[q++]; x = x * 128 + (b & 127); } while (b & 128 && q < end); return x; };
    let tick = 0;
    let status = 0;
    let name = '';
    const channels = new Map(); // 포맷 0은 한 트랙에 여러 채널이 섞여 있다
    const open = new Map();
    const close = (ch, note) => {
      const list = open.get(ch * 128 + note);
      if (list?.length) list.shift().end = tick;
    };
    while (q < end) {
      tick += vlq();
      if (bytes[q] & 0x80) status = bytes[q++];
      if (status === 0xff) {
        const type = bytes[q++];
        const len = vlq();
        const d = bytes.subarray(q, q + len);
        q += len;
        if (type === 0x03) { name = decodeName(d); if (!title && !tracks.length) title = name; }
        else if (type === 0x51 && len === 3) bpm ??= 60000000 / ((d[0] << 16) | (d[1] << 8) | d[2]);
        else if (type === 0x58) meters.push({ tick, meter: [d[0], 2 ** d[1]] });
        else if (type === 0x59) fifths ??= (d[0] << 24) >> 24;
        else if (type === 0x2f) break;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) { q += vlq(); continue; }
      const kind = status & 0xf0;
      const ch = status & 15;
      const a = bytes[q++];
      const b = kind === 0xc0 || kind === 0xd0 ? 0 : bytes[q++];
      if (ch === 9) continue; // 드럼
      if (kind === 0x90 && b > 0) {
        const n = { midi: a, tick, end: null };
        if (!channels.has(ch)) channels.set(ch, []);
        channels.get(ch).push(n);
        const k = ch * 128 + a;
        open.set(k, [...(open.get(k) ?? []), n]);
      } else if (kind === 0x80 || kind === 0x90) close(ch, a);
    }
    return [...channels].map(([ch, notes]) => ({ name: /^\S*:\S*$/.test(name) || !name ? T('트랙 {0}', tracks.length + 1) : name, /* LilyPond는 "이름:이름" 꼴의 내부 이름을 넣는다 */ ch, notes, tick }));
  }
  if (!tracks.length) throw new ImportError(T('파일에서 음표를 찾지 못했습니다.'));

  const f = Math.max(-7, Math.min(7, fifths ?? 0));
  const lastBeat = Math.max(...tracks.flatMap((t) => t.notes.map((n) => (n.end ?? n.tick + ppq) / ppq)));
  meters.sort((a, b) => a.tick - b.tick);
  if (!meters.length || meters[0].tick > 0) meters.unshift({ tick: 0, meter: [4, 4] });
  const bars = [];
  for (let at = 0, mi = 0; at < lastBeat - 0.05 && bars.length < 5000;) {
    while (meters[mi + 1] && meters[mi + 1].tick / ppq <= at + 1e-6) mi++;
    const len = (meters[mi].meter[0] * 4) / meters[mi].meter[1] || 4;
    bars.push({ start: at, len });
    at += len;
  }
  const total = bars.at(-1).start + bars.at(-1).len;

  // 16분음표와 셋잇단음표 격자에 맞춘다
  let drift = 0;
  let countNotes = 0;
  const snap = (x) => {
    const a = Math.round(x * 4) / 4;
    const b = Math.round(x * 3) / 3;
    return Math.abs(x - b) < Math.abs(x - a) - 0.03 ? b : a;
  };
  const voices = tracks.map((t) => {
    const rough = t.notes.map((n) => {
      const x = n.tick / ppq;
      const start = snap(x);
      drift += Math.abs(x - start);
      countNotes++;
      return { midi: n.midi, start: round(start), end: snap((n.end ?? n.tick + ppq) / ppq) };
    }).filter((n) => n.start < total).sort((a, b) => a.start - b.start || a.midi - b.midi);
    const onsets = [...new Set(rough.map((n) => n.start))];
    const nextOnset = new Map(onsets.map((o, i) => [o, onsets[i + 1] ?? total]));
    const notes = rough.map((n) => {
      const next = nextOnset.get(n.start);
      const raw = Math.max(n.end - n.start, 0);
      // 살짝 짧게 끊어 저장된 음은 다음 음까지 이어 적고, 겹친 음은 다음 음 앞에서 자른다
      const dur = round(raw >= (next - n.start) * 0.6 && next - n.start <= 4 ? next - n.start : Math.min(Math.max(raw, 0.25), next - n.start));
      const pieces = splitDuration(n.start, dur, bars);
      return { ...spell(n.midi, f), start: n.start, dur, measure: pieces[0].measure, pieces };
    });
    const range = notes.map((n) => n.midi);
    const wide = Math.min(...range) < 57 && Math.max(...range) > 63;
    return { name: t.name, notes, rests: fillRests(notes.flatMap((n) => n.pieces), bars), single: tracks.length === 1 && wide };
  });
  const warnings = [];
  if (drift / countNotes > 0.05) warnings.push(T('실제 연주를 녹음한 MIDI로 보입니다. 박자를 가까운 음표에 맞췄으니 악보가 원곡과 조금 다를 수 있습니다.'));
  if (tracks.length === 1 && voices[0].single) warnings.push(T('양손이 한 트랙에 섞여 있어 가운데 도를 기준으로 나눴습니다.'));
  return { title: tracks.length > 1 && /^(piano|track|트랙|right|left)/i.test(title) ? '' : title, bpm: bpm || 100, fifths: f, meter: meters[0].meter, bars, voices, warnings };
}
function decodeName(d) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(d).replace(/\0/g, '').trim(); }
  catch { return new TextDecoder('euc-kr').decode(d).trim(); }
}
