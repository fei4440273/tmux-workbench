/* global Terminal, FitAddon */
const $ = id => document.getElementById(id);
let user = null;
let csrf = '';

let sessions = [];
let selected = null;
let terminal = null;
let fitAddon = null;
let socket = null;
let generation = 0;
let reconnectTimer;
let toastTimer;
let polling = null;
let pendingRefresh = false;
let targets = [];
let currentTarget = null;
let workspaceGeneration = 0;
let createTarget = null;
let deleteTarget = null;
let terminalFontSize = 14;

function defaultFontSize() { return innerWidth < 720 ? 12 : 14; }
function loadFontSize() {
  try {
    const saved = Number(localStorage.getItem(`tmux-font-size-${user.id}`));
    if (Number.isInteger(saved) && saved >= 8 && saved <= 24) return saved;
  } catch {}
  return defaultFontSize();
}
function updateFontControls() {
  $('font-size').textContent = `${terminalFontSize}px`;
  $('font-smaller').disabled = terminalFontSize <= 8;
  $('font-larger').disabled = terminalFontSize >= 24;
}
function setFontSize(size) {
  terminalFontSize = Math.max(8, Math.min(24, size));
  try { localStorage.setItem(`tmux-font-size-${user.id}`, terminalFontSize); } catch {}
  updateFontControls();
  if (terminal) terminal.options.fontSize = terminalFontSize;
  WBPanes.style();
  requestAnimationFrame(fitTerminal);
}
function expandTerminal(expanded) {
  document.body.classList.toggle('terminal-expanded', expanded);
  $('expand-terminal').querySelector('use').setAttribute('href', expanded ? '#restore' : '#maximize');
  $('expand-terminal').title = expanded ? '退出专注模式 (Esc)' : '专注模式';
  $('expand-terminal').setAttribute('aria-label', $('expand-terminal').title);
  $('expand-terminal').setAttribute('aria-pressed', String(expanded));
  requestAnimationFrame(() => { fitTerminal(); WBPanes.current()?.focus(); });
}

function toast(message, error = false) {
  $('toast').textContent = message;
  $('toast').classList.toggle('error', error);
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}

async function api(path, { method = 'GET', body, quiet = false } = {}) {
  const requestUser = user;
  const response = await fetch(path, {
    method, credentials: 'same-origin',
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && user && user === requestUser) showAuth();
    const error = new Error(data.error || '请求失败');
    error.status = response.status;
    if (!quiet) toast(error.message, true);
    throw error;
  }
  return data;
}

function drawTerrain() {
  const terrain = $('terrain');
  if (terrain.childElementCount > 1) return;
  // A single static illustration. No animation or resize work while connected.
  const lines = document.createDocumentFragment();
  for (let i = 0; i < 66; i++) {
    const path = document.createElementNS(terrain.namespaceURI, 'path');
    const t = i / 65;
    const y = 230 + 320 * t;
    path.setAttribute('d', `M-10 ${y} C180 ${y-210*t-90} 320 ${480-420*t} 515 ${200+125*t} S750 ${45+690*t} 920 ${115+260*t}`);
    path.setAttribute('opacity', (.14 + .65 * Math.sin((1-t) * 2)).toFixed(2));
    lines.append(path);
  }
  terrain.append(lines);
}

function revealPassword(show) {
  $('password').type = show ? 'text' : 'password';
  const toggle = $('show-password');
  toggle.setAttribute('aria-pressed', String(show));
  toggle.title = show ? '隐藏密码' : '显示密码';
  toggle.setAttribute('aria-label', toggle.title);
}
function passwordIssue(password, confirmation) {
  if (password.length < 12 || password.length > 128) return '密码长度应为 12–128 位。';
  if (password !== confirmation) return '两次输入的密码不一致，请重新确认。';
  return '';
}
const rememberName = $('remember-username');
const rememberPassword = $('remember-password');
const loginPreferences = 'tmux-login-preferences';
let device = null;
let restoredAccount = '';
let trustedSession = false;

function savedUsername() {
  try {
    const name = JSON.parse(localStorage.getItem(loginPreferences))?.username;
    if (typeof name === 'string' && name.length <= 32) return name;
  } catch {}
  return '';
}
function saveUsername(username) {
  try {
    if (username) localStorage.setItem(loginPreferences, JSON.stringify({username}));
    else localStorage.removeItem(loginPreferences);
  } catch {} // The device cookie works even if local storage is blocked.
}
function matchesDevice() {
  return !!device && $('username').value.trim().toLowerCase() === device.username;
}
function useDevice() {
  return rememberPassword.checked && matchesDevice();
}
function updateLoginOptions() {
  const trusted = useDevice();
  const input = $('password');
  if (trusted) {
    input.value = '';
    revealPassword(false);
  }
  input.readOnly = trusted;
  input.required = !trusted;
  input.placeholder = trusted ? '此设备已受信任，点击登录即可' : '输入密码';
  $('show-password').hidden = trusted;
  $('remember-info').hidden = !rememberPassword.checked;
  $('remember-info').textContent = trusted
    ? '有效至 ' + accountDate(device.expires) + '。取消勾选可忘记此设备。'
    : '信任此浏览器 30 天，下次点击登录即可。请仅在个人设备上勾选。';
}
function restoreLoginOptions(name) {
  const saved = savedUsername();
  const username = name || device?.username || saved;
  restoredAccount = username;
  $('username').value = username;
  rememberPassword.checked = matchesDevice();
  rememberName.checked = rememberPassword.checked || (!!username && username === saved);
  updateLoginOptions();
}
function lockLogin(busy) {
  for (const input of $('auth-form').elements) input.disabled = busy;
}
async function changeLoginOptions(event) {
  if (event.target === rememberPassword && rememberPassword.checked) rememberName.checked = true;
  if (!rememberName.checked) rememberPassword.checked = false;
  if (matchesDevice() && !rememberPassword.checked) {
    lockLogin(true);
    $('auth-error').textContent = '';
    try {
      await api('/api/device', { method:'DELETE', body:{}, quiet:true });
      device = null;
    } catch {
      rememberName.checked = rememberPassword.checked = true;
      $('auth-error').textContent = '未能忘记此设备，请检查网络后重试。';
    } finally { lockLogin(false); }
  }
  if (!rememberName.checked) saveUsername('');
  updateLoginOptions();
}
rememberName.addEventListener('change', changeLoginOptions);
rememberPassword.addEventListener('change', changeLoginOptions);
$('username').addEventListener('input', () => {
  if (restoredAccount && $('username').value.trim() !== restoredAccount) {
    restoredAccount = '';
    rememberPassword.checked = false;
    $('password').value = '';
    revealPassword(false);
  }
  if (matchesDevice()) {
    rememberPassword.checked = rememberName.checked = true;
    restoredAccount = device.username;
  }
  updateLoginOptions();
});

function switchAuth(register, name = '', message = '') {
  $('auth-form').hidden = register;
  $('register-form').hidden = !register;
  $('auth-form').reset();
  $('register-form').reset();
  document.querySelector('.login-help').open = false;
  revealPassword(false);
  $('auth-result').hidden = !message;
  $('auth-result').textContent = message;
  $('register-error').textContent = '';
  $('auth-error').textContent = '';
  const field = register ? $('register-username') : $('username');
  if (register) field.value = name;
  else restoreLoginOptions(name);
  if (!matchMedia('(pointer: coarse)').matches) {
    if (!register && field.value) $(useDevice() ? 'auth-submit' : 'password').focus();
    else field.focus();
  }
}
$('auth-switch').addEventListener('click', () => switchAuth(true, $('username').value.trim()));
$('back-to-login').addEventListener('click', () => switchAuth(false, $('register-username').value.trim()));
$('register-form').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('register-submit').disabled) return;
  const username = $('register-username').value.trim().toLowerCase();
  const password = $('register-password').value;
  const issue = /^[a-z][a-z0-9_-]{2,23}$/.test(username)
    ? passwordIssue(password, $('confirm-password').value)
    : '请以字母开头，使用 3–24 位英文字母、数字、下划线或短横线。';
  $('register-error').textContent = issue;
  if (issue) return;
  $('register-submit').disabled = $('back-to-login').disabled = true;
  try {
    const body = { username, password, note: $('register-note').value.trim() };
    const result = await api('/api/register', { method: 'POST', quiet: true, body });
    switchAuth(false, username, result.message || '申请已提交，请等待管理员审核。');
  } catch (error) {
    $('register-error').textContent = error.message;
  } finally { $('register-submit').disabled = $('back-to-login').disabled = false; }
});
$('show-password').addEventListener('click', () => revealPassword($('password').type === 'password'));
$('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('auth-submit').disabled) return;
  lockLogin(true);
  $('auth-result').hidden = true;
  $('auth-error').textContent = '';
  const username = $('username').value.trim();
  const viaDevice = useDevice();
  const body = viaDevice ? {username, useDevice:true}
    : {username, password:$('password').value, remember:rememberName.checked && rememberPassword.checked};
  try {
    const data = await api('/api/login', { method: 'POST', quiet: true, body });
    saveUsername(rememberName.checked ? data.user.username : '');
    $('auth-form').reset();
    revealPassword(false);
    await showWorkspace(data);
  } catch (error) {
    if (user) await showAuth();
    else if (viaDevice && error.status === 401) {
      device = null;
      rememberPassword.checked = false;
      updateLoginOptions();
    }
    $('auth-error').textContent = error.message;
  } finally { lockLogin(false); }
});

async function showAuth() {
  const context = ++workspaceGeneration;
  currentTarget = null;
  targets = [];
  polling = null;
  createTarget = null;
  deleteTarget = null;
  $('session-list').replaceChildren();
  $('target-select').replaceChildren();
  $('session-count').textContent = '0';
  $('target-label').textContent = '会话终端';
  $('target-label').removeAttribute('title');
  $('current-name').removeAttribute('title');
  $('current-name').textContent = '工作空间';
  for (const id of ['account-name', 'account-role', 'avatar', 'current-meta', 'current-path', 'list-message', 'create-target', 'delete-name']) {
    $(id).textContent = '';
  }
  $('search').value = '';
  $('create-form').reset();
  WBPanes.reset();
  expandTerminal(false);
  disconnect();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  clearUserManager();
  $('password-form').reset();
  if (terminal) { terminal.dispose(); terminal = null; }
  fitAddon = null;
  user = null;
  WB.stop();
  WorkbenchTheme.activate(null);
  csrf = '';
  selected = null;
  sessions = [];
  $('workspace').hidden = true;
  trustedSession = false;
  closePopups();
  syncSidebar(false);
  drawTerrain();
  document.title = 'tmux · 工作台';
  const result = await api('/api/device', { quiet:true }).catch(() => null);
  if (context !== workspaceGeneration) return;
  device = result?.device || null;
  $('auth-screen').hidden = false;
  switchAuth(false);
}
async function showWorkspace(data) {
  const view = new URLSearchParams(location.search).get('view');
  if (view === 'aris' || view === 'superaris') {
    location.replace('/' + view);
    return;
  }
  const context = ++workspaceGeneration;
  user = data.user;
  WorkbenchTheme.activate(user.id, () => {
    if (terminal) terminal.options.theme = WorkbenchTheme.terminal();
    WBPanes.style();
  });
  trustedSession = !!data.trusted;
  csrf = data.csrf;
  WB.start(data.user);
  terminalFontSize = loadFontSize();
  updateFontControls();
  $('toast').hidden = true;
  $('auth-screen').hidden = true;
  $('workspace').hidden = false;
  $('account-name').textContent = user.username;
  $('account-role').textContent = user.role === 'admin' ? '管理员' : '普通用户';
  $('avatar').textContent = user.username.slice(0, 2);
  $('users-button').hidden = user.role !== 'admin';
  if (user.role === 'admin') refreshUsers();
  $('new-password').maxLength = user.role === 'admin' ? 512 : 128;
  syncSidebar(false);
  $('new-session').disabled = true;
  $('empty-create').disabled = true;
  $('target-select').disabled = true;
  const result = await api('/api/targets');
  if (!user || context !== workspaceGeneration) return;
  targets = result.targets;
  $('target-select').replaceChildren(...targets.map(target => {
    const option = document.createElement('option');
    option.value = target.id; option.textContent = target.label;
    return option;
  }));
  $('target-select').disabled = !targets.length;
  $('target-select').parentElement.hidden = targets.length < 2;
  let saved;
  try { saved = localStorage.getItem(`tmux-target-${user.id}`); } catch {}
  if (targets.length) await switchTarget(targets.find(t => t.id === saved)?.id ?? targets[0].id);
  else {
    $('empty-state').hidden = false;
    $('terminal-panel').hidden = true;
    $('empty-title').textContent = '暂无可访问的机器或账号';
    $('empty-description').textContent = '请联系管理员分配系统账号。';
  }

}
function savedSelection() { try { return localStorage.getItem(`tmux-selection-${user.id}-${currentTarget.id}`); } catch { return null; } }
function saveSelection(id) { try { localStorage.setItem(`tmux-selection-${user.id}-${currentTarget.id}`, id); } catch {} }
function targetPath(path, id = currentTarget.id) { return path + '?target=' + encodeURIComponent(id); }
async function switchTarget(id) {
  const target = targets.find(t => t.id === id);
  if (!target) return;
  workspaceGeneration++;
  currentTarget = target;
  polling = null;
  try { localStorage.setItem(`tmux-target-${user.id}`, id); } catch {}
  WBPanes.reset();
  expandTerminal(false);
  disconnect();
  if (terminal) { terminal.dispose(); terminal = null; }
  selected = null; sessions = [];
  createTarget = null; deleteTarget = null;
  for (const name of ['create-dialog', 'delete-dialog']) if ($(name).open) $(name).close();
  $('target-select').value = id;
  $('target-label').textContent = target.label;
  $('target-label').title = target.label;
  $('session-actions').hidden = true;
  $('terminal-size').textContent = '';
  $('search').value = '';
  $('session-count').textContent = '0';
  $('list-message').textContent = '';
  renderSessions();
  $('terminal-panel').hidden = true;
  $('empty-state').hidden = false;
  $('empty-title').textContent = '正在读取会话';
  $('empty-description').textContent = target.label;
  $('new-session').disabled = false;
  $('empty-create').disabled = false;
  await refreshSessions(true);
}
$('target-select').addEventListener('change', () => switchTarget($('target-select').value));

async function refreshSessions(initial = false) {
  if (!user || !currentTarget) return;
  if (polling === workspaceGeneration) {
    pendingRefresh = true;
    return;
  }
  pendingRefresh = false;
  const context = workspaceGeneration;
  const target = currentTarget;
  polling = context;
  try {
    const data = await api(targetPath('/api/sessions', target.id), { quiet: true });
    if (!user || context !== workspaceGeneration) return;
    const changed = JSON.stringify(sessions) !== JSON.stringify(data.sessions);
    sessions = data.sessions;
    $('session-count').textContent = sessions.length;
    if (changed || initial || $('list-message').dataset.error) renderSessions();
    if (selected && !sessions.some(s => s.id === selected.id && s.key === selected.key)) {
      expandTerminal(false);
      disconnect(); selected = null;
      if (terminal) { terminal.dispose(); terminal = null; }
    }
    if (!selected && sessions.length) {
      selectSession(sessions.find(s => s.id === savedSelection()) ?? sessions[0]);
    } else if (selected) {
      selected = sessions.find(s => s.key === selected.key);
      if (changed) updateHeading();
    }
    $('empty-state').hidden = !!selected;
    $('terminal-panel').hidden = !selected;
    if (!sessions.length) {
      $('current-name').textContent = '工作空间';
      $('session-actions').hidden = true;
      $('terminal-size').textContent = '';
      document.title = 'tmux · 工作台';
      closePopups();
      $('empty-title').textContent = '还没有会话';
      $('empty-description').textContent = '创建第一个终端会话，断开后也能随时回来。';
    }
    if (changed) WBPanes.sync();
    if (initial) fitTerminal();
  } catch (error) {
    if (user && context === workspaceGeneration) {
      $('list-message').dataset.error = 'true';
      $('list-message').textContent = '列表暂时不可用，点击刷新重试';
      if (!selected) { $('empty-title').textContent = '无法读取会话'; $('empty-description').textContent = `${target.label}：${error.message}`; }
    }
  }
  finally {
    if (polling === context) {
      polling = null;
      if (pendingRefresh) refreshSessions();
    }
  }
}
function renderSessions() {
  const query = $('search').value.trim().toLocaleLowerCase();
  const list = $('session-list');
  const visible = sessions.filter(s => s.name.toLocaleLowerCase().includes(query));
  const buttons = new Map([...list.children].map(button => [button.dataset.key, button]));
  const keys = new Set(visible.map(s => s.key));
  for (const [key, button] of buttons) if (!keys.has(key)) button.remove();
  visible.forEach((session, index) => {
    let button = buttons.get(session.key);
    if (!button) {
      button = $('session-template').content.firstElementChild.cloneNode(true);
      button.dataset.key = session.key;
      button.addEventListener('click', () => {
        const item = sessions.find(s => s.key === button.dataset.key);
        if (!item) return;
        syncSidebar(false);
        if (WBPanes.focusIfOpen(item.key)) return;
        selectSession(item);
        terminal?.focus();
      });
    }
    const active = selected?.key === session.key;
    button.classList.toggle('selected', active);
    const connected = active && socket?.readyState === WebSocket.OPEN;
    button.classList.toggle('attached', connected || !!session.attached);
    button.setAttribute('aria-current', String(active));
    button.setAttribute('aria-label', '连接会话 ' + session.name);
    button.title = session.name;
    button.querySelector('strong').textContent = session.name;
    const state = connected ? '已连接' : session.attached ? session.attached + ' 个连接' : '后台运行';
    button.querySelector('small').textContent = `${session.windows} 个窗口 · ${state}`;
    if (list.children[index] !== button) list.insertBefore(button, list.children[index] || null);
  });
  delete $('list-message').dataset.error;
  $('list-message').textContent = visible.length ? '' : query ? '没有匹配的会话' : '暂无会话';
}
$('search').addEventListener('input', renderSessions);
$('search').addEventListener('keydown', event => {
  if (!event.isComposing && event.key === 'Enter') $('session-list').firstElementChild?.click();
});

function updateHeading() {
  $('current-name').textContent = selected.name;
  $('current-name').title = selected.name;
  $('current-path').textContent = selected.cwd || '暂时无法读取';
  $('current-meta').textContent = `${selected.windows} 个窗口 · ${new Date(selected.created * 1000).toLocaleDateString('zh-CN')} 创建`;
  document.title = selected.name + ' · tmux 工作台';
}
window.WorkbenchKeys.install(() => user && selected ? WBPanes.current() : null, toast);
function openDocument(path = '', session = WBPanes.active()?.session || selected?.id) {
  if (!selected || !user) return;
  closePopups();
  WorkbenchDocuments.open(body => api('/api/documents', {method:'POST', quiet:true, body:{...body, session}}),
    path, {session, csrf});
}
$('documents-button').onclick = () => openDocument();
function selectSession(session) {
  if (selected?.key === session.key && socket && [WebSocket.CONNECTING, WebSocket.OPEN].includes(socket.readyState)) return;
  disconnect();
  if (terminal) { terminal.dispose(); terminal = null; }
  selected = session;
  WBPanes.sync();
  $('session-actions').hidden = false;
  saveSelection(session.id);
  $('empty-state').hidden = true;
  $('terminal-panel').hidden = false;
  updateHeading();
  renderSessions();
  terminal = new Terminal({
    cursorBlink: true, fontSize: terminalFontSize, lineHeight: 1.14,
    fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
    scrollback: 100000, allowProposedApi: false, macOptionClickForcesSelection: true,
    minimumContrastRatio: 4.5,
    theme: WorkbenchTheme.terminal()
  });
  fitAddon = new FitAddon.FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open($('terminal'));
  WB.watch(terminal, session.id, session.name);
  window.WorkbenchScroll.attach(terminal);
  DocumentLinks.attach(terminal,path => openDocument(path,session.id));
  terminal.onData(data => send({ type: 'input', data }));
  terminal.onBinary(data => send({ type: 'input', data }));
  terminal.onResize(({ cols, rows }) => { $('terminal-size').textContent = `${cols} × ${rows}`; send({ type: 'resize', cols, rows }); });
  window.WorkbenchKeys.attach(terminal);
  fitTerminal();
  connect();
}
function setStatus(text, connected = false) {
  if (selected) {
    const item = $('session-list').querySelector('.selected');
    if (item && item.dataset.key === selected.key) {
      item.classList.toggle('attached', connected);
      item.querySelector('small').textContent = `${selected.windows} 个窗口 · ${text}`;
    }
  }
  $('connection-status').textContent = text;
  $('connection-status').classList.toggle('connected', connected);
  const active = connected || text === '连接中' || text === '重连中';
  $('connect-label').textContent = active ? '断开' : '重连';
  $('connect-button').title = active ? '断开连接，保留后台任务' : '重新连接终端';
  $('connect-button').setAttribute('aria-label', text + '，' + $('connect-button').title);
}
function send(data) { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data)); }
function fitTerminal() {
  if (!terminal || $('terminal-panel').hidden) return;
  try {
    const size = fitAddon.proposeDimensions();
    if (size) terminal.resize(Math.max(2, Math.min(500, size.cols)), Math.max(2, Math.min(250, size.rows)));
  } catch {}
}
function disconnect() {
  generation++;
  clearTimeout(reconnectTimer);
  if (socket) { socket.close(); socket = null; }
  setStatus('已断开');
}
function connect(attempt = 0) {
  if (!user || !selected || !terminal) return;
  clearTimeout(reconnectTimer);
  const current = ++generation;
  const term = terminal;
  setStatus(attempt ? '重连中' : '连接中');
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/terminal?target=${encodeURIComponent(currentTarget.id)}&id=${encodeURIComponent(selected.id)}&csrf=${csrf}`);
  socket = ws;
  ws.addEventListener('open', () => {
    if (current !== generation) return ws.close();
    term.reset();
    setStatus('已连接', true);
    fitTerminal();
    send({ type: 'resize', cols: term.cols, rows: term.rows });
    if (!WBPanes.active() && !document.querySelector('dialog[open]') && !document.activeElement.closest('.popup, .sidebar input')) term.focus();
    // Refresh other viewers' counts once tmux has attached to the new pane.
    setTimeout(() => { if (current === generation) refreshSessions(); }, 250);
  });
  ws.addEventListener('message', event => {
    if (current !== generation) return;
    const data = JSON.parse(event.data);
    if (data.type === 'output') term.write(data.data);
  });
  ws.addEventListener('close', async event => {
    if (current !== generation) return;
    socket = null;
    setStatus('已断开');
    if (event.code === 4001) { showAuth(); toast('登录已过期，请重新登录'); return; }
    if ([1000, 1008, 4000].includes(event.code)) { refreshSessions(); return; }
    try { await api('/api/me', { quiet: true }); } catch { return; }
    if (current !== generation || !user) return;
    if (attempt < 4) reconnectTimer = setTimeout(() => connect(attempt + 1), Math.min(1000 * 2 ** attempt, 8000));
    else toast('终端连接失败，请检查网络或重新点击连接', true);
  });
}
$('connect-button').addEventListener('click', () => { if (socket || $('connect-label').textContent === '断开') disconnect(); else connect(); });
let resizeFrame = 0;
new ResizeObserver(() => {
  if (!resizeFrame) resizeFrame = requestAnimationFrame(() => { resizeFrame = 0; fitTerminal(); });
}).observe($('terminal'));
$('font-smaller').addEventListener('click', () => setFontSize(terminalFontSize - 1));
$('font-larger').addEventListener('click', () => setFontSize(terminalFontSize + 1));
$('font-size').addEventListener('click', () => setFontSize(defaultFontSize()));
$('expand-terminal').addEventListener('click', () => expandTerminal(!document.body.classList.contains('terminal-expanded')));
const compact = matchMedia('(max-width: 860px)');
function syncSidebar(drawer) {
  const mobile = compact.matches;
  $('workspace').classList.toggle('drawer', mobile && drawer);
  $('work-main').inert = mobile && drawer;
  $('toggle-sidebar').setAttribute('aria-expanded', String(mobile ? drawer : !$('workspace').classList.contains('collapsed')));
}
compact.addEventListener('change', () => syncSidebar(false));
$('toggle-sidebar').addEventListener('click', () => {
  if (!compact.matches) $('workspace').classList.toggle('collapsed');
  syncSidebar(true);
  if (compact.matches) $('close-sidebar').focus();
});
for (const id of ['scrim', 'close-sidebar']) $(id).addEventListener('click', () => {
  syncSidebar(false);
  $('toggle-sidebar').focus();
});
const panels = [['settings-button', 'settings'], ['more-button', 'session-menu']];
function closePopups(restoreFocus = false) {
  for (const [button, panel] of panels) {
    if (restoreFocus && !$(panel).hidden) $(button).focus();
    $(panel).hidden = true;
    $(button).setAttribute('aria-expanded', 'false');
  }
}
for (const [button, panel] of panels) $(button).addEventListener('click', () => {
  const open = $(panel).hidden;
  closePopups();
  $(button).setAttribute('aria-expanded', String(open));
  $(panel).hidden = !open;
  if (open) $(panel).querySelector('button:enabled')?.focus();
});
document.addEventListener('click', event => {
  if (!event.target.closest('.popup, #settings-button, #more-button')) closePopups();
});
function showSpeed() {
  for (const button of $('wheel-speeds').children) {
    button.setAttribute('aria-pressed', String(button.dataset.speed === WorkbenchScroll.speed));
  }
}
showSpeed();
$('wheel-speeds').addEventListener('click', event => {
  WorkbenchScroll.setSpeed(event.target.dataset.speed);
  showSpeed();
});
window.addEventListener('keydown', event => {
  if (!user || document.querySelector('dialog[open]') || event.isComposing) return;
  if (event.key === 'Escape') {
    if (panels.some(([, panel]) => !$(panel).hidden)) closePopups(true);
    else if ($('workspace').classList.contains('drawer')) $('close-sidebar').click();
    else if (document.body.classList.contains('terminal-expanded')) expandTerminal(false);
    else return;
  } else if (!document.body.classList.contains('terminal-expanded') && (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k' &&
             !event.target.closest('.xterm')) {
    $('workspace').classList.remove('collapsed');
    syncSidebar(true);
    $('search').focus();
    $('search').select();
  } else return;
  event.preventDefault();
  event.stopPropagation();
}, true);
$('refresh-button').addEventListener('click', async () => {
  $('refresh-button').disabled = true;
  try { await refreshSessions(); } finally { $('refresh-button').disabled = false; }
});

function openCreate() {
  if (!currentTarget) return;
  createTarget = { ...currentTarget, context: workspaceGeneration };
  $('create-form').reset();
  $('create-target').textContent = `在 ${createTarget.label} 创建并连接新终端。`;
  $('create-dialog').showModal();
  $('session-name').focus();
}
$('new-session').addEventListener('click', openCreate);
$('empty-create').addEventListener('click', openCreate);
for (const button of document.querySelectorAll('.close-dialog')) button.addEventListener('click', () => button.closest('dialog').close());

function onForm(id, action) {
  $(id).addEventListener('submit', async event => {
    event.preventDefault();
    const button = $(id).querySelector('[type=submit]');
    button.disabled = true;
    const form = $(id);
    let message = form.querySelector('.form-error');
    if (!message) {
      message = document.createElement('p');
      message.className = 'form-error';
      message.setAttribute('role', 'alert');
      form.querySelector('.dialog-actions').before(message);
      form.closest('dialog').addEventListener('close', () => { message.textContent = ''; });
    }
    message.textContent = '';
    try { await action(); } catch (error) { message.textContent = error.message; }
    finally { button.disabled = false; }
  });
}
onForm('create-form', async () => {
  const target = createTarget;
  if (!target) return;
  const { session } = await api(targetPath('/api/sessions', target.id), { method: 'POST', body: { name: $('session-name').value.trim() } });
  if (target.context !== workspaceGeneration) return;
  $('create-dialog').close();
  $('search').value = '';
  syncSidebar(false);
  await refreshSessions();
  if (target.context !== workspaceGeneration) return;
  selectSession(session);
  $('session-list').querySelector('.selected')?.scrollIntoView({block:'nearest'});
});
$('delete-button').addEventListener('click', () => {
  if (!selected) return;
  deleteTarget = { ...selected, targetId: currentTarget.id, context: workspaceGeneration };
  $('delete-name').textContent = '「' + selected.name + '」';
  closePopups(true);
  $('delete-dialog').showModal();
});
onForm('delete-form', async () => {
  if (!deleteTarget) return;
  const target = deleteTarget;
  await api(targetPath('/api/sessions/' + encodeURIComponent(target.id), target.targetId), { method: 'DELETE' });
  if (target.context !== workspaceGeneration) return;
  $('delete-dialog').close();
  deleteTarget = null;
  toast('会话已删除');
  await refreshSessions();
});
$('password-button').addEventListener('click', () => { $('password-form').reset(); $('password-dialog').showModal(); });
onForm('password-form', async () => {
  await api('/api/password', { method: 'POST', body: { current: $('old-password').value, password: $('new-password').value } });
  showAuth(); toast('密码已修改，请重新登录');
});
$('logout').addEventListener('click', async () => {
  const forget = await logoutChoice(trustedSession);
  if (forget === null) return;
  try { await api('/api/logout', { method: 'POST', body:{forget} }); showAuth(); } catch {}
});

// All account data is discarded on logout. Ignore replies that outlive the admin session.
let accounts = [];
let usersRequest = 0;
let accountTask = null;
const accountStates = { pending: '待审核', active: '已启用', disabled: '已禁用', rejected: '已拒绝' };
const accountActions = {
  approve: { name: '批准', status: 'active', detail: '该用户将获得独立工作目录，可共享本机全部 CPU、内存和 GPU。请先核实申请人身份。' },
  reject: { name: '拒绝', status: 'rejected', detail: '该用户将无法登录。管理员可以在已拒绝列表中查看这条申请。' },
  disable: { name: '禁用', status: 'disabled', detail: '该用户将退出所有设备，工作区停止，正在运行的任务也会终止。工作文件保留。' },
  enable: { name: '恢复', status: 'active', detail: '该用户可以再次登录并访问原有工作文件。' },
  logout: { name: '强制退出', detail: '该用户将退出所有设备并撤销设备信任，工作区中的后台任务会继续运行。' },
  password: { name: '重置密码', detail: '该用户将退出所有设备。请通过安全方式告知对方新密码，并提醒对方登录后修改。' },
  delete: { name: '删除账号', detail: '账号将被永久删除。已有工作文件将归档，不会分配给之后注册的同名账号。' }
};
function clearUserManager() {
  ++usersRequest;
  accounts = [];
  accountTask = null;
  $('users-button').hidden = $('pending-badge').hidden = true;
  $('pending-badge').textContent = $('users-message').textContent = '';
  $('users-filter').options[0].textContent = '全部账号';
  $('users-filter').options[1].textContent = '待审核';
  $('users-list').replaceChildren();
  $('user-action-form').reset();
  $('user-action-title').textContent = $('user-action-details').textContent = $('user-action-error').textContent = '';
  $('users-search').value = $('users-filter').value = '';
}
function accountDate(seconds) {
  return new Date(seconds * 1000).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
}
function renderUsers() {
  if (user?.role !== 'admin' || !$('users-dialog').open) return;
  const query = $('users-search').value.trim().toLowerCase();
  const status = $('users-filter').value;
  const list = $('users-list');
  const previous = list.scrollTop;
  const rows = document.createDocumentFragment();
  for (const account of accounts) {
    if ((status && account.status !== status) || !account.username.toLowerCase().includes(query)) continue;
    const row = $('user-template').content.firstElementChild.cloneNode(true);
    row.dataset.id = account.id;
    row.dataset.status = account.status;
    row.querySelector('strong').textContent = account.username;
    row.querySelector('.user-status').textContent = account.role === 'admin' ? '管理员' : accountStates[account.status];
    row.querySelector('.user-online').hidden = !account.online;
    const note = row.querySelector('.user-note');
    note.hidden = !account.note;
    note.textContent = account.note || '';
    const time = row.querySelector('.user-time');
    if (account.lastLogin) time.textContent = '最近登录 ' + accountDate(account.lastLogin);
    else if (account.created) time.textContent = '申请于 ' + accountDate(account.created);
    if (account.role === 'user') {
      const choices = {
        pending: ['approve', 'reject'],
        active: ['logout', 'password', 'disable'],
        disabled: ['enable', 'delete'],
        rejected: ['delete']
      };
      for (const key of choices[account.status] || []) {
        const button = document.createElement('button');
        button.dataset.action = key;
        button.textContent = accountActions[key].name;
        button.addEventListener('click', () => confirmAccountAction(account, key));
        row.querySelector('.user-actions').append(button);
      }
    }
    rows.append(row);
  }
  if (!rows.childElementCount) {
    const empty = document.createElement('p');
    empty.textContent = '没有匹配的账号';
    rows.append(empty);
  }
  list.replaceChildren(rows);
  list.scrollTop = previous;
}
async function refreshUsers(feedback = '') {
  if (user?.role !== 'admin') return;
  const request = ++usersRequest;
  const message = $('users-message');
  $('users-refresh').disabled = true;
  if (!accounts.length) message.textContent = '正在读取用户列表…';
  try {
    const { users } = await api('/api/users', { quiet: true });
    if (request !== usersRequest) return;
    const pending = users.filter(item => item.status === 'pending').length;
    $('pending-badge').hidden = !pending;
    $('pending-badge').textContent = pending;
    $('pending-badge').setAttribute('aria-label', pending + ' 个待审核申请');
    $('users-filter').options[0].textContent = '全部账号 · ' + users.length;
    $('users-filter').options[1].textContent = '待审核 · ' + pending;
    message.classList.remove('form-error');
    message.textContent = feedback;
    users.sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending') || b.created - a.created);
    if (JSON.stringify(users) !== JSON.stringify(accounts)) {
      accounts = users;
      renderUsers();
    }
  } catch (error) {
    if (request !== usersRequest) return;
    message.classList.add('form-error');
    message.textContent = '用户列表刷新失败，请重试。' + error.message;
  } finally { if (request === usersRequest) $('users-refresh').disabled = false; }
}
function confirmAccountAction(account, key) {
  if (user?.role !== 'admin' || account.role !== 'user') return;
  const action = accountActions[key];
  accountTask = { account, key, action };
  $('user-action-title').textContent = action.name + ' · ' + account.username;
  $('user-action-details').textContent = action.detail;
  $('user-action-error').textContent = '';
  $('reset-fields').disabled = $('reset-fields').hidden = key !== 'password';
  const submit = $('user-action-submit');
  submit.textContent = '确认' + action.name;
  submit.className = ['reject', 'delete', 'disable'].includes(key) ? 'danger' : 'primary';
  $('user-action-dialog').showModal();
  if (key === 'password') $('reset-password').focus();
}
$('user-action-dialog').addEventListener('close', () => {
  accountTask = null;
  $('user-action-form').reset();
});
$('user-action-dialog').addEventListener('cancel', event => {
  if ($('user-action-submit').disabled) event.preventDefault();
});
$('user-action-form').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = $('user-action-submit');
  if (!accountTask || user?.role !== 'admin' || submit.disabled) return;
  const task = accountTask;
  const { account, key, action } = task;
  const errorBox = $('user-action-error');
  const base = '/api/users/' + encodeURIComponent(account.id);
  let url = base;
  const options = { quiet: true };
  if (action.status) {
    options.method = 'PATCH';
    options.body = { status: action.status };
  } else if (key === 'delete') options.method = 'DELETE';
  else {
    url += '/' + key;
    options.method = 'POST';
    if (key === 'password') {
      const password = $('reset-password').value;
      const issue = passwordIssue(password, $('reset-confirm').value);
      if (issue) { errorBox.textContent = issue; return; }
      options.body = { password };
    }
  }
  errorBox.textContent = '';
  submit.disabled = $('user-action-cancel').disabled = true;
  submit.textContent = '正在处理…';
  try {
    await api(url, options);
    if (task !== accountTask) return;
    $('user-action-dialog').close();
    await refreshUsers(account.username + ' · ' + action.name + '成功');
  } catch (error) {
    if (task === accountTask) errorBox.textContent = error.message;
  } finally {
    submit.disabled = $('user-action-cancel').disabled = false;
    if (task === accountTask) submit.textContent = '确认' + action.name;
  }
});
$('users-button').addEventListener('click', () => {
  if (user?.role !== 'admin') return;
  $('users-search').value = $('users-filter').value = '';
  $('users-message').textContent = '';
  $('users-dialog').showModal();
  renderUsers();
  $('users-list').scrollTop = 0;
  refreshUsers();
});
$('users-search').addEventListener('input', renderUsers);
$('users-filter').addEventListener('change', renderUsers);
$('users-refresh').addEventListener('click', () => refreshUsers());
function pollUsers() {
  if (!document.hidden && !accountTask && !$('users-refresh').disabled) refreshUsers();
}
setInterval(pollUsers, 20000);
document.addEventListener('visibilitychange', pollUsers);

setInterval(() => { if (user && !document.hidden) refreshSessions(); }, 3000);

document.addEventListener('visibilitychange', () => { if (user && !document.hidden) refreshSessions(); });
api('/api/me', { quiet: true }).then(showWorkspace).catch(() => showAuth());
