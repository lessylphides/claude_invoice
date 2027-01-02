// 아이폰 오류 흉내: 기준 영역(창 높이 844)이 보이는 화면(782)보다 62px 큼 → 탭 막대·버튼·제목 줄이 보이는 화면 안에 그대로
import { test, expect } from '@playwright/test';
import { openApp, purchase, item, sheet } from './helpers.js';

const data = { purchases: Array.from({ length: 20 }, (_, i) => purchase(`p${i}`, '2026-11-02', `거래처 ${i}`, [item(`품목 ${i}`, '기타', 1000)])) };
const drift = (page, top) =>
  page.evaluate((t) => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 782 });
    Object.defineProperty(window.visualViewport, 'offsetTop', { configurable: true, get: () => t });
    window.visualViewport.dispatchEvent(new Event('scroll'));
  }, top);

for (const tab of ['purchase', 'cost'])
  test(`밀린 상태에서도 탭 막대·버튼·제목 줄이 제자리 (${tab})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = await openApp(page, { data, tab });
    const y = async (sel, edge) => page.locator(sel).first().evaluate((el, e) => Math.round(el.getBoundingClientRect()[e]), edge);
    expect(await y('.tabbar', 'bottom')).toBe(844); // 오류가 없으면 그대로
    for (const top of [0, 62]) {
      await drift(page, top);
      await expect.poll(() => y('.tabbar', 'bottom')).toBe(top + 782); // 보이는 화면의 맨 아래
      expect(await y('.fab', 'bottom')).toBeLessThan(await y('.tabbar', 'top'));
      expect(await y('.top', 'top')).toBeGreaterThanOrEqual(top); // 제목 줄도 보이는 화면 안
    }
    if (tab === 'purchase') {
      await page.locator('[data-act=settings]').click();
      await expect.poll(async () => Math.round((await sheet(page).locator('.sheet').boundingBox()).y + (await sheet(page).locator('.sheet').boundingBox()).height)).toBe(844);
    }
    expect(errors).toEqual([]);
  });
