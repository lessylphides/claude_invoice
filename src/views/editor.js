// 매입 내역 입력/수정 폼 (촬영 인식 결과 검토 포함)

import { esc, num, shortDate, won, todayStr, uid, normKey } from '../lib/format.js';
import { purchaseTotal, itemAmount } from '../lib/model.js';
import { fillSpec, isShippingLine } from '../lib/draft.js';
import { OPEX_CATEGORY } from '../lib/ops.js';
import { findSimilar, isSureSame } from '../lib/itemLinks.js';
import { openSheet, toast } from '../ui/sheet.js';
import { payChoiceHTML } from '../ui/payui.js';
import { unitSelectHTML } from '../ui/units.js';
import { store } from '../store.js';
import { notifyCostImpact } from './costImpact.js';
import { findDuplicate } from '../lib/duplicate.js';
import { vendorDefaultPay } from '../lib/vendorPay.js';
import { priceWarnings, warningsKey, ratioText } from '../lib/priceCheck.js';
import { readings, scheduleReadings } from '../readings.js';
import { buildHouseholdShare, personalDiscountShare, adjustStoreDiscounts } from '../lib/householdShare.js';
import { auth } from '../auth.js';

const specOf = (name) => store.index.spec(name);

/**
 * @param {object} draft 초기값 (purchase 형식, id 가 있으면 수정)
 * @param {{imageFiles?:File[], note?:string}} opts
 * @returns {Promise<object|null>} 저장된 purchase 또는 null(취소)
 */
export function openEditor(draft, { imageFiles = [], note, focusItemId = null } = {}) {
  const isEdit = !!(draft.id && store.get(draft.id));
  const p = structuredClone({
    date: todayStr(), vendor: '', payType: '', taxIssued: false, memo: '', items: [], ...draft,
  });
  if (!p.items.length) p.items.push(blankItem());
  const personal = []; // '개인'으로 뺀 품목: 매장 장부에는 안 들어가고, 가계부로 보낼 수 있음
  let sentPersonal = 0; // 가계부로 보낸 개인 품목 수 (보낸 뒤 또 빼면 다시 보내야 함)
  p.items.forEach((i) => (i.id ||= uid()));
  const pdfFiles = imageFiles.filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || ''));
  const pdfUrls = pdfFiles.map((f) => URL.createObjectURL(f));
  const imgUrls = imageFiles.filter((f) => !pdfFiles.includes(f)).map((f) => URL.createObjectURL(f));
  const beforeIndex = store.index; // 저장 뒤 원가가 바뀐 메뉴를 찾으려고 지금 상태를 기억
  // 수정할 때: 원래 품목 이름 (이름을 고쳤으면 다른 기록·메뉴의 같은 이름도 고칠지 물어봄)
  const origNames = new Map(isEdit ? store.get(draft.id).items.map((i) => [i.id, i.name]) : []);

  return new Promise((resolve) => {
    let saved = null;
    let suggestions = [];
    let renames = []; // [{from, to}]
    let priceAck = ''; // 단가 확인 경고를 본 내용 (같은 내용으로 다시 저장을 누르면 통과)
    openSheet({
      title: isEdit ? '매입 내역 수정' : '매입 내역 확인',
      onClose: async () => {
        imgUrls.forEach((u) => URL.revokeObjectURL(u));
        pdfUrls.forEach((u) => URL.revokeObjectURL(u));
        // 저장한 새 품목 이름이 기존 품목과 비슷하면 같은 물건인지 물어봄 (다음 영수증 확인 전에)
        // 이름·용량이 확실히 같으면(서울우유 1L ↔ 1000ml) 묻지 않고 바로 묶음
        if (saved && renames.length) await applyRenames(renames, saved.id);
        const sure = suggestions.filter((x) => x.sure);
        if (saved && sure.length) {
          sure.forEach(({ name, match }) => store.linkItems(name, match));
          toast(`같은 품목으로 묶었어요: ${sure.map((x) => `${x.name} → ${x.match}`).join(', ')} (가격 추이에서 풀 수 있어요)`, 4500);
        }
        const ask = suggestions.filter((x) => !x.sure);
        if (saved && ask.length) await askSameItems(ask, saved.vendor);
        // 이번 매입으로 메뉴 원가가 바뀌었으면 알림 (다음 영수증 확인 전에)
        if (saved) await notifyCostImpact(beforeIndex, saved);
        resolve(saved);
      },
      render(body, close) {
        const cats = store.categories;
        // 새로 넣는 매입이 이미 등록된 영수증과 같아 보이면 맨 위에 안내
        const dup = isEdit ? null : findDuplicate(store.purchases, p);
        body.innerHTML = `
          ${
            dup
              ? `<p class="notice warn-notice dup-notice">⚠ <b>이미 등록된 영수증</b>일 수 있어요: ${esc(shortDate(dup.date))} ${esc(dup.vendor)} ${num(purchaseTotal(dup))}원 (같은 날짜·거래처·합계). 같은 영수증이면 저장하지 말고 닫아 주세요.</p>`
              : ''
          }
          ${note ? `<p class="notice">${esc(note)}</p>` : ''}
          ${pdfUrls.map((u, i) => `<p class="pdf-link"><a href="${u}" target="_blank" rel="noopener">📄 원본 PDF 열기 <span class="muted small">${esc(pdfFiles[i].name || '')}</span></a></p>`).join('')}
          ${
            imgUrls.length
              ? `<details class="photo"><summary>촬영한 사진 보기${imgUrls.length > 1 ? ` (${imgUrls.length}장)` : ''}</summary>${imgUrls
                  .map((u, i) => `<img src="${u}" alt="영수증 사진 ${i + 1}">`)
                  .join('')}</details>`
              : ''
          }
          <form class="editor" novalidate>
            <div class="row2">
              <label>날짜<input type="date" name="date" required value="${esc(p.date)}"></label>
              <label>거래처<input name="vendor" list="vendor-list" required placeholder="상호명" value="${esc(p.vendor)}"></label>
            </div>
            <datalist id="vendor-list">${store.vendorNames().map((v) => `<option value="${esc(v)}">`).join('')}</datalist>
            <fieldset class="pay">
              <legend>결제 구분</legend>
              <div class="pay-slot"></div>
            </fieldset>
            <h3 class="sub">품목</h3>
            <div class="row-nums item-head" aria-hidden="true"><span>분류</span><span>수량</span><span>단위</span><span>단가</span><span>금액</span></div>
            <div class="items"></div>
            <button type="button" class="btn ghost add-item">+ 품목 추가</button>
            <section class="personal-box" hidden aria-live="polite"></section>
            <label>메모<input name="memo" value="${esc(p.memo)}" placeholder="선택"></label>
            <div class="total-bar"><span>합계</span><strong class="sum"></strong></div>
            <section class="price-warn" hidden role="alert"></section>
            <div class="actions">
              <button type="button" class="btn ghost cancel">취소</button>
              <button type="submit" class="btn primary">저장</button>
            </div>
          </form>`;

        const form = body.querySelector('form');
        const itemsEl = body.querySelector('.items');
        const sumEl = body.querySelector('.sum');
        const updateSum = () => (sumEl.textContent = won(purchaseTotal(p)));

        const drawItems = () => {
          itemsEl.innerHTML = p.items
            .map(
              (it, idx) => `
            <div class="item-edit" data-idx="${idx}">
              <div class="row-name">
                <input data-f="name" placeholder="품목명" value="${esc(it.name)}" aria-label="품목명">
                <button type="button" class="link personal-out" aria-label="${esc(it.name || '품목')} 개인 사용으로 빼기">개인</button>
                <button type="button" class="icon-btn del" aria-label="품목 삭제">✕</button>
              </div>
              <div class="row-nums">
                <select data-f="category" aria-label="분류">${[...new Set([...cats, it.category].filter(Boolean))]
                  .map((c) => `<option ${c === it.category ? 'selected' : ''}>${esc(c)}</option>`)
                  .join('')}</select>
                <input data-f="qty" type="number" inputmode="decimal" step="any" placeholder="수량" value="${it.qty ?? ''}" aria-label="수량">
                <input data-f="unit" placeholder="단위" value="${esc(it.unit)}" aria-label="단위">
                <input data-f="unitPrice" type="number" inputmode="numeric" placeholder="단가" value="${it.unitPrice ?? ''}" aria-label="단가">
                <input data-f="amount" type="number" inputmode="numeric" placeholder="금액" value="${it.amount ?? ''}" aria-label="금액(할인 후)">
              </div>
              <div class="row-spec">
                <span class="spec-label">1개 용량</span>
                <input data-f="packSize" type="number" inputmode="decimal" step="any" min="0" placeholder="예: 700" value="${it.packSize || ''}" aria-label="1개 용량">
                ${unitSelectHTML('data-f="packUnit"', it.packUnit || '')}
                ${it._specFrom === 'history' ? '<em class="spec-tag">이전 기록</em>' : ''}
                ${Number(it.discount) || it._showDisc ? '' : '<button type="button" class="link add-disc">+ 쿠폰·할인</button>'}
              </div>
              ${
                Number(it.discount) || it._showDisc
                  ? `<div class="row-disc">
                       <span class="disc-label">└ 할인</span>
                       <input data-f="discount" type="number" inputmode="numeric" min="0" placeholder="할인액" value="${it.discount || ''}" aria-label="할인 금액">
                       <span class="disc-net">정가 ${num((Number(it.qty) || 0) * (Number(it.unitPrice) || 0))}원</span>
                       <button type="button" class="link danger rm-disc">빼기</button>
                     </div>`
                  : ''
              }
            </div>`,
            )
            .join('');
          updateSum();
        };
        drawItems();
        // 품목 찾기·가격 추이에서 열었으면 그 품목을 강조하고 수량 칸으로
        if (focusItemId) {
          const idx = p.items.findIndex((i) => i.id === focusItemId);
          const row = idx >= 0 ? itemsEl.querySelector(`.item-edit[data-idx="${idx}"]`) : null;
          if (row) {
            row.classList.add('focus-item');
            requestAnimationFrame(() => {
              row.scrollIntoView({ block: 'center' });
              const qty = row.querySelector('[data-f=qty]');
              qty?.focus({ preventScroll: true });
              qty?.select?.();
            });
          }
        }

        itemsEl.addEventListener('input', (e) => {
          const f = e.target.dataset.f;
          if (!f) return;
          const row = e.target.closest('.item-edit');
          const it = p.items[+row.dataset.idx];
          const numeric = ['qty', 'unitPrice', 'amount', 'discount', 'packSize'].includes(f);
          it[f] = numeric ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value;
          if (f === 'packSize' || f === 'packUnit') {
            it._specFrom = '';
            row.querySelector('.spec-tag')?.remove();
          }
          if (f === 'qty' || f === 'unitPrice' || f === 'discount') {
            // 금액 = 수량 × 정가 단가 - 할인 (수량·단가가 없으면 적어 둔 금액 유지)
            const a = itemAmount(it.qty, it.unitPrice, it.discount);
            if (a != null) {
              it.amount = a;
              row.querySelector('[data-f=amount]').value = a;
            }
            const net = row.querySelector('.disc-net');
            if (net) net.textContent = `정가 ${num(itemAmount(it.qty, it.unitPrice) ?? 0)}원`;
          }
          updateSum();
        });
        itemsEl.addEventListener('change', (e) => {
          const it = p.items[+e.target.closest('.item-edit')?.dataset.idx];
          if (!it) return;
          if (e.target.dataset.f === 'category') it.category = e.target.value;
          // 품목명을 입력하면 같은 품목의 이전 용량 기록(없으면 이름의 700ML 등)으로 용량을 채움
          // (목록을 다시 그리지 않고 그 줄의 용량 칸만 바꿔서, 다음 칸으로 넘어갈 때 포커스가 끊기지 않게 함)
          // 손으로 '배송비'를 적으면 분류를 광고·운영비로 (메뉴 재료 목록에 안 나오게)
          if (e.target.dataset.f === 'name' && isShippingLine(it.name) && store.categories.includes(OPEX_CATEGORY) && it.category !== OPEX_CATEGORY) {
            it.category = OPEX_CATEGORY;
            const sel = e.target.closest('.item-edit')?.querySelector('[data-f=category]');
            if (sel) sel.value = OPEX_CATEGORY;
          }
          if (e.target.dataset.f === 'name' && !Number(it.packSize) && fillSpec(it, specOf)) {
            const row = e.target.closest('.item-edit');
            row.querySelector('[data-f=packSize]').value = it.packSize || '';
            row.querySelector('[data-f=packUnit]').outerHTML = unitSelectHTML('data-f="packUnit"', it.packUnit || '');
            if (it._specFrom === 'history' && !row.querySelector('.spec-tag'))
              row.querySelector('[data-f=packUnit]').insertAdjacentHTML('afterend', '<em class="spec-tag">이전 기록</em>');
          }
        });
        itemsEl.addEventListener('click', (e) => {
          const row = e.target.closest('.item-edit');
          if (!row) return;
          const idx = +row.dataset.idx;
          const it = p.items[idx];
          if (e.target.closest('.personal-out')) {
            if (!String(it.name || '').trim() && !Number(it.amount)) return;
            personal.push(p.items.splice(idx, 1)[0]);
            if (!p.items.length) p.items.push(blankItem());
            drawItems();
            drawPersonal();
            return;
          }
          if (e.target.closest('.del')) {
            p.items.splice(idx, 1);
            if (!p.items.length) p.items.push(blankItem());
            drawItems();
          } else if (e.target.closest('.add-disc')) {
            it._showDisc = true;
            drawItems();
            itemsEl.querySelector(`[data-idx="${idx}"] [data-f=discount]`).focus();
          } else if (e.target.closest('.rm-disc')) {
            it.amount = itemAmount(it.qty, it.unitPrice) ?? (Number(it.amount) || 0) + (Number(it.discount) || 0);
            it.discount = 0;
            it._showDisc = false;
            drawItems();
          }
        });
        body.querySelector('.add-item').addEventListener('click', () => {
          p.items.push(blankItem());
          drawItems();
          itemsEl.lastElementChild.querySelector('input').focus();
        });

        // 결제 구분: 세금계산서를 고르면 그 안쪽에 '발행 받음'이 나타남
        const paySlot = body.querySelector('.pay-slot');
        // 새 매입: 이 거래처의 지난 매입이 세금계산서였으면 미리 체크 (직접 고르면 그대로 둠, 증빙 없는 현금 영수증은 건드리지 않음)
        let payAuto = false;
        let payTouched = false;
        const drawPay = () =>
          (paySlot.innerHTML =
            payChoiceHTML({ payType: p.payType, issued: p.taxIssued }) +
            (payAuto ? '<p class="muted small pay-auto">이 거래처는 지난번에 세금계산서여서 미리 체크했어요. 아니면 풀어 주세요.</p>' : ''));
        const autoPay = () => {
          if (isEdit || payTouched || draft.noPayDefault || (p.payType && !payAuto)) return;
          p.payType = vendorDefaultPay(store.purchases, form.elements.vendor.value, readings.map);
          p.taxIssued = false;
          payAuto = !!p.payType;
        };
        autoPay();
        drawPay();
        form.elements.vendor.addEventListener('change', () => {
          autoPay();
          drawPay();
        });
        paySlot.addEventListener('change', (e) => {
          payTouched = true;
          payAuto = false;
          const kind = e.target.dataset.pay;
          if (kind === 'tax' || kind === 'card' || kind === 'receipt') {
            p.payType = e.target.checked ? kind : '';
            if (p.payType !== 'tax') p.taxIssued = false;
          } else if (kind === 'issued') p.taxIssued = e.target.checked;
          drawPay();
          paySlot.querySelector(`[data-pay="${kind}"]`)?.focus();
        });

        // 개인 사용 품목: 목록·되돌리기·가계부로 보내기
        const personalEl = body.querySelector('.personal-box');
        const drawPersonal = () => {
          personalEl.hidden = !personal.length;
          if (!personal.length) return (personalEl.innerHTML = '');
          const sum = personal.reduce((t, i) => t + (Number(i.amount) || 0), 0);
          personalEl.innerHTML = `<h3 class="sub">개인 사용 <small>${personal.length}개 · ${won(sum)} · 매장 장부·원가에 안 들어가요</small></h3>
            <ul class="personal-list">${personal
              .map((i, k) => `<li><span class="grow">${esc(i.name || '(이름 없음)')}<small>${num(i.qty)}${esc(i.unit || '')} · ${won(i.amount)}</small></span><button type="button" class="link" data-back="${k}">매장으로 되돌리기</button></li>`)
              .join('')}</ul>
            <button type="button" class="btn primary hh-send">📤 가계부로 보내기${sentPersonal === personal.length ? ' (보냄 · 다시 보내기)' : ''}</button>
            <p class="muted small">링크를 카톡 등으로 보내면 가족 가계부 앱에 날짜·가게·품목·금액이 채워져요. 링크는 7일 동안 열려요. 영수증 전체 할인은 금액 비율로 나눠 개인 몫만 보내요. 사진은 보내지 않아요.</p>`;
        };
        personalEl.addEventListener('click', async (e) => {
          const back = e.target.closest('[data-back]');
          if (back) {
            const [it] = personal.splice(+back.dataset.back, 1);
            if (p.items.length === 1 && !String(p.items[0].name || '').trim() && !Number(p.items[0].amount)) p.items = [];
            p.items.push(it);
            drawItems();
            drawPersonal();
            return;
          }
          const btn = e.target.closest('.hh-send');
          if (!btn) return;
          const share = buildHouseholdShare(
            { ...p, date: form.elements.date.value, vendor: form.elements.vendor.value.trim() },
            p.items.filter((i) => String(i.name || '').trim() || Number(i.amount)),
            personal,
          );
          if (!share.items.length) return toast('보낼 개인 품목이 없어요.');
          btn.disabled = true;
          try {
            const token = await auth.accessToken();
            if (!token) throw new Error('로그인이 필요해요.');
            const res = await fetch('./api/share/household', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ share }) });
            const j = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(j?.error?.message || '잠시 후 다시 시도해 주세요.');
            if (!j.url) throw new Error('가계부 앱 주소가 아직 설정되지 않았어요.');
            const text = `${share.store_name} ${share.spent_on} 개인 사용 ${share.items.length}개 ${num(share.total_amount)}원 — 가계부에 넣기`;
            let shared = false;
            if (navigator.share) {
              try {
                await navigator.share({ title: '가계부로 보내기', text, url: j.url });
                shared = true;
              } catch (err) {
                if (err?.name === 'AbortError') return; // 공유 창을 닫음
              }
            }
            if (!shared) {
              await navigator.clipboard.writeText(`${text}\n${j.url}`);
              toast('링크를 복사했어요. 카톡 등에 붙여 넣어 보내세요.');
            }
            sentPersonal = personal.length;
            drawPersonal();
          } catch (err) {
            toast(err.message || '보내지 못했어요.');
          } finally {
            btn.disabled = false;
          }
        });

        body.querySelector('.cancel').addEventListener('click', close);
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          p.date = form.elements.date.value;
          p.vendor = form.elements.vendor.value.trim();
          p.memo = form.elements.memo.value;
          if (!p.date) return toast('날짜를 입력해 주세요.');
          if (!p.vendor) return toast('거래처를 입력해 주세요.');
          p.items = p.items.filter((i) => String(i.name || '').trim() || Number(i.amount));
          if (!p.items.length) return toast('품목을 하나 이상 입력해 주세요.');
          if (personal.length && sentPersonal !== personal.length && !confirm('개인 사용 품목을 아직 가계부로 보내지 않았어요. 그냥 저장할까요? (개인 품목은 매장 장부에 들어가지 않아요)')) return;
          // 영수증 전체 할인은 개인 몫을 빼고 매장 몫만 장부에
          if (personal.length) p.items = adjustStoreDiscounts(p.items, personalDiscountShare(p.items, personal));
          // 저장 직전에도 한 번 더 (날짜·거래처·금액을 고쳤을 수 있음)
          const twin = findDuplicate(store.purchases, p);
          if (twin && !confirm(`이미 등록된 영수증 같아요.\n${shortDate(twin.date)} ${twin.vendor} ${num(purchaseTotal(twin))}원\n\n같은 날 실제로 한 번 더 산 거라면 [확인]을 눌러 저장하세요.`)) return;
          // 단가가 지난 매입과 너무 다르면 한 번 멈추고 확인 (같은 내용으로 다시 누르면 저장)
          const odd = priceWarnings(p.items, (n) => store.index.history(n), { exceptId: isEdit ? p.id : null });
          const warnEl = body.querySelector('.price-warn');
          const submitBtn = form.querySelector('button[type=submit]');
          itemsEl.querySelectorAll('.item-edit.price-odd').forEach((el) => el.classList.remove('price-odd'));
          if (!odd.length) {
            warnEl.hidden = true;
            warnEl.className = 'price-warn';
          }
          if (odd.length && warningsKey(odd) !== priceAck) {
            priceAck = warningsKey(odd);
            warnEl.hidden = false;
            warnEl.className = 'notice warn-notice price-warn';
            warnEl.innerHTML = `<p><b>⚠ 확인 필요</b> · 지난 매입과 단가 차이가 커요. 아직 저장하지 않았어요.</p>
              <ul class="price-warn-list">${odd
                .map((w) => `<li><b>${esc(w.name)}</b> 단가 ${num(w.price)}원 ← 지난번 ${num(w.prev)}원${w.perUnit ? ' (같은 용량으로 환산)' : ''} · ${shortDate(w.prevDate)} <em>${ratioText(w.ratio)}</em></li>`)
                .join('')}</ul>
              <p class="small">단가·수량·1개 용량을 확인해 주세요. 맞으면 아래 [확인했어요, 저장]을 눌러 주세요.</p>`;
            submitBtn.textContent = '확인했어요, 저장';
            for (const w of odd) itemsEl.querySelector(`[data-idx="${p.items.findIndex((i) => i.id === w.id)}"]`)?.classList.add('price-odd');
            warnEl.scrollIntoView({ block: 'center' });
            return;
          }
          renames = [];
          for (const i of p.items) {
            const from = origNames.get(i.id);
            const to = String(i.name || '').trim();
            if (from && to && normKey(from) !== normKey(to) && !renames.some((r) => normKey(r.from) === normKey(from))) renames.push({ from, to });
          }
          // 이름을 고친 품목은 '옛 이름과 같은 품목인가요?'로 묻지 않음 (고친 이름을 옛 이름 아래로 묶지 않게)
          suggestions = similarSuggestions(p.items).filter((s) => !renames.some((r) => normKey(r.to) === normKey(s.name)));
          saved = store.upsert(p);
          scheduleReadings(); // 새 영어 이름이 있으면 한글 발음 받아 두기
          toast('저장했습니다.');
          close();
        });
      },
    });
  });
}

/** 영수증에서 품목 이름을 고쳤을 때: 다른 매입 기록·메뉴 재료의 같은 이름도 고칠지 */
async function applyRenames(renames, purchaseId) {
  for (const { from, to } of renames) {
    const c = store.renameCounts(from, { exceptPurchaseId: purchaseId });
    if (!c.purchases && !c.menus) continue;
    // 다른 매입 기록에는 없고 메뉴 재료에만 남아 있으면 묻지 않고 메뉴도 고침 (옛 이름은 이제 어디에도 없음)
    const all = !c.purchases || (await chooseRename(from, to, c));
    if (all) {
      const r = store.renameItem(from, to);
      toast(`'${to}'(으)로 고쳤어요${r.purchases > 1 ? ` · 매입 기록 ${r.purchases}건` : ''}${r.menus ? ` · 메뉴 ${r.menus}개` : ''}`, 3500);
    }
  }
}

function chooseRename(from, to, c) {
  return new Promise((resolve) => {
    let pick = false;
    openSheet({
      title: '품목 이름을 고쳤어요',
      onClose: () => resolve(pick),
      render(body, close) {
        const where = [c.purchases ? `다른 매입 기록 <b>${num(c.purchases)}건</b>` : '', c.menus ? `메뉴 재료 <b>${num(c.menus)}개</b>` : ''].filter(Boolean).join('과 ');
        body.innerHTML = `<div class="sync-choice">
          <p class="auth-text"><b>${esc(from)}</b> → <b>${esc(to)}</b><br>${where}에도 '${esc(from)}'이(가) 있어요. 같이 고칠까요?</p>
          <p class="muted small">오타를 고친 거라면 모두 고치세요. 원가 탭 재료 이름과 가격 추이도 같이 바뀌어요.</p>
          <div class="btn-col">
            <button type="button" class="btn primary" data-r="all">모두 '${esc(to)}'(으)로 고치기</button>
            <button type="button" class="btn ghost" data-r="one">이 영수증만 (다른 품목이에요)</button>
          </div></div>`;
        body.addEventListener('click', (e) => {
          const b = e.target.closest('[data-r]');
          if (!b) return;
          pick = b.dataset.r === 'all';
          close();
        });
      },
    });
  });
}

function blankItem() {
  return { id: uid(), name: '', category: '기타', qty: 1, unit: '', unitPrice: '', discount: 0, amount: '', packSize: '', packUnit: '' };
}

/** 처음 보는 품목 이름 중 기존 품목과 비슷한 것: [{name, match}] (저장 전에 계산) */
function similarSuggestions(items) {
  const candidates = store.index.pickList().map((i) => i.name);
  const out = [];
  for (const it of items) {
    const name = String(it.name || '').trim();
    if (!name || store.index.history(name).length) continue; // 이미 아는 품목(또는 묶음)
    const key = store.itemKey(name);
    if (out.some((s) => store.itemKey(s.name) === key)) continue;
    const best = findSimilar(name, candidates, (c) => store.itemKey(c) === key || store.isNotSame(name, c));
    if (best) out.push({ name, match: best.name, sure: isSureSame(name, best.name) });
  }
  return out;
}

/** '같은 품목인가요?' 확인. 답한 것만 기록하고, 닫으면 끝 (나중에 가격 추이에서도 묶을 수 있음) */
function askSameItems(list, vendor) {
  return new Promise((resolve) => {
    const answered = new Map(); // name → 'same' | 'diff'
    openSheet({
      title: '같은 품목인가요?',
      onClose: () => resolve(),
      render(body, close, redraw) {
        body.innerHTML = `
          <p class="muted small">이번에 저장한 품목 중 기존 품목과 이름이 비슷한 것이 있습니다. 같은 물건이면 묶어서 가격 추이와 원가를 함께 계산합니다(원가는 가장 최근 매입가). 영수증의 원래 이름은 그대로 둡니다.</p>
          <ul class="same-ask">${list
            .map(({ name, match }, i) => {
              const last = store.index.history(match).find((r) => r.name !== name) ?? store.index.history(match)[0];
              const a = answered.get(name);
              return `<li>
                <p><b>${esc(name)}</b> <small class="muted">${esc(vendor)} · 이번 영수증</small></p>
                <p class="same-arrow">↔ <b>${esc(match)}</b> ${last ? `<small class="muted">${esc(last.vendor)} · 최근 ${num(last.price)}원 (${shortDate(last.date)})</small>` : ''}</p>
                ${
                  a
                    ? `<p class="${a === 'same' ? 'ok' : 'muted'} small">${a === 'same' ? '✔ 같은 품목으로 묶었습니다' : '다른 품목으로 기억합니다'}</p>`
                    : `<div class="same-actions"><button type="button" class="btn ghost small-btn" data-diff="${i}">다른 품목</button><button type="button" class="btn primary small-btn" data-same="${i}">같은 품목</button></div>`
                }
              </li>`;
            })
            .join('')}</ul>
          <div class="actions"><button type="button" class="btn ghost done">${answered.size === list.length ? '완료' : '나중에'}</button></div>`;
        body.addEventListener('click', (e) => {
          const same = e.target.closest('[data-same]');
          const diff = e.target.closest('[data-diff]');
          if (same || diff) {
            const { name, match } = list[+(same ?? diff).dataset[same ? 'same' : 'diff']];
            if (same) store.linkItems(name, match);
            else store.markNotSame(name, match);
            answered.set(name, same ? 'same' : 'diff');
            if (answered.size === list.length) return close();
            redraw();
          } else if (e.target.closest('.done')) close();
        });
      },
    });
  });
}
