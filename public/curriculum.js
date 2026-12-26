// 커리큘럼과 곡. 모든 곡은 C3~C5(25건반) 안에 들어가므로 어떤 크기의 마스터 키보드에서도 칠 수 있다.
// 곡은 저작권이 소멸한 전래·고전 선율이거나 이 프로그램을 위해 만든 연습곡이다.
import { T } from './i18n.js';
import { makePiece } from './engine.js';

const LIGHTLY_ROW_R = `G4q5 E4q3 E4h3 | F4q4 D4q2 D4h2 | C4q1 D4q2 E4q3 F4q4 | G4q5 G4q5 G4h5 |
  G4q5 E4q3 E4q3 E4q3 | F4q4 D4q2 D4h2 | C4q1 E4q3 G4q5 G4q5 | E4q3 E4q3 E4h3 |
  D4q2 D4q2 D4q2 D4q2 | D4q2 E4q3 F4h4 | E4q3 E4q3 E4q3 E4q3 | E4q3 F4q4 G4h5 |
  G4q5 E4q3 E4h3 | F4q4 D4q2 D4h2 | C4q1 E4q3 G4q5 G4q5 | E4q3 E4q3 E4h3`;

const DEFS = [
  // --- 박자 치기 (아무 건반) ---
  { id: 'tap1', title: T('박자 치기: 1박과 2박'), bpm: 72, tap: true, R: 'G4q G4q G4q G4q | G4h G4h | G4q G4q G4h | G4h G4q G4q | G4q G4q G4q G4q | G4w' },
  { id: 'tap2', title: T('박자 치기: 쉼표'), bpm: 76, tap: true, R: 'G4q G4q G4q Rq | G4q Rq G4q Rq | G4h Rh | G4q G4q Rq G4q | G4q Rq G4q G4q | G4w' },
  { id: 'tap3', title: T('박자 치기: 반 박'), bpm: 72, tap: true, R: 'G4q G4q G4q G4q | G4e G4e G4q G4e G4e G4q | G4q G4e G4e G4q G4q | G4e G4e G4e G4e G4h | G4q. G4e G4h | G4w' },

  // --- 오른손 ---
  // before: 이 곡이 먼저 나오는 레슨. 음표 읽기 전 곡은 손가락 번호를 모두 보이고, 박자 레슨 전 곡은 박자 단계가 선택이다.
  { id: 'five', title: T('다섯 손가락 산책'), before: 'beat', bpm: 80, R: 'C4q1 D4q2 E4q3 F4q4 | G4w5 | G4q5 F4q4 E4q3 D4q2 | C4w1 | C4q1 E4q3 D4q2 F4q4 | E4q3 G4q5 G4h5 | F4q4 D4q2 E4q3 D4q2 | C4w1' },
  { id: 'buns', title: T('핫 크로스 번'), note: T('영국 전래 동요'), before: 'beat', bpm: 96, R: 'E4h3 D4h2 | C4w1 | E4h3 D4h2 | C4w1 | C4q1 C4q1 C4q1 C4q1 | D4q2 D4q2 D4q2 D4q2 | E4h3 D4h2 | C4w1' },
  { id: 'plane', title: T('비행기'), note: T('미국 동요 (Mary Had a Little Lamb)'), before: 'treble', bpm: 100, R: 'E4q3 D4q2 C4q1 D4q2 | E4q3 E4q3 E4h3 | D4q2 D4q2 D4h2 | E4q3 G4q5 G4h5 | E4q3 D4q2 C4q1 D4q2 | E4q3 E4q3 E4h3 | D4q2 D4q2 E4q3 D4q2 | C4w1' },
  { id: 'ode', title: T('환희의 송가'), note: T('베토벤, 교향곡 9번'), bpm: 100, R: 'E4q3 E4q3 F4q4 G4q5 | G4q5 F4q4 E4q3 D4q2 | C4q1 C4q1 D4q2 E4q3 | E4q3 D4q2 D4h2 | E4q3 E4q3 F4q4 G4q5 | G4q5 F4q4 E4q3 D4q2 | C4q1 C4q1 D4q2 E4q3 | D4q2 C4q1 C4h1' },
  { id: 'butterfly', title: T('나비야'), note: T('독일 민요'), bpm: 104, R: LIGHTLY_ROW_R },

  // --- 왼손 ---
  { id: 'fiveL', title: T('왼손 다섯 손가락 산책'), bpm: 76, L: 'C3q5 D3q4 E3q3 F3q2 | G3w1 | G3q1 F3q2 E3q3 D3q4 | C3w5 | C3q5 E3q3 D3q4 F3q2 | E3q3 G3q1 G3h1 | F3q2 D3q4 E3q3 D3q4 | C3w5' },
  { id: 'moon', title: T('달빛 아래서 (왼손 멜로디)'), note: T('프랑스 민요'), bpm: 88, L: 'C3q5 C3q5 C3q5 D3q4 | E3h3 D3h4 | C3q5 E3q3 D3q4 D3q4 | C3w5 | C3q5 C3q5 C3q5 D3q4 | E3h3 D3h4 | C3q5 E3q3 D3q4 D3q4 | C3w5' },

  // --- 양손 ---
  { id: 'echo', title: T('주고받기'), note: T('양손 준비 연습곡'), bpm: 84,
    R: 'C4q1 D4q2 E4h3 | Rw | E4q3 F4q4 G4h5 | Rw | G4q5 F4q4 E4q3 D4q2 | Rw | E4q3 D4q2 C4h1 | C4w1',
    L: 'Rw | C3q5 D3q4 E3h3 | Rw | E3q3 F3q2 G3h1 | Rw | G3q1 F3q2 E3q3 D3q4 | Rw | C3w5' },
  { id: 'ode2', title: T('환희의 송가 (양손)'), note: T('베토벤, 교향곡 9번'), bpm: 96,
    R: 'E4q3 E4q3 F4q4 G4q5 | G4q5 F4q4 E4q3 D4q2 | C4q1 C4q1 D4q2 E4q3 | E4q.3 D4e2 D4h2 | E4q3 E4q3 F4q4 G4q5 | G4q5 F4q4 E4q3 D4q2 | C4q1 C4q1 D4q2 E4q3 | D4q.2 C4e1 C4h1',
    L: 'C3w5 | G3w1 | C3w5 | G3w1 | C3w5 | G3w1 | C3w5 | G3h1 C3h5' },
  { id: 'butterfly2', title: T('나비야 (양손)'), note: T('독일 민요'), bpm: 100, R: LIGHTLY_ROW_R,
    L: 'C3w5 | G3w1 | C3w5 | G3w1 | C3w5 | G3w1 | C3w5 | C3w5 | G3w1 | G3w1 | C3w5 | C3w5 | C3w5 | G3w1 | C3w5 | C3w5' },

  // --- 손 옮기기 ---
  { id: 'scaleR', title: T('도 장음계 (오른손)'), bpm: 84, R: 'C4q1 D4q2 E4q3 F4q1 | G4q2 A4q3 B4q4 C5q5 | C5q5 B4q4 A4q3 G4q2 | F4q1 E4q3 D4q2 C4q1 | C4w1' },
  { id: 'scaleL', title: T('도 장음계 (왼손)'), bpm: 76, L: 'C3q5 D3q4 E3q3 F3q2 | G3q1 A3q3 B3q2 C4q1 | C4q1 B3q2 A3q3 G3q1 | F3q2 E3q3 D3q4 C3q5 | C3w5' },
  { id: 'star', title: T('작은 별'), note: T('프랑스 민요'), bpm: 100,
    R: 'C4q1 C4q1 G4q4 G4q4 | A4q5 A4q5 G4h4 | F4q4 F4q4 E4q3 E4q3 | D4q2 D4q2 C4h1 | G4q5 G4q5 F4q4 F4q4 | E4q3 E4q3 D4h2 | G4q5 G4q5 F4q4 F4q4 | E4q3 E4q3 D4h2 | C4q1 C4q1 G4q4 G4q4 | A4q5 A4q5 G4h4 | F4q4 F4q4 E4q3 E4q3 | D4q2 D4q2 C4h1',
    L: 'C3w5 | F3h2 C3h5 | F3h2 C3h5 | G3h1 C3h5 | C3h5 G3h1 | C3h5 G3h1 | C3h5 G3h1 | C3h5 G3h1 | C3w5 | F3h2 C3h5 | F3h2 C3h5 | G3h1 C3h5' },
  { id: 'tap4', title: T('박자 치기: 세 박'), beats: 3, bpm: 80, tap: true, R: 'G4q G4q G4q | G4h G4q | G4q G4q G4q | G4h. | G4q Rq G4q | G4h G4q | G4q G4h | G4h.' },
  { id: 'cuckoo', title: T('뻐꾸기'), note: T('오스트리아 민요'), beats: 3, bpm: 96,
    R: 'G4q5 E4q3 Rq | G4q5 E4q3 Rq | D4q2 C4q1 D4q2 | C4h1 Rq | D4q2 D4q2 E4q3 | F4h4 D4q2 | E4q3 E4q3 F4q4 | G4h5 E4q3 | G4h5 E4q3 | G4h5 E4q3 | F4q4 E4q3 D4q2 | C4h.1',
    L: 'C3h.5 | C3h.5 | G3h.1 | C3h.5 | G3h.1 | G3h.1 | C3h.5 | C3h.5 | C3h.5 | C3h.5 | G3h.1 | C3h.5' },
  { id: 'augustin', title: T('사랑하는 아우구스틴'), note: T('오스트리아 민요'), beats: 3, bpm: 100,
    R: 'G4q.4 A4e5 G4e4 F4e3 | E4q2 C4q1 C4q1 | D4q2 Rq Rq | E4q3 C4q1 C4q1 | G4q.4 A4e5 G4e4 F4e3 | E4q2 C4q1 C4q1 | D4q2 Rq Rq | C4h.1',
    L: 'C3h.5 | C3h.5 | Rq G3q1 G3q1 | C3h.5 | C3h.5 | C3h.5 | Rq G3q1 G3q1 | C3h.5' },
  { id: 'odeD', title: T('환희의 송가 (라장조)'), note: T('같은 곡을 레에서 시작하기'), bpm: 92, key: 'D',
    R: 'F#4q3 F#4q3 G4q4 A4q5 | A4q5 G4q4 F#4q3 E4q2 | D4q1 D4q1 E4q2 F#4q3 | F#4q.3 E4e2 E4h2 | F#4q3 F#4q3 G4q4 A4q5 | A4q5 G4q4 F#4q3 E4q2 | D4q1 D4q1 E4q2 F#4q3 | E4q.2 D4e1 D4h1',
    L: 'D3w5 | A3w1 | D3w5 | A3w1 | D3w5 | A3w1 | D3w5 | A3h1 D3h5' },
  { id: 'jingle', title: T('징글벨'), note: T('J. 피어폰트, 1857'), bpm: 112,
    R: 'E4q3 E4q3 E4h3 | E4q3 E4q3 E4h3 | E4q3 G4q5 C4q.1 D4e2 | E4w3 | F4q4 F4q4 F4q.4 F4e4 | F4q4 E4q3 E4q3 E4e3 E4e3 | E4q3 D4q2 D4q2 E4q3 | D4h2 G4h5 | E4q3 E4q3 E4h3 | E4q3 E4q3 E4h3 | E4q3 G4q5 C4q.1 D4e2 | E4w3 | F4q4 F4q4 F4q.4 F4e4 | F4q4 E4q3 E4q3 E4e3 E4e3 | G4q5 G4q5 F4q4 D4q2 | C4w1',
    L: 'C3w5 | C3w5 | C3w5 | C3w5 | F3w2 | C3w5 | G3w1 | G3w1 | C3w5 | C3w5 | C3w5 | C3w5 | F3w2 | C3w5 | G3w1 | C3w5' },

  // --- 코드 ---
  { id: 'chords', title: T('세 코드 손에 익히기'), bpm: 72, L: 'C3+E3+G3w531 | C3+F3+A3w521 | C3+E3+G3w531 | D3+G3+B3w521 | C3+E3+G3w531 | C3+F3+A3w521 | D3+G3+B3w521 | C3+E3+G3w531' },
  { id: 'pop', title: T('네 코드 팝'), note: T('도–솔–라단조–파 진행 연습곡'), bpm: 84,
    R: 'E4q3 G4q5 E4h3 | D4q2 G4q5 D4h2 | C4q1 E4q3 C4h1 | F4q4 E4q3 D4h2 | E4q3 G4q5 E4h3 | D4q2 G4q5 G4h5 | F4q4 E4q3 D4h2 | C4w1',
    L: 'C3+E3+G3w531 | D3+G3+B3w521 | C3+E3+A3w531 | C3+F3+A3w521 | C3+E3+G3w531 | D3+G3+B3w521 | C3+F3+A3w521 | C3+E3+G3w531' },
  { id: 'saints', title: T('성자의 행진'), note: T('미국 흑인 영가'), bpm: 112,
    R: 'Rq C4q1 E4q3 F4q4 | G4w5 | Rq C4q1 E4q3 F4q4 | G4w5 | Rq C4q1 E4q3 F4q4 | G4h5 E4h3 | C4h1 E4h3 | D4w2 | Rq E4q3 E4q3 D4q2 | C4h.1 C4q1 | E4h3 G4q5 G4q5 | F4w4 | Rh E4q3 F4q4 | G4h5 E4h3 | C4h1 D4h2 | C4w1',
    L: 'Rw | C3+E3+G3w531 | C3+E3+G3w531 | C3+E3+G3w531 | C3+E3+G3w531 | C3+E3+G3w531 | C3+E3+G3w531 | D3+G3+B3w521 | D3+G3+B3w521 | C3+E3+G3w531 | C3+E3+G3w531 | C3+F3+A3w521 | C3+F3+A3w521 | C3+E3+G3w531 | D3+G3+B3w521 | C3+E3+G3w531' },
  { id: 'canon', title: T('캐논 (쉬운 편곡)'), note: T('파헬벨, 다장조로 옮김'), bpm: 80,
    R: 'C5h5 B4h4 | A4h3 G4h2 | F4h1 E4h3 | F4h4 D4h2 | E4q3 G4q5 D4q2 G4q5 | C4q1 E4q3 E4q3 G4q5 | F4q2 A4q4 E4q1 G4q3 | F4q1 A4q3 G4q2 B4q4 | C5h5 B4h4 | A4h3 G4h2 | F4h1 E4h3 | F4q4 E4q3 D4h2 | C4w1',
    L: 'C3h5 G3h2 | A3h1 E3h4 | F3h3 C3h5 | F3h2 G3h1 | C3h5 G3h2 | A3h1 E3h4 | F3h3 C3h5 | F3h2 G3h1 | C3h5 G3h2 | A3h1 E3h4 | F3h3 C3h5 | F3h2 G3h1 | C3w5' },

  // --- 과정 뒤의 명곡 ---
  { id: 'lullaby', title: T('브람스의 자장가'), note: T('브람스, 1868, 다장조로 옮김'), beats: 3, bpm: 80,
    R: `Rh E4e1 E4e1 | G4q.3 E4e1 E4q1 | G4q3 Rq E4e1 G4e2 | C5q5 B4q.4 A4e3 | A4q3 G4q2 D4e1 E4e2 | F4q3 D4q1 D4e1 E4e2 | F4q3 Rq D4e1 F4e2 | B4e4 A4e3 G4q2 B4q4 | C5q5 Rq C4e1 C4e1 |
      C5h5 A4e4 F4e2 | G4h3 E4e2 C4e1 | F4q2 G4q3 A4q4 | G4h3 C4e1 C4e1 | C5h5 A4e4 F4e2 | G4h3 E4e2 C4e1 | F4q4 E4q3 D4q2 | C4h.1`,
    L: `Rh Rq | C3q5 E3q3 G3q1 | C3q5 E3q3 G3q1 | C3q5 E3q3 G3q1 | C3q5 E3q3 G3q1 | D3q5 G3q2 B3q1 | D3q5 G3q2 B3q1 | D3q5 G3q2 B3q1 | C3q5 E3q3 G3q1 |
      C3q5 F3q2 A3q1 | C3q5 E3q3 G3q1 | D3q5 G3q2 B3q1 | C3q5 E3q3 G3q1 | C3q5 F3q2 A3q1 | C3q5 E3q3 G3q1 | D3q5 G3q2 B3q1 | C3+E3+G3h.531` },
  { id: 'minuet', title: T('미뉴에트'), note: T('페촐트, 다장조로 옮김'), beats: 3, bpm: 100,
    R: `G4q5 C4e1 D4e2 E4e3 F4e4 | G4q5 C4q1 C4q1 | A4q3 F4e1 G4e2 A4e3 B4e4 | C5q5 C4q1 C4q1 | F4q4 G4e5 F4e4 E4e3 D4e2 | E4q3 F4e4 E4e3 D4e2 C4e1 | B3q2 C4e1 D4e2 E4e3 C4e1 | D4h.2 |
      G4q5 C4e1 D4e2 E4e3 F4e4 | G4q5 C4q1 C4q1 | A4q3 F4e1 G4e2 A4e3 B4e4 | C5q5 C4q1 C4q1 | F4q4 G4e5 F4e4 E4e3 D4e2 | E4q3 F4e4 E4e3 D4e2 C4e1 | D4q2 E4e3 D4e2 C4e1 B3e2 | C4h.1`,
    L: `C3h5 D3q4 | E3h.3 | F3h.2 | E3h.3 | D3h.4 | C3h.5 | G3q1 E3q3 C3q5 | G3q1 G3e1 F3e2 E3e3 D3e4 |
      E3h3 D3q4 | C3q5 E3q3 C3q5 | F3h.2 | E3q3 F3e2 E3e3 D3e4 C3e5 | D3h.4 | C3h5 E3q3 | F3q2 G3q1 G3q1 | C3h.5` },
  { id: 'greensleeves', title: T('그린슬리브스'), note: T('영국 민요'), beats: 3, bpm: 120,
    R: `Rh D4q1 | F4h2 G4q3 | A4q.4 B4e5 A4q4 | G4h3 E4q1 | C4q.2 D4e3 E4q4 | F4h5 D4q3 | D4q.3 C#4e2 D4q3 | E4h4 C#4q2 | A3h1 D4q1 |
      F4h2 G4q3 | A4q.4 B4e5 A4q4 | G4h3 E4q1 | C4q.2 D4e3 E4q4 | F4q.5 E4e4 D4q3 | C#4q.2 B3e1 C#4q2 | D4h.3 | D4h3 Rq |
      C5h.5 | C5q.5 B4e4 A4q3 | G4h2 E4q1 | C4q.2 D4e3 E4q4 | F4h5 D4q3 | D4q.3 C#4e2 D4q3 | E4h4 C#4q2 | A3h1 Rq |
      C5h.5 | C5q.5 B4e4 A4q3 | G4h2 E4q1 | C4q.2 D4e3 E4q4 | F4q.5 E4e4 D4q3 | C#4q.2 B3e1 C#4q2 | D4h.3 | D4h.3`,
    L: `Rh Rq | D3q5 F3+A3h31 | D3h.5 | C3q5 E3+G3h31 | C3h.5 | D3q5 F3+A3h31 | D3h.5 | C#3q5 E3h3 | C#3h5 Rq |
      D3q5 F3+A3h31 | D3h.5 | C3q5 E3+G3h31 | C3h.5 | F3h.2 | E3h.3 | D3q5 F3+A3h31 | D3h.5 |
      F3q5 A3+C4h31 | F3h.5 | C3q5 E3+G3h31 | C3h.5 | D3q5 F3+A3h31 | D3h.5 | C#3q5 E3h3 | C#3h.5 |
      F3q5 A3+C4h31 | F3h.5 | C3q5 E3+G3h31 | C3h.5 | F3h.2 | E3h.3 | D3q5 F3+A3h31 | D3h.5` },
];

export const PIECES = Object.fromEntries(DEFS.map((d) => [d.id, makePiece(d)]));

const R5 = [60, 62, 64, 65, 67];
const L5 = [48, 50, 52, 53, 55];
export const readKeys = (hand, midis) => midis.map((m) => `read:${hand}:${m}`);

// activity: setup | find(이름→건반) | read(악보→건반) | piece
export const UNITS = [
  {
    title: T('건반과 친해지기'),
    lessons: [
      {
        id: 'map', title: T('건반 지도 그리기'), goal: T('눈으로 도를 바로 찾는다'),
        points: [
          T('의자 높이는 팔꿈치가 건반과 비슷해지게 맞추고, 손은 공을 살짝 쥔 모양으로 둥글게 둡니다.'),
          T('검은 건반은 2개, 3개씩 묶여 반복됩니다. 이 묶음이 건반의 이정표입니다.'),
          T('2개 묶음 바로 왼쪽 흰 건반이 항상 “도”입니다. 3개 묶음 바로 왼쪽은 “파”입니다.'),
        ],
        show: [48, 60, 72],
        activities: [
          { type: 'setup', title: T('가운데 도 맞추기') },
          { type: 'find', title: T('도·레·미 찾기'), pcs: [0, 2, 4] },
          { type: 'find', title: T('일곱 음 모두 찾기'), pcs: [0, 2, 4, 5, 7, 9, 11] },
        ],
      },
      {
        id: 'fingers', title: T('손가락 번호'), goal: T('악보의 숫자와 손가락을 연결한다'), figure: 'hands',
        points: [
          T('엄지가 1번, 새끼손가락이 5번입니다. 양손이 거울처럼 같습니다.'),
          T('오른손 엄지를 가운데 도에 놓고 도레미파솔에 한 손가락씩 올려 둡니다. 이 자리를 떠나지 않습니다.'),
          T('힘은 누르는 순간에만 줍니다. 어깨나 손목이 굳으면 잠깐 털고 다시 합니다.'),
        ],
        activities: [{ type: 'piece', id: 'five' }],
      },
      {
        id: 'first', title: T('첫 곡'), goal: T('세 음으로 한 곡을 끝까지 친다'),
        points: [
          T('미·레·도 세 음이면 충분합니다. 3번, 2번, 1번 손가락을 씁니다.'),
          T('먼저 듣고, 틀리지 않을 만큼 천천히 칩니다. 속도는 정확함을 따라옵니다.'),
        ],
        activities: [{ type: 'piece', id: 'buns' }],
      },
    ],
  },
  {
    title: T('박자 타기'),
    lessons: [
      {
        id: 'beat', title: T('1박, 2박, 4박'), goal: T('음의 길이를 몸으로 센다'), figure: 'values',
        points: [
          T('음 높이는 잊고 길이만 연습합니다. 아무 건반이나 하나 골라 치세요.'),
          T('“하나 둘 셋 넷”을 소리 내어 세면서 칩니다. 발로 박을 짚으면 더 좋습니다.'),
          T('긴 음은 다음 음이 올 때까지 누르고 있습니다.'),
        ],
        activities: [{ type: 'piece', id: 'tap1' }, { type: 'piece', id: 'tap2' }],
      },
      {
        id: 'plane', title: T('비행기'), goal: T('박자에 맞춰 네 음을 친다'),
        points: [
          T('아는 노래는 귀가 채점해 줍니다. 속으로 노래하며 칩니다.'),
          T('한 번 틀려도 멈추지 말고 박자를 따라가는 것이 박자 단계의 목표입니다.'),
        ],
        activities: [{ type: 'piece', id: 'plane' }],
      },
    ],
  },
  {
    title: T('악보 읽기: 오른손'),
    lessons: [
      {
        id: 'treble', title: T('높은음자리표의 다섯 음'), goal: T('악보를 보고 1초 안에 손이 간다'),
        points: [
          T('가운데 도는 오선 아래 덧줄에 걸려 있습니다. 여기서 한 칸씩 올라갈 때마다 건반도 하나씩 올라갑니다.'),
          T('하나씩 세지 말고 기준음을 외웁니다. 아래 덧줄은 도, 둘째 줄은 솔입니다.'),
          T('악보에 계이름을 적지 않습니다. 틀린 음과 느린 음은 며칠 간격으로 다시 나옵니다.'),
        ],
        activities: [{ type: 'read', title: T('도~솔 읽기'), keys: readKeys('R', R5) }, { type: 'piece', id: 'ode' }],
      },
      {
        id: 'butterfly', title: T('나비야'), goal: T('열여섯 마디를 끝까지 읽는다'),
        points: [
          T('같은 모양이 다시 나오는 마디를 먼저 찾아보세요. 실제로 외울 것은 절반도 안 됩니다.'),
          T('도–미–솔처럼 한 음씩 건너뛰는 모양을 눈에 익힙니다.'),
        ],
        activities: [{ type: 'piece', id: 'butterfly' }],
      },
    ],
  },
  {
    title: T('왼손 깨우기'),
    lessons: [
      {
        id: 'bass', title: T('낮은음자리표의 다섯 음'), goal: T('왼손 자리를 악보로 읽는다'),
        points: [
          T('왼손 새끼손가락(5번)을 가운데 도보다 한 옥타브 아래 도에 놓습니다.'),
          T('낮은음자리표의 두 점 사이 줄이 “파”입니다. 이 줄을 기준으로 읽습니다.'),
          T('왼손이 서툰 것은 정상입니다. 오른손보다 더 느리게 시작합니다.'),
        ],
        activities: [{ type: 'read', title: T('왼손 도~솔 읽기'), keys: readKeys('L', L5) }, { type: 'piece', id: 'fiveL' }],
      },
      {
        id: 'moon', title: T('왼손으로 노래하기'), goal: T('왼손으로 멜로디를 친다'),
        points: [T('네 마디가 두 번 반복됩니다. 두 번째에는 악보보다 소리에 집중해 보세요.')],
        activities: [{ type: 'piece', id: 'moon' }],
      },
    ],
  },
  {
    title: T('양손 함께'),
    lessons: [
      {
        id: 'echo', title: T('주고받기'), goal: T('두 줄 악보에서 눈을 옮긴다'),
        points: [
          T('위 줄은 오른손, 아래 줄은 왼손입니다. 세로로 같은 위치면 동시에 칩니다.'),
          T('한 손이 치는 동안 다른 손은 다음 자리에 미리 올려 둡니다.'),
        ],
        activities: [{ type: 'piece', id: 'echo' }],
      },
      {
        id: 'ode2', title: T('환희의 송가, 양손으로'), goal: T('왼손을 길게 누른 채 오른손을 친다'),
        points: [
          T('이미 아는 멜로디이므로 왼손에 신경을 쓸 여유가 있습니다.'),
          T('점4분음표는 한 박 반입니다. “하나 둘-앤”의 “앤”에 다음 음이 들어갑니다.'),
        ],
        activities: [{ type: 'piece', id: 'tap3' }, { type: 'piece', id: 'ode2' }],
      },
      {
        id: 'butterfly2', title: T('나비야, 양손으로'), goal: T('도와 솔 반주로 한 곡을 완성한다'),
        points: [T('왼손은 도와 솔 두 음뿐입니다. 바뀌는 마디를 먼저 눈으로 확인하고 시작하세요.')],
        activities: [{ type: 'piece', id: 'butterfly2' }],
      },
    ],
  },
  {
    title: T('손 옮기기와 검은 건반'),
    lessons: [
      {
        id: 'scale', title: T('도 장음계'), goal: T('엄지를 넘겨 여덟 음을 잇는다'),
        points: [
          T('오른손은 도레미(1·2·3) 다음에 엄지를 손 아래로 넘겨 파를 칩니다.'),
          T('왼손은 솔을 엄지로 친 뒤 3번 손가락을 위로 넘겨 라를 칩니다.'),
          T('팔꿈치가 들썩이지 않게 손만 미끄러지듯 옮깁니다.'),
        ],
        activities: [
          { type: 'read', title: T('라·시·높은 도 읽기'), keys: readKeys('R', [...R5, 69, 71, 72]) },
          { type: 'piece', id: 'scaleR' }, { type: 'piece', id: 'scaleL' },
        ],
      },
      {
        id: 'star', title: T('작은 별'), goal: T('다섯 음 밖으로 손을 옮긴다'),
        points: [T('숫자가 갑자기 바뀌는 곳이 손을 옮기는 곳입니다. 셋째 마디의 파를 4번으로 잡습니다.')],
        activities: [{ type: 'piece', id: 'star' }],
      },
      {
        id: 'three', title: T('셋씩 세기'), goal: T('한 마디가 세 박인 곡을 친다'),
        points: [
          T('박자표의 위 숫자 3은 한 마디가 세 박이라는 뜻입니다. “하나 둘 셋”에서 “하나”만 조금 세게 칩니다.'),
          T('점2분음표는 세 박입니다. 왼손을 마디 첫 박에 누르고 세 박을 채웁니다.'),
          T('“아우구스틴”의 셋째 마디와 일곱째 마디에서는 오른손이 쉬는 동안 왼손 엄지가 낮은 솔을 이어 칩니다.'),
        ],
        activities: [{ type: 'piece', id: 'tap4' }, { type: 'piece', id: 'cuckoo' }, { type: 'piece', id: 'augustin' }],
      },
      {
        id: 'black', title: T('조표와 검은 건반'), goal: T('같은 곡을 다른 높이에서 친다'),
        points: [
          T('악보 맨 앞의 ♯ 두 개는 “파와 도는 늘 반음 올려 치라”는 약속입니다.'),
          T('레에서 시작해도 음 사이 간격이 같으면 같은 노래가 됩니다. 파♯은 3번 손가락입니다.'),
        ],
        activities: [{ type: 'piece', id: 'odeD' }],
      },
      {
        id: 'jingle', title: T('징글벨'), goal: T('빠른 음과 양손을 함께 다룬다'),
        points: [T('다섯째~여섯째 마디의 짧은 음이 어렵습니다. 그 두 마디만 따로 연습하고 붙이세요.')],
        activities: [{ type: 'piece', id: 'jingle' }],
      },
    ],
  },
  {
    title: T('코드로 반주하기'),
    lessons: [
      {
        id: 'chords', title: T('세 코드'), goal: T('세 음을 한 번에 누른다'),
        points: [
          T('코드는 여러 음을 함께 치는 것입니다. 도미솔은 C, 파라도는 F, 솔시레는 G라고 부릅니다.'),
          T('음의 순서를 바꾸면 손을 거의 움직이지 않고 넘어갈 수 있습니다. C에서 F로 갈 때 새끼손가락은 그대로입니다.'),
          T('누르기 전에 손 모양을 먼저 만들고, 세 음을 동시에 내려놓습니다.'),
        ],
        activities: [{ type: 'piece', id: 'chords' }],
      },
      {
        id: 'pop', title: T('네 코드 팝'), goal: T('가요에 가장 흔한 진행을 익힌다'),
        points: [T('C–G–Am–F 네 코드는 수많은 가요의 뼈대입니다. 익숙해지면 자유 연주에서 멜로디를 바꿔 보세요.')],
        activities: [{ type: 'piece', id: 'pop' }],
      },
      {
        id: 'saints', title: T('성자의 행진'), goal: T('코드 반주로 신나게 친다'),
        points: [T('첫 박이 쉼표로 시작합니다. “하나”를 속으로 세고 둘째 박에 들어갑니다.')],
        activities: [{ type: 'piece', id: 'saints' }],
      },
      {
        id: 'canon', title: T('캐논'), goal: T('양손이 모두 움직이는 곡을 완성한다'),
        points: [
          T('왼손 여덟 음이 세 번 반복됩니다. 왼손을 안 보고 칠 수 있을 때 합치세요.'),
          T('음과 음 사이가 끊기지 않게, 다음 음을 누른 뒤 앞 음을 뗍니다.'),
        ],
        activities: [{ type: 'piece', id: 'canon' }],
      },
    ],
  },
  {
    title: T('명곡으로 한 걸음 더'),
    lessons: [
      {
        id: 'lullaby', title: T('브람스의 자장가'), goal: T('펼친 코드로 부드럽게 반주한다'),
        points: [
          T('왼손은 코드의 세 음을 한 음씩 펼쳐 칩니다. 손 모양은 코드 레슨에서 익힌 그대로입니다.'),
          T('노래가 셋째 박에서 시작합니다. “하나 둘”을 세고 들어갑니다.'),
          T('왼손이 멜로디보다 크지 않게, 그네처럼 고르게 칩니다.'),
        ],
        activities: [{ type: 'piece', id: 'lullaby' }],
      },
      {
        id: 'minuet', title: T('미뉴에트'), goal: T('두 손이 서로 다른 선율을 친다'),
        points: [
          T('왼손도 반주가 아니라 또 하나의 선율입니다. 왼손만 쳐도 노래가 되게 해 보세요.'),
          T('아홉째~열넷째 마디의 오른손은 처음 여섯 마디와 같습니다. 새로 익힐 마디는 생각보다 적습니다.'),
          T('일곱째 마디에서는 2번 손가락이 엄지 위로 넘어가 시를 칩니다.'),
        ],
        activities: [{ type: 'piece', id: 'minuet' }],
      },
      {
        id: 'greensleeves', title: T('그린슬리브스'), goal: T('레를 중심으로 한 어두운 분위기를 낸다'),
        points: [
          T('검은 건반은 도♯ 하나뿐입니다. 오른손은 2번, 왼손은 5번으로 칩니다.'),
          T('길지만 같은 모양이 되풀이됩니다. “마디 고르기”로 여덟 마디쯤씩 나눠 익히세요.'),
          T('왼손은 낮은 음을 짚은 뒤 나머지 두 음을 가볍게 얹습니다.'),
        ],
        activities: [{ type: 'piece', id: 'greensleeves' }],
      },
    ],
  },
];
export const LESSONS = UNITS.flatMap((u) => u.lessons);
