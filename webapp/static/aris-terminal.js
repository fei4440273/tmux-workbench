function status(role, label, online = false) {
  $('conn-' + role).textContent = label;
  $('pane-' + role).dataset.online = String(online);
  syncBadges();
  if (view !== 'classic') {
    $('connection-count').textContent = view === 'native' ? $('conn-superaris').textContent : '只读';
    return;
  }
  const count = roles.filter(name => $('pane-' + name).dataset.online === 'true').length;
  $('connection-count').textContent = `${count} / 3 面板已连接`;
}

function disconnect(role) {
  const client = clients.get(role);
  if (client) {
    clients.delete(role);
    clearTimeout(client.timer);
    client.ws.close();
    client.observer.disconnect();
    cancelAnimationFrame(client.frame);
    client.term.dispose();
    $('term-' + role).replaceChildren();
  }
  resetTerminalClipboard(role);
  status(role, '离线');
}

function resetTerminalClipboard(role) {
  $('copy-' + role).disabled = true;
  const dialog = $('terminal-clipboard');
  if (dialog.dataset.role !== role) return;
  delete dialog.dataset.role;
  $('terminal-clipboard-text').value = '';
  $('terminal-clipboard-status').textContent = '';
  dialog.close();
}

function decodeTerminalClipboard(payload) {
  // Accept plain UTF-8 writes only; do not answer clipboard read requests.
  const encoded = /^(?:c)?;([A-Za-z0-9+/]+={0,2})$/.exec(payload.length <= 128 * 1024 ? payload : '');
  if (!encoded) return '';
  try {
    const bytes = Uint8Array.from(atob(encoded[1]), char => char.charCodeAt(0));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) ? '' : text;
  } catch { return ''; }
}

function connect(role, retry = 0) {
  disconnect(role);
  const host = $('term-' + role);
  const term = new Terminal({
    fontSize: termSize, lineHeight: 1.1, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', scrollback: 3000,
    // Some CLIs send their own dark RGB text even on a dark terminal.
    minimumContrastRatio: 6,
    cursorBlink: true,
    theme: {
      background: getComputedStyle(host).getPropertyValue('--terminal').trim(),
      foreground: '#f5f9ff', cursor: '#96ffce', cursorAccent: '#081012',
      selectionBackground: '#275471', selectionForeground: '#ffffff',
      red: '#ff9da7', green: '#8beeb5', yellow: '#ffdb89', blue: '#93c8ff',
      magenta: '#e3b4ff', cyan: '#7be7f6', white: '#e4edf6', brightBlack: '#b2c1d2'
    }
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  window.WorkbenchScroll.attach(term);
  host.onpointerdown = event => {
    if (event.button !== 0) return;
    for (const c of clients.values()) {
      if (c.term !== term) c.term.clearSelection();
      c.region?.clear();
    }
  };
  window.WorkbenchKeys.attach(term);
  const url = new URL('/aris-terminal', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (host.clientWidth && host.clientHeight) fit.fit();
  url.search = new URLSearchParams({ role, csrf, cols: term.cols, rows: term.rows });
  const ws = new WebSocket(url);
  const send = message => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); };
  const resize = () => {
    if (client.frame) return;
    client.frame = requestAnimationFrame(() => {
      client.frame = 0;
      if (clients.get(role) !== client || !host.clientWidth || !host.clientHeight) return;
      fit.fit();
      if (ws.readyState !== WebSocket.OPEN) return;
      const cols = Math.min(500, term.cols), rows = Math.min(250, term.rows);
      if (client.cols === cols && client.rows === rows) return;
      Object.assign(client, { cols, rows });
      $('pane-' + role).querySelector('.term-dims').textContent = cols + ' × ' + rows;
      send({ type: 'resize', cols, rows });
    });
  };
  const observer = new ResizeObserver(resize);
  const client = { ws, term, observer, resize, frame: 0 };
  if (role === 'superaris') client.region = paneSelection(term);
  clients.set(role, client);
  term.parser.registerOscHandler(52, payload => {
    if (clients.get(role) === client && ws.readyState === WebSocket.OPEN) {
      const text = decodeTerminalClipboard(payload);
      if (text) {
        client.clipboard = text;
        $('copy-' + role).disabled = false;
      }
    }
    return true;
  });
  observer.observe(host);
  status(role, '连接中');
  ws.addEventListener('open', () => {
    if (clients.get(role) !== client) return;
    status(role, '已连接', true);
    resize();
  });
  ws.addEventListener('message', event => {
    if (clients.get(role) !== client) return;
    const message = JSON.parse(event.data);
    if (message.type === 'output') {
      term.write(message.data);
      if (client.ready && (view !== (role === 'superaris' ? 'native' : 'classic') || active !== role && role !== 'superaris')) {
        $('jump-' + role).classList.add('unread');
      }
      client.ready = true;
      retry = 0;
    }
  });
  ws.addEventListener('close', event => {
    if (clients.get(role) !== client) return;
    client.clipboard = '';
    resetTerminalClipboard(role);
    status(role, '已断开');
    if (event.code === 4001) showLogin();
    else if (running) {
      void refreshState();
      if (![1000, 4000].includes(event.code) && retry < 4) {
        status(role, '重连中');
        client.timer = setTimeout(() => {
          if (clients.get(role) === client && running && csrf) connect(role, retry + 1);
        }, 900 * 2 ** retry);
      }
    }
  });
  term.onBinary(data => send({ type: 'input', data }));
  term.onData(data => {
    for (let i = 0; i < data.length; i += 16000) send({ type: 'input', data: data.slice(i, i + 16000) });
  });
}

function installClipboard() {
  for (const role of terminals) {
    const button = $('copy-' + role);

    button.addEventListener('click', () => {
      const text = clients.get(role)?.clipboard;
      if (!text) return;
      const dialog = $('terminal-clipboard');
      const input = $('terminal-clipboard-text');
      dialog.dataset.role = role;
      $('terminal-clipboard-title').textContent = button.title;
      input.setAttribute('aria-label', labels[role] + ' 已复制内容');
      input.value = text;
      $('terminal-clipboard-status').textContent = '';
      dialog.showModal();
    });
  }
  $('terminal-clipboard-copy').addEventListener('click', async () => {
    const dialog = $('terminal-clipboard');
    const input = $('terminal-clipboard-text');
    const role = dialog.dataset.role;
    const client = clients.get(role);
    const text = input.value;
    if (!dialog.open || !client || !text) return;
    const copied = await copySelectedValue(input, () =>
      dialog.open && dialog.dataset.role === role && clients.get(role) === client && input.value === text);
    if (copied !== undefined) $('terminal-clipboard-status').textContent = copied ? '已复制到本机' : '无法自动复制，请手动复制';
  });
}

// Herdr renders several bordered panes in one xterm screen. Measure in terminal
// cells so wide characters in titles or output never shift the column bounds.
function herdrPane(term, col, row) {
  const buffer = term.buffer.active;
  const line = y => buffer.getLine(buffer.viewportY + y);
  const cell = (x,y) => line(y)?.getCell(x)?.getChars();
  for (let top = 0; top < row; top++) {
    if (!line(top)?.translateToString().includes('┌')) continue;
    for (let left = 0; left < col; left++) {
      if (cell(left,top) !== '┌' || cell(left,row) !== '│') continue;
      let right = left + 1;
      while (right < term.cols && cell(right,top) !== '┐') right++;
      if (right <= col || right >= term.cols || cell(right,row) !== '│') continue;
      let bottom = top + 1;
      while (bottom < term.rows && cell(left,bottom) === '│' && cell(right,bottom) === '│') bottom++;
      if (bottom <= row || bottom >= term.rows ||
          cell(left,bottom) !== '└' || cell(right,bottom) !== '┘') continue;
      // The last content column may be occupied by Herdr's scroll track.
      const track = [top+1, row, bottom-1].every(y => ['▕','▐'].includes(cell(right-1,y)));
      return {left:left+1, right:right-Number(track), top:top+1, bottom:bottom-1};
    }
  }
  return null;
}

function paneSelection(term) {
  const screen = term.element.querySelector('.xterm-screen');
  const layer = document.createElement('div');
  layer.className = 'pane-selection';
  layer.setAttribute('aria-hidden','true');
  screen.append(layer);
  const listeners = new AbortController();
  const options = {capture:true, signal:listeners.signal};
  let drag = null, text = '';
  function clear() {
    drag = null;
    text = '';
    layer.replaceChildren();
  }
  function point(event) {
    const rect = screen.getBoundingClientRect();
    return {x:(event.clientX-rect.left)*term.cols/rect.width,
      y:Math.floor((event.clientY-rect.top)*term.rows/rect.height)};
  }
  function start(e) {
    if (e.button !== 0 || !e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return;
    const {x,y} = point(e);
    const bounds = herdrPane(term, Math.floor(x), y);
    if (!bounds) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    term.focus();
    term.clearSelection();
    drag = {bounds, start:{x:clamp(Math.round(x),bounds.left,bounds.right),y}};
  }
  function move(e) {
    if (!drag) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const {bounds, start} = drag;
    const {left,right,top,bottom} = bounds;
    const p = point(e);
    const end = {x:p.y < top ? left : p.y > bottom ? right : clamp(Math.round(p.x),left,right),
      y:clamp(p.y,top,bottom)};
    const [a,b] = start.y < end.y || (start.y === end.y && start.x <= end.x)
      ? [start,end] : [end,start];
    const buffer = term.buffer.active;
    const lines = [], marks = document.createDocumentFragment();
    for (let y = a.y; y <= b.y; y++) {
      const row = buffer.getLine(buffer.viewportY + y);
      if (!row) return clear();
      let from = y === a.y ? a.x : left, to = y === b.y ? b.x : right;
      if (to > from) {
        if (from > left && row.getCell(from)?.getWidth() === 0) from--;
        if (to < right && row.getCell(to)?.getWidth() === 0) to++;
        const mark = document.createElement('i');
        Object.assign(mark.style, {left:100*from/term.cols+'%',top:100*y/term.rows+'%',
          width:100*(to-from)/term.cols+'%',height:100/term.rows+'%'});
        marks.append(mark);
      }
      const value = to > from ? row.translateToString(false, from, to) : '';
      lines.push(to === right ? value.trimEnd() : value);
    }
    text = lines.join('\n');
    layer.replaceChildren(marks);
    if (e.type === 'mouseup') drag = null;
  }
  term.element.addEventListener('mousedown', start, options);
  window.addEventListener('mousemove', move, options);
  window.addEventListener('mouseup', move, options);
  window.addEventListener('blur', () => { drag = null; }, options);
  term.element.parentElement.addEventListener('wheel', clear, options);
  term.element.addEventListener('copy', e => {
    if (!text) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    e.clipboardData.setData('text/plain', text);
  },options);
  term.onResize(clear);
  term.onKey(clear);
  term.loadAddon({activate(){},dispose(){listeners.abort();layer.remove();}});
  return {clear, get text(){return text;}};
}
