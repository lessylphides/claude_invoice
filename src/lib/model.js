// 데이터 모델: 형식 정리(sanitize), 계산 규칙, 저장 형식 버전 관리(migrate)
// DOM 을 쓰지 않는 순수 함수만 둡니다 → 단위 테스트로 검증합니다.
//
// purchase = {
//   id, date: 'YYYY-MM-DD', vendor,
//   payType: 'tax' | 'card' | 'receipt' | '',   // 세금계산서 / 카드 / 지출증빙(현금영수증) / 미지정
//   taxIssued: boolean,              // 세금계산서 발행 받았는지 (payType 이 tax 일 때만 의미)
//   items: [{ id, name, category, qty, unit,
//             unitPrice,             // 할인 전 정가 단가
//             discount,              // 이 품목에 붙은 쿠폰·할인 금액 (양수)
//             amount,                // 실제 지불 금액 = qty×unitPrice - discount
//             packSize, packUnit }], // 수량 1개의 용량, 예: 700 'ml' / 7 '개'. 원가 계산에 사용
//   docNo, docTime,                  // 영수증 인식으로 읽은 승인번호·전표번호와 결제 시각 (같은 영수증인지 가릴 때, 없으면 '')
//   memo, createdAt
// }
// menu = { id, name, price(잔 판매가), bottlePrice(보틀 판매가, 0=보틀 안 팜), category(메뉴 분류, ''=미분류), createdAt,
//          ingredients: [ { id, type:'item', itemName, packSize, unit, use }   // 매입 품목: 1개(packSize) 중 use 만큼
//                       | { id, type:'manual', name, cost } ] }              // 영수증에 없는 재료: 1잔당 원가
// costTarget = { history: [{ value, at:'YYYY-MM-DD', note? }] }  마지막 항목이 현재 목표 원가율
// menuCategories = ['커피', '위스키', ...]  원가 탭의 메뉴 분류 (이 순서대로 보여줌)
// minMargins = { '위스키': [{ value: 12000, bottle: 80000, at:'YYYY-MM-DD' }, ...] }  분류별 최소 마진 변경 기록.
//              value: 잔 하나에 최소 남길 돈, bottle: 보틀 하나에 최소 남길 돈. 마지막 항목이 현재 값, 0 이면 설정 안 함
// itemLinks = { 묶인이름키: '대표 이름' }, itemNotSame = ['키A|키B']  같은 품목 묶기 (lib/itemLinks.js)

import { sanitizeOps, INVEST_CATEGORIES, OPEX_CATEGORY, ENTERTAIN_CATEGORY, TEAM_MEAL_CATEGORY } from './ops.js';
import { repairOrphanLinks } from './itemRename.js';
import { isYmd, todayStr, uid } from './format.js';
import { sanitizeLinks, sanitizeNotSame } from './itemLinks.js';

export const DATA_VERSION = 10; // 10: 회식비 매입 분류, 9: 접대비 매입 분류 (재료·운영비가 아닌 사업자 지출), 8: 광고·운영비 매입 분류 (광고비는 재료가 아닌 운영비), 3: 메뉴 분류, 4: 분류별 최소 마진, 5: 같은 품목 묶기, 6: 보틀 판매가(menu.bottlePrice)·보틀 최소 마진, 7: 운영비·투자 회수(ops)·투자 매입 분류

export const DEFAULT_MENU_CATEGORIES = ['커피', '위스키', '칵테일', '맥주', '티', '디저트'];
export const UNCATEGORIZED = '미분류';
const RESERVED_MENU_CATEGORIES = ['전체', UNCATEGORIZED];

export const DEFAULT_CATEGORIES = ['채소·과일', '육류', '수산물', '곡물·가공식품', '유제품·계란', '양념·소스', '주류·음료', '포장·소모품', '공산품·비품', '비품·집기', '시설·장비', '광고·운영비', '접대비', '회식비', '기타'];

// 용량 단위: 마시는 것은 ml, 무게는 g, 조각·낱개로 나눠 쓰는 것(케이크 7조각)은 개, 묶음 속 병(맥주 24병)은 병
export const PACK_UNITS = ['ml', 'g', '개', '병'];

export const DEFAULT_TARGET = 25;

const toNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const nonNeg = (v) => Math.max(0, toNum(v));
const str = (v) => String(v ?? '').trim();
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []); // null 등 깨진 항목은 버림

/**
 * 날짜 정리: 올바른 날짜는 그대로, '2026-02-30' 처럼 모양은 맞는데 없는 날은 그달 마지막 날로
 * (그달 합계에 그대로 남도록), 알아볼 수 없으면 오늘.
 */
export function normalizeDate(s) {
  if (isYmd(s)) return s;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ''));
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (mo >= 1 && mo <= 12 && d >= 1) {
      const last = new Date(y, mo, 0).getDate();
      return `${m[1]}-${m[2]}-${String(Math.min(d, last)).padStart(2, '0')}`;
    }
  }
  return todayStr();
}

/** 수량×정가-할인 (수량이나 단가가 없으면 null: 금액을 직접 적은 경우) */
export function itemAmount(qty, unitPrice, discount = 0) {
  const gross = toNum(qty) * toNum(unitPrice);
  return gross ? Math.round(gross - nonNeg(discount)) : null;
}

/** 할인을 반영한 1개당 실제 단가 */
export function netUnitPrice(i) {
  const qty = toNum(i.qty);
  const amount = toNum(i.amount);
  if (qty) return Math.round(amount / qty);
  return amount || toNum(i.unitPrice);
}

export const purchaseTotal = (p) => p.items.reduce((s, i) => s + toNum(i.amount), 0);

/**
 * 품목 이름에서 용량 추정: '몽키숄더700ML' → 700 ml, '휘핑크림 2L' → 2000 ml, '블루베리510G' → 510 g
 * 낱개 용량 × 개수 묶음이면 전체 양: '서울우유 1L×12' → 12000 ml, '생수500ml*20' → 10000 ml
 */
export function guessPack(name) {
  const s = String(name ?? '').replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  // 단위 뒤에 다른 글자가 붙으면 단위가 아님(예: 5Lemon). 단, 묶음 표시 X(330MLX24)는 허용
  const all = [...s.matchAll(/(\d+(?:\.\d+)?)\s*(ml|l|kg|g)(?![a-wyz])(?:\s*[x×*]\s*(\d+)(?!\s*(?:ml|l|kg|g)))?/gi)];
  if (!all.length) return null;
  const [, n, u, times] = all.at(-1);
  const v = Number(n) * (Number(times) > 1 ? Number(times) : 1);
  const unit = u.toLowerCase();
  if (!v) return null;
  if (unit === 'l') return { packSize: v * 1000, packUnit: 'ml' };
  if (unit === 'kg') return { packSize: v * 1000, packUnit: 'g' };
  return { packSize: v, packUnit: unit };
}

/**
 * 묶음(박스) 매입인지: 이번 용량이 예전 낱개 용량의 정수배(2배 이상)이고 단위가 같으면 true
 * 예) 예전 1000ml(1병), 이번 12000ml(1박스) → 박스로 산 것이므로 이번 용량을 그대로 씀
 */
export function isBulkOf(spec, prev) {
  const a = Number(spec?.packSize) || 0;
  const b = Number(prev?.packSize) || 0;
  if (!a || !b || a <= b || (spec.packUnit || '') !== (prev.packUnit || '')) return false;
  return Math.abs(a / b - Math.round(a / b)) < 1e-6 && Math.round(a / b) >= 2;
}

export function sanitizeItem(raw) {
  const i = obj(raw);
  const qty = toNum(i.qty);
  const unitPrice = toNum(i.unitPrice);
  const discount = Math.round(nonNeg(i.discount));
  let amount = toNum(i.amount);
  if (!amount) amount = itemAmount(qty, unitPrice, discount) ?? 0;
  const packSize = nonNeg(i.packSize);
  return {
    id: i.id || uid(),
    name: str(i.name) || '(품목명 없음)',
    category: str(i.category) || '기타',
    qty,
    unit: str(i.unit),
    unitPrice,
    discount,
    amount: Math.round(amount),
    packSize,
    packUnit: packSize ? str(i.packUnit) : '',
  };
}

export function sanitizePurchase(raw) {
  const p = obj(raw);
  const payType = ['tax', 'card', 'receipt'].includes(p.payType) ? p.payType : '';
  return {
    id: p.id || uid(),
    date: normalizeDate(p.date),
    vendor: str(p.vendor) || '(거래처 미상)',
    payType,
    taxIssued: payType === 'tax' && !!p.taxIssued,
    items: list(p.items).map(sanitizeItem),
    docNo: String(p.docNo ?? '').replace(/[^0-9A-Za-z\-]/g, '').slice(0, 40),
    docTime: /^\d{1,2}:\d{2}(:\d{2})?$/.test(String(p.docTime ?? '').trim()) ? String(p.docTime).trim().slice(0, 5) : '',
    memo: String(p.memo ?? ''),
    createdAt: toNum(p.createdAt) || Date.now(),
  };
}

export function sanitizeIngredient(raw) {
  const g = obj(raw);
  if (g.type === 'manual') return { id: g.id || uid(), type: 'manual', name: str(g.name) || '기타 재료', cost: nonNeg(g.cost) };
  return { id: g.id || uid(), type: 'item', itemName: str(g.itemName), packSize: nonNeg(g.packSize), unit: str(g.unit), use: nonNeg(g.use) };
}

export function sanitizeMenu(raw) {
  const m = obj(raw);
  return {
    id: m.id || uid(),
    name: str(m.name) || '(이름 없음)',
    price: Math.round(nonNeg(m.price)),
    bottlePrice: Math.round(nonNeg(m.bottlePrice)),
    category: RESERVED_MENU_CATEGORIES.includes(str(m.category)) ? '' : str(m.category),
    ingredients: list(m.ingredients).map(sanitizeIngredient).filter((g) => g.type === 'manual' || g.itemName),
    createdAt: toNum(m.createdAt) || Date.now(),
  };
}

const validTarget = (v) => Number.isFinite(v) && v > 0 && v < 100;

export function sanitizeCostTarget(ct) {
  const history = (Array.isArray(ct?.history) ? ct.history : [])
    .map((h) => ({ value: Math.round(toNum(h?.value) * 10) / 10, at: isYmd(h?.at) ? h.at : todayStr(), ...(h?.note ? { note: String(h.note) } : {}) }))
    .filter((h) => validTarget(h.value));
  return { history: history.length ? history : [{ value: DEFAULT_TARGET, at: todayStr(), note: '기본값' }] };
}

/** 메뉴 분류 목록: 앞뒤 공백·빈 이름·중복·예약어(전체, 미분류) 제거. 비워 둘 수도 있음 */
export function sanitizeMenuCategories(names) {
  return [...new Set((Array.isArray(names) ? names : []).map(str).filter((n) => n && !RESERVED_MENU_CATEGORIES.includes(n)))];
}

export function sanitizeCategories(list) {
  const clean = [...new Set((Array.isArray(list) ? list : []).map(str).filter(Boolean))];
  if (!clean.length) return DEFAULT_CATEGORIES.slice();
  if (!clean.includes('기타')) clean.push('기타');
  return clean;
}

/**
 * 저장된(또는 백업 파일의) 데이터를 현재 형식으로 맞춤.
 * - v1(버전 표시 없음): 원가 데이터·용량 필드가 없을 수 있음 → 기본값 채움
 * 앞으로 형식이 바뀌면 여기에 단계별 변환을 추가합니다.
 * @param {{trusted?: boolean}} opts trusted=true: 이 앱이 저장한 데이터 (현재 형식이면 빠르게 통과)
 */
/** 저장된 데이터 정리 + 대표 이름이 사라진 품목 묶음 정리 */
export function migrate(raw, opts) {
  const d = migrateData(raw, opts);
  repairOrphanLinks(d);
  return d;
}

function migrateData(raw, { trusted = false } = {}) {
  const d = raw && typeof raw === 'object' ? raw : {};
  // 이 앱이 직접 저장한 현재 형식이면 품목 하나하나를 다시 정리하지 않음 (시작을 빠르게).
  // 백업 파일처럼 밖에서 들어온 데이터(trusted=false)는 항상 전부 검사.
  if (
    trusted &&
    d.version === DATA_VERSION &&
    Array.isArray(d.purchases) &&
    Array.isArray(d.menus) &&
    Array.isArray(d.categories) &&
    Array.isArray(d.menuCategories) &&
    d.minMargins && typeof d.minMargins === 'object' &&
    d.itemLinks && typeof d.itemLinks === 'object' &&
    Array.isArray(d.itemNotSame) &&
    Array.isArray(d.costTarget?.history) &&
    d.costTarget.history.length &&
    d.ops && typeof d.ops === 'object'
  )
    return d;
  const menus = list(d.menus).map(sanitizeMenu);
  // v2 이하: 메뉴 분류가 없으면 기본 분류로 시작. 메뉴에 적힌 분류가 목록에 없으면 목록 끝에 더함
  const menuCategories = sanitizeMenuCategories(Array.isArray(d.menuCategories) ? d.menuCategories : DEFAULT_MENU_CATEGORIES);
  for (const m of menus) if (m.category && !menuCategories.includes(m.category)) menuCategories.push(m.category);
  // v7: 투자로 보는 매입 분류(비품·집기·시설·장비)를 기존 장부 분류 목록에도 더함 ('기타' 앞에, 한 번만)
  let categories = sanitizeCategories(d.categories);
  const addBeforeEtc = (c) => { if (!categories.includes(c)) categories.splice(Math.max(0, categories.indexOf('기타')), 0, c); };
  if (!(Number(d.version) >= 7)) INVEST_CATEGORIES.forEach(addBeforeEtc);
  // v8: 광고·운영비 분류를 더하고, '기타'로 적힌 광고비 매입은 그 분류로 옮김 (한 번만)
  const purchases = list(d.purchases).map(sanitizePurchase);
  if (!(Number(d.version) >= 8)) {
    addBeforeEtc(OPEX_CATEGORY);
    for (const p of purchases) for (const it of p.items) if (it.category === '기타' && /광고/.test(it.name)) it.category = OPEX_CATEGORY;
  }
  // v9: 접대비 분류를 기존 장부에도 더함 ('기타' 앞에, 한 번만 — 그 뒤에 지우면 다시 넣지 않음)
  if (!(Number(d.version) >= 9)) addBeforeEtc(ENTERTAIN_CATEGORY);
  // v10: 회식비 분류도 같은 방법으로 한 번만
  if (!(Number(d.version) >= 10)) addBeforeEtc(TEAM_MEAL_CATEGORY);
  return {
    version: DATA_VERSION,
    purchases,
    categories,
    menus,
    menuCategories,
    minMargins: sanitizeMinMargins(d.minMargins, menuCategories),
    itemLinks: sanitizeLinks(d.itemLinks),
    itemNotSame: sanitizeNotSame(d.itemNotSame),
    costTarget: sanitizeCostTarget(d.costTarget),
    ops: sanitizeOps(d.ops),
  };
}

/** 분류별 최소 마진 기록 정리: 있는 분류만, 0 이상 정수, 날짜 확인. 기록이 비면 그 분류는 뺌 */
export function sanitizeMinMargins(raw, categories) {
  const out = {};
  const src = raw && typeof raw === 'object' ? raw : {};
  for (const cat of categories) {
    const hist = (Array.isArray(src[cat]) ? src[cat] : [])
      .filter((h) => h && typeof h === 'object')
      .map((h) => ({ value: Math.round(nonNeg(h.value)), bottle: Math.round(nonNeg(h.bottle)), at: isYmd(h.at) ? h.at : todayStr() }));
    if (hist.length) out[cat] = hist;
  }
  return out;
}

/** 최소 마진 금액 입력 검사: 빈칸은 0(설정 안 함) */
export function parseMargin(value) {
  if (value === '' || value == null) return 0;
  const v = Math.round(Number(value));
  if (!Number.isFinite(v) || v < 0) throw new Error('최소 마진은 0원 이상이어야 합니다.');
  return v;
}

/** 목표 원가율 값 검사 (사용자 입력) */
export function parseTarget(value) {
  const v = Math.round(Number(value) * 10) / 10;
  if (!validTarget(v)) throw new Error('목표 원가율은 0보다 크고 100보다 작아야 합니다.');
  return v;
}

/**
 * 예전 저장소(localStorage)에 남은 데이터를 현재 데이터에 합침: 현재에 없는 영수증·메뉴(id 기준)만 더함.
 * 예전 버전 앱 창(예: 백그라운드에 있던 홈 화면 앱)이 옮긴 뒤에도 예전 저장소에 써 둔 내역을 잃지 않기 위함.
 * @returns {{data: object, added: number}}
 */
/**
 * 백업 합치기: 지금 장부는 그대로 두고, 백업에만 있는 매입을 더함 (다른 기기·예전 앱에서 넣은 것 옮기기)
 * 같은 id 이거나 같은 날짜·거래처·합계인 매입은 건너뜀. 백업의 매입 분류가 장부에 없으면 '기타' 앞에 더함
 * @returns {{ data, added: number, skipped: number }}
 */
export function mergeBackup(current, backup, isDup = () => false) {
  const have = new Set(current.purchases.map((p) => p.id));
  const add = [];
  let skipped = 0;
  for (const p of backup.purchases) {
    if (have.has(p.id) || isDup([...current.purchases, ...add], p)) skipped++;
    else add.push(p);
  }
  const categories = [...current.categories];
  for (const p of add)
    for (const it of p.items)
      if (it.category && !categories.includes(it.category)) categories.splice(Math.max(0, categories.indexOf('기타')), 0, it.category);
  return { data: add.length ? { ...current, purchases: [...current.purchases, ...add], categories } : current, added: add.length, skipped };
}

export function mergeLegacy(current, legacy) {
  const have = new Set(current.purchases.map((p) => p.id));
  const haveMenu = new Set(current.menus.map((m) => m.id));
  const newPurchases = legacy.purchases.filter((p) => !have.has(p.id));
  const newMenus = legacy.menus.filter((m) => !haveMenu.has(m.id));
  if (!newPurchases.length && !newMenus.length) return { data: current, added: 0 };
  return {
    data: { ...current, purchases: [...current.purchases, ...newPurchases], menus: [...current.menus, ...newMenus] },
    added: newPurchases.length + newMenus.length,
  };
}
