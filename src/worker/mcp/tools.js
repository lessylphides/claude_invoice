// 클로드 연결: 도구가 하는 일 (장부 데이터만 다루는 순수 함수 → 단위 테스트로 검증)
// 숫자는 앱 원가 탭과 같은 계산(lib/cost.js)을 씀
import { buildItemIndex } from '../../lib/itemIndex.js';
import { menuCost, judgeMenu, currentMinMargin, bottleCost, judgeBottle, priceForTarget, priceForMargin, bottleRefs } from '../../lib/cost.js';
import { netUnitPrice, UNCATEGORIZED, sanitizePurchase, purchaseTotal, sanitizeMenu } from '../../lib/model.js';
import { findDuplicate } from '../../lib/duplicate.js';
import { canonicalName, findSimilar, linkInto, unlink, groupKey } from '../../lib/itemLinks.js';
import { normKey } from '../../lib/format.js';
import { vendorDefaultPay } from '../../lib/vendorPay.js';
import { nameMatches } from '../../lib/reading.js';
import { LedgerError } from './ledger.js';
import { opsSummary, investMonthly, investPlanned, averageCostRate, breakEven, INVEST_CATEGORIES, OPEX_CATEGORY, ENTERTAIN_CATEGORY } from '../../lib/ops.js';

const r0 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v));
const r1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const targetOf = (data) => data.costTarget.history.at(-1).value;
const STATUS = { rate: '목표 원가율 이내', margin: '원가율은 넘지만 최소 마진 충족', over: '목표 원가율·최소 마진 모두 미달', unknown: '원가 계산 불가' };
const PAY = { tax: '세금계산서', card: '카드', receipt: '지출증빙(현금영수증)', '': '미지정' };

/** 전체 요약: 목표 원가율, 분류별 최소 마진, 분류·메뉴·매입 개수 */
export function overview(data) {
  const cats = data.menuCategories.map((name) => ({
    name,
    menus: data.menus.filter((m) => m.category === name).length,
    min_margin_glass: currentMinMargin(data.minMargins, name, 'glass'),
    min_margin_bottle: currentMinMargin(data.minMargins, name, 'bottle'),
  }));
  const dates = data.purchases.map((p) => p.date).sort();
  return {
    target_cost_rate_percent: targetOf(data),
    target_history: data.costTarget.history,
    menu_categories: cats,
    uncategorized_menus: data.menus.filter((m) => !m.category).length,
    menus: data.menus.length,
    menus_without_price: data.menus.filter((m) => !m.price && !m.bottlePrice).length,
    purchases: data.purchases.length,
    purchase_period: dates.length ? { from: dates[0], to: dates.at(-1) } : null,
    note: '원가는 메뉴에 연결한 매입 품목의 가장 최근 매입 단가(할인 반영)로 계산합니다. 금액 단위는 원.',
  };
}

function menuView(m, index, data) {
  const target = targetOf(data);
  const c = menuCost(m, index);
  const minGlass = currentMinMargin(data.minMargins, m.category, 'glass');
  const minBottle = currentMinMargin(data.minMargins, m.category, 'bottle');
  const j = judgeMenu(c, m.price, target, minGlass);
  const b = bottleCost(m, index);
  const jb = judgeBottle(m, index, target, minBottle);
  const refs = b ? bottleRefs(b, m.price, minBottle) : null;
  return {
    id: m.id,
    name: m.name,
    category: m.category || UNCATEGORIZED,
    glass: {
      price: m.price || null,
      cost: r0(c.cost),
      cost_rate_percent: r1(c.rate),
      margin: m.price ? r0(j.margin) : null,
      status: m.price ? STATUS[j.status] : '판매가 없음',
      min_margin: minGlass,
      ingredients_without_cost: c.missing,
      price_for_target_rate: c.cost ? priceForTarget(c.cost, target) : null,
      price_for_min_margin: c.cost && minGlass ? priceForMargin(c.cost, minGlass) : null,
    },
    bottle: b
      ? {
          price: m.bottlePrice || null,
          cost: r0(b.cost),
          cost_rate_percent: jb ? r1(jb.rate) : null,
          margin: jb ? r0(jb.margin) : null,
          status: jb ? STATUS[jb.status] : '보틀 판매가 없음',
          min_margin: minBottle,
          glasses_per_bottle: refs?.glasses ?? null,
          reference_prices: refs && { min_margin_line: refs.byMargin, glass_total_60pct: refs.glassSum60, cost_x2: refs.x2, cost_x2_5: refs.x25 },
        }
      : null,
    ingredients: c.parts.map((p) =>
      p.g.type === 'manual'
        ? { kind: '직접 입력 재료', name: p.g.name, cost_per_serving: r0(p.cost) }
        : {
            kind: '매입 품목',
            name: p.g.itemName,
            use_per_serving: p.g.use || null,
            unit: p.unit || null,
            pack_size: p.pack || null,
            latest_unit_price: p.source ? r0(p.source.price) : null,
            latest_purchase: p.source ? { date: p.source.date, vendor: p.source.vendor } : null,
            previous_unit_price: p.prev ? r0(p.prev.price) : null,
            cost_per_serving: r0(p.cost),
            problem: p.reason ?? null,
          },
    ),
  };
}

/** 메뉴별 원가·원가율·마진 (분류로 거르기, 이름 일부로 찾기) */
export function listMenus(data, { category, name } = {}) {
  const index = buildItemIndex(data.purchases, data.itemLinks);
  let menus = data.menus;
  if (category) menus = menus.filter((m) => (category === UNCATEGORIZED ? !m.category : m.category === category));
  if (name) menus = menus.filter((m) => normKey(m.name).includes(normKey(name)));
  return { target_cost_rate_percent: targetOf(data), count: menus.length, menus: menus.map((m) => menuView(m, index, data)) };
}

const totalOf = (p) => p.items.reduce((s, i) => s + (Number(i.amount) || 0), 0);

/** 매입 기록 찾기 (최근 순): 품목·거래처 이름 일부, 기간 */
export function searchPurchases(data, { query, vendor, from, to, limit = 30 } = {}, readings = {}) {
  // 한글 발음으로도 찾음: 영어 이름에 붙여 둔 한글 발음(readings)과 비슷한 한글 철자 (lib/reading.js)
  const q = query ? normKey(query) : '';
  const v = vendor ? normKey(vendor) : '';
  const rows = [];
  for (const p of [...data.purchases].sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt)) {
    if (from && p.date < from) continue;
    if (to && p.date > to) continue;
    if (v && !nameMatches(p.vendor, vendor, readings)) continue;
    const items = q ? p.items.filter((i) => nameMatches(i.name, query, readings)) : p.items;
    if (q && !items.length) continue;
    rows.push({
      date: p.date,
      vendor: p.vendor,
      payment: PAY[p.payType] ?? '미지정',
      tax_invoice_issued: p.payType === 'tax' ? p.taxIssued : null,
      // 영수증 인식으로 읽은 카드 승인번호·세금계산서 승인번호·전표번호와 결제 시각 (같은 영수증인지 가릴 때. 손으로 넣었거나 예전 기록은 null)
      doc_no: p.docNo || null,
      doc_time: p.docTime || null,
      total: r0(totalOf(p)),
      items: items.map((i) => ({
        name: i.name,
        // 같은 품목으로 묶어 둔 대표 이름 (영수증 이름이 달라도 같은 물건이면 같은 값 → 원가·가격 추이는 이 이름으로 합쳐 계산)
        same_item_as: canonicalName(data.itemLinks || {}, i.name),
        category: i.category,
        qty: i.qty,
        unit: i.unit || null,
        list_unit_price: r0(i.unitPrice),
        discount: r0(i.discount) || 0,
        amount: r0(i.amount),
        net_unit_price: r0(netUnitPrice(i)),
        pack: i.packSize ? `${i.packSize}${i.packUnit}` : null,
      })),
    });
    if (rows.length >= Math.min(Math.max(1, Number(limit) || 30), 100)) break;
  }
  return { count: rows.length, purchases: rows };
}

/** 품목 하나의 매입 단가 기록 (같은 품목으로 묶은 이름 포함, 최근 순) */
export function itemHistory(data, { item }) {
  const index = buildItemIndex(data.purchases, data.itemLinks);
  const hist = index.history(item);
  if (!hist.length) return { item, found: false, hint: '이 이름의 매입 기록이 없어요. search_purchases 로 이름 일부를 찾아보세요.' };
  return {
    item,
    found: true,
    names: index.names(item),
    history: hist.slice(0, 30).map((r) => ({
      date: r.date,
      vendor: r.vendor,
      name: r.name,
      net_unit_price: r0(r.price),
      qty: r.item.qty,
      unit: r.item.unit || null,
      pack: r.item.packSize ? `${r.item.packSize}${r.item.packUnit}` : null,
    })),
  };
}

// ── 쓰기 ──

/** 메뉴 찾기: id 가 같거나 이름이 같은(띄어쓰기 무시) 메뉴 하나 */
export function findMenu(data, ref) {
  const s = String(ref ?? '').trim();
  if (!s) throw new LedgerError('bad_input', '메뉴 이름이나 id 를 알려 주세요.');
  const byId = data.menus.find((m) => m.id === s);
  if (byId) return byId;
  const same = data.menus.filter((m) => normKey(m.name) === normKey(s));
  if (same.length === 1) return same[0];
  if (same.length > 1)
    throw new LedgerError('ambiguous', `"${s}" 이름의 메뉴가 ${same.length}개예요. id 로 알려 주세요: ${same.map((m) => `${m.name}(${m.category || UNCATEGORIZED}, id ${m.id})`).join(', ')}`);
  const near = data.menus.filter((m) => normKey(m.name).includes(normKey(s))).slice(0, 5);
  throw new LedgerError('not_found', `"${s}" 메뉴를 찾지 못했어요.${near.length ? ` 비슷한 메뉴: ${near.map((m) => m.name).join(', ')}` : ''}`);
}

const money = (v, label) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 0 || n > 100000000) throw new LedgerError('bad_input', `${label}는 0원 이상 1억 원 이하로 알려 주세요.`);
  return n;
};
const change = (o) => ({ id: crypto.randomUUID(), at: Date.now(), ...o });

/** 판매가 바꾸기 (잔·보틀). 바꾼 내용을 change 기록으로 돌려줌 */
export function setMenuPrice(data, { menu, price, bottle_price }) {
  if (price == null && bottle_price == null) throw new LedgerError('bad_input', '바꿀 잔 판매가(price)나 보틀 판매가(bottle_price)를 알려 주세요.');
  const m = findMenu(data, menu);
  const changes = [];
  for (const [field, v, label] of [
    ['price', price, '잔 판매가'],
    ['bottlePrice', bottle_price, '보틀 판매가'],
  ]) {
    if (v == null) continue;
    const next = money(v, label);
    if (m[field] === next) continue;
    changes.push(change({ kind: 'menu_field', menuId: m.id, menuName: m.name, field, label, before: m[field], after: next }));
    m[field] = next;
  }
  const index = buildItemIndex(data.purchases, data.itemLinks);
  return { changes, menu: menuView(m, index, data) };
}

const RESERVED = ['전체', UNCATEGORIZED];
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);

/** 여러 메뉴 판매가를 한 번에 (동시에 여러 번 부르면 서로 엇갈려서) */
export function setMenuPrices(data, { items }) {
  if (!Array.isArray(items) || !items.length) throw new LedgerError('bad_input', '바꿀 메뉴 목록(items)을 알려 주세요.');
  if (items.length > 50) throw new LedgerError('bad_input', '한 번에 50개까지 바꿀 수 있어요.');
  for (const it of items) findMenu(data, it.menu); // 하나라도 못 찾으면 아무것도 안 바꿈
  const changes = [];
  const menus = [];
  for (const it of items) {
    const r = setMenuPrice(data, it);
    changes.push(...r.changes);
    menus.push(r.menu);
  }
  return { changes, menus };
}

/** 메뉴 분류 만들기 */
export function createCategory(data, { name }) {
  const n = String(name ?? '').trim();
  if (!n || n.length > 20) throw new LedgerError('bad_input', '분류 이름은 1~20자로 알려 주세요.');
  if (RESERVED.includes(n) || UNSAFE.has(n) || /[\u0000-\u001f\u007f<>]/.test(n)) throw new LedgerError('bad_input', `"${n}"은(는) 쓸 수 없는 분류 이름이에요.`);
  if (data.menuCategories.includes(n)) throw new LedgerError('exists', `"${n}" 분류는 이미 있어요.`);
  if (data.menuCategories.length >= 30) throw new LedgerError('bad_input', '분류는 30개까지 만들 수 있어요.');
  data.menuCategories.push(n);
  return { changes: [change({ kind: 'category_create', category: n })], categories: data.menuCategories };
}

/** 메뉴를 다른 분류로 옮기기 ('미분류' 로 빼기 가능) */
export function moveMenu(data, { menu, category }) {
  const m = findMenu(data, menu);
  const c = String(category ?? '').trim();
  const next = c === UNCATEGORIZED ? '' : c;
  if (next && !data.menuCategories.includes(next))
    throw new LedgerError('not_found', `"${c}" 분류가 없어요. 먼저 create_menu_category 로 만들거나, 있는 분류 중에서 골라 주세요: ${data.menuCategories.join(', ')}`);
  if (m.category === next) return { changes: [], menu: { id: m.id, name: m.name, category: c || UNCATEGORIZED } };
  const ch = change({ kind: 'menu_field', menuId: m.id, menuName: m.name, field: 'category', label: '분류', before: m.category, after: next });
  m.category = next;
  return { changes: [ch], menu: { id: m.id, name: m.name, category: next || UNCATEGORIZED } };
}

const packText = (size, unit) => (size ? `${size}${unit || ''}` : '');
const PACK_UNITS = ['ml', 'l', 'g', 'kg', '개', '병', '팩', '봉', '캔', '장', '매'];

/**
 * 매입 품목의 분류·용량 고치기 (금액·수량·이름은 안 바꿈: 영수증 그대로)
 * @param {{ date: string, item: string, vendor?: string, category?: string, pack_size?: number, pack_unit?: string }} args
 */
export function fixPurchaseItem(data, { date, item, vendor, category, pack_size, pack_unit, qty, amount }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw new LedgerError('bad_input', '매입 날짜(date)를 YYYY-MM-DD 로 알려 주세요.');
  if (!item) throw new LedgerError('bad_input', '고칠 품목 이름(item)을 알려 주세요.');
  if (category == null && pack_size == null && qty == null && amount == null) throw new LedgerError('bad_input', '바꿀 분류(category)·용량(pack_size)·수량(qty)·금액(amount) 중 하나를 알려 주세요.');
  const q = normKey(item);
  const v = vendor ? normKey(vendor) : '';
  const hits = [];
  for (const p of data.purchases) {
    if (p.date !== date || (v && !normKey(p.vendor).includes(v))) continue;
    for (const it of p.items) if (normKey(it.name).includes(q)) hits.push({ p, it });
  }
  if (!hits.length) throw new LedgerError('not_found', `${date}에 "${item}" 매입 품목을 못 찾았어요. search_purchases 로 날짜·이름을 확인해 주세요.`);
  if (hits.length > 1) throw new LedgerError('ambiguous', `${date}에 "${item}"이(가) ${hits.length}개 있어요: ${hits.map((h) => `${h.it.name}(${h.p.vendor})`).join(', ')}. 품목 이름이나 거래처(vendor)를 더 정확히 알려 주세요.`);
  const { p, it } = hits[0];
  const changes = [];
  const base = { kind: 'purchase_item', purchaseId: p.id, itemId: it.id, itemName: it.name, date: p.date, vendor: p.vendor };
  if (category != null) {
    const c = String(category).trim();
    if (!data.categories.includes(c)) throw new LedgerError('not_found', `"${c}" 매입 분류가 없어요. 있는 분류: ${data.categories.join(', ')}`);
    if (it.category !== c) {
      changes.push(change({ ...base, field: 'category', label: '분류', before: it.category, after: c }));
      it.category = c;
    }
  }
  if (pack_size != null) {
    const size = Number(pack_size);
    if (!Number.isFinite(size) || size <= 0 || size > 1000000) throw new LedgerError('bad_input', '용량(pack_size)은 0보다 큰 숫자로 알려 주세요.');
    const unit = String(pack_unit ?? it.packUnit ?? '').trim().toLowerCase();
    if (!PACK_UNITS.includes(unit)) throw new LedgerError('bad_input', `용량 단위(pack_unit)는 ${PACK_UNITS.join(', ')} 중 하나로 알려 주세요.`);
    const before = packText(it.packSize, it.packUnit);
    const after = packText(size, unit);
    if (before !== after) {
      changes.push(change({ ...base, field: 'pack', label: '용량', before, after }));
      it.packSize = size;
      it.packUnit = unit;
    }
  }
  if (qty != null || amount != null) {
    // 수량만: 단가는 그대로, 금액 = 수량 × 단가 − 할인 (앱 수정 화면과 같음). 금액도 주면 그 금액으로, 단가 = (금액 + 할인) ÷ 수량
    const q = qty != null ? Number(qty) : Number(it.qty) || 1;
    if (!(q > 0) || q > 100000) throw new LedgerError('bad_input', '수량(qty)은 0보다 큰 숫자로 알려 주세요.');
    const disc = Number(it.discount) || 0;
    let a;
    let up = Number(it.unitPrice) || 0;
    if (amount != null) {
      a = Math.round(Number(amount));
      if (!Number.isFinite(a) || Math.abs(a) > 100000000) throw new LedgerError('bad_input', '금액(amount)을 원 단위 숫자로 알려 주세요.');
      up = Math.round((a + disc) / q);
    } else a = Math.round(q * up - disc);
    const vals = (x) => ({ qty: Number(x.qty) || 0, unitPrice: Number(x.unitPrice) || 0, amount: Number(x.amount) || 0 });
    const beforeVals = vals(it);
    const afterVals = { qty: q, unitPrice: up, amount: a };
    if (JSON.stringify(beforeVals) !== JSON.stringify(afterVals)) {
      const t = (v) => `${v.qty}${it.unit || '개'} · ${v.amount.toLocaleString('ko-KR')}원`;
      changes.push(change({ ...base, field: 'qty', label: '수량·금액', before: t(beforeVals), after: t(afterVals), beforeVals, afterVals }));
      Object.assign(it, afterVals);
    }
  }
  return { changes, item: { date: p.date, vendor: p.vendor, name: it.name, category: it.category, pack: packText(it.packSize, it.packUnit) || null, qty: it.qty, unit_price: it.unitPrice, amount: it.amount }, purchase_total: purchaseTotal(p) };
}

/**
 * 매입 한 건 추가 (거래처의 한 날짜 영수증·명세서 하나). 사장님이 준 자료(매출처원장 등)를 옮길 때
 * 같은 날짜·거래처·합계가 이미 있으면 막음 (allow_duplicate 로 넘길 수 있음). 되돌리면 이 매입을 지움
 */
export function addPurchase(data, { date, vendor, pay_type, tax_invoice_issued = false, items, memo = '', allow_duplicate = false }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw new LedgerError('bad_input', '매입 날짜(date)를 YYYY-MM-DD 로 알려 주세요.');
  if (!String(vendor || '').trim()) throw new LedgerError('bad_input', '거래처(vendor)를 알려 주세요.');
  if (!Array.isArray(items) || !items.length) throw new LedgerError('bad_input', '품목(items)을 하나 이상 알려 주세요.');
  if (items.length > 60) throw new LedgerError('bad_input', '한 번에 60줄까지 넣을 수 있어요. 날짜별로 나눠 주세요.');
  const PT = { 세금계산서: 'tax', tax: 'tax', 카드: 'card', card: 'card', 지출증빙: 'receipt', 현금영수증: 'receipt', receipt: 'receipt', '': '' };
  // 결제 구분을 안 줬으면: 이 거래처의 지난 매입이 세금계산서였을 때 세금계산서(미발행)로
  const payType = pay_type == null ? vendorDefaultPay(data.purchases, vendor) : PT[String(pay_type).trim()];
  if (payType == null) throw new LedgerError('bad_input', '결제 구분(pay_type)은 세금계산서·카드·지출증빙 중 하나(또는 빈 값)로 알려 주세요.');
  const rows = items.map((it, i) => {
    const name = String(it.name || '').trim();
    if (!name) throw new LedgerError('bad_input', `${i + 1}번째 품목 이름(name)이 없어요.`);
    const category = String(it.category || '').trim();
    if (!data.categories.includes(category)) throw new LedgerError('not_found', `"${name}"의 매입 분류 "${category}"가 없어요. 있는 분류: ${data.categories.join(', ')}`);
    const qty = Number(it.qty ?? 1);
    const amount = Math.round(Number(it.amount));
    if (!(qty > 0) || !Number.isFinite(amount) || Math.abs(amount) > 100000000) throw new LedgerError('bad_input', `"${name}"의 수량(qty)·금액(amount)을 확인해 주세요.`);
    const unitPrice = it.unit_price != null ? Math.round(Number(it.unit_price)) : Math.round(amount / qty);
    const unit = String(it.pack_unit || '').trim().toLowerCase();
    if (it.pack_size && !PACK_UNITS.includes(unit)) throw new LedgerError('bad_input', `"${name}"의 용량 단위(pack_unit)는 ${PACK_UNITS.join(', ')} 중 하나로 알려 주세요.`);
    return { name, category, qty, unit: String(it.unit || '').trim(), unitPrice, discount: Math.max(0, Math.round(unitPrice * qty - amount)), amount, packSize: Number(it.pack_size) || 0, packUnit: it.pack_size ? unit : '' };
  });
  const p = sanitizePurchase({ date, vendor: String(vendor).trim(), payType, taxIssued: payType === 'tax' && !!tax_invoice_issued, items: rows, memo: String(memo || '').slice(0, 200) });
  const twin = findDuplicate(data.purchases, p);
  if (twin && !allow_duplicate) throw new LedgerError('duplicate', `${twin.date} ${twin.vendor} 합계 ${purchaseTotal(twin)}원 매입이 이미 있어요. 같은 영수증이면 넣지 마세요. 정말 따로 산 거면 allow_duplicate: true 로 다시 보내 주세요.`);
  data.purchases.push(p);
  const total = purchaseTotal(p);
  return {
    changes: [change({ kind: 'purchase_add', purchaseId: p.id, date: p.date, vendor: p.vendor, total, count: p.items.length, label: '매입 추가' })],
    purchase: { date: p.date, vendor: p.vendor, payment: PAY[p.payType] ?? '미지정', total, items: p.items.map((i) => ({ name: i.name, category: i.category, qty: i.qty, amount: i.amount, pack: packText(i.packSize, i.packUnit) || null })) },
  };
}

const RECIPE_UNITS = ['ml', 'g', '개', '병'];
const ingText = (g) => (g.type === 'manual' ? `${g.name} ${g.cost}원` : `${g.itemName} ${g.use}${g.unit || ''}`);

/**
 * 메뉴 레시피(재료·한 잔 사용량) 정하기. 사용량은 사장님이 준 값만 (지어내지 않음)
 * - mode 'replace'(기본): 재료 목록을 통째로 바꿈 / 'add': 기존 재료에 더함(같은 품목이면 사용량만 바꿈)
 * - 재료: { item, use, unit? } 매입 품목 (장부에 매입 기록이 있어야 함, 묶인 이름이면 대표 이름으로 저장)
 *         { name, cost } 영수증에 없는 재료의 1잔당 원가
 */
export function setMenuRecipe(data, { menu, ingredients, mode = 'replace' }) {
  const m = findMenu(data, menu);
  if (!Array.isArray(ingredients) || !ingredients.length) throw new LedgerError('bad_input', '재료(ingredients)를 하나 이상 알려 주세요.');
  if (ingredients.length > 20) throw new LedgerError('bad_input', '재료는 20개까지예요.');
  if (!['replace', 'add'].includes(mode)) throw new LedgerError('bad_input', "mode 는 'replace' 또는 'add' 예요.");
  const index = buildItemIndex(data.purchases, data.itemLinks);
  const names = index.pickList().map((x) => x.name);
  const next = ingredients.map((g, i) => {
    if (g.item != null) {
      const raw = String(g.item).trim();
      if (!index.history(raw).length) {
        const sim = findSimilar(raw, names);
        throw new LedgerError('not_found', `"${raw}" 매입 기록이 없어요.${sim ? ` 혹시 "${sim.name}"인가요?` : ''} search_purchases 로 품목 이름을 확인해 주세요.`);
      }
      const use = Number(g.use);
      if (!(use > 0) || use > 100000) throw new LedgerError('bad_input', `"${raw}" 한 잔 사용량(use)을 0보다 큰 숫자로 알려 주세요. 사장님이 준 값만 쓰세요.`);
      const spec = index.spec(raw);
      const unit = String(g.unit || spec?.packUnit || '').trim().toLowerCase();
      if (unit && !RECIPE_UNITS.includes(unit)) throw new LedgerError('bad_input', `"${raw}" 단위(unit)는 ${RECIPE_UNITS.join(', ')} 중 하나예요.`);
      if (unit && spec?.packUnit && unit !== spec.packUnit) throw new LedgerError('bad_input', `"${raw}" 매입 용량 단위는 ${spec.packUnit} 인데 사용량 단위가 ${unit} 예요. 같은 단위로 알려 주세요 (1개 용량을 고치려면 fix_purchase_item).`);
      return { id: crypto.randomUUID(), type: 'item', itemName: canonicalName(data.itemLinks || {}, raw), packSize: 0, unit, use };
    }
    if (g.name != null) {
      const cost = Math.round(Number(g.cost));
      if (!String(g.name).trim() || !Number.isFinite(cost) || cost < 0 || cost > 1000000) throw new LedgerError('bad_input', `${i + 1}번째 재료: 이름(name)과 1잔당 원가(cost)를 알려 주세요.`);
      return { id: crypto.randomUUID(), type: 'manual', name: String(g.name).trim().slice(0, 60), cost };
    }
    throw new LedgerError('bad_input', `${i + 1}번째 재료: 매입 품목(item)+사용량(use) 또는 이름(name)+원가(cost)를 알려 주세요.`);
  });
  const before = structuredClone(m.ingredients);
  const costBefore = menuCost(m, index);
  let after;
  if (mode === 'add') {
    after = structuredClone(m.ingredients);
    for (const g of next) {
      const same = after.find((x) => (g.type === 'item' ? x.type === 'item' && index.key(x.itemName) === index.key(g.itemName) : x.type === 'manual' && x.name === g.name));
      if (same) Object.assign(same, g.type === 'item' ? { use: g.use, unit: g.unit } : { cost: g.cost });
      else after.push(g);
    }
  } else after = next;
  m.ingredients = after;
  const costAfter = menuCost(m, index);
  const r0c = (c) => (c.rate == null && !c.parts.some((p) => p.cost != null) ? null : Math.round(c.cost));
  return {
    changes: [change({ kind: 'menu_recipe', menuId: m.id, menuName: m.name, label: '레시피', before, after: structuredClone(after), beforeText: before.map(ingText).join(', ') || '없음', afterText: after.map(ingText).join(', ') })],
    cost_before: r0c(costBefore),
    cost_after: r0c(costAfter),
    menu: menuView(m, index, data),
  };
}

/**
 * 메뉴 만들기 (이름·잔 판매가·보틀 판매가·분류, 재료는 선택: set_menu_recipe 와 같은 형식)
 * 같은 이름(띄어쓰기·대소문자 무시) 메뉴가 있으면 막음. 되돌리면 그 메뉴를 지움(그 뒤에 안 바뀌었을 때만)
 */
export function createMenu(data, { name, price, bottle_price, category, ingredients }) {
  const n = String(name ?? '').trim();
  if (!n || n.length > 60 || /[\u0000-\u001f\u007f<>]/.test(n)) throw new LedgerError('bad_input', '메뉴 이름을 1~60자로 알려 주세요.');
  const dup = data.menus.find((m) => normKey(m.name) === normKey(n));
  if (dup) throw new LedgerError('exists', `"${dup.name}" 메뉴가 이미 있어요 (id ${dup.id}). 고치려면 set_menu_price·set_menu_recipe 를 쓰세요.`);
  const c = String(category ?? '').trim();
  const cat = !c || c === UNCATEGORIZED ? '' : c;
  if (cat && !data.menuCategories.includes(cat)) throw new LedgerError('not_found', `"${c}" 분류가 없어요. 먼저 create_menu_category 로 만들거나 있는 분류 중에서: ${data.menuCategories.join(', ')}`);
  const m = sanitizeMenu({ name: n, price: price == null ? 0 : money(price, '잔 판매가'), bottlePrice: bottle_price == null ? 0 : money(bottle_price, '보틀 판매가'), category: cat, ingredients: [] });
  data.menus.push(m);
  let recipe = null;
  try {
    if (Array.isArray(ingredients) && ingredients.length) recipe = setMenuRecipe(data, { menu: m.id, ingredients });
  } catch (e) {
    data.menus = data.menus.filter((x) => x.id !== m.id); // 재료가 틀리면 메뉴도 만들지 않음
    throw e;
  }
  const index = buildItemIndex(data.purchases, data.itemLinks);
  return {
    changes: [change({ kind: 'menu_create', menuId: m.id, menuName: m.name, label: '메뉴 만들기', after: structuredClone(m) })],
    menu: menuView(m, index, data),
    ...(recipe ? { cost: recipe.cost_after } : { note: '재료가 없어서 원가는 아직 없어요. 사장님께 사용량을 받아 set_menu_recipe 로 넣으세요.' }),
  };
}

/** 장부에 있는 매입 품목 이름인지 확인 (없으면 비슷한 이름 안내) */
function needItem(data, index, raw) {
  const n = String(raw ?? '').trim();
  if (!n) throw new LedgerError('bad_input', '품목 이름을 알려 주세요.');
  if (!index.history(n).length) {
    const sim = findSimilar(n, index.pickList().map((x) => x.name));
    throw new LedgerError('not_found', `"${n}" 매입 기록이 없어요.${sim ? ` 혹시 "${sim.name}"인가요?` : ''}`);
  }
  return n;
}

const groupView = (data, index, name) => {
  const h = index.history(name);
  return { representative: canonicalName(data.itemLinks, name), names: index.names(name), latest: h[0] ? { date: h[0].date, vendor: h[0].vendor, name: h[0].name, net_unit_price: r0(h[0].price), pack: packText(h[0].item.packSize, h[0].item.packUnit) || null } : null };
};

/**
 * 같은 품목으로 묶기: 이름이 다른 매입 품목들(다른 거래처·다른 용량도 됨)을 대표 이름 하나로.
 * 원가는 묶인 이름 중 가장 최근 매입 건의 (단가 ÷ 그 건의 1개 용량). 같은 날이면 나중에 넣은 기록
 */
export function linkItems(data, { representative, names }) {
  let index = buildItemIndex(data.purchases, data.itemLinks);
  const rep = needItem(data, index, representative);
  if (!Array.isArray(names) || !names.length) throw new LedgerError('bad_input', '묶을 다른 이름(names)을 하나 이상 알려 주세요.');
  const before = structuredClone(data.itemLinks);
  let links = data.itemLinks;
  for (const raw of names) links = linkInto(links, needItem(data, index, raw), rep);
  if (JSON.stringify(links) === JSON.stringify(before)) return { changes: [], group: groupView(data, index, rep), note: '이미 같은 품목으로 묶여 있어요.' };
  data.itemLinks = links;
  index = buildItemIndex(data.purchases, data.itemLinks);
  const g = groupView(data, index, rep);
  return { changes: [change({ kind: 'item_link', label: '같은 품목 묶기', itemName: g.representative, names: g.names, before, after: structuredClone(links) })], group: g };
}

/** 묶음에서 빼기 (대표 이름이 아닌 이름만) */
export function unlinkItem(data, { name }) {
  const index = buildItemIndex(data.purchases, data.itemLinks);
  const n = needItem(data, index, name);
  if (!data.itemLinks[groupKey({}, n)]) throw new LedgerError('bad_input', `"${n}"은(는) 묶음에 들어 있지 않거나 대표 이름이에요. 대표 이름은 뺄 수 없어요 — 다른 이름들을 빼세요.`);
  const before = structuredClone(data.itemLinks);
  const rep = canonicalName(data.itemLinks, n);
  data.itemLinks = unlink(data.itemLinks, n);
  return { changes: [change({ kind: 'item_link', label: '묶음에서 빼기', itemName: n, names: [n, rep], before, after: structuredClone(data.itemLinks) })], removed: n, from: rep };
}

const PAY_IN = { 세금계산서: 'tax', tax: 'tax', 카드: 'card', card: 'card', 지출증빙: 'receipt', 현금영수증: 'receipt', receipt: 'receipt', 미지정: '', '': '' };
const payText = (v) => `${PAY[v.payType] ?? '미지정'}${v.payType === 'tax' ? (v.taxIssued ? '(발행)' : '(미발행)') : ''}`;

/**
 * 매입의 결제 구분·세금계산서 발행 표시 바꾸기 (품목·금액은 그대로)
 * - 한 건: date + vendor (같은 날 같은 거래처가 여러 건이면 total 로 좁힘)
 * - 여러 건: vendor + from~to 기간의 그 거래처 매입 전부 (월말 한 장 발행 세금계산서)
 */
export function setPurchasePayment(data, { vendor, date, from, to, total, pay_type, tax_invoice_issued }) {
  const v = normKey(vendor);
  if (!v) throw new LedgerError('bad_input', '거래처(vendor)를 알려 주세요.');
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  if (date ? !ymd.test(date) : !(ymd.test(from || '') && ymd.test(to || '') && from <= to))
    throw new LedgerError('bad_input', '날짜(date) 하나, 또는 기간(from·to, YYYY-MM-DD)을 알려 주세요.');
  if (pay_type == null && tax_invoice_issued == null) throw new LedgerError('bad_input', '바꿀 결제 구분(pay_type)이나 세금계산서 발행(tax_invoice_issued)을 알려 주세요.');
  const pt = pay_type == null ? null : PAY_IN[String(pay_type).trim()];
  if (pay_type != null && pt == null) throw new LedgerError('bad_input', '결제 구분(pay_type)은 세금계산서·카드·지출증빙·미지정 중 하나예요.');
  let hits = data.purchases.filter((p) => normKey(p.vendor).includes(v) && (date ? p.date === date : p.date >= from && p.date <= to));
  if (total != null) hits = hits.filter((p) => Math.abs(purchaseTotal(p) - Number(total)) < 1);
  if (!hits.length) throw new LedgerError('not_found', `${date || `${from}~${to}`} "${vendor}" 매입을 못 찾았어요. search_purchases 로 날짜·거래처·합계를 확인해 주세요.`);
  if (date && hits.length > 1) throw new LedgerError('ambiguous', `${date} "${vendor}" 매입이 ${hits.length}건이에요 (합계 ${hits.map((p) => purchaseTotal(p)).join(', ')}원). total 로 좁혀 주세요.`);
  if (hits.length > 60) throw new LedgerError('bad_input', `한 번에 60건까지예요 (${hits.length}건). 기간을 줄여 주세요.`);
  const changes = [];
  for (const p of hits) {
    const before = { payType: p.payType, taxIssued: !!p.taxIssued };
    const payType = pt ?? (tax_invoice_issued ? 'tax' : p.payType); // 발행됨으로 바꾸면 세금계산서로
    const after = { payType, taxIssued: payType === 'tax' && (tax_invoice_issued ?? p.taxIssued) === true };
    if (before.payType === after.payType && before.taxIssued === after.taxIssued) continue;
    Object.assign(p, after);
    changes.push(change({ kind: 'purchase_pay', purchaseId: p.id, date: p.date, vendor: p.vendor, total: purchaseTotal(p), label: '결제 구분', before: payText(before), after: payText(after), beforeVals: before, afterVals: after }));
  }
  return {
    changes,
    purchases: hits.map((p) => ({ date: p.date, vendor: p.vendor, total: purchaseTotal(p), payment: PAY[p.payType] ?? '미지정', tax_invoice_issued: p.payType === 'tax' ? p.taxIssued : null })),
    sum: hits.reduce((t, p) => t + purchaseTotal(p), 0),
    unchanged: hits.length - changes.length,
  };
}

/**
 * 되돌리기: 바꾼 뒤 그대로일 때만 (그 사이 사장님이 앱에서 또 바꿨으면 건드리지 않음)
 * @returns {{ok: boolean, message: string}}
 */
export function undoChange(data, ch) {
  if (ch.kind === 'menu_field') {
    const m = data.menus.find((x) => x.id === ch.menuId);
    if (!m) return { ok: false, message: `"${ch.menuName}" 메뉴가 지워져서 되돌릴 수 없어요.` };
    if (m[ch.field] !== ch.after) return { ok: false, message: `"${ch.menuName}" ${ch.label}가 그 뒤에 다시 바뀌어서 되돌리지 않았어요.` };
    if (ch.field === 'category' && ch.before && !data.menuCategories.includes(ch.before)) data.menuCategories.push(ch.before);
    m[ch.field] = ch.before;
    return { ok: true, message: `"${ch.menuName}" ${ch.label}를 되돌렸어요.` };
  }
  if (ch.kind === 'category_create') {
    if (!data.menuCategories.includes(ch.category)) return { ok: true, message: `"${ch.category}" 분류는 이미 없어요.` };
    if (data.menus.some((m) => m.category === ch.category)) return { ok: false, message: `"${ch.category}" 분류에 메뉴가 있어서 지우지 않았어요.` };
    data.menuCategories = data.menuCategories.filter((c) => c !== ch.category); // 그 사이 정한 최소 마진 기록은 남겨 둠
    return { ok: true, message: `"${ch.category}" 분류를 지웠어요.` };
  }
  if (ch.kind === 'purchase_pay') {
    const p = data.purchases.find((x) => x.id === ch.purchaseId);
    if (!p) return { ok: false, message: `${ch.date} ${ch.vendor} 매입이 지워져서 되돌릴 수 없어요.` };
    if (p.payType !== ch.afterVals.payType || !!p.taxIssued !== ch.afterVals.taxIssued) return { ok: false, message: `${ch.date} ${ch.vendor} 결제 구분이 그 뒤에 다시 바뀌어서 되돌리지 않았어요.` };
    Object.assign(p, ch.beforeVals);
    return { ok: true, message: `${ch.date} ${ch.vendor} 결제 구분을 되돌렸어요.` };
  }
  if (ch.kind === 'item_link') {
    if (JSON.stringify(data.itemLinks) !== JSON.stringify(ch.after)) return { ok: false, message: `품목 묶음이 그 뒤에 또 바뀌어서 "${ch.itemName}" ${ch.label}를 되돌리지 않았어요. 앱 가격 추이에서 직접 고쳐 주세요.` };
    data.itemLinks = structuredClone(ch.before);
    return { ok: true, message: `"${ch.itemName}" ${ch.label}를 되돌렸어요.` };
  }
  if (ch.kind === 'menu_create') {
    const m = data.menus.find((x) => x.id === ch.menuId);
    if (!m) return { ok: true, message: `"${ch.menuName}" 메뉴는 이미 없어요.` };
    if (JSON.stringify(m) !== JSON.stringify(ch.after)) return { ok: false, message: `"${ch.menuName}" 메뉴가 그 뒤에 고쳐져서 지우지 않았어요. 필요하면 앱에서 지워 주세요.` };
    data.menus = data.menus.filter((x) => x.id !== ch.menuId);
    return { ok: true, message: `"${ch.menuName}" 메뉴를 지웠어요.` };
  }
  if (ch.kind === 'menu_recipe') {
    const m = data.menus.find((x) => x.id === ch.menuId);
    if (!m) return { ok: false, message: `"${ch.menuName}" 메뉴가 지워져서 되돌릴 수 없어요.` };
    if (JSON.stringify(m.ingredients) !== JSON.stringify(ch.after)) return { ok: false, message: `"${ch.menuName}" 레시피가 그 뒤에 다시 바뀌어서 되돌리지 않았어요.` };
    m.ingredients = structuredClone(ch.before);
    return { ok: true, message: `"${ch.menuName}" 레시피를 되돌렸어요.` };
  }
  if (ch.kind === 'purchase_add') {
    const p = data.purchases.find((x) => x.id === ch.purchaseId);
    if (!p) return { ok: true, message: `${ch.date} ${ch.vendor} 매입은 이미 없어요.` };
    if (purchaseTotal(p) !== ch.total || p.items.length !== ch.count) return { ok: false, message: `${ch.date} ${ch.vendor} 매입이 그 뒤에 고쳐져서 지우지 않았어요. 앱에서 확인해 주세요.` };
    data.purchases = data.purchases.filter((x) => x.id !== ch.purchaseId);
    return { ok: true, message: `${ch.date} ${ch.vendor} 매입(${ch.count}줄)을 지웠어요.` };
  }
  if (ch.kind === 'purchase_item') {
    const p = data.purchases.find((x) => x.id === ch.purchaseId);
    const it = p?.items.find((x) => x.id === ch.itemId);
    if (!it) return { ok: false, message: `${ch.date} "${ch.itemName}" 매입이 지워져서 되돌릴 수 없어요.` };
    if (ch.field === 'qty') {
      const cur = { qty: Number(it.qty) || 0, unitPrice: Number(it.unitPrice) || 0, amount: Number(it.amount) || 0 };
      if (JSON.stringify(cur) !== JSON.stringify(ch.afterVals)) return { ok: false, message: `${ch.date} "${ch.itemName}" ${ch.label}이(가) 그 뒤에 다시 바뀌어서 되돌리지 않았어요.` };
      Object.assign(it, ch.beforeVals);
      return { ok: true, message: `${ch.date} "${ch.itemName}" ${ch.label}을(를) 되돌렸어요.` };
    }
    const now = ch.field === 'pack' ? packText(it.packSize, it.packUnit) : it.category;
    if (now !== ch.after) return { ok: false, message: `${ch.date} "${ch.itemName}" ${ch.label}이(가) 그 뒤에 다시 바뀌어서 되돌리지 않았어요.` };
    if (ch.field === 'category') {
      if (!data.categories.includes(ch.before)) data.categories.splice(Math.max(0, data.categories.indexOf('기타')), 0, ch.before);
      it.category = ch.before;
    } else {
      const m = /^([\d.]+)(.*)$/.exec(ch.before || '');
      it.packSize = m ? Number(m[1]) : 0;
      it.packUnit = m ? m[2] : '';
    }
    return { ok: true, message: `${ch.date} "${ch.itemName}" ${ch.label}을(를) 되돌렸어요.` };
  }
  return { ok: false, message: '되돌릴 수 없는 기록이에요.' };
}

/**
 * 운영비 · 투자 회수 · 본전 매출 (앱 운영비 화면과 같은 계산)
 * @param {string} ym 'YYYY-MM' (기본: 이번 달)
 */
export function operatingCosts(data, { month } = {}) {
  const ym = /^\d{4}-\d{2}$/.test(month || '') ? month : new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 7);
  const o = data.ops;
  const index = buildItemIndex(data.purchases, data.itemLinks);
  const cr = averageCostRate(data.menus.map((m) => menuCost(m, index).rate), targetOf(data));
  const s = opsSummary(o, ym, data.purchases);
  const be = breakEven(s, cr.rate, o);
  return {
    month: ym,
    note: '금액은 원, 부가세 포함 기준(일반과세자). 본전 매출 = 재료비(평균 원가율) + 부가세 추정(남긴 부분 × 10/110 − 카드매출 공제 1.3%) + 결제 수수료 + 매달 고정으로 나가는 돈을 메우는 매출.',
    fixed_monthly_total: s.need, // 고정비 + 투자 회수 + 매입의 광고·운영비
    manual_fixed_total: s.fixed,
    ledger_operating_expenses: { total: s.ledgerOpex, rule: "매입 분류 '광고·운영비' 품목을 이름별로 최근 2달(지난달 1일~기준 달) 안의 마지막 금액", items: s.ledgerItems.map((x) => ({ name: x.name, amount: x.amount, date: x.date, vendor: x.vendor })) },
    fixed_costs: o.fixed.map((f) => ({ name: f.name, monthly: f.amount, vat_deductible: f.vat !== false })),
    investments: o.invests.map((i) => {
      const p = investPlanned(i, ym);
      return i.ongoing
        ? { name: i.name, kind: '계속 나가는 비용', monthly: i.monthly }
        : { name: i.name, kind: '투자 회수', amount: i.amount, recovery_months: i.months, start: i.start, monthly_this_month: investMonthly(i, ym), months_done: p?.done ?? null, finished: !!p?.finished };
    }),
    invest_monthly_this_month: s.invest,
    basis: {
      work_days_per_month: o.workDays,
      payment_fee_percent: o.feeRate,
      card_sales_share_percent: o.cardShare,
      tax_exempt_material_share_percent: o.exemptShare,
      average_cost_rate_percent: cr.rate,
      average_cost_rate_from: cr.from === 'menus' ? `메뉴 ${cr.count}개 평균` : '메뉴가 적어 목표 원가율',
    },
    break_even: be
      ? { monthly_sales: be.month, daily_sales: be.day, parts: { material: be.material, vat_estimate: be.vat, payment_fee: be.fee, fixed_and_invest: be.fixed, of_which_ledger_opex: be.ledgerOpex } }
      : null,
    purchase_categories: {
      all: data.categories,
      investment: INVEST_CATEGORIES,
      operating_expense: OPEX_CATEGORY,
      entertainment: ENTERTAIN_CATEGORY,
      note: '투자 분류(비품·집기, 시설·장비)는 회수 개월로 나눠 월 비용으로 보고, 광고·운영비는 그달 운영비로 셈. 접대비는 기록만 하고 재료비·그달 운영비(본전 매출)에 넣지 않음. 회식비는 그달 매입으로 빼는 비용(고정 운영비는 아님). 모두 메뉴 재료가 아님.',
    },
  };
}

/**
 * 판매 이름 → 코스트노트 메뉴 연결 (예전 '판매 파일 불러오기'에서 사장님이 저장한 값). 통합 에이전시가 판매 자료를 메뉴 원가와 이을 때 씀
 * key 는 판매 이름을 정리한 값: 소문자, 앞 'dive ' 제거, (G)·(병)·(잔)·(bottle) 와 다른 괄호 내용 제거, 공백·점·쉼표·&·'·하이픈·_·/·! 제거, '12 Y/년'→'12y'. 보틀 판매는 앞에 'bottle:'
 */
export function salesMenuLinks(data) {
  const o = data.ops || {};
  const links = o.salesLinks || {};
  const names = new Map(); // key → 판매 이름들 (불러온 달들에서)
  const months = Object.keys(o.salesMonths || {}).sort();
  for (const ym of months)
    for (const it of o.salesMonths[ym].items || []) {
      const set = names.get(it.key) || new Set();
      set.add(it.name);
      names.set(it.key, set);
    }
  const menuById = new Map(data.menus.map((m) => [m.id, m]));
  const rows = Object.entries(links).map(([key, id]) => {
    const m = id ? menuById.get(id) : null;
    return {
      key,
      sales_names: [...(names.get(key) || [])],
      kind: key.startsWith('bottle:') ? 'bottle' : 'glass',
      menu_id: id || null,
      menu_name: m ? m.name : null,
      status: !id ? '메뉴 아님(사장님이 연결 안 함으로 고름)' : m ? '연결됨' : '연결된 메뉴가 지워짐',
    };
  });
  const unlinked = [...names.entries()].filter(([k]) => !(k in links)).map(([key, set]) => ({ key, sales_names: [...set] }));
  return {
    months_imported: months,
    key_rule: "판매 이름 정리: 소문자 → 앞 'dive ' 제거 → (g)/(병)/(bottle)/(잔)/(glass) 제거 → 남은 괄호 내용 제거 → 공백·.·,·&·'·’·-·_·/·! 제거 → '12 y'/'12년' → '12y'. 보틀 판매는 'bottle:' 접두어",
    count: rows.length,
    links: rows,
    not_linked_yet: unlinked,
  };
}
