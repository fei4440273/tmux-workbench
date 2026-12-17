// Project selection stays inside the account's server-side root.
function projectLauncher({api, lifecycle}) {
  let root = '', folder = null, chosen = '', mode = 'wizard', seq = 0, pending = false;
  const picker = $('picker');
  const modes = document.querySelectorAll('[data-mode]');
  const deletion = $('delete-workbench');
  const accept = $('confirm-delete');
  let deleting = false;
  const recordURL = path => '/api/aris/workbench?' + new URLSearchParams({path});
  async function review(path) {
    if (deleting || busy || running || !path) return;
    deleting = true;
    try {
      const record = await api(recordURL(path));
      if (busy || running || !csrf) return;
      $('delete-title').textContent = record.configured ? '删除已有工作台？' : '从最近项目移除？';
      $('delete-path').textContent = path;
      $('delete-details').textContent = record.configured
        ? '将删除此项目的角色配置、任务绑定和窗口布局，下次打开可重新配置。旧工作台记录会备份到项目的 .aris 目录。'
        : '该项目没有已保存的协作工作台。移除后仍可通过「浏览」重新打开。';
      const label = record.configured ? '删除工作台' : '移除记录';
      accept.textContent = label;
      $('delete-error').textContent = '';
      accept.onclick = async () => {
        if (deleting || running || busy) return;
        deleting = true;
        accept.disabled = $('cancel-delete').disabled = true;
        accept.textContent = '处理中…';
        try {
          const response = await api(recordURL(path), 'DELETE', {revision:record.revision});
          if (!csrf) return;
          deletion.close();
          syncState(response.state, true);
          notice(response.backup ? '工作台已删除，旧记录保存在 ' + response.backup : '已从最近项目移除');
        } catch (e) {
          $('delete-error').textContent = e.message;
        } finally {
          deleting = false;
          accept.textContent = label;
          accept.disabled = $('cancel-delete').disabled = false;
        }
      };
      deletion.showModal();
    } catch (e) {
      if (csrf) notice(e.message);
    } finally { deleting = false; }
  }
  deletion.oncancel = event => { if (deleting) event.preventDefault(); };
  $('manage-project').onclick = () => review(chosen);
  function choose(path, next = mode) {
    chosen = path;
    $('action').removeAttribute('aria-label');
    $('action').removeAttribute('title');
    mode = next;
    $('chosen-path').textContent = path || '选择服务器上的项目文件夹';
    $('chosen-path').title = path;
    $('choose-folder').classList.toggle('chosen', !!path);
    for (const btn of modes) btn.setAttribute('aria-pressed', String(btn.dataset.mode === mode));
    $('mode-tip').textContent = mode === 'wizard' ? '在向导中选择模型和分工' : '仅开启 Shell，不启动模型';
    for (const btn of $('recent-list').children) btn.classList.toggle('selected', btn.dataset.path === chosen);
    $('manage-project').hidden = true;
    if (path && !$('recent-list').querySelector('.selected')) {
      api(recordURL(path)).then(info => {
        if (chosen === path && !running) $('manage-project').hidden = !info.configured;
      }).catch(() => {});
    }
    $('action').textContent = mode === 'wizard' ? '进入协作向导' : '打开三个终端';
    $('action').append(icon('arrow'));
    $('action').disabled = !path;
  }
  for (const btn of modes) btn.onclick = () => choose(chosen, btn.dataset.mode);
  function renderList() {
    const q = $('folder-filter').value.trim().toLowerCase();
    const list = $('folder-list');
    const dirs = (folder?.directories || []).filter(item => item.name.toLowerCase().includes(q));
    list.replaceChildren(...dirs.map(item => {
      const btn = element('button');
      btn.className = 'folder-item';
      btn.append(icon('folder'), element('span', item.name), icon('chevron'));
      btn.onclick = () => browse(item.path);
      return btn;
    }));
    if (!dirs.length) list.append(element('p', q ? '没有匹配的目录' : '当前没有子目录'));
    list.scrollTop = 0;
  }
  function updatePicker() {
    $('parent').disabled = pending || !folder?.parent;
    const edited = folder?.path !== $('path-input').value;
    $('folder-accept').disabled = pending || !folder?.parent || edited || !$('new-dir').hidden;
    $('new-dir').querySelector('button').disabled = pending || !folder || edited;
    $('create-dir').disabled = pending || !folder || edited;
    $('folder-list').inert = pending;
    $('folder-filter').disabled = pending;
    $('path-input').disabled = pending;
    $('path-form').querySelector('[type=submit]').disabled = pending;
  }
  async function browse(path, create = false, showForm = false) {
    const request = ++seq;
    pending = true;
    updatePicker();
    $('picker-message').textContent = create ? '正在创建…' : '正在读取目录…';
    try {
      const data = create
        ? await api('/api/aris/directory', 'POST', {parent: folder.path, name: $('dir-name').value.trim()})
        : await api('/api/aris/directories?' + new URLSearchParams({path}));
      if (request !== seq || !picker.open) return;
      folder = data;
      $('path-input').value = data.path;
      $('path-input').scrollLeft = $('path-input').scrollWidth;
      $('folder-filter').value = $('dir-name').value = '';
      $('new-dir').hidden = !showForm;
      renderList();
      $('picker-message').textContent = data.truncated ? '目录较多，可在上方直接输入路径。'
        : !data.parent ? '请选择子目录，或在此新建项目。' : create ? '已创建目录，点击下方按钮确认。' : '';
      if (showForm) $('dir-name').focus();
    } catch (error) {
      if (request === seq) $('picker-message').textContent = error.message;
    } finally {
      if (request === seq) { pending = false; updatePicker(); }
    }
  }
  function openPicker(create = false) {
    folder = null;
    $('path-input').value = root;
    $('folder-filter').value = '';
    $('folder-list').replaceChildren();
    $('new-dir').hidden = true;
    picker.showModal();
    browse(create ? root : chosen || root, false, create);
  }
  $('path-input').oninput = updatePicker;
  $('path-form').onsubmit = e => {
    e.preventDefault();
    const path = $('path-input').value.trim().replace(/^~(?=\/|$)/, root);
    if (!pending) browse(path || root);
  };
  $('folder-filter').oninput = renderList;
  $('parent').onclick = () => browse(folder.parent);
  $('create-dir').onclick = () => {
    $('new-dir').hidden = !$('new-dir').hidden;
    if (!$('new-dir').hidden) $('dir-name').focus();
    updatePicker();
  };
  $('new-dir').onsubmit = e => {
    e.preventDefault();
    if (!pending && $('dir-name').value.trim()) browse(null, true);
  };
  $('folder-accept').onclick = () => {
    choose(folder.path);
    picker.close();
    $('action').focus();
  };
  picker.onclose = () => { seq++; pending = false; };
  $('choose-folder').onclick = () => openPicker();
  $('new-project').onclick = () => openPicker(true);
  function show(state) {
    root = state.workspace.root;
    $('root-label').textContent = state.workspace.account + '@' + state.workspace.host + '  ·  ' + root;
    const recent = state.recent || [];
    $('recent-list').replaceChildren(...recent.map(path => {
      const btn = element('button');
      const row = element('div');
      row.className = 'recent-entry';
      row.dataset.path = path;
      btn.className = 'pick-recent';
      btn.append(icon('folder'), element('strong', basename(path)), element('span', path), icon('chevron'));
      btn.title = '选用 ' + path;
      btn.onclick = () => { choose(path); $('action').focus(); };
      const remove = element('button');
      remove.className = 'remove-workbench';
      remove.title = '删除工作台或移除最近记录 · ' + path;
      remove.setAttribute('aria-label', remove.title);
      remove.append(icon('trash'),element('b','删除'));
      remove.onclick = () => review(path);
      row.append(btn, remove);
      return row;
    }));
    if (!recent.length) $('recent-list').append(element('p', '打开过的项目会出现在这里。'));
    choose(recent[0] || '', pref('mode', 'wizard') === 'shell' ? 'shell' : 'wizard');
    if (!state.enabled) $('action').disabled = true;
  }
  // Static orbital illustration, independent of workspace activity.
  const svg = $('pattern');
  for (let k = 0; k < 25; k++) {
    const el = document.createElementNS(svg.namespaceURI, 'ellipse');
    for (const [key, val] of Object.entries({cx:151,cy:66,rx:109-k*2.8,ry:28+k*.92,
      transform:'rotate(' + (k*4-28) + ' 151 66)',opacity:(.28+k*.021)})) el.setAttribute(key, val);
    svg.append(el);
  }
  return {show, openPicker, start() {
    if (!chosen) return openPicker();
    savePref('mode', mode);
    return lifecycle('start', {mode, path:chosen});
  }, restore() { choose(chosen); }};
}
