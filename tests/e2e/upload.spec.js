// 매입 탭 '영수증 올리기': 메뉴 창 없이 바로 기기의 고르기 메뉴 → 사진 여러 장·바로 찍기·PDF·섞어 고르기, 옆의 '직접 입력'
import { test, expect } from '@playwright/test';
import { openApp, mockClaude, ocrItem, PHOTO, sheet, TODAY } from './helpers.js';

const pdf = (n, name = '거래명세서.pdf') => ({
  name,
  mimeType: 'application/pdf',
  buffer: Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count ${n} >> endobj\n` +
      Array.from({ length: n }, (_, i) => `${3 + i} 0 obj << /Type /Page /Parent 2 0 R >> endobj\n`).join('') +
      '%%EOF',
  ),
});
const result = (vendor) => ({ documentType: '영수증', date: '2026-11-03', vendor, paymentHint: 'card', docNo: '', docTime: '', total: 1000, items: [ocrItem(`${vendor} 품목`, '기타', 1000)] });
const pick = async (page) => (await Promise.all([page.waitForEvent('filechooser'), page.locator('[data-act=upload]').click()]))[0];

test('버튼 문구는 영수증 올리기, 누르면 메뉴 창 없이 바로 고르기 (사진·PDF, 여러 개)', async ({ page }) => {
  const errors = await openApp(page);
  await expect(page.locator('.fab')).toHaveText(/영수증 올리기/);
  await expect(page.locator('#app')).not.toContainText('영수증 촬영');
  await expect(page.locator('.empty-msg')).toContainText('영수증 올리기');
  const chooser = await pick(page);
  expect(chooser.isMultiple()).toBe(true);
  await expect(page.locator('.sheet-wrap')).toHaveCount(0); // '매입 내역 추가' 창을 거치지 않음
  const input = page.locator('#upload');
  await expect(input).toHaveAttribute('accept', 'image/*,application/pdf,.pdf');
  expect(await input.getAttribute('capture')).toBeNull(); // capture 가 있으면 아이폰이 카메라만 띄움
  // 파일 칸은 숨기지 않고(크기 있음) 알약 바로 위에: 아이폰이 고르기 메뉴를 이 칸 기준으로 띄워 알약을 덮지 않게. 보이지 않고 뒤 목록의 터치도 막지 않음
  for (const size of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
    await page.setViewportSize(size);
    const [anchor, pill] = await Promise.all([input.boundingBox(), page.locator('.fab-pill').boundingBox()]);
    expect(anchor.width).toBeGreaterThan(100);
    expect(anchor.height).toBeGreaterThan(0);
    expect(anchor.y).toBeGreaterThan(0);
    // 칸은 알약 윗변 바로 위(10px): 아이폰 메뉴가 이 칸 위로 열려 알약 바로 위에 붙음
    expect(Math.round(pill.y - (anchor.y + anchor.height))).toBe(10);
    expect(anchor.x).toBeGreaterThanOrEqual(0);
    expect(anchor.x + anchor.width).toBeLessThanOrEqual(size.width);
  }
  expect(await input.evaluate((el) => { const c = getComputedStyle(el); return [c.opacity, c.pointerEvents, c.display !== 'none', el.hidden]; })).toEqual(['0', 'none', true, false]);
  expect(await page.evaluate(() => { const r = document.getElementById('upload').getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + 1)?.id; })).not.toBe('upload');
  expect(errors).toEqual([]);
});

test('사진 한 장(바로 찍기) → 인식, 사진 여러 장 → 한 장인지 묻고 한 번에 인식', async ({ page }) => {
  await openApp(page);
  const reqs = await mockClaude(page, () => result('가'));
  await (await pick(page)).setFiles(PHOTO);
  await expect(page.locator('form.editor [name=vendor]')).toHaveValue('가');
  expect(reqs[0].images).toHaveLength(1);
  await sheet(page).locator('.sheet-head .close').click();

  await (await pick(page)).setFiles([PHOTO, { ...PHOTO, name: 'b.png' }, { ...PHOTO, name: 'c.png' }]);
  await expect(sheet(page).locator('.sheet-head h2')).toHaveText('사진 3장을 골랐습니다');
  await sheet(page).locator('[data-merge=merge]').click();
  await expect(page.locator('form.editor')).toBeVisible();
  expect(reqs[1].images).toHaveLength(3);
  expect(reqs).toHaveLength(2);
});

test('파일 선택에서 PDF: 6쪽까지 PDF 로 인식, 7쪽은 안내', async ({ page }) => {
  await page.route('**/api/level**', (r) => r.fulfill({ contentType: 'application/json', body: '{"gifts":[]}' }));
  await openApp(page);
  const reqs = await mockClaude(page, () => result('서광'));
  await (await pick(page)).setFiles(pdf(6));
  await expect(sheet(page)).toContainText('PDF 6쪽은(는) 인식 3회로 계산돼요');
  await sheet(page).locator('[data-ok]').click();
  await expect(page.locator('form.editor [name=vendor]')).toHaveValue('서광');
  await expect(page.locator('.pdf-link')).toContainText('원본 PDF 열기');
  expect(reqs[0].pdf).toBeTruthy();
  expect(reqs[0].images).toBeUndefined();
  await sheet(page).locator('.sheet-head .close').click();

  await (await pick(page)).setFiles(pdf(7));
  await expect(page.locator('.toast').last()).toContainText('6쪽까지');
  await expect(page.locator('form.editor')).toHaveCount(0);
  expect(reqs).toHaveLength(1);
});

test('사진과 PDF 를 섞어 골라도: 사진은 사진대로, PDF 는 PDF 대로 한 건씩 차례로 확인', async ({ page }) => {
  await page.route('**/api/level**', (r) => r.fulfill({ contentType: 'application/json', body: '{"gifts":[]}' }));
  const errors = await openApp(page);
  const reqs = await mockClaude(page, (body) => result(body.pdf ? 'PDF가게' : '사진가게'));
  await (await pick(page)).setFiles([PHOTO, pdf(1), { ...PHOTO, name: 'b.png' }, pdf(7, '긴문서.pdf'), { name: '메모.txt', mimeType: 'text/plain', buffer: Buffer.from('x') }]);
  // 7쪽 PDF 와 글 파일은 빼고, 사진 2장은 한 장인지 물음
  await expect(sheet(page).locator('.sheet-head h2')).toHaveText('사진 2장을 골랐습니다');
  await sheet(page).locator('[data-merge=separate]').click();
  const form = page.locator('form.editor');
  for (const vendor of ['사진가게', '사진가게', 'PDF가게']) {
    await expect(form.locator('[name=vendor]')).toHaveValue(vendor);
    if (vendor === 'PDF가게') await expect(page.locator('.pdf-link')).toBeVisible();
    await sheet(page).locator('.sheet-head .close').click();
  }
  await expect(form).toHaveCount(0);
  expect(reqs.map((r) => (r.pdf ? 'pdf' : `img${r.images.length}`)).sort()).toEqual(['img1', 'img1', 'pdf']);
  expect(errors).toEqual([]);
});

test('직접 입력은 옆의 작은 버튼: 오늘 날짜로 입력 화면', async ({ page }) => {
  await openApp(page);
  await expect(page.locator('.fab-mini')).toHaveText(/직접 입력/);
  // 두 버튼은 한 알약 안에 나란히: 같은 높이, 줄바꿈 없음, 누르기 충분한 크기 (좁은 아이폰 폭에서도)
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 700 });
    const [pill, up, manual] = await Promise.all(['.fab-pill', '.fab', '.fab-mini'].map((s) => page.locator(s).boundingBox()));
    expect(up.height).toBe(48);
    expect(manual.height).toBe(48);
    expect(up.y).toBe(manual.y);
    expect(Math.round(up.x + up.width)).toBe(Math.round(manual.x));
    expect(manual.width).toBeGreaterThanOrEqual(100);
    expect(pill.x).toBeGreaterThanOrEqual(12);
    expect(pill.x + pill.width).toBeLessThanOrEqual(width - 12);
    expect((await page.locator('.fab span').boundingBox()).height).toBeLessThan(26); // 한 줄
  }
  await page.locator('[data-act=manual]').click();
  await expect(page.locator('form.editor [name=date]')).toHaveValue(TODAY);
  await expect(sheet(page).locator('.sheet-head h2')).toHaveText('매입 내역 확인');
});
