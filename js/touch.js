// Touch long-press: the touch stand-in for right-click (iOS never sends contextmenu, and
// Android sends it late and inconsistently on canvases).
//
// pick(e) runs on touch pointerdown, before the element's own pointerdown handlers (so
// register this first), and returns what the press is on — or null to ignore the press.
// If the finger then stays within SLOP px for MS, fire(target, e) runs. Moving, lifting
// or the browser taking over to scroll (pointercancel) all call it off. The browser's own
// contextmenu for that press is swallowed so the action never runs twice.

const MS = 500, SLOP = 8;

export function longPress(el, pick, fire) {
  let timer = 0, x0 = 0, y0 = 0, id = -1, firedAt = 0;
  const stop = () => { clearTimeout(timer); timer = 0; id = -1; };
  el.addEventListener('pointerdown', (e) => {
    stop();
    if (e.pointerType !== 'touch') return;
    const target = pick(e);
    if (!target) return;
    x0 = e.clientX; y0 = e.clientY; id = e.pointerId;
    timer = setTimeout(() => {
      timer = 0; firedAt = performance.now();
      if (navigator.vibrate) navigator.vibrate(12);
      fire(target, e);
    }, MS);
  });
  el.addEventListener('pointermove', (e) => { if (timer && e.pointerId === id && Math.hypot(e.clientX - x0, e.clientY - y0) > SLOP) stop(); });
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointercancel', stop);
  // capture, so it runs before the element's own contextmenu handler
  el.addEventListener('contextmenu', (e) => {
    if (timer || performance.now() - firedAt < 1000) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
}
