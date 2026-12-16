// 거래처 기본 결제 구분: 세금계산서로 거래하는 거래처는 다음 매입도 세금계산서로 미리 체크
// 그 거래처의 가장 최근 매입(결제 구분이 정해진 것)이 세금계산서일 때만. 카드·지출증빙은 영수증에 적혀 있어 인식으로 정해지므로 따라가지 않음
// 화면(영수증 확인)·커넥터(add_purchase)에서 함께 쓰는 순수 함수

import { normKey } from './format.js';

/**
 * @param {Array} purchases 장부의 매입들
 * @param {string} vendor 새 매입의 거래처 이름 (띄어쓰기·(주) 차이는 같은 거래처로 봄)
 * @returns {'tax'|''} 미리 체크할 결제 구분 (없으면 '')
 */
export function vendorDefaultPay(purchases, vendor) {
  const key = normKey(vendor);
  if (!key) return '';
  let last = null;
  for (const p of purchases || []) {
    if (!p.payType || normKey(p.vendor) !== key) continue;
    if (!last || p.date > last.date || (p.date === last.date && (p.createdAt || 0) > (last.createdAt || 0))) last = p;
  }
  return last?.payType === 'tax' ? 'tax' : '';
}
