// 서버: 요금제 구독 (/api/billing...) + 매일 정기결제 (scheduled)
//
// - 카드 등록은 토스페이먼츠 결제창에서 → 앱이 받은 authKey 로 서버가 빌링키를 발급받아 저장
// - 빌링키·결제 내역은 Cloudflare KV(BILLING)에만 저장 (휴대폰·Supabase 에는 두지 않음)
// - 토스 시크릿 키는 Cloudflare 비밀 값 TOSS_SECRET_KEY 에만 있음
// - BILLING_MODE: off(결제 기능 숨김) | test(시험 결제, 구독자만 요금제 한도) | live(실제 결제, 무료 체험·요금제 한도)
import { PLANS, TRIAL, planOf, addMonth } from '../lib/plans.js';
import { json, fail, authUser, usageNow } from './common.js';
import { sendMail, renewFailedMail, subscriptionEndedMail, ownerRenewalMail } from './mail.js';

const TOSS_API = 'https://api.tosspayments.com/v1';
const GRACE_MS = 3 * 24 * 60 * 60 * 1000; // 결제 실패 뒤 요금제를 계속 쓸 수 있는 기간
const MAX_FAILS = 3; // 매일 다시 시도, 3번 실패하면 구독 종료
const KEEP_PAYMENTS = 24;

export const billingMode = (env) => (env.BILLING_MODE === 'live' || env.BILLING_MODE === 'test' ? env.BILLING_MODE : 'off');
export const customerKeyFor = (uid) => `cn_${uid}`;
const subKey = (uid) => `sub:${uid}`;

/** 한국 날짜 'YYYY-MM-DD' */
export const kstDate = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);

export const isOwner = (env, email) =>
  !!email &&
  String(env.OWNER_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .includes(email.toLowerCase());

/**
 * 구독 저장소: Durable Object(BILLING_DO, 바로 최신 값) 우선. 예전 KV(BILLING)에만 있는 값은 읽을 때 옮겨 옴.
 * 테스트에서는 KV 모양의 메모리 저장소만 씀.
 */
export function db(env) {
  if (env.BILLING_DO) {
    const stub = env.BILLING_DO.get(env.BILLING_DO.idFromName('billing'));
    return {
      async get(k) {
        let v = await stub.read(k);
        if (v == null && env.BILLING) {
          v = await env.BILLING.get(k, 'json');
          if (v != null) await stub.write(k, v);
        }
        return v ?? null;
      },
      put: (k, v) => stub.write(k, v),
      list: (prefix, after) => stub.keys(prefix, after),
      del: (k) => stub.remove(k),
      legacy: env.BILLING ?? null,
    };
  }
  if (env.BILLING)
    return {
      get: (k) => env.BILLING.get(k, 'json'),
      put: (k, v) => env.BILLING.put(k, JSON.stringify(v)),
      del: (k) => env.BILLING.delete(k),
      async list(prefix, cursor) {
        const p = await env.BILLING.list({ prefix, cursor: cursor ?? undefined });
        return { keys: p.keys.map((x) => x.name), next: p.list_complete ? null : p.cursor };
      },
      legacy: null,
    };
  return null;
}

/** 실제 결제로 바뀐 뒤에는 시험 결제(테스트 키)로 만든 구독을 없는 것으로 봄 (테스트 카드 등록은 실제 키로 결제할 수 없음) */
export const isTestSubInLive = (env, sub) => !!sub && billingMode(env) === 'live' && sub.mode !== 'live';

export async function getSub(env, uid) {
  const d = db(env);
  if (!d || !uid) return null;
  const sub = (await d.get(subKey(uid))) ?? null;
  return isTestSubInLive(env, sub) ? null : sub;
}
const putSub = (env, sub) => db(env).put(subKey(sub.uid), sub);

/** 지금 요금제를 쓸 수 있는 구독인지 */
function liveSub(sub, now) {
  if (!sub || !planOf(sub.plan)) return false;
  if (sub.status === 'active') return now < sub.periodEnd;
  if (sub.status === 'past_due') return now < sub.periodEnd + GRACE_MS;
  return false;
}

/**
 * 이 사용자의 영수증 인식 한도
 * @returns {{kind: 'plan'|'trial'|'owner'|'legacy', plan?: string, day: number, month: number|null, total?: number, since?: string}}
 */
export function entitlement(env, user, sub, now = Date.now()) {
  if (liveSub(sub, now)) {
    const p = PLANS[sub.plan];
    return { kind: 'plan', plan: p.id, day: p.day, month: p.month, since: kstDate(sub.periodStart) };
  }
  // 운영자(사장님 본인): 인식 한도 없음 (본인 상점에 본인 카드로 결제하는 '자가 결제'는 금지라 구독할 수 없음)
  if (isOwner(env, user.email)) return { kind: 'owner', day: null, month: null };
  if (billingMode(env) !== 'live')
    // 결제 시작 전: 예전처럼 계정별 하루·한 달(달력 기준) 한도
    return { kind: 'legacy', day: Number(env.OCR_DAILY_LIMIT) || 30, month: Number(env.OCR_MONTHLY_LIMIT) || 300 };
  return { kind: 'trial', day: TRIAL.day, month: null, total: TRIAL.total };
}

/** 한도를 넘었으면 {code, message}. units: 이번에 쓸 인식 횟수 (사진 2장·PDF 2쪽마다 1회) */
export function overLimit(ent, usage, units = 1) {
  const need = Math.max(1, units) - 1; // 이미 쓴 횟수 + (units-1) 이 한도 이상이면 이번 요청은 못 함
  usage = { ...usage, total: usage.total + need, day: usage.day + need, month: usage.month + need, period: usage.period + need };
  if (ent.kind === 'trial' && usage.total >= ent.total)
    return {
      code: 'trial_used',
      message: `무료 체험 ${ent.total}장을 다 썼어요. ⚙ 설정 → 요금제에서 구독하면 계속 쓸 수 있어요. 직접 입력은 계속 쓸 수 있어요.`,
    };
  if (ent.day != null && usage.day >= ent.day)
    return { code: 'daily_limit', message: `오늘 영수증 인식(${ent.day}회)을 다 썼어요. 내일 다시 쓸 수 있어요. 지금은 직접 입력해 주세요.` };
  const used = ent.kind === 'plan' ? usage.period : usage.month;
  if (ent.month != null && used >= ent.month)
    return ent.kind === 'plan'
      ? {
          code: 'monthly_limit',
          message: `이번 결제 기간의 영수증 인식(${ent.month}회)을 다 썼어요. ⚙ 설정 → 요금제에서 더 높은 요금제로 바꾸면 바로 더 쓸 수 있어요. 직접 입력은 계속 쓸 수 있어요.`,
        }
      : { code: 'monthly_limit', message: `이번 달 영수증 인식(${ent.month}회)을 다 썼어요. 지금은 직접 입력해 주세요.` };
  return null;
}

// ── 운영자: 결제 취소(환불) ──────────────────────────────────

/**
 * 결제 하나를 전액 또는 일부 환불 (토스 결제 취소 API). 운영자 화면에서만
 * @param {{uid: string, paymentKey: string, amount?: number|null, reason: string, endSub?: boolean}} req amount 가 없으면 남은 금액 전부
 */
export async function refundPayment(env, req, { fetchImpl = fetch, now = Date.now() } = {}) {
  const d = db(env);
  if (!d || !env.TOSS_SECRET_KEY) return { ok: false, status: 503, message: '결제 서버 설정이 아직 끝나지 않았어요.' };
  const sub = await d.get(subKey(req.uid));
  const pay = sub?.payments?.find((p) => p.paymentKey && p.paymentKey === req.paymentKey);
  if (!pay) return { ok: false, status: 404, message: '결제를 찾지 못했어요.' };
  const left = pay.amount - (pay.canceled || 0);
  if (left <= 0) return { ok: false, status: 409, message: '이미 전액 환불한 결제예요.' };
  const amount = req.amount == null ? left : Math.round(Number(req.amount));
  if (!Number.isFinite(amount) || amount <= 0 || amount > left) return { ok: false, status: 400, message: `환불 금액은 1원 이상 ${left.toLocaleString('ko-KR')}원 이하로 넣어 주세요.` };
  const reason = String(req.reason || '').trim().slice(0, 200) || '고객 요청 환불';
  const r = await toss(
    env,
    fetchImpl,
    `/payments/${encodeURIComponent(pay.paymentKey)}/cancel`,
    { cancelReason: reason, ...(amount < left || pay.canceled ? { cancelAmount: amount } : {}) },
    `refund-${pay.paymentKey}-${(pay.canceled || 0) + amount}`,
  );
  if (!r.ok) return { ok: false, status: 502, message: `토스에서 환불하지 못했어요. ${r.data?.message || ''}`.trim() };
  pay.canceled = (pay.canceled || 0) + amount;
  pay.cancels = [...(pay.cancels || []), { amount, reason, at: now }];
  const ended = !!req.endSub && (sub.status === 'active' || sub.status === 'past_due');
  if (ended) Object.assign(sub, { status: 'ended', billingKey: null, cancelAtPeriodEnd: true, nextPlan: null, endedAt: now, periodEnd: now });
  await putSub(env, sub);
  return { ok: true, amount, left: pay.amount - pay.canceled, ended, email: sub.email, orderName: pay.orderName, total: pay.amount };
}

// ── 토스페이먼츠 API ──────────────────────────────────────────

async function toss(env, fetchImpl, path, body, idempotencyKey) {
  const headers = {
    authorization: `Basic ${btoa(`${env.TOSS_SECRET_KEY}:`)}`,
    'content-type': 'application/json',
  };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  let res;
  try {
    res = await fetchImpl(`${TOSS_API}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (e) {
    console.error('[billing] toss network', path, String(e));
    return { ok: false, status: 0, data: { code: 'NETWORK', message: '결제 서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.' } };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) console.error('[billing] toss', path, res.status, data?.code, data?.message);
  return { ok: res.ok, status: res.status, data };
}

// 토스페이먼츠 카드사 코드 → 이름 (빌링키 발급 응답에 이름 대신 코드만 올 때)
const CARD_COMPANIES = {
  '3K': '기업BC', 46: '광주', 71: '롯데', 30: 'KDB산업', 31: 'BC', 51: '삼성', 38: '새마을', 41: '신한', 62: '신협', 36: '씨티',
  33: '우리', 37: '우체국', 39: '저축', 35: '전북', 42: '제주', 15: '카카오뱅크', '3A': '케이뱅크', 24: '토스뱅크', 21: '하나',
  61: '현대', 11: 'KB국민', 91: 'NH농협', 34: 'Sh수협',
};
export const cardCompanyName = (v) => (v == null ? null : CARD_COMPANIES[v] ?? String(v));

const newOrderId = (now) => `cn-${now.toString(36)}-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;

/** 빌링키로 결제. 성공하면 {ok, payment}, 실패하면 {ok:false, code, message} */
async function charge(env, fetchImpl, sub, { amount, orderName, kind }, now) {
  const orderId = newOrderId(now);
  const r = await toss(
    env,
    fetchImpl,
    `/billing/${encodeURIComponent(sub.billingKey)}`,
    { customerKey: sub.customerKey, amount, orderId, orderName, customerEmail: sub.email || undefined },
    orderId,
  );
  if (r.ok && r.data?.status === 'DONE')
    return {
      ok: true,
      payment: { orderId, paymentKey: r.data.paymentKey, amount, orderName, kind, at: now, receipt: r.data.receipt?.url ?? null },
    };
  return { ok: false, code: r.data?.code || 'CHARGE_FAILED', message: r.data?.message || '결제에 실패했어요.' };
}

const addPayment = (sub, payment) => {
  sub.payments = [payment, ...(sub.payments || [])].slice(0, KEEP_PAYMENTS);
};

// ── 앱에 보여 줄 상태 ─────────────────────────────────────────

function publicSub(sub, now) {
  if (!sub) return null;
  return {
    plan: sub.plan,
    status: liveSub(sub, now) ? sub.status : sub.status === 'closed' ? 'closed' : 'ended',
    periodStart: sub.periodStart,
    periodEnd: sub.periodEnd,
    cancelAtPeriodEnd: !!sub.cancelAtPeriodEnd,
    nextPlan: sub.nextPlan ?? null,
    card: sub.card ? { ...sub.card, company: cardCompanyName(sub.card.company) } : null,
    lastError: sub.status === 'past_due' ? sub.lastError ?? null : null,
    payments: (sub.payments || []).slice(0, 6).map(({ amount, orderName, at, receipt, canceled }) => ({ amount, orderName, at, receipt, canceled: canceled || 0 })),
  };
}

async function statusBody(env, user, sb, sub, now) {
  const ent = entitlement(env, user, sub, now);
  const usage = await usageNow(sb, ent.since ?? null);
  // 레벨업 선물: 구독 중이면 추가 인식에 포함, 무료 체험 중이면 쌓인 장수만 따로 보여 줌
  const rec = usage ? await db(env)?.get(`lvl:${user.id}`).catch(() => null) : null;
  const giftHeld = rec?.balance || 0;
  const giftOk = ent.kind !== 'trial';
  if (usage && giftOk) usage.account.bonus += giftHeld;
  return {
    mode: billingMode(env),
    owner: isOwner(env, user.email),
    customerKey: customerKeyFor(user.id),
    subscription: publicSub(sub, now),
    entitlement: ent,
    usage,
    levelGift: { balance: giftHeld, usable: giftOk },
  };
}

// ── /api/billing 요청 처리 ────────────────────────────────────

/**
 * @param {Request} request
 * @param {object} env  BILLING(KV), TOSS_SECRET_KEY, BILLING_MODE, OWNER_EMAILS, OCR_DAILY_LIMIT, OCR_MONTHLY_LIMIT
 * @param {{fetchImpl?: typeof fetch, now?: number}} deps
 */
export async function handleBilling(request, env, { fetchImpl = fetch, now = Date.now() } = {}) {
  const url = new URL(request.url);
  const action = url.pathname.replace(/^\/api\/billing\/?/, '') || 'status';

  const a = await authUser(request, fetchImpl);
  if (a.error) return a.error;
  const { user, sb } = a;
  if (!user.id) return fail(401, 'login', '로그인이 만료됐어요. 다시 로그인해 주세요.');
  if (!db(env)) return fail(503, 'not_configured', '결제 기능이 아직 준비되지 않았어요.');

  let sub = await getSub(env, user.id);
  const ok = async () => json(200, await statusBody(env, user, sb, sub, now));

  if (action === 'status') {
    if (request.method !== 'GET') return fail(405, 'method', 'GET 만 받습니다.');
    return ok();
  }
  if (request.method !== 'POST') return fail(405, 'method', 'POST 만 받습니다.');
  let body = {};
  try {
    body = await request.json();
  } catch {}

  // 탈퇴 직전: 구독을 끝내고 빌링키를 지움 (결제 내역은 법정 보관을 위해 남김)
  if (action === 'close') {
    if (sub) {
      sub = { ...sub, status: 'closed', billingKey: null, cancelAtPeriodEnd: true, nextPlan: null, closedAt: now };
      await putSub(env, sub);
    }
    return json(200, { closed: true });
  }

  if (billingMode(env) === 'off') return fail(503, 'billing_off', '결제 기능은 준비 중이에요.');
  if (!env.TOSS_SECRET_KEY) return fail(503, 'not_configured', '결제 서버 설정이 아직 끝나지 않았어요. (관리자: 토스 시크릿 키 확인)');

  const active = liveSub(sub, now);

  if ((action === 'subscribe' || action === 'change') && isOwner(env, user.email))
    return fail(403, 'owner_self_payment', '운영자 계정은 본인 상점에 본인 카드로 결제(자가 결제)할 수 없어 구독하지 않아요. 인식 제한 없이 쓸 수 있어요.');
  if (action === 'subscribe' || action === 'change') {
    const acc = (await usageNow(sb))?.account;
    if (acc?.suspended) return fail(403, 'suspended', '이용이 정지된 계정이라 결제할 수 없어요. 문의: help@costnote.co.kr');
  }

  if (action === 'subscribe') {
    // 결제창에서 카드 등록을 마치고 돌아온 경우: authKey → 빌링키 발급 → (새 구독이면) 첫 결제
    const plan = planOf(body.plan);
    if (!active && !plan) return fail(400, 'bad_plan', '요금제를 다시 골라 주세요.');
    if (typeof body.authKey !== 'string' || !body.authKey) return fail(400, 'bad_request', '카드 등록 정보가 없어요. 다시 시도해 주세요.');
    if (body.customerKey !== customerKeyFor(user.id)) return fail(400, 'bad_request', '카드 등록 정보가 이 계정과 맞지 않아요. 다시 시도해 주세요.');

    const issued = await toss(env, fetchImpl, '/billing/authorizations/issue', { authKey: body.authKey, customerKey: body.customerKey });
    if (!issued.ok || !issued.data?.billingKey)
      return fail(402, 'card_failed', `카드를 등록하지 못했어요. ${issued.data?.message || '다시 시도해 주세요.'}`);
    const card = {
      company: cardCompanyName(issued.data.cardCompany ?? issued.data.card?.issuerCode),
      number: issued.data.cardNumber ?? issued.data.card?.number ?? null,
    };

    if (active) {
      // 이미 구독 중이면 카드만 바꿈. 결제가 밀려 있으면 바로 다시 결제
      sub = { ...sub, billingKey: issued.data.billingKey, card, email: user.email };
      if (sub.status === 'past_due') {
        const p = PLANS[sub.nextPlan || sub.plan];
        const r = await charge(env, fetchImpl, sub, { amount: p.price, orderName: `코스트노트 ${p.name} 요금제 (1개월)`, kind: 'renew' }, now);
        if (r.ok) {
          addPayment(sub, r.payment);
          Object.assign(sub, { plan: p.id, nextPlan: null, status: 'active', periodStart: now, periodEnd: addMonth(now), failCount: 0, lastError: null });
        } else {
          sub.lastError = r.message;
        }
      }
      await putSub(env, sub);
      return ok();
    }

    const fresh = {
      uid: user.id,
      email: user.email,
      customerKey: body.customerKey,
      billingKey: issued.data.billingKey,
      card,
      plan: plan.id,
      payments: sub?.payments ?? [],
      createdAt: sub?.createdAt ?? now,
      mode: billingMode(env), // 시험 결제(test) / 실제 결제(live) 구독 구분
    };
    const r = await charge(env, fetchImpl, fresh, { amount: plan.price, orderName: `코스트노트 ${plan.name} 요금제 (1개월)`, kind: 'new' }, now);
    if (!r.ok) return fail(402, 'charge_failed', `결제하지 못했어요. ${r.message}`);
    addPayment(fresh, r.payment);
    sub = { ...fresh, status: 'active', periodStart: now, periodEnd: addMonth(now), cancelAtPeriodEnd: false, nextPlan: null, failCount: 0, lastError: null };
    await putSub(env, sub);
    return ok();
  }

  if (!active) return fail(409, 'no_subscription', '구독 중인 요금제가 없어요.');

  if (action === 'change') {
    const target = planOf(body.plan);
    if (!target) return fail(400, 'bad_plan', '요금제를 다시 골라 주세요.');
    const cur = PLANS[sub.plan];
    if (target.id === cur.id) {
      sub = { ...sub, nextPlan: null, cancelAtPeriodEnd: false };
    } else if (target.price > cur.price) {
      // 올리기: 바로 적용, 이번 기간은 차액만 결제 (결제일 그대로)
      if (sub.status !== 'active') return fail(409, 'past_due', '지난 결제가 밀려 있어요. 카드를 다시 등록해 주세요.');
      const r = await charge(
        env,
        fetchImpl,
        sub,
        { amount: target.price - cur.price, orderName: `코스트노트 ${cur.name}→${target.name} 요금제 변경 차액`, kind: 'upgrade' },
        now,
      );
      if (!r.ok) return fail(402, 'charge_failed', `결제하지 못했어요. ${r.message}`);
      sub = { ...sub, plan: target.id, nextPlan: null, cancelAtPeriodEnd: false };
      addPayment(sub, r.payment);
    } else {
      // 내리기: 다음 결제일부터
      sub = { ...sub, nextPlan: target.id, cancelAtPeriodEnd: false };
    }
    await putSub(env, sub);
    return ok();
  }

  if (action === 'cancel') {
    sub = { ...sub, cancelAtPeriodEnd: true, nextPlan: null };
    await putSub(env, sub);
    return ok();
  }
  if (action === 'resume') {
    sub = { ...sub, cancelAtPeriodEnd: false };
    await putSub(env, sub);
    return ok();
  }
  return fail(404, 'not_found', '없는 요청이에요.');
}

// ── 매일 정기결제 (Cloudflare Cron) ────────────────────────────

/** 결제일이 지난 구독을 결제·종료. 처리 결과 개수를 돌려줌 (로그용) */
export async function runRenewals(env, { fetchImpl = fetch, now = Date.now() } = {}) {
  const out = { renewed: 0, failed: 0, ended: 0 };
  const d = db(env);
  if (!d || billingMode(env) === 'off' || !env.TOSS_SECRET_KEY) return out;
  const ownerLines = []; // 운영자에게 보낼 실패·종료 목록
  // 예전 KV 에만 있는 구독을 새 저장소로 옮김 (읽으면 옮겨짐)
  if (d.legacy) {
    let c;
    do {
      const p = await d.legacy.list({ prefix: 'sub:', cursor: c });
      for (const { name } of p.keys) await d.get(name);
      c = p.list_complete ? undefined : p.cursor;
    } while (c);
  }
  let cursor = null;
  do {
    const page = await d.list('sub:', cursor);
    for (const name of page.keys) {
      const sub = await d.get(name);
      if (!sub || isTestSubInLive(env, sub) || (sub.status !== 'active' && sub.status !== 'past_due') || now < sub.periodEnd) continue;

      if (sub.cancelAtPeriodEnd || !sub.billingKey) {
        Object.assign(sub, { status: 'ended', billingKey: null, endedAt: now });
        out.ended++;
      } else {
        const p = PLANS[sub.nextPlan || sub.plan] ?? PLANS.basic;
        const r = await charge(env, fetchImpl, sub, { amount: p.price, orderName: `코스트노트 ${p.name} 요금제 (1개월)`, kind: 'renew' }, now);
        if (r.ok) {
          addPayment(sub, r.payment);
          // 제때 결제되면 결제일 유지, 밀렸다가 결제되면 오늘부터 새 기간
          const start = sub.status === 'active' ? sub.periodEnd : now;
          Object.assign(sub, { plan: p.id, nextPlan: null, status: 'active', periodStart: start, periodEnd: addMonth(start), failCount: 0, lastError: null });
          out.renewed++;
        } else {
          sub.failCount = (sub.failCount || 0) + 1;
          sub.lastError = r.message;
          if (sub.failCount >= MAX_FAILS) {
            Object.assign(sub, { status: 'ended', billingKey: null, endedAt: now });
            out.ended++;
            await sendMail(env, fetchImpl, { to: sub.email, ...subscriptionEndedMail({ planName: p.name }) });
            ownerLines.push(`종료: ${sub.email} (${p.name}, ${r.message})`);
          } else {
            sub.status = 'past_due';
            out.failed++;
            await sendMail(env, fetchImpl, {
              to: sub.email,
              ...renewFailedMail({ planName: p.name, amount: p.price, reason: r.message, retriesLeft: MAX_FAILS - sub.failCount, graceEnd: sub.periodEnd + GRACE_MS }),
            });
            ownerLines.push(`실패 ${sub.failCount}회: ${sub.email} (${p.name}, ${r.message})`);
          }
        }
      }
      await d.put(name, sub);
    }
    cursor = page.next;
  } while (cursor);
  const owner = String(env.OWNER_EMAILS || '').split(',')[0]?.trim();
  if (ownerLines.length && owner) await sendMail(env, fetchImpl, { to: owner, ...ownerRenewalMail(out, ownerLines) });
  return out;
}
