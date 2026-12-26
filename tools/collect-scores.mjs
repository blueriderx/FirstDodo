// 기본 악보 수집: Mutopia Project에서 "Public Domain"으로 표시된 피아노 악보(MIDI)만 받는다.
//   node tools/collect-scores.mjs --check   주소와 크기만 확인 (받지 않음)
//   node tools/collect-scores.mjs           받아서 public/library 에 넣고 목록을 만든다
import fs from 'node:fs/promises';
import { parseScore, suggestHands, buildSong } from '../public/importer.js';
import { difficulty, difficultyValue } from '../public/engine.js';

const SITE = 'https://www.mutopiaproject.org';
const OUT = new URL('../public/library/', import.meta.url);
const listing = (c) => `${SITE}/cgibin/make-table.cgi?Composer=${c}`;
const piece = (id) => `${SITE}/cgibin/piece-info.cgi?id=${id}`;

const BURG = [[202, '순진한 마음 (La Candeur)'], [203, '아라베스크'], [218, '목가'], [0, '작은 모임'], [0, '천진난만'], [0, '진보'], [0, '맑은 시냇물'], [0, '우아함'], [0, '사냥'], [0, '연약한 꽃'], [222, '할미새'], [223, '이별'], [224, '위로'], [225, '스티리아의 춤'], [227, '발라드'], [228, '달콤한 슬픔'], [229, '수다쟁이'], [230, '걱정']];
const CZERNY = [2146, 2147, 2148, 2149, 2150, 2151, 2152, 2153, 2154, 2177];
const n2 = (n) => String(n).padStart(2, '0');
const bach = (dir, id, title) => ({ path: `BachJS/${dir}`, composer: 'J. S. 바흐 음악수첩', title, page: piece(id) });
const LIST = [
  ...CZERNY.map((id, i) => ({ path: `CzernyC/O840/op840-${i + 1}/op840-${i + 1}`, composer: '체르니', title: `선율 연습곡 Op. 840 ${i + 1}번`, page: piece(id) })),
  ...BURG.map(([id, t], i) => ({ path: `BurgmullerJFF/O100/25EF-${n2(i + 1)}/25EF-${n2(i + 1)}`, composer: '부르크뮐러', title: `25개의 쉬운 연습곡 ${i + 1}번: ${t}`, page: id ? piece(id) : listing('BurgmullerJFF') })),
  bach('BWVAnh113/anna-magdalena-03/anna-magdalena-03', 74, '미뉴에트 BWV Anh. 113'),
  bach('BWVAnh114/anna-magdalena-04/anna-magdalena-04', 75, '미뉴에트 BWV Anh. 114'),
  bach('BWVAnh115/anna-magdalena-05/anna-magdalena-05', 76, '미뉴에트 BWV Anh. 115'),
  bach('BWVAnh116/anna-magdalena-07/anna-magdalena-07', 77, '미뉴에트 BWV Anh. 116'),
  bach('BWVAnh118/BWV-118/BWV-118', 1014, '미뉴에트 BWV Anh. 118'),
  bach('BWVAnh120/BWV-120/BWV-120', 1612, '미뉴에트 BWV Anh. 120'),
  bach('BWVAnh121/BWV-121/BWV-121', 1613, '미뉴에트 BWV Anh. 121'),
  bach('BWVAnh126/anna-magdalena-22/anna-magdalena-22', 79, '뮈제트 BWV Anh. 126'),
  { path: 'BachJS/BWV846/wtk1-prelude1/wtk1-prelude1', composer: 'J. S. 바흐', title: '평균율 1권 전주곡 1번', page: piece(5) },
  { path: 'MozartWA/KV2/menuet_k2/menuet_k2', composer: '모차르트', title: '미뉴에트 KV 2', page: piece(1770) },
  { path: 'BeethovenLv/WoO82/menuett_WoO82/menuett_WoO82', composer: '베토벤', title: '미뉴에트 WoO 82', page: piece(904) },
  { path: 'BeethovenLv/WoO59/fur_Elise_WoO59/fur_Elise_WoO59', composer: '베토벤', title: '엘리제를 위하여', page: piece(931) },
  { path: 'TchaikovskyPI/O39/01MorningPrayer/01MorningPrayer', composer: '차이콥스키', title: '어린이 앨범: 아침 기도', page: piece(2032) },
  { path: 'TchaikovskyPI/O39/05MarchOfTheWoodenSoldiers/05MarchOfTheWoodenSoldiers', composer: '차이콥스키', title: '어린이 앨범: 나무 병정의 행진', page: piece(1806) },
  { path: 'TchaikovskyPI/O39/16OldFrenchSong/16OldFrenchSong', composer: '차이콥스키', title: '어린이 앨범: 옛 프랑스 노래', page: piece(2080) },
  ...[37, 38, 39].map((id, i) => ({ path: `SatieE/gymnopedie_${i + 1}/gymnopedie_${i + 1}`, composer: '에릭 사티', title: `짐노페디 ${i + 1}번`, page: piece(id) })),
];

const checkOnly = process.argv.includes('--check');
const index = [];
let total = 0;
const failed = [];
for (const x of LIST) {
  const url = `${SITE}/ftp/${x.path}.mid`;
  const file = x.path.split('/').pop().toLowerCase().replace(/[^a-z0-9-]/g, '-') + '.mid';
  let have = null;
  try {
    // 이미 받은 악보는 다시 받지 않고 목록만 새로 만든다
    have = checkOnly ? null : await fs.readFile(new URL(file, OUT)).catch(() => null);
    const r = have ? new Response(have) : await fetch(url, { method: checkOnly ? 'HEAD' : 'GET', signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    if (checkOnly) { total += Number(r.headers.get('content-length')); continue; }
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (bytes.length > 200_000 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'MThd') throw new Error('MIDI 파일이 아님');
    const parsed = await parseScore(bytes, file); // 앱이 실제로 읽을 수 있는 것만 넣는다
    const { song } = buildSong(parsed, suggestHands(parsed), { id: 'song-check' });
    if (!have) await fs.writeFile(new URL(file, OUT), bytes);
    total += bytes.length;
    index.push({ file, title: x.title, composer: x.composer, level: difficulty(song), value: difficultyValue(song), source: 'Mutopia Project', license: 'Public Domain', page: x.page });
  } catch (e) { failed.push(`${x.title}: ${e.message}`); }
  if (!have) await new Promise((r) => setTimeout(r, 250)); // 무료 서버에 부담을 주지 않는다
}
if (!checkOnly) {
  index.sort((a, b) => a.value - b.value); // 쉬운 곡부터
  for (const x of index) delete x.value;
  await fs.writeFile(new URL('index.json', OUT), JSON.stringify(index, null, 1));
}
console.log(`${LIST.length}곡 중 ${LIST.length - failed.length}곡 ${checkOnly ? '확인' : '저장'}, 합계 ${(total / 1024).toFixed(0)}KB`);
for (const f of failed) console.log('실패', f);
