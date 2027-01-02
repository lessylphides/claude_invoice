// 품목 찾기 + 아이폰 키보드: 결과가 많아도 제목·검색칸·닫기가 화면 안에 머물고 목록만 넘어감
import { test, expect } from '@playwright/test';
import { openApp, purchase, item, sheet } from './helpers.js';

const data = { purchases: Array.from({ length: 40 }, (_, i) => purchase(`p${i}`, '2026-11-02', '서광', [item(`라프로익 ${i}`, '주류·음료', 1000 + i)])) };

for (const shrinkInner of [false, true])
  test(`키보드가 올라온 채 검색 (innerHeight ${shrinkInner ? '도 줄어듦' : '그대로'}, 크기 신호 없음)`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = await openApp(page, { data });
    await page.locator('[data-act=find]').click();
    const s = sheet(page);
    const q = s.locator('.find-q');
    await expect(q).toBeFocused();
    await page.waitForTimeout(350); // 창이 올라오는 동작
    const before = await q.boundingBox();
    expect(before.y).toBeLessThan(140); // 처음부터 위쪽에 있어 키보드에 가리지 않음
    // 아이폰 흉내: 보이는 높이가 줄었는데 resize 신호는 오지 않음
    await page.evaluate((inner) => {
      Object.defineProperty(window.visualViewport, 'height', { get: () => 500 });
      if (inner) Object.defineProperty(window, 'innerHeight', { get: () => 500 });
    }, shrinkInner);
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--vv-h'))).toBe('500px');
    await q.fill('라프로익');
    await expect(s.locator('.find-row')).toHaveCount(40);
    const inView = async () => {
      for (const sel of ['.sheet-head h2', '.sheet-head .close', '.find-q']) {
        const b = await s.locator(sel).boundingBox();
        expect(b.y, sel).toBeGreaterThanOrEqual(0);
        expect(b.y + b.height, sel).toBeLessThan(500);
      }
    };
    await inView();
    const sheetBox = await s.locator('.sheet').boundingBox();
    expect(Math.round(sheetBox.y + sheetBox.height)).toBe(500); // 키보드 바로 위까지
    // 목록을 끝까지 넘겨도 검색칸은 그대로, 입력칸으로 되돌아가지 않음
    await s.locator('.sheet-body').evaluate((el) => (el.scrollTop = 800));
    await page.waitForTimeout(600);
    expect(await s.locator('.sheet-body').evaluate((el) => el.scrollTop)).toBe(800);
    await inView();
    // 결과가 적어져도 창 높이와 검색칸 자리는 그대로
    await q.fill('없는이름');
    await expect(s.locator('.find-row')).toHaveCount(0);
    expect((await s.locator('.sheet').boundingBox()).y).toBe(sheetBox.y);
    const close = await s.locator('.close').boundingBox();
    expect(Math.min(close.width, close.height)).toBeGreaterThanOrEqual(44);
    await s.locator('.close').click();
    await expect(page.locator('.sheet-wrap')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
