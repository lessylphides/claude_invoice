// 설정 → 백업 합치기: 예전 앱·다른 기기 백업에서 빠진 매입만 더함 (지금 장부는 그대로)
import { test, expect } from '@playwright/test';
import { openApp, purchase, item, sheet } from './helpers.js';

test('백업 합치기: 빠진 매입만 더하고 지금 장부는 그대로', async ({ page }) => {
  const errors = await openApp(page, { data: { version: 8, categories: ['주류·음료', '기타'], purchases: [purchase('a', '2026-11-02', '서광컴퍼니', [item('진', '주류·음료', 30000)])], menus: [] } });
  const backup = { version: 1, purchases: [
    purchase('a', '2026-11-02', '서광컴퍼니', [item('진', '주류·음료', 30000)]),
    purchase('d1', '2026-11-03', '코스트코', [item('레몬', '기타', 9990)]),
    purchase('d2', '2026-11-04', '리프레셔스', [item('브라우니 크래커', '기타', 30000)]),
  ], menus: [] };
  await page.locator('[data-act=settings]').first().click();
  const s = sheet(page);
  page.once('dialog', (d) => { expect(d.message()).toContain('매입 2건을 더했어요'); d.accept(); });
  await s.locator('.merge-file').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
  await expect(page.locator('.hero-num')).toHaveText('69,990원');
  expect(errors).toEqual([]);
});
