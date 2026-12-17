// tmux uses the alternate screen, so the browser's local scrollback is empty.
// Spread wheel ticks over frames, leaving mouse protocol encoding to xterm.
window.WorkbenchScroll = (() => {
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const speeds = { slow: 1, normal: 3, fast: 5 };
  let speed = 'normal';
  try {
    const saved = localStorage.getItem('tmux-wheel-speed');
    if (Object.hasOwn(speeds, saved)) speed = saved;
  } catch {}

  function setSpeed(value) {
    if (!Object.hasOwn(speeds, value)) return;
    speed = value;
    try { localStorage.setItem('tmux-wheel-speed', value); } catch {}
  }

  function attach(term) {
    term.options.smoothScrollDuration = reducedMotion.matches ? 0 : 85;
    const root = term.element;
    // Suppress just the browser popup. Keep the original mouse events for tmux and TUIs.
    const host = root.parentElement;
    const suppressMenu = event => event.preventDefault();
    host.addEventListener('contextmenu', suppressMenu, true);
    let frame = 0, pending = 0, lastTime = 0, point = null;
    let synthetic = null;

    function reset() {
      cancelAnimationFrame(frame);
      pending = frame = 0;
      point = null;
    }
    function flush() {
      frame = 0;
      if (!root.isConnected || !root.clientWidth || document.hidden ||
          term.modes.mouseTrackingMode === 'none' || performance.now() - lastTime > 180) {
        reset();
        return;
      }
      const direction = Math.sign(pending);
      const rows = Math.abs(Math.trunc(pending));
      // Bound latency on fast flings without queuing an entire screen of work.
      const step = reducedMotion.matches ? rows : Math.min(6, Math.ceil(rows / 4));
      for (let i = 0; i < step; i++) {
        synthetic = new WheelEvent('wheel', {
          ...point, deltaY: direction, deltaMode: WheelEvent.DOM_DELTA_LINE,
          bubbles: true, cancelable: true
        });
        root.dispatchEvent(synthetic);
        synthetic = null;
        pending -= direction;
      }
      if (Math.abs(pending) >= 1) frame = requestAnimationFrame(flush);
    }

    function onWheel(event) {
      if (event === synthetic || event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
          !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        reset();
        if (event.ctrlKey || event.metaKey) event.stopImmediatePropagation();
        return;
      }
      if (term.modes.mouseTrackingMode === 'none') return;
      event.stopImmediatePropagation();
      event.preventDefault();
      const now = performance.now();
      if (now - lastTime > 180 || pending * event.deltaY < 0) reset();
      lastTime = now;
      const units = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY / 3
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? event.deltaY * term.rows / 3
        : event.deltaY / 100;
      pending = Math.max(-24, Math.min(24, pending + units * speeds[speed]));
      point = { clientX: event.clientX, clientY: event.clientY };
      if (!frame && Math.abs(pending) >= 1) frame = requestAnimationFrame(flush);
    }
    root.addEventListener('wheel', onWheel, { capture: true, passive: false });
    root.addEventListener('keydown', reset, true);
    root.addEventListener('pointerdown', reset, true);
    term.loadAddon({
      activate() {},
      dispose() {
        reset();
        host.removeEventListener('contextmenu', suppressMenu, true);
        root.removeEventListener('wheel', onWheel, true);
        root.removeEventListener('keydown', reset, true);
        root.removeEventListener('pointerdown', reset, true);
      }
    });
  }
  return { attach, setSpeed, get speed() { return speed; } };
})();

// Both workbenches load this module before creating their xterm instances.
window.WorkbenchKeys = (() => {
  function attach(term) {
    term.attachCustomKeyEventHandler(event => {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return true;
      const key = event.key.toLowerCase();
      // Preserve native paste, selected-text copy and unselected Ctrl+C (SIGINT).
      return !(key === 'v' || (key === 'c' && term.hasSelection()));
    });
  }

  async function copy(term, notify, selection) {
    const text = selection();
    if (!text) {
      notify('请按住 Shift 拖动选取终端文字，再按 Ctrl + Shift + C 复制');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // xterm also supplies the selection to the browser's native copy event.
      let copied = false;
      if (term.element?.contains(document.activeElement) && selection() === text) {
        try { copied = document.execCommand('copy'); } catch {}
      }
      if (!copied) {
        notify('无法访问剪贴板，请选中文字后按 Ctrl + C 复制');
        return;
      }
    }
    notify('已复制到剪贴板');
  }

  function install(current, notify, region = () => null) {
    window.addEventListener('keydown', e => {
      if (!e.ctrlKey || e.altKey || e.metaKey || e.isComposing ||
          (e.code !== 'KeyC' && e.key.toLowerCase() !== 'c')) return;
      const term = current();
      if (!e.shiftKey && !region()) return;
      if (!term?.element?.getClientRects().length || document.querySelector('dialog[open]')) return;
      if (!term.element.contains(e.target) && (e.target.closest('input, textarea, [contenteditable]') ||
          !window.getSelection()?.isCollapsed)) return;
      // Cancel the inspector shortcut before either xterm or Chrome handles it.
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) void copy(term, notify, () => region() || term.getSelection());
    }, true);
  }
  return {attach, install};
})();
