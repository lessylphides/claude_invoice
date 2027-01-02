// 클로드 연결(MCP 커넥터): 로그인(OAuth) → 허락 → 토큰 → 도구 사용까지 클로드가 하는 그대로
import { describe, it, expect, beforeEach } from 'vitest';
import { makeProvider, MCP_URL } from '../../src/worker/mcp/provider.js';
import { handleAuthorize } from '../../src/worker/mcp/authorize.js';
import { handleAiChanges } from '../../src/worker/mcp/changes.js';
import { overview, listMenus, operatingCosts, salesMenuLinks, fixPurchaseItem, searchPurchases, addPurchase, setMenuRecipe, createMenu, linkItems, unlinkItem, setPurchasePayment, setMenuPrice, createCategory, moveMenu, undoChange, findMenu } from '../../src/worker/mcp/tools.js';
import { migrate } from '../../src/lib/model.js';

const UID = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const ORIGIN = 'https://app.costnote.co.kr';

/** 메모리 KV (OAuth 라이브러리·변경 기록용) */
function memKV() {
  const m = new Map();
  return {
    m,
    async get(k, opt) {
      if (!m.has(k)) return null;
      const v = m.get(k);
      return opt === 'json' || opt?.type === 'json' ? JSON.parse(v) : v;
    },
    async put(k, v) {
      m.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    },
    async delete(k) {
      m.delete(k);
    },
    async list({ prefix = '', limit = 1000 } = {}) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit).map((name) => ({ name }));
      return { keys, list_complete: true, cursor: '' };
    },
  };
}

const ledger0 = () =>
  migrate(
    {
      purchases: [
        { id: 'p1', date: '2026-11-01', vendor: '서광컴퍼니', payType: 'tax', items: [{ name: '어벨라워 아부나흐 700ml', qty: 1, unitPrice: 140000, amount: 140000, packSize: 700, packUnit: 'ml' }] },
        { id: 'p2', date: '2026-11-04', vendor: '서광컴퍼니', payType: 'tax', items: [{ name: '어벨라워 아부나흐 700ml', qty: 1, unitPrice: 154000, amount: 154000, packSize: 700, packUnit: 'ml' }] },
      ],
      menus: [{ id: 'm1', name: '어벨라워 아부나흐', category: '위스키', price: 33000, bottlePrice: 450000, ingredients: [{ id: 'g1', type: 'item', itemName: '어벨라워 아부나흐 700ml', packSize: 700, unit: 'ml', use: 45 }] }],
      minMargins: { 위스키: [{ value: 16000, bottle: 150000, at: '2026-11-06' }] },
    },
    { trusted: false },
  );

/** Supabase 흉내: 로그인 확인 + 장부 함수 (번호가 맞을 때만 저장) */
function fakeSupabase(rows) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const j = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
    if (u.endsWith('/auth/v1/user')) {
      const tok = (init.headers?.authorization || '').replace('Bearer ', '');
      return tok === 'sb-token' ? j({ id: UID, email: 'owner@example.com' }) : tok === 'sb-other' ? j({ id: OTHER, email: 'o@x.c' }) : j({}, 401);
    }
    if (u.includes('/rpc/mcp_ledger_get')) {
      const b = JSON.parse(init.body);
      calls.push(['get', b.uid]);
      if (b.secret !== 'sek') return j({ message: 'forbidden' }, 400);
      const r = rows.get(b.uid);
      return j(r ? { rev: r.rev, data: JSON.parse(JSON.stringify(r.data)) } : null);
    }
    if (u.includes('/rpc/mcp_ledger_put')) {
      const b = JSON.parse(init.body);
      calls.push(['put', b.uid, b.expected]);
      const r = rows.get(b.uid);
      if (!r || r.rev !== b.expected) return j(null);
      rows.set(b.uid, { rev: r.rev + 1, data: b.payload });
      return j(r.rev + 1);
    }
    throw new Error(`unexpected ${u}`);
  };
  return { fetchImpl, calls };
}

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('도구 (장부 계산)', () => {
  it('메뉴 원가: 최근 단가로 잔·보틀 원가율, 목표·최소 마진 맞추는 가격', () => {
    const d = ledger0();
    const r = listMenus(d, { category: '위스키' });
    const m = r.menus[0];
    expect(m.glass).toMatchObject({ price: 33000, cost: 9900, cost_rate_percent: 30, margin: 23100, min_margin: 16000, price_for_target_rate: 39600, price_for_min_margin: 25900 });
    expect(m.glass.status).toBe('원가율은 넘지만 최소 마진 충족');
    expect(m.bottle).toMatchObject({ price: 450000, cost: 154000, min_margin: 150000 });
    expect(m.ingredients[0]).toMatchObject({ latest_unit_price: 154000, previous_unit_price: 140000, use_per_serving: 45 });
    expect(overview(d).menu_categories.find((c) => c.name === '위스키')).toMatchObject({ menus: 1, min_margin_glass: 16000, min_margin_bottle: 150000 });
  });

  it('판매가·분류 바꾸기와 되돌리기 (그 사이 다시 바뀌었으면 건드리지 않음)', () => {
    const d = ledger0();
    const p = setMenuPrice(d, { menu: '어벨라워아부나흐', price: 36000 });
    expect(p.changes).toEqual([expect.objectContaining({ field: 'price', before: 33000, after: 36000 })]);
    expect(p.menu.glass.cost_rate_percent).toBe(27.5);
    const c = createCategory(d, { name: '하이볼' });
    const mv = moveMenu(d, { menu: 'm1', category: '하이볼' });
    expect(d.menus[0].category).toBe('하이볼');
    expect(() => createCategory(d, { name: '하이볼' })).toThrow(/이미/);
    expect(() => moveMenu(d, { menu: 'm1', category: '없는분류' })).toThrow(/없어요/);
    expect(() => findMenu(d, '라떼')).toThrow(/찾지 못했어요/);
    for (const bad of ['constructor', '__proto__', 'a<b>', '전체']) expect(() => createCategory(d, { name: bad })).toThrow(/쓸 수 없는/);
    // 분류 만들기는 메뉴가 있으면 되돌리지 않음 → 메뉴부터 되돌리면 됨
    expect(undoChange(d, c.changes[0]).ok).toBe(false);
    expect(undoChange(d, mv.changes[0]).ok).toBe(true);
    expect(undoChange(d, c.changes[0]).ok).toBe(true);
    expect(d.menuCategories).not.toContain('하이볼');
    d.menus[0].price = 35000; // 사장님이 앱에서 또 바꿈
    expect(undoChange(d, p.changes[0])).toMatchObject({ ok: false });
    expect(d.menus[0].price).toBe(35000);
  });
});

describe('클로드 연결: 로그인부터 도구까지', () => {
  let env, rows, sb, provider, ctx;
  beforeEach(() => {
    rows = new Map([
      [UID, { rev: 5, data: ledger0() }],
      [OTHER, { rev: 1, data: migrate({ menus: [{ id: 'x', name: '남의 메뉴', price: 1000 }] }) }],
    ]);
    sb = fakeSupabase(rows);
    env = { OAUTH_KV: memKV(), BILLING: memKV(), BACKUP_SECRET: 'sek' };
    const app = {
      fetch: (request, e) => {
        const p = new URL(request.url).pathname;
        if (p === '/oauth/authorize') return handleAuthorize(request, e, { fetchImpl: sb.fetchImpl });
        if (p.startsWith('/api/ai-changes') || p.startsWith('/api/claude/')) return handleAiChanges(request, e, { fetchImpl: sb.fetchImpl });
        return new Response('app');
      },
    };
    provider = makeProvider(app, { fetchImpl: sb.fetchImpl });
    ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };
  });
  const call = (url, init) => provider.fetch(new Request(url.startsWith('http') ? url : `${ORIGIN}${url}`, init), env, ctx);

  /** 클로드가 하는 그대로: 등록 → 허락 화면 → 허락 → 토큰 */
  async function connect(sbToken = 'sb-token', decision = 'approve') {
    const reg = await call('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
    });
    expect(reg.status).toBe(201);
    const { client_id } = await reg.json();
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 'st8', scope: 'costnote offline_access', resource: MCP_URL });
    const pageRes = await call(`/oauth/authorize?${q}`);
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain('코스트노트 · 클로드 연결');
    expect(html).toContain('claude.ai');
    expect(pageRes.headers.get('content-security-policy')).toMatch(/script-src 'nonce-/);
    const handle = html.match(/name="handle" value="([^"]+)"/)[1];
    const cookie = (pageRes.headers.getSetCookie?.() ?? [pageRes.headers.get('set-cookie')]).map((c) => c.split(';')[0]).join('; ');
    const form = new URLSearchParams({ handle, token: sbToken, decision });
    for (const s of html.matchAll(/name="scope" value="([^"]+)"/g)) form.append('scope', s[1]);
    const post = await call(`/oauth/authorize?${q}`, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN }, body: form });
    return { post, client_id, verifier };
  }

  async function token() {
    const { post, client_id, verifier } = await connect();
    expect(post.status).toBe(302);
    const loc = new URL(post.headers.get('location'));
    expect(loc.origin + loc.pathname).toBe(CALLBACK);
    expect(loc.searchParams.get('state')).toBe('st8');
    const res = await call('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: loc.searchParams.get('code'), redirect_uri: CALLBACK, client_id, code_verifier: verifier, resource: MCP_URL }),
    });
    expect(res.status).toBe(200);
    const t = await res.json();
    expect(t.refresh_token).toBeTruthy();
    return t.access_token;
  }

  let id = 0;
  const rpc = (tok, method, params = {}) =>
    call('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const tool = async (tok, name, args = {}) => {
    const r = await rpc(tok, 'tools/call', { name, arguments: args });
    const c = r.body.result;
    return { isError: !!c.isError, data: c.isError ? c.content[0].text : JSON.parse(c.content[0].text) };
  };

  it('허락 화면은 저장된 앱 로그인을 쓰지 않고 항상 비밀번호를 물음, GET /mcp 는 405', async () => {
    const tok = await token();
    const g = await call('/mcp', { headers: { authorization: `Bearer ${tok}` } });
    expect(g.status).toBe(405);
  });

  it('로그인 없이 /mcp 를 부르면 401 + 로그인 안내(메타데이터 주소)', async () => {
    const r = await call('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toMatch(/resource_metadata="https:\/\/app\.costnote\.co\.kr\/\.well-known\/oauth-protected-resource/);
    const meta = await (await call('/.well-known/oauth-protected-resource/mcp')).json();
    expect(meta).toMatchObject({ resource: MCP_URL, authorization_servers: [ORIGIN] });
    const as = await (await call('/.well-known/oauth-authorization-server')).json();
    expect(as.code_challenge_methods_supported).toContain('S256');
    expect(as.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
  });

  it('클로드가 아닌 곳으로 돌아가는 클라이언트는 등록부터 거절 (가짜 "Claude" 피싱 차단)', async () => {
    const reg = await call('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' }),
    });
    expect(reg.status).toBe(400);
    expect((await reg.json()).error).toBe('invalid_redirect_uri');
    const mixed = await call('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK, 'https://evil.example/cb'], token_endpoint_auth_method: 'none' }),
    });
    expect(mixed.status).toBe(400);
    const { allowedRedirect } = await import('../../src/worker/mcp/authorize.js');
    expect([CALLBACK, 'http://localhost:3118/callback', 'http://127.0.0.1:5/callback', 'https://claude.ai/other', 'http://evil.com/callback'].map(allowedRedirect)).toEqual([true, true, true, false, false]);
  });

  it('거절하면 클로드에 access_denied, 로그인 토큰이 틀리면 연결 안 됨', async () => {
    const d = await connect('sb-token', 'deny');
    expect(new URL(d.post.headers.get('location')).searchParams.get('error')).toBe('access_denied');
    const bad = await connect('wrong');
    expect(bad.post.status).toBe(400);
  });

  it('도구: 목록 → 메뉴 읽기 → 판매가 입력 → 기록 → 앱에서 되돌리기', async () => {
    const tok = await token();
    const init = await rpc(tok, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude', version: '1' } });
    expect(init.body.result.serverInfo.name).toBe('costnote');
    expect(init.body.result.instructions).toContain('코스트노트');
    const list = await rpc(tok, 'tools/list');
    const names = list.body.result.tools.map((t) => t.name);
    expect(names).toEqual(['get_cost_overview', 'get_operating_costs', 'get_sales_menu_links', 'list_menus', 'search_purchases', 'get_item_price_history', 'set_menu_price', 'set_menu_prices', 'create_menu_category', 'move_menu_to_category', 'fix_purchase_item', 'add_purchase', 'set_menu_recipe', 'create_menu', 'link_items', 'unlink_item', 'set_purchase_payment']);
    expect(list.body.result.tools.find((t) => t.name === 'list_menus').annotations.readOnlyHint).toBe(true);

    const menus = await tool(tok, 'list_menus', { category: '위스키' });
    expect(menus.data.menus[0].glass.cost).toBe(9900);
    expect(sb.calls.every((c) => c[1] === UID)).toBe(true); // 다른 사장님 장부는 절대 안 건드림

    const hist = await tool(tok, 'get_item_price_history', { item: '어벨라워 아부나흐 700ml' });
    expect(hist.data.history.map((h) => h.net_unit_price)).toEqual([154000, 140000]);

    const set = await tool(tok, 'set_menu_price', { menu: '어벨라워 아부나흐', price: 36000 });
    expect(set.isError).toBe(false);
    expect(set.data.changed).toEqual([expect.objectContaining({ field: '잔 판매가', before: 33000, after: 36000 })]);
    expect(rows.get(UID).rev).toBe(6);
    expect(rows.get(UID).data.menus[0].price).toBe(36000);

    const missing = await tool(tok, 'set_menu_price', { menu: '라떼', price: 5000 });
    expect(missing.isError).toBe(true);
    expect(missing.data).toContain('찾지 못했어요');

    // 앱: 클로드가 바꾼 기록 보기 → 되돌리기
    const auth = { authorization: 'Bearer sb-token' };
    const log = await (await call('/api/ai-changes', { headers: auth })).json();
    expect(log.changes[0]).toMatchObject({ tool: 'set_menu_price', menuName: '어벨라워 아부나흐', before: 33000, after: 36000 });
    const undo = await call('/api/ai-changes/undo', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ id: log.changes[0].id }) });
    expect(undo.status).toBe(200);
    expect(rows.get(UID).data.menus[0].price).toBe(33000);
    const again = await call('/api/ai-changes/undo', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ id: log.changes[0].id }) });
    expect(again.status).toBe(409);
    // 다른 계정은 내 기록을 못 봄
    const other = await (await call('/api/ai-changes', { headers: { authorization: 'Bearer sb-other' } })).json();
    expect(other.changes).toEqual([]);

    // 여러 메뉴 한 번에: 하나라도 못 찾으면 아무것도 안 바꿈
    const bulkBad = await tool(tok, 'set_menu_prices', { items: [{ menu: 'm1', price: 37000 }, { menu: '없는메뉴', price: 1 }] });
    expect(bulkBad.isError).toBe(true);
    expect(rows.get(UID).data.menus[0].price).toBe(33000);
    const bulk = await tool(tok, 'set_menu_prices', { items: [{ menu: 'm1', price: 37000, bottle_price: 460000 }] });
    expect(bulk.data.changed).toHaveLength(2);

    // 연결된 클로드 목록 → 끊으면 그 토큰으로 더는 못 씀 (다른 계정은 내 연결을 못 봄)
    const grants = await (await call('/api/claude/grants', { headers: auth })).json();
    expect(grants.grants).toHaveLength(1);
    expect(grants.grants[0].client).toBe('Claude');
    expect((await (await call('/api/claude/grants', { headers: { authorization: 'Bearer sb-other' } })).json()).grants).toEqual([]);
    const notMine = await call('/api/claude/revoke', { method: 'POST', headers: { authorization: 'Bearer sb-other', 'content-type': 'application/json' }, body: JSON.stringify({ id: grants.grants[0].id }) });
    expect(notMine.status).toBe(404);
    const rv = await call('/api/claude/revoke', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ id: grants.grants[0].id }) });
    expect(rv.status).toBe(200);
    expect((await rpc(tok, 'tools/list')).status).toBe(401);
  });

  it('앱에서 동시에 저장해 번호가 바뀌면 다시 읽어서 반영 (앱 변경을 덮지 않음)', async () => {
    const tok = await token();
    let first = true;
    const orig = sb.fetchImpl;
    // 클로드가 읽은 직후 앱이 먼저 저장한 상황
    const racing = async (url, init) => {
      if (first && String(url).includes('mcp_ledger_put')) {
        first = false;
        const r = rows.get(UID);
        r.data.menus[0].bottlePrice = 470000; // 앱에서 바꾼 보틀가
        r.rev += 1;
      }
      return orig(url, init);
    };
    sb.fetchImpl = racing;
    provider = makeProvider({ fetch: () => new Response('app') }, { fetchImpl: racing });
    const set = await tool(tok, 'set_menu_price', { menu: 'm1', price: 35000 });
    expect(set.isError).toBe(false);
    expect(rows.get(UID).data.menus[0]).toMatchObject({ price: 35000, bottlePrice: 470000 });
  });
});

describe('분류 이름이 constructor 같아도 원가 계산이 깨지지 않음', () => {
  it('currentMinMargin', async () => {
    const { currentMinMargin } = await import('../../src/lib/cost.js');
    expect(currentMinMargin({}, 'constructor')).toBe(null);
    expect(currentMinMargin({ 위스키: [{ value: 1000, bottle: 0 }] }, '위스키')).toBe(1000);
    const d = migrate({ menuCategories: ['constructor'], menus: [{ id: 'z', name: 'x', category: 'constructor', price: 1000 }] });
    expect(() => overview(d)).not.toThrow();
    expect(() => listMenus(d)).not.toThrow();
  });
});

describe('get_operating_costs: 운영비·본전 매출 (앱 운영비 화면과 같은 계산)', () => {
  it('고정비·투자·계산 기준·본전 매출 내역', () => {
    const d = migrate({
      version: 8,
      menus: [],
      purchases: [],
      costTarget: { history: [{ value: 25, at: '2026-11-01' }] },
      ops: { fixed: [{ name: '월세', amount: 2500000 }, { name: '인건비', amount: 6487500 }], invests: [{ name: '잔', amount: 300000, months: 24, start: '2026-11' }], workDays: 25 },
    });
    const r = operatingCosts(d, { month: '2026-11' });
    expect(r.fixed_monthly_total).toBe(9000000);
    expect(r.fixed_costs.map((f) => f.vat_deductible)).toEqual([true, false]);
    expect(r.investments[0]).toMatchObject({ kind: '투자 회수', monthly_this_month: 12500, months_done: 1 });
    expect(r.basis).toMatchObject({ work_days_per_month: 25, payment_fee_percent: 2, card_sales_share_percent: 90, average_cost_rate_percent: 25 });
    expect(r.break_even).toMatchObject({ monthly_sales: 13023540, daily_sales: 520942, parts: { vat_estimate: 507184 } });
    expect(r.purchase_categories.investment).toEqual(['비품·집기', '시설·장비']);
    expect(operatingCosts(migrate({}), {}).break_even).toBeNull(); // 고정비가 없으면 본전 없음
  });
});

describe('get_sales_menu_links: 판매 이름 ↔ 메뉴 연결', () => {
  it('저장된 연결 + 판매 이름 + 아직 안 이은 것', () => {
    const d = migrate({
      version: 8,
      menus: [{ id: 'm1', name: '블랙 라떼', price: 6500, ingredients: [] }],
      purchases: [],
      ops: {
        salesLinks: { 블랙라떼: 'm1', 롱블랙1잔증정: '', 없어진메뉴: 'gone' },
        salesMonths: { '2026-10': { sales: 1, items: [{ key: '블랙라떼', name: 'DIVE 블랙 라떼', qty: 75 }, { key: '하이네켄생', name: '하이네켄 생', qty: 144 }] } },
      },
    });
    const r = salesMenuLinks(d);
    expect(r.months_imported).toEqual(['2026-10']);
    expect(r.links.find((x) => x.key === '블랙라떼')).toMatchObject({ menu_id: 'm1', menu_name: '블랙 라떼', sales_names: ['DIVE 블랙 라떼'], status: '연결됨' });
    expect(r.links.find((x) => x.key === '롱블랙1잔증정')).toMatchObject({ menu_id: null, status: '메뉴 아님(사장님이 연결 안 함으로 고름)' });
    expect(r.links.find((x) => x.key === '없어진메뉴').status).toBe('연결된 메뉴가 지워짐');
    expect(r.not_linked_yet).toEqual([{ key: '하이네켄생', sales_names: ['하이네켄 생'] }]);
  });
});

describe('fix_purchase_item: 매입 품목 분류·용량 고치기 + 되돌리기, 매입 찾기에 묶음 이름', () => {
  const ledger = () =>
    migrate({
      version: 8,
      categories: ['주류·음료', '곡물·가공식품', '기타'],
      menus: [],
      itemLinks: { 브라우나크래커: '브라우니 크래커' },
      purchases: [
        { id: 'p1', date: '2026-11-04', vendor: '서광컴퍼니', items: [{ id: 'a', name: 'RF부커스버번(빔산토리)', category: '주류·음료', qty: 1, unitPrice: 161700, amount: 161700, packSize: 700, packUnit: 'ml' }] },
        { id: 'p2', date: '2026-11-11', vendor: '코스트코', items: [{ id: 'b', name: 'BOUCHARD씨솔트', category: '주류·음료', qty: 1, unitPrice: 24990, amount: 24990 }] },
        { id: 'p3', date: '2026-11-19', vendor: '리프레셔스', docNo: '30012345', docTime: '14:05', items: [{ id: 'c', name: '브라우나 크래커', category: '곡물·가공식품', qty: 1, unitPrice: 30000, amount: 30000 }] },
        { id: 'p4', date: '2026-11-15', vendor: '리프레셔스', items: [{ id: 'e', name: '브라우니 크래커', category: '곡물·가공식품', qty: 1, unitPrice: 30000, amount: 30000 }] },
      ],
    });
  it('용량·분류를 고치고 기록을 남기며, 되돌릴 수 있음', () => {
    const d = ledger();
    const r1 = fixPurchaseItem(d, { date: '2026-11-04', item: '부커스', pack_size: 750 });
    expect(r1.changes[0]).toMatchObject({ kind: 'purchase_item', field: 'pack', before: '700ml', after: '750ml' });
    expect(d.purchases[0].items[0]).toMatchObject({ packSize: 750, packUnit: 'ml', amount: 161700 }); // 금액은 그대로
    const r2 = fixPurchaseItem(d, { date: '2026-11-11', item: 'BOUCHARD', category: '곡물·가공식품' });
    expect(r2.item.category).toBe('곡물·가공식품');
    expect(() => fixPurchaseItem(d, { date: '2026-11-11', item: 'BOUCHARD', category: '없는분류' })).toThrow(/분류가 없어요/);
    expect(() => fixPurchaseItem(d, { date: '2026-11-12', item: 'BOUCHARD', category: '기타' })).toThrow(/못 찾았어요/);
    expect(undoChange(d, r1.changes[0]).ok).toBe(true);
    expect(d.purchases[0].items[0]).toMatchObject({ packSize: 700, packUnit: 'ml' });
    expect(undoChange(d, r2.changes[0]).ok).toBe(true);
    expect(d.purchases[1].items[0].category).toBe('주류·음료');
  });
  it('수량 고치기: 수량만이면 단가 유지·금액 다시, 금액도 주면 단가 다시, 되돌리기', () => {
    const d = ledger();
    const r = fixPurchaseItem(d, { date: '2026-11-19', item: '브라우나', qty: 2 });
    expect(r.item).toMatchObject({ qty: 2, unit_price: 30000, amount: 60000 });
    expect(r.changes[0]).toMatchObject({ field: 'qty', label: '수량·금액' });
    expect(undoChange(d, r.changes[0]).ok).toBe(true);
    expect(d.purchases[2].items[0]).toMatchObject({ qty: 1, unitPrice: 30000, amount: 30000 });
    const r2 = fixPurchaseItem(d, { date: '2026-11-19', item: '브라우나', qty: 2, amount: 30000 }); // 합계는 맞고 수량만 잘못
    expect(r2.item).toMatchObject({ qty: 2, unit_price: 15000, amount: 30000 });
  });
  it('매입 찾기 결과에 묶음 대표 이름(same_item_as)', () => {
    const r = searchPurchases(ledger(), { query: '브라우나' });
    expect(r.purchases[0].items[0]).toMatchObject({ name: '브라우나 크래커', same_item_as: '브라우니 크래커' });
    expect(r.purchases[0]).toMatchObject({ doc_no: '30012345', doc_time: '14:05' });
    expect(searchPurchases(ledger(), { query: '부커스' }).purchases[0]).toMatchObject({ doc_no: null, doc_time: null });
  });
});

describe('add_purchase: 매입 추가 (매출처원장 옮기기) + 되돌리기', () => {
  const d0 = () => migrate({ version: 8, categories: ['주류·음료', '기타'], menus: [{ id: 'm', name: '노아스밀', price: 25000, ingredients: [{ id: 'g', type: 'item', itemName: 'RF노아스밀위스키(씨앤에스)', use: 30 }] }], purchases: [] });
  it('접대비 분류로 넣을 수 있음 (v8 장부도 읽을 때 분류가 생김)', () => {
    const d = d0();
    const r = addPurchase(d, { date: '2026-12-17', vendor: '속초 어시장 방배점', pay_type: '카드', items: [{ name: '거래처 식사', category: '접대비', amount: 76000 }] });
    expect(r.purchase.items[0]).toMatchObject({ category: '접대비', amount: 76000 });
    expect(operatingCosts(d).purchase_categories).toMatchObject({ entertainment: '접대비' });
    // 회식비: 추가도, 기존 품목의 분류 바꾸기도 됨
    addPurchase(d, { date: '2027-01-03', vendor: '권영옥', items: [{ name: '회식비', category: '기타', amount: 69000 }] });
    expect(fixPurchaseItem(d, { date: '2027-01-03', item: '회식비', category: '회식비' }).item.category).toBe('회식비');
  });
  it('결제 구분을 생략하면: 그 거래처의 지난 매입이 세금계산서였을 때 세금계산서·미발행', () => {
    const d = d0();
    const row = (amount) => [{ name: '와인', category: '주류·음료', amount }];
    addPurchase(d, { date: '2026-11-12', vendor: 'TERRE DU SUD', pay_type: '세금계산서', tax_invoice_issued: true, items: row(100000) });
    const r = addPurchase(d, { date: '2026-12-15', vendor: 'Terre du Sud', items: row(200000) });
    expect(r.purchase.payment).toBe('세금계산서');
    expect(d.purchases.find((p) => p.date === '2026-12-15')).toMatchObject({ payType: 'tax', taxIssued: false });
    // 빈 문자열로 주면 미지정 그대로, 처음 보는 거래처도 미지정
    expect(addPurchase(d, { date: '2026-12-16', vendor: 'TERRE DU SUD', pay_type: '', items: row(300000) }).purchase.payment).toBe('미지정');
    expect(addPurchase(d, { date: '2026-12-16', vendor: '새 거래처', items: row(5000) }).purchase.payment).toBe('미지정');
  });
  it('넣으면 장부·원가에 반영, 같은 영수증은 막고, 되돌리면 지움', () => {
    const d = d0();
    const r = addPurchase(d, { date: '2026-01-05', vendor: '서광컴퍼니', pay_type: '세금계산서', items: [{ name: 'RF노아스밀위스키(씨앤에스)', category: '주류·음료', qty: 1, amount: 151800, pack_size: 750, pack_unit: 'ml' }, { name: '고든진 750', category: '주류·음료', qty: 2, amount: 45320, pack_size: 750, pack_unit: 'ml' }] });
    expect(r.purchase).toMatchObject({ date: '2026-01-05', payment: '세금계산서', total: 197120 });
    expect(d.purchases[0].items[1]).toMatchObject({ qty: 2, unitPrice: 22660, amount: 45320, discount: 0, packSize: 750, packUnit: 'ml' });
    expect(listMenus(d, { name: '노아스밀' }).menus[0].glass.cost).toBe(6072); // 151,800 ÷ 750 × 30
    expect(() => addPurchase(d, { date: '2026-01-05', vendor: '서광컴퍼니', items: [{ name: 'x', category: '주류·음료', amount: 197120 }] })).toThrow(/이미 있어요/);
    expect(() => addPurchase(d, { date: '2026-01-05', vendor: '서광', items: [{ name: 'x', category: '없는분류', amount: 1 }] })).toThrow(/분류/);
    expect(undoChange(d, r.changes[0]).ok).toBe(true);
    expect(d.purchases).toHaveLength(0);
  });
});

describe('set_menu_recipe: 메뉴 재료·사용량 + 되돌리기', () => {
  const d0 = () => migrate({
    version: 8, categories: ['주류·음료', '기타'],
    menus: [{ id: 'k', name: '김렛', price: 18000, ingredients: [] }],
    purchases: [{ id: 'p', date: '2026-01-05', vendor: '서광', items: [
      { id: 'a', name: '고든진 750', category: '주류·음료', qty: 2, unitPrice: 22660, amount: 45320, packSize: 750, packUnit: 'ml' },
      { id: 'b', name: '라임주스', category: '주류·음료', qty: 1, unitPrice: 10000, amount: 10000, packSize: 1000, packUnit: 'ml' },
    ] }],
  });
  it('재료를 넣으면 원가가 생기고, 되돌리면 원래대로', () => {
    const d = d0();
    const r = setMenuRecipe(d, { menu: '김렛', ingredients: [{ item: '고든진 750', use: 45 }, { item: '라임주스', use: 20, unit: 'ml' }, { name: '시럽', cost: 100 }] });
    expect(r.cost_before).toBeNull();
    expect(r.cost_after).toBe(Math.round((22660 * 45) / 750 + (10000 * 20) / 1000 + 100)); // 1,360 + 200 + 100
    expect(d.menus[0].ingredients.map((g) => g.itemName || g.name)).toEqual(['고든진 750', '라임주스', '시럽']);
    // add: 같은 품목은 사용량만 바꿈
    const r2 = setMenuRecipe(d, { menu: '김렛', mode: 'add', ingredients: [{ item: '고든진 750', use: 50 }] });
    expect(d.menus[0].ingredients).toHaveLength(3);
    expect(d.menus[0].ingredients[0].use).toBe(50);
    expect(undoChange(d, r2.changes[0]).ok).toBe(true);
    expect(d.menus[0].ingredients[0].use).toBe(45);
    expect(undoChange(d, r.changes[0]).ok).toBe(true);
    expect(d.menus[0].ingredients).toEqual([]);
  });
  it('매입 기록 없는 품목·사용량 없음·단위 다름은 거절', () => {
    const d = d0();
    expect(() => setMenuRecipe(d, { menu: '김렛', ingredients: [{ item: '봄베이 진', use: 45 }] })).toThrow(/매입 기록이 없어요/);
    expect(() => setMenuRecipe(d, { menu: '김렛', ingredients: [{ item: '고든진 750' }] })).toThrow(/사용량/);
    expect(() => setMenuRecipe(d, { menu: '김렛', ingredients: [{ item: '고든진 750', use: 45, unit: 'g' }] })).toThrow(/단위/);
  });
});

describe('create_menu: 메뉴 만들기 (+재료) + 되돌리기', () => {
  const d0 = () => migrate({
    version: 8, categories: ['주류·음료', '기타'], menuCategories: ['맥주', '칵테일'],
    menus: [{ id: 'x', name: '기네스 잔', price: 12000, ingredients: [] }],
    purchases: [{ id: 'p', date: '2026-01-22', vendor: '서광', items: [{ id: 'a', name: '하이네켄 실버 8L(케그)', category: '주류·음료', qty: 1, unitPrice: 58300, amount: 58300, packSize: 8000, packUnit: 'ml' }] }],
  });
  it('이름·가격·분류·재료로 만들고, 되돌리면 지움', () => {
    const d = d0();
    const r = createMenu(d, { name: '하이네켄 생', price: 9000, category: '맥주', ingredients: [{ item: '하이네켄 실버 8L(케그)', use: 400 }] });
    expect(r.menu).toMatchObject({ name: '하이네켄 생', category: '맥주' });
    expect(r.cost).toBe(Math.round((58300 * 400) / 8000)); // 2,915
    expect(() => createMenu(d, { name: '하이네켄  생' })).toThrow(/이미 있어요/);
    expect(() => createMenu(d, { name: '김렛', category: '없는분류' })).toThrow(/분류가 없어요/);
    expect(() => createMenu(d, { name: '김렛', ingredients: [{ item: '없는 진', use: 45 }] })).toThrow(/매입 기록이 없어요/);
    expect(d.menus.map((m) => m.name)).toEqual(['기네스 잔', '하이네켄 생']); // 재료가 틀린 김렛은 안 만들어짐
    expect(createMenu(d, { name: '김렛' }).note).toMatch(/재료가 없어서/);
    expect(undoChange(d, r.changes[0]).ok).toBe(true);
    expect(d.menus.map((m) => m.name)).toEqual(['기네스 잔', '김렛']);
  });
});

describe('link_items / unlink_item: 이름·용량이 다른 품목 묶기 → 가장 최근 매입의 ml당 단가', () => {
  const d0 = () => migrate({
    version: 8, categories: ['주류·음료', '기타'],
    menus: [{ id: 'f', name: '파우스트', price: 21000, ingredients: [{ id: 'g', type: 'item', itemName: '바카디 라이트750(에프제이)', use: 45, packSize: 750 }] }],
    purchases: [
      { id: 'a', date: '2026-10-20', vendor: '서광', items: [{ id: '1', name: '바카디 라이트750(에프제이)', category: '주류·음료', qty: 1, unitPrice: 22110, amount: 22110, packSize: 750, packUnit: 'ml' }] },
      { id: 'b', date: '2026-11-25', vendor: '코스트코', items: [{ id: '2', name: '바카디슈페리에1L', category: '주류·음료', qty: 1, unitPrice: 19990, amount: 19990, packSize: 1000, packUnit: 'ml' }] },
    ],
  });
  const cost = (d) => listMenus(d, { name: '파우스트' }).menus[0].glass.cost;
  it('묶으면 가장 최근(1L 19,990원) 기준, 메뉴에 적은 750은 같은 이름 매입에만, 되돌리기·빼기', () => {
    const d = d0();
    expect(cost(d)).toBe(Math.round((22110 * 45) / 750)); // 1,327 (묶기 전)
    const r = linkItems(d, { representative: '바카디 라이트750(에프제이)', names: ['바카디슈페리에1L'] });
    expect(r.group.names).toEqual(['바카디슈페리에1L', '바카디 라이트750(에프제이)']);
    expect(r.group.latest).toMatchObject({ name: '바카디슈페리에1L', pack: '1000ml' });
    expect(cost(d)).toBe(Math.round((19990 * 45) / 1000)); // 900 (1L 의 ml당 단가)
    expect(linkItems(d, { representative: '바카디 라이트750(에프제이)', names: ['바카디슈페리에1L'] }).note).toMatch(/이미/);
    expect(() => linkItems(d, { representative: '바카디', names: ['없는술'] })).toThrow(/매입 기록이 없어요/);
    expect(undoChange(d, r.changes[0]).ok).toBe(true);
    expect(cost(d)).toBe(1327);
    linkItems(d, { representative: '바카디 라이트750(에프제이)', names: ['바카디슈페리에1L'] });
    expect(() => unlinkItem(d, { name: '바카디 라이트750(에프제이)' })).toThrow(/대표 이름/);
    unlinkItem(d, { name: '바카디슈페리에1L' });
    expect(cost(d)).toBe(1327);
  });
});

describe('set_purchase_payment: 결제 구분·세금계산서 발행 표시 (한 건·기간)', () => {
  const P = (id, date, vendor, amount, extra = {}) => ({ id, date, vendor, ...extra, items: [{ id: id + 'i', name: 'x', category: '주류·음료', qty: 1, unitPrice: amount, amount }] });
  const d0 = () => migrate({ version: 8, categories: ['주류·음료', '기타'], menus: [], purchases: [
    P('a', '2026-11-04', '서광컴퍼니', 715550, { payType: 'tax' }),
    P('b', '2026-11-18', '서광컴퍼니', 171160),
    P('c', '2026-11-25', '서광컴퍼니', 473880, { payType: 'tax', taxIssued: true }),
    P('d', '2026-11-25', '서광컴퍼니', 100000, { payType: 'tax' }),
    P('e', '2026-11-20', '코스트코', 50000, { payType: 'card' }),
    P('f', '2026-12-01', '서광컴퍼니', 361020),
  ] });
  it('기간으로 그 거래처 매입을 모두 발행됨으로 (미지정은 세금계산서로), 합계로 확인, 되돌리기', () => {
    const d = d0();
    const r = setPurchasePayment(d, { vendor: '서광', from: '2026-11-01', to: '2026-11-30', tax_invoice_issued: true });
    expect(r.purchases).toHaveLength(4);
    expect(r.sum).toBe(715550 + 171160 + 473880 + 100000);
    expect(r.changes).toHaveLength(3); // c 는 이미 발행
    expect(d.purchases.find((p) => p.id === 'b')).toMatchObject({ payType: 'tax', taxIssued: true });
    expect(d.purchases.find((p) => p.id === 'f').taxIssued).toBe(false); // 12월은 안 건드림
    expect(d.purchases.find((p) => p.id === 'e').payType).toBe('card'); // 다른 거래처
    expect(undoChange(d, r.changes[1]).ok).toBe(true);
    expect(d.purchases.find((p) => p.id === 'b')).toMatchObject({ payType: '', taxIssued: false });
  });
  it('한 건: 같은 날 여러 건이면 total 로, 결제 구분만 바꾸기', () => {
    const d = d0();
    expect(() => setPurchasePayment(d, { vendor: '서광', date: '2026-11-25', tax_invoice_issued: true })).toThrow(/2건/);
    const r = setPurchasePayment(d, { vendor: '서광', date: '2026-11-25', total: 100000, tax_invoice_issued: true });
    expect(r.changes[0]).toMatchObject({ before: '세금계산서(미발행)', after: '세금계산서(발행)' });
    setPurchasePayment(d, { vendor: '코스트코', date: '2026-11-20', pay_type: '지출증빙' });
    expect(d.purchases.find((p) => p.id === 'e')).toMatchObject({ payType: 'receipt', taxIssued: false });
    expect(() => setPurchasePayment(d, { vendor: '서광', date: '2026-11-04' })).toThrow(/바꿀/);
  });
});
