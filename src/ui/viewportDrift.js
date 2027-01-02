// 아이폰(iOS 26) 오류 보정: 키보드를 쓰고 닫으면 iOS 가 화면 높이를 잘못 기억해, 스크롤 방향이 바뀔 때마다
// 고정된 것(아래 탭 막대·버튼, 위 제목 줄)이 시계 줄 높이(약 62px)만큼 밀림 (WebKit 297779·300523)
// 실제로 보이는 영역(visualViewport)과 고정 요소의 기준 영역을 비교해, 밀린 만큼 CSS 변수로 되돌림. 오류가 없으면 0
//   --drift-top: 기준 영역 윗변이 보이는 화면보다 위로 나간 만큼, --drift-bottom: 아랫변이 아래로 나간 만큼
const MAX = 120; // 이보다 크면 키보드가 움직이는 중이거나 다른 상황 → 건드리지 않음

/** 밀린 만큼 계산 (순수 함수) */
export function viewportDrift({ layoutH, offsetTop, height, scale = 1 }) {
  const none = { top: 0, bottom: 0 };
  if (Math.abs(scale - 1) > 0.01 || !(layoutH > 0) || !(height > 0)) return none;
  const total = layoutH - height;
  if (total < 2 || total > MAX) return none;
  const top = Math.round(Math.min(total, Math.max(0, offsetTop)));
  return { top, bottom: Math.round(total) - top };
}

const typing = () => {
  const el = document.activeElement;
  return !!el && /^(INPUT|TEXTAREA)$/.test(el.tagName) && !/^(checkbox|radio|button|submit|file)$/.test(el.type);
};

export function initViewportDrift() {
  const vv = window.visualViewport;
  if (!vv) return;
  const probe = document.createElement('div'); // 고정 요소의 기준 영역 높이를 재는 보이지 않는 칸
  probe.className = 'vp-probe';
  probe.setAttribute('aria-hidden', 'true');
  document.body.append(probe);
  const root = document.documentElement.style;
  let last = '0:0';
  const update = () => {
    const d = typing() ? { top: 0, bottom: 0 } : viewportDrift({ layoutH: probe.offsetHeight, offsetTop: vv.offsetTop, height: vv.height, scale: vv.scale });
    const now = `${d.top}:${d.bottom}`;
    if (now !== last) {
      last = now;
      for (const k of ['top', 'bottom']) d[k] ? root.setProperty(`--drift-${k}`, `${d[k]}px`) : root.removeProperty(`--drift-${k}`);
    }
    return d;
  };
  let raf = 0;
  const schedule = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(update);
  };
  vv.addEventListener('resize', schedule);
  vv.addEventListener('scroll', schedule);
  window.addEventListener('scroll', schedule, { passive: true });
  // 키보드가 닫힌 뒤: 신호가 빠져도 다시 재고, 밀려 있으면 1px 움직였다 돌아와 iOS 가 스스로 다시 계산하게 함
  document.addEventListener('focusout', () => {
    for (const t of [150, 500, 1000]) setTimeout(update, t);
    setTimeout(() => {
      const d = update();
      if (typing() || !(d.top || d.bottom) || document.body.classList.contains('no-scroll')) return;
      const y = window.scrollY;
      window.scrollTo(0, y + 1);
      window.scrollTo(0, y);
      schedule();
    }, 700);
  });
}
