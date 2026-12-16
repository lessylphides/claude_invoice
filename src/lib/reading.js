// 한글 발음으로 찾기: 영어(로마자) 품목·거래처 이름에 한글 발음을 붙여 두고, 한글로 검색해도 나오게 함
// - 발음은 서버가 만들어 계정별로 보관 (src/worker/readings.js), 앱은 이 기기에 받아 둠 (src/readings.js)
// - 비슷한 철자도 걸리게: 된소리·거센소리(ㄸ·ㅌ→ㄷ), ㅐ·ㅔ·ㅖ 를 같게 보고(떼르=테르=뗴르),
//   그래도 안 맞으면 자음만 비교(트레 드 수드 = 떼르 뒤 쉬드). 자음만 비교는 3개 이상일 때만 (엉뚱한 것이 걸리지 않게)
// 화면·서버(커넥터)에서 함께 쓰는 순수 함수

import { normKey } from './format.js';

const CHO = ['g', 'g', 'n', 'd', 'd', 'r', 'm', 'b', 'b', 's', 's', '', 'j', 'j', 'j', 'g', 'd', 'b', 'h'];
const JUNG = ['a', 'e', 'a', 'e', 'E', 'e', 'E', 'e', 'o', 'wa', 'we', 'we', 'o', 'u', 'wE', 'we', 'wi', 'u', 'y', 'yi', 'i'];
const JONG = ['', 'g', 'g', 'g', 'n', 'n', 'n', 'd', 'r', 'g', 'm', 'r', 'r', 'r', 'b', 'r', 'm', 'b', 'b', 's', 's', 'n', 'j', 'j', 'g', 'd', 'b', 'h'];
const HANGUL = /[가-힣]/;
const syl = (ch) => {
  const c = ch.charCodeAt(0) - 0xac00;
  return c < 0 || c > 11171 ? null : [CHO[Math.floor(c / 588)], JUNG[Math.floor((c % 588) / 28)], JONG[c % 28]];
};

export const hasHangul = (s) => HANGUL.test(String(s || ''));
/** 발음 보관용 열쇠 (띄어쓰기·(주)·대소문자 차이 무시) */
export const readingKey = (name) => normKey(name);

/** 한글을 소리 단위로 풀고 비슷한 소리를 같게: 떼르·테르·뗴르 → 같은 값. 한글이 아닌 글자는 소문자로 그대로 */
export function koFold(s) {
  let out = '';
  for (const ch of String(s || '').toLowerCase()) {
    const p = syl(ch);
    if (p) out += p[0] + p[1] + p[2];
    else if (/[a-z0-9]/.test(ch)) out += ch;
  }
  return out;
}

const squeeze = (s) => s.replace(/(.)\1+/g, '$1');
/** 낱말마다 자음만 (모음 버림): '떼르 뒤 쉬드' → ['dr', 'd', 'sd'] */
export function koSkeleton(s) {
  return String(s || '')
    .split(/[^가-힣]+/)
    .filter(Boolean)
    .map((w) => [...w].map((ch) => { const p = syl(ch); return p[0] + p[2]; }).join(''));
}

const UNIT_WORDS = /\b\d*\s*(ml|l|cl|g|kg|ea|box|btl|pk|pack|cpn|vat|x)\b/gi;
/** 한글 발음이 필요한 이름인지: 단위(ML·KG·BOX…)를 빼고도 로마자가 3자 이상 이어진 이름 */
export function wantsReading(name) {
  return /[A-Za-zÀ-ÿ]{3,}/.test(String(name || '').replace(UNIT_WORDS, ' '));
}

/** 한글 검색어 q 가 발음 reading 에 맞는지 */
export function readingMatches(reading, q) {
  if (!reading || !hasHangul(q)) return false;
  const fq = koFold(q);
  if (fq && koFold(reading).includes(fq)) return true;
  const sq = squeeze(koSkeleton(q).join(''));
  if (sq.length < 3) return false;
  const words = koSkeleton(reading);
  return words.some((_, i) => squeeze(words.slice(i).join('')).startsWith(sq));
}

/**
 * 이름이 검색어에 맞는지: 이름 일부(띄어쓰기 무시) · 비슷한 한글 철자 · 한글 발음
 * @param {Record<string,string>} readings { readingKey(이름): '한글 발음' }
 */
export function nameMatches(name, q, readings = {}) {
  const k = normKey(q);
  if (!k) return false;
  if (normKey(name).includes(k)) return true;
  if (!hasHangul(q)) return false;
  if (hasHangul(name) && koFold(name).includes(koFold(q))) return true;
  return readingMatches(readings[readingKey(name)], q);
}

/** 한글로 적힌 이름이 이 발음과 같은 소리인지 (자음 3개 이상이 모두 같을 때): 거래처 '떼르 뒤 쉬드' = TERRE DU SUD */
export function soundsSame(hangulName, reading) {
  if (!reading || !hasHangul(hangulName)) return false;
  const a = squeeze(koSkeleton(hangulName).join(''));
  return a.length >= 3 && a === squeeze(koSkeleton(reading).join(''));
}

/** 발음을 아직 안 받은 이름들 (품목 + 거래처, 겹치지 않게) */
export function missingReadings(purchases, readings = {}) {
  const seen = new Set();
  const out = [];
  const add = (name) => {
    const k = readingKey(name);
    if (!k || seen.has(k) || k in readings || !wantsReading(name)) return;
    seen.add(k);
    out.push(name);
  };
  for (const p of purchases || []) {
    add(p.vendor);
    for (const it of p.items || []) add(it.name);
  }
  return out;
}
