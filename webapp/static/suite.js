// Shared helpers for both pages. Resolve the focused pane at the time of the action.
window.WB = (() => {
  const aris = !!document.getElementById('desk');
  const byId = id => document.getElementById(id);
  const notify = msg => aris ? notice(msg) : toast(msg);
  const post = (path, body) => aris ? api(path,'POST',body) : api(path,{method:'POST',body,quiet:true});
  let account, timer, lastSample;
  function active() {
    if (aris) return clients.get(currentRole());
    return window.WBPanes?.active?.() || {term:terminal, ws:socket, session:selected?.id};
  }
  function insert(text) {
    const target = active();
    if (!target?.term || target.ws?.readyState !== WebSocket.OPEN) {
      notify('请先连接一个终端');
      return false;
    }
    // Never turn a pasted path or saved command into terminal control input.
    const safe = String(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,' ');
    target.term.paste(target.term.modes.bracketedPasteMode ? safe : safe.replace(/\n/g,' '));
    requestAnimationFrame(() => { if (!document.querySelector('dialog[open]')) target.term.focus(); });
    return true;
  }
  const button = document.createElement('button');
  button.id = 'suite-button';
  button.title = '资源监控、命令与提示词、任务和历史搜索';
  button.setAttribute('aria-label','工具箱');
  button.setAttribute('aria-haspopup','dialog');
  button.hidden = true;
  button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="3"/><path d="M3 13h5l2-5 4 9 2-5h5"/></svg><span>工具箱</span><small></small>`;
  byId(aris ? 'theme-button':'session-actions').before(button);
  const dialog = document.createElement('dialog');
  dialog.id = 'suite';
  dialog.setAttribute('aria-labelledby','wb-title');
  dialog.innerHTML = `<header><h2 id="wb-title">工作台工具箱</h2><button class="icon" title="关闭" aria-label="关闭工具箱"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></header>
    <nav><button data-tab="resources">资源监控</button><button data-tab="commands">常用命令</button>
      <button data-tab="prompts">提示词</button><button data-tab="alerts">任务提醒</button><button id="wb-history">历史搜索</button></nav>
    <section id="wb-resources"><div id="wb-data">正在读取本机负载…</div></section>
    <section id="wb-library" hidden>
      <div class="wb-row"><input id="wb-filter" type="search" placeholder="搜索名称、分类或内容" aria-label="搜索收藏"><button class="primary" id="wb-add">新增</button></div>
      <form id="wb-edit" hidden>
        <div class="wb-row"><input id="wb-name" required maxlength="52" placeholder="名称" aria-label="名称"><input id="wb-category" maxlength="32" placeholder="分类（选填）" aria-label="分类"></div>
        <textarea id="wb-value" rows="5" required maxlength="12000" placeholder="输入内容" aria-label="收藏内容"></textarea>
        <div class="wb-row"><button type="submit" class="primary">保存</button><button type="button" id="wb-cancel">取消</button></div>
      </form>
      <p id="wb-lib-hint"></p><div id="wb-items"></div>
    </section>
    <section id="wb-alerts" hidden>
      <div class="wb-row"><h3>浏览器通知</h3><button id="wb-permission">开启桌面通知</button></div>
      <p id="wb-permission-status" role="status"></p>
      <div class="wb-toggles">
        <label><input type="checkbox" data-setting="tasks">任务完成、出错或等待确认</label>
        <label><input type="checkbox" data-setting="usage">显存或磁盘剩余不足 10%</label>
        <label><input type="checkbox" data-setting="idle">GPU 从忙碌转为空闲</label>
      </div>
      <p>保持页面打开。终端状态根据已连接窗口的输出判断，可能漏报或误报。GPU 利用率从 20% 以上降至 5% 以下并持续约 30 秒时提醒。</p>
      <h3>当前终端</h3><div id="wb-current"></div>
      <h3>最近提醒</h3><div id="wb-log"></div>
    </section>`;
  document.body.append(dialog);
  const settings = {tasks:true, usage:true, idle:false, desktop:false};
  const states = new Map(), gpuState = new Map(), warnings = new Set();
  let logs = [], tab = 'resources', editing = -1, previousTitle = '', titleTag = '';
  const key = name => 'wb-' + name + '-' + account.id;
  function read(name, fallback) {
    try { return JSON.parse(localStorage.getItem(key(name))) ?? fallback; } catch { return fallback; }
  }
  function save(name, data) {
    try { localStorage.setItem(key(name), JSON.stringify(data)); return true; }
    catch { return false; }
  }
  function el(tag, text, cls) {
    const item = document.createElement(tag);
    item.textContent = text;
    if (cls) item.className = cls;
    return item;
  }
  function action(label, fn) {
    const b = el('button',label);
    b.onclick = fn;
    return b;
  }
  function showTab(next) {
    tab = next;
    for (const b of dialog.querySelectorAll('[data-tab]')) b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
    byId('wb-resources').hidden = next !== 'resources';
    byId('wb-alerts').hidden = next !== 'alerts';
    byId('wb-library').hidden = !['commands','prompts'].includes(next);
    if (!byId('wb-library').hidden) {
      byId('wb-filter').value = '';
      byId('wb-edit').hidden = true;
      library();
    }
    if (next === 'alerts') renderAlerts();
    if (next === 'resources' && lastSample) renderResources(lastSample);
  }
  for (const b of dialog.querySelectorAll('[data-tab]')) b.onclick = () => showTab(b.dataset.tab);
  dialog.querySelector('header button').onclick = () => dialog.close();
  byId('wb-history').onclick = () => { dialog.close(); WBPanes.search(); };
  button.onclick = () => {
    showTab(button.dataset.unread ? 'alerts' : tab);
    clearUnread();
    dialog.showModal();
  };
  function edit(index, data={}) {
    editing = index;
    byId('wb-name').value = data.name || '';
    byId('wb-category').value = data.category || '';
    byId('wb-value').value = data.value || '';
    byId('wb-edit').hidden = false;
    byId('wb-name').focus();
  }
  byId('wb-add').onclick = () => edit(-1);
  byId('wb-cancel').onclick = () => { byId('wb-edit').hidden = true; };
  byId('wb-filter').oninput = () => library();
  byId('wb-edit').onsubmit = e => {
    e.preventDefault();
    const items = read(tab, []);
    const entry = {name:byId('wb-name').value.trim(), category:byId('wb-category').value.trim(), value:byId('wb-value').value.trim()};
    if (!entry.name || !entry.value) return;
    if (editing < 0) items.push(entry); else items[editing] = entry;
    if (!save(tab,items)) return byId('wb-lib-hint').textContent = '保存失败，请检查浏览器本地存储空间。';
    byId('wb-edit').hidden = true;
    byId('wb-filter').value = '';
    library();
  };
  function library() {
    const filter = byId('wb-filter').value.toLowerCase().trim();
    const items = read(tab,[]);
    const list = byId('wb-items');
    list.replaceChildren();
    byId('wb-lib-hint').textContent = '仅保存在当前浏览器。请勿保存密码或密钥。插入当前终端后，由你按回车提交。';
    items.forEach((item,index) => {
      if (![item.name,item.category,item.value].join(' ').toLowerCase().includes(filter)) return;
      const box = el('article',''), row = el('div','','wb-row');
      row.append(el('strong', (item.category ? item.category + ' · ' : '') + item.name),
        action('插入', () => {
          if (!insert(item.value)) { byId('wb-lib-hint').textContent = '请先连接终端再插入。'; return; }
          dialog.close();
        }),
        action('编辑',()=>edit(index,item)), action('删除',()=>{
          if (!confirm('删除收藏「'+item.name+'」？')) return;
          items.splice(index,1);
          if (save(tab,items)) { byId('wb-edit').hidden=true; library(); }
        }));
      box.append(row, el('pre',item.value));
      list.append(box);
    });
    if (!list.childElementCount) list.append(el('p', filter ? '没有匹配的收藏。' : '点击「新增」保存第一条'+(tab==='commands'?'命令':'提示词')+'。'));
  }

  const pct = value => value == null ? '采样中' : Math.round(value) + '%';
  const gib = bytes => (bytes / 1073741824).toFixed(1) + ' GiB';
  function metric(label, value, details) {
    const card=el('article',''), line=el('div','','wb-row'), bar=document.createElement('progress');
    line.append(el('strong',label),el('b',pct(value)));
    bar.max=100;
    if (value != null) bar.value=value;
    bar.setAttribute('aria-label',label);
    card.append(line,bar,el('small',details));
    return card;
  }
  function chart(values) {
    const ns='http://www.w3.org/2000/svg';
    const svg=document.createElementNS(ns,'svg');
    svg.setAttribute('viewBox','0 0 540 80');
    svg.setAttribute('preserveAspectRatio','none');
    const path=document.createElementNS(ns,'polyline');
    path.setAttribute('points',values.map((v,i)=>[540*i/Math.max(1,values.length-1),78-0.76*(v||0)].join(',')).join(' '));
    path.setAttribute('vector-effect','non-scaling-stroke');
    svg.append(path);
    return svg;
  }
  function renderResources(data) {
    const box=byId('wb-data'), grid=el('div','','wb-metrics');
    grid.append(metric('CPU',data.cpu, data.cores+' 核'),
      metric('内存',100*(1-data.available/data.memory),gib(data.available)+' 可用'),
      metric('磁盘',100*(1-data.free/data.disk),gib(data.free)+' 可用'));
    box.replaceChildren(grid);
    for (const gpu of data.gpus) {
      const board = el('article','', 'wb-gpu');
      const line=el('div','','wb-row');
      line.append(el('strong','GPU '+gpu.index+' · '+gpu.name),el('b',pct(gpu.load)));
      board.append(line,el('p', '温度 '+(gpu.temperature??'—')+' °C　功耗 '+(gpu.watts??'—')+' W'));
      if (gpu.total) board.append(metric('显存',100*gpu.used/gpu.total, gpu.used+' / '+gpu.total+' MiB'));
      board.append(el('small','GPU 利用率 · 最近 '+data.history.length+' 次采样'),chart(data.history.map(h=>h.gpu[gpu.index])));
      box.append(board);
    }
    if (!data.gpus.length) box.append(el('p','未检测到可读取的 NVIDIA GPU。'));
    const table=el('table','');
    const row=table.insertRow();
    for (const label of ['账号','进程','CPU','内存','显存']) row.append(el('th',label));
    for (const u of data.users) {
      const r=table.insertRow();
      for (const value of [u.username,u.processes,pct(u.cpu),gib(u.rss),u.vram+' MiB']) r.insertCell().textContent=value;
    }
    const wrap=el('div','','wb-table');
    wrap.append(table);
    box.append(el('h3',account.role==='admin'?'账号占用估算':'我的占用估算'),wrap,
      el('p','按容器进程统计，管理员只计入工作台终端进程。内存按 RSS 累加，可能含共享内存。显存仅统计可识别的计算进程。'),
      el('small',new Date(data.time*1000).toLocaleTimeString('zh-CN')+' 更新 · 每 5 秒采样'));
  }
  function threshold(id, flag, text) {
    if (flag && !warnings.has(id) && settings.usage) signal(text);
    if (flag) warnings.add(id); else warnings.delete(id);
  }
  async function refresh() {
    const owner=account;
    if (!owner) return;
    try {
      const data=await (aris ? api('/api/resources') : api('/api/resources',{quiet:true}));
      if (owner!==account) return;
      lastSample=data;
      button.querySelector('small').textContent = data.gpus.length ? 'GPU '+pct(data.gpus[0].load) : 'CPU '+pct(data.cpu);
      if (dialog.open && tab==='resources') renderResources(data);
      threshold('disk',data.free<data.disk*.1,'磁盘剩余空间不足 10%');
      for (const gpu of data.gpus) {
        threshold('gpu'+gpu.index,gpu.total && gpu.used>gpu.total*.9,'GPU '+gpu.index+' 剩余显存不足 10%');
        if (gpu.load>=20) gpuState.set(gpu.index,0);
        else if (gpuState.has(gpu.index)) {
          if (gpu.load==null || gpu.load>5) gpuState.set(gpu.index,0);
          else if (!gpuState.get(gpu.index)) gpuState.set(gpu.index,Date.now());
          else if (Date.now()-gpuState.get(gpu.index)>=30000) {
            gpuState.delete(gpu.index);
            if (settings.idle) signal('GPU '+gpu.index+' 已空闲约 30 秒');
          }
        }
      }
    } catch {
      if (account===owner) byId('wb-data').textContent='暂时无法读取系统信息，稍后自动重试。';
    } finally {
      if (account===owner) timer=setTimeout(refresh,5000);
    }
  }
  function clearUnread() {
    delete button.dataset.unread;
    if (titleTag && document.title.startsWith(titleTag)) document.title=previousTitle;
    titleTag='';
  }
  function signal(text, kind='提醒') {
    if (!account) return;
    logs.unshift(new Date().toLocaleTimeString('zh-CN')+' · '+text);
    logs.length=Math.min(30,logs.length);
    if (!dialog.open || tab!=='alerts') {
      button.dataset.unread='true';
      notify(text);
    } else renderAlerts();
    if (document.hidden) {
      if (!titleTag || !document.title.startsWith(titleTag)) previousTitle=document.title;
      titleTag='【'+kind+'】';
      document.title=titleTag+previousTitle;
      if (settings.desktop && window.Notification?.permission==='granted') {
        try {
          const alert=new Notification('工作台 · '+kind,{body:text});
          alert.onclick=()=>{ window.focus(); alert.close(); };
        } catch {}
      }
    }
  }
  document.addEventListener('visibilitychange',()=>{
    if (!document.hidden && titleTag && document.title.startsWith(titleTag)) document.title=previousTitle;
  });
  function renderAlerts() {
    for (const input of dialog.querySelectorAll('[data-setting]')) input.checked=settings[input.dataset.setting];
    const allowed=window.Notification?.permission==='granted';
    byId('wb-permission').textContent=allowed && settings.desktop ? '关闭桌面通知' : '开启桌面通知';
    byId('wb-permission-status').textContent=allowed && settings.desktop ? '切换到其他标签页时，会发送桌面通知。' :
      '当前仅在页面内提醒。桌面通知需浏览器授权，部分浏览器或系统可能限制通知。';
    const current=byId('wb-current'),log=byId('wb-log');
    current.replaceChildren(...Array.from(states.values(),s=>el('p',s.name+' · '+s.text)));
    if (!states.size) current.append(el('p','尚未连接终端'));
    log.replaceChildren(...logs.map(text=>el('p',text)));
    if (!logs.length) log.append(el('p','暂无提醒'));
  }
  byId('wb-permission').onclick=async()=>{
    const owner=account;
    if (!window.Notification) {
      byId('wb-permission-status').textContent='当前浏览器不支持桌面通知，仍可使用页面内提醒。';
      return;
    }
    const result=Notification.permission==='default' ? await Notification.requestPermission() : Notification.permission;
    if (!account || account!==owner) return;
    settings.desktop=result==='granted' && !settings.desktop;
    save('alerts',settings);
    renderAlerts();
    if (result!=='granted') byId('wb-permission-status').textContent='请在浏览器的网站设置中允许通知。';
  };
  dialog.querySelectorAll('[data-setting]').forEach(input=>input.onchange=()=>{
    settings[input.dataset.setting]=input.checked;
    save('alerts',settings);
  });
  function watch(term, session, name, role) {
    const state={name,text:'已连接'};
    states.set(term,state);
    window.WBTasks?.watch(term,name,(kind,text)=>{
      if (!states.has(term)) return;
      state.text=text;
      if (kind==='busy' && settings.tasks && document.hidden) {
        if (!titleTag || !document.title.startsWith(titleTag)) previousTitle=document.title;
        titleTag='【运行中】';
        document.title=titleTag+previousTitle;
      }
      if (kind==='idle' && titleTag==='【运行中】') clearUnread();
      if (settings.tasks && ['done','waiting','error'].includes(kind)) {
        signal(name+' · '+text, {done:'已完成',waiting:'待确认',error:'出错'}[kind]);
      }
      if (dialog.open && tab==='alerts') renderAlerts();
    });
    const host=term.element;
    async function paste(event) {
      const image=Array.from(event.clipboardData?.files||[]).find(f=>/^image\/(png|jpeg|webp|gif)$/.test(f.type));
      if (!image || !account) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const owner=account, token=csrf;
      try {
        const {path}=await post('/api/documents',{session,path:''});
        if (owner!==account || !states.has(term)) return;
        const filename='screenshot-'+Date.now()+'-'+crypto.getRandomValues(new Uint16Array(1))[0]+'.'+image.type.split('/')[1];
        const file=new File([image],filename,{type:image.type});
        await WorkbenchUpload.send({session,csrf:token,path,file});
        if (owner!==account) return;
        const fullPath=path+'/'+filename;
        if (active()?.term===term && states.has(term) && insert("'"+fullPath.replaceAll("'", "'\\''")+"' ")) {
          notify('截图已上传，路径已插入终端');
        } else notify('截图已保存至 '+fullPath);
      } catch (error) { if (account===owner) notify('截图上传失败 · '+error.message); }
    }
    host.addEventListener('paste',paste,true);
    term.loadAddon({activate(){},dispose(){
      states.delete(term);
      host.removeEventListener('paste',paste,true);
    }});
  }
  function start(user) {
    account=user;
    Object.assign(settings,{tasks:true,usage:true,idle:false,desktop:false},read('alerts',{}));
    button.hidden=false;
    clearTimeout(timer);
    void refresh();
  }
  function stop() {
    account=null;
    clearTimeout(timer);
    clearUnread();
    button.hidden=true;
    button.querySelector('small').textContent='';
    if (dialog.open) dialog.close();
    byId('wb-edit').reset();
    for (const id of ['wb-items','wb-data','wb-current','wb-log']) byId(id).replaceChildren();
    states.clear(); gpuState.clear(); warnings.clear();
    lastSample=null; logs=[]; tab='resources';
  }
  return {post,insert,watch,start,stop,active,get uid(){return account?.id;}};
})();
