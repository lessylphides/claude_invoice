// 클로드 연결(MCP): 클로드가 쓸 수 있는 도구 목록과 요청 처리
// - 로그인(OAuth)은 index.js 의 OAuthProvider 가 확인하고, 여기에는 ctx.props.userId(사장님 계정)만 넘어옴
// - 읽기 6개 + 쓰기 11개. 지우기 도구는 없음. 쓴 내용은 '클로드가 바꾼 기록'에 남고 앱에서 되돌릴 수 있음
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import * as z from 'zod';
import { readLedger, updateLedger, LedgerError } from './ledger.js';
import { overview, listMenus, searchPurchases, itemHistory, operatingCosts, salesMenuLinks, fixPurchaseItem, addPurchase, setMenuRecipe, createMenu, linkItems, unlinkItem, setPurchasePayment, setMenuPrice, setMenuPrices, createCategory, moveMenu } from './tools.js';
import { logChanges } from './changes.js';
import { getReadings } from '../readings.js';

const INSTRUCTIONS = `코스트노트는 한국 음식점·카페·바 사장님의 매입 장부와 메뉴 원가율 앱입니다.
- 숫자는 장부에서 직접 읽으세요 (get_cost_overview, list_menus, search_purchases, get_item_price_history, get_operating_costs, get_sales_menu_links). 원가는 메뉴에 연결된 매입 품목의 가장 최근 매입 단가로 계산되며, 금액 단위는 원입니다.
- 판매가를 제안할 때는 목표 원가율, 분류별 최소 마진(잔·보틀), 최근 단가 변화를 근거로 이유를 설명하세요.
- 장부를 바꾸는 도구(set_menu_price, set_menu_prices, create_menu_category, move_menu_to_category, fix_purchase_item, add_purchase, set_menu_recipe, create_menu, link_items, unlink_item, set_purchase_payment)는 사장님이 그 값으로 바꾸라고 분명히 말했을 때만 쓰세요. 바꾼 내용은 앱의 '클로드가 바꾼 기록'에서 되돌릴 수 있다고 알려 주세요.
- 바꾼 값은 사장님이 코스트노트 앱을 다시 열거나 새로고침하면 보입니다.`;

const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 1) }] });
const err = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

/** 도구 실행: 장부 오류는 사장님께 보여 줄 말로 */
async function run(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof LedgerError) return err(e.message);
    console.error('[mcp] tool failed', e);
    return err('코스트노트 서버에서 문제가 생겼어요. 잠시 후 다시 시도해 주세요.');
  }
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function buildServer(env, uid, fetchImpl = fetch) {
  const server = new McpServer({ name: 'costnote', title: '코스트노트', version: '1.0.0' }, { instructions: INSTRUCTIONS });
  const read = async (fn) => run(async () => text(fn((await readLedger(env, uid, fetchImpl)).data)));
  const write = (tool, fn) =>
    run(async () => {
      const { result } = await updateLedger(env, uid, fn, fetchImpl);
      // 장부는 이미 저장됨: 기록을 못 남겨도 실패로 알리지 않음 (대신 안내)
      const logged = await logChanges(env, uid, result.changes, tool).then(
        () => true,
        (e) => (console.error('[mcp] log failed', e), false),
      );
      const { changes, ...rest } = result;
      return text({ ...(logged ? {} : { note: '바꾼 기록을 남기지 못해 앱에서 되돌리기가 안 될 수 있어요.' }), changed: changes.map(({ label, menuName, itemName, date, vendor, total, count, category, before, after, kind }) => (kind === 'purchase_add' ? { kind, date, vendor, total, lines: count } : kind === 'menu_recipe' ? { kind, menu: menuName, field: label } : kind === 'item_link' ? { kind, field: label, item: itemName } : kind === 'purchase_pay' ? { kind, date, vendor, total, field: label, before, after } : { kind, ...(itemName ? { purchase_item: itemName, date } : { menu: menuName }), field: label, category, before, after })), ...rest });
    });

  server.registerTool(
    'get_cost_overview',
    {
      title: '원가 요약',
      description: '목표 원가율, 메뉴 분류와 분류별 최소 마진(잔·보틀), 메뉴·매입 개수와 기간을 돌려줍니다. 원가 상담을 시작할 때 먼저 부르세요.',
      annotations: READ,
    },
    () => read(overview),
  );

  server.registerTool(
    'get_operating_costs',
    {
      title: '운영비 · 본전 매출',
      description: '고정비(부가세 공제 여부), 투자 항목(회수 개월·이번 달 회수액), 계산 기준(영업일·결제 수수료·카드 매출 비율·면세 재료 비율·평균 원가율), 본전 매출(한 달·하루와 재료비·부가세·수수료·고정 지출 내역), 매입 분류 규칙을 돌려줍니다. 매출·손익을 판단할 때 쓰세요.',
      inputSchema: { month: z.string().optional().describe("기준 달 'YYYY-MM' (기본: 이번 달). 투자 회수액이 달마다 다름") },
      annotations: READ,
    },
    (args) => read((d) => operatingCosts(d, args)),
  );

  server.registerTool(
    'get_sales_menu_links',
    {
      title: '판매 이름 ↔ 메뉴 연결',
      description: '포스·네이버 판매 이름을 코스트노트 메뉴(id·이름)와 이은 표를 돌려줍니다 (사장님이 저장한 값, 판매 이름 정리 규칙 포함). 판매 자료를 메뉴 원가와 이을 때 list_menus 와 함께 쓰세요.',
      annotations: READ,
    },
    () => read(salesMenuLinks),
  );

  server.registerTool(
    'list_menus',
    {
      title: '메뉴별 원가',
      description:
        '메뉴마다 잔·보틀 판매가, 원가, 원가율, 마진, 판정(목표 이내/최소 마진 충족/미달), 목표 원가율·최소 마진을 맞추는 판매가, 재료별 최근 매입 단가를 돌려줍니다. 분류나 이름 일부로 거를 수 있어요.',
      inputSchema: {
        category: z.string().optional().describe('메뉴 분류 이름 (예: 위스키). 분류 없는 메뉴는 "미분류"'),
        name: z.string().optional().describe('메뉴 이름 일부'),
      },
      annotations: READ,
    },
    (args) => read((d) => listMenus(d, args)),
  );

  server.registerTool(
    'search_purchases',
    {
      title: '매입 기록 찾기',
      description: '영수증 매입 기록을 최근 순으로 찾습니다. 품목 이름 일부, 거래처 이름 일부, 기간(YYYY-MM-DD)으로 거를 수 있어요. 결과의 same_item_as 는 같은 품목으로 묶인 대표 이름(띄어쓰기만 다른 이름은 앱에서 원래 같은 품목), doc_no·doc_time 은 영수증 인식으로 읽은 승인번호·전표번호와 결제 시각이에요(같은 번호면 같은 영수증, 손으로 넣었거나 2026-11-29 이전 기록은 null). 영수증 사진은 저장하지 않아요.',
      inputSchema: {
        query: z.string().optional().describe('품목 이름 일부 (예: 아부나흐). 영어 이름은 한글 발음으로도 찾아요 (예: 몽루이 → Montlouis-sur-Loire)'),
        vendor: z.string().optional().describe('거래처 이름 일부 (영어 상호는 한글 발음으로도)'),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('시작 날짜 YYYY-MM-DD'),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('끝 날짜 YYYY-MM-DD'),
        limit: z.number().int().min(1).max(100).optional().describe('최대 건수 (기본 30)'),
      },
      annotations: READ,
    },
    (args) =>
      run(async () => {
        // 영어 이름에 붙여 둔 한글 발음도 같이 봄 (못 읽어도 검색은 그대로)
        const [{ data }, readings] = await Promise.all([readLedger(env, uid, fetchImpl), getReadings(env, uid).catch(() => ({}))]);
        return text(searchPurchases(data, args, readings));
      }),
  );

  server.registerTool(
    'get_item_price_history',
    {
      title: '품목 단가 기록',
      description: '매입 품목 하나의 단가 기록(최근 순, 거래처·용량 포함)을 돌려줍니다. 같은 품목으로 묶어 둔 다른 이름도 함께 봅니다.',
      inputSchema: { item: z.string().describe('매입 품목 이름 (영수증에 적힌 이름)') },
      annotations: READ,
    },
    (args) => read((d) => itemHistory(d, args)),
  );

  server.registerTool(
    'set_menu_price',
    {
      title: '판매가 입력',
      description: '메뉴의 잔 판매가(price)나 보틀 판매가(bottle_price)를 바꿉니다. 사장님이 그 금액으로 바꾸라고 분명히 말했을 때만 쓰세요. 바꾼 뒤의 원가율·마진을 돌려줍니다.',
      inputSchema: {
        menu: z.string().describe('메뉴 이름 또는 id (list_menus 결과)'),
        price: z.number().int().min(0).optional().describe('잔(1인분) 판매가, 원'),
        bottle_price: z.number().int().min(0).optional().describe('보틀 판매가, 원 (0 이면 보틀 안 팜)'),
      },
      annotations: WRITE,
    },
    (args) => write('set_menu_price', (d) => setMenuPrice(d, args)),
  );

  server.registerTool(
    'set_menu_prices',
    {
      title: '여러 메뉴 판매가 한 번에 입력',
      description: '여러 메뉴의 잔·보틀 판매가를 한 번에 바꿉니다 (최대 50개). 메뉴 여러 개를 바꿀 때는 set_menu_price 를 여러 번 부르지 말고 이걸 쓰세요. 하나라도 못 찾으면 아무것도 바꾸지 않아요.',
      inputSchema: {
        items: z
          .array(
            z.object({
              menu: z.string().describe('메뉴 이름 또는 id'),
              price: z.number().int().min(0).optional().describe('잔 판매가, 원'),
              bottle_price: z.number().int().min(0).optional().describe('보틀 판매가, 원'),
            }),
          )
          .min(1)
          .max(50),
      },
      annotations: WRITE,
    },
    (args) => write('set_menu_prices', (d) => setMenuPrices(d, args)),
  );

  server.registerTool(
    'create_menu_category',
    {
      title: '메뉴 분류 만들기',
      description: '원가 탭에 새 메뉴 분류를 만듭니다 (예: 하이볼). 사장님이 원할 때만 쓰세요.',
      inputSchema: { name: z.string().describe('새 분류 이름 (20자 이내)') },
      annotations: WRITE,
    },
    (args) => write('create_menu_category', (d) => createCategory(d, args)),
  );

  server.registerTool(
    'move_menu_to_category',
    {
      title: '메뉴 분류 옮기기',
      description: '메뉴를 다른 분류로 옮깁니다. 분류가 없으면 먼저 create_menu_category 로 만드세요. "미분류"로 빼낼 수도 있어요.',
      inputSchema: {
        menu: z.string().describe('메뉴 이름 또는 id'),
        category: z.string().describe('옮길 분류 이름 (또는 "미분류")'),
      },
      annotations: WRITE,
    },
    (args) => write('move_menu_to_category', (d) => moveMenu(d, args)),
  );

  server.registerTool(
    'fix_purchase_item',
    {
      title: '매입 품목 분류·용량·수량 고치기',
      description: '매입 기록의 품목 하나에서 매입 분류, 한 개 용량(예: 700ml → 750ml), 수량·금액을 고칩니다. 수량(qty)만 주면 단가는 그대로 두고 금액 = 수량 × 단가 − 할인 (앱과 같음). 영수증 합계는 맞고 수량만 잘못 읽힌 경우처럼 금액을 그대로 두려면 amount 에 지금 금액을 같이 주세요(단가가 다시 계산됨). 품목 이름은 바꾸지 않아요. 날짜와 품목 이름(일부)으로 찾고, 같은 날 여러 개면 거래처로 좁혀요. 사장님이 고치라고 했을 때만 쓰세요.',
      inputSchema: {
        date: z.string().describe('매입 날짜 YYYY-MM-DD'),
        item: z.string().describe('품목 이름 (일부도 됨)'),
        vendor: z.string().optional().describe('거래처 이름 일부 (같은 날 같은 이름이 여러 개일 때)'),
        category: z.string().optional().describe('바꿀 매입 분류 (장부에 있는 분류 이름)'),
        pack_size: z.number().optional().describe('바꿀 한 개 용량 숫자 (예: 750)'),
        pack_unit: z.string().optional().describe('용량 단위: ml, l, g, kg, 개 … (생략하면 지금 단위)'),
        qty: z.number().optional().describe('바꿀 수량'),
        amount: z.number().optional().describe('바꿀 이 줄 금액(부가세 포함, 원). 수량만 고치고 금액은 그대로 두려면 지금 금액'),
      },
      annotations: WRITE,
    },
    (args) => write('fix_purchase_item', (d) => fixPurchaseItem(d, args)),
  );

  server.registerTool(
    'add_purchase',
    {
      title: '매입 추가',
      description: '매입 한 건(한 거래처의 한 날짜 영수증·명세서)을 장부에 넣습니다. 사장님이 준 매출처원장·영수증 내용을 옮길 때만 쓰고, 날짜가 여러 개면 날짜마다 따로 부르세요. 금액은 부가세 포함 실제 지불액(원). 같은 날짜·거래처·합계가 이미 있으면 막아요. 넣은 매입은 앱의 \'클로드가 바꾼 기록\'에서 되돌리면 지워져요. 사장님이 넣으라고 했을 때만 쓰세요.',
      inputSchema: {
        date: z.string().describe('매입 날짜 YYYY-MM-DD'),
        vendor: z.string().describe('거래처 이름'),
        pay_type: z.string().optional().describe('세금계산서 / 카드 / 지출증빙 (모르면 생략 — 생략하면 이 거래처의 지난 매입이 세금계산서였을 때 세금계산서·미발행으로 들어가요. 미지정으로 넣으려면 빈 문자열)'),
        tax_invoice_issued: z.boolean().optional().describe('세금계산서를 이미 발행 받았으면 true'),
        memo: z.string().optional(),
        allow_duplicate: z.boolean().optional().describe('같은 날짜·거래처·합계 매입이 있어도 넣기 (정말 따로 산 경우만)'),
        items: z
          .array(
            z.object({
              name: z.string().describe('품목 이름 (명세서에 적힌 그대로)'),
              category: z.string().describe('매입 분류 (장부에 있는 분류 이름)'),
              qty: z.number().optional().describe('수량 (기본 1)'),
              unit: z.string().optional().describe('단위 (병, 개, 박스…)'),
              unit_price: z.number().optional().describe('1개 단가(부가세 포함). 생략하면 금액 ÷ 수량'),
              amount: z.number().describe('이 줄의 실제 지불 금액(부가세 포함, 원)'),
              pack_size: z.number().optional().describe('1개 용량 숫자 (예: 700)'),
              pack_unit: z.string().optional().describe('용량 단위: ml, l, g, kg, 개 …'),
            }),
          )
          .describe('품목 줄들 (최대 60)'),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    (args) => write('add_purchase', (d) => addPurchase(d, args)),
  );

  server.registerTool(
    'set_menu_recipe',
    {
      title: '메뉴 레시피 정하기',
      description:
        '메뉴의 재료와 한 잔(한 접시) 사용량을 정합니다. 재료는 장부의 매입 품목(item, 매입 기록이 있어야 함; search_purchases 의 name 이나 same_item_as)과 사용량(use, 그 품목 용량 단위: 위스키 30 ml, 원두 20 g, 병맥주 1 병/개), 또는 영수증에 없는 재료(name + 1잔당 원가 cost). 사용량은 반드시 사장님이 알려 준 값만 쓰고 절대 지어내지 마세요 — 모르면 사장님께 물어보세요. mode "replace"(기본)는 재료 목록을 통째로 바꾸고 "add" 는 더함. 바꾼 전후 원가를 돌려주고, 앱의 \'클로드가 바꾼 기록\'에서 되돌릴 수 있어요. 사장님이 정하라고 했을 때만 쓰세요.',
      inputSchema: {
        menu: z.string().describe('메뉴 이름 또는 id'),
        mode: z.enum(['replace', 'add']).optional(),
        ingredients: z
          .array(
            z.object({
              item: z.string().optional().describe('매입 품목 이름 (장부에 있는 이름)'),
              use: z.number().optional().describe('한 잔 사용량 (사장님이 준 값)'),
              unit: z.string().optional().describe('ml, g, 개, 병 (생략하면 매입 용량 단위)'),
              name: z.string().optional().describe('영수증에 없는 재료 이름 (item 대신)'),
              cost: z.number().optional().describe('그 재료의 1잔당 원가(원)'),
            }),
          )
          .describe('재료 목록 (최대 20)'),
      },
      annotations: WRITE,
    },
    (args) => write('set_menu_recipe', (d) => setMenuRecipe(d, args)),
  );

  server.registerTool(
    'create_menu',
    {
      title: '메뉴 만들기',
      description:
        '원가 탭에 새 메뉴를 만듭니다: 이름, 잔 판매가, 보틀 판매가(보틀로 팔면), 분류(없으면 미분류). 재료(ingredients)도 함께 넣을 수 있어요 — 형식은 set_menu_recipe 와 같고, 사용량은 사장님이 알려 준 값만. 같은 이름 메뉴가 있으면 막아요. 되돌리면 그 메뉴를 지워요. 사장님이 만들라고 했을 때만 쓰세요.',
      inputSchema: {
        name: z.string().describe('메뉴 이름'),
        price: z.number().optional().describe('잔(한 잔·한 접시) 판매가, 원'),
        bottle_price: z.number().optional().describe('보틀 판매가, 원 (보틀로 안 팔면 생략)'),
        category: z.string().optional().describe('메뉴 분류 (있는 분류 이름, 없으면 미분류)'),
        ingredients: z
          .array(z.object({ item: z.string().optional(), use: z.number().optional(), unit: z.string().optional(), name: z.string().optional(), cost: z.number().optional() }))
          .optional()
          .describe('재료 (set_menu_recipe 와 같은 형식, 선택)'),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    (args) => write('create_menu', (d) => createMenu(d, args)),
  );

  server.registerTool(
    'link_items',
    {
      title: '같은 품목으로 묶기',
      description:
        '이름이 다른 매입 품목들을 한 품목으로 묶습니다 (다른 거래처·다른 용량도 됨: 예 "바카디 라이트750(에프제이)" 750ml 와 "바카디슈페리에1L" 1000ml). 묶이면 메뉴 원가는 묶인 이름 중 가장 최근 매입 건의 (단가 ÷ 그 건의 1개 용량)으로 계산돼요. 같은 날이면 나중에 넣은 기록. 영수증의 원래 이름은 그대로 둬요. 사장님이 같은 물건이라고 했을 때만 쓰세요. 되돌리면 묶기 전으로.',
      inputSchema: {
        representative: z.string().describe('대표 이름 (장부에 있는 매입 품목 이름)'),
        names: z.array(z.string()).describe('대표 이름 아래로 묶을 다른 이름들'),
      },
      annotations: WRITE,
    },
    (args) => write('link_items', (d) => linkItems(d, args)),
  );

  server.registerTool(
    'unlink_item',
    {
      title: '묶음에서 빼기',
      description: '같은 품목 묶음에서 이름 하나를 뺍니다 (대표 이름은 뺄 수 없음). 사장님이 다른 물건이라고 했을 때만 쓰세요.',
      inputSchema: { name: z.string().describe('뺄 매입 품목 이름') },
      annotations: WRITE,
    },
    (args) => write('unlink_item', (d) => unlinkItem(d, args)),
  );

  server.registerTool(
    'set_purchase_payment',
    {
      title: '결제 구분·세금계산서 발행 표시 바꾸기',
      description:
        '매입의 결제 구분(세금계산서·카드·지출증빙·미지정)과 세금계산서 발행 여부를 바꿉니다. 품목·금액은 그대로. 한 건은 date + vendor(같은 날 여러 건이면 total 로 좁힘), 월말에 한 장으로 발행된 세금계산서처럼 여러 건은 vendor + from·to 기간(그 거래처 매입 전부, 필요하면 total 대신 결과 sum 으로 계산서 합계와 맞는지 확인). tax_invoice_issued: true 면 결제 구분도 세금계산서로. 사장님이 지시했을 때만 쓰세요. 앱의 \'클로드가 바꾼 기록\'에서 건마다 되돌릴 수 있어요.',
      inputSchema: {
        vendor: z.string().describe('거래처 이름 (일부도 됨)'),
        date: z.string().optional().describe('한 건: 매입 날짜 YYYY-MM-DD'),
        from: z.string().optional().describe('여러 건: 시작 날짜 YYYY-MM-DD'),
        to: z.string().optional().describe('여러 건: 끝 날짜 YYYY-MM-DD'),
        total: z.number().optional().describe('같은 날 여러 건일 때 그 매입 합계(원)로 좁힘'),
        pay_type: z.string().optional().describe('세금계산서 / 카드 / 지출증빙 / 미지정'),
        tax_invoice_issued: z.boolean().optional().describe('세금계산서 발행 받음 true / 미발행 false'),
      },
      annotations: WRITE,
    },
    (args) => write('set_purchase_payment', (d) => setPurchasePayment(d, args)),
  );

  return server;
}

/** POST /mcp (Streamable HTTP, 상태 없이 요청마다 새로) */
export async function handleMcp(request, env, uid, fetchImpl = fetch) {
  // 상태 없는 서버: 알림 스트림(GET)·세션 종료(DELETE)는 쓰지 않음
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
  const server = buildServer(env, uid, fetchImpl);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    // 응답을 다 만든 뒤 정리 (상태 없는 서버)
    queueMicrotask(() => server.close().catch(() => {}));
  }
}
