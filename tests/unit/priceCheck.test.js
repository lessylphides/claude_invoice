// 단가 확인: 지난 매입 단가와 너무 다르면 경고
import { describe, it, expect } from 'vitest';
import { priceWarnings, warningsKey, ratioText } from '../../src/lib/priceCheck.js';
import { buildItemIndex } from '../../src/lib/itemIndex.js';

const I = (id, name, qty, amount, extra = {}) => ({ id, name, category: '기타', qty, unit: '', unitPrice: Math.round(amount / qty), discount: 0, amount, packSize: 0, packUnit: '', ...extra });
const purchases = [
  { id: 'old', date: '2026-11-01', vendor: 'A', createdAt: 1, items: [I('o1', '브라우니 크래커', 2, 6000)] },
  { id: 'p1', date: '2026-12-01', vendor: 'A', createdAt: 2, items: [I('a', '브라우니 크래커', 1, 3000), I('b', '디카페인', 1, 20000, { packSize: 1000, packUnit: 'g' }), I('c', '무료 샘플', 1, 0)] },
];
const idx = buildItemIndex(purchases);
const check = (items, opts) => priceWarnings(items, (n) => idx.history(n), opts);

describe('priceWarnings', () => {
  it('가장 최근 매입 단가의 1.5배를 넘거나 0.6배에 못 미치면 경고', () => {
    expect(check([I('x', '브라우니 크래커', 1, 12000)])).toEqual([{ id: 'x', name: '브라우니 크래커', price: 12000, prev: 3000, prevDate: '2026-12-01', ratio: 4, perUnit: '' }]);
    expect(check([I('x', '브라우니 크래커', 1, 1500)])).toHaveLength(1); // 0.5배
    expect(check([I('x', '브라우니 크래커', 1, 4500)])).toEqual([]); // 딱 1.5배까지는 통과
    expect(check([I('x', '브라우니 크래커', 1, 1800)])).toEqual([]); // 딱 0.6배
    expect(check([I('x', '브라우니크래커', 3, 9600)])).toEqual([]); // 수량이 달라도 1개 단가로 (3,200원)
  });
  it('용량이 다르면 용량당 단가로 비교 (500g 10,000원 = 1kg 20,000원)', () => {
    expect(check([I('x', '디카페인', 1, 10000, { packSize: 500, packUnit: 'g' })])).toEqual([]);
    expect(check([I('x', '디카페인', 1, 30000, { packSize: 500, packUnit: 'g' })])[0]).toMatchObject({ prev: 10000, ratio: 3, perUnit: 'g' });
    // 용량을 안 적었으면 1개 단가끼리
    expect(check([I('x', '디카페인', 1, 10000)])).toHaveLength(1);
  });
  it('처음 사는 품목·금액 0·할인 줄·이름 없는 줄은 보지 않고, 고치는 영수증 자신은 비교에서 뺌', () => {
    expect(check([I('x', '크리스마스 블렌드', 1, 999999), I('y', '무료 샘플', 1, 50000), I('z', '멤버십 할인', 1, -4000), I('w', '', 1, 5)])).toEqual([]);
    expect(check([I('a', '브라우니 크래커', 1, 3000)], { exceptId: 'p1' })).toEqual([]); // 지난번(11/1) 3,000원과 같음
    expect(check([I('a', '브라우니 크래커', 1, 9000)], { exceptId: 'p1' })[0]).toMatchObject({ prev: 3000, prevDate: '2026-11-01' });
  });
  it('같은 경고인지 가리는 값, 차이 글', () => {
    const w = check([I('x', '브라우니 크래커', 1, 12000)]);
    expect(warningsKey(w)).toBe(warningsKey(check([I('x', '브라우니 크래커', 1, 12000)])));
    expect(warningsKey(w)).not.toBe(warningsKey(check([I('x', '브라우니 크래커', 1, 13000)])));
    expect(ratioText(4)).toBe('4배');
    expect(ratioText(2.46)).toBe('2.5배');
    expect(ratioText(1.7)).toBe('+70%');
    expect(ratioText(0.3)).toBe('−70%');
  });
});
