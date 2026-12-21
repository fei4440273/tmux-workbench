// Main terminals share the existing tmux session list. The secondary pane
// owns its own xterm, WebSocket, resize observer and reconnect timer.
window.WBPanes = (() => {
  'use strict';
  const el = id => document.getElementById(id);
  const panel = el('terminal-panel');
  let side = null;
  let focused = false;
  let ratio = 50;
  const active = () => focused ? side : null;
  const current = () => active()?.term || terminal;
  const closeIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>';
  const findIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m16 16 5 5"/></svg>';

  function search() {
    let choices, initial;
    if (panel) {
      if (!selected) return toast('请先打开会话');
      choices = sessions.map(s => [s.id,s.name]);
      initial = active()?.session || selected.id;
    } else {
      if (!running) return notice('请先打开研究项目');
      choices = [...clients.keys()].map(role => [role,labels[role]]);
      if (!choices.length) return notice('请先打开终端');
      initial = currentRole() || choices[0][0];
    }
    const dialog = document.createElement('dialog');
    dialog.id = 'term-history';
    dialog.setAttribute('aria-labelledby', 'history-title');
    dialog.innerHTML = `<header>
        <h2 id="history-title">终端历史</h2>
        <select id="history-session" aria-label="选择要查找的会话"></select>
        <button id="history-refresh" class="icon" title="刷新历史" aria-label="刷新历史">
          <svg viewBox="0 0 24 24"><path d="M20 10a8 8 0 1 0-1 6M20 4v6h-6"/></svg></button>
        <button id="history-close" class="icon" aria-label="关闭">${closeIcon}</button>
      </header>
      <div class="history-controls">${findIcon}
        <input id="history-query" type="search" placeholder="输入要查找的文字" aria-label="搜索终端历史" maxlength="512" autocomplete="off" autofocus>
        <span id="history-hits" role="status"></span>
        <button id="history-prev" class="icon" title="上一处 (Shift + Enter)" aria-label="上一处"><svg viewBox="0 0 24 24"><path d="m5 16 7-8 7 8"/></svg></button>
        <button id="history-next" class="icon" title="下一处 (Enter)" aria-label="下一处"><svg viewBox="0 0 24 24"><path d="m5 8 7 8 7-8"/></svg></button>
      </div>
      <pre id="history-log" tabindex="0"></pre>
      <p id="history-status"></p>`;
    document.body.append(dialog);
    const query = el('history-query'), chooser = el('history-session');
    const log = el('history-log'), hits = el('history-hits'), status = el('history-status');
    const prev = el('history-prev'), next = el('history-next');
    for (const [id, name] of choices) chooser.add(new Option(name,id,false,id === initial));
    let version = 0, text = '', matches = [], index = 0;
    function move(step) {
      if (!matches.length) return;
      index = (index + step + matches.length) % matches.length;
      const at = matches[index], end = at + query.value.length;
      // Limit markup even when a single character matches thousands of lines.
      const mark = document.createElement('mark');
      mark.textContent = text.slice(at, end);
      log.replaceChildren(text.slice(0, at), mark, text.slice(end));
      hits.textContent = (index + 1) + ' / ' + matches.length;
      mark.scrollIntoView({block:'center',inline:'nearest'});
    }
    function find() {
      matches = [];
      if (query.value) {
        const pattern = new RegExp(query.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        for (const m of text.matchAll(pattern)) matches.push(m.index);
      }
      prev.disabled = next.disabled = !matches.length;
      if (!matches.length) {
        hits.textContent = query.value ? '无匹配' : '';
        log.textContent = text;
        log.scrollTop = log.scrollHeight;
        return;
      }
      index = matches.length - 1;
      move(0);
    }
    async function load() {
      const id = ++version;
      text = '';
      find();
      status.textContent = '正在读取…';
      try {
        const body = panel ? {session:chooser.value} : {session:'aris',role:chooser.value};
        const data = await WB.post('/api/history',body);
        if (id !== version || !dialog.open) return;
        text = data.text;
        status.textContent = (data.truncated ? '仅显示最近一段输出' : '当前窗格已保留的输出') + ' · 刷新获取新内容 · 回车跳到下一处';
        if (!text) status.textContent = '此窗格暂无可读取的历史';
        find();
      } catch (error) {
        if (id === version && dialog.open) status.textContent = error.message;
      }
    }
    dialog.onclose = () => dialog.remove();
    chooser.onchange = el('history-refresh').onclick = load;
    el('history-close').onclick = () => dialog.close();
    prev.onclick = () => move(-1);
    next.onclick = () => move(1);
    query.oninput = find;
    query.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) move(event.shiftKey ? -1 : 1);
    };
    dialog.showModal();
    load();
  }
  if (!panel) return {search,active};

  const secondary = el('split-secondary'), host = el('split-terminal');
  const separator = el('split-resize'), primary = el('split-primary');
  const dropdown = el('split-session'), button = el('split-button');
  const picker = el('split-dialog'), pickerSelect = el('split-choice');
  const newName = el('split-new'), confirm = el('split-open');
  const orientation = el('split-orientation');
  function selectPane(isSide) {
    focused = !!(isSide && side);
    panel.classList.toggle('split-focused', focused);
    if (focused) terminal?.clearSelection();
    else side?.term.clearSelection();
  }
  for (const node of [primary,secondary]) {
    for (const event of ['focusin','pointerdown']) {
      node.addEventListener(event, () => selectPane(node === secondary), true);
    }
  }
  function resize(n) {
    ratio = Math.max(20,Math.min(80,n));
    panel.style.setProperty('--split-ratio',ratio + '%');
    separator.setAttribute('aria-valuenow',String(Math.round(ratio)));
  }
  function layout(axis) {
    panel.dataset.split = axis;
    separator.setAttribute('aria-orientation',axis === 'rows' ? 'horizontal':'vertical');
    resize(ratio);
  }
  separator.onpointerdown = e => {
    if (e.button !== 0) return;
    separator.setPointerCapture(e.pointerId);
    e.preventDefault();
  };
  separator.onpointermove = e => {
    if (!separator.hasPointerCapture(e.pointerId)) return;
    const b = panel.getBoundingClientRect();
    const rows = panel.dataset.split === 'rows';
    const shift = rows ? e.clientY - b.top : e.clientX - b.left;
    resize(100 * (shift - 4) / Math.max(1,(rows ? b.height : b.width) - 8));
  };
  separator.ondblclick = () => resize(50);
  separator.onkeydown = e => {
    const delta = {ArrowLeft:-3,ArrowRight:3,ArrowUp:-3,ArrowDown:3}[e.key];
    if (!delta && e.key !== 'Home') return;
    e.preventDefault();
    resize(delta ? ratio + delta : 50);
  };

  function dispose() {
    if (!side) return;
    const old = side;
    side = null;
    clearTimeout(old.retry);
    old.ws?.close();
    old.observer.disconnect();
    cancelAnimationFrame(old.frame);
    old.term.dispose();
    host.replaceChildren();
    focused = false;
  }
  function reset() {
    dispose();
    delete panel.dataset.split;
    panel.classList.remove('split-focused');
    button.setAttribute('aria-pressed','false');
    dropdown.replaceChildren();
    pickerSelect.replaceChildren();
    el('split-primary-name').textContent = newName.value = '';
    if (picker.open) picker.close();
    ratio = 50;
  }
  function status(online, label) {
    const state = el('split-state');
    state.dataset.online = String(online);
    state.title = label;
    state.setAttribute('aria-label',label);
    state.disabled = !side || online || !!side.ws;
  }
  function connect(peer, attempt = 0) {
    clearTimeout(peer.retry);
    const url = new URL('/terminal',location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = new URLSearchParams({target:currentTarget.id,id:peer.session,csrf});
    const ws = peer.ws = new WebSocket(url);
    status(false,'连接中');
    ws.onopen = () => {
      if (peer !== side) return ws.close();
      peer.term.reset();
      status(true,'已连接');
      peer.send({type:'resize',cols:peer.term.cols,rows:peer.term.rows});
    };
    ws.onmessage = e => {
      if (peer !== side) return;
      const msg = JSON.parse(e.data);
      if (msg.type === 'output') peer.term.write(msg.data);
    };
    ws.onclose = async e => {
      if (peer !== side) return;
      peer.ws = null;
      status(false,'已断开，点击重连');
      if (e.code === 4001) return showAuth();
      await refreshSessions();
      if (peer !== side || peer.ws || [1000,1008,4000].includes(e.code) || attempt >= 4) return;
      peer.retry = setTimeout(() => connect(peer,attempt+1),1000 * 2 ** attempt);
    };
  }
  function sync() {
    if (!side) return;
    const info = sessions.find(s => s.key === side.key);
    if (!info || !selected || side.key === selected.key) return reset();
    el('split-primary-name').textContent = selected.name;
    const others = sessions.filter(s => s.key !== selected.key);
    dropdown.replaceChildren(...others.map(s => new Option(s.name,s.key,false,s.key === side.key)));
    dropdown.title = info.name;
  }
  function style() {
    if (side) {
      side.term.options.fontSize = terminalFontSize;
      side.term.options.theme = WorkbenchTheme.terminal();
      side.fit();
    }
  }
  function show(info, axis) {
    if (!info || !selected || selected.key === info.key) return;
    layout(axis);
    button.setAttribute('aria-pressed','true');
    if (info.key !== side?.key) {
      dispose();
      const term = new Terminal({
        cursorBlink:true, fontSize:terminalFontSize, lineHeight:terminal.options.lineHeight,
        fontFamily:terminal.options.fontFamily, scrollback:terminal.options.scrollback,
        minimumContrastRatio:terminal.options.minimumContrastRatio, theme:WorkbenchTheme.terminal()
      });
      const fit = new FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(host);
      const peer = side = {term,session:info.id,key:info.key,frame:0};
      peer.send = msg => {
        if (peer.ws?.readyState === WebSocket.OPEN) peer.ws.send(JSON.stringify(msg));
      };
      peer.fit = () => {
        if (peer.frame) return;
        peer.frame = requestAnimationFrame(() => {
          peer.frame = 0;
          if (peer !== side || !host.clientWidth || !host.clientHeight) return;
          const size = fit.proposeDimensions();
          if (size) term.resize(Math.max(2, Math.min(500,size.cols)), Math.max(2, Math.min(250,size.rows)));
        });
      };
      peer.observer = new ResizeObserver(peer.fit);
      peer.observer.observe(host);
      const input = data => peer.send({type:'input',data});
      term.onData(input);
      term.onBinary(input);
      term.onResize(({cols,rows}) => peer.send({type:'resize',cols,rows}));
      WorkbenchScroll.attach(term);
      WorkbenchKeys.attach(term);
      DocumentLinks.attach(term,path => openDocument(path,info.id));
      connect(peer);
      WB.watch(term,info.id,info.name);
    }
    sync();
    selectPane(true);
    side.term.focus();
  }

  function configure() {
    if (!selected) return;
    closePopups();
    const others = sessions.filter(s => s.key !== selected.key);
    pickerSelect.replaceChildren(...others.map(s => new Option(s.name,s.key,false,s.key === side?.key)),new Option('＋ 新建会话',''));
    newName.value = el('split-error').textContent = '';
    orientation.value = panel.dataset.split || (panel.clientWidth < 680 ? 'rows':'cols');
    pickerSelect.onchange();
    picker.showModal();
    (pickerSelect.value ? pickerSelect : newName).focus();
  }
  pickerSelect.onchange = () => {
    newName.hidden = !!pickerSelect.value;
    newName.required = !pickerSelect.value;
  };
  el('split-form').onsubmit = async e => {
    e.preventDefault();
    if (confirm.disabled) return;
    const context = workspaceGeneration;
    let info = sessions.find(s => s.key === pickerSelect.value);
    confirm.disabled = true;
    try {
      if (!pickerSelect.value) {
        const result = await api(targetPath('/api/sessions'),{method:'POST',body:{name:newName.value.trim()},quiet:true});
        if (context !== workspaceGeneration || !picker.open) return;
        info = result.session;
        await refreshSessions();
      }
      if (context !== workspaceGeneration || !picker.open) return;
      if (!info || !sessions.some(s => s.key === info.key)) throw new Error('请刷新会话列表后重试');
      picker.close();
      show(info,orientation.value);
    } catch (error) {
      if (context === workspaceGeneration) el('split-error').textContent = error.message;
    } finally { confirm.disabled = false; }
  };
  button.onclick = el('split-mobile').onclick = configure;
  el('split-state').onclick = () => { if (side && !side.ws) connect(side); };
  el('split-switch').onclick = () => layout(panel.dataset.split === 'rows' ? 'cols' : 'rows');
  el('split-close').onclick = () => { reset(); terminal?.focus(); };
  dropdown.onchange = () => show(sessions.find(s => s.key === dropdown.value),panel.dataset.split);

  return {active, current, search, sync, style, reset,
    focusIfOpen(key) {
      if (side?.key !== key) return false;
      selectPane(true);
      side.term.focus();
      return true;
    }
  };
})();
