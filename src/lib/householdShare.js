// 개인 사용 품목 → 가계부로 보내기: 영수증 한 장에서 '개인'으로 뺀 품목을 가계부 앱이 읽을 형식으로
// - 영수증 전체 할인(음수 금액 줄: 멤버십 할인 등)은 매장·개인 품목 금액 비율로 나눠 개인 몫만 보냄
// - 매장 장부에는 개인 품목이 들어가지 않고, 전체 할인 줄도 매장 몫만 남김 (adjustStoreDiscounts)
// 화면·서버에서 함께 쓰는 순수 함수 (단위 테스트로 검증)

const int = (v) => Math.round(Number(v) || 0);
const gross = (it) => {
  const q = Number(it.qty) || 1;
  const up = Number(it.unitPrice);
  return Number.isFinite(up) && up > 0 ? Math.round(q * up) : int(it.amount) + int(it.discount);
};
/** 영수증 전체 할인 줄 (어느 상품에도 안 붙은 음수 금액) */
export const isReceiptDiscount = (it) => int(it.amount) < 0;

/** 개인 몫의 영수증 전체 할인 (양수): 전체 할인 × 개인 금액 ÷ (매장 + 개인 금액) */
export function personalDiscountShare(storeItems, personalItems) {
  const disc = -storeItems.filter(isReceiptDiscount).reduce((t, i) => t + int(i.amount), 0);
  if (!disc) return 0;
  const net = (list) => list.filter((i) => !isReceiptDiscount(i)).reduce((t, i) => t + Math.max(0, int(i.amount)), 0);
  const mine = net(personalItems);
  const all = net(storeItems) + mine;
  return all ? Math.round((disc * mine) / all) : 0;
}

/** 매장 장부에 남길 전체 할인 줄: 개인 몫만큼 줄임 (여러 줄이면 금액 비율로) */
export function adjustStoreDiscounts(storeItems, personalShare) {
  if (!personalShare) return storeItems;
  const discs = storeItems.filter(isReceiptDiscount);
  const total = -discs.reduce((t, i) => t + int(i.amount), 0);
  if (!total) return storeItems;
  let left = personalShare;
  return storeItems.map((it) => {
    if (!isReceiptDiscount(it)) return it;
    const last = it === discs.at(-1);
    const cut = last ? left : Math.round((personalShare * -int(it.amount)) / total);
    left -= cut;
    const amount = int(it.amount) + cut;
    return { ...it, amount, unitPrice: Math.round(amount / (Number(it.qty) || 1)) };
  });
}

/** 결제 시각을 두 자리 시 HH:MM 으로 ('9:05' → '09:05'). 가계부는 HH:MM 만 받음. 시각이 아니면 null */
export const hhmm = (v) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim());
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
};

const PAY = { card: 'card', receipt: 'cash', tax: 'transfer' };

/**
 * 가계부로 보낼 내용 (v1, 가계부 앱과 맞춘 규칙)
 * - items[].amount = 품목 할인을 뺀 금액, items[].discount = 품목 할인
 * - items[].net_amount = amount − 그 품목 몫의 영수증 전체 할인 (금액 비율로 나눔, 끝수는 마지막 품목)
 * - receipt_discount = Σ(amount − net_amount), total_amount = Σ net_amount (Σamount − receipt_discount = total_amount)
 * - receipt_total = 원래 영수증 전체 결제액 (일부만 보냈다는 표시용)
 * @param {{date, vendor, payType, docNo?, docTime?}} p 영수증 (매입 초안)
 * @param {Array} storeItems 매장 장부에 남는 품목 (영수증 전체 할인 줄 포함)
 * @param {Array} personalItems 개인으로 뺀 품목
 */
export function buildHouseholdShare(p, storeItems, personalItems) {
  const list = personalItems.filter((it) => String(it.name || '').trim() && !isReceiptDiscount(it));
  const share = personalDiscountShare(storeItems, personalItems);
  const base = list.reduce((t, it) => t + Math.max(0, int(it.amount)), 0);
  let left = share;
  const items = list.map((it, i) => {
    const vu = it.packUnit === 'ml' || it.packUnit === 'g' ? it.packUnit : null;
    const amount = int(it.amount);
    const cut = i === list.length - 1 ? left : base ? Math.round((share * Math.max(0, amount)) / base) : 0;
    left -= cut;
    return {
      raw_name: String(it.name).trim().slice(0, 120),
      quantity: Number(it.qty) || 1,
      unit: String(it.unit || '').trim() || null,
      volume: vu && Number(it.packSize) ? Number(it.packSize) : null,
      volume_unit: vu,
      unit_price: Number(it.unitPrice) > 0 ? int(it.unitPrice) : null,
      discount: Math.max(0, gross(it) - amount),
      amount,
      net_amount: amount - cut,
    };
  });
  const all = [...storeItems, ...personalItems].reduce((t, it) => t + int(it.amount), 0);
  return {
    v: 1,
    spent_on: p.date,
    paid_at: hhmm(p.docTime),
    store_name: String(p.vendor || '').trim().slice(0, 80),
    payment_method: PAY[p.payType] || 'card',
    card_issuer: null,
    approval_no: String(p.docNo || '').trim() || null,
    receipt_discount: items.reduce((t, i) => t + (i.amount - i.net_amount), 0),
    total_amount: items.reduce((t, i) => t + i.net_amount, 0),
    receipt_total: all,
    sender: '코스트노트',
    items,
  };
}

/** 서버에서 받은 내용 정리 (모양·크기 확인, 모르는 칸은 버림). 틀리면 null */
export function cleanHouseholdShare(raw) {
  const r = raw && typeof raw === 'object' ? raw : null;
  if (!r || r.v !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(String(r.spent_on)) || !Array.isArray(r.items) || !r.items.length || r.items.length > 100) return null;
  const s = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    v: 1,
    spent_on: r.spent_on,
    paid_at: hhmm(r.paid_at),
    store_name: s(r.store_name, 80) || '',
    payment_method: ['card', 'cash', 'transfer'].includes(r.payment_method) ? r.payment_method : 'card',
    card_issuer: s(r.card_issuer, 40),
    approval_no: s(r.approval_no, 40),
    receipt_discount: int(r.receipt_discount),
    total_amount: int(r.total_amount),
    receipt_total: r.receipt_total == null ? null : int(r.receipt_total),
    sender: s(r.sender, 40),
    items: r.items.map((i) => ({
      raw_name: s(i?.raw_name, 120) || '',
      quantity: num(i?.quantity) ?? 1,
      unit: s(i?.unit, 20),
      volume: num(i?.volume),
      volume_unit: i?.volume_unit === 'ml' || i?.volume_unit === 'g' ? i.volume_unit : null,
      unit_price: num(i?.unit_price) == null ? null : int(i.unit_price),
      discount: int(i?.discount),
      amount: int(i?.amount),
      net_amount: int(i?.net_amount),
    })),
  };
}
