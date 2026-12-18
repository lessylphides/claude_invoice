// 단가 확인: 저장하려는 품목의 단가가 같은 품목의 지난 매입 단가와 너무 다르면 알려 줌 (잘못 읽거나 잘못 적은 단가가 원가율을 흔들지 않게)
// - 비교 대상: 같은 품목(묶인 이름 포함)의 가장 최근 매입 한 건 (지금 고치는 영수증은 빼고)
// - 둘 다 1개 용량이 있고 단위가 같으면 용량당 단가(1g·1ml당)로, 아니면 1개 단가로 비교
// - 지난번의 1.5배를 넘거나 0.6배에 못 미치면 확인 필요 (50% 넘게 오름 / 40% 넘게 내림)
import { netUnitPrice } from './model.js';

export const PRICE_UP = 1.5;
export const PRICE_DOWN = 0.6;

/**
 * @param {Array} items 저장하려는 품목들
 * @param {(name:string)=>Array<{item, purchase, date, price}>} historyOf 같은 품목의 매입 기록 (최근 순)
 * @param {{exceptId?: string}} opts exceptId: 지금 고치는 영수증 id
 * @returns {Array<{id, name, price, prev, prevDate, ratio, perUnit: ''|'g'|'ml'|…}>}
 */
export function priceWarnings(items, historyOf, { exceptId = null } = {}) {
  const out = [];
  for (const it of items || []) {
    const price = netUnitPrice(it);
    if (!(price > 0) || !String(it.name || '').trim()) continue;
    const last = (historyOf(it.name) || []).find((r) => r.purchase?.id !== exceptId && r.price > 0);
    if (!last) continue;
    const a = Number(it.packSize) || 0;
    const b = Number(last.item.packSize) || 0;
    const per = a && b && (it.packUnit || '') === (last.item.packUnit || '');
    const ratio = per ? price / a / (last.price / b) : price / last.price;
    if (ratio > PRICE_UP || ratio < PRICE_DOWN)
      out.push({ id: it.id, name: String(it.name).trim(), price, prev: per ? Math.round((last.price / b) * a) : last.price, prevDate: last.date, ratio, perUnit: per && a !== b ? it.packUnit : '' });
  }
  return out;
}

/** 같은 경고를 이미 확인했는지 가리는 값 (품목·단가·용량이 그대로면 같은 값) */
export const warningsKey = (list) => list.map((w) => `${w.id}:${w.price}:${w.prev}`).join('|');

/** '4.0배', '−70%' 처럼 차이를 짧게 */
export function ratioText(ratio) {
  if (ratio >= 2) return `${(Math.round(ratio * 10) / 10).toLocaleString('ko-KR')}배`;
  const pct = Math.round((ratio - 1) * 100);
  return `${pct > 0 ? '+' : '−'}${Math.abs(pct)}%`;
}
