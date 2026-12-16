const $ = id => document.getElementById(id);
const roles = ['main', 'engineer', 'writer'];
const roleNames = { main: '主控', engineer: '实验', writer: '写作' };
const agentNames = { codex: 'Codex', claude: 'Claude Code', agy: 'Antigravity' };
const terminals = [...roles, 'superaris'];
const clients = new Map();
let csrf = '';
let enabled = false;
let running = false;
let busy = false;
let fileView = 0;
let fileRequest = 0;
let workspacePath = '';
let rolesSnapshot = '';
let checkingState = false;
let stateEpoch = 0;
let active = 'main';
let native = false;
let view = 'classic';
let recordsRequest = 0;
let recordsSnapshot = '';
let recordsProject = '.';

function notice(message = '') {
  $('notice').hidden = !message;
  $('notice').textContent = message;
}

function showLogin() {
  csrf = '';
  running = false;
  fileView++;
  fileRequest++;
  for (const role of terminals) disconnect(role);
  $('preview').close();
  $('confirm').close();
  for (const id of ['app', 'account', 'logout']) $(id).hidden = true;
  $('login').hidden = false;
}

async function api(path, method = 'GET') {
  const res = await fetch(path, { method, headers: method === 'GET' ? {} : { 'x-csrf-token': csrf } });
  if (res.status === 401) showLogin();
  if (!res.ok) throw new Error((await res.json()).error ?? '请求失败');
  return res.json();
}

function status(role, label, online = false) {
  $('conn-' + role).textContent = label;
  $('pane-' + role).dataset.online = String(online);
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
    client.ws.close();
    client.term.dispose();
    client.observer.disconnect();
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

function connect(role) {
  disconnect(role);
  const host = $('term-' + role);
  const term = new Terminal({
    fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', scrollback: 3000,
    // Some CLIs send their own dark RGB text even on a dark terminal.
    minimumContrastRatio: 11,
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
  term.attachCustomKeyEventHandler(event => {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return true;
    const key = event.key.toLowerCase();
    // Let the browser emit its native clipboard events.
    if (key === 'v' || (key === 'c' && term.hasSelection())) return false;
    return true;
  });
  const url = new URL('/aris-terminal', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({ role, csrf });
  const ws = new WebSocket(url);
  const send = message => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); };
  const resize = () => {
    if (!host.clientWidth || !host.clientHeight) return;
    fit.fit();
    send({ type: 'resize', cols: Math.min(500, term.cols), rows: Math.min(250, term.rows) });
  };
  const observer = new ResizeObserver(resize);
  const client = { ws, term, observer, resize };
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
    if (message.type === 'output') term.write(message.data, () => send({ type: 'ack', count: message.data.length }));
  });
  ws.addEventListener('close', event => {
    if (clients.get(role) !== client) return;
    client.clipboard = '';
    resetTerminalClipboard(role);
    status(role, '已断开');
    if (event.code === 4001) showLogin();
    else if (running) void refreshState();
  });
  term.onData(data => {
    for (let i = 0; i < data.length; i += 16000) send({ type: 'input', data: data.slice(i, i + 16000) });
  });
}

function select(role, focus = false) {
  active = role;
  for (const button of $('roles').querySelectorAll('button')) {
    const selected = button.dataset.role === role;
    button.setAttribute('aria-pressed', String(selected));
    $('pane-' + button.dataset.role).dataset.active = String(selected);
  }
  if (!running) return;
  let client = clients.get(role);
  if (!client || client.ws.readyState === WebSocket.CLOSED) {
    connect(role);
    client = clients.get(role);
  }
  client.resize();
  if (focus) client.term.focus();
}

function renderState() {
  $('state').textContent = busy ? '处理中…' : !enabled ? '未启用' : running ? '运行中' : '未启动';
  $('state').dataset.running = String(running);
  $('action').disabled = !enabled || busy;
  $('action').textContent = running ? '停止工作台' : '启动工作台';
  $('action').classList.toggle('quiet', running);
  $('refresh').disabled = !running || busy;
  $('native-connect').disabled = !running || !native;
}

function showFiles(paths, empty = '暂无文件') {
  if (!paths.length) {
    const label = document.createElement('p');
    label.textContent = empty;
    $('files').replaceChildren(label);
    return;
  }
  $('files').replaceChildren(...paths.map(path => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = path;
    button.title = path;
    button.addEventListener('click', () => void preview(path));
    return button;
  }));
}

async function refreshFiles() {
  if (!running) return;
  const request = ++fileRequest;
  try {
    const { files } = await api('/api/aris/files');
    if (request === fileRequest && running && csrf) showFiles(files);
  } catch (error) { if (request === fileRequest && csrf) notice(error.message); }
}

async function preview(path) {
  const version = ++fileView;
  $('preview-title').textContent = path;
  $('preview-text').textContent = '读取中…';
  $('preview-location').hidden = true;
  $('preview-path').value = '';
  $('preview-copy-status').textContent = '';
  if (!$('preview').open) $('preview').showModal();
  try {
    const data = await api('/api/aris/file?' + new URLSearchParams({ path }));
    if (version !== fileView) return;
    $('preview-text').textContent = data.text + (data.truncated ? '\n\n[预览已截断]' : '');
    if (typeof data.absolutePath === 'string' && data.absolutePath.startsWith('/')) {
      $('preview-path').value = data.absolutePath;
      $('preview-location').hidden = false;
    }
  } catch (error) {
    if (version === fileView) $('preview-text').textContent = error.message;
  }
}

async function copySelectedValue(input, stillCurrent) {
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(input.value);
      copied = true;
    }
  } catch {}
  if (!stillCurrent()) return;
  if (!copied) {
    input.focus();
    input.select();
    try { copied = document.execCommand('copy'); }
    catch {}
  }
  return copied;
}

async function copyPreviewPath() {
  const input = $('preview-path');
  if ($('preview-location').hidden || !input.value) return;
  const version = fileView;
  const copied = await copySelectedValue(input, () => version === fileView && $('preview').open);
  if (copied !== undefined) $('preview-copy-status').textContent = copied ? '已复制' : '无法自动复制，请手动复制';
}

function updateView(next) {
  view = next;
  for (const button of $('views').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.view === view));
  $('views').hidden = !native;
  $('roles').hidden = view !== 'classic';
  $('native-roles').hidden = !native || view === 'classic';
  $('panes').hidden = view !== 'classic';
  $('pane-superaris').hidden = view !== 'native';
  $('records').hidden = view !== 'board' && view !== 'usage';
  const wanted = running ? view === 'native' ? ['superaris'] : view === 'classic' ? roles : [] : [];
  for (const role of terminals) {
    if (!wanted.includes(role)) disconnect(role);
    else if (!clients.has(role)) connect(role);
  }
  if (view === 'classic') select(active);
  if (view === 'native') clients.get('superaris')?.resize();
  if (!$('records').hidden) void refreshRecordProjects();
  $('connection-count').textContent = view === 'native' ? $('conn-superaris').textContent : view === 'classic'
    ? `${roles.filter(role => $('pane-' + role).dataset.online === 'true').length} / 3 面板已连接` : '只读';
  renderState();
}

function renderRoleAssignments(assignments) {
  const entries = Object.entries(assignments ?? {}).flatMap(([role, rule]) =>
    rule && Object.hasOwn(agentNames, rule.harness)
      ? [[role, agentNames[rule.harness] + (rule.pending ? '（待启动）' : '')]]
      : []);
  const snapshot = JSON.stringify(entries);
  if (snapshot === rolesSnapshot) return;
  rolesSnapshot = snapshot;
  const names = new Map(entries);
  for (const role of roles) {
    const label = names.get(role);
    $('roles').querySelector(`[data-role="${role}"] small`).textContent = label ?? '';
    $('label-' + role).querySelector('small').textContent = label ? '配置：' + label : '';
  }
  $('native-roles').replaceChildren(...(entries.length ? entries.map(([role, label]) => {
    const item = element('li', (Object.hasOwn(roleNames, role) ? roleNames[role] : role) + ' ');
    item.append(element('small', label));
    return item;
  }) : [element('li', '尚无角色配置')]));
}

function setState(state) {
  const pathChanged = workspacePath !== (state.workspace?.path ?? '');
  workspacePath = state.workspace?.path ?? '';
  if (state.workspace) {
    const { account, host, path } = state.workspace;
    $('workspace-path').textContent = `⌂ ${account}@${host}:${path}`;
  }
  const changed = running !== state.running;
  const nextNative = state.native ?? (state.running ? false : native);
  const nextView = nextNative && !native ? 'native' : !nextNative ? 'classic' : view;
  native = nextNative;
  running = state.running;
  renderRoleAssignments(state.roles);
  if (changed || nextView !== view) {
    recordsRequest++;
    recordsSnapshot = '';
    updateView(nextView);
  } else renderState();
  if (changed || pathChanged) {
    if (running) {
      if (pathChanged) showFiles([], '正在读取项目成果…');
      void refreshFiles();
    } else {
      fileRequest++;
      showFiles([], '工作台未运行');
    }
  }
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function recordDetails(label, data, open = false) {
  const details = document.createElement('details');
  details.open = open;
  details.append(element('summary', label));
  const fields = document.createElement('dl');
  for (const [key, value] of Object.entries(data)) {
    if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) continue;
    fields.append(element('dt', key), element('dd', typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value)));
  }
  details.append(fields);
  return details;
}

function renderRecords(data) {
  const body = $('records-content');
  if (view === 'usage') {
    const rows = Object.entries(data.roles ?? {});
    body.replaceChildren(element('p', '近 24 小时 · 本地观测，非账单'),
      ...(data.scan_note ? [element('p', data.scan_note)] : []),
      ...rows.map(([role, entry]) => recordDetails(role, entry, true)),
      recordDetails('来源和模型汇总', { ...data, roles: null, scan_note: null }));
    return;
  }
  const tasks = [...(data.tasks ?? [])].sort((a, b) => Number(b.active) - Number(a.active));
  body.replaceChildren(
    element('p', `${data.project?.name ?? '项目'} · 已保存记录，不代表进程在线`),
    recordDetails('收件器记录', data.receiver ?? {}),
    ...(data.roles ?? []).map(role => recordDetails(
      `${role.id} · ${role.harness ?? '—'} · ${role.requested_model ?? '原生设置'}`,
      { 投递记录: role.delivery, 投递待核实: role.pending_unknown, 控制: role.automation_owned ? '自动' : '人工', 任务: role.task, 写入范围: role.write_scope })),
    ...(tasks.length ? tasks.map(task => recordDetails(
      `${task.id} · ${task.active ? '等待中' : '等待结束'} · ${task.worker_role ?? '外部'} → ${task.owner_role}${task.pending_unknown ? ' · 投递待核实' : ''}`,
      { 所等结果: task.wait_for, 状态入口: task.query, 下一已授权动作: task.next_authorized,
        最新报告: task.reports?.at(-1), 报告历史: task.reports?.slice(0, -1), 投递状态: task.delivery,
        成果: task.deliverables, 原任务记录: task.record, 验收凭据: task.receipt }, task.active))
      : [element('p', '尚无任务记录')]),
    recordDetails('数据来源', { 记录: data.sources, 警告: data.warnings }));
}

async function refreshRecords() {
  const current = view;
  if (!['board', 'usage'].includes(current)) return;
  const version = ++recordsRequest;
  $('records-title').textContent = current === 'board' ? '协作进度' : '角色用量';
  try {
    const data = await api('/api/aris/' + current + '?' + new URLSearchParams({ project: recordsProject }));
    if (version !== recordsRequest || current !== view) return;
    const { generated_at, ...snapshot } = data;
    const key = current + JSON.stringify(snapshot);
    if (key !== recordsSnapshot) {
      recordsSnapshot = key;
      renderRecords(data);
    }
  } catch (error) {
    if (version === recordsRequest) {
      recordsSnapshot = '';
      $('records-content').textContent = error.message;
    }
  }
}

async function refreshRecordProjects() {
  if ($('records').hidden || !native) return;
  const current = view;
  try {
    const { projects } = await api('/api/aris/projects');
    if (current !== view || !csrf) return;
    const options = projects.map(path => {
      const item = element('option', path === '.' ? '默认项目' : path);
      item.value = path;
      return item;
    });
    if (!projects.includes(recordsProject)) recordsProject = '.';
    $('records-project').replaceChildren(...options);
    $('records-project').value = recordsProject;
    await refreshRecords();
  } catch (error) {
    if (current === view && csrf) $('records-content').textContent = error.message;
  }
}

async function refreshState() {
  if (busy || checkingState || !csrf) return;
  checkingState = true;
  const epoch = stateEpoch;
  try {
    const state = await api('/api/aris');
    if (busy || !csrf || epoch !== stateEpoch) return;
    enabled = state.enabled;
    setState(state);
    if (!enabled) {
      $('workspace-path').textContent = '未绑定工作空间';
      notice(state.reason ?? '管理员尚未启用 ARIS。');
    }
  } catch (error) { if (csrf && epoch === stateEpoch) notice(error.message); }
  finally { checkingState = false; }
}

async function lifecycle(action) {
  if (busy) return;
  stateEpoch++;
  busy = true;
  notice();
  renderState();
  try {
    const state = await api('/api/aris/' + action, 'POST');
    setState(state);
  } catch (error) { if (csrf) notice(error.message); }
  finally { busy = false; renderState(); }
}

$('roles').addEventListener('click', event => {
  const role = event.target.closest('button')?.dataset.role;
  if (role) select(role, true);
});
$('panes').addEventListener('focusin', event => {
  const pane = event.target.closest('.terminal')?.closest('.pane');
  if (pane) select(pane.id.slice(5));
});
$('refresh').addEventListener('click', refreshFiles);
$('preview-copy').addEventListener('click', copyPreviewPath);
$('views').addEventListener('click', event => {
  const next = event.target.closest('button')?.dataset.view;
  if (next && next !== view) {
    recordsRequest++;
    recordsSnapshot = '';
    $('records-content').replaceChildren();
    updateView(next);
  }
});
$('native-connect').addEventListener('click', () => {
  if (running && view === 'native') connect('superaris');
});
for (const role of terminals) {
  const button = $('copy-' + role);
  button.append($('clipboard-icon').content.cloneNode(true));
  button.addEventListener('click', () => {
    const text = clients.get(role)?.clipboard;
    if (!text) return;
    const dialog = $('terminal-clipboard');
    const input = $('terminal-clipboard-text');
    dialog.dataset.role = role;
    $('terminal-clipboard-title').textContent = button.title;
    input.setAttribute('aria-label', (roleNames[role] ?? 'Herdr') + ' 已复制内容');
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
$('records-project').addEventListener('change', event => {
  recordsProject = event.target.value;
  recordsSnapshot = '';
  void refreshRecords();
});
$('records-refresh').addEventListener('click', refreshRecordProjects);
setInterval(() => { if (csrf && running && !document.hidden && view === 'board') void refreshRecords(); }, 5000);
setInterval(() => { if (running && native && !document.hidden) void refreshState(); }, 8000);
$('action').addEventListener('click', () => {
  if (running) {
    $('confirm').returnValue = '';
    $('confirm').showModal();
  } else void lifecycle('start');
});
$('confirm').addEventListener('close', () => {
  if ($('confirm').returnValue === 'stop' && csrf) void lifecycle('stop');
});
$('logout').addEventListener('click', async () => {
  try { await api('/api/logout', 'POST'); showLogin(); }
  catch (error) { if (csrf) notice(error.message); }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && csrf) void refreshState();
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

select(active);
api('/api/me').then(data => {
  csrf = data.csrf;
  $('account').textContent = data.user.username;
  for (const id of ['app', 'account', 'logout']) $(id).hidden = false;
  void refreshState();
}).catch(showLogin);
