// 영수증 확인: 품목을 '개인'으로 빼면 매장 장부엔 안 들어가고, 가계부로 보내기 링크를 만들어 공유
import { test, expect } from '@playwright/test';
import { openApp, purchase, item, sheet } from './helpers.js';

test('개인으로 빼기 → 가계부로 보내기(링크 복사) → 저장하면 매장 몫만 장부에', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => { try { delete Navigator.prototype.share; } catch {} });
  const errors = await openApp(page, { data: { version: 8, categories: ['주류·음료', '공산품', '기타'], purchases: [
    purchase('a', '2026-11-04', '코스트코', [item('KS LONDON DRY GIN', '주류·음료', 30000), item('키친타월', '공산품', 22000), item('멤버십 할인', '기타', -4000)], { payType: 'card' }),
  ], menus: [] } });
  let sent = null;
  await page.route('**/api/share/household', async (r) => {
    sent = JSON.parse(r.request().postData());
    await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ token: 't'.repeat(32), url: 'https://household-ledger-bod.pages.dev/import?t=' + 't'.repeat(32), expires_at: '2026-11-11T00:00:00Z' }) });
  });
  await page.locator('.cell[data-date="2026-11-04"]').click();
  await sheet(page).locator('[data-edit]').first().click();
  const ed = sheet(page);
  const towel = ed.locator('.item-edit').filter({ has: page.locator('[data-f=name][value="키친타월"]') });
  await towel.locator('.personal-out').click();
  const box = ed.locator('.personal-box');
  await expect(box).toBeVisible();
  await expect(box).toContainText('키친타월');
  await expect(ed.locator('.item-edit')).toHaveCount(2);
  await box.locator('.hh-send').click();
  await expect.poll(() => sent?.share?.items?.[0]?.raw_name).toBe('키친타월');
  // 전체 할인 4,000 × 22,000/52,000 = 1,692 가 개인 몫
  expect(sent.share).toMatchObject({ store_name: '코스트코', receipt_discount: 1692, total_amount: 22000 - 1692, payment_method: 'card' });
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('https://household-ledger-bod.pages.dev/import?t=');
  await expect(box.locator('.hh-send')).toContainText('보냄');
  await ed.locator('form.editor button[type=submit]').click();
  // 매장 장부: 진 30,000 − 매장 몫 할인 2,308 = 27,692
  await expect(page.locator('.hero-num')).toHaveText('27,692원');
  expect(errors).toEqual([]);
});
