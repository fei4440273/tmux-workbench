const $ = id => document.getElementById(id);
const roles = ['main','engineer','writer'];
const terminals = ['superaris', ...roles];
const labels = {superaris:'SuperARIS',main:'主控',engineer:'实验',writer:'写作'};
const colors = {superaris:'mint',main:'mint',engineer:'sky',writer:'gold'};
const clients = new Map();
const compact = matchMedia('(max-width: 900px)');
const basename = path => path.split('/').filter(Boolean).at(-1) || path;
const element = (tag, value = '') => {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
};
function icon(key) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#i-' + key);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

let trustedSession = false;
let csrf = '', uid, running = false, busy = false, native = false, configured = false;
let active = 'main', view = 'native', termSize = 13, workspacePath = '', epoch = 0;
let checking = false, fileRequest = 0, filePaths = [], fileView = 0, openFile = '', text = '';
let article = null, raw = false, matchIndex = -1;
let recordsRequest = 0, recordsSnapshot = '', pendingRecords = false;
let toastTimer, reconnectPending = false;
function pref(key, fallback) {
  try { return localStorage.getItem('aris-' + uid + '-' + key) ?? fallback; }
  catch { return fallback; }
}
function savePref(key, value) {
  try { localStorage.setItem('aris-' + uid + '-' + key, value); } catch {}
}
function notice(message = '') {
  clearTimeout(toastTimer);
  $('notice').hidden = !message;
  $('notice').firstElementChild.textContent = message;
  if (message) toastTimer = setTimeout(() => notice(), 7000);
}
$('notice').querySelector('button').onclick = () => notice();
for (const b of document.querySelectorAll('.dismiss')) b.onclick = () => b.closest('dialog').close();
function showLogin() {
  WB.stop();
  WorkbenchTheme.activate(null);
  csrf = '';
  running = false;
  epoch++;
  for (const role of terminals) disconnect(role);
  closePreview();
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  for (const id of ['app','account','logout','head-project','command-button']) $(id).hidden = true;
  $('login').hidden = false;
  document.title = '登录 · ARIS';
}
async function api(path, method = 'GET', body) {
  const headers = method === 'GET' ? {} : {'X-CSRF-Token':csrf};
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, {method, headers, body: body && JSON.stringify(body)});
  if (res.status === 401) showLogin();
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error || '连接中断，请稍后重试');
  return data;
}
const launcher = projectLauncher({api,lifecycle});
function initPanel(role) {
  const panel = $('panel').content.firstElementChild.cloneNode(true);
  const label = labels[role];
  panel.id = 'pane-' + role;
  panel.dataset.color = colors[role];
  panel.setAttribute('aria-label', label);
  panel.querySelector('h2').textContent = label;
  panel.querySelector('.terminal').id = 'term-' + role;
  panel.querySelector('.connection').id = 'conn-' + role;
  panel.querySelector('.connection').textContent = '未连接';
  panel.querySelector('.terminal-copy').id = 'copy-' + role;
  panel.querySelector('.terminal-copy').title = label + ' 剪贴板';
  panel.querySelector('.reconnect').onclick = () => { connect(role); focusTerm(role); };
  const isNative = role === 'superaris';
  const zoom = panel.querySelector('.pane-zoom');
  zoom.hidden = isNative;
  zoom.onclick = () => toggleZoom(role);
  panel.querySelector('header').ondblclick = e => { if (!isNative && !e.target.closest('button')) toggleZoom(role); };
  panel.addEventListener('focusin', e => {
    if (!isNative && e.target.closest('.terminal')) selectRole(role);
  });
  panel.hidden = isNative;
  $(isNative ? 'stage' : 'panes').append(panel);
  const jump = element('button');
  jump.id = 'jump-' + role;
  jump.dataset.color = colors[role];
  const mark = element('i');
  mark.className = 'pip';
  jump.append(mark, element('span',label), element('small'), element('b'));
  jump.onclick = () => jumpTo(role);
  $('roles').append(jump);
  if (!isNative) {
    const tab = element('button',label);
    tab.dataset.role = role;
    tab.onclick = jump.onclick;
    $('mobile-roles').append(tab);
  }
}
for (const role of terminals) initPanel(role);
installClipboard();
function currentRole() {
  return view === 'native' ? 'superaris' : view === 'classic' ? active : null;
}
window.WorkbenchKeys.install(() => running && !$('stage').inert && clients.get(currentRole())?.term, notice,
  () => clients.get(currentRole())?.region?.text);
function syncBadges() {
  for (const role of terminals) {
    const jump = $('jump-' + role);
    jump.hidden = role === 'superaris' && !native;
    const current = role === 'superaris' ? view === 'native' : view === 'classic' && active === role;
    jump.setAttribute('aria-pressed', String(current));
    jump.querySelector('b').title = $('conn-' + role).textContent;
    jump.dataset.online = $('pane-' + role).dataset.online ?? 'false';
    $('pane-' + role).dataset.active = String(current);
    if (current) jump.classList.remove('unread');
  }
  for (const tab of $('mobile-roles').children) tab.setAttribute('aria-pressed', String(tab.dataset.role === active));
}
function focusTerm(role) {
  requestAnimationFrame(() => {
    const c = clients.get(role);
    if (!c || role !== currentRole() || $('stage').inert || document.querySelector('dialog[open]')) return;
    c.resize();
    c.term.focus();
  });
}
function selectRole(role) {
  active = role;
  savePref('role', role);
  syncBadges();
}
function jumpTo(role) {
  if (compact.matches) { sidebar(false); closePreview(); }
  if (role !== 'superaris') selectRole(role);
  openView(role === 'superaris' ? 'native' : 'classic');
  focusTerm(role);
}
function toggleZoom(role) {
  const zoomed = $('panes').classList.toggle('zoom');
  for (const btn of document.querySelectorAll('#panes .pane-zoom')) {
    btn.setAttribute('aria-pressed', String(zoomed));
    btn.title = zoomed ? '还原布局' : '放大面板';
    btn.setAttribute('aria-label', btn.title);
    btn.replaceChildren(icon(zoomed ? 'unzoom' : 'zoom'));
  }
  selectRole(role);
  focusTerm(role);
}
function sidebar(open, remember = false) {
  $('side').hidden = !open;
  $('shade').hidden = !open || !compact.matches;
  $('side-resize').hidden = !open || compact.matches;
  $('toggle-side').setAttribute('aria-expanded', String(open));
  if (remember && !compact.matches) savePref('side', open ? 'on':'off');
}
$('toggle-side').onclick = () => sidebar($('side').hidden, true);
$('shade').onclick = $('hide-side').onclick = () => sidebar(false, true);
compact.onchange = () => {
  sidebar(!compact.matches && pref('side','on') === 'on');
  $('stage').inert = compact.matches && !!openFile;
};

function openView(next) {
  if (!running) return;
  view = next === 'native' && !native ? 'classic' : next;
  for (const btn of $('views').children) {
    btn.hidden = btn.dataset.view === 'native' && !native;
    btn.setAttribute('aria-pressed', String(btn.dataset.view === view));
  }
  $('panes').hidden = $('mobile-roles').hidden = view !== 'classic';
  $('pane-superaris').hidden = view !== 'native';
  $('records').hidden = view === 'classic' || view === 'native';
  // The first visit creates a terminal. Changing tabs never tears down the PTY.
  const visible = view === 'native' ? ['superaris'] : view === 'classic' ? roles : [];
  for (const role of visible) {
    if (!clients.has(role)) connect(role);
    clients.get(role)?.resize();
  }
  syncBadges();
  $('connection-count').textContent = view === 'native' ? $('conn-superaris').textContent :
    view === 'classic' ? roles.filter(role => $('pane-' + role).dataset.online === 'true').length + ' / 3 面板已连接' : '只读';
  recordsRequest++;
  pendingRecords = false;
  $('records-refresh').disabled = false;
  if (!$('records').hidden) {
    $('records-title').textContent = view === 'board' ? '协作进度' : '角色用量';
    recordsSnapshot = '';
    $('records-content').replaceChildren(element('p', '正在读取项目记录…'));
    void refreshRecords();
  }
}
for (const btn of $('views').children) btn.onclick = () => {
  if (compact.matches && openFile) closePreview();
  if (btn.dataset.view !== view) openView(btn.dataset.view);
  if (!compact.matches && currentRole()) focusTerm(currentRole());
};
function syncState(state, force = false) {
  const changed = running !== state.running || workspacePath !== state.workspace.path || native !== state.native;
  const wasConfigured = configured;
  running = state.running;
  native = state.native;
  configured = state.configured;
  if (changed) ResearchLab.reset();
  workspacePath = state.workspace.path;
  $('desk').hidden = $('head-project').hidden = $('command-button').hidden = !running;
  $('launch').hidden = running;
  if (!running) {
    if (force || changed || !$('root-label').textContent) {
      for (const d of document.querySelectorAll('dialog[open]')) d.close();
      for (const role of terminals) disconnect(role);
      closePreview();
      if ($('panes').classList.contains('zoom')) toggleZoom(active);
      $('launch-action').append($('action'));
      launcher.show(state);
      document.title = 'ARIS · 研究工作台';
      $('launch').scrollTop = 0;
    }
    return;
  }
  if (!$('actions').contains($('action'))) $('actions').append($('action'));
  $('action').disabled = busy;
  $('action').replaceChildren(icon('stop'), element('span', '停止'));
  $('action').title = '停止工作台';
  $('action').setAttribute('aria-label','停止工作台');
  const name = basename(workspacePath);
  $('project-name').textContent = $('head-project').textContent = name;
  $('directory').textContent = workspacePath;
  $('workspace-path').textContent = state.workspace.account + '@' + state.workspace.host + ' · ' + workspacePath;
  $('state').textContent = native ? configured ? '研究协作中' : '向导已开启' : '并排终端';
  document.title = name + ' · ARIS';
  $('role-title').textContent = native ? '协作与独立终端' : '终端';
  $('jump-superaris').querySelector('small').textContent = configured ? '协作' : '向导';
  for (const r of roles) {
    $('jump-' + r).querySelector('small').textContent = 'Shell';
  }
  if (changed || force) {
    closePreview();
    $('file-search').value = '';
    filePaths = [];
    sidebar(!compact.matches && pref('side','on') === 'on');
    active = pref('role','main');
    if (!roles.includes(active)) active = 'main';
    if (changed && !force) for (const role of terminals) disconnect(role);
    openView(native ? 'native' : 'classic');
    void refreshFiles(true);
    if (!compact.matches) focusTerm(native ? 'superaris' : active);
  } else if (configured && !wasConfigured) {
    void refreshFiles(true);
    if (!$('records').hidden) void refreshRecords();
  }
}
async function refreshState(force = false) {
  if (checking || busy || !csrf) return;
  checking = true;
  const version = epoch;
  try {
    const state = await api('/api/aris');
    if (version === epoch && csrf) {
      syncState(state, force);
      reconnectPending = false;
    }
  } catch (e) {
    if (csrf) { notice(e.message); reconnectPending = true; }
  } finally { checking = false; }
}
async function lifecycle(action, payload) {
  if (busy) return;
  epoch++;
  busy = true;
  $('action').disabled = true;
  $('action').textContent = running ? '正在停止…' : '正在打开…';
  try {
    const state = await api('/api/aris/' + action, 'POST', payload);
    busy = false;
    if (csrf) syncState(state, true);
  } catch (e) {
    busy = false;
    if (!csrf) return;
    if (running) {
      $('action').replaceChildren(icon('stop'),element('span','停止'));
      $('action').disabled = false;
    } else launcher.restore();
    notice(e.message);
    void refreshState();
  }
}
$('action').onclick = () => {
  if (!running) { launcher.start(); return; }
  $('confirm').returnValue = '';
  $('confirm').showModal();
};
$('confirm').onclose = () => { if ($('confirm').returnValue === 'stop' && running && csrf) lifecycle('stop'); };
$('logout').onclick = async () => {
  const forget = await logoutChoice(trustedSession);
  if (forget === null) return;
  try { await api('/api/logout','POST',{forget}); showLogin(); }
  catch (error) { if (csrf) notice(error.message); }
};

function showFiles() {
  const search = $('file-search').value.trim().toLowerCase();
  const rows = filePaths.filter(p => p.toLowerCase().includes(search));
  $('file-count').textContent = filePaths.length || '';
  const list = $('files');
  const top = list.scrollTop;
  list.replaceChildren(...rows.map(path => {
    const btn = element('button');
    btn.className = 'file-item';
    btn.title = path;
    btn.dataset.path = path;
    btn.setAttribute('aria-pressed', String(path === openFile));
    const info = element('span', basename(path));
    if (path.includes('/')) info.append(element('small', path.slice(0, path.lastIndexOf('/'))));
    btn.append(icon('files'),info);
    btn.onclick = () => preview(path);
    return btn;
  }));
  if (!rows.length) list.append(element('p', search ? '没有匹配的文件' : '项目中的文本、代码与数据文件将显示在这里。'));
  list.scrollTop = top;
}
$('file-search').oninput = showFiles;
$('file-search').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) $('files').querySelector('button')?.click(); };
async function refreshFiles(force = true) {
  if (!running) return;
  const request = ++fileRequest;
  if (force) $('refresh').disabled = true;
  try {
    const {files} = await api('/api/aris/files');
    if (!running || !csrf || request !== fileRequest) return;
    if (force || files.join('\n') !== filePaths.join('\n')) {
      filePaths = files;
      showFiles();
    }
  } catch (e) { if (force && csrf) notice(e.message); }
  finally { if (request === fileRequest) $('refresh').disabled = false; }
}
$('refresh').onclick = () => refreshFiles();
let pdfURL = '';
function resetPDF() {
  if (pdfURL) URL.revokeObjectURL(pdfURL);
  pdfURL = '';
  $('preview').classList.remove('pdf-view');
}
function closePreview() {
  resetPDF();
  fileView++;
  openFile = text = '';
  article = null;
  $('preview').hidden = $('preview-resize').hidden = true;
  $('stage').inert = false;
  $('preview-text').replaceChildren();
  for (const btn of $('files').querySelectorAll('button')) btn.setAttribute('aria-pressed','false');
}
function openDocument(path = '') {
  if (!running || !csrf) return;
  if (compact.matches) sidebar(false);
  WorkbenchDocuments.open(body => api('/api/documents','POST',{...body, session:'aris'}),
    path, {session:'aris', csrf, onUploaded:refreshFiles});
}
$('documents-button').onclick = () => openDocument();
$('preview-full').onclick = () => openDocument(openFile);
async function showPDF(path, version) {
  $('preview').classList.add('pdf-view');
  let offset = 0, revision;
  const parts = [];
  do {
    const info = await api('/api/documents','POST',{session:'aris', path, offset, revision});
    if (version !== fileView || !csrf) return;
    if (offset && info.revision !== revision) throw new Error('文件已更新，请刷新。');
    revision = info.revision;
    const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(info.data)
      : Uint8Array.from(atob(info.data), c => c.charCodeAt(0));
    if (!bytes.length) throw new Error('PDF 文件为空或读取中断');
    offset += bytes.length;
    parts.push(bytes);
    $('preview-path').textContent = $('preview-path').title = info.path;
    $('preview-stats').textContent = '读取 PDF · ' + Math.round(100 * offset / info.size) + '%';
    if (offset >= info.size) break;
  } while (true);
  const frame = element('iframe');
  frame.title = basename(path);
  pdfURL = URL.createObjectURL(new Blob(parts,{type:'application/pdf'}));
  frame.src = pdfURL + '#toolbar=1&navpanes=0&view=FitH';
  $('preview-text').replaceChildren(frame);
  $('preview-stats').textContent = 'PDF · 拖动左侧边界调整宽度，点击放大可下载';
}
function openLab(tab = 'runs', path) {
  if (running) ResearchLab.open(workspacePath, filePaths, tab, path);
}
$('lab-open').onclick = () => openLab();
$('preview-curve').onclick = () => openLab('curves', openFile);
async function preview(path) {
  const pdf = /\.pdf$/i.test(path);
  if (pdf && (compact.matches || navigator.pdfViewerEnabled === false)) return openDocument(path);
  if (/\.(?:html?|markdown|png|jpe?g|gif|webp|docx|xlsx|pptx)$/i.test(path)) return openDocument(path);
  resetPDF();
  $('preview-curve').hidden = !/\.(csv|tsv|txt|log)$/i.test(path);
  const version = ++fileView;
  const y = path === openFile ? $('preview-text').scrollTop : 0;
  if (path !== openFile) {
    $('find-text').value = '';
    raw = false;
  }
  article = null;
  $('source').hidden = true;
  openFile = path;
  if (compact.matches) sidebar(false);
  for (const btn of $('files').querySelectorAll('button')) btn.setAttribute('aria-pressed', String(btn.dataset.path === path));
  $('preview').hidden = $('preview-resize').hidden = false;
  $('stage').inert = compact.matches;
  $('preview-title').textContent = basename(path);
  $('preview-text').textContent = '正在读取…';
  $('preview-path').textContent = $('preview-stats').textContent = $('hits').textContent = '';
  text = '';
  try {
    if (pdf) return await showPDF(path, version);
    const data = await api('/api/aris/file?' + new URLSearchParams({path}));
    if (version !== fileView || !csrf) return;
    text = data.text;
    article = data.truncated ? null : ArisReader.build(path, text);
    $('source').hidden = !article;
    $('preview-path').textContent = data.absolutePath;
    $('preview-path').title = data.absolutePath;
    $('preview-stats').textContent = (data.truncated ? '仅显示前 64 KiB' : (text ? text.replace(/\n$/, '').split('\n').length : 0) + ' 行') + ' · 只读';
    highlight();
    $('preview-text').scrollTop = y;
  } catch (e) { if (version === fileView) $('preview-text').textContent = e.message; }
}
function highlight() {
  const query = $('find-text').value;
  const pre = $('preview-text');
  const formatted = article && !raw;
  $('source').textContent = formatted ? '原文' : '阅读';
  $('wrap').hidden = !!formatted;
  pre.replaceChildren(formatted ? article.cloneNode(true) : text);
  $('hits').textContent = '';
  matchIndex = -1;
  if (!query) return;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'gi');
  const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let count = 0;
  for (const node of nodes) {
    const result = document.createDocumentFragment();
    const value = node.nodeValue;
    let i = 0;
    for (const m of value.matchAll(pattern)) {
      result.append(value.slice(i, m.index), element('mark', m[0]));
      i = m.index + m[0].length;
      if (++count >= 500) break;
    }
    if (i) {
      result.append(value.slice(i));
      node.replaceWith(result);
    }
    if (count >= 500) break;
  }
  $('hits').textContent = count === 500 ? '500+' : count + ' 处';
  if (count) moveMatch(1);
}
function moveMatch(step) {
  const marks = $('preview-text').querySelectorAll('mark');
  if (!marks.length) return;
  marks[matchIndex]?.classList.remove('current');
  matchIndex = (matchIndex + step + marks.length) % marks.length;
  marks[matchIndex].classList.add('current');
  marks[matchIndex].scrollIntoView({block:'center',inline:'nearest'});
  if (marks.length > 1) $('hits').textContent = (matchIndex + 1) + '/' + marks.length + (marks.length === 500 ? '+' : '');
}
$('source').onclick = () => { raw = !raw; highlight(); };
$('find-text').onkeydown = e => {
  if (e.key === 'Enter' && !e.isComposing) moveMatch(e.shiftKey ? -1 : 1);
};
$('find-text').oninput = highlight;
$('close-preview').onclick = () => {
  closePreview();
  if (!compact.matches && currentRole()) focusTerm(currentRole());
};
$('preview-refresh').onclick = () => preview(openFile);
$('wrap').onclick = () => $('wrap').setAttribute('aria-pressed', String($('preview-text').classList.toggle('nowrap') === false));
async function copySelectedValue(input, stillCurrent) {
  try { await navigator.clipboard.writeText(input.value); return stillCurrent() || undefined; }
  catch {
    if (!stillCurrent()) return;
    input.focus(); input.select();
    try { return document.execCommand('copy'); } catch { return false; }
  }
}
async function copyText(value) {
  if (!value) return;
  const node = element('textarea');
  node.className = 'copy-fallback';
  node.value = value;
  document.body.append(node);
  const result = await copySelectedValue(node, () => !!csrf);
  node.remove();
  if (csrf) notice(result ? '已复制到剪贴板' : '复制失败，请手动选取');
}
$('preview-copy').onclick = () => copyText($('preview-path').textContent);
$('directory').onclick = () => copyText(workspacePath);
$('copy-text').onclick = () => copyText(text);

async function refreshRecords() {
  if (!running || $('records').hidden || pendingRecords) return;
  const body = $('records-content');
  if (!configured) {
    if (recordsSnapshot === 'empty') return;
    recordsSnapshot = 'empty';
    const panel = element('div');
    panel.className = 'intro';
    panel.append(icon(view === 'board' ? 'board' : 'chart'), element('h2', '这个项目还没有协作记录'),
      element('p', native ? '在 SuperARIS 向导中完成角色配置后，可以在这里查看进度与用量。'
        : '并排终端仅启动 Shell。如需协作，请先保存工作，再停止工作台，用「SuperARIS 协作」打开此目录。'));
    const go = element('button', native ? '继续向导' : '返回终端');
    go.onclick = () => jumpTo(native ? 'superaris' : active);
    panel.append(go);
    body.replaceChildren(panel);
    return;
  }
  const request = ++recordsRequest;
  pendingRecords = true;
  $('records-refresh').disabled = true;
  try {
    const data = await api('/api/aris/' + view + '?project=.');
    if (request !== recordsRequest || !running) return;
    const {generated_at, ...snapshot} = data;
    const fingerprint = JSON.stringify(snapshot);
    if (recordsSnapshot === fingerprint) return;
    const opened = new Map([...body.querySelectorAll('details')].map(d => [d.dataset.key, d.open]));
    const focus = document.activeElement.closest('details')?.dataset.key;
    const top = body.scrollTop;
    window.ArisRecords.render(body, view, data);
    for (const d of body.querySelectorAll('details')) {
      if (opened.has(d.dataset.key)) d.open = opened.get(d.dataset.key);
      if (focus && d.dataset.key === focus) d.querySelector('summary').focus({preventScroll:true});
    }
    body.scrollTop = top;
    recordsSnapshot = fingerprint;
  } catch (e) {
    if (request === recordsRequest && running) {
      if (recordsSnapshot && recordsSnapshot !== 'empty') notice('未能更新记录，当前显示上次的内容。');
      else body.replaceChildren(element('p', e.message));
    }
  } finally {
    if (request === recordsRequest) {
      pendingRecords = false;
      $('records-refresh').disabled = false;
    }
  }
}
$('records-refresh').onclick = refreshRecords;

const clamp = (n, min, max) => Math.min(max, Math.max(min,n));
function fontSize(size) {
  termSize = clamp(Number(size) || 13,10,22);
  $('font-reset').textContent = termSize + ' px';
  $('smaller').disabled = termSize <= 10;
  $('larger').disabled = termSize >= 22;
  for (const {term,resize} of clients.values()) {
    term.options.fontSize = termSize;
    resize();
  }
  savePref('size', termSize);
}
function updateSpeed() {
  for (const btn of $('speeds').children) btn.setAttribute('aria-pressed', String(btn.dataset.speed === WorkbenchScroll.speed));
}
$('settings').onclose = () => {
  if (!compact.matches && currentRole()) focusTerm(currentRole());
};
$('settings-button').onclick = () => { updateSpeed(); $('settings').showModal(); };
$('smaller').onclick = () => fontSize(termSize - 1);
$('larger').onclick = () => fontSize(termSize + 1);
$('font-reset').onclick = () => fontSize(13);
for (const btn of $('speeds').children) btn.onclick = () => { WorkbenchScroll.setSpeed(btn.dataset.speed); updateSpeed(); };

function separator(id, initial, min, max) {
  const handle = $(id);
  const vertical = handle.getAttribute('aria-orientation') === 'vertical';
  const pixels = id === 'side-resize', reverse = id === 'preview-resize';
  const unit = pixels ? 'px' : '%';
  let current;
  function set(n, remember = true) {
    current = clamp(Math.round(Number(n) || initial),min,max);
    document.documentElement.style.setProperty('--' + id,current + unit);
    handle.setAttribute('aria-valuenow', current);
    handle.setAttribute('aria-valuetext', current + unit);
    if (remember) savePref(id, current);
  }
  handle.title = '拖动调整，双击还原';
  handle.setAttribute('aria-valuemin', min);
  handle.setAttribute('aria-valuemax', max);
  handle.onpointerdown = e => {
    if (e.button !== 0) return;
    handle.setPointerCapture(e.pointerId);
    const rect = handle.parentElement.getBoundingClientRect();
    handle.onpointermove = ev => {
      const x = ev.clientX - rect.left, y = ev.clientY - rect.top;
      set(pixels ? x : !vertical ? y * 100 / rect.height :
        (reverse ? rect.width - x : x) * 100 / rect.width, false);
    };
    handle.onlostpointercapture = () => { handle.onpointermove = null; set(current); };
  };
  handle.ondblclick = () => set(initial);
  handle.onkeydown = e => {
    const delta = vertical ? {ArrowLeft:-1, ArrowRight:1} : {ArrowUp:-1, ArrowDown:1};
    if (!delta[e.key]) return;
    e.preventDefault();
    set(current + delta[e.key] * (pixels ? 10 : reverse ? -2 : 2));
  };
  set(pref(id, initial),false);
  return () => set(initial);
}
function layout() {
  const resets = [separator('side-resize',242,190,370), separator('split-x',54,30,70),
    separator('split-y',50,25,75), separator('preview-resize',37,25,62)];
  $('reset-layout').onclick = () => {
    resets.forEach(reset => reset());
    sidebar(!compact.matches,true);
    if ($('panes').classList.contains('zoom')) toggleZoom(active);
    $('settings').close();
  };
}

let choice = 0;
function highlightChoice(index) {
  const rows = $('results').querySelectorAll('button');
  if (!rows.length) return;
  choice = (index + rows.length) % rows.length;
  for (const row of rows) row.classList.toggle('selected', row === rows[choice]);
  rows[choice].scrollIntoView({block:'nearest'});
}
function listCommands() {
  const q = $('query').value.trim().toLowerCase();
  const items = [
    ...(native ? terminals : roles).map(role => ['terminal',labels[role],'切换终端',() => jumpTo(role)]),
    ['board','协作进度','查看',() => openView('board')],
    ['lab','实验记录','实验室',() => openLab()],
    ['chart','训练曲线对比','实验室',() => openLab('curves')],
    ['files','项目快照','实验室',() => openLab('snapshots')],
    ['chart','角色用量','查看',() => openView('usage')],
    ['tune','切换主题','外观',() => $('theme-button').click()],
    ['tune','终端设置','字号和滚轮',() => $('settings-button').click()],
    ['side',$('side').hidden ? '展开侧栏' : '收起侧栏','布局',() => $('toggle-side').click()],
    ['copy','复制项目路径','操作',() => copyText(workspacePath)],
    ...filePaths.map(path => ['files',path,'预览',() => preview(path)])
  ];
  const rows = items.filter(([,title,type]) => (title+type).toLowerCase().includes(q));
  $('results').replaceChildren(...rows.map(([key,title,type,action]) => {
    const btn = element('button');
    btn.append(icon(key), element('span',title), element('small',type));
    btn.onclick = () => { $('palette').close(); action(); };
    return btn;
  }));
  if (!rows.length) $('results').append(element('p','没有匹配的文件或操作'));
  highlightChoice(0);
}
$('command-button').onclick = () => {
  $('query').value = '';
  $('palette').showModal();
  listCommands();
  $('query').focus();
};
$('query').oninput = listCommands;
$('query').onkeydown = e => {
  if (e.isComposing) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    $('results').querySelector('.selected')?.click();
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    highlightChoice(choice + (e.key === 'ArrowUp' ? -1 : 1));
  }
};
document.addEventListener('keydown', e => {
  if (!running || e.isComposing || document.querySelector('dialog[open]')) return;
  const terminal = e.target.closest('.terminal');
  if (e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey) && (!terminal || e.shiftKey)) {
    e.preventDefault();
    e.stopPropagation();
    $('command-button').click();
  }
  if (e.key !== 'Escape' || terminal || e.target.tagName === 'INPUT') return;
  if (!$('shade').hidden) sidebar(false);
  else if (openFile) closePreview();
  else if (view === 'classic' && $('panes').classList.contains('zoom')) toggleZoom(active);
},true);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && csrf) void refreshState();
});
window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
setInterval(() => {
  if (document.hidden || !csrf) return;
  if (running || reconnectPending) void refreshState();
  if (running && view === 'board') void refreshRecords();
},8000);
setInterval(() => {
  if (document.hidden || !csrf || !running) return;
  if (!$('refresh').disabled) void refreshFiles(false);
  if (view === 'usage') void refreshRecords();
},20000);
api('/api/me').then(data => {
  csrf = data.csrf;
  WB.start(data.user);
  trustedSession = !!data.trusted;
  uid = data.user.username;
  WorkbenchTheme.activate(data.user.id, () => {
    for (const {term} of clients.values()) term.options.theme = WorkbenchTheme.terminal();
  });
  $('account').textContent = uid;
  for (const id of ['app','account','logout']) $(id).hidden = false;
  fontSize(pref('size',13));
  layout();
  void refreshState(true);
}).catch(error => { showLogin(); if (error.name !== 'Error') notice(error.message); });
