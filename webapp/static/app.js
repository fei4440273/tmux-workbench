/* global Terminal, FitAddon */
const $ = id => document.getElementById(id);
let user = null;
let csrf = '';
let registering = false;
let sessions = [];
let selected = null;
let terminal = null;
let fitAddon = null;
let socket = null;
let generation = 0;
let reconnectTimer;
let toastTimer;
let polling = null;
let targets = [];
let currentTarget = null;
let workspaceGeneration = 0;
let createTarget = null;
let deleteTarget = null;
let terminalFontSize = 12;

function defaultFontSize() { return innerWidth < 720 ? 11 : 12; }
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
  requestAnimationFrame(() => { fitTerminal(); terminal?.focus(); });
}
function expandTerminal(expanded) {
  document.body.classList.toggle('terminal-expanded', expanded);
  $('expand-terminal').textContent = expanded ? '还原' : '放大';
  $('expand-terminal').setAttribute('aria-label', expanded ? '还原终端' : '放大终端');
  $('expand-terminal').setAttribute('aria-pressed', String(expanded));
  requestAnimationFrame(() => { fitTerminal(); terminal?.focus(); });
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
    if (!quiet) toast(error.message, true);
    throw error;
  }
  return data;
}

function authMode(value) {
  registering = value;
  $('auth-title').textContent = value ? '创建账号' : '欢迎回来';
  $('auth-subtitle').textContent = value ? '提交申请，待管理员批准后即可登录。' : '登录，继续你的工作。';
  $('auth-submit').textContent = value ? '提交注册' : '登录';
  $('auth-switch').textContent = value ? '已有账号' : '注册账号';
  $('auth-switch-label').textContent = value ? '已经有账号？' : '还没有账号？';
  $('auth-foot').textContent = value ? '用户名 2–32 位' : '仅限已获授权的用户访问';
  $('confirm-field').hidden = !value;
  $('confirm-password').required = value;
  $('password').autocomplete = value ? 'new-password' : 'current-password';
  $('auth-error').textContent = '';
}
$('auth-switch').addEventListener('click', () => authMode(!registering));
$('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (registering && $('password').value !== $('confirm-password').value) {
    $('auth-error').textContent = '两次输入的密码不一致';
    return;
  }
  $('auth-submit').disabled = true;
  $('auth-error').textContent = '';
  try {
    const data = await api(registering ? '/api/register' : '/api/login', {
      method: 'POST', quiet: true, body: { username: $('username').value, password: $('password').value }
    });
    if (registering) { toast(data.message); $('password').value = ''; $('confirm-password').value = ''; }
    else { $('auth-form').reset(); await showWorkspace(data); }
  } catch (error) { $('auth-error').textContent = error.message; }
  finally { $('auth-submit').disabled = false; }
});

function showAuth() {
  workspaceGeneration++;
  currentTarget = null;
  targets = [];
  polling = null;
  createTarget = null;
  deleteTarget = null;
  $('session-list').replaceChildren();
  $('target-select').replaceChildren();
  $('session-count').textContent = '0';
  $('target-label').textContent = '会话终端';
  expandTerminal(false);
  disconnect();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  if (terminal) { terminal.dispose(); terminal = null; }
  user = null;
  csrf = '';
  selected = null;
  sessions = [];
  $('workspace').hidden = true;
  $('auth-screen').hidden = false;
  authMode(false);
}
async function showWorkspace(data) {
  const view = new URLSearchParams(location.search).get('view');
  if (view === 'aris' || view === 'superaris') {
    location.replace('/' + view);
    return;
  }
  const context = ++workspaceGeneration;
  user = data.user;
  csrf = data.csrf;
  terminalFontSize = loadFontSize();
  updateFontControls();
  $('toast').hidden = true;
  $('auth-screen').hidden = true;
  $('workspace').hidden = false;
  $('account-name').textContent = user.username;
  $('account-role').textContent = user.role === 'admin' ? '管理员' : '普通用户';
  $('avatar').textContent = user.username.slice(0, 2);
  $('users-button').hidden = user.role !== 'admin';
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
  let saved;
  try { saved = localStorage.getItem(`tmux-target-${user.id}`); } catch {}
  if (targets.length) await switchTarget(targets.find(t => t.id === saved)?.id ?? targets[0].id);
  else {
    $('empty-state').hidden = false;
    $('terminal-panel').hidden = true;
    $('empty-title').textContent = '暂无可访问的机器或账号';
    $('empty-description').textContent = '请联系管理员分配系统账号。';
  }
  if (user?.role === 'admin') refreshBadge();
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
  expandTerminal(false);
  disconnect();
  if (terminal) { terminal.dispose(); terminal = null; }
  selected = null; sessions = [];
  createTarget = null; deleteTarget = null;
  for (const name of ['create-dialog', 'delete-dialog']) if ($(name).open) $(name).close();
  $('target-select').value = id;
  $('target-label').textContent = target.label;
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
  if (!user || !currentTarget || polling === workspaceGeneration) return;
  const context = workspaceGeneration;
  const target = currentTarget;
  polling = context;
  try {
    const data = await api(targetPath('/api/sessions', target.id), { quiet: true });
    if (!user || context !== workspaceGeneration) return;
    sessions = data.sessions;
    $('session-count').textContent = sessions.length;
    $('list-message').textContent = '';
    renderSessions();
    if (selected && !sessions.some(s => s.id === selected.id && s.key === selected.key)) {
      expandTerminal(false);
      disconnect(); selected = null;
      if (terminal) { terminal.dispose(); terminal = null; }
    }
    if (!selected && sessions.length) {
      selectSession(sessions.find(s => s.id === savedSelection()) ?? sessions[0]);
    } else if (selected) {
      selected = sessions.find(s => s.key === selected.key);
      updateHeading();
    }
    $('empty-state').hidden = !!selected;
    $('terminal-panel').hidden = !selected;
    if (!sessions.length) {
      $('empty-title').textContent = '还没有 tmux 会话';
      $('empty-description').textContent = `在 ${target.label} 新建会话，开始你的工作。`;
    }
    if (initial) fitTerminal();
  } catch (error) {
    if (user && context === workspaceGeneration) {
      $('list-message').textContent = '列表暂时不可用：' + error.message;
      if (!selected) { $('empty-title').textContent = '无法读取会话'; $('empty-description').textContent = `${target.label}：${error.message}`; }
    }
  }
  finally { if (polling === context) polling = null; }
}
function renderSessions() {
  const query = $('search').value.toLocaleLowerCase();
  const visible = sessions.filter(s => s.name.toLocaleLowerCase().includes(query));
  const fragment = document.createDocumentFragment();
  for (const session of visible) {
    const button = document.createElement('button');
    button.className = 'session-item' + (selected?.key === session.key ? ' selected' : '');
    button.setAttribute('aria-label', '连接会话 ' + session.name);
    const symbol = document.createElement('span');
    symbol.className = 'session-symbol'; symbol.textContent = '›_';
    const copy = document.createElement('span'); copy.className = 'session-copy';
    const name = document.createElement('strong'); name.textContent = session.name; name.title = session.name;
    const details = document.createElement('small'); details.textContent = `${session.windows} 个窗口 · ${session.attached ? session.attached + ' 个连接' : '后台运行'}`;
    const dot = document.createElement('span'); dot.className = 'session-dot';
    copy.append(name, details); button.append(symbol, copy, dot);
    button.addEventListener('click', () => selectSession(session));
    fragment.append(button);
  }
  $('session-list').replaceChildren(fragment);
  if (sessions.length && !visible.length) $('list-message').textContent = '没有匹配的会话';
}
$('search').addEventListener('input', () => { $('list-message').textContent = ''; renderSessions(); });

function updateHeading() {
  $('current-name').textContent = selected.name;
  $('current-meta').textContent = `${selected.id} · ${selected.windows} 个窗口 · 创建于 ${new Date(selected.created * 1000).toLocaleString('zh-CN')}`;
  $('terminal-title').textContent = currentTarget.label + ' / ' + selected.name;
  document.title = selected.name + ' · tmux 工作台';
}
function selectSession(session) {
  if (selected?.key === session.key && socket && [WebSocket.CONNECTING, WebSocket.OPEN].includes(socket.readyState)) return;
  disconnect();
  if (terminal) { terminal.dispose(); terminal = null; }
  selected = session;
  saveSelection(session.id);
  $('empty-state').hidden = true;
  $('terminal-panel').hidden = false;
  updateHeading();
  renderSessions();
  terminal = new Terminal({
    cursorBlink: true, fontSize: terminalFontSize,
    fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
    scrollback: 100000, allowProposedApi: false, macOptionClickForcesSelection: true,
    theme: { background: '#12161e', foreground: '#d9e1ee', cursor: '#a8e9c0', selectionBackground: '#647b7877', black: '#343f50', green: '#a8e9c0', brightGreen: '#c3f4d3', blue: '#8caef0', brightBlue: '#a5c3ff', red: '#f58b95', yellow: '#e8ca8c' }
  });
  fitAddon = new FitAddon.FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open($('terminal'));
  terminal.onData(data => send({ type: 'input', data }));
  terminal.onBinary(data => send({ type: 'input', data }));
  terminal.onResize(({ cols, rows }) => { $('terminal-size').textContent = `${cols} × ${rows}`; send({ type: 'resize', cols, rows }); });
  terminal.attachCustomKeyEventHandler(event => {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return true;
    const key = event.key.toLowerCase();
    // Let the browser emit its native clipboard events.
    if (key === 'v' || (key === 'c' && terminal.hasSelection())) return false;
    return true;
  });
  fitTerminal();
  connect();
}
function setStatus(text, connected = false) {
  $('connection-status').textContent = text;
  $('connection-status').classList.toggle('connected', connected);
  $('connect-button').textContent = connected || text === '连接中' || text === '重连中' ? '断开' : '连接';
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
    term.focus();
  });
  ws.addEventListener('message', event => {
    if (current !== generation) return;
    const data = JSON.parse(event.data);
    if (data.type === 'output') term.write(data.data, () => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ack', count: data.data.length }));
    });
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
$('connect-button').addEventListener('click', () => { if (socket || reconnectTimer && $('connect-button').textContent === '断开') disconnect(); else connect(); });
new ResizeObserver(() => requestAnimationFrame(fitTerminal)).observe($('terminal'));
window.addEventListener('resize', fitTerminal);
$('font-smaller').addEventListener('click', () => setFontSize(terminalFontSize - 1));
$('font-larger').addEventListener('click', () => setFontSize(terminalFontSize + 1));
$('font-size').addEventListener('click', () => setFontSize(defaultFontSize()));
$('expand-terminal').addEventListener('click', () => expandTerminal(!document.body.classList.contains('terminal-expanded')));
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && document.body.classList.contains('terminal-expanded')) {
    event.preventDefault();
    event.stopPropagation();
    expandTerminal(false);
  }
}, true);
$('refresh-button').addEventListener('click', () => { refreshSessions(); if (user?.role === 'admin') refreshBadge(); });

function openCreate() {
  if (!currentTarget) return;
  createTarget = { ...currentTarget, context: workspaceGeneration };
  $('create-form').reset();
  $('create-target').textContent = `在 ${createTarget.label} 创建并连接新终端。`;
  $('create-dialog').showModal();
}
$('new-session').addEventListener('click', openCreate);
$('empty-create').addEventListener('click', openCreate);
for (const button of document.querySelectorAll('.close-dialog')) button.addEventListener('click', () => button.closest('dialog').close());

function onForm(id, action) {
  $(id).addEventListener('submit', async event => {
    event.preventDefault();
    const button = $(id).querySelector('[type=submit]');
    button.disabled = true;
    try { await action(); } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; }
  });
}
onForm('create-form', async () => {
  const target = createTarget;
  if (!target) return;
  const { session } = await api(targetPath('/api/sessions', target.id), { method: 'POST', body: { name: $('session-name').value.trim() } });
  if (target.context !== workspaceGeneration) return;
  $('create-dialog').close();
  await refreshSessions();
  if (target.context !== workspaceGeneration) return;
  selectSession(session);
});
$('delete-button').addEventListener('click', () => {
  if (!selected) return;
  deleteTarget = { ...selected, targetId: currentTarget.id, context: workspaceGeneration };
  $('delete-name').textContent = currentTarget.label + ' / ' + selected.name;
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
  try { await api('/api/logout', { method: 'POST' }); showAuth(); } catch {}
});

async function refreshBadge() {
  try {
    const { users } = await api('/api/users', { quiet: true });
    const count = users.filter(u => u.status === 'pending').length;
    $('pending-badge').textContent = count;
    $('pending-badge').hidden = !count;
    return users;
  } catch { return []; }
}
async function renderUsers() {
  const users = await refreshBadge();
  const fragment = document.createDocumentFragment();
  for (const account of users) {
    const row = document.createElement('div'); row.className = 'user-row';
    const name = document.createElement('div'); name.textContent = account.username;
    const role = document.createElement('small'); role.textContent = account.role === 'admin' ? '管理员' : '普通用户';
    name.append(role);
    const actions = document.createElement('div');
    const status = document.createElement('span'); status.className = 'user-status ' + account.status;
    status.textContent = { pending: '待审核', active: '已启用', disabled: '已停用' }[account.status];
    actions.append(status);
    if (account.role !== 'admin') {
      const button = document.createElement('button');
      const enable = account.status !== 'active';
      const verb = account.status === 'pending' ? '批准' : enable ? '启用' : '停用';
      button.className = enable ? 'primary' : 'secondary'; button.textContent = verb;
      button.setAttribute('aria-label', verb + ' ' + account.username);
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await api('/api/users/' + account.id, { method: 'PATCH', body: { status: enable ? 'active' : 'disabled' } });
          await renderUsers();
        } catch { button.disabled = false; }
      });
      actions.append(button);
    }
    row.append(name, actions); fragment.append(row);
  }
  $('users-list').replaceChildren(fragment);
}
$('users-button').addEventListener('click', async () => { await renderUsers(); if (user) $('users-dialog').showModal(); });
setInterval(() => { if (user && !document.hidden) refreshSessions(); }, 3000);
setInterval(() => { if (user?.role === 'admin' && !document.hidden) refreshBadge(); }, 15000);
document.addEventListener('visibilitychange', () => { if (user && !document.hidden) refreshSessions(); });
api('/api/me', { quiet: true }).then(showWorkspace).catch(() => showAuth());
