// 내장 피아노 샘플 만들기: FreePats YDP Grand Piano(SF2, CC-BY 3.0) → public/piano/*.flac + samples.json + LICENSE.txt
//   node tools/piano-samples.mjs <YDP-GrandPiano-20160804.sf2>
// 같은 폴더의 같은 이름 .txt(출처·라이선스)를 LICENSE.txt에 옮긴다. ffmpeg가 필요하다.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SF2 = process.argv[2];
if (!SF2) throw new Error('사용법: node tools/piano-samples.mjs <파일.sf2>');
const OUT = fileURLToPath(new URL('../public/piano/', import.meta.url));
// 음역별로 남길 최대 길이(초). 낮은 음은 길게 울리고 높은 음은 금방 사라진다. 메모리 예산 때문에 자른다.
const maxSeconds = (root) => Math.min(12, 10 * 2 ** ((36 - root) / 26));
// 낮은 음은 10kHz 위로 들을 것이 거의 없어 22.05kHz로 줄여 디코드 메모리를 반으로 줄인다(대신 길게 남긴다)
const rateOf = (root) => (root < 48 ? 22050 : 44100);
const FADE = 0.4; // 남긴 길이 중 끝의 이 비율을 부드럽게 줄인다(최대 2초)
// SF2의 세기 층 5개 중 97~107과 88~96은 녹음 세기가 거의 같아(v118~123, v115~119) 하나로 합친다. 메모리를 아끼려고.
const MERGE = { from: [88, 96], into: [97, 107] };

const buf = fs.readFileSync(SF2);
const chunks = {};
(function walk(off, end) {
  while (off < end) {
    const id = buf.toString('latin1', off, off + 4), size = buf.readUInt32LE(off + 4);
    if (id === 'RIFF' || id === 'LIST') walk(off + 12, off + 8 + size);
    else chunks[id] = [off + 8, size];
    off += 8 + size + (size & 1);
  }
})(0, buf.length);
const rec = (id, n, f) => Array.from({ length: chunks[id][1] / n }, (_, i) => f(chunks[id][0] + i * n));
const name = (o) => buf.toString('latin1', o, o + 20).replace(/\0.*$/s, '');
const shdr = rec('shdr', 46, (o) => ({ name: name(o), start: buf.readUInt32LE(o + 20), end: buf.readUInt32LE(o + 24), rate: buf.readUInt32LE(o + 36), pitch: buf[o + 40], corr: buf.readInt8(o + 41) }));
const gens = (id) => rec(id, 4, (o) => ({ op: buf.readUInt16LE(o), a: buf.readInt16LE(o + 2), lo: buf[o + 2], hi: buf[o + 3] }));
const bags = (id) => rec(id, 4, (o) => buf.readUInt16LE(o));
const zones = (bag, gen, from, to) => Array.from({ length: to - from }, (_, k) => {
  const g = {};
  for (let i = bag[from + k]; i < bag[from + k + 1]; i++) g[gen[i].op] = gen[i];
  return g;
});
const igen = gens('igen'), pgen = gens('pgen'), ibag = bags('ibag'), pbag = bags('pbag');
const inst = rec('inst', 22, (o) => buf.readUInt16LE(o + 20));
const phdr = rec('phdr', 38, (o) => buf.readUInt16LE(o + 24));
if (rec('pmod', 10, () => 0).length > 1 || rec('imod', 10, () => 0).length > 1) throw new Error('모듈레이터가 있다: 기본 세기 곡선만 가정했다');

// 이 변환이 아는 생성기: 17 pan(버림), 38 releaseVolEnv, 41 instrument, 43 keyRange, 44 velRange, 51 coarseTune, 52 fineTune, 53 sampleID, 58 overridingRootKey
const KNOWN = new Set([17, 38, 41, 43, 44, 51, 52, 53, 58]);
const tc = (g) => g?.a ?? 0;
const out = [];
for (const pz of zones(pbag, pgen, phdr[0], phdr[1])) {
  if (!pz[41]) continue;
  const i = pz[41].a;
  const [global, ...iz] = zones(ibag, igen, inst[i], inst[i + 1]);
  for (const g of [pz, global, ...iz]) for (const op in g) if (!KNOWN.has(+op)) throw new Error(`모르는 생성기 ${op}`);
  for (const z of iz) {
    const s = shdr[z[53].a];
    const cents = s.corr + 100 * (tc(z[51] ?? global[51]) + tc(pz[51])) + tc(z[52] ?? global[52]) + tc(pz[52]);
    const rel = tc(z[38] ?? global[38]) + tc(pz[38]);
    out.push({ vel: [pz[44].lo, pz[44].hi], key: [z[43].lo, z[43].hi], sample: z[53].a, root: (z[58]?.a ?? s.pitch) - cents / 100, release: 2 ** (rel / 1200) });
  }
}
const zonesOut = out.filter((z) => !(z.vel[0] === MERGE.from[0] && z.vel[1] === MERGE.from[1]));
for (const z of zonesOut) if (z.vel[0] === MERGE.into[0] && z.vel[1] === MERGE.into[1]) z.vel = [MERGE.from[0], MERGE.into[1]];

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const [smpl] = chunks.smpl;
let seconds = 0, bytes = 0, memory = 0;
const level = {}; // 샘플마다 어택 0.1초의 RMS(dB)
const used = [...new Set(zonesOut.map((z) => z.sample))];
for (const id of used) {
  const s = shdr[id];
  const x = new Int16Array(s.end - s.start);
  for (let i = 0; i < x.length; i++) x[i] = buf.readInt16LE(smpl + 2 * (s.start + i));
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  // 앞의 무음: -50dB를 처음 넘는 곳의 1ms 앞부터. 어택은 그 뒤라 잘리지 않는다
  let on = 0;
  while (Math.abs(x[on]) < peak * 10 ** (-50 / 20)) on++;
  const pre = Math.round(s.rate / 1000);
  const start = Math.max(0, on - pre);
  const len = Math.min(x.length - start, Math.round(maxSeconds(s.pitch) * s.rate));
  const y = x.slice(start, start + len);
  let e = 0;
  for (let i = 0; i < s.rate / 10; i++) e += y[i] ** 2;
  level[id] = 10 * Math.log10(e / (s.rate / 10));
  for (let i = 0; i < on - start; i++) y[i] = Math.round(y[i] * (i / pre));
  const fade = Math.min(Math.round(len * FADE), 2 * s.rate);
  for (let i = 0; i < fade; i++) y[len - fade + i] = Math.round(y[len - fade + i] * 0.5 * (1 + Math.cos((Math.PI * i) / fade)));
  const file = path.join(OUT, `${s.name}.flac`);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 's16le', '-ar', String(s.rate), '-ac', '1', '-i', 'pipe:0', '-ar', String(rateOf(s.pitch)), '-map_metadata', '-1', '-c:a', 'flac', '-compression_level', '12', '-y', file], { input: Buffer.from(y.buffer) });
  if (r.status !== 0) throw new Error(`ffmpeg 실패: ${r.stderr}`);
  seconds += len / s.rate;
  memory += (len / s.rate) * rateOf(s.pitch) * 4; // 같은 샘플레이트로 디코드한 float32
  bytes += fs.statSync(file).size;
}
const releases = zonesOut.map((z) => z.release);
const release = +(releases.reduce((a, b) => a + b) / releases.length).toFixed(3);
// 원본 샘플은 음마다 peak를 맞춰 두어 몇 음(예: 92~94)은 이웃보다 6dB쯤 작게 들린다.
// 같은 세기 층에서 이웃 세 구간의 중앙값에 어택 음량을 맞춘다. 층 사이 관계는 SF2의 세기 곡선을 그대로 쓴다.
for (const z of zonesOut) {
  const row = zonesOut.filter((o) => o.vel[0] === z.vel[0]).sort((p, q) => p.key[0] - q.key[0]);
  const k = row.indexOf(z);
  const near = [row[Math.max(0, k - 1)], z, row[Math.min(row.length - 1, k + 1)]].map((o) => level[o.sample]).sort((p, q) => p - q);
  z.gain = 10 ** ((near[1] - level[z.sample]) / 20);
}
const list = zonesOut.map((z) => ({ gain: +z.gain.toFixed(3), vel: z.vel, key: z.key, file: `${shdr[z.sample].name}.flac`, root: +z.root.toFixed(2), rate: rateOf(shdr[z.sample].pitch) }));
fs.writeFileSync(path.join(OUT, 'samples.json'), JSON.stringify({ release, zones: list }));

const original = fs.readFileSync(SF2.replace(/\.sf2$/i, '.txt'), 'utf8');
fs.writeFileSync(path.join(OUT, 'LICENSE.txt'), `${original.trim()}

---------------------------------------------
Changes made for this app (FirstDodo)

These files are derived from YDP-GrandPiano-20160804.sf2 (FreePats project,
CC-BY 3.0). Changes: ${used.length} of the mono samples of the "Grand Piano"
preset were extracted; leading silence was removed (from 1 ms before the first
sound); each sample was shortened to at most ${maxSeconds(21).toFixed(1)} s (bass) down to about
${maxSeconds(108).toFixed(1)} s (treble) with a fade-out over the end; the velocity
layers ${MERGE.from.join('-')} and ${MERGE.into.join('-')} were merged into one layer using the
${MERGE.into.join('-')} samples; stereo pan was dropped; samples below MIDI note 48 were
resampled to 22.05 kHz; all were converted to FLAC (lossless, 16-bit).
The key and velocity mapping in samples.json follows the original soundfont.

Converted with tools/piano-samples.mjs.
`);
console.log(`${used.length}개 샘플, ${list.length}개 구간, ${seconds.toFixed(0)}초, ${(bytes / 1e6).toFixed(1)}MB, 디코드 메모리 ${(memory / 1e6).toFixed(0)}MB`);
