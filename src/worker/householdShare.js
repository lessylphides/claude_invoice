// 가계부로 보내기 (영수증의 개인 사용 품목을 링크 하나로 가족 가계부 앱에 넘김)
// POST /api/share/household            (코스트노트 로그인) 내용을 맡기고 링크용 토큰을 받음. 7일 뒤 만료
// GET  /api/share/household?t=<토큰>   (가계부 서버가 서버에서 부름) 그 한 건만 — 매장 장부의 다른 자료는 없음
//      만료 전에는 여러 번 읽을 수 있음(카톡 미리보기·다시 열기). 없는 토큰 404 {"error":"not_found"}, 만료 410 {"error":"expired"}
//      HOUSEHOLD_SHARE_KEY(비밀 값)를 넣어 두면 X-Costnote-Share-Key 헤더가 같아야만 응답 (두 서버끼리만)
// 토큰: 192비트 임의값(base64url 32자). 추측할 수 없고, 저장소에는 이 한 건 내용만 둠
import { json, fail, authUser } from './common.js';
import { db } from './billing.js';
import { cleanHouseholdShare } from '../lib/householdShare.js';

export const SHARE_TTL = 7 * 24 * 3600 * 1000;
const DAY_MAX = 40; // 한 사람이 하루에 만들 수 있는 링크 수
const PREFIX = 'hshare:';
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const GRACE = 7 * 24 * 3600 * 1000; // 만료 뒤에도 이만큼은 410(만료)으로 알려 주고 그 뒤 지움
export const SHARE_KEY_HEADER = 'x-costnote-share-key';

const b64url = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const newToken = () => b64url(crypto.getRandomValues(new Uint8Array(24)));
const kstDay = (now) => new Date(now + 9 * 3600e3).toISOString().slice(0, 10);

/** 링크 주소: 가계부 앱의 가져오기 주소 ?t=토큰 */
export const shareUrl = (env, token) => {
  if (!env.HOUSEHOLD_APP_URL) return null;
  const u = new URL(env.HOUSEHOLD_APP_URL);
  u.searchParams.set('t', token);
  return u.toString();
};

/** 같은 길이 문자열을 시간 차 없이 비교 */
const sameSecret = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
};

export async function handleHouseholdShare(request, env, { fetchImpl = fetch, now = Date.now() } = {}) {
  const url = new URL(request.url);
  const d = db(env);
  // 가계부 서버가 읽어 가는 곳 (토큰 + 비밀 헤더)
  if (url.pathname === '/api/share/household' && request.method === 'GET') {
    const h = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
    const out = (status, body) => new Response(JSON.stringify(body), { status, headers: h });
    if (env.HOUSEHOLD_SHARE_KEY && !sameSecret(request.headers.get(SHARE_KEY_HEADER), env.HOUSEHOLD_SHARE_KEY)) return out(401, { error: 'unauthorized' });
    const token = url.searchParams.get('t') || '';
    if (!TOKEN_RE.test(token) || !d) return out(404, { error: 'not_found' });
    const rec = await d.get(PREFIX + token);
    if (!rec) return out(404, { error: 'not_found' });
    if (rec.exp <= now) return out(410, { error: 'expired' });
    return out(200, { ...rec.share, token, expires_at: new Date(rec.exp).toISOString() });
  }
  // 코스트노트 앱이 링크를 만드는 곳 (로그인)
  if (url.pathname !== '/api/share/household') return fail(404, 'not_found', '없는 주소예요.');
  if (request.method !== 'POST') return fail(405, 'method', 'GET·POST 만 받습니다.');
  const a = await authUser(request, fetchImpl);
  if (a.error) return a.error;
  if (!d) return fail(503, 'not_configured', '서버 저장소가 없어요.');
  const text = await request.text();
  if (text.length > 40000) return fail(413, 'too_big', '품목이 너무 많아요.');
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(400, 'bad_json', '내용을 읽지 못했어요.');
  }
  const share = cleanHouseholdShare(body?.share);
  if (!share) return fail(400, 'bad_share', '보낼 개인 품목이 없어요.');
  const rk = `hshare-rate:${a.user.id}:${kstDay(now)}`;
  const used = (await d.get(rk)) || 0;
  if (used >= DAY_MAX) return fail(429, 'too_many', `가계부 링크는 하루 ${DAY_MAX}개까지 만들 수 있어요.`);
  const token = newToken();
  const exp = now + SHARE_TTL;
  await d.put(PREFIX + token, { share, exp, at: now });
  await d.put(rk, used + 1);
  return json(200, { token, url: shareUrl(env, token), expires_at: new Date(exp).toISOString() });
}

/** 매일: 만료된 링크와 지난 날의 횟수 기록 지우기 */
export async function cleanHouseholdShares(env, now = Date.now()) {
  const d = db(env);
  if (!d?.del) return { removed: 0 };
  let removed = 0;
  const today = kstDay(now);
  for (const prefix of [PREFIX, 'hshare-rate:']) {
    let after = null;
    do {
      const page = await d.list(prefix, after);
      for (const k of page.keys) {
        const dead = prefix === PREFIX ? ((await d.get(k))?.exp ?? 0) + GRACE <= now : !k.endsWith(`:${today}`);
        if (dead) await d.del(k), removed++;
      }
      after = page.next;
    } while (after);
  }
  return { removed };
}
