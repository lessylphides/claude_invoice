// 단가 확인: 지난 매입과 단가 차이가 크면 '확인 필요'를 보여 주고 저장을 한 번 멈춤
import { test, expect } from '@playwright/test';
import { openApp, mockClaude, ocrItem, PHOTO, purchase, item, sheet } from './helpers.js';

const data = {
  purchases: [purchase('p1', '2026-10-20', '코스트코', [item('브라우니 크래커', '기타', 3000), item('디카페인', '기타', 20000)], { payType: 'card' })],
};
const receipt = (price) => ({
  documentType: '영수증', date: '2026-11-03', vendor: '코스트코', paymentHint: 'card', docNo: '', docTime: '', total: price + 21000,
  items: [ocrItem('브라우니 크래커', '기타', price), ocrItem('디카페인', '기타', 21000)],
});

test('인식한 단가가 지난번의 10배 → 확인 필요로 멈춤 → 고치면 바로 저장', async ({ page }) => {
  const errors = await openApp(page, { data });
  await mockClaude(page, () => receipt(30000));
  await page.locator('#cam').setInputFiles(PHOTO);
  const form = page.locator('form.editor');
  const save = form.locator('button[type=submit]');
  await expect(form.locator('.price-warn')).toBeHidden();
  await save.click();
  await expect(form.locator('.price-warn')).toBeVisible();
  await expect(form.locator('.price-warn')).toContainText('확인 필요');
  await expect(form.locator('.price-warn')).toContainText('브라우니 크래커 단가 30,000원 ← 지난번 3,000원');
  await expect(form.locator('.price-warn')).toContainText('10배');
  await expect(form.locator('.price-warn')).not.toContainText('디카페인'); // 20,000 → 21,000 은 정상
  await expect(form.locator('.item-edit.price-odd')).toHaveCount(1);
  await expect(save).toHaveText('확인했어요, 저장');
  // 단가를 바로잡으면 경고 없이 저장
  const row = form.locator('.item-edit').first();
  await row.locator('[data-f=unitPrice]').fill('3000');
  await row.locator('[data-f=unitPrice]').blur();
  await save.click();
  await expect(form).toBeHidden();
  await page.locator('.cell[data-date="2026-11-03"]').click();
  await expect(sheet(page)).toContainText('24,000');
  expect(errors).toEqual([]);
});

test('단가가 맞으면 한 번 더 눌러 그대로 저장, 정상 범위면 멈추지 않음', async ({ page }) => {
  await openApp(page, { data });
  let n = 0;
  await mockClaude(page, () => receipt([30000, 3300][n++]));
  const form = page.locator('form.editor');
  await page.locator('#cam').setInputFiles(PHOTO);
  await form.locator('button[type=submit]').click();
  await expect(form.locator('.price-warn')).toBeVisible();
  await form.locator('button[type=submit]').click();
  await expect(form).toBeHidden();

  // 다음 영수증: 3,300원은 방금 저장한 30,000원보다 많이 싸므로 다시 확인 → 지난번이 잘못이 아니라면 이렇게 알려 줌
  await page.locator('#cam').setInputFiles(PHOTO);
  await expect(form.locator('.dup-notice')).toHaveCount(0);
  await form.locator('button[type=submit]').click();
  await expect(form.locator('.price-warn')).toContainText('−89%');
});

test('기존 매입을 고칠 때도 확인하고, 자기 자신과는 비교하지 않음', async ({ page }) => {
  await openApp(page, { data: { purchases: [...data.purchases, purchase('p2', '2026-11-02', '코스트코', [item('브라우니 크래커', '기타', 3100)], { payType: 'card' })] } });
  await page.locator('.cell[data-date="2026-11-02"]').click();
  await sheet(page).locator('[data-edit=p2]').click();
  const form = page.locator('form.editor');
  await form.locator('button[type=submit]').click(); // 그대로 저장: 경고 없음
  await expect(form).toBeHidden();
  await sheet(page).locator('[data-edit=p2]').click();
  await form.locator('.item-edit').first().locator('[data-f=unitPrice]').fill('31000');
  await form.locator('.item-edit').first().locator('[data-f=unitPrice]').blur();
  await form.locator('button[type=submit]').click();
  await expect(form.locator('.price-warn')).toContainText('지난번 3,000원');
});
