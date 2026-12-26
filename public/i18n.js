// 화면 언어. 한국어 문구가 곧 열쇠이고, 영어는 en.js에서 찾는다: T('마지막 연습 {0}', 날짜)
// 레슨과 단계 이름은 모듈을 읽을 때 한 번 정해지므로, 언어를 바꾸면 화면을 새로 연다.
import { EN, NATIVE, LIBRARY } from './en.js';

const KEY = 'lang';
const saved = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
export const lang = globalThis.DODO_LANG // 테스트에서 정하는 값
  ?? (typeof document === 'undefined' ? 'ko' : saved() ?? (navigator.language.startsWith('ko') ? 'ko' : 'en'));
export const setLang = (value) => localStorage.setItem(KEY, value);

export function T(text, ...values) {
  const s = lang === 'en' ? EN[text] ?? text : text;
  return s.replace(/\{(\d)\}/g, (_, i) => values[i]);
}
// 기본 악보의 제목과 작곡가
export const libraryText = (text) => (lang === 'en' ? LIBRARY[text] ?? text : text);
// Rust 쪽이 보낸 한국어 안내. 뒤에 붙는 장치·시스템 메시지는 그대로 둔다.
export function nativeText(text) {
  if (lang !== 'en') return text;
  const key = Object.keys(NATIVE).filter((k) => text.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  if (!key) return text;
  const rest = text.slice(key.length);
  return NATIVE[key] + (rest.startsWith(': ') ? `: ${nativeText(rest.slice(2))}` : rest);
}
if (typeof document !== 'undefined') document.documentElement.lang = lang;
