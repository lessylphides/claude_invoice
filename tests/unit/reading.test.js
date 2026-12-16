// 한글 발음으로 찾기: 발음 비교(비슷한 철자), 발음이 필요한 이름, 서버(/api/readings), 커넥터 검색, 거래처 기본 결제 구분
import { describe, it, expect } from 'vitest';
import { koFold, koSkeleton, wantsReading, readingMatches, nameMatches, soundsSame, missingReadings, readingKey } from '../../src/lib/reading.js';
import { handleReadings, getReadings, READING_MODEL } from '../../src/worker/readings.js';
import { vendorDefaultPay } from '../../src/lib/vendorPay.js';
import { searchPurchases } from '../../src/worker/mcp/tools.js';
import { migrate } from '../../src/lib/model.js';

const R = { [readingKey('Montlouis-sur-Loire 2022 750ML')]: '몽루이 쉬르 루아르', [readingKey('TERRE DU SUD')]: '테르 뒤 쉬드', [readingKey('Laphroaig 10Y')]: '라프로익' };

describe('발음 비교', () => {
  it('된소리·거센소리, ㅐ·ㅔ·ㅖ 는 같은 소리로', () => {
    expect(koFold('떼르')).toBe(koFold('테르'));
    expect(koFold('뗴르')).toBe(koFold('테르'));
    expect(koFold('맥캘란')).not.toBe(koFold('맥켈롱'));
    expect(koSkeleton('떼르 뒤 쉬드')).toEqual(['dr', 'd', 'sd']);
  });
  it('한글 검색어가 발음의 일부면 맞음 (띄어쓰기 무시, 비슷한 철자)', () => {
    expect(readingMatches('몽루이 쉬르 루아르', '몽루이')).toBe(true);
    expect(readingMatches('몽루이 쉬르 루아르', '쉬르루아르')).toBe(true);
    expect(readingMatches('테르 뒤 쉬드', '떼르')).toBe(true);
    expect(readingMatches('테르 뒤 쉬드', '뗴르')).toBe(true);
    expect(readingMatches('라프로익', '라프로잌')).toBe(true);
    expect(readingMatches('라프로익', '글렌')).toBe(false);
    expect(readingMatches('', '몽루이')).toBe(false);
    expect(readingMatches('몽루이', 'mont')).toBe(false); // 한글 검색어만
  });
  it('모음이 달라도 자음 3개 이상이 낱말 첫머리부터 이어지면 맞음, 2개 이하는 안 봄', () => {
    expect(readingMatches('테르 뒤 쉬드', '트레 드 수드')).toBe(true);
    expect(readingMatches('테르 뒤 쉬드', '트레드')).toBe(true);
    expect(readingMatches('테르 뒤 쉬드', '트레')).toBe(false);
    expect(readingMatches('테르 뒤 쉬드', '드 수드')).toBe(true); // 둘째 낱말부터
    expect(readingMatches('탈리스커', '트레 드 수드')).toBe(false);
  });
  it('nameMatches: 이름 일부 · 한글 이름의 비슷한 철자 · 영어 이름의 한글 발음', () => {
    expect(nameMatches('Montlouis-sur-Loire 2022 750ML', 'montlouis', R)).toBe(true);
    expect(nameMatches('Montlouis-sur-Loire 2022 750ML', '몽루이', R)).toBe(true);
    expect(nameMatches('Montlouis-sur-Loire 2022 750ML', '몽루이')).toBe(false); // 발음을 아직 못 받음
    expect(nameMatches('TERRE DU SUD', '떼르', R)).toBe(true);
    expect(nameMatches('떼르 뒤 쉬드 와인', '테르')).toBe(true);
    expect(nameMatches('양파 20kg', '대파', R)).toBe(false);
    expect(nameMatches('양파', '', R)).toBe(false);
  });
  it('soundsSame: 한글로 읽힌 거래처 = 영어 상호의 발음', () => {
    expect(soundsSame('떼르 뒤 쉬드', '테르 뒤 쉬드')).toBe(true);
    expect(soundsSame('트레 드 수드', '테르 뒤 쉬드')).toBe(true);
    expect(soundsSame('떼르', '테르 뒤 쉬드')).toBe(false);
    expect(soundsSame('다래', '테르')).toBe(false); // 자음 2개뿐이면 같다고 보지 않음
    expect(soundsSame('TERRE', '테르 뒤 쉬드')).toBe(false);
  });
  it('발음이 필요한 이름: 로마자 3자 이상 (단위만 영어인 이름은 아님)', () => {
    expect(wantsReading('TERRE DU SUD')).toBe(true);
    expect(wantsReading('KS LONDON DRY GIN 1.75L')).toBe(true);
    expect(wantsReading('몽키숄더700ML')).toBe(false);
    expect(wantsReading('양파 20kg')).toBe(false);
    expect(wantsReading('콜라 1BOX')).toBe(false);
    const ps = [{ vendor: 'TERRE DU SUD', items: [{ name: 'Montlouis-sur-Loire 2022 750ML' }, { name: '양파' }, { name: 'montlouis sur loire 2022 750ml' }] }];
    expect(missingReadings(ps, {})).toEqual(['TERRE DU SUD', 'Montlouis-sur-Loire 2022 750ML']);
    expect(missingReadings(ps, R)).toEqual([]);
  });
});

describe('찾기에 쓰이는 곳', () => {
  const data = migrate({
    version: 8,
    purchases: [
      { id: 'a', date: '2026-11-12', vendor: 'TERRE DU SUD', payType: 'tax', taxIssued: true, items: [{ id: 'i1', name: 'Montlouis-sur-Loire 2022 750ML', category: '주류·음료', qty: 6, unitPrice: 30000, amount: 180000 }] },
      { id: 'b', date: '2026-11-13', vendor: '가락청과', payType: 'card', items: [{ id: 'i2', name: '양파', category: '채소·과일', qty: 1, unitPrice: 5000, amount: 5000 }] },
    ],
  });
  it('커넥터 search_purchases: 품목·거래처 모두 한글 발음으로', () => {
    expect(searchPurchases(data, { query: '몽루이' }, R).purchases.map((p) => p.vendor)).toEqual(['TERRE DU SUD']);
    expect(searchPurchases(data, { vendor: '트레 드 수드' }, R).purchases.map((p) => p.date)).toEqual(['2026-11-12']);
    expect(searchPurchases(data, { vendor: '떼르' }).purchases).toEqual([]);
    expect(searchPurchases(data, { vendor: 'terre' }).purchases).toHaveLength(1);
  });
  it('거래처 기본 결제 구분: 영수증에서 거래처가 한글로 읽혀도 같은 곳', () => {
    expect(vendorDefaultPay(data.purchases, '떼르 뒤 쉬드', R)).toBe('tax');
    expect(vendorDefaultPay(data.purchases, '떼르 뒤 쉬드')).toBe('');
    expect(vendorDefaultPay(data.purchases, '가락청과', R)).toBe('');
  });
});

describe('서버 /api/readings', () => {
  const kv = () => {
    const m = new Map();
    return { m, get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => void m.set(k, v), delete: async (k) => void m.delete(k), list: async () => ({ keys: [], list_complete: true }) };
  };
  const fake = (answer) => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      const j = (status, b) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      if (u.endsWith('/auth/v1/user')) return init.headers.authorization === 'Bearer jwt' ? j(200, { id: 'u1' }) : j(401, {});
      if (u.includes('api.anthropic.com')) {
        const sent = JSON.parse(init.body);
        calls.push(sent);
        if (answer === 'fail') return j(500, { type: 'error', error: { type: 'api_error', message: 'x' } });
        return j(200, { id: 'm', type: 'message', role: 'assistant', model: READING_MODEL, stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'text', text: JSON.stringify({ readings: answer }) }] });
      }
      throw new Error(`unexpected ${u}`);
    };
    return { fetchImpl, calls };
  };
  const req = (names, token = 'jwt') => new Request('https://app.costnote.co.kr/api/readings', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ names }) });
  const read = async (res) => ({ status: res.status, body: await res.json() });

  it('새 이름만 Claude 에 묻고 보관, 다음에는 묻지 않음. 비용은 통계에 더하되 인식 횟수에는 안 넣음', async () => {
    const env = { ANTHROPIC_API_KEY: 'sk-test', BILLING: kv() };
    const f = fake([{ name: 'TERRE DU SUD', reading: '테르 뒤 쉬드' }, { name: 'XQZ-11', reading: 'not hangul' }]);
    const r = await read(await handleReadings(req(['TERRE DU SUD', '양파', 'XQZ-11', 'ABCD', 'TERRE DU SUD']), env, f));
    expect(r).toEqual({ status: 200, body: { readings: { 'TERRE DU SUD': '테르 뒤 쉬드', 'XQZ-11': '', ABCD: '' }, pending: false } });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].model).toBe('claude-haiku-5-5');
    expect(f.calls[0].messages[0].content).toContain('"TERRE DU SUD","XQZ-11","ABCD"'); // 한글 이름(양파)은 보내지 않음
    expect(await getReadings(env, 'u1')).toMatchObject({ [readingKey('TERRE DU SUD')]: '테르 뒤 쉬드' });
    // 같은 이름(대소문자·띄어쓰기만 다름)은 다시 묻지 않음
    const again = await read(await handleReadings(req(['terre du sud']), env, f));
    expect(again.body.readings).toEqual({ 'terre du sud': '테르 뒤 쉬드' });
    expect(f.calls).toHaveLength(1);
    const day = JSON.parse([...env.BILLING.m].find(([k]) => k.startsWith('stat:day:'))[1]);
    expect(day).toMatchObject({ count: 0, failed: 0, models: { 'claude-haiku-5-5 (발음)': 1 } });
    expect(day.cost).toBeGreaterThan(0);
  });
  it('로그인 없으면 401, Claude 가 실패하면 아는 것만 돌려주고 pending', async () => {
    const env = { ANTHROPIC_API_KEY: 'sk-test', BILLING: kv() };
    expect((await handleReadings(req(['ABC WINE'], 'bad'), env, fake([]))).status).toBe(401);
    const r = await read(await handleReadings(req(['ABC WINE']), env, fake('fail')));
    expect(r).toEqual({ status: 200, body: { readings: {}, pending: true } });
    expect(await getReadings(env, 'u1')).toEqual({});
    expect((await handleReadings(new Request('https://x/api/readings'), env, fake([]))).status).toBe(405);
  });
});
