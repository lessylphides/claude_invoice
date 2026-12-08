import { describe, it, expect } from 'vitest';
import { csvCell, purchasesCsv } from '../../src/lib/csv.js';
import { draftFromOcr, fillSpec } from '../../src/lib/draft.js';

describe('CSV', () => {
  it('따옴표 이스케이프', () => expect(csvCell('a"b')).toBe('"a""b"'));
  it('엑셀 수식 실행 방지 (음수는 그대로)', () => {
    expect(csvCell('=SUM(A1)')).toBe(`"'=SUM(A1)"`);
    expect(csvCell('+82')).toBe(`"'+82"`);
    expect(csvCell('@cmd')).toBe(`"'@cmd"`);
    expect(csvCell('-x')).toBe(`"'-x"`);
    expect(csvCell(-3000)).toBe('"-3000"');
    expect(csvCell(null)).toBe('""');
  });
  it('BOM, 머리글, 날짜순, 결제 구분 표시', () => {
    const csv = purchasesCsv([
      { date: '2026-11-03', vendor: 'B', payType: 'tax', taxIssued: false, items: [{ name: '양파', category: '채소', qty: 1, unit: '망', unitPrice: 31000, discount: 1000, amount: 30000, packSize: 20000, packUnit: 'g' }] },
      { date: '2026-11-01', vendor: 'A', payType: 'card', taxIssued: false, items: [{ name: '우유', category: '유제품', qty: 2, unit: '', unitPrice: 2500, discount: 0, amount: 5000, packSize: 0, packUnit: '' }] },
    ]);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0].split(',')).toHaveLength(13);
    expect(lines[1]).toBe('"2026-11-01","A","카드","","우유","유제품","2","","","","2500","0","5000"');
    expect(lines[2]).toBe('"2026-11-03","B","세금계산서","미발행","양파","채소","1","망","20000","g","31000","1000","30000"');
  });
});

describe('인식 결과 → 입력 초안', () => {
  const base = { documentType: '영수증', date: '2026-10-28', vendor: '코스트코', paymentHint: 'card', total: 51900, items: [{ name: '멈', category: '주류·음료', qty: 1, unit: '', unitPrice: 65900, discount: 14000, amount: 51900, packSize: 0, packUnit: '' }] };

  it('그대로 옮기고 결제 구분을 정함', () => {
    const { draft, note } = draftFromOcr(base, '2026-11-04');
    expect(draft).toMatchObject({ date: '2026-10-28', vendor: '코스트코', payType: 'card', taxIssued: false });
    expect(draft.items[0]).toMatchObject({ amount: 51900, discount: 14000, unitPrice: 65900 });
    expect(note).toBe('');
  });
  it('세금계산서 문서면 세금계산서 + 발행 받음', () => {
    expect(draftFromOcr({ ...base, documentType: '세금계산서', paymentHint: 'unknown' }, 'x').draft).toMatchObject({ payType: 'tax', taxIssued: true });
    expect(draftFromOcr({ ...base, paymentHint: 'tax' }, 'x').draft).toMatchObject({ payType: 'tax', taxIssued: false });
    expect(draftFromOcr({ ...base, paymentHint: 'cash' }, 'x').draft.payType).toBe('');
  });
  it('날짜를 못 읽거나 합계가 다르면 안내', () => {
    const { draft, note } = draftFromOcr({ ...base, date: '2026-13-01', total: 60000 }, '2026-11-04');
    expect(draft.date).toBe('2026-11-04');
    expect(note).toContain('날짜를 읽지 못해');
    expect(note).toContain('품목 합계(51,900원)와 문서 합계(60,000원)');
  });
  it('단가가 없으면 (금액+할인)/수량, 금액이 없으면 수량×단가-할인', () => {
    const a = draftFromOcr({ ...base, items: [{ name: 'x', qty: 2, unitPrice: 0, discount: 1000, amount: 9000 }] }, 'x').draft.items[0];
    expect(a.unitPrice).toBe(5000);
    const b = draftFromOcr({ ...base, items: [{ name: 'x', qty: 2, unitPrice: 5000, discount: 1000, amount: 0 }] }, 'x').draft.items[0];
    expect(b.amount).toBe(9000);
  });
  it('품목이 없고 합계만 있으면 "합계" 한 줄', () => {
    const { draft } = draftFromOcr({ ...base, items: [], total: 12000 }, 'x');
    expect(draft.items).toHaveLength(1);
    expect(draft.items[0]).toMatchObject({ name: '합계', amount: 12000 });
  });
  it('용량: 이전 기록 > 인식값 > 이름에서 추정', () => {
    const specOf = (n) => (n === '케이크' ? { packSize: 7, packUnit: '개' } : null);
    const items = draftFromOcr(
      {
        ...base,
        items: [
          { name: '케이크', qty: 1, unitPrice: 100, amount: 100, packSize: 8, packUnit: '개' },
          { name: '몽키700ML', qty: 1, unitPrice: 100, amount: 100, packSize: 750, packUnit: 'ml' },
          { name: '블루베리510G', qty: 1, unitPrice: 100, amount: 100, packSize: 0, packUnit: '' },
          { name: '대파', qty: 1, unitPrice: 100, amount: 100, packSize: 0, packUnit: '' },
        ],
      },
      'x',
      specOf,
    ).draft.items;
    expect(items.map((i) => [i.packSize, i.packUnit, i._specFrom ?? null])).toEqual([
      [7, '개', 'history'],
      [750, 'ml', null],
      [510, 'g', null],
      [0, '', null],
    ]);
  });
  it('fillSpec: 채우면 true', () => {
    const it = { name: '대파' };
    expect(fillSpec(it, () => null)).toBe(false);
    expect(fillSpec({ name: '우유1L' }, () => null)).toBe(true);
  });
});

describe('승인번호·결제 시각 (같은 영수증인지 가릴 때)', () => {
  it('인식 결과의 docNo·docTime 이 초안과 장부에 남음', async () => {
    const { draft } = draftFromOcr({ documentType: '영수증', date: '2026-11-28', vendor: '리프레셔스', paymentHint: 'card', docNo: '30012345', docTime: '14:05', items: [{ name: '브라우니 크래커', category: '기타', qty: 1, unit: 'kg', unitPrice: 30000, discount: 0, amount: 30000, packSize: 1000, packUnit: 'g' }], total: 30000 }, '2026-11-28');
    expect(draft).toMatchObject({ docNo: '30012345', docTime: '14:05' });
    const { sanitizePurchase } = await import('../../src/lib/model.js');
    expect(sanitizePurchase({ ...draft, items: draft.items })).toMatchObject({ docNo: '30012345', docTime: '14:05' });
    expect(sanitizePurchase({ date: '2026-11-28', vendor: 'x', items: [], docNo: '2026-1128 41000012<script>', docTime: '25시' })).toMatchObject({ docNo: '2026-112841000012script', docTime: '' });
    expect(sanitizePurchase({ date: '2026-11-28', vendor: 'x', items: [] })).toMatchObject({ docNo: '', docTime: '' }); // 예전 기록
  });
});

describe('지출증빙(현금영수증) 결제 구분', () => {
  it('인식 결과 receipt → 지출증빙, 장부·합계·CSV 에 따로', async () => {
    const r = { documentType: '영수증', date: '2026-11-28', vendor: '리프레셔스', paymentHint: 'receipt', docNo: '', docTime: '', items: [{ name: '브라우니 크래커', category: '기타', qty: 1, unit: 'kg', unitPrice: 30000, discount: 0, amount: 30000, packSize: 1000, packUnit: 'g' }], total: 30000 };
    const { draft } = draftFromOcr(r, '2026-11-28');
    expect(draft).toMatchObject({ payType: 'receipt', taxIssued: false });
    const { sanitizePurchase } = await import('../../src/lib/model.js');
    const p = sanitizePurchase(draft);
    expect(p.payType).toBe('receipt');
    const { paySummary } = await import('../../src/lib/aggregate.js');
    const s = paySummary([p, sanitizePurchase({ date: '2026-11-28', vendor: 'x', payType: 'tax', items: [{ name: 'a', amount: 1000, qty: 1, unitPrice: 1000 }] })]);
    expect(s).toMatchObject({ receipt: 30000, tax: 1000, taxPending: 1000, none: 0 }); // 지출증빙은 미발행 계산서에 안 섞임
    expect(purchasesCsv([p])).toContain('지출증빙(현금영수증)');
    expect(draftFromOcr({ ...r, paymentHint: 'cash' }, '2026-11-28').draft.payType).toBe(''); // 증빙 없는 현금은 미지정
  });
});

describe('배송비 줄', () => {
  it('배송비·택배비는 광고·운영비 분류로, 용량 없이 (메뉴 재료가 아님)', async () => {
    const { isShippingLine } = await import('../../src/lib/draft.js');
    const { draft } = draftFromOcr({ documentType: '영수증', date: '2026-12-08', vendor: '쿠팡', paymentHint: 'card', docNo: '', docTime: '', items: [
      { name: '토닉워터 24개', category: '주류·음료', qty: 1, unit: '박스', unitPrice: 30000, discount: 0, amount: 30000, packSize: 24, packUnit: '병' },
      { name: '배송비', category: '기타', qty: 1, unit: '', unitPrice: 3000, discount: 3000, amount: 0, packSize: 0, packUnit: '' },
    ], total: 30000 }, '2026-12-08');
    expect(draft.items[1]).toMatchObject({ name: '배송비', category: '광고·운영비', amount: 0, discount: 3000, packSize: 0 });
    expect(draft.items[0].category).toBe('주류·음료');
    expect(['택배비', '운임', '배달료', 'Shipping fee'].every(isShippingLine)).toBe(true);
    expect(isShippingLine('배송 박스')).toBe(false);
  });
});
