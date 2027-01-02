import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { sanitizeMinMargins, parseMargin, itemAmount, netUnitPrice, purchaseTotal, guessPack, sanitizeItem, sanitizePurchase, sanitizeMenu, sanitizeCostTarget, sanitizeCategories, migrate, mergeLegacy, normalizeDate, parseTarget, DEFAULT_CATEGORIES, DATA_VERSION } from '../../src/lib/model.js';

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-04T10:00:00'));
});
afterAll(() => vi.useRealTimers());

describe('금액 계산', () => {
  it('수량×정가-할인', () => {
    expect(itemAmount(2, 98000)).toBe(196000);
    expect(itemAmount(1, 65900, 14000)).toBe(51900);
    expect(itemAmount('3', '2500')).toBe(7500);
  });
  it('수량이나 단가가 없으면 null (직접 적은 금액 유지)', () => {
    expect(itemAmount('', 1000)).toBeNull();
    expect(itemAmount(2, '')).toBeNull();
  });
  it('할인 반영 1개당 실제 단가', () => {
    expect(netUnitPrice({ qty: 1, amount: 39790, unitPrice: 49790 })).toBe(39790);
    expect(netUnitPrice({ qty: 2, amount: 55980, unitPrice: 27990 })).toBe(27990);
    expect(netUnitPrice({ qty: 0, amount: 5000 })).toBe(5000);
    expect(netUnitPrice({ qty: 0, amount: 0, unitPrice: 700 })).toBe(700);
  });
  it('영수증 합계는 품목 금액(할인 반영, 음수 포함)의 합', () => {
    expect(purchaseTotal({ items: [{ amount: 51900 }, { amount: -3000 }, { amount: '1000' }] })).toBe(49900);
  });
});

describe('이름에서 용량 추정', () => {
  it.each([
    ['몽키숄더700ML', 700, 'ml'],
    ['휘핑크림35% 2L', 2000, 'ml'],
    ['블루베리510G', 510, 'g'],
    ['양파 20kg', 20000, 'g'],
    ['위스키 0.7l', 700, 'ml'],
    ['오비라거330MLX24', 7920, 'ml'], // 한 케이스(330ml × 24캔)의 전체 양
    ['서울우유 1L×12', 12000, 'ml'],
    ['생수500ml*20', 10000, 'ml'],
    ['설탕 1kg x 10', 10000, 'g'],
  ])('%s → %d %s', (name, size, unit) => {
    expect(guessPack(name)).toEqual({ packSize: size, packUnit: unit });
  });
  it.each(['대파', '바스크치즈케이크', 'KS PISTACHIOS', 'GL 세트', '5Lemon', '', null])('%s → 없음', (name) => {
    expect(guessPack(name)).toBeNull();
  });
});

describe('형식 정리', () => {
  it('품목: 숫자 변환, 금액이 없으면 계산, 용량이 없으면 단위 비움', () => {
    const i = sanitizeItem({ name: ' 양파 ', qty: '2', unitPrice: '1000', discount: -5, packSize: 0, packUnit: 'ml' });
    expect(i).toMatchObject({ name: '양파', category: '기타', qty: 2, unitPrice: 1000, discount: 0, amount: 2000, packSize: 0, packUnit: '' });
    expect(i.id).toBeTruthy();
    expect(sanitizeItem({ name: 'x', qty: 1, unitPrice: 0, amount: -3000 }).amount).toBe(-3000);
    expect(sanitizeItem({}).name).toBe('(품목명 없음)');
  });
  it('없는 날짜는 그달 마지막 날로(그달 합계 유지), 알아볼 수 없으면 오늘로', () => {
    expect(normalizeDate('2026-02-30')).toBe('2026-02-28');
    expect(normalizeDate('2028-02-31')).toBe('2028-02-29');
    expect(normalizeDate('2026-04-31')).toBe('2026-04-30');
    expect(normalizeDate('2026-13-01')).toBe('2026-11-04');
    expect(normalizeDate('어제')).toBe('2026-11-04');
    expect(normalizeDate('2026-10-28')).toBe('2026-10-28');
  });
  it('영수증: 결제 구분이 세금계산서가 아니면 발행 여부는 항상 false, 없는 날짜는 그달 말일로', () => {
    expect(sanitizePurchase({ payType: 'card', taxIssued: true }).taxIssued).toBe(false);
    expect(sanitizePurchase({ payType: 'tax', taxIssued: 1 }).taxIssued).toBe(true);
    expect(sanitizePurchase({ payType: 'cash' }).payType).toBe('');
    expect(sanitizePurchase({ date: '2026-02-30' }).date).toBe('2026-02-28');
    expect(sanitizePurchase({ date: '2026-10-28' }).date).toBe('2026-10-28');
    expect(sanitizePurchase({ vendor: '  ' }).vendor).toBe('(거래처 미상)');
  });
  it('메뉴: 품목 이름이 빈 재료는 빼고, 음수는 0으로', () => {
    const m = sanitizeMenu({ name: '진토닉', price: '9000', ingredients: [{ type: 'item', itemName: '', use: 30 }, { type: 'item', itemName: 'GIN', use: '45', packSize: -1 }, { type: 'manual', name: '', cost: -900 }] });
    expect(m.price).toBe(9000);
    expect(m.ingredients).toHaveLength(2);
    expect(m.ingredients[0]).toMatchObject({ type: 'item', itemName: 'GIN', use: 45, packSize: 0 });
    expect(m.ingredients[1]).toMatchObject({ type: 'manual', name: '기타 재료', cost: 0 });
  });
  it('분류: 빈 줄·중복 제거, 기타는 항상 포함, 비면 기본 목록', () => {
    expect(sanitizeCategories(['주류', '', ' 안주 ', '주류'])).toEqual(['주류', '안주', '기타']);
    expect(sanitizeCategories([])).toEqual(DEFAULT_CATEGORIES);
  });
  it('목표 원가율 기록: 잘못된 값은 버리고, 없으면 기본 25%', () => {
    expect(sanitizeCostTarget(null)).toEqual({ history: [{ value: 25, at: '2026-11-04', note: '기본값' }] });
    expect(sanitizeCostTarget({ history: [{ value: 0 }, { value: 'x' }, { value: 30.04, at: '2026-10-01' }] })).toEqual({ history: [{ value: 30, at: '2026-10-01' }] });
  });
  it('목표 원가율 입력 검사', () => {
    expect(parseTarget('27.55')).toBe(27.6);
    expect(() => parseTarget(0)).toThrow();
    expect(() => parseTarget(100)).toThrow();
    expect(() => parseTarget('abc')).toThrow();
  });
});

describe('저장 형식 변환 (migrate)', () => {
  it('처음 쓰는 기기: 빈 데이터', () => {
    const d = migrate(null);
    expect(d).toMatchObject({ version: DATA_VERSION, purchases: [], menus: [], categories: DEFAULT_CATEGORIES });
    expect(d.costTarget.history[0].value).toBe(25);
  });
  it('v1 데이터(원가·용량 필드 없음)도 그대로 읽힌다', () => {
    const v1 = { purchases: [{ id: 'a', date: '2026-10-28', vendor: '코스트코', payType: 'card', items: [{ id: 'i', name: '몽키숄더700ML', qty: 1, unitPrice: 49790, discount: 10000, amount: 39790 }] }], categories: ['주류·음료'] };
    const d = migrate(v1);
    expect(d.version).toBe(DATA_VERSION);
    expect(d.purchases[0].items[0]).toMatchObject({ amount: 39790, packSize: 0, packUnit: '' });
    expect(d.categories).toEqual(['주류·음료', '비품·집기', '시설·장비', '광고·운영비', '접대비', '회식비', '기타']); // v7: 투자 매입 분류가 '기타' 앞에 더해짐
    expect(d.menus).toEqual([]);
  });
  it('밖에서 들어온 데이터는 현재 버전 표시가 있어도 전부 검사, 앱이 저장한 데이터만 빠르게 통과', () => {
    const forged = { ...migrate(null), purchases: [{ id: 'x', date: 'bad', items: [{ name: 'a', qty: 'x' }] }] }; // 현재 형식의 모든 칸을 갖춘 데이터에 잘못된 영수증만 넣음
    expect(migrate(forged).purchases[0].date).toBe('2026-11-04');
    expect(migrate(forged).purchases[0].items[0].qty).toBe(0);
    expect(migrate(forged, { trusted: true })).toBe(forged);
  });
  it('깨진 항목(null 등)이 있어도 멈추지 않고 그 항목만 버린다', () => {
    const d = migrate({ purchases: [null, 'x', { id: 'a', date: '2026-10-28', vendor: 'v', items: [null, { name: 'i', qty: 1, unitPrice: 5, amount: 5 }] }], menus: [null, { id: 'm', name: 'n', price: 1, ingredients: [null] }] });
    expect(d.purchases).toHaveLength(1);
    expect(d.purchases[0].items).toHaveLength(1);
    expect(d.menus).toHaveLength(1);
    expect(d.menus[0].ingredients).toEqual([]);
    expect(() => sanitizePurchase(null)).not.toThrow();
  });
  it('예전 저장소에 남은 내역 합치기: 없는 영수증·메뉴만 더함', () => {
    const cur = migrate({ purchases: [{ id: 'a', date: '2026-10-01', vendor: 'v', items: [] }], menus: [{ id: 'm1', name: 'x', price: 1 }] });
    const old = migrate({ purchases: [{ id: 'a', date: '2026-09-01', vendor: 'OLD', items: [] }, { id: 'b', date: '2026-10-02', vendor: 'new', items: [] }], menus: [{ id: 'm2', name: 'y', price: 1 }] });
    const { data, added } = mergeLegacy(cur, old);
    expect(added).toBe(2);
    expect(data.purchases.map((p) => [p.id, p.vendor])).toEqual([['a', 'v'], ['b', 'new']]); // 같은 id 는 현재 것을 유지
    expect(data.menus.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(mergeLegacy(cur, cur)).toEqual({ data: cur, added: 0 });
  });
  it('v2 데이터: 메뉴 분류가 없으면 기본 분류, 메뉴는 미분류로', () => {
    const d = migrate({ version: 2, menus: [{ id: 'm', name: '진토닉', price: 9000 }] }, { trusted: true });
    expect(d.version).toBe(DATA_VERSION);
    expect(d.menuCategories).toEqual(['커피', '위스키', '칵테일', '맥주', '티', '디저트']);
    expect(d.menus[0].category).toBe('');
  });
  it('메뉴에 적힌 분류가 목록에 없으면 목록 끝에 더하고, 예약어(전체·미분류)는 분류로 쓰지 않음', () => {
    const d = migrate({ menuCategories: ['커피', ' 커피 ', '전체', ''], menus: [{ name: 'a', category: '와인' }, { name: 'b', category: '미분류' }] });
    expect(d.menuCategories).toEqual(['커피', '와인']);
    expect(d.menus.map((m) => m.category)).toEqual(['와인', '']);
  });
  it('v3 데이터: 최소 마진 기록이 없으면 빈 상태로 시작', () => {
    const d = migrate({ version: 3, menuCategories: ['위스키'], menus: [] }, { trusted: true });
    expect(d.version).toBe(DATA_VERSION);
    expect(d.minMargins).toEqual({});
  });
  it('최소 마진 기록 정리: 없는 분류·잘못된 값 정리', () => {
    expect(sanitizeMinMargins({ 위스키: [{ value: '12000.4', at: '2026-11-04' }, null], 없는분류: [{ value: 1 }], 칵테일: [] }, ['위스키', '칵테일'])).toEqual({
      위스키: [{ value: 12000, bottle: 0, at: '2026-11-04' }],
    });
    expect(sanitizeMinMargins(null, ['위스키'])).toEqual({});
  });
  it('최소 마진 입력 검사', () => {
    expect(parseMargin('')).toBe(0);
    expect(parseMargin('12000')).toBe(12000);
    expect(() => parseMargin('-1')).toThrow();
    expect(() => parseMargin('abc')).toThrow();
  });
  it('v5 데이터: 메뉴 보틀 판매가는 0(안 팜), 최소 마진 기록에 보틀 0', () => {
    const d = migrate({ version: 5, menuCategories: ['위스키'], menus: [{ id: 'm', name: 'x', price: 1 }], minMargins: { 위스키: [{ value: 12000, at: '2026-11-04' }] } }, { trusted: true });
    expect(d.version).toBe(DATA_VERSION);
    expect(d.menus[0].bottlePrice).toBe(0);
    expect(d.minMargins.위스키).toEqual([{ value: 12000, bottle: 0, at: '2026-11-04' }]);
  });
  it('이미 정리된 데이터는 다시 넣어도 같다', () => {
    const once = migrate({ purchases: [{ id: 'a', date: '2026-10-28', vendor: 'x', createdAt: 1, items: [{ id: 'i', name: 'y', qty: 1, unitPrice: 10, amount: 10 }] }] });
    expect(migrate(JSON.parse(JSON.stringify(once)))).toEqual(once);
  });
});

describe('묶음(박스) 매입', async () => {
  const { isBulkOf } = await import('../../src/lib/model.js');
  const { draftFromOcr } = await import('../../src/lib/draft.js');
  const { normalizePoints } = await import('../../src/lib/aggregate.js');
  it('이번 용량이 예전 낱개 용량의 정수배면 박스로 봄', () => {
    expect(isBulkOf({ packSize: 12000, packUnit: 'ml' }, { packSize: 1000, packUnit: 'ml' })).toBe(true);
    expect(isBulkOf({ packSize: 1500, packUnit: 'ml' }, { packSize: 1000, packUnit: 'ml' })).toBe(false);
    expect(isBulkOf({ packSize: 12000, packUnit: 'g' }, { packSize: 1000, packUnit: 'ml' })).toBe(false);
  });
  it('인식 결과가 박스(1L×12)면 예전 1L 기록으로 덮어쓰지 않음, 낱개면 예전 기록 우선', () => {
    const specOf = () => ({ packSize: 1000, packUnit: 'ml' });
    const r = (name, packSize = 0) => ({ date: '2026-11-08', vendor: 'x', items: [{ name, category: '기타', qty: 2, unitPrice: 30000, amount: 60000, packSize, packUnit: packSize ? 'ml' : '' }] });
    expect(draftFromOcr(r('서울우유 1L×12', 12000), '2026-11-08', specOf).draft.items[0]).toMatchObject({ packSize: 12000 });
    expect(draftFromOcr(r('서울우유 1L×12'), '2026-11-08', specOf).draft.items[0]).toMatchObject({ packSize: 12000 }); // 이름에서 추정
    expect(draftFromOcr(r('서울우유 1L', 900), '2026-11-08', specOf).draft.items[0]).toMatchObject({ packSize: 1000, _specFrom: 'history' });
  });
  it('가격 추이: 병과 박스가 섞이면 최근 용량 기준으로 환산', () => {
    const pts = [
      { price: 30000, packSize: 12000, packUnit: 'ml' },
      { price: 2800, packSize: 1000, packUnit: 'ml' },
    ];
    const n = normalizePoints(pts);
    expect(n.base).toEqual({ packSize: 1000, packUnit: 'ml' });
    expect(n.points[0]).toMatchObject({ price: 2500, origPrice: 30000 });
    expect(normalizePoints([pts[1], pts[1]]).base).toBeNull();
  });
});

describe('백업 합치기 (예전 앱·다른 기기에서 넣은 매입 옮기기)', async () => {
  const { mergeBackup, migrate } = await import('../../src/lib/model.js');
  const { findDuplicate } = await import('../../src/lib/duplicate.js');
  const it2 = (await import('vitest')).it;
  it2('빠진 매입만 더하고, 같은 id·같은 날짜·거래처·합계는 건너뜀, 새 분류는 기타 앞에', () => {
    const cur = migrate({ version: 8, categories: ['주류·음료', '기타'], purchases: [
      { id: 'a', date: '2026-12-01', vendor: '서광컴퍼니', items: [{ name: '진', category: '주류·음료', qty: 1, unitPrice: 30000, amount: 30000 }] },
    ] });
    const bak = migrate({ purchases: [
      { id: 'a', date: '2026-12-01', vendor: '서광컴퍼니', items: [{ name: '진', category: '주류·음료', qty: 1, unitPrice: 30000, amount: 30000 }] },
      { id: 'x', date: '2026-12-01', vendor: '(주)서광컴퍼니', items: [{ name: '진', category: '주류·음료', qty: 1, unitPrice: 30000, amount: 30000 }] }, // 같은 영수증
      { id: 'b', date: '2026-12-02', vendor: '코스트코', items: [{ name: '레몬', category: '과일', qty: 1, unitPrice: 9990, amount: 9990 }] },
    ], categories: ['과일', '기타'] });
    const r = mergeBackup(cur, bak, (list, p) => !!findDuplicate(list, p));
    expect(r).toMatchObject({ added: 1, skipped: 2 });
    expect(r.data.purchases.map((p) => p.id)).toEqual(['a', 'b']);
    expect(r.data.categories).toEqual(['주류·음료', '접대비', '회식비', '과일', '기타']);
    expect(mergeBackup(cur, migrate({ purchases: [] })).data).toBe(cur);
  });
});
