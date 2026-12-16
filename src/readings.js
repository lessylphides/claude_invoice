// 한글 발음 보관함 (이 기기): 영어 품목·거래처 이름의 한글 발음을 서버에서 받아 둠 → 한글로 검색해도 나옴 (lib/reading.js)
// 장부에는 넣지 않음 (장부 형식·동기화와 무관). 인터넷이 없거나 실패하면 조용히 넘어가고 다음에 다시 받음
import { store } from './store.js';
import { auth } from './auth.js';
import { missingReadings, readingKey } from './lib/reading.js';

const KEY = 'costnote.readings';
const BATCH = 80;
let map = {};
try {
  map = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
} catch {}
let busy = false;
let stop = false; // 이번에 열려 있는 동안 서버가 못 준다고 했으면 더 묻지 않음
let timer = null;

export const readings = {
  /** { readingKey(이름): '한글 발음' } */
  get map() {
    return map;
  },
};

async function fill() {
  if (busy || stop || !auth.user || navigator.onLine === false) return;
  busy = true;
  try {
    for (let round = 0; round < 6; round++) {
      const names = missingReadings(store.purchases, map).slice(0, BATCH);
      if (!names.length) break;
      const token = await auth.accessToken();
      if (!token) break;
      const res = await fetch('./api/readings', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ names }) });
      const out = res.ok ? await res.json() : null;
      const got = out?.readings && typeof out.readings === 'object' ? Object.entries(out.readings) : [];
      for (const [name, reading] of got) map[readingKey(name)] = String(reading || '');
      if (got.length) localStorage.setItem(KEY, JSON.stringify(map));
      if (!got.length || out.pending) {
        stop = true;
        break;
      }
    }
  } catch {
    stop = true;
  } finally {
    busy = false;
  }
}

/** 장부를 불러온 뒤·매입이 바뀐 뒤 잠시 있다가 빠진 발음을 받아 옴 */
export function scheduleReadings(delay = 4000) {
  clearTimeout(timer);
  timer = setTimeout(fill, delay);
}
