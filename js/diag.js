// 입력 진단: 터치패드·펜·손가락이 앱에 어떤 신호로 들어오는지 화면에 보여준다 (기기마다 다른 문제를 확인할 때)
export function inputDiag() {
  if (document.getElementById('inputDiag')) return;
  const box = document.createElement('div');
  box.id = 'inputDiag';
  box.style.cssText = 'position:fixed;left:8px;top:8px;z-index:99999;width:min(460px,92vw);max-height:60vh;overflow:auto;background:rgba(15,23,42,.92);color:#e2e8f0;font:12px/1.45 ui-monospace,monospace;padding:8px 10px;border-radius:10px;pointer-events:auto';
  const head = document.createElement('div');
  head.innerHTML = '<b>입력 진단</b> — 터치패드로 드래그해 보고 이 창을 캡처해줘 <button style="float:right">닫기</button>';
  const log = document.createElement('div');
  box.append(head, log); document.body.append(box);
  const lines = [];
  const vc = document.getElementById('viewerContainer');
  const add = (s) => { lines.unshift(`${(performance.now() / 1000).toFixed(2)} ${s}`); lines.length = Math.min(lines.length, 40); log.innerHTML = lines.map((l) => `<div>${l}</div>`).join(''); };
  let moves = 0, lastMoveKey = '';
  const opt = { capture: true, passive: true };
  const h = {
    pointerdown: (e) => { moves = 0; add(`pointerdown ${e.pointerType} btn=${e.button} btns=${e.buttons} id=${e.pointerId} primary=${e.isPrimary}`); },
    pointermove: (e) => { const k = `${e.pointerType}/${e.buttons}`; moves++; if (k !== lastMoveKey || moves % 15 === 1) { add(`pointermove ${e.pointerType} btns=${e.buttons} id=${e.pointerId} (#${moves})`); lastMoveKey = k; } },
    pointerup: (e) => add(`pointerup ${e.pointerType} id=${e.pointerId} moves=${moves}`),
    pointercancel: (e) => add(`pointercancel ${e.pointerType} id=${e.pointerId}`),
    touchstart: (e) => add(`touchstart fingers=${e.touches.length}`),
    touchend: (e) => add(`touchend fingers=${e.touches.length}`),
    wheel: (e) => add(`wheel dx=${e.deltaX.toFixed(1)} dy=${e.deltaY.toFixed(1)} mode=${e.deltaMode} ctrl=${e.ctrlKey}`),
    click: (e) => add(`click ${e.pointerType || ''}`),
    contextmenu: () => add('contextmenu'),
  };
  for (const [t, f] of Object.entries(h)) window.addEventListener(t, f, opt);
  let st = vc?.scrollTop;
  const iv = setInterval(() => { if (vc && vc.scrollTop !== st) { add(`스크롤 ${Math.round(st)} → ${Math.round(vc.scrollTop)}`); st = vc.scrollTop; } }, 200);
  add(`UA: ${navigator.userAgent.replace(/^Mozilla\/5.0 /, '').slice(0, 120)}`);
  add(`maxTouchPoints=${navigator.maxTouchPoints} anyPointerFine=${matchMedia('(any-pointer: fine)').matches} hover=${matchMedia('(any-hover: hover)').matches}`);
  head.querySelector('button').onclick = () => { for (const [t, f] of Object.entries(h)) window.removeEventListener(t, f, opt); clearInterval(iv); box.remove(); };
}
