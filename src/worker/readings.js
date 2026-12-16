// 한글 발음 붙이기 (/api/readings): 영어 품목·거래처 이름 → 한글 발음. 한글로 검색해도 찾게 하려고 (lib/reading.js)
// POST {names: [...]} (로그인) → {readings: {이름: '한글 발음' | ''}, pending: 아직 못 만든 것이 있으면 true}
// - 계정마다 한 번 만든 발음은 보관해 두고 다시 만들지 않음 (저장소 열쇠 readings:<계정>)
// - 새 이름만 Claude(가장 저렴한 모델)에 물어봄. 하루에 만들 수 있는 이름 수에 한도
// - 커넥터(search_purchases)도 같은 보관함을 읽음 (getReadings)
import Anthropic from '@anthropic-ai/sdk';
import { json, fail, authUser } from './common.js';
import { db } from './billing.js';
import { recordOcrStat } from './stats.js';
import { readingKey, wantsReading, hasHangul } from '../lib/reading.js';

export const READING_MODEL = 'claude-haiku-5-5';
const MAX_NAMES = 80; // 한 번에
const DAY_MAX = 600; // 한 계정이 하루에 새로 만들 수 있는 이름 수
const KEEP_MAX = 4000; // 계정마다 보관하는 이름 수
const kstDay = (now) => new Date(now + 9 * 3600e3).toISOString().slice(0, 10);
const keyOf = (uid) => `readings:${uid}`;

const SYSTEM = `한국 식당·바의 매입 장부에 적힌 상품명·상호를 한국 사람이 읽는 한글 발음으로 옮깁니다.
- 한국에서 널리 쓰는 표기가 있으면 그 표기를 씁니다 (Laphroaig → 라프로익, Glenfiddich → 글렌피딕, Monkey Shoulder → 몽키 숄더).
- 프랑스어·이탈리아어·스페인어 등은 그 언어 발음대로 옮깁니다 (Montlouis-sur-Loire → 몽루이 쉬르 루아르, TERRE DU SUD → 테르 뒤 쉬드).
- 숫자·용량·규격(700ML, 12Y, 1L×6)은 빼고 이름 부분만, 낱말 사이는 띄어 씁니다.
- 로마자로 된 이름 부분이 없거나 읽을 수 없으면 reading 을 빈 문자열로 둡니다.
- 받은 이름을 하나도 빼지 말고, name 은 받은 그대로 돌려줍니다.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['readings'],
  properties: {
    readings: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['name', 'reading'], properties: { name: { type: 'string' }, reading: { type: 'string' } } },
    },
  },
};

export const buildReadingRequest = (names, model = READING_MODEL) => ({
  model,
  max_tokens: 8000,
  output_config: { format: { type: 'json_schema', schema: SCHEMA } },
  system: SYSTEM,
  messages: [{ role: 'user', content: `아래 이름들의 한글 발음을 적어 주세요.\n${JSON.stringify(names)}` }],
});

/** 계정에 보관된 발음 { readingKey: '한글 발음' } (없으면 빈 것) */
export async function getReadings(env, uid) {
  const rec = uid ? await db(env)?.get(keyOf(uid)) : null;
  return rec?.map && typeof rec.map === 'object' ? rec.map : {};
}

export async function handleReadings(request, env, { fetchImpl = fetch, now = Date.now() } = {}) {
  if (request.method !== 'POST') return fail(405, 'method', 'POST 만 받습니다.');
  const a = await authUser(request, fetchImpl);
  if (a.error) return a.error;
  const d = db(env);
  if (!d || !a.user.id) return fail(503, 'not_configured', '서버 저장소가 없어요.');
  let body;
  try {
    body = await request.json();
  } catch {
    return fail(400, 'bad_json', '내용을 읽지 못했어요.');
  }
  const names = [...new Set((Array.isArray(body?.names) ? body.names : []).filter((n) => typeof n === 'string').map((n) => n.trim().slice(0, 80)).filter(wantsReading))].slice(0, MAX_NAMES);
  const today = kstDay(now);
  const saved = (await d.get(keyOf(a.user.id))) || {};
  const rec = { map: saved.map && typeof saved.map === 'object' ? saved.map : {}, day: today, used: saved.day === today ? Number(saved.used) || 0 : 0 };
  const fresh = names.filter((n) => !(readingKey(n) in rec.map)).slice(0, Math.max(0, DAY_MAX - rec.used));
  let pending = names.some((n) => !(readingKey(n) in rec.map)) && !fresh.length; // 오늘 한도를 다 씀
  if (fresh.length && Object.keys(rec.map).length + fresh.length > KEEP_MAX) pending = true;
  else if (fresh.length) {
    if (!env.ANTHROPIC_API_KEY) pending = true;
    else {
      try {
        const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, fetch: fetchImpl });
        const res = await client.messages.create(buildReadingRequest(fresh, env.READING_MODEL || READING_MODEL));
        await recordOcrStat(env, { uid: a.user.id, model: res.model, usage: res.usage, ok: true, now, kind: 'reading' }).catch((e) => console.error('[readings] stat', String(e)));
        const text = (res.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
        const got = new Map((JSON.parse(text).readings ?? []).map((r) => [readingKey(r?.name), String(r?.reading ?? '').trim().slice(0, 80)]));
        // 못 받은 이름·한글이 아닌 답은 '' 로 적어 두어 다시 묻지 않음
        for (const n of fresh) {
          const r = got.get(readingKey(n)) || '';
          rec.map[readingKey(n)] = hasHangul(r) ? r : '';
        }
        rec.used += fresh.length;
        await d.put(keyOf(a.user.id), rec);
      } catch (e) {
        console.error('[readings] claude', e?.status, e?.message);
        pending = true;
      }
    }
  }
  const readings = {};
  for (const n of names) if (readingKey(n) in rec.map) readings[n] = rec.map[readingKey(n)];
  return json(200, { readings, pending });
}
