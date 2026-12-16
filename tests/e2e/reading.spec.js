// 한글 발음으로 찾기: 영어 품목·거래처 이름의 한글 발음을 서버에서 받아 두고, 한글로 검색하면 나옴
import { test, expect } from '@playwright/test';
import { openApp, mockClaude, ocrItem, PHOTO, purchase, item, sheet } from './helpers.js';

const data = {
  purchases: [
    purchase('p1', '2026-10-12', 'TERRE DU SUD', [item('Montlouis-sur-Loire 2022 750ML', '주류·음료', 30000), item('양파', '채소·과일', 3000)], { payType: 'tax', taxIssued: true }),
    purchase('p2', '2026-10-20', '코스트코', [item('KS LONDON DRY GIN 1.75L', '주류·음료', 30000)], { payType: 'card' }),
  ],
};
const READINGS = { 'TERRE DU SUD': '테르 뒤 쉬드', 'Montlouis-sur-Loire 2022 750ML': '몽루이 쉬르 루아르', 'KS LONDON DRY GIN 1.75L': '커클랜드 런던 드라이 진' };
// 이 기기에 이미 받아 둔 발음 (열쇠: 띄어쓰기·기호 없는 소문자)
const saved = { terredusud: '테르 뒤 쉬드', montlouissurloire2022750ml: '몽루이 쉬르 루아르' };

test('앱을 열면 영어 이름만 서버에 보내 발음을 받아 두고, 품목 찾기에서 한글 발음으로 찾는다', async ({ page }) => {
  const asked = [];
  await page.route('**/api/readings', async (route) => {
    const { names } = JSON.parse(route.request().postData());
    asked.push(names);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ readings: Object.fromEntries(names.map((n) => [n, READINGS[n] ?? ''])), pending: false }) });
  });
  const errors = await openApp(page, { data });
  await expect.poll(() => asked.length, { timeout: 10000 }).toBe(1);
  expect(asked[0]).toEqual(['TERRE DU SUD', 'Montlouis-sur-Loire 2022 750ML', 'KS LONDON DRY GIN 1.75L']); // 한글 이름(양파·코스트코)은 안 보냄
  await expect.poll(() => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('costnote.readings') || '{}')).length)).toBe(3);

  await page.locator('[data-act=find]').click();
  const s = sheet(page);
  await s.locator('.find-q').fill('몽루이');
  await expect(s.locator('.find-row')).toHaveCount(1);
  await expect(s.locator('.find-row')).toContainText('Montlouis-sur-Loire');
  await s.locator('.find-q').fill('런던드라이');
  await expect(s.locator('.find-row')).toContainText('KS LONDON DRY GIN');
  await s.locator('.find-q').fill('글렌피딕'); // 다른 소리는 안 나옴
  await expect(s.locator('.find-row')).toHaveCount(0);
  await s.locator('.find-q').fill('양파');
  await expect(s.locator('.find-row')).toHaveCount(1);
  // 거래처 이름으로도: 영어 그대로·한글 발음 → 그 거래처 영수증의 모든 줄
  await s.locator('.find-q').fill('terre');
  await expect(s.locator('.find-row')).toHaveCount(2);
  await expect(s.locator('.find-row').first()).toContainText('TERRE DU SUD');
  await s.locator('.find-q').fill('떼르');
  await expect(s.locator('.find-row')).toHaveCount(2);
  await s.locator('.find-q').fill('코스트코');
  await expect(s.locator('.find-row')).toHaveCount(1);
  await s.locator('.find-q').fill('없는이름');
  await expect(s.locator('.find-list')).toContainText('찾는 품목·거래처가 없어요.');
  expect(asked).toHaveLength(1); // 받은 것은 다시 묻지 않음
  expect(errors).toEqual([]);
});

test('서버가 답하지 못해도 앱은 그대로 쓰고, 이름 일부로 찾기는 된다', async ({ page }) => {
  await page.route('**/api/readings', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"code":"x"}}' }));
  const errors = await openApp(page, { data });
  await page.locator('[data-act=find]').click();
  await sheet(page).locator('.find-q').fill('montlouis');
  await expect(sheet(page).locator('.find-row')).toHaveCount(1);
  await sheet(page).locator('.find-q').fill('몽루이');
  await expect(sheet(page).locator('.find-row')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('인식: 거래처가 한글(떼르 뒤 쉬드)로 읽혀도 같은 거래처로 보고 세금계산서를 미리 체크', async ({ page }) => {
  await page.route('**/api/readings', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"readings":{},"pending":true}' }));
  await openApp(page, { data, local: { 'costnote.readings': saved } });
  await mockClaude(page, () => ({
    documentType: '거래명세서', date: '2026-11-03', vendor: '떼르 뒤 쉬드', paymentHint: 'unknown', docNo: '', docTime: '', total: 60000,
    items: [ocrItem('샤또 와인', '주류·음료', 30000, { qty: 2 })],
  }));
  await page.locator('#cam').setInputFiles(PHOTO);
  const form = page.locator('form.editor');
  await expect(form.locator('[name=vendor]')).toHaveValue('떼르 뒤 쉬드');
  await expect(form.locator('[data-pay=tax]')).toBeChecked();
  await expect(form.locator('.pay-auto')).toBeVisible();
});
