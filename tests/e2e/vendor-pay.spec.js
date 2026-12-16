// 거래처 기본 결제 구분: 지난 매입이 세금계산서였던 거래처는 새 매입에서 세금계산서(미발행)가 미리 체크됨
import { test, expect } from '@playwright/test';
import { openApp, mockClaude, ocrItem, PHOTO, purchase, item, sheet } from './helpers.js';

const data = {
  purchases: [
    purchase('p1', '2026-10-12', 'TERRE DU SUD', [item('샤또 와인', '주류·음료', 30000)], { payType: 'tax', taxIssued: true }),
    purchase('p2', '2026-10-20', '코스트코', [item('우유', '유제품·계란', 3000)], { payType: 'card' }),
  ],
};
const slip = (extra = {}) => ({
  documentType: '거래명세서', date: '2026-11-03', vendor: 'TERRE DU SUD', paymentHint: 'unknown', docNo: '', docTime: '', total: 60000,
  items: [ocrItem('샤또 와인', '주류·음료', 30000, { qty: 2 })], ...extra,
});

test('인식: 결제 구분을 못 읽은 거래명세서 → 세금계산서·미발행으로 미리 체크, 저장됨', async ({ page }) => {
  const errors = await openApp(page, { data });
  await mockClaude(page, () => slip());
  await page.locator('#cam').setInputFiles(PHOTO);
  const form = page.locator('form.editor');
  await expect(form.locator('[data-pay=tax]')).toBeChecked();
  await expect(form.locator('[data-pay=issued]')).not.toBeChecked();
  await expect(form.locator('.pay-auto')).toContainText('지난번에 세금계산서');
  await form.locator('button[type=submit]').click();
  await expect(form).toBeHidden();
  await page.locator('.cell[data-date="2026-11-03"]').click();
  await expect(sheet(page).locator('.pay-checks [data-pay=tax]')).toBeChecked();
  await expect(sheet(page).locator('.pay-checks [data-pay=issued]')).not.toBeChecked();
  expect(errors).toEqual([]);
});

test('인식: 카드로 읽혔거나 증빙 없는 현금이면 그대로 둠, 미리 체크된 것을 풀면 안내가 사라짐', async ({ page }) => {
  await openApp(page, { data });
  let n = 0;
  await mockClaude(page, () => slip({ documentType: '영수증', paymentHint: ['card', 'cash', 'unknown'][n++] }));
  const form = page.locator('form.editor');
  await page.locator('#cam').setInputFiles(PHOTO);
  await expect(form.locator('[data-pay=card]')).toBeChecked();
  await expect(form.locator('.pay-auto')).toHaveCount(0);
  await sheet(page).locator('.sheet-head .close').click();

  await page.locator('#cam').setInputFiles(PHOTO);
  await expect(form.locator('[name=vendor]')).toHaveValue('TERRE DU SUD');
  await expect(form.locator('[data-pay=tax]')).not.toBeChecked();
  await expect(form.locator('.pay-auto')).toHaveCount(0);
  await sheet(page).locator('.sheet-head .close').click();

  await page.locator('#cam').setInputFiles(PHOTO);
  await expect(form.locator('[data-pay=tax]')).toBeChecked();
  await form.locator('[data-pay=tax]').uncheck();
  await expect(form.locator('.pay-auto')).toHaveCount(0);
  await form.locator('[name=vendor]').fill('terre du sud');
  await form.locator('[name=vendor]').blur();
  await expect(form.locator('[data-pay=tax]')).not.toBeChecked(); // 직접 푼 뒤에는 다시 체크하지 않음
});

test('직접 입력: 거래처를 적으면 미리 체크, 다른 거래처로 바꾸면 풀림. 기존 매입 수정 화면은 건드리지 않음', async ({ page }) => {
  await openApp(page, { data: { purchases: [...data.purchases, purchase('p3', '2026-11-02', 'TERRE DU SUD', [item('샤또 와인', '주류·음료', 30000)])] } });
  await page.locator('.cell[data-date="2026-11-10"]').click();
  await sheet(page).locator('[data-day-act=add]').click();
  await sheet(page).locator('[data-src=manual]').click();
  const form = page.locator('form.editor');
  await expect(form.locator('[data-pay=tax]')).not.toBeChecked();
  await form.locator('[name=vendor]').fill('Terre du Sud');
  await form.locator('[name=vendor]').blur();
  await expect(form.locator('[data-pay=tax]')).toBeChecked();
  await expect(form.locator('.pay-auto')).toBeVisible();
  await form.locator('[name=vendor]').fill('코스트코');
  await form.locator('[name=vendor]').blur();
  await expect(form.locator('[data-pay=tax]')).not.toBeChecked();
  await expect(form.locator('[data-pay=card]')).not.toBeChecked();
  await sheet(page).locator('.sheet-head .close').click();
  await sheet(page).locator('.sheet-head .close').click(); // 날짜 상세도 닫음

  // 결제 구분이 비어 있는 기존 매입(p3)을 열어도 그대로
  await page.locator('.cell[data-date="2026-11-02"]').click();
  await sheet(page).locator('[data-edit=p3]').click();
  await expect(page.locator('form.editor [name=vendor]')).toHaveValue('TERRE DU SUD');
  await expect(page.locator('form.editor [data-pay=tax]')).not.toBeChecked();
});
