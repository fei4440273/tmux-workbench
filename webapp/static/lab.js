// Experiment notebook shared by the terminal and collaborative ARIS workspace.
window.ResearchLab = (() => {
  'use strict';
  const dialog = document.createElement('dialog');
  dialog.id = 'lab-dialog';
  dialog.setAttribute('aria-labelledby', 'lab-title');
  dialog.innerHTML = `
    <header><h2 id="lab-title">实验室</h2><small id="lab-project"></small>
      <button type="button" class="icon" aria-label="关闭实验室" id="lab-close"><svg><use href="#i-close"/></svg></button>
    </header>
    <nav aria-label="实验室功能">
      <button data-lab="runs">实验记录</button><button data-lab="curves">训练曲线</button><button data-lab="snapshots">项目快照</button>
    </nav>
    <div id="lab-status" role="status" hidden></div>
    <div id="lab-scroll">
      <section id="lab-runs" hidden>
        <div class="lab-row"><h3 id="lab-count"></h3>
          <button id="lab-compare" disabled>对比选中项</button>
          <button id="lab-new" class="primary">新建记录</button>
        </div>
        <form id="lab-form" hidden>
          <div class="lab-pair">
            <label>实验名称<input name="title" maxlength="100" placeholder="例如 基线模型" required></label>
            <label>训练日志（选填）<input name="log" maxlength="1024" list="lab-logs" placeholder="项目内相对路径"></label>
            <label>参数<textarea name="params" rows="4" maxlength="1600" placeholder="模型、学习率、批量大小等"></textarea></label>
            <label>结果<textarea name="result" rows="4" maxlength="2000" placeholder="指标、结论或下一步计划"></textarea></label>
          </div>
          <div class="lab-row"><small>保存时自动记录时间</small><button type="button" id="lab-cancel">取消</button><button class="primary">保存记录</button></div>
        </form>
        <div id="lab-comparison" hidden></div>
        <div id="lab-list"></div>
      </section>
      <section id="lab-curves" hidden>
        <form id="lab-plot-form">
          <label>训练日志<input name="path" list="lab-logs" maxlength="1024" placeholder="选择或输入相对路径" required></label>
          <label>横轴<select name="x"><option value="">自动</option></select></label>
          <label>指标<select name="metric"><option value="">自动</option></select></label>
          <button class="primary">添加曲线</button>
        </form>
        <p>可叠加 6 条曲线。支持 CSV、TSV 和带有 epoch=1、loss=0.2 等数值的文本日志。超过 8 MiB 时仅读取末尾。</p>
        <div id="lab-chart"></div>
        <div class="lab-row"><small id="lab-cursor"></small><button id="lab-redraw">刷新曲线</button><button id="lab-clear">清空</button></div>
        <div id="lab-legend"></div>
      </section>
      <section id="lab-snapshots" hidden>
        <h3>保存此刻的代码和配置</h3>
        <p>收录常见源码、笔记本、Markdown 和配置，跳过隐藏项、符号链接、构建目录和常见依赖目录。总计最多 2,000 个文件、64 MiB。导出 ZIP 后可在新目录解压查看。</p>
        <form id="lab-snapshot-form" class="lab-row">
          <input name="title" aria-label="快照名称" placeholder="例如 修改网络结构前" maxlength="100" required>
          <button class="primary">创建快照</button>
        </form>
        <div id="lab-archives"></div>
      </section>
      <datalist id="lab-logs"></datalist>
    </div>`;
  document.body.append(dialog);
  const get = id => dialog.querySelector('#lab-' + id);
  const form = get('form'), plot = get('plot-form'), snapshot = get('snapshot-form');
  const paths = plot.elements.path, metric = plot.elements.metric, xaxis = plot.elements.x;
  const date = n => new Date(n * 1000).toLocaleString('zh-CN', {hour12:false});
  const number = n => Number(n.toPrecision(5)).toString();
  let project, generation = 0, editing, curves = [], chosen = new Set(), runs = [];
  const el = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  function button(title, action) {
    const node = el('button', title);
    node.type = 'button';
    node.onclick = action;
    return node;
  }
  function message(text = '', error = false) {
    get('status').hidden = !text;
    get('status').textContent = text;
    get('status').classList.toggle('error', error);
  }
  async function post(op, body = {}) {
    const stamp = generation;
    const data = await window.WB.post('/api/lab', {...body, project, op});
    if (stamp !== generation) throw new Error('项目已切换');
    return data;
  }
  async function work(fn) {
    if (get('scroll').inert) return;
    message();
    const stamp = generation;
    get('scroll').inert = true;
    dialog.querySelector('nav').inert = true;
    try { await fn(); }
    catch (e) { if (stamp === generation) message(e.message, true); }
    finally {
      if (stamp === generation) {
        get('scroll').inert = false;
        dialog.querySelector('nav').inert = false;
      }
    }
  }
  function tab(key) {
    message();
    for (const node of dialog.querySelectorAll('[data-lab]')) {
      const active = node.dataset.lab === key;
      node.setAttribute('aria-pressed', String(active));
      get(node.dataset.lab).hidden = !active;
    }
    get('scroll').scrollTop = 0;
  }
  for (const node of dialog.querySelectorAll('[data-lab]')) node.onclick = () => tab(node.dataset.lab);
  get('close').onclick = () => dialog.close();
  function edit(record) {
    editing = record || null;
    form.hidden = false;
    for (const name of ['title','params','result','log']) form.elements[name].value = record?.[name] || '';
    get('scroll').scrollTop = 0;
    form.elements.title.focus();
  }
  get('new').onclick = () => edit();
  get('cancel').onclick = () => { form.hidden = true; editing = null; };
  function compare() {
    const area = get('comparison');
    area.replaceChildren();
    area.hidden = chosen.size < 2;
    if (area.hidden) return;
    const table = el('table');
    for (const [key, label] of Object.entries({title:'名称',created:'时间',params:'参数',result:'结果',log:'日志'})) {
      const row = table.insertRow();
      row.append(el('th',label));
      for (const run of runs.filter(r => chosen.has(r.id))) {
        row.append(el('td',key === 'created' ? date(run.created) : run[key] || '—'));
      }
    }
    area.append(table);
    const files = runs.filter(run => chosen.has(run.id) && run.log);
    if (files.length >= 2) area.append(button('对比训练曲线', () => {
      tab('curves');
      work(async () => {
        const lines = [];
        for (const run of files) lines.push(await line({path:run.log}));
        curves = lines;
        paths.value = lines[0].path;
        options(lines[0]);
        draw();
      });
    }));
    get('scroll').scrollTop = 0;
  }
  get('compare').onclick = compare;
  function render(index) {
    runs = index.runs;
    chosen = new Set();
    get('count').textContent = '已记录 ' + runs.length + ' 次实验';
    get('comparison').hidden = true;
    get('compare').disabled = true;
    const cards = runs.map(run => {
      const card = el('article');
      const row = el('div');
      row.className = 'lab-row';
      const check = el('input');
      check.type = 'checkbox';
      check.setAttribute('aria-label', '对比 ' + run.title);
      check.onchange = () => {
        if (check.checked && chosen.size >= 6) {
          check.checked = false;
          return message('最多对比 6 次实验', true);
        }
        if (check.checked) chosen.add(run.id);
        else chosen.delete(run.id);
        get('comparison').hidden = true;
        get('compare').disabled = chosen.size < 2;
      };
      row.append(check, el('strong',run.title), el('time',date(run.created)));
      if (run.log) row.append(button('曲线', () => showCurve(run.log)));
      row.append(button('编辑', () => edit(run)));
      const fields = el('dl');
      for (const [name, value] of [['参数',run.params],['结果',run.result],['日志',run.log],['更新',run.updated && date(run.updated)]]) {
        if (value) fields.append(el('dt',name),el('dd',value));
      }
      card.append(row,fields);
      return card;
    });
    get('list').replaceChildren(...cards);
    if (!cards.length) get('list').append(el('p','记录一次实验，随后可以补充结果。勾选两条或更多记录即可并排对比。'));
    get('archives').replaceChildren(...index.snapshots.map(item => {
      const row = el('article');
      row.className = 'lab-row';
      row.append(el('strong', item.title), el('time',date(item.created)),
        el('small',item.count + ' 个文件 · ' + (item.size / 1048576).toFixed(2) + ' MiB'),
        button('导出 ZIP', () => work(() => download(item))));
      return row;
    }));
    if (!index.snapshots.length) get('archives').append(el('p','本项目还没有快照。'));
  }
  form.onsubmit = event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    if (editing) Object.assign(data,{id:editing.id,version:editing.version});
    work(async () => {
      render(await post('save',data));
      form.hidden = true;
      message('实验记录已保存到项目');
    });
  };
  snapshot.onsubmit = event => {
    event.preventDefault();
    work(async () => {
      message('正在保存代码和配置…');
      render(await post('snapshot', {title:snapshot.elements.title.value}));
      snapshot.reset();
      message('项目快照已保存');
    });
  };
  async function download(item) {
    let offset = 0;
    const parts = [];
    while (true) {
      const reply = await post('export',{id:item.id, offset});
      const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(reply.data) : Uint8Array.from(atob(reply.data), ch=>ch.charCodeAt(0));
      if (!bytes.length) throw new Error('快照读取中断');
      offset += bytes.length;
      parts.push(bytes);
      message('导出快照 · ' + Math.round(offset * 100 / reply.size) + '%');
      if (offset >= reply.size) break;
    }
    const link = el('a');
    link.href = URL.createObjectURL(new Blob(parts,{type:'application/zip'}));
    link.download = item.title + '.zip';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href), 30000);
  }

  function svg(name, attrs) {
    const node = document.createElementNS('http://www.w3.org/2000/svg',name);
    for (const [key,value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  }
  function draw() {
    const box = get('chart');
    get('legend').replaceChildren();
    box.replaceChildren();
    get('cursor').textContent = '';
    get('redraw').disabled = get('clear').disabled = !curves.length;
    if (!curves.length) {
      box.append(el('p','选择日志并点击「添加曲线」，可以再添加其他日志或同一日志中的不同指标。'));
      return;
    }
    const xs = curves.flatMap(c => c.points.map(p => p[0]));
    const xmin = Math.min(...xs), xmax = Math.max(...xs);
    const ymin = Math.min(...curves.map(c=>c.minimum)), ymax = Math.max(...curves.map(c=>c.maximum));
    const x = n => xmax === xmin ? 445 : 88 + (n-xmin)/(xmax-xmin)*720;
    const y = n => ymin === ymax ? 136 : 250 - (n-ymin)/(ymax-ymin)*228;
    const graph = svg('svg', {viewBox:'0 0 854 297',role:'img','aria-label':'训练曲线'});
    const text = (x,y,n,anchor) => {
      const label = svg('text',{x,y,'text-anchor':anchor});
      label.textContent = number(n);
      graph.append(label);
    };
    for (let i=0;i<=4;i++) {
      const h = 250 - 57*i;
      graph.append(svg('line',{x1:88,y1:h,x2:808,y2:h,stroke:'var(--line)'}));
      if (ymin !== ymax || i === 2) text(80,h+4,ymin+(ymax-ymin)*i/4,'end');
      if (xmin !== xmax || i === 2) text(88+180*i,276,xmin+(xmax-xmin)*i/4,'middle');
    }
    const colors = ['var(--mint)','var(--sky)','var(--gold)','var(--red)','#ac75e2','#52a379'];
    curves.forEach((c,i) => {
      const stroke = colors[i];
      const points = c.points.map(([a,b])=>x(a)+','+y(b)).join(' ');
      graph.append(svg('polyline',{points,stroke,'stroke-width':2.25,'stroke-linejoin':'round'}));
      const [lastX,lastY] = c.points.at(-1);
      graph.append(svg('circle',{cx:x(lastX),cy:y(lastY),r:3.5,fill:stroke,stroke:'none'}));
      const row = el('div');
      row.className = 'lab-row';
      const mark = el('i');
      mark.style.background = stroke;
      row.append(mark, el('strong',c.path + ' · ' + c.metric + ' / ' + (c.x || '行号')),
        el('small', '末值 ' + number(c.last) + '　最小 ' + number(c.minimum) + '　最大 ' + number(c.maximum)),
        el('small', (c.partial?'末段 · ':'') + c.points.length + '/' + c.total + ' 点'),
        button('移除',()=>{ curves.splice(i,1); draw(); }));
      get('legend').append(row);
    });
    const guide = svg('line',{x1:0,x2:0,y1:22,y2:250,stroke:'var(--dim)','stroke-dasharray':'4 4',visibility:'hidden'});
    graph.append(guide);
    box.append(graph);
    const tip = () => { get('cursor').textContent = '移动鼠标查看采样点 · 最多显示 1,500 点，保留峰谷'; };
    tip();
    graph.onpointermove = event => {
      const rect = graph.getBoundingClientRect();
      const pos = Math.min(808,Math.max(88,854*(event.clientX-rect.left)/rect.width));
      guide.setAttribute('visibility','visible');
      guide.setAttribute('x1',pos);
      guide.setAttribute('x2',pos);
      get('cursor').textContent = curves.map(c=>{
        const [a,b] = c.points.reduce((p,q)=>Math.abs(x(p[0])-pos) < Math.abs(x(q[0])-pos) ? p : q);
        return c.path.split('/').at(-1) + ' · ' + (c.x || '行号') + ' ' + number(a) + ' · ' + c.metric + ' ' + number(b);
      }).join('　|　');
    };
    graph.onpointerleave = () => { guide.setAttribute('visibility','hidden'); tip(); };
  }
  function options(data) {
    xaxis.replaceChildren(new Option('行号',''),...data.fields.map(f=>new Option(f,f)));
    metric.replaceChildren(...data.fields.map(f=>new Option(f,f)));
    xaxis.value = data.x || '';
    metric.value = data.metric || data.fields[0];
  }
  function clearFields() {
    for (const select of [metric,xaxis]) select.replaceChildren(new Option('自动',''));
  }
  paths.oninput = clearFields;
  async function line(query) {
    const data = await post('curve',query);
    if (!data.points.length) {
      options(data);
      throw new Error('横轴和指标没有配对的数值，请重新选择。');
    }
    return {...data,path:query.path};
  }
  function add() {
    work(async () => {
      const query = {path:paths.value.trim()};
      if (metric.value) Object.assign(query,{metric:metric.value,x:xaxis.value});
      const c = await line(query);
      options(c);
      const i = curves.findIndex(v=>v.path===c.path && v.metric===c.metric && v.x===c.x);
      if (i >= 0) curves[i] = c;
      else if (curves.length < 6) curves.push(c);
      else throw new Error('已添加 6 条曲线，请先移除一条');
      draw();
    });
  }
  function showCurve(path) {
    tab('curves');
    paths.value = path;
    clearFields();
    add();
  }
  plot.onsubmit = event => { event.preventDefault(); add(); };
  get('clear').onclick = () => { curves = []; draw(); };
  get('redraw').onclick = () => work(async () => {
    const updated = [];
    for (const {path,x,metric} of curves) updated.push(await line({path,x,metric}));
    curves = updated;
    draw();
  });

  function reset() {
    if (dialog.open) dialog.close();
    project = null;
    generation++;
    get('scroll').inert = dialog.querySelector('nav').inert = false;
    form.hidden = true;
    form.reset();
    plot.reset();
    snapshot.reset();
    editing = null;
    curves = [];
    clearFields();
    draw();
    render({runs:[],snapshots:[]});
    get('project').textContent = get('project').title = '';
    get('logs').replaceChildren();
  }
  dialog.onclose = reset;
  function open(path, files, selected = 'runs', file) {
    project = path;
    get('project').textContent = get('project').title = path;
    const logs = files.filter(name=>/\.(csv|tsv|txt|log|jsonl)$/i.test(name));
    get('logs').replaceChildren(...logs.map(name=>new Option(name,name)));
    paths.value = logs[0] || '';
    tab(selected);
    draw();
    dialog.showModal();
    work(async () => {
      render(await post('list'));
      if (file) {
        paths.value = file;
        const data = await line({path:file});
        options(data);
        curves = [data];
        draw();
      }
    });
  }
  return {open, reset};
})();
