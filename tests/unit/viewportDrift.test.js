import { it, expect } from 'vitest';
import { viewportDrift } from '../../src/ui/viewportDrift.js';
it('아이폰 고정 요소 밀림: 보이는 영역과 기준 영역의 차이를 위·아래로 나눔', () => {
  expect(viewportDrift({ layoutH: 936, height: 874, offsetTop: 0 })).toEqual({ top: 0, bottom: 62 });
  expect(viewportDrift({ layoutH: 936, height: 874, offsetTop: 62 })).toEqual({ top: 62, bottom: 0 });
  expect(viewportDrift({ layoutH: 936, height: 874, offsetTop: 20 })).toEqual({ top: 20, bottom: 42 });
  expect(viewportDrift({ layoutH: 936, height: 874, offsetTop: -30 })).toEqual({ top: 0, bottom: 62 }); // 끝에서 튕길 때
  for (const ok of [{ layoutH: 874, height: 874, offsetTop: 0 }, { layoutH: 874, height: 500, offsetTop: 0 }, { layoutH: 936, height: 874, offsetTop: 0, scale: 1.5 }, { layoutH: 800, height: 874, offsetTop: 0 }])
    expect(viewportDrift(ok)).toEqual({ top: 0, bottom: 0 }); // 정상·키보드·확대 중
});
