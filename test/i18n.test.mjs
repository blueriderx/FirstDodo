import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

globalThis.DODO_LANG = 'en';
const { EN, NATIVE, LIBRARY } = await import('../public/en.js');
const { T, nativeText } = await import('../public/i18n.js');
const { UNITS, PIECES } = await import('../public/curriculum.js');
const { SIGHT_LEVELS } = await import('../public/sight.js');

const HANGUL = /[가-힣]/;
const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const sources = fs.readdirSync(new URL('public/', root)).filter((f) => f.endsWith('.js') && f !== 'en.js').map((f) => [f, read(`public/${f}`)]);
const CALL = /\bT\('((?:[^'\\]|\\.)*)'/g;
const slots = (s) => [...new Set(s.match(/\{\d\}/g))].sort().join();

test('화면에 나오는 모든 문구에 영어가 있고, 값이 들어갈 자리가 같다', () => {
  const used = new Set(['도도', '화면 건반']);
  for (const [file, text] of sources) for (const [, raw] of text.matchAll(CALL)) {
    const key = raw.replace(/\\(.)/g, '$1');
    used.add(key);
    assert.ok(EN[key], `${file}: 영어가 없음: ${key}`);
    assert.equal(slots(EN[key]), slots(key), key);
  }
  assert.ok(used.size > 450);
  assert.deepEqual(Object.keys(EN).filter((k) => !used.has(k)), [], '쓰지 않는 번역');
  for (const [k, v] of Object.entries({ ...EN, ...NATIVE, ...LIBRARY })) assert.doesNotMatch(v, HANGUL, k);
});

test('T()로 감싸지 않은 한국어 문구가 없다', () => {
  for (const [file, text] of sources) {
    const rest = text.replace(CALL, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '')
      .replace(/throw new Error\(`.*$/gm, '').replace("'가'", '').replace("'한국어'", '').replace('|피아노|', '').replace('|트랙|', ''); // 파일 속 이름을 알아보는 정규식
    assert.deepEqual(rest.split('\n').filter((l) => HANGUL.test(l)), [], file);
  }
});

test('Rust 쪽 안내와 기본 악보 제목에도 영어가 있다', () => {
  let n = 0;
  for (const f of ['asio', 'store', 'vst', 'vst_host', 'vst_plugin', 'host_win', 'host_mac', 'host_ios', 'host_apple', 'core_audio', 'au']) {
    const code = read(`src-tauri/src/${f}.rs`).split('#[cfg(test)]')[0].replace(/\/\/.*$/gm, '');
    for (const [, s] of code.matchAll(/"((?:[^"\\]|\\.)*)"/g)) if (HANGUL.test(s)) { n++; assert.doesNotMatch(nativeText(s), HANGUL, s); }
  }
  assert.ok(n > 25);
  for (const x of JSON.parse(read('public/library/index.json'))) assert.ok(LIBRARY[x.title] && LIBRARY[x.composer], x.title);
  assert.equal(nativeText('ASIO를 열지 못해 Windows 소리로 냅니다: 출력 채널이 없습니다 (x)'), "Couldn't open ASIO, using Windows sound instead: The device has no output channels (x)");
});

test('영어로 열면 레슨·곡·읽기 단계가 모두 영어다', () => {
  assert.equal(T('{0}–{1}마디', 1, 4), 'Bars 1–4');
  assert.doesNotMatch(JSON.stringify([UNITS, SIGHT_LEVELS, PIECES]), HANGUL);
});
