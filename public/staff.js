// 큰보표를 SVG로 그린다. 음표마다 data-note 를 달아 연주 결과를 색으로 표시할 수 있다.
import { T, lang } from './i18n.js';
import { label, shapeOf, keyAccidentals, barAt, pieceBeats } from './engine.js';

const GAP = 11; // 오선 한 칸
const STEP = GAP / 2;
const CLEF = { R: { bottom: 30, middle: 34 }, L: { bottom: 18, middle: 22 } }; // 맨 아랫줄·가운뎃줄의 온음 번호
const KEY_POS = { // 조표 위치(높은음자리표 기준 온음 번호)
  '#': { F: 38, C: 35, G: 39, D: 36, A: 33, E: 37, B: 34 },
  b: { B: 34, E: 37, A: 33, D: 36, G: 32, C: 35, F: 31 },
};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const n1 = (x) => Math.round(x * 10) / 10;
const accText = (a) => ({ '#': '♯', b: '♭', '##': '𝄪', bb: '♭♭', '': '♮' })[a] ?? a;

// 한 단이 maxHeight보다 높으면 들어갈 때까지 줄여 그리되, 글자를 읽을 수 있게 절반 밑으로는 줄이지 않는다.
export function renderScore(piece, opts) {
  const { width, names = false, fingers = true, naming = 'ko', single = false, maxHeight = Infinity, scale = 1 } = opts;
  const inner = width / scale; // 줄어든 만큼 한 줄에 마디가 더 들어간다
  const staves = piece.staves;
  const keyAcc = keyAccidentals(piece.fifths);
  const keyLetters = Object.keys(keyAcc);
  const headW = 46 + keyLetters.length * 10;
  const meterW = 26;

  // 마디마다 시작 위치(열)를 모으고 길이에 따라 너비를 준다
  const bars = piece.bars.map((bar, m) => {
    const set = new Set([bar.start]);
    for (const g of piece.glyphs) if (g.measure === m) set.add(g.start);
    for (const r of piece.rests) if (r.measure === m && !r.full) set.add(r.start);
    const cols = [...set].sort((a, b) => a - b);
    const end = bar.start + bar.len;
    const acc = piece.glyphs.some((g) => g.measure === m && g.acc !== (keyAcc[g.letter] ?? ''));
    const w = cols.map((c, i) => (acc ? 24 : 17) + 25 * Math.max(0, (cols[i + 1] ?? end) - c) ** 0.65);
    return { m, cols, end, w, total: 20 + w.reduce((a, b) => a + b, 0) };
  });

  const dense = names && piece.glyphs.some((g) => g.dur < 1); // 빠른 음이 있으면 계이름을 두 줄로 쓸 자리를 둔다

  // 줄 나누기
  const systems = [];
  let line = [];
  let used = 0;
  bars.forEach((b, i) => {
    const head = headW + (systems.length ? 0 : meterW);
    if (line.length && (used + b.total > inner - head - 12 || line.length >= 4)) { systems.push(line); line = []; used = 0; }
    line.push(b);
    used += b.total;
    if (i === bars.length - 1) systems.push(line);
  });

  let y0 = 0;
  const parts = [];
  const place = []; // 재생 위치 계산용
  systems.forEach((sys, si) => {
    const inSys = (g) => g.measure >= sys[0].m && g.measure <= sys.at(-1).m;
    const glyphs = piece.glyphs.filter(inSys);
    const extent = (h, dir) => {
      const c = CLEF[h].bottom;
      const d = glyphs.filter((g) => g.hand === h).map((g) => g.diatonic);
      return dir > 0 ? Math.max(0, ...d.map((x) => x - (c + 8))) * STEP : Math.max(0, ...d.map((x) => c - x)) * STEP;
    };
    const base = {}; // 각 보표 맨 아랫줄의 y
    let y = y0 + 34;
    staves.forEach((h, i) => {
      y += Math.max(extent(h, 1), 12) + (i ? 20 : 0);
      base[h] = y + GAP * 4;
      y = base[h] + Math.max(extent(h, -1), 12) + (names ? (dense ? 38 : 24) : 10);
    });
    const height = y + 8 - y0;
    const top = base[staves[0]] - GAP * 4;
    const bottom = base[staves.at(-1)];

    const head = headW + (si ? 0 : meterW);
    const natural = sys.reduce((a, b) => a + b.total, 0);
    const avail = inner - head - 12;
    const scale = si === systems.length - 1 && natural < avail * 0.55 && !single ? 1.25 : avail / natural;
    const right = head + natural * scale + 4;
    const out = [];

    for (const h of staves) {
      for (let i = 0; i < 5; i++) out.push(`<path class="line" d="M4 ${base[h] - i * GAP}H${n1(right)}"/>`);
      out.push(clef(h, base[h]));
      keyLetters.forEach((l, i) => {
        const a = keyAcc[l];
        const d = KEY_POS[a][l] - (h === 'L' ? 14 : 0);
        out.push(`<text class="acc" x="${42 + i * 10}" y="${base[h] - (d - CLEF[h].bottom) * STEP + 6}">${accText(a)}</text>`);
      });
      if (!si) {
        const x = headW + 12;
        out.push(`<text class="meter" x="${x}" y="${base[h] - GAP * 2 - 1}">${piece.meter[0]}</text><text class="meter" x="${x}" y="${base[h] - 1}">${piece.meter[1]}</text>`);
      }
    }
    if (staves.length === 2) out.push(`<path class="brace" d="M4 ${top}V${bottom}"/>`);

    let x = head;
    const xOf = new Map();
    for (const b of sys) {
      let cx = x + 20 * scale * 0.8;
      b.x = [];
      b.cols.forEach((c, i) => { b.x.push(cx); xOf.set(`${b.m}:${c}`, cx); cx += b.w[i] * scale; });
      const end = x + b.total * scale;
      place.push({ bar: b, si, end, y: y0, height });
      out.push(`<text class="barno" x="${n1(x + 3)}" y="${y0 + 20}">${piece.firstMeasure + b.m + 1}</text>`);
      const last = b.m === piece.bars.length - 1;
      out.push(`<path class="${last ? 'final' : 'bar'}" d="M${n1(end)} ${top}V${bottom}"/>`);
      if (last) out.push(`<path class="bar" d="M${n1(end - 5)} ${top}V${bottom}"/>`);
      x = end;
    }
    const X = (g) => xOf.get(`${g.measure}:${g.start}`);

    for (const r of piece.rests.filter(inSys)) {
      const b = place.find((p) => p.bar.m === r.measure).bar;
      const rx = r.full || r.dur >= piece.bars[r.measure].len ? (b.x[0] + place.find((p) => p.bar.m === r.measure).end) / 2 - 8 : X(r);
      if (rx !== undefined) out.push(rest(r, rx, base[r.hand]));
    }

    // 같은 손·같은 성부·같은 시각의 음은 화음으로 묶는다
    const groups = new Map();
    const voices = new Map();
    for (const g of glyphs) {
      const k = `${g.hand}|${g.voice ?? ''}|${g.start}|${g.dur}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(g);
      const vk = `${g.measure}|${g.hand}`;
      if (!voices.has(vk)) voices.set(vk, new Map());
      const mv = voices.get(vk);
      mv.set(g.voice, Math.max(mv.get(g.voice) ?? 0, g.diatonic));
    }
    const chords = [...groups.values()].map((notes) => {
      notes.sort((a, b) => a.diatonic - b.diatonic);
      const g = notes[0];
      const mid = CLEF[g.hand].middle;
      const mv = voices.get(`${g.measure}|${g.hand}`);
      let up = Math.abs(notes[0].diatonic - mid) >= Math.abs(notes.at(-1).diatonic - mid) ? notes[0].diatonic < mid : notes.at(-1).diatonic < mid;
      if (mv.size > 1) up = mv.get(g.voice) === Math.max(...mv.values());
      return { notes, x: X(g), up, shape: shapeOf(g.dur), hand: g.hand, start: g.start, dur: g.dur, measure: g.measure, voice: g.voice };
    }).sort((a, b) => a.start - b.start);
    const yOf = (g) => base[g.hand] - (g.diatonic - CLEF[g.hand].bottom) * STEP;

    // 한 박 안에서 이어지는 짧은 음표는 꼬리를 묶는다
    const beams = [];
    for (const c of chords) {
      c.short = c.shape.base < 1;
      if (!c.short) continue;
      const bar = piece.bars[c.measure];
      const beat = Math.floor((c.start - bar.start) / piece.pulse + 1e-6);
      const prev = beams.find((b) => b.key === `${c.measure}|${c.hand}|${c.voice ?? ''}|${beat}` && Math.abs(b.at - c.start) < 0.01);
      if (prev) { prev.list.push(c); prev.at = c.start + c.dur; }
      else beams.push({ key: `${c.measure}|${c.hand}|${c.voice ?? ''}|${beat}`, list: [c], at: c.start + c.dur });
    }
    for (const b of beams) {
      if (b.list.length < 2) continue;
      const up = b.list.filter((c) => c.up).length * 2 >= b.list.length;
      const ys = b.list.map((c) => yOf(up ? c.notes.at(-1) : c.notes[0]));
      const by = up ? Math.min(...ys) - 32 : Math.max(...ys) + 32;
      b.list.forEach((c) => { c.up = up; c.tip = by; c.beamed = true; });
      const sx = (c) => c.x + (up ? 6 : -6);
      const bar2 = (a, z, yy) => out.push(`<path class="beam" d="M${n1(sx(a) - 0.7)} ${yy}H${n1(sx(z) + 0.7)}"/>`);
      bar2(b.list[0], b.list.at(-1), by);
      b.list.forEach((c, i) => {
        for (let lvl = 1, d = 0.25; c.shape.base <= d; lvl++, d /= 2) {
          const next = b.list[i + 1];
          const yy = by + (up ? 1 : -1) * lvl * 6.5;
          if (next && next.shape.base <= d) bar2(c, next, yy);
          else if (!(i && b.list[i - 1].shape.base <= d)) out.push(`<path class="beam" d="M${n1(sx(c))} ${yy}h${i ? -8 : 8}"/>`);
        }
      });
      if (b.list.every((c) => c.shape.tuplet)) tuplet(out, (b.list[0].x + b.list.at(-1).x) / 2, by + (up ? -5 : 14));
    }

    for (const c of chords) out.push(chord(c, yOf, base[c.hand], keyAcc, out));

    // 손가락 번호는 보표 바깥 한 줄에, 계이름은 보표 아래 한 줄에
    const rows = new Map();
    for (const c of chords) {
      const k = `${c.hand}|${c.x}`;
      if (!rows.has(k)) rows.set(k, { hand: c.hand, x: c.x, notes: [] });
      rows.get(k).notes.push(...c.notes.filter((n) => !n.tied));
    }
    const lastName = {}; // 손별로 줄마다 마지막 계이름의 오른쪽 끝
    for (const r of [...rows.values()].sort((a, b) => a.x - b.x)) {
      if (!r.notes.length) continue;
      r.notes.sort((a, b) => a.midi - b.midi);
      const hiY = base[r.hand] - GAP * 4 - Math.max(extent(r.hand, 1), 12);
      const f = fingers ? r.notes.filter((n) => fingers === true || fingers.has(n.noteId)).map((n) => n.finger).filter(Boolean) : []; // Set이면 그 음만
      if (f.length) out.push(`<text class="finger" x="${n1(r.x)}" y="${n1(hiY - 4)}">${f.join(' ')}</text>`);
      if (names) {
        const t = r.notes.map((n) => label(n, naming)).join(naming === 'ko' && lang === 'ko' ? '' : ' ');
        const half = [...t].reduce((w, c) => w + (c > '가' ? 13 : 8), 0) / 2;
        const ends = (lastName[r.hand] ??= [0, 0]);
        const row = dense && r.x - half < ends[0] + 2 && ends[1] <= ends[0] ? 1 : 0;
        ends[row] = r.x + half;
        out.push(`<text class="name ${r.hand}" x="${n1(r.x)}" y="${n1(base[r.hand] + Math.max(extent(r.hand, -1), 12) + 17 + row * 14)}">${esc(t)}</text>`);
      }
    }
    // 붙임줄
    for (const g of glyphs) {
      if (!g.tieNext) continue;
      const next = piece.glyphs.find((o) => o.noteId === g.noteId && o.hand === g.hand && o.tied && Math.abs(o.start - g.start - g.dur) < 0.01);
      const nx = next && inSys(next) ? X(next) - 7 : right - 4;
      const yy = yOf(g) + 8;
      out.push(`<path class="tie" d="M${n1(X(g) + 6)} ${yy}Q${n1((X(g) + nx) / 2)} ${yy + 9} ${n1(nx)} ${yy}"/>`);
    }
    parts.push(...out);
    y0 += height;
  });

  const tall = Math.max(...place.map((p) => p.height));
  if (tall * scale > maxHeight + 0.01 && scale > 0.5) return renderScore(piece, { ...opts, scale: Math.max(0.5, maxHeight / tall) });

  const svg = `<svg class="score" xmlns="http://www.w3.org/2000/svg" width="${width}" height="${Math.ceil(y0 * scale)}" viewBox="0 0 ${inner} ${Math.ceil(y0)}" role="img" aria-label="${esc(piece.title ?? T('악보'))}"><rect class="cursor" width="22" height="0" rx="4"/>${parts.join('')}</svg>`;
  const total = pieceBeats(piece);
  return {
    svg,
    locate(beat) {
      const b = Math.max(0, Math.min(total - 1e-4, beat));
      const p = place[barAt(piece, b)];
      const { cols, x, end } = p.bar;
      let i = cols.length - 1;
      while (i > 0 && cols[i] > b + 1e-6) i--;
      const from = x[i];
      const to = x[i + 1] ?? p.end + 8;
      const span = (cols[i + 1] ?? end) - cols[i];
      return { x: from + ((to - from) * (b - cols[i])) / (span || 1), y: p.y, top: p.y * scale, height: p.height, system: p.si };
    },
  };
}

function clef(hand, y) {
  return hand === 'R'
    ? `<text class="clef" x="8" y="${y - GAP + 3}" font-size="50">𝄞</text>`
    // 글꼴마다 높이가 달라 직접 그린다. 원점은 파 줄(아래에서 넷째 줄), 두 점이 그 줄을 끼고 있어야 한다.
    : `<g class="clef" data-clef="L" transform="translate(8 ${y - GAP * 3}) scale(8.5 ${GAP})"><path d="M.1 0C.1-.65.65-1 1.25-1C2.1-1 2.6-.45 2.6.3C2.6 1.5 1.4 2.25 0 2.75C1.2 2 1.85 1.3 1.85.3C1.85-.4 1.65-.82 1.15-.82C.85-.82.62-.65.55-.4Z"/><ellipse cx=".58" cy="0" rx=".48" ry=".4"/><ellipse cx="3.05" cy="-.5" rx=".23" ry=".18"/><ellipse cx="3.05" cy=".5" rx=".23" ry=".18"/></g>`;
}
function tuplet(out, x, y) { out.push(`<text class="tuplet" x="${n1(x)}" y="${n1(y)}">3</text>`); }

function rest(r, x, y) {
  const s = shapeOf(r.dur);
  let g;
  if (r.full || s.base >= 4) g = `<rect x="${n1(x)}" y="${y - GAP * 3}" width="15" height="${STEP}"/>`;
  else if (s.base >= 2) g = `<rect x="${n1(x - 6)}" y="${y - GAP * 2 - STEP}" width="15" height="${STEP}"/>`;
  else if (s.base >= 1) g = `<path class="stroke" d="M${n1(x - 2)} ${y - GAP * 3.4}l6 8.5c-5 4-4 7 1 11.5c-7-2.5-9 3-3 8"/>`;
  else {
    const hooks = Math.round(Math.log2(1 / s.base));
    g = `<path class="stroke thin" d="M${n1(x + 5)} ${y - GAP * 2.7}l-5 ${GAP * (1 + hooks * 0.8)}"/>`;
    for (let i = 0; i < hooks; i++) g += `<circle cx="${n1(x - 3 - i * 2)}" cy="${y - GAP * 2.5 + i * 9}" r="2.6"/><path class="stroke thin" d="M${n1(x - 3 - i * 2)} ${y - GAP * 2.4 + i * 9}q5 3 ${8 - i} -2"/>`;
  }
  const dots = r.full ? '' : Array.from({ length: s.dots }, (_, i) => `<circle cx="${n1(x + 13 + i * 5)}" cy="${y - GAP * 2.5}" r="1.8"/>`).join('');
  return `<g class="rest">${g}${dots}</g>`;
}

function chord(c, yOf, baseY, keyAcc, out) {
  const { notes, x, up, shape } = c;
  const parts = [];
  const hollow = shape.base >= 2;
  const whole = shape.base >= 4;
  // 2도 간격은 머리가 겹치므로 옆으로 비킨다
  let shifted = false;
  notes.forEach((n, i) => {
    const near = i > 0 && n.diatonic - notes[i - 1].diatonic === 1;
    shifted = near && !shifted;
    const dx = shifted ? 12 : 0;
    const y = yOf(n);
    const s = [];
    const { bottom } = CLEF[n.hand];
    for (let d = bottom - 2; d >= n.diatonic; d -= 2) s.push(`<path class="line" d="M${n1(x + dx - 11)} ${baseY - (d - bottom) * STEP}h22"/>`);
    for (let d = bottom + 10; d <= n.diatonic; d += 2) s.push(`<path class="line" d="M${n1(x + dx - 11)} ${baseY - (d - bottom) * STEP}h22"/>`);
    if (n.acc !== (keyAcc[n.letter] ?? '') && !n.tied) s.push(`<text class="acc" x="${n1(x - 13)}" y="${y + 6}">${accText(n.acc)}</text>`);
    s.push(`<ellipse class="${hollow ? 'hollow' : 'head'}" cx="${n1(x + dx)}" cy="${y}" rx="${whole ? 7 : 6.2}" ry="4.6" transform="rotate(${whole ? 0 : -20} ${n1(x + dx)} ${y})"/>`);
    for (let i2 = 0; i2 < shape.dots; i2++) s.push(`<circle cx="${n1(x + dx + 11 + i2 * 5)}" cy="${n.diatonic % 2 === bottom % 2 ? y - STEP : y}" r="1.9"/>`);
    parts.push(`<g class="note ${n.hand}" data-note="${n.noteId}">${s.join('')}</g>`);
  });
  const ids = notes.map((n) => n.noteId).join(' ');
  if (!whole) {
    const from = yOf(up ? notes[0] : notes.at(-1));
    const far = yOf(up ? notes.at(-1) : notes[0]);
    const tip = c.tip ?? (up ? far - 33 : far + 33);
    const sx = n1(x + (up ? 5.8 : -5.8));
    let s = `<path d="M${sx} ${from + (up ? -1.5 : 1.5)}V${tip}"/>`;
    if (c.short && !c.beamed) {
      for (let i = 0, d = 0.5; shape.base <= d; i++, d /= 2) s += `<path d="M${sx} ${tip + (up ? 1 : -1) * i * 7}q1 ${up ? 7 : -7} 7 ${up ? 11 : -11}q3 ${up ? 4 : -4} 0 ${up ? 9 : -9}"/>`;
    }
    if (shape.tuplet && !c.beamed) tuplet(out, x, up ? tip - 4 : tip + 14);
    parts.push(`<g class="stem ${c.hand}" data-stem="${ids}">${s}</g>`);
  }
  return parts.join('');
}
