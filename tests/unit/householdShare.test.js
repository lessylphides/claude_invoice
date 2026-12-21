// 가계부로 보내기: 개인 품목 → 가계부 형식, 영수증 전체 할인 나누기, 링크(토큰) 만들기·읽기·만료
import { describe, it, expect } from 'vitest';
import { buildHouseholdShare, personalDiscountShare, adjustStoreDiscounts, cleanHouseholdShare } from '../../src/lib/householdShare.js';
import { handleHouseholdShare, cleanHouseholdShares, SHARE_TTL, SHARE_KEY_HEADER } from '../../src/worker/householdShare.js';

const I = (name, amount, extra = {}) => ({ name, qty: 1, unitPrice: amount, discount: 0, amount, unit: '', packSize: 0, packUnit: '', category: '기타', ...extra });
const receipt = { date: '2026-12-11', vendor: '(주)코스트코코리아 광명점', payType: 'card', docNo: '00114954', docTime: '14:30' };

describe('개인 품목 → 가계부 형식', () => {
  it('영수증 전체 할인은 금액 비율대로 개인 몫만, 매장 장부엔 매장 몫만 남김', () => {
    const store = [I('KS LONDON DRY GIN', 30000), I('멤버십 할인', -4000, { unitPrice: -4000 })];
    const personal = [I('키친타월', 10000), I('세제', 12000, { qty: 2, unitPrice: 7000, discount: 2000, packSize: 3000, packUnit: 'ml' })];
    // 매장 30,000 · 개인 22,000 → 4,000 × 22/52 = 1,692
    expect(personalDiscountShare(store, personal)).toBe(1692);
    const s = buildHouseholdShare(receipt, store, personal);
    expect(s).toMatchObject({ v: 1, spent_on: '2026-12-11', paid_at: '14:30', store_name: '(주)코스트코코리아 광명점', payment_method: 'card', card_issuer: null, approval_no: '00114954', receipt_discount: 1692, total_amount: 22000 - 1692, receipt_total: 48000, sender: '코스트노트' });
    // 품목: amount = 품목 할인 뺀 금액, net = amount − 나눠 걸린 전체 할인 (10,000·12,000 → 769 · 923)
    expect(s.items[0]).toMatchObject({ raw_name: '키친타월', amount: 10000, discount: 0, net_amount: 10000 - 769 });
    expect(s.items[1]).toEqual({ raw_name: '세제', quantity: 2, unit: null, volume: 3000, volume_unit: 'ml', unit_price: 7000, discount: 2000, amount: 12000, net_amount: 12000 - 923 });
    // Σamount − receipt_discount = total_amount
    expect(s.items.reduce((t, i) => t + i.amount, 0) - s.receipt_discount).toBe(s.total_amount);
    expect(s.items.reduce((t, i) => t + i.net_amount, 0)).toBe(s.total_amount);
    const left = adjustStoreDiscounts(store, 1692);
    expect(left[1].amount).toBe(-4000 + 1692);
    expect(left.reduce((t, i) => t + i.amount, 0) + s.total_amount).toBe(30000 + 22000 - 4000); // 둘 합 = 영수증 합계
    expect(adjustStoreDiscounts(store, 0)).toBe(store);
  });
  it('결제 시각은 두 자리 시로 (9:05 → 09:05), 시각이 아니면 null', () => {
    expect(buildHouseholdShare({ ...receipt, docTime: '9:05' }, [], [I('a', 1)]).paid_at).toBe('09:05');
    expect(buildHouseholdShare({ ...receipt, docTime: '14:30' }, [], [I('a', 1)]).paid_at).toBe('14:30');
    expect(buildHouseholdShare({ ...receipt, docTime: '25:00' }, [], [I('a', 1)]).paid_at).toBeNull();
    const s = buildHouseholdShare(receipt, [], [I('a', 1)]);
    expect(cleanHouseholdShare({ ...s, paid_at: '9:05' }).paid_at).toBe('09:05'); // 예전 앱이 보낸 것도 서버에서 맞춤
    expect(cleanHouseholdShare({ ...s, paid_at: 'x' }).paid_at).toBeNull();
  });
  it('결제 구분: 카드 card, 지출증빙 cash, 세금계산서 transfer', () => {
    expect(buildHouseholdShare({ ...receipt, payType: 'receipt' }, [], [I('a', 1)]).payment_method).toBe('cash');
    expect(buildHouseholdShare({ ...receipt, payType: 'tax', docTime: '' }, [], [I('a', 1)])).toMatchObject({ payment_method: 'transfer', paid_at: null });
  });
  it('서버에서 받은 내용 정리: 모양이 틀리면 null', () => {
    expect(cleanHouseholdShare({ v: 1, spent_on: '2026-12-11', items: [] })).toBeNull();
    expect(cleanHouseholdShare({ v: 2, spent_on: '2026-12-11', items: [{}] })).toBeNull();
    expect(cleanHouseholdShare({ v: 1, spent_on: '2026-12-11', payment_method: 'bitcoin', items: [{ raw_name: 'x', amount: '5', extra: 1 }] })).toMatchObject({ payment_method: 'card', items: [{ raw_name: 'x', amount: 5, quantity: 1 }] });
  });
});

function memKV() {
  const m = new Map();
  return {
    m,
    get: async (k, type) => (m.has(k) ? (type === 'json' ? JSON.parse(m.get(k)) : m.get(k)) : null),
    put: async (k, v) => void m.set(k, v),
    delete: async (k) => void m.delete(k),
    list: async ({ prefix }) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
  };
}
const user = async (u) => {
  if (String(u).endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: '11111111-2222-3333-4444-555555555555', email: 'a@b.c' }), { status: 200 });
  throw new Error(String(u));
};
const NOW = Date.parse('2026-12-11T03:00:00Z');
const res404 = (r) => r.status === 404;

describe('가계부 링크 (서버)', () => {
  const share = buildHouseholdShare(receipt, [I('진', 30000)], [I('키친타월', 10000)]);
  const make = (env, body = { share }, now = NOW) =>
    handleHouseholdShare(new Request('https://app.costnote.co.kr/api/share/household', { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify(body) }), env, { fetchImpl: user, now });
  const read = (env, token, now = NOW, key) => handleHouseholdShare(new Request(`https://app.costnote.co.kr/api/share/household?t=${encodeURIComponent(token)}`, { headers: key ? { [SHARE_KEY_HEADER]: key } : {} }), env, { now });

  it('로그인해서 만들면 추측 불가 토큰·링크, 만료 전엔 여러 번 읽고, 만료 410·없음 404, 청소', async () => {
    const env = { BILLING: memKV(), HOUSEHOLD_APP_URL: 'https://household-ledger-bod.pages.dev/import' };
    const r = await (await make(env)).json();
    expect(r.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(r.url).toBe(`https://household-ledger-bod.pages.dev/import?t=${r.token}`);
    for (let i = 0; i < 2; i++) {
      const res = await read(env, r.token);
      expect(res.status).toBe(200);
      const got = await res.json();
      expect(got).toMatchObject({ v: 1, token: r.token, store_name: '(주)코스트코코리아 광명점', total_amount: 10000, items: [{ raw_name: '키친타월', net_amount: 10000 }] });
      expect(got.expires_at).toBe(new Date(NOW + SHARE_TTL).toISOString());
    }
    expect(res404(await read(env, 'A'.repeat(32)))).toBe(true);
    expect(res404(await read(env, '../../sub:x'))).toBe(true);
    const ex = await read(env, r.token, NOW + SHARE_TTL + 1);
    expect([ex.status, await ex.json()]).toEqual([410, { error: 'expired' }]);
    expect(await cleanHouseholdShares(env, NOW + SHARE_TTL + 1)).toEqual({ removed: 1 }); // 지난 날 횟수만 (만료 링크는 7일 더 410)
    expect(await cleanHouseholdShares(env, NOW + 2 * SHARE_TTL + 1)).toEqual({ removed: 1 });
    expect(env.BILLING.m.size).toBe(0);
  });
  it('비밀 헤더를 넣어 두면 그 값이 같을 때만', async () => {
    const env = { BILLING: memKV(), HOUSEHOLD_SHARE_KEY: 'k'.repeat(40) };
    const { token } = await (await make(env)).json();
    expect((await read(env, token)).status).toBe(401);
    expect((await read(env, token, NOW, 'x'.repeat(40))).status).toBe(401);
    expect((await read(env, token, NOW, 'k'.repeat(40))).status).toBe(200);
  });
  it('로그인 없거나 개인 품목이 없으면 거절, 가계부 주소가 없으면 url 은 null', async () => {
    const env = { BILLING: memKV() };
    expect((await handleHouseholdShare(new Request('https://app.costnote.co.kr/api/share/household', { method: 'POST', body: '{}' }), env, { fetchImpl: user })).status).toBe(401);
    expect((await make(env, { share: { v: 1, spent_on: '2026-12-11', items: [] } })).status).toBe(400);
    expect((await (await make(env)).json()).url).toBeNull();
  });
});
