// Local document links in xterm. Only a deliberate click requests a preview.
window.DocumentLinks = (() => {
  'use strict';

  const extension = /\.(?:md|markdown|txt|rst|log|csv|tsv|tex|py|html?|json|ya?ml|pdf|png|jpe?g|webp|gif|docx|xlsx|pptx)$/i;
  const tokens = /(?:https?|ftp):\/\/\S+|(["'\x60])(.+?)\1|(?:\\ |[^\s"'\\\x60<>()\[\]{}|│，。；：、！？【】（）《》“”‘’,;])+/giu;

  function linksAt(term, row) {
    // Join only soft wraps. Bound work even when a CLI prints a giant single line.
    const buffer = term.buffer.active;
    let first = row - 1, last = first;
    while (first > 0 && buffer.getLine(first)?.isWrapped && first > row - 16) first--;
    while (last < row + 14 && buffer.getLine(last + 1)?.isWrapped) last++;
    const cells = [], links = [];
    let text = '', cell;
    for (let y = first; y <= last; ++y) {
      const line = buffer.getLine(y);
      if (!line) return [];
      for (let x = 0; x < term.cols; ++x) {
        cell = line.getCell(x, cell);
        if (!cell?.getWidth()) continue;
        // xterm can leave an empty cell before wrapping a full-width character.
        if (y < last && x === term.cols - 1 && !cell.getChars()) continue;
        const chars = cell.getChars() || ' ';
        text += chars;
        for (let i = 0; i < chars.length; i++) cells.push({x:x + 1, y:y + 1});
      }
    }
    let prefix = -1;
    for (const match of text.matchAll(tokens)) {
      const raw = (match[2] || match[0]).replace(/(?::\d+(?::\d+)?|#L\d+)?[.!?:]{0,3}$/, '');
      let start = match.index + Number(!!match[1]);
      // Allow spaces in printed absolute paths, stopping at shell punctuation.
      if (match[1] || /^(?:file:\/\/|~|\.)?\//i.test(raw)) prefix = -1;
      if (!extension.test(raw)) {
        if (!match[1] && /^(?:~|\.)?\/[^/]/.test(raw)) prefix = start;
        continue;
      }
      const end = start + raw.length;
      if (prefix >= 0 && /^[\p{L}\p{N}._~ %/+-]+$/u.test(text.slice(prefix, end))) start = prefix;
      prefix = -1;
      let path = text.slice(start, end).replace(/\\ /g, ' ');
      if (/^file:\/\/\//i.test(path)) {
        try { path = decodeURIComponent(path.slice(7)); } catch { continue; }
      } else if (path.includes(':')) continue;
      if (path.startsWith('//')) continue;
      const range = {start:cells[start], end:cells[end - 1]};
      if (range.start.y <= row && range.end.y >= row) links.push({text:path, range});
    }
    return links;
  }

  function attach(term, openPath) {
    const screen = term.element.querySelector('.xterm-screen');
    let pressed;
    const provider = term.registerLinkProvider({
      provideLinks(row, callback) {
        // xterm handles hover decoration. Capture clicks before tmux mouse reporting.
        callback(linksAt(term, row).map(link => ({...link, activate() {}})));
      }
    });
    function pathAt(event) {
      // Output can change under a stationary pointer, invalidating xterm's hover cache.
      const rect = screen.getBoundingClientRect();
      const x = 1 + Math.floor((event.clientX - rect.left) * term.cols / rect.width);
      const y = 1 + term.buffer.active.viewportY + Math.floor((event.clientY - rect.top) * term.rows / rect.height);
      return linksAt(term, y).find(({range}) =>
        (range.start.y < y || range.start.x <= x) && (range.end.y > y || range.end.x >= x))?.text;
    }
    function click(event) {
      if (event.button !== 0) return;
      const plain = !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
      if (event.type === 'mousedown') {
        const path = plain && pathAt(event);
        pressed = path ? {x:event.clientX, y:event.clientY, path} : null;
        if (!pressed) return;
      } else {
        const down = pressed;
        pressed = null;
        if (!down) return;
        if (plain && Math.hypot(event.clientX - down.x, event.clientY - down.y) < 5 && down.path === pathAt(event)) {
          openPath(down.path);
        }
      }
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    screen.addEventListener('mousedown', click, true);
    screen.addEventListener('mouseup', click, true);
    term.loadAddon({
      activate() {},
      dispose() {
        provider.dispose();
        screen.removeEventListener('mousedown', click, true);
        screen.removeEventListener('mouseup', click, true);
      }
    });
  }

  return {attach};
})();
