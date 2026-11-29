// 비품·시설·광고 분류 매입은 메뉴 재료가 아님 (운영비 계산은 다이브 에이전시로 옮김)
import { test, expect } from '@playwright/test';
import { openApp, purchase, item, sheet } from './helpers.js';

const data = () => ({
  version: 6,
  categories: ['주류·음료', '기타'],
  menuCategories: ['위스키', '커피'],
  costTarget: { history: [{ value: 25, at: '2026-11-01' }] },
  minMargins: { 위스키: [{ value: 16000, bottle: 0, at: '2026-11-01' }], 커피: [{ value: 3000, bottle: 0, at: '2026-11-01' }] },
  purchases: [
    purchase('p', '2026-11-02', '주방몰', [item('하이볼잔 24개', '비품·집기', 300000), item('발베니 12년 700ML', '주류·음료', 160000, { packSize: 700, packUnit: 'ml' })]),
  ],
  menus: [
    { id: 'w', name: '발베니', price: 26000, category: '위스키', ingredients: [{ id: 'g', type: 'item', itemName: '발베니 12년 700ML', use: 30 }] },
    { id: 'c', name: '아메리카노', price: 4500, category: '커피', ingredients: [{ id: 'h', type: 'manual', name: '원두', cost: 500 }] },
  ],
});

test('비품·시설로 분류한 매입은 메뉴 재료 목록에 나오지 않음', async ({ page }) => {
  await page.route('**/api/level**', (r) => r.fulfill({ contentType: 'application/json', body: '{"gifts":[]}' }));
  await openApp(page, { data: data(), tab: 'cost' });
  await page.locator('[data-cost=add]').click();
  await page.locator('.sheet[aria-label="메뉴 추가"] [data-add=item]').click();
  const pick = page.locator('.sheet[aria-label="매입 품목 선택"]');
  await expect(pick).toContainText('발베니 12년 700ML');
  await expect(pick).not.toContainText('하이볼잔');
});

test('원가 탭에 운영비 항목이 없음', async ({ page }) => {
  await page.route('**/api/level**', (r) => r.fulfill({ contentType: 'application/json', body: '{"gifts":[]}' }));
  await openApp(page, { data: data(), tab: 'cost' });
  await expect(page.locator('.menu-card').first()).toBeVisible();
  await expect(page.locator('.ops-line, [data-cost=ops]')).toHaveCount(0);
});
