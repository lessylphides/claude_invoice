// 매입 탭 → 품목 찾기: 품목 이름 일부로 모든 달의 매입 줄을 찾고, 누르면 그 영수증 수정 화면(그 품목 강조·수량 칸)으로 바로
import { esc, num, normKey, shortDate } from '../lib/format.js';
import { openSheet } from '../ui/sheet.js';
import { store } from '../store.js';
import { openEditor } from './editor.js';
import { nameMatches } from '../lib/reading.js';
import { readings } from '../readings.js';

const MAX = 60;

/** 품목·거래처 이름 일부(띄어쓰기 무시)·한글 발음(영어 이름)·같은 품목으로 묶인 이름으로 찾기. 최근 순 */
export function findItemLines(purchases, q, keyOf = (n) => normKey(n), readingMap = {}) {
  if (!normKey(q)) return [];
  const memo = new Map();
  const hit = (name) => {
    if (!memo.has(name)) memo.set(name, nameMatches(name, q, readingMap));
    return memo.get(name);
  };
  // 이름이 맞는 품목의 묶음까지 같이 (바카디 → 바카디슈페리에1L 도)
  const groups = new Set();
  for (const p of purchases) for (const it of p.items) if (hit(it.name)) groups.add(keyOf(it.name));
  const out = [];
  for (const p of purchases) {
    const byVendor = hit(p.vendor); // 거래처 이름(영어 그대로·한글 발음)이 맞으면 그 영수증의 모든 줄
    for (const it of p.items) if (byVendor || hit(it.name) || groups.has(keyOf(it.name))) out.push({ p, it });
  }
  return out.sort((a, b) => b.p.date.localeCompare(a.p.date) || (b.p.createdAt || 0) - (a.p.createdAt || 0));
}

export function openItemFind() {
  let q = '';
  openSheet({
    title: '품목 찾기',
    live: true,
    render(body) {
      body.innerHTML = `
        <div class="find">
          <input class="find-q" type="search" enterkeyhint="search" placeholder="품목·거래처 이름 일부 (예: 벤로막, 우유)" aria-label="품목·거래처 이름으로 찾기" value="${esc(q)}">
          <p class="muted small">모든 달의 매입에서 품목·거래처 이름으로 찾아요. 영어 이름은 한글 발음으로도 찾아요 (예: 몽루이). 줄을 누르면 그 영수증 수정 화면이 열려요.</p>
          <ul class="find-list" aria-live="polite"></ul>
        </div>`;
      const input = body.querySelector('.find-q');
      const list = body.querySelector('.find-list');
      const draw = () => {
        const rows = findItemLines(store.purchases, q, (n) => store.itemKey(n), readings.map);
        list.innerHTML = !q.trim()
          ? ''
          : rows.length
            ? rows
                .slice(0, MAX)
                .map(
                  ({ p, it }) => `<li><button type="button" class="find-row" data-p="${esc(p.id)}" data-i="${esc(it.id)}">
                    <span class="grow"><b>${esc(it.name)}</b><small>${shortDate(p.date)} · ${esc(p.vendor)}</small></span>
                    <span class="find-num">${num(it.qty)}${esc(it.unit || '')}<small>${num(it.amount)}원</small></span></button></li>`,
                )
                .join('') + (rows.length > MAX ? `<li class="muted small">최근 ${MAX}줄만 보여요. 이름을 더 적어 주세요.</li>` : '')
            : '<li class="muted small">찾는 품목·거래처가 없어요.</li>';
      };
      draw();
      input.addEventListener('input', () => {
        q = input.value;
        draw();
      });
      list.addEventListener('click', (e) => {
        const b = e.target.closest('.find-row');
        if (!b) return;
        const p = store.get(b.dataset.p);
        if (p) openEditor(p, { focusItemId: b.dataset.i });
      });
      if (!q) requestAnimationFrame(() => input.focus());
    },
  });
}
