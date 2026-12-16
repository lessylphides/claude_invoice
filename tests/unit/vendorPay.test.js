// 거래처 기본 결제 구분: 지난 매입이 세금계산서였던 거래처는 새 매입도 세금계산서로 미리 체크
import { describe, it, expect } from 'vitest';
import { vendorDefaultPay } from '../../src/lib/vendorPay.js';
import { draftFromOcr } from '../../src/lib/draft.js';

const p = (date, vendor, payType, createdAt = 0) => ({ date, vendor, payType, createdAt });

describe('vendorDefaultPay', () => {
  it('그 거래처의 가장 최근 매입이 세금계산서면 tax', () => {
    const list = [p('2026-11-12', 'TERRE DU SUD', 'tax'), p('2026-12-10', 'TERRE DU SUD', 'tax'), p('2026-12-11', '코스트코', 'card')];
    expect(vendorDefaultPay(list, 'TERRE DU SUD')).toBe('tax');
    expect(vendorDefaultPay(list, 'terre du sud')).toBe('tax'); // 대소문자·띄어쓰기 차이
    expect(vendorDefaultPay(list, '(주)TerreDuSud')).toBe('tax');
  });
  it('카드·지출증빙 거래처, 처음 보는 거래처, 빈 이름은 미리 체크하지 않음', () => {
    const list = [p('2026-12-11', '코스트코', 'card'), p('2026-12-01', '마트', 'receipt')];
    expect(vendorDefaultPay(list, '코스트코')).toBe('');
    expect(vendorDefaultPay(list, '마트')).toBe('');
    expect(vendorDefaultPay(list, '새 거래처')).toBe('');
    expect(vendorDefaultPay(list, '')).toBe('');
    expect(vendorDefaultPay([], 'A')).toBe('');
  });
  it('가장 최근 것만 봄: 최근에 카드로 바뀌었으면 따라가지 않고, 미지정 매입은 건너뜀', () => {
    expect(vendorDefaultPay([p('2026-11-01', 'A', 'tax'), p('2026-12-01', 'A', 'card')], 'A')).toBe('');
    expect(vendorDefaultPay([p('2026-11-01', 'A', 'card'), p('2026-12-01', 'A', 'tax')], 'A')).toBe('tax');
    expect(vendorDefaultPay([p('2026-11-01', 'A', 'tax'), p('2026-12-01', 'A', '')], 'A')).toBe('tax');
    expect(vendorDefaultPay([p('2026-12-01', 'A', 'tax', 1), p('2026-12-01', 'A', 'card', 2)], 'A')).toBe(''); // 같은 날이면 나중에 넣은 것
  });
});

describe('인식 초안: 증빙 없는 현금은 거래처 기본값을 쓰지 않게 표시', () => {
  const base = { documentType: '영수증', date: '2026-12-01', vendor: 'A', docNo: '', docTime: '', total: 1000, items: [{ name: 'x', category: '기타', qty: 1, unit: '', unitPrice: 1000, discount: 0, amount: 1000, packSize: 0, packUnit: '' }] };
  it('cash 만 noPayDefault', () => {
    expect(draftFromOcr({ ...base, paymentHint: 'cash' }, 'x').draft.noPayDefault).toBe(true);
    expect(draftFromOcr({ ...base, paymentHint: 'unknown' }, 'x').draft).not.toHaveProperty('noPayDefault');
  });
});
